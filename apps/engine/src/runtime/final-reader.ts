import { messageSource } from '../execution/message-source.js';
import type { firstWorldThreads } from './world-threads.js';
import { controlRoute } from '../execution/host-control.js';
import { peerArtifactAccess, assignmentAttachments, executionAttachments } from '../execution/peer-artifacts.js';
import type { ScopedArtifactRef } from '@rawdesk/contracts/work';
import { BroadcastChannel, MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import { RoundUpdates, type DraftInput, type RoundCommit } from './round-updates.js';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { ApprovalError } from '@rawdesk/approvals/decision';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';
import { readBlindReply } from '@rawdesk/sqlite-store/source-visibility';
import { hasRole } from '@rawdesk/organization/workers';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { LiveResource } from '@rawdesk/contracts/driver';
import { currentRef } from '@rawdesk/occupancy/attempt';
import { occupancyStatus } from '../execution/wake.js';
import { publicAccountRecovery } from '../execution/account-recovery.js';
import { workViews } from '@rawdesk/command-runtime/assignment-commands';
import { readApprovalCard } from '@rawdesk/command-runtime/managed-action';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type { Message } from '@rawdesk/contracts/base';
import type { InterruptReceipt } from '@rawdesk/contracts/intervention';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { OriginalSource, RoundAttempt } from '@rawdesk/contracts/round';
import type { Assignment, Delivery, SessionToken } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { originalId } from '@rawdesk/memory/originals';
import { interruptCommandRef } from '@rawdesk/occupancy/interrupt';
import { readOriginalGraph, workRecordId, type GraphAccess } from '@rawdesk/search-views/original-links';
import {
  worldThreadClient, serveWorldThread, verifyWorld, watermark, type WorldDatabase,
} from '@rawdesk/sqlite-store/world-db';
import { snapshotReader, type WorldRead, type WorldSnapshot } from '@rawdesk/sqlite-store/read-worker';
import { type ApprovalReader, lookupTool } from '../execution/approval-commands.js';
import { mailEvidence } from '../memory/mail-evidence.js';
import { readWorldActivity } from './activity-page.js';
import { canReadEvidence, conversationViewer, readWorldView, type PublicRead } from './world-views.js';
import { failure } from '../execution/broker.js';
import { peerAssignment, type AssignmentRead } from '../execution/peer-mail-read.js';
import { readRoundActivity } from '../execution/round-activity.js';
import {
  missingSourceError, readPendingChanges, readPendingWatermark, resolvePendingChange,
  type FinalEvidence, type PendingSourceRow,
} from '../memory/consume-final.js';
import { observedCapabilities } from '../execution/capabilities.js';
import { type Start, worldFile } from './writer-config.js';

type FinalQuery =
  | { kind: 'speechDraft'; input: DraftInput }
  | { kind: 'peerArtifact'; asset: ScopedArtifactRef; caller: AuthenticatedCaller }
  | ({ kind: 'public' } & PublicRead)
  | { kind: 'snapshot'; query: WorldRead }
  | { kind: 'pendingWatermark' }
  | { kind: 'pendingChanges' }
  | { kind: 'resolvePending'; change: PendingSourceRow }
  | { kind: 'capabilities'; request: HarnessRequest<'occupancy.capabilities'>; caller: AuthenticatedCaller; trustedOwner: boolean }
  | { kind: 'recovery'; request: HarnessRequest<'occupancy.recoveryStatus'>; caller: AuthenticatedCaller; trustedOwner: boolean }
  | { kind: 'roundActivity'; request: WorkRequest<'conversation.readRounds'>; caller: AuthenticatedCaller; trustedOwner: boolean }
  | { kind: 'graph'; request: WorkRequest<'memory.graph'>; caller: AuthenticatedCaller; trustedOwner: boolean }
  | { kind: 'assignment'; request: AssignmentRead; caller: AuthenticatedCaller; trustedOwner: boolean }
  | { kind: 'assignments'; request: WorkRequest<'assignments.list'> }
  | { kind: 'approval'; request: WorkRequest<'approvals.read'>; caller: AuthenticatedCaller; trustedOwner?: boolean; source?: import('../execution/approval-commands.js').ToolObservation; stored?: boolean }
  | { kind: 'controlReadings'; request: WorkRequest<'occupancy.controlReadings'> }
  | { kind: 'status'; request: WorkRequest<'occupancy.interruptStatus'> };


export function createFinalReaders(entry: URL, sharedPort?: MessagePort, takePreloaded?: ReturnType<typeof firstWorldThreads>['take']) {
  const remote = sharedPort && worldThreadClient<FinalQuery, unknown>(sharedPort);
  const finalReaders = new Map<string, ReturnType<typeof worldThreadClient<FinalQuery, unknown>>>();
  let closing = false;
  function finalReader(options: Start, worldId: string) {
    if (closing) throw new Error('World reader is closing');
    if (remote) return remote;
    const path = worldFile(options, worldId);
    const current = finalReaders.get(path);
    if (current) return current;
    const data = { path, world: { ...options.instance, worldId }, channel: options.launch + '/' + worldId, finalReader: true };
    const worker = takePreloaded?.(data) ?? new Worker(entry, { workerData: data });
    const reader = worldThreadClient<FinalQuery, unknown>(worker);
    finalReaders.set(path, reader);
    worker.once('exit', () => {
      if (finalReaders.get(path) === reader) finalReaders.delete(path);
    });
    return reader;
  }
  function worldReader(options: Start, worldId: string) {
    return {
      read: async (query: WorldRead = {}) => finalReader(options, worldId).request({ kind: 'snapshot', query }) as Promise<WorldSnapshot>,
      writerPort() {
        const { port1, port2 } = new MessageChannel();
        serveWorldThread<FinalQuery, unknown>(q => finalReader(options, worldId).request(q), () => {}, port1);
        return port2;
      },
    };
  }
  function closeFinalReaders() {
    closing = true;
    return Promise.all([...finalReaders.values(), ...(remote ? [remote] : [])].map(reader => reader.close()));
  }
  return { finalReader, worldReader, closeFinalReaders };
}
export type FinalReaders = ReturnType<typeof createFinalReaders>;

export function serveFinalReader(options: WorldDatabase & { channel?: string }) {
  const db = new DatabaseSync(options.path, { readOnly: true });
  const { world } = options;
  const notices = options.channel && new BroadcastChannel(options.channel);
  const roundUpdates = new RoundUpdates(signal => { if (notices) notices.postMessage(signal); });
  const commits = options.channel && new BroadcastChannel(options.channel + '/roundCommits');
  if (commits) commits.onmessage = event => roundUpdates.committed(event.data as RoundCommit);
  verifyWorld(db, world);
  const byKey = db.prepare('SELECT * FROM current_rows WHERE domain=? AND id=?');
  function row<T>(domain: string, id: string): T | undefined {
    const result = byKey.get(domain, id);
    return result && JSON.parse(String(result.value_json));
  }
  function required<T>(domain: string, id: string): T {
    const value = row<T>(domain, id);
    if (!value) throw missingSourceError('Missing source ' + domain + '/' + id, { domain, id });
    return value;
  }
  const evidence: FinalEvidence = {
    mail: mailEvidence(db, world.worldId),
    round(source) {
      const { kind, body, scopeId, worldId, scope, occurredAtMs, conversationId, author, approvalAction } =
        required<OriginalRecord & { approvalAction?: OriginalSource }>('execution.finalEvidence', source.sourceId);
      if (kind !== 'result' && kind !== 'action') throw new Error('Invalid round source');
      return { kind, ...(approvalAction && { approvalAction }), context: { body, ...(scopeId !== undefined && { scopeId }), scope, worldId, occurredAtMs, ...(conversationId !== undefined && { conversationId }),
        author: author ?? { ...world, kind: 'role', subjectId: source.round.role.roleId } } };
    },
    approval(approval) {
      const { binding } = required<ManagedAction>('approvals.action', approval.actionId);
      const mail = required<Message>('conversations.message', binding.mailbox.messageId);
      const mapped = db.prepare('SELECT occurred_at_ms FROM memory_message_map WHERE message_id=?').get(mail.messageId);
      const pending = db.prepare(`SELECT payload_json FROM memory_pending_sources
        WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`).get(mail.messageId);
      let occurredAtMs = mapped ? Number(mapped.occurred_at_ms) : undefined;
      if (occurredAtMs === undefined && pending && typeof pending.payload_json === 'string') {
        try {
          const p = JSON.parse(pending.payload_json) as { occurredAtMs?: unknown };
          if (typeof p.occurredAtMs === 'number') occurredAtMs = p.occurredAtMs;
        } catch { /* ignore */ }
      }
      if (occurredAtMs === undefined) {
        const pendingApproval = db.prepare(`SELECT payload_json FROM memory_pending_sources
          WHERE category='approval' AND source_id=? LIMIT 1`).get(approval.approvalId);
        if (pendingApproval && typeof pendingApproval.payload_json === 'string') {
          try {
            const p = JSON.parse(pendingApproval.payload_json) as { occurredAtMs?: unknown };
            if (typeof p.occurredAtMs === 'number') occurredAtMs = p.occurredAtMs;
          } catch { /* ignore */ }
        }
      }
      if (occurredAtMs === undefined) {
        throw missingSourceError('Missing original mail time: ' + mail.messageId, { domain: 'conversations.message', id: mail.messageId });
      }
      return { author: mail.sender, body: mail.body, occurredAtMs, commandId: mail.commandId };
    },
    owner: () => ({ ...world, kind: 'owner', subjectId: 'owner' }),
    event: () => [],
  };
  function access(caller: AuthenticatedCaller, trustedOwner: boolean): GraphAccess {
    const viewer = conversationViewer(world, caller, trustedOwner);
    function visible(record: OriginalRecord) {
      return canReadEvidence(db, viewer, { ...record, recordId: originalId(record) });
    }
    return {
      canFollow: edge => [edge.fromRecordId, edge.toRecordId].every(id => {
        const record = row<OriginalRecord>('memory.original', id);
        return !!record && visible(record);
      }),
      canRead(record) {
        if (!visible(record)) return false;
        if (caller.principal === 'owner') return true;
        const session = (caller as ReturnType<typeof sessionCaller>).session;
        return !!session && isDeepStrictEqual({ ...world, roleId: session.role.roleId }, session.role) &&
          row<SessionToken>('session.token', session.tokenDigest)?.revoked === false;
      },
      canReadPending(pending) {
        if (pending.category === 'blindReply' && pending.conversation_id) {
          try {
            const p = JSON.parse(pending.payload_json) as { replyId?: string };
            return !!(p.replyId && readBlindReply(db, viewer, pending.conversation_id, p.replyId));
          } catch { return false; }
        }
        const source = {
          holder: { deviceId: pending.holder_device_id, instanceId: pending.holder_instance_id },
          sourceId: pending.source_id,
          recordId: pending.record_id,
        };
        if (!canReadEvidence(db, viewer, source)) return false;
        if (pending.message_id && pending.message_id !== pending.source_id &&
            !canReadEvidence(db, viewer, {
              holder: { deviceId: pending.holder_device_id, instanceId: pending.holder_instance_id },
              sourceId: pending.message_id,
            })) return false;
        if (caller.principal === 'owner') return true;
        const session = (caller as ReturnType<typeof sessionCaller>).session;
        return !!session && isDeepStrictEqual({ ...world, roleId: session.role.roleId }, session.role) &&
          row<SessionToken>('session.token', session.tokenDigest)?.revoked === false;
      },
    };
  }
  function snapshot(): WorldSnapshot { return { watermark: watermark(db), rows: [], events: [] }; }
  function append(page: WorldSnapshot, result: ReturnType<typeof byKey.get>) {
    if (result) page.rows.push({ ref: { domain: String(result.domain), id: String(result.id) },
      row: { version: Number(result.version), value: JSON.parse(String(result.value_json)) }, commitSequence: Number(result.commit_sequence) });
  }
  function status(request: WorkRequest<'occupancy.interruptStatus'>) {
    const page = snapshot();
    const ref = interruptCommandRef(request.target, request.params.commandId);
    append(page, byKey.get(ref.domain, ref.id));
    const id = page.rows[0]?.row.value.attemptId;
    if (typeof id === 'string') append(page, byKey.get('occupancy.interrupt', id));
    return page;
  }
  const tx: Pick<TransactionReader, 'world' | 'readRow'> = { world, readRow(ref) {
    const r = byKey.get(ref.domain, ref.id);
    return r && { version: Number(r.version), value: JSON.parse(String(r.value_json)) };
  } };
  function visibleBlockers(reader: ReturnType<typeof openRoleActivityRead>, resources: LiveResource[]) {
    return resources.filter(resource => {
      const id = resource.target.round.attemptId;
      const child = resource.subagentId && row<{ startSourceRef?: string }>('occupancy.subagent', resource.subagentId);
      return (!child || !child.startSourceRef || reader.canReadSourceRef(id, child.startSourceRef)) &&
        reader.canReadSourceRef(id, resource.sourceRef) && (resource.kind !== 'queuedInput' || reader.mailIsVisible(resource.requestId)) &&
        (resource.kind !== 'approval' || reader.canReadAction(resource.requestId) && reader.canReadId(resource.requestId) && reader.canReadRequest(id, resource.requestId));
    });
  }
  const readSnapshot = snapshotReader(db);
  serveWorldThread<FinalQuery, unknown>(query => {
    if (query.kind === 'snapshot') return readSnapshot(query.query);
    if (query.kind === 'public' && (query.request.method === 'activity.query' || query.request.method === 'activity.subscribe')) {
      try {
        return readWorldActivity(db, world, query, {
          connectionGeneration: () => row<{ writerEpoch: number }>('runtime.writer', 'current')?.writerEpoch ?? 1,
        });
      } catch (reason) { throw failure(reason, query.request.commandId); }
    }
    if (query.kind === 'graph') {
      const { request } = query;
      const { recordId, source, ...filter } = request.params;
      // Conversation tools return message IDs. Dispatch and delivery messages
      // are collected under their domain object's source ID.
      let sourceKey = source;
      let localId = source?.sourceId;
      if (recordId && !byKey.get('memory.original', recordId)) {
        let parts;
        try { parts = JSON.parse(recordId); } catch { /* local source ID */ }
        if (Array.isArray(parts) && parts.length === 3 && typeof parts[0] === 'string' && typeof parts[1] === 'string' && typeof parts[2] === 'string' &&
            ((parts[0] === world.deviceId && parts[1] === world.instanceId) || byKey.get('execution.finalEvidence', parts[2]) || row<OriginalSource>('memory.roundSource', parts[2]))) {
          localId = parts[2];
          sourceKey = { holder: { deviceId: parts[0], instanceId: parts[1] }, sourceId: parts[2] };
        } else localId = recordId;
      }
      if (localId && (!sourceKey || (sourceKey.holder.deviceId === world.deviceId && sourceKey.holder.instanceId === world.instanceId))) {
        const mapped = db.prepare('SELECT holder_device_id, holder_instance_id, source_id FROM memory_message_map WHERE message_id=?').get(localId);
        if (mapped) {
          sourceKey = {
            holder: { deviceId: String(mapped.holder_device_id), instanceId: String(mapped.holder_instance_id) },
            sourceId: String(mapped.source_id),
          };
        } else if (row<Message>('conversations.message', localId)) {
          sourceKey = messageSource(db, world, localId);
        }
      }
      if (localId && !sourceKey) sourceKey = row<OriginalSource>('memory.roundSource', localId) ?? row<OriginalSource>('execution.finalEvidence', localId) ?? { holder: world, sourceId: localId };
      const params = sourceKey ? { ...filter, recordId: originalId(sourceKey) } : request.params;
      const grants = access(query.caller, query.trustedOwner);
      const graph = readOriginalGraph(db, { ...request, params }, grants, 1);
      graph.position.filter = request.params;
      return graph;
    }
    db.exec('BEGIN');
    try {
      switch (query.kind) {
        case 'speechDraft':
          roundUpdates.receive({ ...tx, commitSequence: watermark(db), findReceipt: () => undefined }, query.input);
          return {};
        case 'peerArtifact': return peerArtifactAccess(db, world, query.asset, query.caller);
        case 'recovery': {
          const { request, caller } = query;
          try {
            const role = request.target;
            const code = checkHarnessCaller(request, caller);
            if (code) throw localFailure(code, request.commandId);
            if (!isDeepStrictEqual(role, { ...world, roleId: role.roleId })) throw localFailure('INSTANCE_MISMATCH', request.commandId);
            if (!hasRole(tx, role)) throw localFailure('NOT_FOUND', request.commandId);
            const result = publicAccountRecovery(db, { ...tx, commitSequence: watermark(db), findReceipt: () => undefined }, request);
            const reader = openRoleActivityRead(db, { world, roleId: role.roleId }, conversationViewer(world, caller, query.trustedOwner));
            if (result.pendingWakeId && !reader.canReadId(result.pendingWakeId)) delete result.pendingWakeId;
            result.blockers = visibleBlockers(reader, result.blockers);
            return result;
          } catch (reason) { throw failure(reason, request.commandId); }
        }
        case 'public':
          try {
            if (query.request.method === 'occupancy.status') {
              const role = query.request.target as RoleAddress, page = snapshot();
              const ref = currentRef(role);
              append(page, byKey.get(ref.domain, ref.id));
              const id = tx.readRow(ref)?.value.attemptId;
              if (typeof id === 'string') append(page, byKey.get('occupancy.attempt', id));
              append(page, byKey.get('occupancy.dispatch', role.roleId));
              const result = occupancyStatus(page, role);
              return result;
            }
            return readWorldView(db, tx, query, roundUpdates);
          } catch (reason) { throw failure(reason, query.request.commandId); }
        case 'roundActivity': return readRoundActivity(db, query.request, query.caller,
          source => canReadEvidence(db, conversationViewer(world, query.caller, query.trustedOwner),
            { ...source, recordId: originalId(source) }));
        case 'pendingWatermark': return { throughSequence: readPendingWatermark(db) };
        case 'pendingChanges': return readPendingChanges(db);
        case 'resolvePending': return resolvePendingChange(db, query.change, evidence);
        case 'capabilities': {
          const view = openRoleActivityRead(db, { world, roleId: query.request.target.roleId }, conversationViewer(world, query.caller, query.trustedOwner));
          const found = observedCapabilities(db, query.request, view.canReadSourceRef);
          try { return { ...found, remote: controlRoute(tx, found.round, found.session.tree) }; }
          catch { return found; }
        }
        case 'status': return status(query.request);
        case 'controlReadings': {
          const { params: { round }, target, commandId } = query.request;
          const attempt = row<RoundAttempt>('occupancy.attempt', round.attemptId);
          if (!attempt || !isDeepStrictEqual(target, round.role) || !isDeepStrictEqual(attempt.binding.round, round))
            throw localFailure('INVALID_ARGUMENT', commandId);
          return { tree: attempt.tree, lastControl: row<InterruptReceipt>('occupancy.interrupt', round.attemptId) };
        }
        case 'approval': {
          const tx: ApprovalReader = { world, readRow(ref) {
            const r = byKey.get(ref.domain, ref.id);
            return r && { version: Number(r.version), value: JSON.parse(String(r.value_json)) };
          } };
          let observe: string | undefined;
          try {
            const card = readApprovalCard(tx, query.request.params, query.caller, query.stored ? undefined : (tx, id) => {
              if (query.source === undefined) observe = id;
              return lookupTool(query.source)(tx, id);
            });
            if (observe) return { observe, execution: card.action.binding.execution, pinBase: card.action.binding.target.baseSha !== undefined };
            if (!card.report) {
              const attemptId = card.action.binding.originalAction.round.attemptId;
              const speech = db.prepare(`SELECT body, commit_sequence, source_id FROM (
                SELECT value_json ->> '$.body' AS body, commit_sequence, id AS source_id
                  FROM current_rows
                  WHERE domain IN ('execution.finalEvidence','execution.mailSource')
                    AND value_json ->> '$.round.attemptId'=?
                    AND (value_json ->> '$.activity.kind'='speech' OR value_json ->> '$.kind'='reply')
                    AND value_json ->> '$.activity.parentToolCallId' IS NULL
                UNION ALL
                SELECT value_json ->> '$.body' AS body, commit_sequence, value_json ->> '$.sourceId' AS source_id
                  FROM current_rows
                  WHERE domain='memory.original'
                    AND value_json ->> '$.round.attemptId'=?
                    AND value_json ->> '$.kind' IN ('message','reply','assignment','delivery','correction')
                    AND value_json ->> '$.author.kind'='role'
                    AND (value_json ->> '$.sourceId')<>?
                UNION ALL
                SELECT m.value_json ->> '$.body' AS body, p.created_commit_sequence AS commit_sequence, p.source_id AS source_id
                  FROM memory_pending_sources p
                  JOIN current_rows m ON m.domain='conversations.message' AND m.id=p.message_id
                  WHERE p.attempt_id=? AND p.category IN ('message','assignment','delivery','correction')
                    AND m.value_json ->> '$.sender.kind'='role' AND m.id<>?
              ) ORDER BY commit_sequence DESC, source_id DESC`).iterate(
                attemptId, attemptId, card.action.binding.mailbox.messageId,
                attemptId, card.action.binding.mailbox.messageId,
              );
              const viewer = conversationViewer(world, query.caller, query.trustedOwner === true);
              for (const candidate of speech) {
                if (canReadEvidence(db, viewer, { holder: world, sourceId: String(candidate.source_id) })) {
                  card.latestSpeech = String(candidate.body); break;
                }
              }
            }
            return { card };
          } catch (error) {
            if (query.request.params.actionId !== undefined && error instanceof ApprovalError &&
                error.code === 'INVALID_ARGUMENT' && error.location === 'approvalId') {
              throw { error: { code: 'NOT_FOUND', location: 'params.actionId', retry: 'correctInput', correlationId: query.request.commandId } };
            }
            throw failure(error, query.request.commandId);
          }
        }
        case 'assignments': {
          const { target, params, commandId } = query.request;
          const assignments = db.prepare(`SELECT a.value_json FROM current_rows a WHERE a.domain='assignments.assignment'
            AND (a.value_json ->> '$.origin.role.roleId' = ? OR a.value_json ->> '$.offeredTo.roleId' = ?
              OR a.id IN (SELECT id FROM current_rows WHERE domain='assignments.claim' AND value_json ->> '$.claimant.role.roleId' = ?)
              OR a.id IN (SELECT id FROM current_rows WHERE domain='assignments.state' AND value_json ->> '$.assignee.roleId' = ?)
              OR a.id IN (SELECT value_json ->> '$.assignmentId' FROM current_rows WHERE domain='assignments.action'
                AND (value_json ->> '$.fromRole.roleId' = ? OR value_json ->> '$.toRole.roleId' = ?))
              OR a.id IN (SELECT value_json ->> '$.assignmentId' FROM current_rows WHERE domain='assignments.delivery'
                AND value_json ->> '$.sender.role.roleId' = ?))
            ORDER BY a.commit_sequence,a.id`).all(...Array<string>(7).fill(target.roleId));
          return { assignments: assignments.map(r => JSON.parse(String(r.value_json))), position: { target, filter: params,
            watermark: watermark(db), snapshotId: commandId, connectionGeneration: 1, complete: true } };
        }
        case 'assignment': {
          try {
            const page = snapshot();
            const viewer = conversationViewer(world, query.caller, query.trustedOwner);
            const { id, original, received } = peerAssignment(db, viewer, query.request, world, query.caller);
            if (received) return received;
            append(page, byKey.get('assignments.assignment', id));
            const assignment = page.rows[0]?.row.value as Assignment | undefined;
            for (const domain of ['assignments.claim', 'assignments.state', 'assignments.graph']) append(page, byKey.get(domain, id));
            const matches = db.prepare("SELECT * FROM current_rows WHERE domain=? AND json_extract(value_json,'$.assignmentId')=? ORDER BY commit_sequence,id");
            for (const domain of ['assignments.delivery', 'assignments.action', 'assignments.todo', 'workspaces.worktree']) {
              for (const result of matches.iterate(domain, id)) append(page, result);
            }
            if (assignment) {
              const { ownerDeviceId, rootId, relativePath } = assignment.workspace;
              const byCheckout = db.prepare(`SELECT * FROM current_rows WHERE domain='workspaces.worktree'
                AND value_json ->> '$.assignmentId' IS NULL AND value_json ->> '$.checkout.workspace.ownerDeviceId'=?
                AND value_json ->> '$.checkout.workspace.rootId'=? AND value_json ->> '$.checkout.workspace.relativePath'=?`);
              for (const result of byCheckout.iterate(ownerDeviceId, rootId, relativePath)) append(page, result);
            }
            const visibility = openRoleActivityRead(db, { world }, viewer);
            const session = (query.caller as ReturnType<typeof sessionCaller>).session;
            const canReadSource = query.trustedOwner || (session && !session.revoked &&
              (session.scope === 'world' || (assignment?.scope === 'node' && session.scopeId === assignment.scopeId)) &&
              isDeepStrictEqual(row<SessionToken>('session.token', session.tokenDigest), session));
            for (const item of page.rows.filter(item => item.ref.domain === 'assignments.delivery')) {
              const delivery = item.row.value as Delivery;
              if (canReadEvidence(db, viewer, { holder: world, sourceId: delivery.mail.messageId })) {
                append(page, byKey.get('conversations.message', delivery.mail.messageId));
                if (canReadSource && assignment && visibility.canReadId(id) && visibility.mailIsVisible(assignment.origin.messageId) &&
                    visibility.canReadId(delivery.deliveryId)) append(page, byKey.get('assignments.remoteDelivery', delivery.deliveryId));
              }
              for (const ref of delivery.artifacts) {
                const artifact = byKey.get('artifacts.version', JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.artifactId, ref.version]));
                append(page, artifact);
                if (artifact) append(page, byKey.get('workspaces.worktree', JSON.parse(String(artifact.value_json)).worktreeId));
              }
            }
            const grants = access(query.caller, query.trustedOwner);
            const local = { ...query.request, params: { assignmentId: id } } as WorkRequest<'assignments.read'>;
            const view = workViews(page, source => workRecordId(db, source, grants))['assignments.read'](local);
            return original ? { ...view, remoteOriginal: original, ...assignmentAttachments(db, world, query.caller, original) } :
              { ...view, ...executionAttachments(db, world, query.caller, id) };
          } catch (error) { throw failure(error, query.request.commandId); }
        }
      }
    } finally { db.exec('ROLLBACK'); }
  }, () => { roundUpdates.close(); if (commits) commits.close(); if (notices) notices.close(); db.close(); });
}
