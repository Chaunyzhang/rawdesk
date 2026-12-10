import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import type {
  ActivityEvent, ActivitySnapshot, ActivityUpdate, ExclusivePosition,
  RecordSourceRef, RoleAddress, SnapshotPosition,
} from '@rawdesk/contracts/base';
import type { DeliveryLookup, InterruptStatusLookup } from '@rawdesk/contracts/intervention';
import type { HandoffStatus, RoundRef } from '@rawdesk/contracts/round';
import type { MailboxRef } from '@rawdesk/contracts/work';
import {
  openRoleActivityRead, type ActivityScope, type RoleChangeRecord,
} from '@rawdesk/sqlite-store/role-activity-read';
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
  limit?: number;
  kinds?: readonly string[];
  excludeKinds?: readonly string[];
  includeRoleSnapshots?: boolean;
  maxBytes?: number;
  // Session release belongs to the session handoff owner. Process exit alone
  // is insufficient to report a safe release of a recoverable session.
  readVersion?: (round: RoundRef) => object | undefined;
  readHandoff?: (round: RoundRef) => HandoffStatus | undefined;
  readRoleEvidence?: (role: RoleAddress, round: RoundRef, reader: Reader) => object | undefined;
  projectEvent?: (event: ActivityEvent, reader: Reader, firstPage: boolean) => ActivityEvent | undefined;
};
export type ActivitySubscribeRead = Omit<ActivityRead, 'cursor'> & { after: ExclusivePosition };

const pageSize = 100;

function sourceRef(holder: RecordSourceRef['holder'], sourceId: string, recordId?: string): RecordSourceRef {
  return { holder: { deviceId: holder.deviceId, instanceId: holder.instanceId }, sourceId, ...(recordId && { recordId }) };
}

function holdingWorld(role: RoleAddress) {
  const { worldId, deviceId, instanceId } = role;
  return { worldId, deviceId, instanceId };
}

function chat(role: RoleAddress): RoleChatAddress {
  return { role, conversationId: 'owner/' + role.roleId };
}

function mailChat(mail: MailboxRef): RoleChatAddress {
  return { role: mail.role, conversationId: mail.conversationId, messageId: mail.messageId };
}

