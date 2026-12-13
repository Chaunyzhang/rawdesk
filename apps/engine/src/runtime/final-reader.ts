import { messageSource } from '../execution/message-source.js';
import type { firstWorldThreads } from './world-threads.js';
import { controlRoute } from '../execution/host-control.js';
import { peerArtifactAccess, assignmentAttachments, executionAttachments } from '../execution/peer-artifacts.js';
import type { ScopedArtifactRef, SourceReview } from '@rawdesk/contracts/work';
import { BroadcastChannel, MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import { RoundUpdates, type DraftInput, type RoundCommit } from './round-updates.js';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { ApprovalError } from '@rawdesk/approvals/decision';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';
import { readBlindReply } from '@rawdesk/sqlite-store/source-visibility';
import { hasRole } from '@rawdesk/organization/workers';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { ExecutionScope, Message, MessageAuthor, MessageCauseKind, Receipt, RoleAddress } from '@rawdesk/contracts/base';
import type { LiveResource } from '@rawdesk/contracts/driver';
import { currentRef } from '@rawdesk/occupancy/attempt';
import { occupancyStatus } from '../execution/wake.js';
import { mcpServersRef } from '../execution/role-mcp.js';
import { publicAccountRecovery } from '../execution/account-recovery.js';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { assignmentRevision, dependencyReview, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { readApprovalCard } from '@rawdesk/command-runtime/managed-action';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type { InterruptReceipt } from '@rawdesk/contracts/intervention';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { OriginalSource, RoundAttempt, SummaryHandoffFailure, SummaryHandoffStatus } from '@rawdesk/contracts/round';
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
import { graphView } from '../mcp/context-view.js';
import {
  missingSourceError, readPendingChanges, readPendingWatermark, resolvePendingChange,
  type FinalEvidence, type PendingSourceRow,
} from '../memory/consume-final.js';
import { observedCapabilities } from '../execution/capabilities.js';
import { type Start, worldFile } from './writer-config.js';

// Receipt positions are private to an immutable delivery. The public array
// may include earlier deliveries or omit references that are no longer readable.
function readableReviews(reviews: SourceReview[], positions: Map<number, number>, visible: (id: string) => boolean): SourceReview[] {
  const translate = (indexes: number[]) => [...new Set(indexes.flatMap(i => positions.get(i) ?? []))];
  return reviews.flatMap(({ assignmentId, deliveryId, acceptanceId, claimed, attachmentIndexes, acceptedAttachmentIndexes, rework }) => {
    const indexes = translate(attachmentIndexes);
    if (!indexes.length || !visible(assignmentId) || !visible(deliveryId) || acceptanceId !== 'accept:' + deliveryId) return [];
    return [{ assignmentId, deliveryId, acceptanceId, claimed, attachmentIndexes: indexes,
      acceptedAttachmentIndexes: translate(acceptedAttachmentIndexes),
      ...(rework && visible(rework.deliveryId) && { rework: { deliveryId: rework.deliveryId, assignmentVersion: rework.assignmentVersion,
        previousAttachmentIndexes: translate(rework.previousAttachmentIndexes),
        registeredAfterIndexes: translate(rework.registeredAfterIndexes) } }) }];
  });
}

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
  | { kind: 'graph'; request: WorkRequest<'memory.graph'>; caller: AuthenticatedCaller; trustedOwner: boolean; preview?: boolean }
  | { kind: 'assignment'; request: AssignmentRead; caller: AuthenticatedCaller; trustedOwner: boolean }
  | { kind: 'workers'; request: WorkRequest<'organization.listWorkers'> }
  | { kind: 'assignments'; request: WorkRequest<'assignments.list'> }
  | { kind: 'assignmentRevisions'; request: WorkRequest<'assignments.revisions'> }
  | { kind: 'statuses'; request: WorkRequest<'occupancy.statuses'> }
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
    const data = { path, world: { ...options.instance, worldId }, channel: options.launch + '/' + worldId,
      instanceRoot: options.endpoint.instanceRoot, finalReader: true };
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

export function serveFinalReader(options: WorldDatabase & { channel?: string; instanceRoot?: string }) {
  const db = new DatabaseSync(options.path, { readOnly: true });
  const { world } = options;
  const notices = options.channel && new BroadcastChannel(options.channel);
  const roundUpdates = new RoundUpdates(signal => { if (notices) notices.postMessage(signal); });
  const commits = options.channel && new BroadcastChannel(options.channel + '/roundCommits');
  if (commits) commits.onmessage = event => roundUpdates.committed(event.data as RoundCommit);
  verifyWorld(db, world);
  const byKey = db.prepare('SELECT * FROM current_rows WHERE domain=? AND id=?');
  const temporarySeats = db.prepare("SELECT * FROM current_rows WHERE domain='organization.worker' ORDER BY commit_sequence,id");
  // A closed summary handoff leaves only the terminal receipt of the command that started it, on this role.
  const closedSummary = db.prepare(`SELECT receipt_json FROM command_receipts WHERE world_id=? AND receipt_json->>'$.actionId'=?
    AND request_json->>'$.method' IN ('occupancy.replace','occupancy.selectAgent')
    AND json_type(request_json, '$.params.carryContext')='false' AND request_json->>'$.target.worldId'=? AND request_json->>'$.target.deviceId'=?
    AND request_json->>'$.target.instanceId'=? AND request_json->>'$.target.roleId'=?`);
  function summaryTerminal(role: RoleAddress, handoffId: string): SummaryHandoffStatus | undefined {
    const row = closedSummary.get(world.worldId, handoffId, role.worldId, role.deviceId, role.instanceId, role.roleId);
    const receipt = row && JSON.parse(String(row.receipt_json)) as Receipt;
    if (!receipt) return;
    if ('error' in receipt) {
      const reason = /^handoff\.summary\.(\w+)$/.exec(receipt.error.location)?.[1] as SummaryHandoffFailure | undefined;
      return reason && { handoffId, phase: 'failed', reason };
    }
    const generation = receipt.status === 'applied' ? receipt.result.occupancyGeneration : undefined;
    return typeof generation === 'number' ? { handoffId, phase: 'applied', occupancyGeneration: generation } : undefined;
  }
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
      const originRow = byKey.get('approvals.mailOrigin', approval.actionId);
      if (originRow) {
        const { author, body, occurredAtMs, commandId } = JSON.parse(String(originRow.value_json)) as {
          author: MessageAuthor; body: string; occurredAtMs: number; commandId: string;
        };
        return { author, body, occurredAtMs, commandId };
      }
      const { binding } = required<ManagedAction>('approvals.action', approval.actionId);
      const mapped = db.prepare('SELECT record_id, sender_json, occurred_at_ms, command_id FROM memory_message_map WHERE message_id=?')
        .get(binding.mailbox.messageId) as Record<string, unknown> | undefined;
      if (mapped) {
        const origRow = byKey.get('memory.original', String(mapped.record_id));
        const orig = origRow && (JSON.parse(String(origRow.value_json)) as OriginalRecord);
        if (orig && typeof orig.body === 'string') {
          return {
            author: JSON.parse(String(mapped.sender_json)) as MessageAuthor,
            body: orig.body,
            occurredAtMs: Number(mapped.occurred_at_ms),
            commandId: String(mapped.command_id),
          };
        }
      }
      const mail = required<Message>('conversations.message', binding.mailbox.messageId);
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
    if (!result) return;
    const value = JSON.parse(String(result.value_json)) as Record<string, unknown>;
    page.rows.push({ ref: { domain: String(result.domain), id: String(result.id) },
      row: { version: Number(result.version), value }, commitSequence: Number(result.commit_sequence) });
    return value;
  }
  function occupancyPage(role: RoleAddress, sequence: number) {
    const page: WorldSnapshot = { watermark: sequence, rows: [], events: [] };
    const ref = currentRef(role);
    const id = append(page, byKey.get(ref.domain, ref.id))?.attemptId;
    if (typeof id === 'string') append(page, byKey.get('occupancy.attempt', id));
    append(page, byKey.get('occupancy.dispatch', role.roleId));
    append(page, byKey.get('occupancy.summary', role.roleId));
    append(page, byKey.get(mcpServersRef(role.roleId).domain, role.roleId));
    return page;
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
        } else {
          const pending = db.prepare(`SELECT holder_device_id, holder_instance_id, source_id FROM memory_pending_sources
            WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`).get(localId);
          if (pending) {
            sourceKey = {
              holder: { deviceId: String(pending.holder_device_id), instanceId: String(pending.holder_instance_id) },
              sourceId: String(pending.source_id),
            };
          }
        }
      }
      if (localId && !sourceKey) sourceKey = row<OriginalSource>('memory.roundSource', localId) ?? row<OriginalSource>('execution.finalEvidence', localId) ?? { holder: world, sourceId: localId };
      const params = sourceKey ? { ...filter, recordId: originalId(sourceKey) } : request.params;
      const grants = access(query.caller, query.trustedOwner);
      const previewKey = query.preview && (query.caller as ReturnType<typeof sessionCaller>).session?.tokenDigest;
      const graphAccess = previewKey ? { ...grants, previewKey } : grants;
      const graph = readOriginalGraph(db, { ...request, params }, graphAccess, 1);
      graph.position.filter = request.params;
      return previewKey ? graphView(graph) : graph;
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
              const role = query.request.target as RoleAddress;
              const page = occupancyPage(role, watermark(db));
              const handoffId = query.request.params?.handoffId;
              if (typeof handoffId !== 'string') return occupancyStatus(page, role);
              const code = checkHarnessCaller(query.request as HarnessRequest, query.caller);
              if (code) throw localFailure(code, query.request.commandId);
              const closed = summaryTerminal(role, handoffId);
              return occupancyStatus(page, role, { handoffId, ...(closed && { closed }) });
            }
            return readWorldView(db, tx, query, roundUpdates, options.instanceRoot);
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
            const viewer = conversationViewer(world, query.caller, query.trustedOwner === true);
            const activity = openRoleActivityRead(db, { world }, viewer);
            const card = readApprovalCard(tx, query.request.params, query.caller, query.stored ? undefined : (tx, id) => {
              if (query.source === undefined) observe = id;
              return lookupTool(query.source)(tx, id);
            });
            if (!activity.canReadAction(card.action.binding.actionId)) {
              throw new ApprovalError('ACCESS_DENIED', 'approvals.read');
            }
            if (observe) return { observe, execution: card.action.binding.execution, pinBase: card.action.binding.target.baseSha !== undefined };
            if (!card.report) {
              const attemptId = card.action.binding.originalAction.round.attemptId;
              const speech = db.prepare(`SELECT body, commit_sequence, holder_device_id, holder_instance_id, source_id, record_id, message_id FROM (
                SELECT value_json ->> '$.body' AS body, commit_sequence,
                    value_json ->> '$.holder.deviceId' AS holder_device_id, value_json ->> '$.holder.instanceId' AS holder_instance_id,
                    id AS source_id, value_json ->> '$.recordId' AS record_id,
                    CASE WHEN domain='execution.mailSource' THEN id ELSE NULL END AS message_id
                  FROM current_rows
                  WHERE domain IN ('execution.finalEvidence','execution.mailSource')
                    AND value_json ->> '$.round.attemptId'=?
                    AND (value_json ->> '$.activity.kind'='speech' OR value_json ->> '$.kind'='reply')
                    AND value_json ->> '$.activity.parentToolCallId' IS NULL
                UNION ALL
                SELECT r.value_json ->> '$.body' AS body, COALESCE(mm.commit_sequence, r.commit_sequence) AS commit_sequence,
                    r.value_json ->> '$.holder.deviceId' AS holder_device_id, r.value_json ->> '$.holder.instanceId' AS holder_instance_id,
                    r.value_json ->> '$.sourceId' AS source_id, r.id AS record_id, mm.message_id AS message_id
                  FROM current_rows r
                  LEFT JOIN memory_message_map mm ON mm.record_id = r.id
                  WHERE r.domain='memory.original'
                    AND r.value_json ->> '$.round.attemptId'=?
                    AND r.value_json ->> '$.kind' IN ('message','reply','assignment','delivery','correction')
                    AND r.value_json ->> '$.author.kind'='role'
                    AND (r.value_json ->> '$.sourceId')<>?
                UNION ALL
                SELECT m.value_json ->> '$.body' AS body, p.created_commit_sequence AS commit_sequence,
                    p.holder_device_id, p.holder_instance_id, p.source_id, p.record_id, p.message_id
                  FROM memory_pending_sources p
                  JOIN current_rows m ON m.domain='conversations.message' AND m.id=p.message_id
                  WHERE p.attempt_id=? AND p.category IN ('message','assignment','delivery','correction')
                    AND m.value_json ->> '$.sender.kind'='role' AND m.id<>?
              ) ORDER BY commit_sequence DESC, source_id DESC`).iterate(
                attemptId, attemptId, card.action.binding.mailbox.messageId,
                attemptId, card.action.binding.mailbox.messageId,
              );
              for (const candidate of speech) {
                const holder = typeof candidate.holder_device_id === 'string' && typeof candidate.holder_instance_id === 'string'
                  ? { deviceId: candidate.holder_device_id, instanceId: candidate.holder_instance_id }
                  : world;
                const sourceId = String(candidate.source_id);
                const recordId = typeof candidate.record_id === 'string' ? candidate.record_id : undefined;
                const messageId = typeof candidate.message_id === 'string' ? candidate.message_id : undefined;
                if (activity.canRead({ holder, sourceId, ...(recordId !== undefined && { recordId }) }) &&
                    activity.canReadId(sourceId) && (!messageId || activity.mailIsVisible(messageId))) {
                  card.latestSpeech = String(candidate.body); break;
                }
              }
            }
            return { card };
          } catch (error) {
            if (error instanceof ApprovalError) {
              if (query.request.params.actionId !== undefined &&
                  error.code === 'INVALID_ARGUMENT' && error.location === 'approvalId') {
                throw { error: { code: 'NOT_FOUND', location: 'params.actionId', retry: 'correctInput', correlationId: query.request.commandId } };
              }
              const retry = error.code === 'WRITE_CONFLICT' ? 'reconcileFirst' : error.code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none';
              throw { error: { code: error.code, location: error.location, retry, correlationId: query.request.commandId } };
            }
            throw failure(error, query.request.commandId);
          }
        }
        case 'assignmentRevisions': {
          if (!isDeepStrictEqual(query.request.target, world)) throw localFailure('INSTANCE_MISMATCH', query.request.commandId);
          return { revisions: query.request.params.assignmentIds.flatMap(id => assignmentRevision(tx, id) ?? []) };
        }
        case 'statuses': {
          if (!isDeepStrictEqual(query.request.target, world)) throw localFailure('INSTANCE_MISMATCH', query.request.commandId);
          // Each role joins only its current rows in the same read transaction.
          const sequence = watermark(db);
          return { statuses: query.request.params.roleIds.map(roleId => {
            const role = { ...world, roleId };
            return occupancyStatus(occupancyPage(role, sequence), role);
          }) };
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
        case 'workers': {
          // One snapshot, including closures. Never materialize unrelated roles
          // or historical attempts to answer an empty temporary-seat list.
          try {
            const page = snapshot();
            for (const item of temporarySeats.all()) {
              const worker = append(page, item)!;
              const { roleId } = worker.role as RoleAddress;
              append(page, byKey.get('organization.role', roleId));
              append(page, byKey.get('occupancy.dispatch', roleId));
              const current = append(page, byKey.get('occupancy.current', roleId));
              if (typeof current?.attemptId === 'string') append(page, byKey.get('occupancy.attempt', current.attemptId));
            }
            return workViews(page, () => undefined)['organization.listWorkers'](query.request, 1);
          } catch (error) { throw failure(error, query.request.commandId); }
        }
        case 'assignment': {
          try {
            const page = snapshot();
            const viewer = conversationViewer(world, query.caller, query.trustedOwner);
            const { id, original, received } = peerAssignment(db, viewer, query.request, world, query.caller);
            if (received) return received;
            append(page, byKey.get('assignments.assignment', id));
            const assignment = page.rows[0]?.row.value as Assignment | undefined;
            for (const domain of ['assignments.claim', 'assignments.state', 'assignments.graph', 'assignments.lastDelivery', 'assignments.lastRework']) append(page, byKey.get(domain, id));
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
              if (visibility.workIsVisible(delivery) && visibility.mailIsVisible(delivery.mail.messageId)) {
                const liveMsg = byKey.get('conversations.message', delivery.mail.messageId);
                if (liveMsg) {
                  append(page, liveMsg);
                } else {
                  const mapped = db.prepare(`SELECT message_id, record_id, conversation_id, sender_json, recipients_json,
                    scope, scope_id, world_id, command_id, member_version, cause_kind, cause_id, commit_sequence
                    FROM memory_message_map WHERE message_id=?`).get(delivery.mail.messageId) as Record<string, unknown> | undefined;
                  const origRow = mapped && byKey.get('memory.original', String(mapped.record_id));
                  const orig = origRow && (JSON.parse(String(origRow.value_json)) as OriginalRecord);
                  if (mapped && orig && typeof orig.body === 'string') {
                    const msg: Message = {
                      scope: String(mapped.scope) as ExecutionScope['scope'],
                      worldId: String(mapped.world_id),
                      ...(typeof mapped.scope_id === 'string' && { scopeId: mapped.scope_id }),
                      messageId: String(mapped.message_id),
                      conversationId: String(mapped.conversation_id),
                      body: orig.body,
                      ...(assignment && { workspace: assignment.workspace }),
                      recipients: JSON.parse(String(mapped.recipients_json)) as RoleAddress[],
                      ...(typeof mapped.cause_kind === 'string' && { causeKind: mapped.cause_kind as MessageCauseKind }),
                      ...(typeof mapped.cause_id === 'string' && { causeId: mapped.cause_id }),
                      sender: JSON.parse(String(mapped.sender_json)) as MessageAuthor,
                      memberVersion: Number(mapped.member_version),
                      commandId: String(mapped.command_id),
                      commitSequence: Number(mapped.commit_sequence),
                      recordId: String(mapped.record_id),
                    };
                    page.rows.push({
                      ref: { domain: 'conversations.message', id: msg.messageId },
                      row: { version: 1, value: msg },
                      commitSequence: msg.commitSequence,
                    });
                  }
                }
                if (canReadSource && assignment && visibility.workIsVisible(assignment) &&
                    visibility.canReadId(id) && visibility.mailIsVisible(assignment.origin.messageId) &&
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
            if (assignment?.offeredTo) {
              const ref = roundDeliveryRef(assignment.origin.messageId, assignment.offeredTo);
              append(page, byKey.get(ref.domain, ref.id));
            }
            const view = workViews(page, source => workRecordId(db, source, grants))['assignments.read'](local);
            if (original) return { ...view, remoteOriginal: original, ...assignmentAttachments(db, world, query.caller, original) };
            const files = executionAttachments(db, world, query.caller, id);
            const last = view.lastDelivery;
            const latest = last && view.deliveries.find(entry => entry.delivery.deliveryId === last.deliveryId);
            // The aggregate belongs to the participants of the original order.
            // Do not leak child identities through a general assignment lookup.
            if (assignment && canReadSource && visibility.workIsVisible(assignment) &&
                visibility.canReadId(id) && visibility.mailIsVisible(assignment.origin.messageId) &&
                (query.trustedOwner || (query.caller.principal === 'role' && session &&
                  query.caller.subjectId === session.role.roleId &&
                  [assignment.origin.role, view.state?.assignee ?? assignment.offeredTo].some(role =>
                    isDeepStrictEqual(session.role, role))))) {
              const parent = tx.readRow({ domain: 'assignments.parent', id })?.value;
              if (typeof parent?.parentAssignmentId === 'string' && visibility.canReadId(parent.parentAssignmentId)) {
                view.parentAssignmentId = parent.parentAssignmentId;
                view.requireReview = parent.required === true;
              }
              const active = last?.review === 'pending' || last?.review === 'accepted';
              const proof = dependencyReview(tx, id, active ? last.deliveryId : undefined);
              if (proof) {
                const { receipts, ...summary } = proof;
                const visible = receipts?.filter(r => visibility.canReadId(r.assignmentId) && visibility.canReadId(r.deliveryId));
                view.dependencyReview = { ...summary, ...(visible?.length && { receipts: visible }) };
              }
            }
            if (last && latest && !latest.remoteSource) {
              const receipt = row<{ assignmentId: string; deliveryId: string; attachments: ScopedArtifactRef[]; sourceReviews?: SourceReview[] }>(
                'artifacts.deliveryReceipt', last.deliveryId);
              const attached = receipt?.assignmentId === id && receipt.deliveryId === last.deliveryId &&
                visibility.workIsVisible(latest.delivery) ? receipt : undefined;
              const readable = files.attachments ?? [];
              const byArtifact = new Map(readable.map((asset, index) => [asset.version.artifactId, index]));
              const positions = new Map<number, number>();
              attached?.attachments.forEach((asset, i) => {
                const index = byArtifact.get(asset.version.artifactId);
                if (index !== undefined && isDeepStrictEqual(readable[index], asset)) positions.set(i, index);
              });
              last.attachmentIndexes = [...new Set(positions.values())].sort((a, b) => a - b);
              // Only the recipient of this hand-in (or the owner) gets its
              // attestation. No lookup of another role's mailbox or task tree.
              if (attached?.sourceReviews?.length && positions.size && canReadSource && assignment &&
                  visibility.workIsVisible(assignment) && isDeepStrictEqual(assignment.origin.role, latest.delivery.mail.role) &&
                  (query.trustedOwner || (query.caller.principal === 'role' && session &&
                    query.caller.subjectId === session.role.roleId && isDeepStrictEqual(session.role, assignment.origin.role)))) {
                const sources = readableReviews(attached.sourceReviews, positions, visibility.canReadId);
                if (sources.length) last.sourceReviews = sources;
              }
            }
            return { ...view, ...files };
          } catch (error) { throw failure(error, query.request.commandId); }
        }
      }
    } finally { db.exec('ROLLBACK'); }
  }, () => { roundUpdates.close(); if (commits) commits.close(); if (notices) notices.close(); db.close(); });
}
