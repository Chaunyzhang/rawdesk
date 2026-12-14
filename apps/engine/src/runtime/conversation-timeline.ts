import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';
import type { DatabaseSync } from 'node:sqlite';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type { Message } from '@rawdesk/contracts/base';
import type { RoundActivityItem, TimelineEntry, TimelineSnapshot } from '@rawdesk/contracts/original';
import type { MessageDelivery } from '@rawdesk/contracts/intervention';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { sameWorld } from '@rawdesk/conversations/members';
import { isTrustedOwner, type ConversationViewer } from '@rawdesk/conversations/visibility';
import { localFailure } from '@rawdesk/device-transport/local';
import { originalId } from '@rawdesk/memory/originals';
import { readTimelineMailbox, readWorldHeader } from '@rawdesk/sqlite-store/group-read';
import { createSourceAccess } from '@rawdesk/sqlite-store/source-visibility';
import { canReadRound, readRoundActivity } from '../execution/round-activity.js';
import type { RoundUpdates } from './round-updates.js';

// Charge stored UTF-8 bytes (including evidence copies) before projection.
// A long turn is indivisible. Subsequent requests can page back further.
const initialWindow = { maxSourceBytes: 1024 * 1024, maxSources: 500 };
const olderWindow = { maxSourceBytes: 2 * 1024 * 1024, maxSources: 1000 };

// Cache only digests, never bodies or visibility decisions. A changed
// history version always rebuilds the authorized page, including removals.
// Another reader, an eviction or a missed response simply causes a full send.
const lastPages = new Map<string, { tag: string; indices: Map<string, number> }>();
function encodePage(key: string, historyTag: string, entries: TimelineEntry[], ifTag?: string) {
  const previous = lastPages.get(key);
  const base = previous && previous.tag === ifTag ? previous.indices : undefined;
  const indices = new Map<string, number>();
  const entryOrder: number[] = [];
  const changed: TimelineEntry[] = [];
  for (const [i, entry] of entries.entries()) {
    let old: number | undefined;
    if (indices.size < 4096) {
      const digest = createHash('sha256').update(serialize(entry)).digest('base64url');
      indices.set(digest, i);
      old = base?.get(digest);
    }
    if (old === undefined) changed.push(entry);
    entryOrder.push(old ?? -1);
  }
  lastPages.delete(key);
  if (indices.size) lastPages.set(key, { tag: historyTag, indices });
  if (lastPages.size > 16) lastPages.delete(lastPages.keys().next().value!);
  return changed.length < entries.length ? { historyTag, entries: changed, entryOrder } : { historyTag, entries };
}

function mainSpeech({ activity, body }: RoundActivityItem) {
  return activity.kind === 'speech' && !activity.taskId && !activity.parentToolCallId && body.length > 0;
}

function deliveryIssue(delivery: MessageDelivery | undefined) {
  if (delivery?.state !== 'queued' || !delivery.reasonCode || !delivery.reason) return {};
  const { reasonCode, reason, retryAtMs } = delivery;
  return { reasonCode, reason, ...(retryAtMs !== undefined && { retryAtMs }) };
}