function projectRole(db: DatabaseSync, reader: Reader, facts: RoleFacts, { readHandoff, readVersion, readRoleEvidence }: ActivityRead) {
  const { role, worker, definition, occupant, attempt, vendor, account, waits, occurrences, resources,
    children, originalRequests, dispatch, exit, deliveries, work, interrupt } = facts;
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
  const access = {
    canRead: reader.canRead,
    canFollow: () => true,
    ...(reader.readOriginal && { readOriginal: reader.readOriginal }),
  };
  const remoteExecution = round && readRoleEvidence?.(role, round, reader);
  return {
    role, chat: chat(role), state, archived,
    displayName: definition?.value.organization?.values.displayName ?? definition?.value.displayName,
    worker: worker?.value,
    organizationVersion: definition?.version, workerVersion: worker?.version,
    occupancyGeneration: occupant?.occupancyGeneration, sessionId: occupant?.sessionId, execution: occupant?.execution,
    vendorConnectionGeneration: vendor?.vendorConnectionGeneration, vendorRound: vendor,
    ...(round && { round, interrupt }), attemptState: attempt?.state,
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
      count: deliveries.length,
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
  resumeAfter?: ExclusivePosition;
  committedThrough?: number;
  organizationVersion?: number;
  originalsThrough?: number;
  baseOrdinal?: number;
  roles: RoleActivity[];
  events: ActivityEvent[];
}

export function validateExclusivePosition(after: ExclusivePosition): ExclusivePosition {
  if (after && typeof after === 'object' && Number.isSafeInteger(after.commitSequence) && after.commitSequence >= 0) {
    if (after.atCommitEnd === true && after.ordinal === undefined) {
      return { commitSequence: after.commitSequence, atCommitEnd: true };
    }
    if (after.atCommitEnd === undefined && typeof after.ordinal === 'number' &&
        Number.isSafeInteger(after.ordinal) && after.ordinal >= 0) {
      return { commitSequence: after.commitSequence, ordinal: after.ordinal };
    }
  }
  throw Object.assign(new Error('params.after'), { code: 'INVALID_ARGUMENT', location: 'params.after', retry: 'correctInput' });
}

function cursorFor(scope: ActivityScope, watermark: number, event: ActivityEvent & { ordinal: number }, snapshotId: string) {
  return Buffer.from(JSON.stringify([scope.world.deviceId, scope.world.instanceId, scope.world.worldId,
    scope.roleId ?? null, scope.assignmentId ?? null, watermark, event.commitSequence, event.ordinal, event.eventId, snapshotId])).toString('base64url');
}

function eventBoundary(read: ActivityRead, committedThrough: number): {
  watermark: number; sequence: number; ordinal?: number; id?: string; snapshotId?: string;
} {
  if (read.cursor === undefined) return { watermark: committedThrough, sequence: committedThrough };
  try {
    const { scope } = read;
    const [deviceId, instanceId, worldId, roleId, assignmentId, watermark, sequence, ordinal, id, snapshotId] =
      JSON.parse(Buffer.from(read.cursor, 'base64url').toString());
    if (equal(scope.world, { deviceId, instanceId, worldId }) &&
        roleId === (scope.roleId ?? null) && assignmentId === (scope.assignmentId ?? null) &&
        Number.isSafeInteger(watermark) && watermark >= 0 && watermark <= committedThrough &&
        Number.isSafeInteger(sequence) && sequence > 0 && sequence <= watermark &&
        Number.isSafeInteger(ordinal) && ordinal >= 0 &&
        typeof id === 'string' && id.length && (snapshotId === undefined || typeof snapshotId === 'string' && snapshotId.length))
      return { watermark, sequence, ordinal, id, snapshotId };
  } catch { /* Invalid or unrelated cursor. */ }
  throw Object.assign(new Error('params.cursor'), { code: 'INVALID_ARGUMENT', location: 'params.cursor', retry: 'correctInput' });
}

function scopeFilter(scope: ActivityScope, read?: ActivityRead): SnapshotPosition['filter'] {
  return {
    ...(scope.roleId !== undefined && { roleId: scope.roleId }),
    ...(scope.assignmentId !== undefined && { assignmentId: scope.assignmentId }),
    ...(read?.limit !== undefined && { limit: read.limit }),
    ...(read?.kinds !== undefined && { kinds: [...read.kinds] }),
    ...(read?.excludeKinds !== undefined && { excludeKinds: [...read.excludeKinds] }),
    ...(read?.includeRoleSnapshots !== undefined && { includeRoleSnapshots: read.includeRoleSnapshots }),
    ...(read?.maxBytes !== undefined && { maxBytes: read.maxBytes }),
  };
}

function rolesAt(db: DatabaseSync, read: ActivityRead, reader: Reader) {
  return reader.readRoles(reader.roleIds())
    .filter(facts => Boolean(facts.definition || facts.worker))
    .map(facts => projectRole(db, reader, facts, read))
    .sort((a, b) => a.role.roleId < b.role.roleId ? -1 : a.role.roleId > b.role.roleId ? 1 : 0);
}

function summarizeDataField(value: unknown, maxString: number): unknown {
  if (typeof value === 'string') return value.length > maxString ? `${value.slice(0, maxString)}...` : value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return `[Array(${value.length})]`;
  if (value && typeof value === 'object') return '[Object]';
  return value;
}

function compactRecord(data: Record<string, unknown>, maxEntries: number, maxString: number, originalBytes: number): Record<string, unknown> {
  const compact: Record<string, unknown> = { _truncated: true, originalBytes };
  let count = 0;
  for (const [key, value] of Object.entries(data)) {
    if (key === '_truncated' || key === 'originalBytes') continue;
    if (count >= maxEntries) break;
    compact[key] = summarizeDataField(value, maxString);
    count += 1;
  }
  return compact;
}

function compactEventForBudget(
  event: ActivityEvent & { ordinal: number },
  measure: (candidate: ActivityEvent & { ordinal: number }) => number,
  maxBytes: number,
): ActivityEvent & { ordinal: number } {
  const originalBytes = Buffer.byteLength(JSON.stringify(event.data));
  for (const [entries, maxString] of [[12, 160], [4, 40], [0, 0]] as const) {
    const candidate = { ...event, data: entries > 0 ? compactRecord(event.data, entries, maxString, originalBytes) : { _truncated: true, originalBytes } };
    if (measure(candidate) <= maxBytes) return candidate;
  }
  return { ...event, data: { _truncated: true, originalBytes } };
}

function compactRoleForBudget(role: RoleActivity): RoleActivity {
  const originalBytes = Buffer.byteLength(JSON.stringify(role));
  const compact: Record<string, unknown> = { role: role.role, _truncated: true, originalBytes };
  for (const [key, value] of Object.entries(role as unknown as Record<string, unknown>)) {
    if (key === 'role' || key === '_truncated' || key === 'originalBytes') continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') compact[key] = value;
  }
  return compact as unknown as RoleActivity;
}

export function readRoleActivity(db: DatabaseSync, viewer: Viewer, read: ActivityRead): RoleActivitySnapshot {
  db.exec('BEGIN');
  try {
    const { scope, cursor } = read;
    const connectionGeneration = typeof read.connectionGeneration === 'function' ? read.connectionGeneration() : read.connectionGeneration;
    const reader = openRoleActivityRead(db, scope, viewer, { staticSnapshot: true });
    const { committedThrough, collection, organizationVersion } = reader;
    const boundary = eventBoundary(read, committedThrough);
    const snapshotId = boundary.snapshotId ?? read.snapshotId;
    const limit = read.limit !== undefined ? Math.max(1, Math.min(pageSize, Math.trunc(read.limit))) : pageSize;
    const maxBytes = read.maxBytes !== undefined ? Math.max(512, Math.trunc(read.maxBytes)) : undefined;
    const kindsSet = read.kinds !== undefined ? new Set(read.kinds) : undefined;
    const excludeKindsSet = read.excludeKinds !== undefined && read.excludeKinds.length > 0 ? new Set(read.excludeKinds) : undefined;
    const wantRoleSnapshots = cursor === undefined
      && !excludeKindsSet?.has('activity.roleSnapshot')
      && (read.includeRoleSnapshots ?? (kindsSet ? kindsSet.has('activity.roleSnapshot') : true));
    const storedKinds = kindsSet
      ? [...kindsSet].filter(k => k !== 'activity.roleSnapshot' && !excludeKindsSet?.has(k))
      : undefined;
    const storedExclude = excludeKindsSet
      ? [...excludeKindsSet].filter(k => k !== 'activity.roleSnapshot')
      : undefined;
    const eventFilter = storedKinds !== undefined || storedExclude?.length
      ? { ...(storedKinds !== undefined && { kinds: storedKinds }), ...(storedExclude?.length && { excludeKinds: storedExclude }) }
      : undefined;
    const filter = scopeFilter(scope, read);
    const baseOrdinal = cursor === undefined ? reader.roleBaseOrdinal(boundary.watermark) : undefined;
    const buildSnapshot = (
      roles: RoleActivity[],
      timelineEvents: (ActivityEvent & { ordinal: number })[],
      more: boolean,
      rolesTruncated: boolean,
      cursorEvent?: ActivityEvent & { ordinal: number },
    ): RoleActivitySnapshot => ({
      ...(cursor === undefined && organizationVersion !== undefined && { organizationVersion }),
      ...(cursor === undefined && collection && { originalsThrough: collection.throughSequence }),
      ...(cursor === undefined && { committedThrough: boundary.watermark }),
      ...(cursor === undefined && { resumeAfter: { commitSequence: boundary.watermark, atCommitEnd: true } }),
      ...(baseOrdinal !== undefined && { baseOrdinal }),
      position: {
        target: scope.world,
        filter,
        snapshotId,
        connectionGeneration,
        watermark: boundary.watermark,
        complete: cursor === undefined && !more && !rolesTruncated,
        ...(more && cursorEvent && { nextCursor: cursorFor(scope, boundary.watermark, cursorEvent, snapshotId) }),
      },
      roles,
      events: timelineEvents,
    });

    function* matchedEvents() {
      for (const event of reader.events(0, boundary.sequence, boundary.ordinal, boundary.id, eventFilter)) {
        const projected = read.projectEvent ? read.projectEvent(event, reader, cursor === undefined) : event;
        if (!projected) continue;
        if ((kindsSet && !kindsSet.has(projected.kind)) || excludeKindsSet?.has(projected.kind)) continue;
        yield { ...projected, ordinal: event.ordinal };
      }
    }

    if (maxBytes === undefined) {
      let roles = wantRoleSnapshots ? rolesAt(db, read, reader) : [];
      let rolesTruncated = false;
      if (wantRoleSnapshots && kindsSet?.size === 1 && kindsSet.has('activity.roleSnapshot') && read.limit !== undefined && roles.length > limit) {
        roles = roles.slice(0, limit);
        rolesTruncated = true;
      }
      const events: (ActivityEvent & { ordinal: number })[] = [];
      let more = false;
      for (const event of matchedEvents()) {
        if (events.length >= limit) { more = true; break; }
        events.push(event);
      }
      const oldest = events.at(-1);
      return buildSnapshot(roles, events.reverse(), more, rolesTruncated, oldest);
    }

    let iter: ReturnType<typeof matchedEvents> | undefined;
    try {
      iter = matchedEvents();
      const firstStep = iter.next();
      const firstEvent = firstStep.done ? undefined : firstStep.value;

      let roles: RoleActivity[] = [];
      let rolesTruncated = false;
      if (wantRoleSnapshots) {
        let candidateSource = rolesAt(db, read, reader);
        if (kindsSet?.size === 1 && kindsSet.has('activity.roleSnapshot') && read.limit !== undefined && candidateSource.length > limit) {
          candidateSource = candidateSource.slice(0, limit);
          rolesTruncated = true;
        }
        if (candidateSource.length > 0) {
          const firstReserve = firstEvent
            ? Math.min(Math.floor(maxBytes / 2), Buffer.byteLength(JSON.stringify(firstEvent)) + 64)
            : 0;
          const rolesBudget = maxBytes - firstReserve;
          const fitsRoles = (candidateRoles: RoleActivity[]) => {
            const snap = activitySnapshot(buildSnapshot(candidateRoles, [], Boolean(firstEvent), true, firstEvent));
            return Buffer.byteLength(JSON.stringify(snap)) <= rolesBudget;
          };
          for (const role of candidateSource) {
            if (fitsRoles([...roles, role])) {
              roles.push(role);
            } else {
              if (roles.length === 0) {
                const compacted = compactRoleForBudget(role);
                if (fitsRoles([compacted])) roles.push(compacted);
              }
              rolesTruncated = true;
              break;
            }
          }
        }
      }

      const events: (ActivityEvent & { ordinal: number })[] = [];
      let more = false;
      let runningEventsBytes = 0;
      const appendEvent = (rawEvent: ActivityEvent & { ordinal: number }): boolean => {
        if (events.length >= limit) {
          more = true;
          return false;
        }
        const extraComma = (events.length > 0 ? 1 : 0) + (roles.length > 0 ? 1 : 0);
        const measureWith = (evBytes: number, cursorEv: ActivityEvent & { ordinal: number }) => {
          const shell = activitySnapshot(buildSnapshot(roles, [], true, rolesTruncated, cursorEv));
          return Buffer.byteLength(JSON.stringify(shell)) + runningEventsBytes + evBytes + extraComma;
        };
        let ev = rawEvent;
        let evBytes = Buffer.byteLength(JSON.stringify(ev));
        if (measureWith(evBytes, ev) > maxBytes) {
          if (events.length > 0) {
            more = true;
            return false;
          }
          ev = compactEventForBudget(ev, candidate => measureWith(Buffer.byteLength(JSON.stringify(candidate)), candidate), maxBytes);
          evBytes = Buffer.byteLength(JSON.stringify(ev));
        }
        events.push(ev);
        runningEventsBytes += evBytes + (events.length > 1 ? 1 : 0);
        return true;
      };

      if (firstEvent && appendEvent(firstEvent)) {
        for (const event of iter) {
          if (!appendEvent(event)) break;
        }
      }

      const chronological = events.reverse();
      let result = buildSnapshot(roles, chronological, more, rolesTruncated, chronological[0]);
      while (chronological.length > 1 && Buffer.byteLength(JSON.stringify(activitySnapshot(result))) > maxBytes) {
        chronological.shift();
        more = true;
        result = buildSnapshot(roles, chronological, more, rolesTruncated, chronological[0]);
      }
      return result;
    } finally {
      iter?.return?.();
    }
  } finally { db.exec('ROLLBACK'); }
}

// A role entry in the existing activity envelope has a stable key across
// snapshots. In snapshots its commitSequence is the watermark; in incremental
// updates it carries the commitSequence and ordinal of that commit's change.
function roleEvent(
  role: RoleActivity,
  commitSequence: number,
  ordinal: number,
  position: SnapshotPosition,
  organizationVersion: number | undefined,
  originalsThrough: number | undefined,
): ActivityEvent {
  return {
    eventId: JSON.stringify(['activity.roleSnapshot', role.role]),
    kind: 'activity.roleSnapshot',
    commandId: position.snapshotId,
    commitSequence,
    ordinal,
    target: role.role,
    data: { ...role, worldOrganizationVersion: organizationVersion, originalsThrough, position },
  };
}

export function activitySnapshot(snapshot: RoleActivitySnapshot): ActivitySnapshot {
  const baseOrdinal = snapshot.baseOrdinal ?? 0;
  return {
    position: snapshot.position,
    ...(snapshot.resumeAfter && { resumeAfter: snapshot.resumeAfter }),
    ...(snapshot.committedThrough !== undefined && { committedThrough: snapshot.committedThrough }),
    ...(snapshot.originalsThrough !== undefined && { originalsThrough: snapshot.originalsThrough }),
    events: [
      ...snapshot.events,
      ...snapshot.roles.map((role, index) => roleEvent(
        role, snapshot.position.watermark, baseOrdinal + index, snapshot.position,
        snapshot.organizationVersion, snapshot.originalsThrough,
      )),
    ],
  };
}

/**
 * Reads bounded incremental activity updates (`events` + `activity.roleSnapshot`)
 * strictly after an exclusive `(commitSequence, ordinal | atCommitEnd)` cursor.
 */
export function readActivityUpdates(db: DatabaseSync, viewer: Viewer, read: ActivitySubscribeRead): ActivityUpdate {
  const afterPos = validateExclusivePosition(read.after);
  db.exec('BEGIN');
  let eventIter: Iterator<ActivityEvent & { ordinal: number }> | undefined;
  let roleIter: Iterator<RoleChangeRecord> | undefined;
  try {
    const { scope } = read;
    const connectionGeneration = typeof read.connectionGeneration === 'function' ? read.connectionGeneration() : read.connectionGeneration;
    const reader = openRoleActivityRead(db, scope, viewer, { staticSnapshot: true });
    const watermark = reader.committedThrough;
    if (afterPos.commitSequence > watermark) {
      return { events: [], from: afterPos, through: afterPos, caughtUp: true };
    }
    const { organizationVersion, collection } = reader;
    eventIter = reader.eventChangesAfter(afterPos, watermark)[Symbol.iterator]();
    roleIter = reader.roleChangesAfter(afterPos, watermark)[Symbol.iterator]();
    const pullEvent = (): (ActivityEvent & { ordinal: number }) | undefined => {
      while (true) {
        const next = eventIter!.next();
        if (next.done) return undefined;
        const projected = read.projectEvent ? read.projectEvent(next.value, reader, true) : next.value;
        if (projected) return { ...projected, ordinal: next.value.ordinal };
      }
    };
    const pullRole = (): RoleChangeRecord | undefined => {
      const next = roleIter!.next();
      return next.done ? undefined : next.value;
    };
    type Entry =
      | { kind: 'event'; commitSequence: number; ordinal: number; event: ActivityEvent }
      | { kind: 'role'; commitSequence: number; ordinal: number; roleId: string };
    const entries: Entry[] = [];
    let nextEv = pullEvent();
    let nextRole = pullRole();
    while (entries.length <= pageSize && (nextEv !== undefined || nextRole !== undefined)) {
      const pickEvent = nextRole === undefined || (
        nextEv !== undefined &&
        (nextEv.commitSequence < nextRole.commitSequence ||
          (nextEv.commitSequence === nextRole.commitSequence && nextEv.ordinal <= nextRole.ordinal))
      );
      if (pickEvent) {
        entries.push({ kind: 'event', commitSequence: nextEv!.commitSequence, ordinal: nextEv!.ordinal, event: nextEv! });
        nextEv = pullEvent();
      } else {
        entries.push({ kind: 'role', commitSequence: nextRole!.commitSequence, ordinal: nextRole!.ordinal, roleId: nextRole!.roleId });
        nextRole = pullRole();
      }
    }
    const caughtUp = entries.length <= pageSize;
    if (!caughtUp) entries.pop();

    const neededRoleIds = [...new Set(entries.flatMap(entry => entry.kind === 'role' ? [entry.roleId] : []))];
    const projectedRoles = new Map(
      reader.readRoles(neededRoleIds)
        .filter(facts => Boolean(facts.definition || facts.worker))
        .map(facts => [facts.role.roleId, projectRole(db, reader, facts, read)]),
    );
    const position: SnapshotPosition = {
      target: scope.world, filter: scopeFilter(scope), snapshotId: read.snapshotId,
      connectionGeneration, watermark, complete: false,
    };
    const events: ActivityEvent[] = entries.flatMap(entry => {
      if (entry.kind === 'event') return [entry.event];
      const role = projectedRoles.get(entry.roleId);
      if (!role) return [];
      return [roleEvent(role, entry.commitSequence, entry.ordinal, position, organizationVersion, collection.throughSequence)];
    });
    const last = entries.at(-1);
    const through: ExclusivePosition = caughtUp
      ? { commitSequence: watermark, atCommitEnd: true }
      : { commitSequence: last!.commitSequence, ordinal: last!.ordinal };
    return { events, from: afterPos, through, caughtUp };
  } finally {
    // Close active StatementSync.iterate() cursors before ROLLBACK so the WAL read snapshot is released.
    eventIter?.return?.();
    roleIter?.return?.();
    db.exec('ROLLBACK');
  }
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
    a.commitSequence - b.commitSequence || (a.ordinal ?? 0) - (b.ordinal ?? 0) ||
    (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0)) };
}

