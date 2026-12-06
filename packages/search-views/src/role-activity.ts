import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import type { ActivityEvent, ActivitySnapshot, RecordSourceRef, RoleAddress, SnapshotPosition } from '@rawdesk/contracts/base';
import type { DeliveryLookup, InterruptStatusLookup } from '@rawdesk/contracts/intervention';
import type { HandoffStatus, RoundRef } from '@rawdesk/contracts/round';
import type { MailboxRef } from '@rawdesk/contracts/work';
import { openRoleActivityRead, type ActivityDeliveryReader, type ActivityScope } from '@rawdesk/sqlite-store/role-activity-read';
import { workRecordId } from './original-links.js';
import { toolRows } from './tool-rows.js';

type Viewer = Parameters<typeof openRoleActivityRead>[2];
type Reader = ReturnType<typeof openRoleActivityRead>;
type RoleFacts = ReturnType<Reader['readRole']>;

export type RoleChatAddress = { role: RoleAddress; conversationId: string; messageId?: string };
export type ActivityRead = {
  scope: ActivityScope;
  snapshotId: string;
  connectionGeneration: number | (() => number);
  cursor?: string;
  afterSequence?: number;
  // Session release belongs to the session handoff owner. Process exit alone
  // is insufficient to report a safe release of a recoverable session.
  readVersion?: (round: RoundRef) => object | undefined;
  readHandoff?: (round: RoundRef) => HandoffStatus | undefined;
  readRoleEvidence?: (role: RoleAddress, round: RoundRef, reader: Reader) => object | undefined;
  projectEvent?: (event: ActivityEvent, reader: Reader, firstPage: boolean) => ActivityEvent | undefined;
};

const pageSize = 100;

function sourceRef(holder: RecordSourceRef['holder'], sourceId: string, recordId?: string): RecordSourceRef {
  return { holder: { deviceId: holder.deviceId, instanceId: holder.instanceId }, sourceId, ...(recordId && { recordId }) };
}

function holdingCompany(role: RoleAddress) {
  const { companyId, deviceId, instanceId } = role;
  return { companyId, deviceId, instanceId };
}

function chat(role: RoleAddress): RoleChatAddress {
  return { role, conversationId: 'owner/' + role.roleId };
}

function mailChat(mail: MailboxRef): RoleChatAddress {
  return { role: mail.role, conversationId: mail.conversationId, messageId: mail.messageId };
}

