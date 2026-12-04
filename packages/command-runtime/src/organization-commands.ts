import { isDeepStrictEqual } from 'node:util';
import { isCreateCompanyRequest } from '@rawdesk/contracts/base';
import type { CommandError, CompanyAddress, FailedReceipt, MessageAuthor, WorkspaceRef } from '@rawdesk/contracts/base';
import type {
  OrganizationChanges, OrganizationObject, OrganizationRelation, OrganizationRevision, OrganizationSubject, RevisionList, RoleSettings,
} from '@rawdesk/contracts/organization';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { SessionToken } from '@rawdesk/contracts/work';
import { applyPreset, companyAddressFor, type CompanyPreset, type PresetRole } from '@rawdesk/organization/preset';
import {
  organizationObject, organizationRef, organizationValue, organizationWorker, validateOrganizationValues, type OrganizationReader,
} from '@rawdesk/organization/relations';
import { validateSettings } from '@rawdesk/organization/settings';
import { hasRole } from '@rawdesk/organization/workers';
import { record } from '@rawdesk/owner-inbox/item';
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

function sameCompany(left: CompanyAddress, right: CompanyAddress) {
  return sameInstance(left, right) && left.companyId === right.companyId;
}

function canAccess(tx: OrganizationReader, target: CompanyAddress, caller: OrganizationCaller) {
  if (!sameCompany(target, tx.company)) return false;
  if (caller.principal === 'owner') return sameInstance(caller.source, tx.company);
  const session = caller.session;
  return !!session && !session.revoked && session.role.roleId === caller.subjectId && hasRole(tx, session.role);
}

function failure(commandId: string, code: 'INVALID_ARGUMENT' | 'ACCESS_DENIED' | 'NOT_FOUND' | 'WRITE_CONFLICT',
  location: string): FailedReceipt {
  const retry = code === 'WRITE_CONFLICT' ? 'reconcileFirst' : code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none';
  return { status: 'failed', commandId, error: { code, location, retry, correlationId: commandId } };
}

function changedFields(previous: OrganizationObject | undefined, state: OrganizationObject): string[] {
  const before = previous?.values ?? {};
  const after = state.values;
  const fields = new Set([...Object.keys(before), ...Object.keys(after)] as (keyof typeof after)[]);
  const changes: string[] = [...fields].filter(key => !isDeepStrictEqual(before[key], after[key]));
  if (previous?.archived !== state.archived && (previous || state.archived)) changes.push('archived');
  const oldSettings = previous?.settings ?? {};
  const newSettings = state.settings ?? {};
  const settings = new Set([...Object.keys(oldSettings), ...Object.keys(newSettings)] as (keyof RoleSettings)[]);
  changes.push(...[...settings].filter(key => !isDeepStrictEqual(oldSettings[key], newSettings[key])).map(key => 'settings.' + key));
  return changes;
}

function workspaceLabel(workspace: WorkspaceRef | undefined) {
  if (!workspace) return '未设置';
  return `${workspace.rootId}/${workspace.relativePath}（设备 ${workspace.ownerDeviceId}）`;
}

function relationLabel(relation: OrganizationRelation) {
  const { relationId, kind, from, to, responsibility } = relation;
  return `${relationId}（${from.kind} ${from.id} → ${to.kind} ${to.id}，${kind}${responsibility === undefined ? '' : '，' + responsibility}）`;
}

function relationDiff(before: OrganizationRelation[] | undefined, after: OrganizationRelation[] = []) {
  if (before === undefined && after.length === 0) return '未设置 → 无关系';
  const oldEdges = new Map(before?.map(edge => [edge.relationId, edge]));
  const newEdges = new Map(after.map(edge => [edge.relationId, edge]));
  const changes = [];
  for (const [id, edge] of oldEdges) {
    const next = newEdges.get(id);
    if (!next) changes.push('删除 ' + relationLabel(edge));
    else if (!isDeepStrictEqual(edge, next)) changes.push(`修改 ${relationLabel(edge)} → ${relationLabel(next)}`);
  }
  for (const [id, edge] of newEdges) {
    if (!oldEdges.has(id)) changes.push('新增 ' + relationLabel(edge));
  }
  return changes.length ? changes.join('；') : '关系内容相同，更新了顺序或集合';
}

function valueLabel(value: unknown) {
  if (value === undefined) return '未设置';
  const text = JSON.stringify(value);
  return text.length <= 160 ? text : text.slice(0, 160) + '…（完整内容见修订）';
}

