import { isDeepStrictEqual } from 'node:util';
import { queuedDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { operations as base, type BlindReplyView, type FailedReceipt, type Message, type MessageAuthor, type OperationTypes as Base,
  type ReceiptRef, type RecipientReceipt, type RequestEnvelope, type RoleAddress, type SentMessage } from '@rawdesk/contracts/base';
import type * as C from '@rawdesk/contracts/collaboration';
import type { OperationTypes as Added } from '@rawdesk/contracts/collaboration/operations';
import type { OperationTypes as Intervention } from '@rawdesk/contracts/intervention/operations';
import type { OperationTypes as Owner } from '@rawdesk/contracts/owner/operations';
import type * as Work from '@rawdesk/contracts/work';
import { operations as work, type OperationTypes as WorkOperations } from '@rawdesk/contracts/work/operations';
import { RowVersionConflict, type CommandDecision } from './execute.js';
import type { DomainChanges, TransactionReader, WriteTransaction } from './ports.js';

// Replace the schema references of these two existing descriptors when their
// collaboration handlers are installed. The legacy entry points keep rejecting
// new variants, particularly a blind reply sent to an ordinary mail writer.
export const collaborationVariants = {
  'conversation.send': { ...base['conversation.send'], target: 'base.json#/definitions/WorldAddress',
    description: 'Send a letter, post to the group, file a blind reply, or publish its reveal.',
    params: '#/allOf/1/oneOf/2/properties/params', result: '#/allOf/1/oneOf/2/x-result',
    error: 'base.json#/definitions/CommandError' },
  // In decide, compare a supplied stateVersion with the assignments.state row before writing.
  // If that row is missing or its version differs, return WRITE_CONFLICT. A SQLite trigger abort escapes as EFFECT_UNKNOWN.
  'assignments.deliver': { ...work['assignments.deliver'], params: '#/allOf/1/oneOf/5/properties/params',
    result: 'work.json#/definitions/Delivery' },
} as const;

type GroupSend = Base['conversation.send']['params'] | C.GroupPostParams | C.BlindReplyParams | C.RevealParams;
export type CollaborationOperations = Added
  & Pick<Base, 'conversation.read' | 'conversation.subscribe' | 'activity.query' | 'activity.subscribe'>
  & Pick<WorkOperations, 'assignments.dispatch' | 'assignments.claim' | 'assignments.returnForRework' | 'assignments.read'>
  & Pick<Intervention, 'conversation.deliveryStatus'> & Pick<Owner, 'inbox.list' | 'inbox.read'> & {
    'conversation.send': Omit<Base['conversation.send'], 'params' | 'result'> & {
      params: GroupSend; result: SentMessage | C.BlindReplyReceipt | C.RevealReceipt;
    };
    'assignments.deliver': Omit<WorkOperations['assignments.deliver'], 'params'> & {
      params: Work.DeliverParams | C.VersionedDeliveryParams;
    };
  };

type AssignmentActionMethod = 'assignments.transfer' | 'assignments.withdraw';
type ConditionalMethod = 'conversation.setMembers' | 'assignments.claim'
  | 'assignments.putTodo' | 'assignments.setGraph' | 'inbox.reply' | 'inbox.withdraw' | 'wakeups.update' | 'wakeups.remove';
export type CollaborationRequest<M extends keyof CollaborationOperations = keyof CollaborationOperations> = {
  [K in M]: RequestEnvelope<K, CollaborationOperations[K]['target'], CollaborationOperations[K]['params']>
    & (K extends ConditionalMethod ? { expectedVersion: number } : K extends AssignmentActionMethod ? { expectedVersion?: never } : unknown);
}[M];

export interface CollaborationRows {
  // Read-only to handlers. Migration 010 writes this snapshot when the membership pointer changes.
  'conversations.membershipVersion': C.MembershipSnapshot;
  'conversations.revealDelivery': C.RevealDelivery;
  'assignments.state': Work.AssignmentState;
  'assignments.action': Work.AssignmentAction;
  'assignments.todo': Work.Todo;
  'assignments.graph': Work.TodoGraph;
  'wakeups.wait': C.WaitRegistration;
  'wakeups.schedule': C.ScheduleRegistration;
  'wakeups.source': C.SourceRegistration;
  'wakeups.loop': C.LoopRegistration;
  'wakeups.occurrence': C.WakeOccurrence;
}

export function membershipVersionRef(conversationId: string, memberVersion: number) {
  return { domain: 'conversations.membershipVersion', id: JSON.stringify([conversationId, memberVersion]) };
}

export function revealDeliveryRef(conversationId: string, replyId: string, memberVersion: number, role: RoleAddress) {
  return { domain: 'conversations.revealDelivery', id: JSON.stringify([conversationId, replyId, memberVersion, role.roleId]) };
}

// When an older membership version cannot be proved, a receipt is still a
// positive delivery fact for that one role. A mention alone never proves delivery.
export function mailAudience(tx: TransactionReader, mail: Message, recipient: RoleAddress) {
  const snapshot = tx.readRow(membershipVersionRef(mail.conversationId, mail.memberVersion))?.value as C.MembershipSnapshot | undefined;
  let delivered: boolean;
  if (tx.checkMessageAudience) {
    delivered = tx.checkMessageAudience(mail.messageId, recipient, mail.memberVersion);
  } else {
    const delivery = tx.readRow({ domain: 'conversations.delivery', id: JSON.stringify([mail.messageId, recipient.roleId]) })?.value as
      RecipientReceipt | undefined;
    delivered = delivery?.messageId === mail.messageId && delivery.memberVersion === mail.memberVersion
      && isDeepStrictEqual(delivery.recipient, recipient);
  }
  return { snapshot, delivered, mentioned: delivered && (mail.mentions?.some(r => isDeepStrictEqual(r, recipient)) ?? false) };
}

export interface BlindReplyReadPort {
  // Before reveal, readers are the author, the designated collector, and the owner authenticated
  // over a trusted connection. Use the actual viewer, independently of whose chat is requested.
  read(reader: MessageAuthor, conversationId: string, replyId: string): BlindReplyView | undefined;
}

function failed(commandId: string, code: 'INVALID_ARGUMENT' | 'WRITE_CONFLICT', location: string): FailedReceipt {
  return { commandId, status: 'failed', error: { code, location, correlationId: commandId,
    retry: code === 'INVALID_ARGUMENT' ? 'correctInput' : 'reconcileFirst' } };
}

export function fileBlindReply(tx: TransactionReader, params: C.BlindReplyParams, author: MessageAuthor, commandId: string, occurredAtMs?: number):
    CommandDecision<C.BlindReplyReceipt> | FailedReceipt {
  const { conversationId, replyId, body } = params;
  const pointer = tx.readRow({ domain: 'conversations.membership', id: conversationId });
  const membership = pointer && tx.readRow(membershipVersionRef(conversationId, pointer.version))?.value as C.MembershipSnapshot | undefined;
  if (membership?.kind !== 'blind' || !membership.collector)
    return failed(commandId, 'INVALID_ARGUMENT', 'params.conversationId');
  const receipt: ReceiptRef = { commandId, commitSequence: tx.commitSequence };
  const value: BlindReplyView = { conversationId, replyId, memberVersion: membership.memberVersion,
    author, collector: membership.collector, body, sourceRefs: params.sourceRefs ?? [], receipt };
  const result: C.BlindReplyReceipt = { conversationId, replyId, receipt };
  const id = JSON.stringify([conversationId, replyId]);
  if (occurredAtMs !== undefined) tx.noteMemoryContext?.(id, { occurredAtMs });
  // Route the private reply to the writer's isolated blind-reply storage.
  // Duplicate keys fail with RowVersionConflict in both committed and pending storage.
  const changes: DomainChanges = { rows: [
    { ref: { domain: 'conversations.blindReply', id }, expectedVersion: 0, next: { version: 1, value } },
  ] };
  return { status: 'received', changes, result };
}

// An overlapping reveal may have a new command ID or new recipients. Return
// the first publication for each already-addressed role to the group writer.
export function revealRecipients(tx: TransactionReader, params: C.RevealParams) {
  const recorded: C.RevealDelivery[] = [];
  const pending: RoleAddress[] = [];
  for (const role of params.recipients) {
    const ref = revealDeliveryRef(params.conversationId, params.replyId, params.memberVersion, role);
    const existing = tx.readRow(ref)?.value as C.RevealDelivery | undefined;
    if (existing) recorded.push(existing);
    else pending.push(role);
  }
  return { recorded, pending };
}

// A transfer/withdrawal can be reconciled by its action ID after the state
// has advanced. Compare the submitted intent, not the new current holder.
export function recordedAssignmentAction(tx: TransactionReader, request: CollaborationRequest<AssignmentActionMethod>,
  actor: MessageAuthor): CommandDecision<Work.AssignmentAction> | FailedReceipt | undefined {
  const { actionId, assignmentId, reason, stateVersion } = request.params;
  const action = tx.readRow({ domain: 'assignments.action', id: actionId })?.value as Work.AssignmentAction | undefined;
  if (!action) {
    const current = tx.readRow({ domain: 'assignments.state', id: assignmentId })
      ?? tx.readRow({ domain: 'assignments.assignment', id: assignmentId });
    if (!current) return failed(request.commandId, 'INVALID_ARGUMENT', 'params.assignmentId');
    if (current.version !== stateVersion) return failed(request.commandId, 'WRITE_CONFLICT', 'params.stateVersion');
    return;
  }
  const transfer = request.method === 'assignments.transfer';
  if (action.assignmentId !== assignmentId || action.reason !== reason || action.stateVersion !== stateVersion + 1
      || action.kind !== (transfer ? 'transfer' : 'withdraw') || !isDeepStrictEqual(actor, action.actor)
      || (transfer && !isDeepStrictEqual(action.toRole, request.params.toRole))) {
    return failed(request.commandId, 'WRITE_CONFLICT', 'params.actionId');
  }
  return { status: 'applied', result: action, changes: {} };
}

type OccurrenceReceipt = Pick<C.WakeOccurrence, 'occurrenceId' | 'actionId' | 'receipt'>;

// The external command runs outside this transaction. Its reader passes the
// configuration version and cursor it actually polled. A stale or revoked
// poll cannot move the cursor. Overlapping events keep their first receipt.
export function commitSourcePage(tx: WriteTransaction, observed: Pick<C.SourceRegistration, 'cursor' | 'version'> & { sourceId: string },
  page: C.SourcePage, commandId: string): OccurrenceReceipt[] {
  const sourceRef = { domain: 'wakeups.source', id: observed.sourceId };
  const row = tx.readRow(sourceRef);
  const registration = row?.value as C.SourceRegistration | undefined;
  if (!registration?.active || registration.source.sourceId !== observed.sourceId) throw new RowVersionConflict('wakeups.source');
  const current = row?.version === observed.version && isDeepStrictEqual(registration.cursor, observed.cursor);
  if (!current && !page.events.length) throw new RowVersionConflict('wakeups.source');

  const receipts = new Map<string, OccurrenceReceipt>();
  const rows: NonNullable<DomainChanges['rows']>[number][] = [];
  const outbox: NonNullable<DomainChanges['outbox']>[number][] = [];
  for (const event of page.events) {
    const { sourceId, scope, workspace } = registration.source;
    const occurrenceId = JSON.stringify(['source', sourceId, event.eventId]);
    if (receipts.has(occurrenceId)) continue;
    const ref = { domain: 'wakeups.occurrence', id: occurrenceId };
    const previous = tx.readRow(ref)?.value as C.WakeOccurrence | undefined;
    if (previous) {
      receipts.set(occurrenceId, { occurrenceId, actionId: previous.actionId, receipt: previous.receipt });
      continue;
    }
    if (!current) throw new RowVersionConflict('wakeups.source');
    const actionId = JSON.stringify(['wakeups.dispatch', occurrenceId]);
    const receipt = { commandId, commitSequence: tx.commitSequence };
    const occurrence: C.WakeOccurrence = { kind: 'source', occurrenceId, actionId, receipt, role: registration.role, scope, workspace,
      sourceId, eventId: event.eventId, occurredAt: event.occurredAt, dueAtMs: event.occurredAt, status: 'pending',
      payload: event.payload, reason: 'External event ' + event.eventId + ' from ' + sourceId };
    rows.push({ ref, expectedVersion: 0, next: { version: 1, value: occurrence } });
    outbox.push({ actionId, commandId, kind: 'wakeups.dispatch', payload: { occurrenceId } });
    receipts.set(occurrenceId, { occurrenceId, actionId, receipt });
  }
  if (current && !isDeepStrictEqual(registration.cursor, page.nextCursor)) {
    const version = observed.version + 1;
    rows.push({ ref: sourceRef, expectedVersion: observed.version, next: { version,
      value: { ...registration, cursor: page.nextCursor, version } } });
  }
  if (rows.length) tx.apply({ rows, outbox });
  return [...receipts.values()];
}

export function ensureFreshMailDelivery(tx: TransactionReader, message: Message, commandId: string, recipients: readonly RoleAddress[]) {
  const duplicate = Boolean(
    tx.readRow({ domain: 'conversations.message', id: message.messageId }) ||
    tx.readMessageOrigin?.(message.messageId) ||
    recipients.some(to => {
      const prior = tx.readRow(roundDeliveryRef(message.messageId, to))?.value as { commandId?: string; message?: unknown } | undefined;
      return prior && (prior.commandId !== commandId || !isDeepStrictEqual(prior.message, queuedDelivery(message, to).message));
    }),
  );
  if (!duplicate) return;
  const location = 'conversations.message/' + message.messageId;
  throw Object.assign(new Error(location), { code: 'WRITE_CONFLICT' as const, location, retry: 'reconcileFirst' as const });
}