function projectRole(db: DatabaseSync, reader: Reader, facts: RoleFacts, { readHandoff, readVersion, readRoleEvidence }: ActivityRead) {
  const { role, worker, definition, occupant, attempt, vendor, account, waits, occurrences, resources,
    children, originalRequests, dispatch, processed, exit, deliveries, work } = facts;
  const round = attempt?.binding.round;
  const evidence = round && readHandoff?.(round);
  const handoff = evidence && equal(evidence.target.round, round) && (!vendor ||
    (evidence.target.vendorSessionId === vendor.vendorSessionId &&
      evidence.target.vendorConnectionGeneration === vendor.vendorConnectionGeneration &&
      (vendor.vendorRoundId === undefined || evidence.target.vendorRoundId === vendor.vendorRoundId))) ? evidence : undefined;
  const archived = worker?.value.archived === true || definition?.value.archived === true || definition?.value.organization?.archived === true;
  const live = resources.filter(resource => !resource.end);
  const hiddenChildren = new Set<string>();
  for (const { subagentId, target, startSourceRef } of children) {
    if (startSourceRef && !reader.canReadSourceRef(target.round.attemptId, startSourceRef)) hiddenChildren.add(subagentId);
  }
  for (const { resource } of resources) {
    if (resource.kind === 'subagent' && resource.subagentId &&
      !reader.canReadSourceRef(resource.target.round.attemptId, resource.sourceRef)) hiddenChildren.add(resource.subagentId);
  }
  const hiddenNative = children.filter(child => hiddenChildren.has(child.subagentId));
  const visibleProvider = (request: NonNullable<typeof originalRequests>['provider'][number]) =>
    !request.child || !hiddenNative.some(child => child.target.round.attemptId === round?.attemptId &&
      child.child.taskId === request.child!.taskId && child.child.taskGeneration === request.child!.taskGeneration);
  const visibleResource = ({ subagentId, target, kind, sourceRef, requestId }: HandoffStatus['blockers'][number]) =>
    (!subagentId || !hiddenChildren.has(subagentId)) && reader.canReadSourceRef(target.round.attemptId, sourceRef) &&
    (kind !== 'queuedInput' || reader.mailIsVisible(requestId)) &&
    (kind !== 'approval' || reader.canReadAction(requestId) && reader.canReadId(requestId) && reader.canReadRequest(target.round.attemptId, requestId));
  const blockerMap = new Map(live.map(({ resource }) => [blockerKey(resource), resource]));
  for (const request of originalRequests?.blocking ?? []) {
    if (!request.target || !visibleProvider(request)) continue;
    const unconfirmed = request.closed || request.answerReceipt?.state === 'possiblySent' ||
      attempt?.terminalSourceId || attempt?.state === 'needsReconciliation' || attempt?.state === 'terminated';
    const resource: HandoffStatus['blockers'][number] = { kind: 'approval', target: request.target,
      requestId: request.vendorRequestId, sourceRef: request.sourceRef, state: unconfirmed ? 'unconfirmed' : 'live' };
    const key = blockerKey(resource);
    if (!blockerMap.has(key)) blockerMap.set(key, resource);
  }
  for (const blocker of handoff?.blockers ?? []) blockerMap.set(blockerKey(blocker), blocker);
  let state = attempt?.state ?? 'unknown';
  if (archived) state = 'archived';
  else if (attempt?.state !== 'starting' && attempt?.state !== 'inRound' && attempt?.state !== 'waitingOwner') {
    if (handoff?.state === 'pendingRecovery' || attempt?.state === 'needsReconciliation') state = 'needsReconciliation';
    else if (account?.state === 'loginRequired') state = 'loginRequired';
    else if (handoff?.state === 'released' && attempt?.state === 'idle' && attempt.terminalSourceId &&
      !blockerMap.size && !originalRequests?.pending) state = 'idleReleased';
    else if (waits.length) state = 'waitingCondition';
  }
  const access = { canRead: reader.canRead, canFollow: () => true };
  const remoteExecution = round && readRoleEvidence?.(role, round, reader);
  return {
    role, chat: chat(role), state, archived,
    displayName: definition?.value.organization?.values.displayName ?? definition?.value.displayName,
    worker: worker?.value,
    organizationVersion: definition?.version, workerVersion: worker?.version,
    occupancyGeneration: occupant?.occupancyGeneration, sessionId: occupant?.sessionId, execution: occupant?.execution,
    vendorConnectionGeneration: vendor?.vendorConnectionGeneration, vendorRound: vendor,
    ...(round && { round, interrupt: reader.controls(role, { attemptId: round.attemptId }) }), attemptState: attempt?.state,
    ...(round && readVersion && { version: readVersion(round) }),
    ...(remoteExecution && { remoteExecution }),
    terminalSourceId: attempt?.terminalSourceId, verifiedExit: exit, paused: dispatch?.paused,
    accountState: account?.state,
    waits: waits.map(({ waitId, round, seenThrough, nextDueAtMs }) => ({ waitId, round, seenThrough, nextDueAtMs })),
    occurrences: occurrences.map(({ occurrenceId, kind, dueAtMs, receipt, waitId }) =>
      ({ occurrenceId, kind, dueAtMs, receipt, waitId })),
    resources: resources.filter(({ resource }) => visibleResource(resource)),
    children: children.filter(child => !hiddenChildren.has(child.subagentId)),
    blockingCalls: occupant?.sessionId ? [...blockerMap.values()].filter(visibleResource) : [],
    ...(originalRequests && { openRequest: originalRequests.open, providerRequests: originalRequests.provider.filter(visibleProvider),
      reconciliations: originalRequests.reconciliations }),
    ...(handoff && { handoffState: handoff.state, streamPositions: handoff.positions }),
    work: work.map(({ assignment, claim, state, actions, deliveries, todos, graph }) => ({
      assignment: assignment.value, version: assignment.version, claim: claim?.value, state: state?.value,
      actions: actions.map(({ value }) => value), todos, graph,
      deliveries: deliveries.map(({ value }) => ({ delivery: value, chat: mailChat(value.mail),
        source: sourceRef(role, value.deliveryId, workRecordId(db, value, access)) })),
      chat: mailChat(assignment.value.origin),
      source: sourceRef(role, assignment.value.assignmentId, workRecordId(db, assignment.value, access)),
    })),
    unreadDeliveries: {
      count: deliveries.length, processedThrough: processed,
      items: deliveries.map(({ delivery, mail, receipt, deliveryId, assignmentId, sourceSequence }) => ({
        deliveryId, assignmentId, mail, sourceSequence, receipt, chat: mailChat(mail),
        source: sourceRef(role, deliveryId, workRecordId(db, delivery, access)),
      })),
    },
  };
}