function describeField(field: string, state: OrganizationObject, prior?: OrganizationObject) {
  if (field === 'archived') return state.archived ? 'archived：在册 → 已撤回' : 'archived：已撤回 → 在册';
  if (field === 'relations') return 'relations：' + relationDiff(prior?.values.relations, state.values.relations);
  if (field === 'office' || field === 'defaultRoot') {
    return `${field}：${workspaceLabel(prior?.values[field])} → ${workspaceLabel(state.values[field])}`;
  }
  if (field === 'roots') {
    const list = (roots: OrganizationChanges['roots']) => roots === undefined ? '未设置' :
      `首选 ${workspaceLabel(roots.preferredRoot)}，全部 ${roots.roots.map(({ kind, workspace }) => kind + ' ' + workspaceLabel(workspace)).join('、')}`;
    return `roots：${list(prior?.values.roots)} → ${list(state.values.roots)}`;
  }
  if (field.startsWith('settings.')) {
    const key = field.slice('settings.'.length) as keyof RoleSettings;
    return `${field}：${valueLabel(prior?.settings?.[key])} → ${valueLabel(state.settings?.[key])}`;
  }
  const key = field as keyof OrganizationChanges;
  return `${field}：${valueLabel(prior?.values[key])} → ${valueLabel(state.values[key])}`;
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
  const company = tx.company;
  const author: MessageAuthor = { ...company, kind: caller.principal, subjectId: caller.subjectId };
  const itemId = JSON.stringify(['organization.changed', caller.source.deviceId, caller.principal, caller.subjectId,
    caller.sourceGeneration, request.commandId]);
  const revisions = states.map(state => describeRevision(state, author, itemId, changedFields(prior, state), prior, restoredFrom));
  const subject = states[0]!.subject;
  const organization = tx.readRow(organizationRef({ kind: 'company', id: company.companyId }));
  const roleIds = organization?.value.roleIds as string[] | undefined;
  const sourceId = caller.session?.role.roleId ?? (subject.kind === 'role' ? subject.id : undefined) ??
    roleIds?.[0] ?? states.find(state => state.subject.kind === 'role')?.subject.id;
  if (!sourceId) return undefined;
  const sourceRole = { ...company, roleId: sourceId };
  // A pre-Stage-2 row has no revision audit. Record who captured its baseline with
  // this edit, and leave the historical author's identity unclaimed.
  const baseline = prior && !readOrganizationRevision(tx, prior.subject, prior.version)
    ? describeRevision(prior, author, itemId, []) : undefined;
  const body = [
    `${author.kind === 'owner' ? '老板' : '岗位'} ${author.subjectId} 提交了组织变更。`,
    ...revisions.map(({ summary, state }) => `${summary.subject.kind} ${summary.subject.id}，版本 ${summary.version}` +
      (summary.restoredFrom === undefined ? '' : `（取自版本 ${summary.restoredFrom}）`) +
      (summary.changedFields.length ? '。\n' + summary.changedFields.map(field => describeField(field, state, prior)).join('\n') : '。字段内容相同')),
    ...(baseline ? [`版本 ${baseline.state.version} 是本次保存的旧记录快照，原作者未记录。`] : []),
  ].join('\n');
  // File the notice in the existing owner inbox. Company and role ownership of
  // the change itself stays on the subject and its revision, independently of inbox routing.
  const businessId = states[0]!.values.executionScope?.businessId ?? organization?.value.businessId;
  if (typeof businessId !== 'string') return undefined;
  const item: InboxItem = { businessId, visibility: 'business', itemId, sourceId: itemId, kind: 'organization.changed',
    sourceRole, conversationId: 'owner/' + sourceId, body, status: 'open' };
  return {
    summary: revisions[0]!.summary,
    changes: {
      rows: [...(baseline ? [revisionRow(baseline)] : []), ...revisions.map(revisionRow), ...record(tx, item).rows],
      events: [{ eventId: itemId, commandId: request.commandId, kind: 'organization.changed', target: company,
        data: { revisions: revisions.map(({ summary }) => summary) } }],
    },
  };
}

function changeObject(tx: WriteReader, request: Mutation, caller: OrganizationCaller) {
  const { target, params, expectedVersion, commandId } = request;
  if (!canAccess(tx, target, caller)) return failure(commandId, 'ACCESS_DENIED', 'organization.caller');
  const { subject } = params;
  const previous = organizationObject(tx, subject);
  if (!previous) return failure(commandId, 'NOT_FOUND', 'params.subject');
  if (previous.version !== expectedVersion) return failure(commandId, 'WRITE_CONFLICT', 'expectedVersion');

  const state = { ...previous, version: previous.version + 1 };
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
  return { status: 'applied' as const, result: change.summary, changes: {
    rows: [{ ref: organizationRef(subject), expectedVersion, next: { version: state.version, value: organizationValue(tx, state) } },
      ...change.changes.rows],
    events: change.changes.events,
  } };
}