export function readRoundToolRows(db: DatabaseSync, viewer: Viewer, round: RoundRef) {
  db.exec('BEGIN');
  try {
    const reader = openRoleActivityRead(db, { world: holdingWorld(round.role), roleId: round.role.roleId }, viewer);
    return { committedThrough: reader.committedThrough,
      rows: toolRows(reader.toolSources(round).map(({ source, activity, sourceSequence, scope }) => ({
        source, sourceSequence,
        kind: activity.kind === 'toolResult' ? 'result' : 'call',
        ...(activity.toolCallId !== undefined && { callId: activity.toolCallId }),
        ...(scope && { scope: [...scope, activity.parentToolCallId ?? ''] }),
      }))) };
  } finally { db.exec('ROLLBACK'); }
}

export function readRoleChat(db: DatabaseSync, viewer: Viewer, address: RoleChatAddress, cursor?: string) {
  db.exec('BEGIN');
  try {
    const reader = openRoleActivityRead(db, { world: holdingWorld(address.role), roleId: address.role.roleId }, viewer);
    return reader.mailbox(address.role, address.conversationId, cursor);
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
    const reader = openRoleActivityRead(db, { world: holdingWorld(role), roleId: role.roleId }, viewer);
    const receipt = reader.controls(role, params);
    return { committedThrough: reader.committedThrough,
      receipt: 'roundId' in target && !equal(target, receipt?.round) ? undefined : receipt };
  } finally { db.exec('ROLLBACK'); }
}