export function readTimeline(db: DatabaseSync, tx: Pick<TransactionReader, 'world' | 'readRow'>,
  request: WorkRequest<'conversation.timeline'>, caller: AuthenticatedCaller, viewer: ConversationViewer,
  live?: RoundUpdates): TimelineSnapshot {
  const { target, params, commandId } = request;
  if (!sameWorld(tx.world, target) || !sameWorld(tx.world, viewer.author) ||
      !isTrustedOwner(viewer) || !canReadRound(db, caller, target))
    throw localFailure('ACCESS_DENIED', commandId);
  // Only reuse this exact cursor, role and writer epoch after authorization.
  // A missing or late change signal falls back to the durable watermark.
  const historyTag = (epoch: number, seq: number) => createHash('sha256').update(JSON.stringify([
    'timeline-v3', target.deviceId, target.instanceId, target.worldId, target.roleId, epoch, params.cursor, seq,
  ])).digest('base64url');
  const version = (seq: number) => live?.historyVersion(seq) ?? seq;
  if (params.ifTag) {
    const { world, watermark, connectionGeneration } = readWorldHeader(db, target);
    if (sameWorld(world, target) && params.ifTag === historyTag(connectionGeneration, version(watermark))) {
      const speechDraft = !params.cursor && live?.read(db, target, viewer, false, false).speechDraft;
      return { unchanged: true, historyTag: params.ifTag, entries: [],
        position: { target, filter: {}, complete: true, watermark, connectionGeneration, snapshotId: commandId },
        ...(speechDraft && { speechDraft }) };
    }
  }
  const access = createSourceAccess(db, tx.world, viewer, { staticSnapshot: true });
  const { rounds, position } = readRoundActivity(db, { ...request, method: 'conversation.readRounds', params: params.cursor ? { cursor: params.cursor } : {} }, caller,
    source => access.canRead({ ...source, recordId: originalId(source) }), access.roundSources,
    params.cursor ? olderWindow : initialWindow);
  const started = db.prepare(`SELECT commit_sequence FROM current_rows WHERE domain IN ('execution.mailIntent','occupancy.attempt')
    AND id=? ORDER BY domain LIMIT 1`);
  function start(attemptId: string) {
    const row = started.get(attemptId);
    if (!row) throw localFailure('NOT_FOUND', commandId, 'occupancy.attempt');
    return Number(row.commit_sequence);
  }
  const from = position.nextCursor ? start(position.nextCursor) : 0;
  const before = params.cursor ? start(params.cursor) : undefined;
  const mail = readTimelineMailbox(db, viewer, target, from, before);
  const entries: TimelineEntry[] = [];
  const cardSources = new Map<string, string>();
  for (const entry of mail.entries) {
    if (entry.kind !== 'ownerItem') continue;
    const item = entry.value;
    if (item.sourceRole.roleId !== target.roleId || item.recipient?.kind === 'role') continue;
    if (item.receipt && item.origin) cardSources.set(item.sourceId, item.receipt.commandId);
    entries.push({ kind: 'card', commitSequence: item.releasedSequence ?? entry.createdPosition.commitSequence, value: item });
  }
  function action(message: Message) {
    if (message.askStatus) return 'ask';
    if (message.causeKind === 'assignment' && message.recordId) {
      const original = tx.readRow({ domain: 'memory.original', id: message.recordId })?.value;
      if (original?.kind === 'assignment') return 'dispatch';
      if (original?.kind === 'delivery') return 'deliver';
      if (original?.kind === 'reply') return 'rework';
    }
    return 'send';
  }
  for (const entry of mail.entries) {
    if (entry.kind === 'blindReply') {
      const { collector } = entry.value;
      if (collector.kind === 'role' && sameWorld(collector, target) && collector.subjectId === target.roleId)
        entries.push({ kind: 'blindReply', commitSequence: entry.createdPosition.commitSequence, value: entry.value });
      continue;
    }
    if (entry.kind !== 'message') continue;
    const { value } = entry;
    const { messageId, sender, commitSequence } = value;
    if (cardSources.get(messageId) === value.commandId) continue;
    if (sender.kind === 'role' && sameWorld(sender, target) && sender.subjectId === target.roleId) {
      // One outgoing letter can have many recipients. Do not present one
      // person's block as a failure for the whole group, or re-open old mail.
      const recipient = value.recipients.length === 1 ? value.recipients[0] : undefined;
      const pending = recipient && sameWorld(recipient, target) && entry.deliveries?.some(receipt =>
        receipt.recipient.roleId === recipient.roleId && (receipt.status === 'pending' || receipt.status === 'received'));
      const delivery = pending ? tx.readRow(roundDeliveryRef(messageId, recipient))?.value as MessageDelivery | undefined : undefined;
      entries.push({ kind: 'action', action: action(value), commitSequence, value, ...deliveryIssue(delivery) });
    } else if (value.recipients.some(role => sameWorld(role, target) && role.roleId === target.roleId)) {
      const input = mail.inputs.get(messageId);
      const status = input ? 'consumed' : entry.deliveries?.find(receipt => receipt.recipient.roleId === target.roleId)?.status;
      // The owner has already passed mailbox visibility. Project only the addressed
      // recipient's in-flight state in this snapshot, never another recipient's proof.
      const delivery = status === 'pending' || status === 'received'
        ? tx.readRow(roundDeliveryRef(messageId, target))?.value as MessageDelivery | undefined : undefined;
      entries.push({ kind: 'message', commitSequence: input?.readMode === 'insert' ? input.commitSequence : commitSequence,
        value, ...(status && { status }), ...(delivery && { deliveryState: delivery.state, ...deliveryIssue(delivery) }),
        ...(input && { readRound: input.readRound, readMode: input.readMode }) });
    }
  }
  for (const { round, state, terminalSourceId, items, latestProgress } of rounds) {
    const commitSequence = start(round.attemptId);
    entries.push({ kind: 'round', round, state, commitSequence, ...(terminalSourceId && { terminalSourceId }),
      ...(latestProgress && { latestProgress }) });
    const firstSegment = items.find(item => mainSpeech(item) && item.activity.speechSource === 'action');
    for (const item of items) {
      const { kind, speechSource } = item.activity;
      if (item.messageId || speechSource === 'message' || kind === 'message' || kind === 'terminal' ||
          kind === 'vendorEvent' || kind === 'intervention' ||
          (speechSource === 'reply' && firstSegment && firstSegment.commitSequence <= item.commitSequence)) continue;
      entries.push({ kind: mainSpeech(item) ? 'speech' : 'activity', commitSequence: item.commitSequence, value: item });
    }
  }
  const speechDraft = !params.cursor && live?.read(db, target, viewer, false, false).speechDraft;
  const order = (entry: TimelineEntry) => entry.kind === 'card' ? 2 : entry.kind === 'round' ? 0 : 1;
  entries.sort((left, right) => left.commitSequence - right.commitSequence || order(left) - order(right));
  const page = encodePage(historyTag(mail.connectionGeneration, -1),
    historyTag(mail.connectionGeneration, version(position.watermark)), entries, params.ifTag);
  return { ...page, position: { ...position, connectionGeneration: mail.connectionGeneration },
    ...(speechDraft && { speechDraft }) };
}