function blockerKey(blocker: HandoffStatus['blockers'][number]) {
  return JSON.stringify([blocker.target.round.attemptId, blocker.kind,
    blocker.kind === 'subagent' ? blocker.subagentId ?? blocker.requestId : blocker.requestId]);
}

export type RoleActivity = ReturnType<typeof projectRole>;

export interface RoleActivitySnapshot {
  position: SnapshotPosition;
  organizationVersion?: number;
  originalsThrough?: number;
  roles: RoleActivity[];
  events: ActivityEvent[];
}

function cursorFor(scope: ActivityScope, watermark: number, event: ActivityEvent, snapshotId: string) {
  return Buffer.from(JSON.stringify([scope.company.deviceId, scope.company.instanceId, scope.company.companyId,
    scope.roleId ?? null, scope.assignmentId ?? null, watermark, event.commitSequence, event.eventId, snapshotId])).toString('base64url');
}

function eventBoundary(read: ActivityRead, committedThrough: number): { watermark: number; sequence: number; id?: string; snapshotId?: string } {
  if (read.cursor === undefined) return { watermark: committedThrough, sequence: committedThrough };
  try {
    const { scope } = read;
    const [deviceId, instanceId, companyId, roleId, assignmentId, watermark, sequence, id, snapshotId] =
      JSON.parse(Buffer.from(read.cursor, 'base64url').toString());
    if (read.afterSequence === undefined && equal(scope.company, { deviceId, instanceId, companyId }) &&
        roleId === (scope.roleId ?? null) && assignmentId === (scope.assignmentId ?? null) &&
        Number.isSafeInteger(watermark) && watermark <= committedThrough &&
        Number.isSafeInteger(sequence) && sequence > 0 && sequence <= watermark &&
        typeof id === 'string' && id.length && (snapshotId === undefined || typeof snapshotId === 'string' && snapshotId.length))
      return { watermark, sequence, id, snapshotId };
  } catch { /* Invalid or unrelated cursor. */ }
  throw Object.assign(new Error('params.cursor'), { code: 'INVALID_ARGUMENT', location: 'params.cursor', retry: 'correctInput' });
}

function rolesAt(db: DatabaseSync, read: ActivityRead, reader: Reader) {
  return reader.roleIds().flatMap(id => {
    const facts = reader.readRole(id);
    if (!facts.definition && !facts.worker) return [];
    return [projectRole(db, reader, facts, read)];
  });
}

export function readRoleActivity(db: DatabaseSync, viewer: Viewer, read: ActivityRead): RoleActivitySnapshot {
  db.exec('BEGIN');
  try {
    const { scope, cursor, afterSequence } = read;
    const connectionGeneration = typeof read.connectionGeneration === 'function' ? read.connectionGeneration() : read.connectionGeneration;
    const reader = openRoleActivityRead(db, scope, viewer);
    const { committedThrough, collection, organizationVersion } = reader;
    const boundary = eventBoundary(read, committedThrough);
    const snapshotId = boundary.snapshotId ?? read.snapshotId;
    const events: ActivityEvent[] = [];
    for (const event of reader.events(afterSequence ?? 0, boundary.sequence, boundary.id)) {
      const projected = read.projectEvent ? read.projectEvent(event, reader, cursor === undefined) : event;
      if (!projected) continue;
      events.push(projected);
      if (afterSequence === undefined && events.length > pageSize) break;
    }
    const more = events.length > pageSize && afterSequence === undefined;
    if (more) events.pop();
    const filter = { ...(scope.roleId !== undefined && { roleId: scope.roleId }),
      ...(scope.assignmentId !== undefined && { assignmentId: scope.assignmentId }) };
    return {
      ...(cursor === undefined && organizationVersion !== undefined && { organizationVersion }),
      ...(cursor === undefined && collection && { originalsThrough: collection.throughSequence }),
      position: { target: scope.company, filter, snapshotId, connectionGeneration, watermark: boundary.watermark,
        complete: cursor === undefined && !more && afterSequence === undefined,
        ...(more && { nextCursor: cursorFor(scope, boundary.watermark, events.at(-1)!, snapshotId) }) },
      roles: cursor === undefined ? rolesAt(db, read, reader) : [],
      events: events.reverse(),
    };
  } finally { db.exec('ROLLBACK'); }
}

