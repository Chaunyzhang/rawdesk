import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { recordAction } from '@rawdesk/assignments/work';
import { INITIAL_PRICE_TABLES } from './initial-prices.js';
import { decidePricePublication } from './pricing-commands.js';
import { isCreateWorldRequest, readExecutionScope } from '@rawdesk/contracts/base';
import type { CommandError, WorldAddress, ExecutionScope, FailedReceipt, MessageAuthor, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { HarnessSelection, RegisteredAccount } from '@rawdesk/contracts/harness';
import {
  accountBindingChange, accountBindingRef, deleteScopeBindingChanges, inheritedBindingChange, inheritedBindingRef,
  readAccountBinding, readRegisteredAccount, seatExecutionScope, type ModelFacts,
} from '@rawdesk/occupancy/accounts';
import { currentRef, type Occupant } from '@rawdesk/occupancy/attempt';
import type {
  ObjectSettings, OrganizationObject, OrganizationRevision, OrganizationSubject, RevisionList, RoleAvatarRef, RoleSettings,
} from '@rawdesk/contracts/organization';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { SessionToken } from '@rawdesk/contracts/work';
import type {
  ApplyOrganizationOutcome,
} from '@rawdesk/organization/org';
import { applyOrganizationSteps, orgIndexChange, readOrg } from '@rawdesk/organization/org';
import {
  organizationObject, organizationRef, organizationValue, organizationWorker, validateOrganizationValues, type OrganizationReader,
} from '@rawdesk/organization/relations';
import { roleAvatarRef, validateSettings } from '@rawdesk/organization/settings';
import { mcpServer } from '@rawdesk/extensions/mcp-servers';
import {
  assertBuiltinRawIntact,
  BUILTIN_RAW_ROLE_ID,
  canNodeCarryExecutionScope,
  createEmptyWorld,
  isBuiltinRawSubject,
  readNodeScopeCapabilities,
  stampCreatedMember,
  validateHelperRoleReference,
  worldAddressFor,
} from '@rawdesk/organization/world';
import type { PluginSource } from '@rawdesk/contracts/organization';
import { canAppointRole, hasRole } from '@rawdesk/organization/workers';
import { record } from '@rawdesk/owner-inbox/item';
import { inboxItemRef, isQuestion, withdrawQuestion } from '@rawdesk/owner-inbox/questions';
import { organizationName } from '@rawdesk/owner-inbox/system-messages';
import { bindRegisteredAccount } from './account-commands.js';
import type { CommandHandler } from './execute.js';
import { enforceConstraints, subjectOrgId, type ConstraintPort } from './constraint-port.js';
import {
  checkOrganizationCreate, revisionRef, skillVersionRef, type OrganizationReadPort, type OrganizationRequest,
} from './organization-ports.js';
import type { AuthenticatedCaller, DomainChanges } from './ports.js';
import { sameInstance, tokenRef } from './session-caller.js';

type OrganizationCaller = AuthenticatedCaller & { session?: SessionToken };
// This grant exists only on the host's tagged caller, never in wire parameters or stored plugin identity.
export type OrganizationPluginCall = PluginSource & { inheritCreatorAgentFor?: string };
type Mutation = OrganizationRequest<'organization.update' | 'organization.archive' | 'organization.reviseSettings'>;
type RowChange = NonNullable<DomainChanges['rows']>[number];
type WriteReader = Parameters<CommandHandler['decide']>[0];
// The engine's creator lookup also carries the model facts the new role's selection is checked against.
export type CreatorAgent = ((tx: WriteReader, role: RoleAddress, scope: ExecutionScope) => HarnessSelection | undefined) &
  { modelFacts?(tx: WriteReader, account: RegisteredAccount): ModelFacts | undefined };

function migratedRoleBindingRows(tx: WriteReader, role: RoleAddress, previousScope: ExecutionScope | undefined, nextScope: ExecutionScope | undefined):
  { rows: RowChange[]; deletes: NonNullable<DomainChanges['deletes']>[number][] } {
  if (!previousScope || !nextScope || isDeepStrictEqual(previousScope, nextScope)) return { rows: [], deletes: [] };
  const { deletes } = deleteScopeBindingChanges(tx, role, previousScope);
  const oldBinding = readAccountBinding(tx, role, previousScope);
  if (!oldBinding) return { rows: [], deletes };
  const existingNew = tx.readRow(accountBindingRef(role, nextScope));
  const nextVersion = (existingNew?.version ?? 0) + 1;
  const rows: RowChange[] = [...accountBindingChange({ ...oldBinding, scope: nextScope, version: nextVersion }).rows];
  const oldInherited = tx.readRow(inheritedBindingRef(role, previousScope));
  if (oldInherited && oldInherited.value.bindingVersion === oldBinding.version) {
    const newInherited = tx.readRow(inheritedBindingRef(role, nextScope));
    const inhRef = inheritedBindingRef(role, nextScope);
    rows.push({ ref: inhRef, expectedVersion: newInherited?.version ?? 0, next: { version: (newInherited?.version ?? 0) + 1, value: { bindingVersion: nextVersion } } });
  }
  return { rows, deletes };
}
export function appointCreatedRole(tx: WriteReader, commandId: string, role: RoleAddress, scope: ExecutionScope,
  selection: HarnessSelection, occupancyGeneration: number, previous?: HarnessSelection,
  facts?: (account: RegisteredAccount) => ModelFacts | undefined) {
  const registered = readRegisteredAccount(tx, selection.accountRef);
  if (!registered) return failure(commandId, 'NOT_FOUND', 'params.selection.accountRef');
  const decision = bindRegisteredAccount(commandId, registered, { role, scope: seatExecutionScope(role, scope), selection, version: 1, occupancyGeneration }, () => previous, facts);
  return 'error' in decision ? decision : decision.changes;
}
type PrepareAvatar = (bytesBase64: string) => { ref: RoleAvatarRef; publish(): void };

function sameWorld(left: WorldAddress, right: WorldAddress) {
  return sameInstance(left, right) && left.worldId === right.worldId;
}

function canAccess(tx: OrganizationReader, target: WorldAddress, caller: OrganizationCaller) {
  if (!sameWorld(target, tx.world)) return false;
  if (caller.principal === 'owner') return sameInstance(caller.source, tx.world);
  const session = caller.session;
  return !!session && !session.revoked && session.role.roleId === caller.subjectId && hasRole(tx, session.role);
}

function canInheritThroughPlugin(tx: WriteReader, caller: OrganizationCaller, plugin: PluginSource,
  inherited: HarnessSelection, targetOrg: string | undefined, scope: ExecutionScope) {
  const session = caller.session;
  if (!session || caller.sourceGeneration !== session.occupancyGeneration || !sameInstance(caller.source, session.execution) ||
      !isDeepStrictEqual(tx.readRow(tokenRef(session.tokenDigest))?.value, session) || !canAppointRole(tx, session.role)) return false;

  // Recheck the live seat inside the creation transaction. A stale session must
  // not pass on a replacement login or a permission change pending next round.
  const current = tx.readRow(currentRef(session.role))?.value as Occupant | undefined;
  const registered = readRegisteredAccount(tx, inherited.accountRef);
  if (!current || !registered || registered.suspectedIdentitySourceRef ||
      current.occupancyGeneration !== session.occupancyGeneration || current.sessionId !== session.sessionId ||
      current.accountRef !== inherited.accountRef || !sameInstance(registered.account.registration.execution, session.execution) ||
      current.permissionMode !== (inherited.permissionMode ?? undefined)) return false;

  const origin = targetOrg && readOrg(tx, targetOrg)?.plugin;
  if (!origin || origin.id !== plugin.id || origin.version !== plugin.version) return false;
  const sourceOrg = subjectOrgId(tx, { kind: 'role', id: session.role.roleId });
  if (sourceOrg && sourceOrg !== targetOrg) return false;
  if (scope.scope === 'node' && subjectOrgId(tx, { kind: 'node', id: scope.scopeId }) !== targetOrg) return false;
  const source = seatExecutionScope(tx, session.role);
  return session.worldId === tx.world.worldId && session.scope === source.scope && session.scopeId === source.scopeId &&
    (source.scope === 'world' || isDeepStrictEqual(source, scope));
}

function failure(commandId: string, code: 'INVALID_ARGUMENT' | 'ACCESS_DENIED' | 'NOT_FOUND' | 'WRITE_CONFLICT' | 'EFFECT_UNKNOWN',
  location: string): FailedReceipt {
  const retry = code === 'WRITE_CONFLICT' || code === 'EFFECT_UNKNOWN' ? 'reconcileFirst' : code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none';
  return { status: 'failed', commandId, error: { code, location, retry, correlationId: commandId } };
}

function changedFields(previous: OrganizationObject | undefined, state: OrganizationObject): string[] {
  const before = previous?.values ?? {};
  const after = state.values;
  const fields = new Set([...Object.keys(before), ...Object.keys(after)] as (keyof typeof after)[]);
  const changes: string[] = [...fields].filter(key => !isDeepStrictEqual(before[key], after[key]));
  if (!isDeepStrictEqual(previous?.avatar, state.avatar)) changes.push('avatar');
  if (previous?.archived !== state.archived && (previous || state.archived)) changes.push('archived');
  const oldSettings = previous?.settings ?? {};
  const newSettings = state.settings ?? {};
  const settings = new Set([...Object.keys(oldSettings), ...Object.keys(newSettings)] as (keyof ObjectSettings)[]);
  changes.push(...[...settings].filter(key => !isDeepStrictEqual(oldSettings[key], newSettings[key])).map(key => 'settings.' + key));
  return changes;
}

const fieldLabels: Record<string, string> = {
  displayName: '名称',
  executionScope: '工作范围',
  responsibility: '职责',
  permissionTags: '权限标签',
  relations: '组织关系',
  office: '办公室',
  defaultRoot: '默认工作目录',
  roots: '工作目录',
  avatar: '头像',
  'settings.soul': '人设',
  'settings.prompt': '提示词',
  'settings.defaultHelperRoleId': '默认帮手岗位',
  'settings.terminal': '是否末端',
  'settings.rules': '规则',
  'settings.configurations': '模型配置',
  'settings.selectedConfiguration': '选用的模型配置',
  'settings.skills': '技能',
  'settings.upfrontTools': '预载工具清单',
  'settings.mcpServers': 'MCP 工具',
};

function changeSummary(revisions: readonly OrganizationRevision[], prior: OrganizationObject | undefined) {
  const { state, summary } = revisions[0]!;
  if (!prior && state.subject.kind === 'world') {
    const roles = revisions.filter(({ state }) => state.subject.kind === 'role');
    const names = roles.flatMap(({ state }) => state.values.displayName ? [state.values.displayName] : []);
    const nodes = revisions.filter(({ state }) => state.subject.kind === 'node').length;
    return `创建了世界，包含 ${nodes} 个节点和 ${roles.length} 个岗位${names.length ? '（' + names.join('、') + '）' : ''}。`;
  }

  // One change to the settings of several existing roles, such as removing an MCP server they all chose, names each role.
  if (prior && revisions.length > 1 && revisions.every(({ state, summary }) => state.subject.kind === 'role' &&
      summary.previousVersion !== undefined && summary.changedFields.every(field => field.startsWith('settings.')))) {
    const names = revisions.map(({ state }) => '「' + (state.values.displayName ?? state.subject.id) + '」').join('、');
    const fields = [...new Set(revisions.flatMap(({ summary }) => summary.changedFields).map(field => fieldLabels[field] ?? '配置'))];
    return `更新了岗位${names}的${fields.join('、')}。`;
  }
  const label = { world: '世界', org: '组织', node: '节点', role: '岗位' }[state.subject.kind];
  const name = state.values.displayName;
  const oldName = prior?.values.displayName;
  const subject = name ? `${label}「${name}」` : label;
  if (!prior) return `新增了${subject}。`;
  if (state.archived !== prior.archived) return `${state.archived ? '撤回' : '恢复'}了${subject}。`;
  const fields = [...new Set(summary.changedFields.map(field =>
    fieldLabels[field] ?? '配置'))];
  if (summary.restoredFrom !== undefined) return `将${subject}的${fields.join('、') || '配置'}恢复到了先前的版本。`;
  if (oldName && name && oldName !== name) {
    const otherFields = fields.filter(field => field !== '名称');
    return `将${label}「${oldName}」改名为「${name}」${otherFields.length ? '，并更新了' + otherFields.join('、') : ''}。`;
  }
  return fields.length ? `更新了${subject}的${fields.join('、')}。` : `保存了${subject}，内容未变。`;
}

function revisionRow(revision: OrganizationRevision): RowChange {
  return { ref: revisionRef(revision.state.subject, revision.state.version), expectedVersion: 0, next: { version: 1, value: revision } };
}

export function readOrganizationRevision(tx: OrganizationReader, subject: OrganizationSubject, version: number) {
  return tx.readRow(revisionRef(subject, version))?.value as OrganizationRevision | undefined;
}

function commandErrorFailure(commandId: string, reason: unknown): FailedReceipt {
  const error = reason as Partial<CommandError> | null;
  if ((error?.code !== 'INVALID_ARGUMENT' && error?.code !== 'WRITE_CONFLICT' && error?.code !== 'NOT_FOUND') ||
      typeof error.location !== 'string') {
    throw reason;
  }
  return failure(commandId, error.code, error.location);
}

function describeRevision(state: OrganizationObject, author: MessageAuthor, itemId: string, fields: string[],
  previous?: OrganizationObject, restoredFrom?: number): OrganizationRevision {
  return { state, summary: { subject: state.subject, version: state.version, author, itemId, changedFields: fields,
    ...(previous && { previousVersion: previous.version }), ...(restoredFrom !== undefined && { restoredFrom }) } };
}

function recordChange(tx: WriteReader, request: { commandId: string }, caller: OrganizationCaller,
  states: readonly OrganizationObject[], prior?: OrganizationObject | ((subject: OrganizationSubject) => OrganizationObject | undefined),
  restoredFrom?: number, descendant?: OrganizationSubject) {
  const world = tx.world;
  const author: MessageAuthor = { ...world, kind: caller.principal, subjectId: caller.subjectId };
  const itemId = JSON.stringify(['organization.changed', caller.source.deviceId, caller.principal, caller.subjectId,
    caller.sourceGeneration, request.commandId, ...(descendant ? [descendant.kind, descendant.id] : [])]);
  const priorFor = (state: OrganizationObject) => typeof prior === 'function' ? prior(state.subject) : prior;
  const revisions = states.map(state => {
    const prev = priorFor(state);
    return describeRevision(state, author, itemId, changedFields(prev, state), prev, restoredFrom);
  });
  const subject = states[0]!.subject;
  const sourceId = caller.session?.role.roleId ?? (subject.kind === 'role' ? subject.id : undefined) ??
    states.find(state => state.subject.kind === 'role')?.subject.id ??
    (hasRole(tx, { ...world, roleId: BUILTIN_RAW_ROLE_ID }) ? BUILTIN_RAW_ROLE_ID : undefined);
  if (!sourceId) return undefined;
  const sourceRole = { ...world, roleId: sourceId };
  const actor = caller.principal === 'owner' ? '老板' : organizationName(tx, 'role', sourceId) ?? '来源岗位';
  const body = actor + changeSummary(revisions, priorFor(states[0]!));
  const scopeFields = readExecutionScope(world.worldId, states[0]!.values.executionScope ?? { scope: 'world', worldId: world.worldId });
  const item: InboxItem = { ...scopeFields, visibility: scopeFields.scope, itemId, sourceId: itemId, kind: 'organization.changed',
    sourceRole, conversationId: 'owner/' + sourceId, body, status: 'resolved' };
  return {
    summary: revisions[0]!.summary,
    changes: {
      rows: [...revisions.map(revisionRow), ...record(tx, item).rows],
      events: [{ eventId: itemId, commandId: request.commandId, kind: 'organization.changed', target: world,
        data: { revisions: revisions.map(({ summary }) => summary) } }],
    },
  };
}

function edgeSignature(rel: { relationId: string; kind: string; from: OrganizationSubject; to: OrganizationSubject }) {
  return JSON.stringify([rel.relationId, rel.kind, rel.from, rel.to]);
}

function checkEdgeConstraint(
  constraints: ConstraintPort | undefined,
  tx: WriteReader,
  caller: OrganizationCaller,
  commandId: string,
  op: 'link' | 'unlink',
  subject: OrganizationSubject,
  subjectPrevious: OrganizationObject,
  edges: NonNullable<OrganizationObject['values']['relations']>,
): FailedReceipt | undefined {
  if (edges.length === 0) return undefined;
  const callerOrg = caller.principal === 'role' ? subjectOrgId(tx, { kind: 'role', id: caller.subjectId }) : undefined;
  const baseOrg = subject.kind === 'org' ? subject.id : subjectPrevious.orgId;
  const orgIds = [callerOrg, baseOrg, ...edges.flatMap(edge => [
    edge.orgId,
    subjectOrgId(tx, edge.from),
    subjectOrgId(tx, edge.to),
  ])];
  const targetIds = edges.flatMap(edge => [edge.from.id, edge.to.id]);
  return enforceConstraints(constraints, tx, caller, commandId, { op, orgIds, targetIds });
}

function withdrawRoleWork(tx: WriteReader, commandId: string, caller: OrganizationCaller, roleIds: string[]): RowChange[] {
  if (!roleIds.length) return [];
  if (!tx.pendingRoleWork) throw new Error('Missing pending work reader');
  const { assignments, questions } = tx.pendingRoleWork(roleIds);
  const actor = { ...tx.world, kind: caller.principal, subjectId: caller.subjectId };
  const receipt = { commandId, commitSequence: tx.commitSequence };
  const rows: RowChange[] = assignments.flatMap(assignmentId => recordAction(tx, {
    assignmentId, actionId: randomUUID(), actor, reason: '岗位归档', receipt,
  }).changes.rows);
  for (const id of questions) {
    const ref = inboxItemRef(id);
    const current = tx.readRow(ref);
    const item = current?.value as InboxItem | undefined;
    if (!current || !item?.receipt || !isQuestion(item) || item.questionState) continue;
    const next = withdrawQuestion(item, '岗位归档');
    rows.push({ ref, expectedVersion: current.version, next: { version: next.version, value: next } });
  }
  return rows;
}

function activeDescendants(tx: WriteReader, root?: OrganizationSubject): OrganizationSubject[] {
  if (root?.kind === 'role') return [];
  if (!tx.organizationMembers) throw new Error('Missing organization membership reader');
  const members = tx.organizationMembers();
  const orgs = new Set<string>();
  const nodes = new Set<string>();
  const children = new Map<string, string[]>();
  if (root?.kind === 'org') orgs.add(root.id);
  if (root?.kind === 'node') nodes.add(root.id);
  for (const member of members) {
    if (!root && member.archived && member.kind === 'org') orgs.add(member.id);
    if (member.kind !== 'node') continue;
    if (!root && member.archived) nodes.add(member.id);
    if (member.parentNode) {
      const siblings = children.get(member.parentNode) ?? [];
      siblings.push(member.id);
      children.set(member.parentNode, siblings);
    }
  }
  for (const parent of nodes) {
    for (const child of children.get(parent) ?? []) nodes.add(child);
  }
  return members.filter(({ kind, id, orgId, parentNode, archived }) => !archived && kind !== 'org' &&
    !(kind === root?.kind && id === root.id) && ((orgId && orgs.has(orgId)) || (parentNode && nodes.has(parentNode))))
    .map(({ kind, id }) => ({ kind, id }));
}

function archiveDescendants(tx: WriteReader, commandId: string, caller: OrganizationCaller, root?: OrganizationSubject) {
  const rows: RowChange[] = [];
  const events: NonNullable<ReturnType<typeof recordChange>>['changes']['events'] = [];
  const targetIds: string[] = [];
  const roleIds = root?.kind === 'role' ? [root.id] : [];
  for (const subject of activeDescendants(tx, root)) {
    const previous = organizationObject(tx, subject);
    if (!previous || previous.archived) continue;
    const state = { ...previous, archived: true, version: previous.version + 1 };
    const change = recordChange(tx, { commandId }, caller, [state], previous, undefined, subject);
    if (!change) return failure(commandId, 'INVALID_ARGUMENT', 'organization.sourceRole');
    rows.push({ ref: organizationRef(subject), expectedVersion: previous.version,
      next: { version: state.version, value: organizationValue(tx, state) } }, ...change.changes.rows);
    events.push(...change.changes.events);
    targetIds.push(subject.id);
    if (subject.kind === 'role') roleIds.push(subject.id);
  }
  rows.push(...withdrawRoleWork(tx, commandId, caller, roleIds));
  return { rows, events, targetIds };
}

export const repairArchivedMembers: CommandHandler = {
  decide(tx, command, caller) {
    const changes = archiveDescendants(tx, command.commandId, caller);
    if ('error' in changes) return changes;
    return { status: 'applied', result: {}, changes };
  },
};

function changeObject(tx: WriteReader, request: Mutation, caller: OrganizationCaller,
  prepareAvatar?: PrepareAvatar, constraints?: ConstraintPort) {
  const { target, params, expectedVersion, commandId } = request;
  if (!canAccess(tx, target, caller)) return failure(commandId, 'ACCESS_DENIED', 'organization.caller');
  const { subject } = params;
  const previous = organizationObject(tx, subject);
  if (!previous) return failure(commandId, 'NOT_FOUND', 'params.subject');
  if (previous.version !== expectedVersion) return failure(commandId, 'WRITE_CONFLICT', 'expectedVersion');

  const state: OrganizationObject = { ...previous, version: previous.version + 1 };
  let prepared: ReturnType<PrepareAvatar> | undefined;
  const restoredFrom = 'restoreVersion' in params ? params.restoreVersion : undefined;
  let restored: OrganizationObject | undefined;
  if (restoredFrom !== undefined) {
    restored = readOrganizationRevision(tx, subject, restoredFrom)?.state;
    if (!restored) return failure(commandId, 'NOT_FOUND', 'params.restoreVersion');
  }
  if (request.method === 'organization.archive') {
    if (subject.kind === 'world') return failure(commandId, 'INVALID_ARGUMENT', 'params.subject');
    state.archived = true;
  } else if (request.method === 'organization.update') {
    const incoming = request.params.changes as Record<string, unknown> | undefined;
    const { avatar } = request.params;
    const restoredAvatar = restored?.avatar;
    if ((avatar || restoredAvatar) && subject.kind !== 'role') {
      return failure(commandId, 'INVALID_ARGUMENT', 'params.avatar.role');
    }
    if (restoredAvatar && !isDeepStrictEqual(tx.readRow(roleAvatarRef(restoredAvatar.digest))?.value, restoredAvatar)) {
      return failure(commandId, 'INVALID_ARGUMENT', 'params.restoreVersion.avatar');
    }
    if (avatar || restored) {
      const bytes = avatar?.bytesBase64;
      if (bytes !== undefined) {
        if (!prepareAvatar) throw new Error('Role avatar store is unavailable');
        try {
          prepared = prepareAvatar(bytes);
        } catch (reason) {
          const error = reason as Partial<CommandError> | null;
          if (error?.code !== 'INVALID_ARGUMENT' || typeof error.location !== 'string') throw reason;
          return failure(commandId, error.code, error.location);
        }
      }
      const next = restoredAvatar ?? prepared?.ref;
      if (next) state.avatar = next;
      else delete state.avatar;
    }
    const nextValues: Record<string, unknown> = { ...previous.values };
    if (!restored && incoming) {
      for (const [key, value] of Object.entries(incoming)) {
        if (value === undefined) continue;
        if ((key === 'office' && subject.kind !== 'world') ||
            (key === 'roots' && subject.kind !== 'node') ||
            (key === 'defaultRoot' && subject.kind !== 'role') ||
            (subject.kind === 'org' && key !== 'displayName' && key !== 'relations')) {
          return failure(commandId, 'INVALID_ARGUMENT', 'params.changes.' + key);
        }
        if (value === null) {
          if (key !== 'office' && key !== 'roots' && key !== 'defaultRoot') {
            return failure(commandId, 'INVALID_ARGUMENT', 'params.changes.' + key);
          }
          delete nextValues[key];
        } else {
          nextValues[key] = value;
        }
      }
    }
    state.values = restored?.values ?? (nextValues as OrganizationObject['values']);
    state.archived = restored?.archived ?? previous.archived;
    if (restored && !state.archived) {
      const parentId = subject.kind === 'role' ? state.nodeId : state.parentId;
      if ((state.orgId && organizationObject(tx, { kind: 'org', id: state.orgId })?.archived) ||
          (parentId && organizationObject(tx, { kind: 'node', id: parentId })?.archived)) {
        return failure(commandId, 'INVALID_ARGUMENT', 'params.restoreVersion.archived');
      }
    }
    if (restored && !state.archived && subject.kind === 'role' && organizationWorker(tx, subject.id)?.archived) {
      return failure(commandId, 'INVALID_ARGUMENT', 'params.restoreVersion.archived');
    }
    const invalid = validateOrganizationValues(tx, subject, state.values, previous.archived && !state.archived);
    if (invalid) return failure(commandId, 'INVALID_ARGUMENT', (restored ? 'params.restoreVersion.' : 'params.changes.') + invalid);
    if (state.values.executionScope?.scope === 'node' && state.values.executionScope.scopeId !== undefined) {
      const scopeId = state.values.executionScope.scopeId;
      const selfNode = subject.kind === 'node' && subject.id === scopeId;
      const targetCaps = selfNode ? undefined : readNodeScopeCapabilities(tx, scopeId);
      const allowed = selfNode && !(state.archived && !restored && request.params.changes?.executionScope)
        ? canNodeCarryExecutionScope(state.carriesBudget === true, state.carriesCredentials === true)
        : Boolean(targetCaps && !targetCaps.archived && targetCaps.canCarryExecutionScope);
      if (!allowed) {
        return failure(commandId, 'INVALID_ARGUMENT', (restored ? 'params.restoreVersion.' : 'params.changes.') + 'executionScope.scopeId');
      }
    }
  } else {
    if (subject.kind === 'world' || subject.kind === 'org') return failure(commandId, 'INVALID_ARGUMENT', 'params.subject');
    const settings = restored ? restored.settings : request.params.settings;
    const prefix = restored ? 'params.restoreVersion.' : 'params.settings.';
    if (settings) {
      if (subject.kind === 'role') {
        if (Object.hasOwn(settings, 'rules')) {
          return failure(commandId, 'INVALID_ARGUMENT', prefix + 'rules');
        }
        const invalid = validateSettings(settings as RoleSettings, skill => !!tx.readRow(skillVersionRef(skill)),
          name => !!mcpServer(tx, name));
        if (invalid) return failure(commandId, 'INVALID_ARGUMENT', prefix + invalid);
        if ((settings as RoleSettings).defaultHelperRoleId !== undefined) {
          try {
            validateHelperRoleReference(tx, (settings as RoleSettings).defaultHelperRoleId!, prefix + 'defaultHelperRoleId');
          } catch (reason) {
            return commandErrorFailure(commandId, reason);
          }
        }
      } else {
        const extra = Object.keys(settings).find(key => key !== 'rules');
        if (extra !== undefined) {
          return failure(commandId, 'INVALID_ARGUMENT', prefix + extra);
        }
        if (typeof settings.rules !== 'string') {
          return failure(commandId, 'INVALID_ARGUMENT', prefix + 'rules');
        }
      }
      state.settings = settings;
      if (restored || !isDeepStrictEqual(settings, previous.settings)) state.settingsVersion = state.version;
    } else {
      delete state.settings;
      delete state.settingsVersion;
    }
  }
  if (isBuiltinRawSubject(subject)) {
    try { assertBuiltinRawIntact(state, tx.world.worldId); }
    catch (reason) {
      if (restoredFrom !== undefined) {
        const error = reason as Partial<CommandError> | null;
        if (error?.code === 'INVALID_ARGUMENT' && typeof error.location === 'string') {
          return failure(commandId, error.code, error.location.replace('params.changes.', 'params.restoreVersion.'));
        }
      }
      return commandErrorFailure(commandId, reason);
    }
  }
  const change = recordChange(tx, request, caller, [state], previous, restoredFrom);
  if (!change) return failure(commandId, 'INVALID_ARGUMENT', 'organization.sourceRole');
  const callerOrg = caller.principal === 'role' ? subjectOrgId(tx, { kind: 'role', id: caller.subjectId }) : undefined;
  if (request.method === 'organization.archive' || (state.archived && !previous.archived)) {
    const descendants = archiveDescendants(tx, commandId, caller, subject);
    if ('error' in descendants) return descendants;
    const blocked = enforceConstraints(constraints, tx, caller, commandId, {
      op: 'archive',
      orgIds: [callerOrg, subjectOrgId(tx, subject)],
      targetIds: [subject.id, ...descendants.targetIds],
    });
    if (blocked) return blocked;
    change.changes.rows.push(...descendants.rows);
    change.changes.events.push(...descendants.events);
  }
  if (request.method === 'organization.update') {
    const prevEdges = previous.values.relations ?? [];
    const nextEdges = state.values.relations ?? [];
    const prevSigs = new Set(prevEdges.map(edgeSignature));
    const nextSigs = new Set(nextEdges.map(edgeSignature));
    const added = nextEdges.filter(edge => !prevSigs.has(edgeSignature(edge)));
    const removed = prevEdges.filter(edge => !nextSigs.has(edgeSignature(edge)));
    const blockedAdd = checkEdgeConstraint(constraints, tx, caller, commandId, 'link', subject, previous, added);
    if (blockedAdd) return blockedAdd;
    const blockedRemove = checkEdgeConstraint(constraints, tx, caller, commandId, 'unlink', subject, previous, removed);
    if (blockedRemove) return blockedRemove;
  }
  const orgIndexUpdate = subject.kind === 'org' && state.archived !== previous.archived
    ? orgIndexChange(tx, state.archived ? [] : [subject.id], state.archived ? [subject.id] : [])
    : undefined;
  const migrated = subject.kind === 'role' && !state.archived
    ? migratedRoleBindingRows(
        tx,
        { ...tx.world, roleId: subject.id },
        previous.values.executionScope && readExecutionScope(tx.world.worldId, previous.values.executionScope),
        state.values.executionScope && readExecutionScope(tx.world.worldId, state.values.executionScope),
      )
    : { rows: [], deletes: [] };
  const rows: RowChange[] = [
    { ref: organizationRef(subject), expectedVersion, next: { version: state.version, value: organizationValue(tx, state) } },
    ...(orgIndexUpdate ? [orgIndexUpdate] : []),
    ...change.changes.rows,
    ...migrated.rows,
  ];
  if (prepared) {
    const ref = roleAvatarRef(prepared.ref.digest);
    if (!tx.readRow(ref)) {
      prepared.publish();
      rows.push({ ref, expectedVersion: 0, next: { version: 1, value: prepared.ref } });
    }
  }
  return { status: 'applied' as const, result: change.summary, changes: {
    rows,
    ...(migrated.deletes.length && { deletes: migrated.deletes }),
    events: change.changes.events,
  } };
}

// Another domain's command changes role settings with the same revision record and owner notice as organization.reviseSettings.
export function reviseRoleSettings(tx: WriteReader, request: { commandId: string }, caller: OrganizationCaller,
  roleIds: readonly string[], revise: (settings: RoleSettings) => RoleSettings): DomainChanges | undefined {
  const before = roleIds.flatMap(id => organizationObject(tx, { kind: 'role', id }) ?? []);
  if (!before.length) return { rows: [] };
  const states = before.map(prior => ({ ...prior, version: prior.version + 1, settingsVersion: prior.version + 1,
    settings: revise((prior.settings ?? {}) as RoleSettings) }));
  const change = recordChange(tx, request, caller, states, subject => before.find(prior => prior.subject.id === subject.id));
  if (!change) return undefined;
  return { rows: [...states.map((state): RowChange => ({ ref: organizationRef(state.subject), expectedVersion: state.version - 1,
    next: { version: state.version, value: organizationValue(tx, state) } })), ...change.changes.rows], events: change.changes.events };
}

// Install these handlers with execute() in the world writer. The caller is the authenticated connection or current token.
export function organizationHandlers(
  prepareAvatar?: PrepareAvatar,
  creatorSelection: CreatorAgent = (tx, role, scope) => readAccountBinding(tx, role, scope)?.selection,
  callerPlugin?: (caller: OrganizationCaller) => OrganizationPluginCall | undefined,
  constraints?: ConstraintPort,
) {
  // Use the same account validation and provenance for a new seat in either
  // creation path. A later explicit selection replaces this initial version.
  function initialBinding(tx: WriteReader, commandId: string, role: RoleAddress, scope: ExecutionScope,
    inherited?: HarnessSelection, requested?: HarnessSelection) {
    const selection = requested ?? inherited;
    if (!selection) return { rows: [] };
    const previous = inherited?.accountRef === selection.accountRef ? inherited : undefined;
    const appointment = appointCreatedRole(tx, commandId, role, scope, selection, 0, previous,
      requested && (account => creatorSelection.modelFacts?.(tx, account)));
    if ('error' in appointment || requested) return appointment;
    return { rows: [...appointment.rows, inheritedBindingChange(role, scope)] };
  }

  const create: CommandHandler = {
    versionedRow(wire) {
      const request = wire as OrganizationRequest<'organization.create'>;
      // Instance creation has no existing object. decide() checks the world ID
      // derived from the authenticated caller, which is unavailable in this hook.
      return isCreateWorldRequest(request) ? { domain: 'organization.world', id: '' } : organizationRef(request.params);
    },
    decide(tx, wire, caller: OrganizationCaller) {
      const request = wire as OrganizationRequest<'organization.create'>;
      const error = checkOrganizationCreate(request, caller);
      if (error) return { commandId: wire.commandId, status: 'failed', error };
      if (isCreateWorldRequest(request)) {
        const world = worldAddressFor(request, caller);
        if (!sameWorld(world, tx.world)) return failure(wire.commandId, 'ACCESS_DENIED', 'target');
        const ref = organizationRef({ kind: 'world', id: world.worldId });
        if (tx.readRow(ref)) return failure(wire.commandId, 'WRITE_CONFLICT', 'organization.world');
        if (request.params.workspace.ownerDeviceId !== caller.source.deviceId) {
          return failure(wire.commandId, 'INVALID_ARGUMENT', 'params');
        }
        let created: ReturnType<typeof createEmptyWorld>;
        try {
          created = createEmptyWorld(request, caller);
        } catch (reason) {
          return commandErrorFailure(wire.commandId, reason);
        }
        const byRef = new Map(created.changes.rows.map(row => [JSON.stringify(row.ref), row.next]));
        const seeded = { ...tx, readRow: (rowRef: RowChange['ref']) => byRef.get(JSON.stringify(rowRef)) ?? tx.readRow(rowRef) };
        const subjects: OrganizationSubject[] = [
          { kind: 'world', id: world.worldId },
          { kind: 'role', id: BUILTIN_RAW_ROLE_ID },
        ];
        const states = subjects.map(subject => organizationObject(seeded, subject)!);
        const change = recordChange(seeded, request, caller, states);
        if (!change) return failure(wire.commandId, 'INVALID_ARGUMENT', 'organization.sourceRole');
        const initialPriceRows: RowChange[] = [];
        const initialPriceEvents: NonNullable<DomainChanges['events']>[number][] = [];
        const emptyHistory = () => [];
        for (const table of INITIAL_PRICE_TABLES) {
          const published = decidePricePublication(
            seeded,
            { commandId: wire.commandId, method: 'pricing.publish', target: request.target, params: { table } },
            caller,
            emptyHistory,
            { skipSchemaValidation: true },
          );
          if (published.status !== 'applied') return published;
          for (const row of published.changes.rows ?? []) {
            byRef.set(JSON.stringify(row.ref), row.next);
            initialPriceRows.push(row);
          }
          if (published.changes.events) initialPriceEvents.push(...published.changes.events);
        }
        return { status: 'applied', result: created.result, changes: {
          rows: [...created.changes.rows, ...change.changes.rows, ...initialPriceRows],
          events: [...created.changes.events, ...change.changes.events, ...initialPriceEvents],
        } };
      }
      if (!canAccess(tx, request.target, caller)) return failure(wire.commandId, 'ACCESS_DENIED', 'organization.caller');
      const worldRef = organizationRef({ kind: 'world', id: tx.world.worldId });
      const world = tx.readRow(worldRef);
      if (!world) return failure(wire.commandId, 'NOT_FOUND', 'organization.world');
      let stamped;
      try {
        stamped = stampCreatedMember(tx, {
          ...request.params,
          executionScope: readExecutionScope(tx.world.worldId, request.params.executionScope),
        });
      } catch (reason) {
        return commandErrorFailure(wire.commandId, reason);
      }
      const { kind, id, executionScope } = request.params;
      const invalid = validateOrganizationValues(tx, stamped.subject, stamped.organization.values);
      if (invalid) return failure(wire.commandId, 'INVALID_ARGUMENT', 'params.' + invalid);
      const state: OrganizationObject = stamped.organization;
      const change = recordChange(tx, request, caller, [state]);
      if (!change) return failure(wire.commandId, 'INVALID_ARGUMENT', 'organization.sourceRole');
      const rows: RowChange[] = [stamped.row];
      if (kind === 'role') {
        const requested = request.params.selection;
        if (caller.principal === 'role' && requested?.permissionMode !== undefined)
          return failure(wire.commandId, 'ACCESS_DENIED', 'params.selection.permissionMode');
        const inherited = caller.session && creatorSelection(tx, caller.session.role, seatExecutionScope(tx, caller.session.role));
        const appointment = initialBinding(tx, wire.commandId, { ...tx.world, roleId: id },
          readExecutionScope(tx.world.worldId, executionScope), inherited, requested);
        if ('error' in appointment) return appointment;
        rows.push(...appointment.rows);
      }
      const blocked = enforceConstraints(constraints, tx, caller, wire.commandId, {
        op: 'createMember',
        orgIds: [caller.principal === 'role' ? subjectOrgId(tx, { kind: 'role', id: caller.subjectId }) : undefined, state.orgId],
        targetIds: [id],
      });
      if (blocked) return blocked;
      return { status: 'applied', result: { kind, id, version: state.version },
        changes: { rows: [...rows, ...change.changes.rows], events: change.changes.events } };
    },
  };
  const apply: CommandHandler = {
    versionedRow: () => ({ domain: 'organization.world', id: '' }),
    decide(tx, wire, caller: OrganizationCaller) {
      const request = wire as OrganizationRequest<'organization.apply'>;
      if (!canAccess(tx, request.target, caller)) return failure(wire.commandId, 'ACCESS_DENIED', 'organization.caller');
      const worldRef = organizationRef({ kind: 'world', id: tx.world.worldId });
      if (!tx.readRow(worldRef)) return failure(wire.commandId, 'NOT_FOUND', 'organization.world');
      const plugin = callerPlugin?.(caller);
      let outcome: ApplyOrganizationOutcome;
      try {
        outcome = applyOrganizationSteps(tx, request.params, { ...(plugin !== undefined && { plugin }) });
      } catch (reason) {
        return commandErrorFailure(wire.commandId, reason);
      }
      if (outcome.replay) {
        return { status: 'applied', result: outcome.result, changes: { rows: [] } };
      }
      const byRef = new Map(outcome.rows.map(row => [JSON.stringify(row.ref), row.next]));
      const seeded = { ...tx, readRow: (rowRef: RowChange['ref']) => byRef.get(JSON.stringify(rowRef)) ?? tx.readRow(rowRef) };
      const states = outcome.touchedSubjects.map(subject => organizationObject(seeded, subject)!).filter(Boolean);
      const change = recordChange(seeded, request, caller, states, subject => organizationObject(tx, subject));
      if (!change) return failure(wire.commandId, 'INVALID_ARGUMENT', 'organization.sourceRole');
      const mayInherit = !plugin || plugin.inheritCreatorAgentFor !== undefined;
      if (mayInherit && caller.principal === 'role') {
        const callerOrg = subjectOrgId(tx, { kind: 'role', id: caller.subjectId });
        const memberOrgIds: (string | undefined)[] = [];
        const memberTargets: string[] = [];
        const linkOrgIds: (string | undefined)[] = [];
        const linkTargets: string[] = [];
        const resolveExistingOrg = (ref: { key?: string; id?: string }): string | undefined =>
          (typeof ref.id === 'string' ? ref.id : undefined);
        const resolveExistingTarget = (ref: { key?: string; id?: string }): { orgId?: string; id?: string } => {
          if (typeof ref.id !== 'string') return {};
          for (const kind of ['role', 'node', 'org'] as const) {
            const obj = organizationObject(tx, { kind, id: ref.id });
            if (obj) {
              const targetOrg = kind === 'org' ? ref.id : obj.orgId;
              return { ...(targetOrg !== undefined && { orgId: targetOrg }), id: ref.id };
            }
          }
          return { id: ref.id };
        };
        for (const step of request.params.steps) {
          if ((step.op === 'node' || step.op === 'role') && step.org && step.key) {
            const orgId = resolveExistingOrg(step.org);
            if (orgId !== undefined) {
              memberOrgIds.push(callerOrg, orgId);
              memberTargets.push(outcome.result.keys[step.key] ?? step.key);
            }
          } else if (step.op === 'link' && step.org && step.from && step.to) {
            const explicitOrg = resolveExistingOrg(step.org);
            const fromInfo = resolveExistingTarget(step.from);
            const toInfo = resolveExistingTarget(step.to);
            if (explicitOrg !== undefined || fromInfo.orgId !== undefined || toInfo.orgId !== undefined) {
              linkOrgIds.push(callerOrg, explicitOrg, fromInfo.orgId, toInfo.orgId);
              if (fromInfo.id) linkTargets.push(fromInfo.id);
              if (toInfo.id) linkTargets.push(toInfo.id);
            }
          }
        }
        const blockedMember = enforceConstraints(constraints, tx, caller, wire.commandId, {
          op: 'createMember',
          orgIds: memberOrgIds,
          targetIds: memberTargets,
        });
        if (blockedMember) return blockedMember;
        const blockedLink = enforceConstraints(constraints, tx, caller, wire.commandId, {
          op: 'link',
          orgIds: linkOrgIds,
          targetIds: linkTargets,
        });
        if (blockedLink) return blockedLink;
      }

      // A delegated call can nominate one new role only. Helper edits also
      // touch existing seats, which keep their own appointments.
      const bindings: RowChange[] = [];
      if (mayInherit && caller.principal === 'role' && caller.session) {
        const nominated = plugin?.inheritCreatorAgentFor;
        const created = outcome.rows.filter(row => row.ref.domain === 'organization.role' && row.expectedVersion === 0 &&
          (!plugin || (nominated && row.ref.id === outcome.result.keys[nominated])));
        if (created.length) {
          const creator = caller.session.role;
          const inherited = creatorSelection(tx, creator, seatExecutionScope(tx, creator));
          if (inherited) for (const row of created) {
            const role = { ...tx.world, roleId: row.ref.id };
            const scope = seatExecutionScope(seeded, role);
            if (plugin && !canInheritThroughPlugin(tx, caller, plugin, inherited,
              subjectOrgId(seeded, { kind: 'role', id: role.roleId }), scope)) continue;
            const appointment = initialBinding(tx, wire.commandId, role, scope, inherited);
            if ('error' in appointment) return appointment;
            bindings.push(...appointment.rows);
          }
        }
      }
      return {
        status: 'applied',
        result: outcome.result,
        changes: {
          rows: [...outcome.rows, ...bindings, ...change.changes.rows],
          events: change.changes.events,
        },
      };
    },
  };
  function versioned(method: Mutation['method']): CommandHandler {
    return {
      versionedRow: wire => organizationRef((wire as Mutation).params.subject),
      decide(tx, wire, caller) {
        if (wire.method !== method) throw new Error('Wrong organization handler');
        const request = wire as Mutation;
        if (callerPlugin?.(caller) !== undefined &&
            ((request.params.subject.kind === 'role' && request.params.subject.id === BUILTIN_RAW_ROLE_ID) ||
             request.params.subject.kind === 'world')) {
          return failure(wire.commandId, 'ACCESS_DENIED', 'params.subject');
        }
        return changeObject(tx, request, caller, prepareAvatar, constraints);
      },
    };
  }
  return {
    'organization.create': create,
    'organization.apply': apply,
    'organization.update': versioned('organization.update'),
    'organization.archive': versioned('organization.archive'),
    'organization.reviseSettings': versioned('organization.reviseSettings'),
  };
}

function atVersion(tx: OrganizationReader, subject: OrganizationSubject, version?: number) {
  const current = organizationObject(tx, subject);
  return version === undefined || current?.version === version ? current : readOrganizationRevision(tx, subject, version)?.state;
}

export const organizationReadPort: OrganizationReadPort = {
  relations(tx, subject, version) {
    const state = atVersion(tx, subject, version);
    return state && { version: state.version, value: state.values.relations ?? [] };
  },
  office(tx, version) {
    const subject = { kind: 'world' as const, id: tx.world.worldId };
    const row = tx.readRow(organizationRef(subject));
    if (!row) return;
    if (!row.value.organization && (version === undefined || version === row.version)) {
      const office = row.value.office;
      return office ? { version: row.version, value: office as WorkspaceRef } : undefined;
    }
    const state = atVersion(tx, subject, version);
    return state?.values.office && { version: state.version, value: state.values.office };
  },
  roots(tx, scope, version) {
    if (scope.worldId !== tx.world.worldId || scope.scope !== 'node' || !scope.scopeId) return;
    const state = atVersion(tx, { kind: 'node', id: scope.scopeId }, version);
    return state?.values.roots && { version: state.version, value: state.values.roots };
  },
  settings(tx, role, scope, _relationId, version) {
    if (!sameWorld(tx.world, role) || scope.worldId !== tx.world.worldId) return;
    const state = atVersion(tx, { kind: 'role', id: role.roleId }, version);
    return state?.settings && { version: state.settingsVersion!, value: state.settings as RoleSettings };
  },
};

function checkOrganizationReader(tx: OrganizationReader, request: OrganizationRequest<'revisions.list' | 'revisions.read' | 'organization.readAvatar'>,
  caller: OrganizationCaller) {
  if (!canAccess(tx, request.target, caller)) throw { error: failure(request.commandId, 'ACCESS_DENIED', 'organization.caller').error };
}

export const organizationRevisionReaders = {
  'revisions.read'(tx: OrganizationReader, request: OrganizationRequest<'revisions.read'>, caller: OrganizationCaller) {
    checkOrganizationReader(tx, request, caller);
    const revision = readOrganizationRevision(tx, request.params.subject, request.params.version);
    if (!revision) throw { error: failure(request.commandId, 'NOT_FOUND', 'params.version').error };
    return revision;
  },
  'revisions.list'(tx: OrganizationReader, request: OrganizationRequest<'revisions.list'>, caller: OrganizationCaller,
    watermark: number, connectionGeneration: number): RevisionList {
    checkOrganizationReader(tx, request, caller);
    const { subject, cursor } = request.params;
    const head = organizationObject(tx, subject)?.version ?? 0;
    const upperBound = cursor === undefined ? head : Number(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (cursor !== undefined && (!Number.isSafeInteger(upperBound) || upperBound < 1 ||
        upperBound > head || Buffer.from(String(upperBound)).toString('base64url') !== cursor)) {
      throw { error: failure(request.commandId, 'INVALID_ARGUMENT', 'params.cursor').error };
    }
    const revisions = [];
    let version = upperBound;
    for (; version > 0 && revisions.length < 20; version--) {
      const revision = readOrganizationRevision(tx, subject, version);
      if (!revision) break;
      revisions.push(revision.summary);
    }
    const older = revisions.length === 20 && version > 0 && readOrganizationRevision(tx, subject, version);
    return { revisions, position: { target: request.target, filter: { subject }, watermark, connectionGeneration,
      snapshotId: request.commandId, complete: !older, ...(older && { nextCursor: Buffer.from(String(version)).toString('base64url') }) } };
  },
};

export function readOrganizationAvatar(tx: OrganizationReader, request: OrganizationRequest<'organization.readAvatar'>, caller: OrganizationCaller) {
  checkOrganizationReader(tx, request, caller);
  const { ref } = request.params;
  const registered = tx.readRow(roleAvatarRef(ref.digest))?.value;
  if (!isDeepStrictEqual(registered, ref)) {
    throw { error: failure(request.commandId, 'NOT_FOUND', 'params.ref').error };
  }
  return ref;
}
