import { isDeepStrictEqual } from 'node:util';
import { isCreateWorldRequest, readExecutionScope } from '@rawdesk/contracts/base';
import type { CommandError, WorldAddress, ExecutionScope, FailedReceipt, MessageAuthor, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { HarnessSelection } from '@rawdesk/contracts/harness';
import { accountBindingRef, inheritedBindingChange, readAccountBinding, readRegisteredAccount, selectAccount } from '@rawdesk/occupancy/accounts';
import type {
  OrganizationObject, OrganizationRevision, OrganizationSubject, RevisionList, RoleAvatarRef, RoleSettings,
} from '@rawdesk/contracts/organization';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { SessionToken } from '@rawdesk/contracts/work';
import { applyPreset, worldAddressFor, type WorldPreset, type PresetRole } from '@rawdesk/organization/preset';
import {
  organizationObject, organizationRef, organizationValue, organizationWorker, validateOrganizationValues, type OrganizationReader,
} from '@rawdesk/organization/relations';
import { roleAvatarRef, validateSettings } from '@rawdesk/organization/settings';
import { hasRole } from '@rawdesk/organization/workers';
import { record } from '@rawdesk/owner-inbox/item';
import { organizationName } from '@rawdesk/owner-inbox/system-messages';
import { bindRegisteredAccount } from './account-commands.js';
import type { CommandHandler } from './execute.js';
import {
  checkOrganizationCreate, revisionRef, skillVersionRef, type OrganizationReadPort, type OrganizationRequest,
} from './organization-ports.js';
import type { AuthenticatedCaller, DomainChanges } from './ports.js';
import { sameInstance } from './session-caller.js';

type OrganizationCaller = AuthenticatedCaller & { session?: SessionToken<'wire'> };
type Mutation = OrganizationRequest<'organization.update' | 'organization.archive' | 'organization.reviseSettings'>;
type RowChange = NonNullable<DomainChanges['rows']>[number];
type WriteReader = Parameters<CommandHandler['decide']>[0];
export type CreatorAgent = (tx: WriteReader, role: RoleAddress, scope: ExecutionScope) => HarnessSelection | undefined;

function inheritedLegacyRef(role: RoleAddress, scope: ExecutionScope) {
  return { domain: 'organization.inheritedLegacyAgent', id: accountBindingRef(role, scope).id };
}

export function readInheritedLegacyAgent(tx: WriteReader, role: RoleAddress, scope: ExecutionScope) {
  if (!sameWorld(tx.world, role) || role.worldId !== scope.worldId) return;
  return tx.readRow(inheritedLegacyRef(role, scope))?.value.selection as HarnessSelection | undefined;
}

// Registered selections have ordinary binding versions. An inherited Stage-1
// profile stays implicit (version zero) until the owner binds a registered Agent.
// An older writer therefore never encounters a binding to an unregistered account.
export function appointCreatedRole(tx: WriteReader, commandId: string, role: RoleAddress, scope: ExecutionScope,
  selection: HarnessSelection, occupancyGeneration: number, previous?: HarnessSelection) {
  const registered = readRegisteredAccount(tx, selection.accountRef);
  if (registered) {
    const decision = bindRegisteredAccount(commandId, registered, { role, scope, selection, version: 1, occupancyGeneration }, () => previous);
    return 'error' in decision ? decision : decision.changes;
  }
  if (!previous || previous.accountRef !== selection.accountRef) return failure(commandId, 'NOT_FOUND', 'params.selection.accountRef');
  if (selection.model === null) return failure(commandId, 'INVALID_ARGUMENT', 'params.selection.model');
  if (selection.driverId && selection.driverId !== previous.driverId)
    return failure(commandId, 'INVALID_ARGUMENT', 'params.selection.driverId');
  const inherited = selectAccount({ ...selection, ...(previous.driverId && { driverId: previous.driverId }) }, previous);
  return { rows: [{ ref: inheritedLegacyRef(role, scope), expectedVersion: 0, next: { version: 1, value: { selection: inherited } } }] };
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
  const settings = new Set([...Object.keys(oldSettings), ...Object.keys(newSettings)] as (keyof RoleSettings)[]);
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
  'settings.businessRules': '业务规则',
  'settings.configurations': '模型配置',
  'settings.selectedConfiguration': '选用的模型配置',
  'settings.skills': '技能',
};

function changeSummary(revisions: readonly OrganizationRevision[], prior: OrganizationObject | undefined) {
  const { state, summary } = revisions[0]!;
  if (!prior && state.subject.kind === 'world') {
    const roles = revisions.filter(({ state }) => state.subject.kind === 'role');
    const names = roles.flatMap(({ state }) => state.values.displayName ? [state.values.displayName] : []);
    const businesses = revisions.filter(({ state }) => state.subject.kind === 'node').length;
    return `创建了世界，包含 ${businesses} 个业务和 ${roles.length} 个岗位${names.length ? '（' + names.join('、') + '）' : ''}。`;
  }

  const label = { world: '世界', node: '组织单元', role: '岗位' }[state.subject.kind];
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

function describeRevision(state: OrganizationObject, author: MessageAuthor, itemId: string, fields: string[],
  previous?: OrganizationObject, restoredFrom?: number): OrganizationRevision {
  return { state, summary: { subject: state.subject, version: state.version, author, itemId, changedFields: fields,
    ...(previous && { previousVersion: previous.version }), ...(restoredFrom !== undefined && { restoredFrom }) } };
}

function recordChange(tx: WriteReader, request: { commandId: string }, caller: OrganizationCaller,
  states: readonly OrganizationObject[], prior?: OrganizationObject, restoredFrom?: number) {
  const world = tx.world;
  const author: MessageAuthor = { ...world, kind: caller.principal, subjectId: caller.subjectId };
  const itemId = JSON.stringify(['organization.changed', caller.source.deviceId, caller.principal, caller.subjectId,
    caller.sourceGeneration, request.commandId]);
  const revisions = states.map(state => describeRevision(state, author, itemId, changedFields(prior, state), prior, restoredFrom));
  const subject = states[0]!.subject;
  const organization = tx.readRow(organizationRef({ kind: 'world', id: world.worldId }));
  const roleIds = organization?.value.roleIds as string[] | undefined;
  const sourceId = caller.session?.role.roleId ?? (subject.kind === 'role' ? subject.id : undefined) ??
    roleIds?.[0] ?? states.find(state => state.subject.kind === 'role')?.subject.id;
  if (!sourceId) return undefined;
  const sourceRole = { ...world, roleId: sourceId };
  // A pre-Stage-2 row has no revision audit. Record who captured its baseline with
  // this edit, and leave the historical author's identity unclaimed.
  const baseline = prior && !readOrganizationRevision(tx, prior.subject, prior.version)
    ? describeRevision(prior, author, itemId, []) : undefined;
  const actor = caller.principal === 'owner' ? '老板' : organizationName(tx, 'role', sourceId) ?? '来源岗位';
  const body = actor + changeSummary(revisions, prior);
  const businessId = states[0]!.values.executionScope?.businessId ?? organization?.value.businessId;
  if (typeof businessId !== 'string') return undefined;
  const item: InboxItem = { businessId, visibility: 'business', itemId, sourceId: itemId, kind: 'organization.changed',
    sourceRole, conversationId: 'owner/' + sourceId, body, status: 'resolved' };
  return {
    summary: revisions[0]!.summary,
    changes: {
      rows: [...(baseline ? [revisionRow(baseline)] : []), ...revisions.map(revisionRow), ...record(tx, item).rows],
      events: [{ eventId: itemId, commandId: request.commandId, kind: 'organization.changed', target: world,
        data: { revisions: revisions.map(({ summary }) => summary) } }],
    },
  };
}

function changeObject(tx: WriteReader, request: Mutation, caller: OrganizationCaller, prepareAvatar?: PrepareAvatar) {
  const { target, params, expectedVersion, commandId } = request;
  if (!canAccess(tx, target, caller)) return failure(commandId, 'ACCESS_DENIED', 'organization.caller');
  const { subject } = params;
  const previous = organizationObject(tx, subject);
  if (!previous) return failure(commandId, 'NOT_FOUND', 'params.subject');
  if (previous.version !== expectedVersion) return failure(commandId, 'WRITE_CONFLICT', 'expectedVersion');

  const state = { ...previous, version: previous.version + 1 };
  let prepared: ReturnType<PrepareAvatar> | undefined;
  const restoredFrom = 'restoreVersion' in params ? params.restoreVersion : undefined;
  let restored: OrganizationObject | undefined;
  if (restoredFrom !== undefined) {
    restored = readOrganizationRevision(tx, subject, restoredFrom)?.state;
    if (!restored && restoredFrom === previous.version) {
      restored = organizationObject(tx, subject, { includeWorkerClosure: false });
    }
    if (!restored) return failure(commandId, 'NOT_FOUND', 'params.restoreVersion');
  }
  if (request.method === 'organization.archive') {
    state.archived = true;
  } else if (request.method === 'organization.update') {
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
    state.values = restored?.values ?? { ...previous.values, ...request.params.changes };
    state.archived = restored?.archived ?? previous.archived;
    if (restored && !state.archived && subject.kind === 'role' && organizationWorker(tx, subject.id)?.archived) {
      return failure(commandId, 'INVALID_ARGUMENT', 'params.restoreVersion.archived');
    }
    const invalid = validateOrganizationValues(tx, subject, state.values);
    if (invalid) return failure(commandId, 'INVALID_ARGUMENT', (restored ? 'params.restoreVersion.' : 'params.changes.') + invalid);
  } else {
    const settings = restored ? restored.settings : request.params.settings;
    if (settings) {
      const invalid = validateSettings(settings, skill => !!tx.readRow(skillVersionRef(skill)));
      if (invalid) return failure(commandId, 'INVALID_ARGUMENT', (restored ? 'params.restoreVersion.' : 'params.settings.') + invalid);
      state.settings = settings;
      if (restored || !isDeepStrictEqual(settings, previous.settings)) state.settingsVersion = state.version;
    } else {
      delete state.settings;
      delete state.settingsVersion;
    }
  }
  const change = recordChange(tx, request, caller, [state], previous, restoredFrom);
  if (!change) return failure(commandId, 'INVALID_ARGUMENT', 'organization.sourceRole');
  const rows = [{ ref: organizationRef(subject), expectedVersion, next: { version: state.version, value: organizationValue(tx, state) } },
    ...change.changes.rows];
  if (prepared) {
    const ref = roleAvatarRef(prepared.ref.digest);
    if (!tx.readRow(ref)) {
      prepared.publish();
      rows.push({ ref, expectedVersion: 0, next: { version: 1, value: prepared.ref } });
    }
  }
  return { status: 'applied' as const, result: change.summary, changes: {
    rows,
    events: change.changes.events,
  } };
}

// Install these handlers with execute() in the world writer. The caller is the
// authenticated connection or current token, and the preset is loaded before the transaction.
export function organizationHandlers(preset: WorldPreset, definitions: readonly PresetRole[], prepareAvatar?: PrepareAvatar,
  creatorSelection: CreatorAgent = (tx, role, scope) => readAccountBinding(tx, role, scope)?.selection ?? readInheritedLegacyAgent(tx, role, scope)) {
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
        if (request.params.presetId !== preset.id || request.params.workspace.ownerDeviceId !== caller.source.deviceId) {
          return failure(wire.commandId, 'INVALID_ARGUMENT', 'params');
        }
        let applied: ReturnType<typeof applyPreset>;
        try {
          applied = applyPreset(request, caller, preset, definitions);
        } catch (reason) {
          const error = reason as Partial<CommandError> | null;
          if (error?.code !== 'INVALID_ARGUMENT' || !error.location) throw reason;
          return failure(wire.commandId, error.code, error.location);
        }
        const byRef = new Map(applied.changes.rows.map(row => [JSON.stringify(row.ref), row.next]));
        const seeded = { ...tx, readRow: (ref: RowChange['ref']) => byRef.get(JSON.stringify(ref)) ?? tx.readRow(ref) };
        const subjects: OrganizationSubject[] = [{ kind: 'world', id: world.worldId }, { kind: 'node', id: preset.businessKey },
          ...applied.result.roles.map(({ address }) => ({ kind: 'role' as const, id: address.roleId }))];
        const change = recordChange(seeded, request, caller, subjects.map(subject => organizationObject(seeded, subject)!));
        if (!change) return failure(wire.commandId, 'INVALID_ARGUMENT', 'organization.sourceRole');
        return { status: 'applied', result: applied.result, changes: {
          rows: [...applied.changes.rows, ...change.changes.rows],
          events: [...applied.changes.events, ...change.changes.events],
        } };
      }
      if (!canAccess(tx, request.target, caller)) return failure(wire.commandId, 'ACCESS_DENIED', 'organization.caller');
      const worldRef = organizationRef({ kind: 'world', id: tx.world.worldId });
      const world = tx.readRow(worldRef);
      if (!world) return failure(wire.commandId, 'NOT_FOUND', 'organization.world');
      const { kind, id, displayName, executionScope, responsibility } = request.params;
      const subject = { kind, id };
      const ref = organizationRef(subject);
      if (tx.readRow(ref)) return failure(wire.commandId, 'WRITE_CONFLICT', 'params.id');
      const values = { displayName, executionScope, ...(responsibility !== undefined && { responsibility }) };
      const invalid = validateOrganizationValues(tx, subject, values);
      if (invalid) return failure(wire.commandId, 'INVALID_ARGUMENT', 'params.' + invalid);
      const state = { subject, version: 1, archived: false, values };
      const change = recordChange(tx, request, caller, [state]);
      if (!change) return failure(wire.commandId, 'INVALID_ARGUMENT', 'organization.sourceRole');
      const rows: RowChange[] = [{ ref, expectedVersion: 0, next: { version: 1, value: organizationValue(tx, state) } }];
      if (kind === 'role') {
        const requested = request.params.selection;
        const inherited = caller.session && creatorSelection(tx, caller.session.role, readExecutionScope(tx.world.worldId, caller.session));
        const selection = requested ?? inherited;
        if (selection) {
          const previous = inherited?.accountRef === selection.accountRef ? inherited : undefined;
          const appointment = appointCreatedRole(tx, wire.commandId, { ...tx.world, roleId: id },
            readExecutionScope(tx.world.worldId, executionScope), selection, 0, previous);
          if ('error' in appointment) return appointment;
          rows.push(...appointment.rows);
          if (!requested && readRegisteredAccount(tx, selection.accountRef))
            rows.push(inheritedBindingChange({ ...tx.world, roleId: id }, readExecutionScope(tx.world.worldId, executionScope)));
        }
        // This is the legacy roster projection. The authoritative new object has its own version.
        rows.push({ ref: worldRef, expectedVersion: world.version, next: { version: world.version,
          value: { ...world.value, roleIds: [...world.value.roleIds as string[], id] } } });
      }
      return { status: 'applied', result: { kind, id, version: state.version },
        changes: { rows: [...rows, ...change.changes.rows], events: change.changes.events } };
    },
  };
  function versioned(method: Mutation['method']): CommandHandler {
    return {
      versionedRow: wire => organizationRef((wire as Mutation).params.subject),
      decide(tx, wire, caller) {
        if (wire.method !== method) throw new Error('Wrong organization handler');
        return changeObject(tx, wire as Mutation, caller, prepareAvatar);
      },
    };
  }
  return {
    'organization.create': create,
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
      const businessId = row.value.businessId;
      const office = row.value.office ?? (typeof businessId === 'string' ?
        tx.readRow(organizationRef({ kind: 'node', id: businessId }))?.value.workspace : undefined);
      return office ? { version: row.version, value: office as WorkspaceRef } : undefined;
    }
    const state = atVersion(tx, subject, version);
    return state?.values.office && { version: state.version, value: state.values.office };
  },
  roots(tx, scope, version) {
    if (scope.worldId !== tx.world.worldId || scope.scope !== 'business' || !scope.businessId) return;
    const state = atVersion(tx, { kind: 'node', id: scope.businessId }, version);
    return state?.values.roots && { version: state.version, value: state.values.roots };
  },
  settings(tx, role, scope, _relationId, version) {
    if (!sameWorld(tx.world, role) || scope.worldId !== tx.world.worldId) return;
    const state = atVersion(tx, { kind: 'role', id: role.roleId }, version);
    return state?.settings && { version: state.settingsVersion!, value: state.settings };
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