// Install these handlers with execute() in the company writer. The caller is the
// authenticated connection or current token, and the preset is loaded before the transaction.
export function organizationHandlers(preset: CompanyPreset, definitions: readonly PresetRole[]) {
  const create: CommandHandler = {
    versionedRow(wire) {
      const request = wire as OrganizationRequest<'organization.create'>;
      // Instance creation has no existing object. decide() checks the company ID
      // derived from the authenticated caller, which is unavailable in this hook.
      return isCreateCompanyRequest(request) ? { domain: 'organization.company', id: '' } : organizationRef(request.params);
    },
    decide(tx, wire, caller: OrganizationCaller) {
      const request = wire as OrganizationRequest<'organization.create'>;
      const error = checkOrganizationCreate(request, caller);
      if (error) return { commandId: wire.commandId, status: 'failed', error };
      if (isCreateCompanyRequest(request)) {
        const company = companyAddressFor(request, caller);
        if (!sameCompany(company, tx.company)) return failure(wire.commandId, 'ACCESS_DENIED', 'target');
        const ref = organizationRef({ kind: 'company', id: company.companyId });
        if (tx.readRow(ref)) return failure(wire.commandId, 'WRITE_CONFLICT', 'organization.company');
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
        const subjects: OrganizationSubject[] = [{ kind: 'company', id: company.companyId }, { kind: 'node', id: preset.businessKey },
          ...applied.result.roles.map(({ address }) => ({ kind: 'role' as const, id: address.roleId }))];
        const change = recordChange(seeded, request, caller, subjects.map(subject => organizationObject(seeded, subject)!));
        if (!change) return failure(wire.commandId, 'INVALID_ARGUMENT', 'organization.sourceRole');
        return { status: 'applied', result: applied.result, changes: {
          rows: [...applied.changes.rows, ...change.changes.rows],
          events: [...applied.changes.events, ...change.changes.events],
        } };
      }
      if (!canAccess(tx, request.target, caller)) return failure(wire.commandId, 'ACCESS_DENIED', 'organization.caller');
      const companyRef = organizationRef({ kind: 'company', id: tx.company.companyId });
      const company = tx.readRow(companyRef);
      if (!company) return failure(wire.commandId, 'NOT_FOUND', 'organization.company');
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
        // This is the legacy roster projection. The authoritative new object has its own version.
        rows.push({ ref: companyRef, expectedVersion: company.version, next: { version: company.version,
          value: { ...company.value, roleIds: [...company.value.roleIds as string[], id] } } });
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
        return changeObject(tx, wire as Mutation, caller);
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
    const subject = { kind: 'company' as const, id: tx.company.companyId };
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
    if (scope.companyId !== tx.company.companyId || scope.scope !== 'business' || !scope.businessId) return;
    const state = atVersion(tx, { kind: 'node', id: scope.businessId }, version);
    return state?.values.roots && { version: state.version, value: state.values.roots };
  },
  settings(tx, role, scope, _relationId, version) {
    if (!sameCompany(tx.company, role) || scope.companyId !== tx.company.companyId) return;
    const state = atVersion(tx, { kind: 'role', id: role.roleId }, version);
    return state?.settings && { version: state.settingsVersion!, value: state.settings };
  },
};

function checkRevisionCaller(tx: OrganizationReader, request: OrganizationRequest<'revisions.list' | 'revisions.read'>,
  caller: OrganizationCaller) {
  if (!canAccess(tx, request.target, caller)) throw { error: failure(request.commandId, 'ACCESS_DENIED', 'organization.caller').error };
}

export const organizationRevisionReaders = {
  'revisions.read'(tx: OrganizationReader, request: OrganizationRequest<'revisions.read'>, caller: OrganizationCaller) {
    checkRevisionCaller(tx, request, caller);
    const revision = readOrganizationRevision(tx, request.params.subject, request.params.version);
    if (!revision) throw { error: failure(request.commandId, 'NOT_FOUND', 'params.version').error };
    return revision;
  },
  'revisions.list'(tx: OrganizationReader, request: OrganizationRequest<'revisions.list'>, caller: OrganizationCaller,
    watermark: number, connectionGeneration: number): RevisionList {
    checkRevisionCaller(tx, request, caller);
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
