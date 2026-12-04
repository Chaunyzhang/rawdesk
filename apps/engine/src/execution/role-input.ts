import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, type ExecutionScope, type RoleAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { OrganizationRelation, OrganizationSubject } from '@rawdesk/contracts/organization';
import { workDirectory } from '@rawdesk/command-runtime/assignment-commands';
import { organizationReadPort } from '@rawdesk/command-runtime/organization-commands';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import { saveRoleRelations } from '@rawdesk/occupancy/applied-settings';
import { prepareOccupant, type OccupantSettings } from '@rawdesk/occupancy/attempt';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { skillVersions } from '@rawdesk/command-runtime/skill-commands';
import { organizationObject, roleRelations } from '@rawdesk/organization/relations';

export interface RoleSelection {
  scope: ExecutionScope;
  workspace?: WorkspaceRef;
  groupId?: string;
  relationId?: string;
}

// Only the relationships of this seat and selection enter its frozen input.
export function settingsFor(tx: TransactionReader, role: RoleAddress, selection: RoleSelection) {
  const { scope, groupId, relationId } = selection;
  const subject = { kind: 'role' as const, id: role.roleId };
  const seat = organizationObject(tx, subject);
  if (!seat || role.companyId !== tx.company.companyId || scope.companyId !== role.companyId ||
      role.deviceId !== tx.company.deviceId || role.instanceId !== tx.company.instanceId) throw new Error('Unknown role or scope');
  const company = { kind: 'company' as const, id: scope.companyId };
  const business = scope.scope === 'business' ? { kind: 'node' as const, id: scope.businessId } : undefined;
  const group = groupId && groupId !== business?.id ? { kind: 'node' as const, id: groupId } : undefined;
  const subjects: OrganizationSubject[] = [company, ...(business ? [business] : []), ...(group ? [group] : []), subject];
  const edges = new Map<string, OrganizationRelation>();
  for (const source of subjects) {
    const collection = organizationReadPort.relations(tx, source);
    for (const edge of roleRelations(collection?.value ?? [], role.roleId)) {
      if (relationId && relationId !== edge.relationId) continue;
      if (groupId && source.id !== groupId && ![edge.from, edge.to].some(end => end.kind === 'node' && end.id === groupId)) continue;
      edges.set(edge.relationId, edge);
    }
  }
  if (relationId && !edges.has(relationId)) throw new Error('Unknown relationship for this role and group');
  const relations = [...edges.values()].sort((a, b) => a.relationId.localeCompare(b.relationId));
  const selectionId = JSON.stringify([role.roleId, scope.businessId ?? null, groupId ?? null, relationId ?? null]);
  const previous = tx.readRow({ domain: 'occupancy.roleRelations', id: selectionId })?.value;
  const relationVersion = previous && isDeepStrictEqual(previous.relations, relations) ? Number(previous.relationVersion) : tx.commitSequence;
  const roleSettings = organizationReadPort.settings(tx, role, scope, relationId);
  const settings = roleSettings?.value;
  const businessState = business && organizationObject(tx, business);
  const businessRules = businessState?.settings?.businessRules;
  const configuration = settings?.configurations?.find(item => item.name === settings.selectedConfiguration);
  const skills = (settings?.skills ?? []).map(ref => {
    const installed = skillVersions.read(tx, ref);
    if (!installed) throw new Error('Missing installed Skill version ' + JSON.stringify(ref));
    const { packageId, version, name, purpose, digest, installedPath } = installed;
    return { packageId, version, name, purpose, digest, installedPath };
  });
  const prompt = [seat.values.responsibility, ...relations.map(edge => edge.responsibility), settings?.soul, settings?.prompt,
    businessRules, scope.scope === 'business' && settings?.businessRules, configuration?.roleDescription,
    ...skills.map(skill => `${skill.name}（${skill.packageId}，${skill.version}）\n${skill.purpose}\n${skill.installedPath}`),
  ].filter(Boolean).join('\n\n');
  const roleSettingsVersion = roleSettings?.version ?? 0;
  const businessRulesVersion = businessRules === undefined ? undefined : businessState?.settingsVersion;
  const promptDigest = createHash('sha256').update(prompt).digest('hex');
  const settingsVersion = canonicalJson([roleSettingsVersion, businessRulesVersion ?? null, scope.businessId ?? null, promptDigest]);
  // A selected, registered worktree can live outside its repository's directory.
  return { scope, selectionId, relations, relationVersion, roleSettingsVersion, businessRulesVersion, settingsVersion,
    configuration, prompt, promptDigest, skills,
    workspace: selection.workspace ?? workDirectory(tx, scope, role).workspace };
}

export type RoleInput = ReturnType<typeof settingsFor>;

// Run at a round boundary on the company writer. The caller closes the retired
// connection after commit, before handing the new session its first input.
export function prepareRoleSession(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress, input: RoleInput,
  account: Omit<OccupantSettings, 'sessionId' | 'scope' | 'companyId' | 'businessId' | 'relationVersion' | 'settingsVersion'>,
  options: { hotReload: boolean; reopen?: boolean }) {
  const seat = organizationObject(tx, { kind: 'role', id: role.roleId });
  if (!seat || seat.archived) return;
  const desired = { ...account, ...input.scope, relationVersion: input.relationVersion, settingsVersion: input.settingsVersion,
    model: input.configuration?.model ?? account.model };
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
