import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, type ExecutionScope, type RoleAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import { workDirectory } from '@rawdesk/command-runtime/assignment-commands';
import { organizationReadPort } from '@rawdesk/command-runtime/organization-commands';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import { saveRoleRelations } from '@rawdesk/occupancy/applied-settings';
import { prepareOccupant, type OccupantSettings } from '@rawdesk/occupancy/attempt';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { skillVersions } from '@rawdesk/command-runtime/skill-commands';
import { hasActiveOrg } from '@rawdesk/organization/org';
import { groupFields, organizationObject, organizationRef, roleAssignmentRelations } from '@rawdesk/organization/relations';
import { BUILTIN_RAW_EMPTY_WORLD_PROMPT, BUILTIN_RAW_ROLE_ID } from '@rawdesk/organization/world';

export interface RoleSelection {
  scope: ExecutionScope;
  workspace?: WorkspaceRef;
  groupId?: string;
  relationId?: string;
}

// Only the relationships of this seat and selection enter its frozen input.
export function settingsFor(tx: TransactionReader, role: RoleAddress, selection: RoleSelection) {
  const { scope } = selection;
  const subject = { kind: 'role' as const, id: role.roleId };
  const seat = organizationObject(tx, subject);
  if (!seat || role.worldId !== tx.world.worldId || scope.worldId !== role.worldId ||
      role.deviceId !== tx.world.deviceId || role.instanceId !== tx.world.instanceId) throw new Error('Unknown role or scope');
  const node = scope.scope === 'node' ? { kind: 'node' as const, id: scope.scopeId } : undefined;
  const chosen = roleAssignmentRelations(tx, role, scope, selection, 'mail');
  const { groupId, relationId, relations } = chosen;
  const scopeKey = scope.scope === 'node' ? scope.scopeId : null;
  const selectionId = JSON.stringify([role.roleId, scopeKey, groupId ?? null, relationId ?? null]);
  const previous = tx.readRow({ domain: 'occupancy.roleRelations', id: selectionId })?.value;
  const relationVersion = previous && isDeepStrictEqual(previous.relations, relations) ? Number(previous.relationVersion) : tx.commitSequence;
  const roleSettings = organizationReadPort.settings(tx, role, scope, relationId);
  const settings = roleSettings?.value;
  const nodeState = node && organizationObject(tx, node);
  const rules = nodeState?.settings?.rules;
  const configuration = settings?.configurations?.find(item => item.name === settings.selectedConfiguration);
  const skills = (settings?.skills ?? []).map(ref => {
    const installed = skillVersions.read(tx, ref);
    if (!installed) throw new Error('Missing installed Skill version ' + JSON.stringify(ref));
    const { packageId, version, name, purpose, digest, installedPath } = installed;
    return { packageId, version, name, purpose, digest, installedPath };
  });
  const worldRow = tx.readRow(organizationRef({ kind: 'world', id: tx.world.worldId }));
  const emptyWorldHint = role.roleId === BUILTIN_RAW_ROLE_ID && worldRow && !hasActiveOrg(tx)
    ? BUILTIN_RAW_EMPTY_WORLD_PROMPT
    : undefined;
  const prompt = [seat.values.responsibility, ...relations.map(edge => edge.responsibility), settings?.soul, settings?.prompt,
    emptyWorldHint, rules, configuration?.roleDescription,
    ...skills.map(skill => `${skill.name}（${skill.packageId}，${skill.version}）\n${skill.purpose}\n${skill.installedPath}`),
  ].filter(Boolean).join('\n\n');
  const roleSettingsVersion = roleSettings?.version ?? 0;
  const rulesVersion = rules === undefined ? undefined : nodeState?.settingsVersion;
  const promptDigest = createHash('sha256').update(prompt).digest('hex');
  const settingsVersion = canonicalJson([roleSettingsVersion, rulesVersion ?? null, scopeKey, promptDigest]);
  // A selected, registered worktree can live outside its repository's directory.
  return { ...groupFields(chosen), scope, selectionId, relations, relationVersion, roleSettingsVersion, rulesVersion, settingsVersion,
    configuration, prompt, promptDigest, skills,
    workspace: selection.workspace ?? workDirectory(tx, scope, role).workspace };
}

export type RoleInput = ReturnType<typeof settingsFor>;

// Run at a round boundary on the world writer. The caller closes the retired
// connection after commit, before handing the new session its first input.
export function prepareRoleSession(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress, input: RoleInput,
  account: Omit<OccupantSettings, 'sessionId' | 'scope' | 'worldId' | 'scopeId' | 'relationVersion' | 'settingsVersion'>,
  options: { hotReload: boolean; reopen?: boolean; selectedModel?: string }) {
  const seat = organizationObject(tx, { kind: 'role', id: role.roleId });
  if (!seat || seat.archived) return;
  const desired = { ...account, ...input.scope, relationVersion: input.relationVersion, settingsVersion: input.settingsVersion,
    model: options.selectedModel ?? account.model };
  const attemptId = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value.attemptId;
  const previous = typeof attemptId === 'string' && tx.readRow({ domain: 'execution.mailIntent', id: attemptId })?.value;
  const reopen = options.reopen === true || (previous && !isDeepStrictEqual(previous.workspace, input.workspace)) === true;
  const holder = prepareOccupant(tx, role, desired, { ...options, reopen });
  if (!holder) return;
  const { sessionId, occupancyGeneration, retiredSessionId } = holder;
  if (retiredSessionId) {
    const tokens = db.prepare(`SELECT id FROM current_rows WHERE domain='session.token' AND value_json ->> '$.role.roleId'=?
      AND value_json ->> '$.occupancyGeneration'=? AND value_json ->> '$.sessionId'=? AND value_json ->> '$.revoked'=0`)
      .all(role.roleId, occupancyGeneration, retiredSessionId);
    tx.apply(revokeSessionTokens(tx, tokens.map(token => String(token.id)), retiredSessionId));
  }
  tx.apply(holder.changes);
  tx.apply(saveRoleRelations(tx, input));
  return { sessionId, occupancyGeneration, ...(retiredSessionId && { retiredSessionId }) };
}
