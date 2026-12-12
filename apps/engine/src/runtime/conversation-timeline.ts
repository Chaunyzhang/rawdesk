import type { DatabaseSync } from 'node:sqlite';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type { Message } from '@rawdesk/contracts/base';
import type { RoundActivityItem, TimelineEntry, TimelineSnapshot } from '@rawdesk/contracts/original';
import { sameWorld } from '@rawdesk/conversations/members';
import { isTrustedOwner, type ConversationViewer } from '@rawdesk/conversations/visibility';
import { localFailure } from '@rawdesk/device-transport/local';
import { originalId } from '@rawdesk/memory/originals';
import { readTimelineMailbox } from '@rawdesk/sqlite-store/group-read';
import { createSourceAccess } from '@rawdesk/sqlite-store/source-visibility';
import { readRoundActivity } from '../execution/round-activity.js';
import type { RoundUpdates } from './round-updates.js';

function mainSpeech({ activity, body }: RoundActivityItem) {
  return activity.kind === 'speech' && !activity.taskId && !activity.parentToolCallId && body.length > 0;
}

export function readTimeline(db: DatabaseSync, tx: Pick<TransactionReader, 'world' | 'readRow'>,
  request: WorkRequest<'conversation.timeline'>, caller: AuthenticatedCaller, viewer: ConversationViewer,
  live?: RoundUpdates): TimelineSnapshot {
  const { target, params, commandId } = request;
  if (!sameWorld(tx.world, target) || !isTrustedOwner(viewer)) throw localFailure('ACCESS_DENIED', commandId);
  const access = createSourceAccess(db, tx.world, viewer, { staticSnapshot: true });
  const { rounds, position } = readRoundActivity(db, { ...request, method: 'conversation.readRounds' }, caller,
    source => access.canRead({ ...source, recordId: originalId(source) }));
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
      entries.push({ kind: 'action', action: action(value), commitSequence, value });
    } else if (value.recipients.some(role => sameWorld(role, target) && role.roleId === target.roleId)) {
      const input = mail.inputs.get(messageId);
      const status = input ? 'consumed' : entry.deliveries?.find(receipt => receipt.recipient.roleId === target.roleId)?.status;
      entries.push({ kind: 'message', commitSequence: input?.readMode === 'insert' ? input.commitSequence : commitSequence,
        value, ...(status && { status }),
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
  return { entries, position: { ...position, connectionGeneration: mail.connectionGeneration }, ...(speechDraft && { speechDraft }) };
}