// A role entry in the existing activity envelope has a stable key across
// snapshots. Its commit sequence is the transaction that read the projection.
function roleEvent(snapshot: RoleActivitySnapshot, role: RoleActivity): ActivityEvent {
  const { position, originalsThrough, organizationVersion } = snapshot;
  return { eventId: JSON.stringify(['activity.roleSnapshot', role.role]), kind: 'activity.roleSnapshot',
    commandId: position.snapshotId, commitSequence: position.watermark, target: role.role,
    data: { ...role, companyOrganizationVersion: organizationVersion, originalsThrough, position } };
}

export function activitySnapshot(snapshot: RoleActivitySnapshot): ActivitySnapshot {
  return { position: snapshot.position, events: [...snapshot.events, ...snapshot.roles.map(role => roleEvent(snapshot, role))] };
}

// The subscriber advances its cursor after delivering this transaction's
// full batch. It passes that cursor back into the same read as afterSequence.
export function activityUpdates(snapshot: RoleActivitySnapshot, afterSequence: number): ActivityEvent[] {
  if (snapshot.position.watermark <= afterSequence) return [];
  return activitySnapshot(snapshot).events;
}

// Use on a single query's display collection. Closure comes from the
// archived fact, independently of membership in any returned list.
export function mergeRoleSnapshots(previous: RoleActivitySnapshot, next: RoleActivitySnapshot): RoleActivitySnapshot {
  const current = previous.position, incoming = next.position;
  if (!equal(current.target, incoming.target) || !equal(current.filter, incoming.filter))
    throw new Error('Activity snapshots have different scopes');
  if (incoming.connectionGeneration < current.connectionGeneration || incoming.watermark < current.watermark ||
      (incoming.connectionGeneration === current.connectionGeneration && incoming.watermark === current.watermark &&
        current.complete && !incoming.complete)) return previous;
  if (incoming.complete) return next;
  const roles = new Map(previous.roles.map(value => [value.role.roleId, value]));
  for (const role of next.roles) roles.set(role.role.roleId, role);
  const events = new Map(previous.events.map(value => [value.eventId, value]));
  for (const event of next.events) events.set(event.eventId, event);
  return { ...previous, ...next, roles: [...roles.values()], events: [...events.values()].sort((a, b) =>
    a.commitSequence - b.commitSequence || (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0)) };
}

export function readRoundToolRows(db: DatabaseSync, viewer: Viewer, round: RoundRef) {
  db.exec('BEGIN');
  try {
    const reader = openRoleActivityRead(db, { company: holdingCompany(round.role), roleId: round.role.roleId }, viewer);
    return { committedThrough: reader.committedThrough,
      rows: toolRows(reader.toolSources(round).map(({ source, activity, sourceSequence, scope }) => ({
        source, sourceSequence,
        kind: activity.kind === 'toolResult' ? 'result' : 'call',
        ...(activity.toolCallId !== undefined && { callId: activity.toolCallId }),
        ...(scope && { scope: [...scope, activity.parentToolCallId ?? ''] }),
      }))) };
  } finally { db.exec('ROLLBACK'); }
}

export function readRoleChat(db: DatabaseSync, viewer: Viewer, address: RoleChatAddress, readDelivery: ActivityDeliveryReader,
  lookup: DeliveryLookup = { conversationId: address.conversationId }) {
  db.exec('BEGIN');
  try {
    const reader = openRoleActivityRead(db, { company: holdingCompany(address.role), roleId: address.role.roleId }, viewer);
    return reader.mailbox(address.role, address.conversationId, lookup, readDelivery);
  } finally { db.exec('ROLLBACK'); }
}

type InterruptRead = { committedThrough: number; receipt: ReturnType<Reader['controls']> };
export function readRoleInterrupt(db: DatabaseSync, viewer: Viewer, round: RoundRef): InterruptRead;
export function readRoleInterrupt(db: DatabaseSync, viewer: Viewer, role: RoleAddress, lookup: InterruptStatusLookup): InterruptRead;
export function readRoleInterrupt(db: DatabaseSync, viewer: Viewer, target: RoleAddress | RoundRef, lookup?: InterruptStatusLookup): InterruptRead {
  const role = 'roundId' in target ? target.role : target;
  const params = 'roundId' in target ? { attemptId: target.attemptId } : lookup!;
  db.exec('BEGIN');
  try {
    const reader = openRoleActivityRead(db, { company: holdingCompany(role), roleId: role.roleId }, viewer);
    const receipt = reader.controls(role, params);
    return { committedThrough: reader.committedThrough,
      receipt: 'roundId' in target && !equal(target, receipt?.round) ? undefined : receipt };
  } finally { db.exec('ROLLBACK'); }
}
