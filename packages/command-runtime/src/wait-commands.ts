import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type ConversationSnapshot, type FailedReceipt, type RecordSourceRef, type RoleAddress,
  type WorkspaceRef } from '@rawdesk/contracts/base';
import type { RevealDelivery, WaitRegistration, WakeOccurrence } from '@rawdesk/contracts/collaboration';
import type { RoundAttempt, RoundRef } from '@rawdesk/contracts/round';
import type { Assignment, Delivery, SessionToken, Todo } from '@rawdesk/contracts/work';
import { asMember, sameWorld } from '@rawdesk/conversations/members';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { evaluateWait, type WaitFact } from '@rawdesk/wakeups/conditions';
import { createWaitOccurrence, occurrenceRef } from '@rawdesk/wakeups/occurrences';
import type { CollaborationRequest } from './collaboration-ports.js';
import type { CommandHandler } from './execute.js';
import type { AuthenticatedCaller, DomainChanges, TransactionReader, WriteTransaction } from './ports.js';
import { sameInstance } from './session-caller.js';

type FactRows = { 'conversations.revealDelivery': RevealDelivery; 'assignments.delivery': Delivery; 'assignments.todo': Todo };

export interface WaitServices {
  // Reads use the active world writer connection, including changes made in this transaction.
  readMailbox(viewer: ConversationViewer, lookup: { role: RoleAddress; conversationId?: string; afterSequence: number }):
    ConversationSnapshot;
  readRows<K extends keyof FactRows>(domain: K): Iterable<{ value: FactRows[K]; commitSequence: number }>;
  canReadMailSource(viewer: ConversationViewer, source: RecordSourceRef): boolean;
  now?: () => number;
}

type WaitOrigin = { conversationId?: string; workspace?: WorkspaceRef };
const waitRef = (waitId: string) => ({ domain: 'wakeups.wait', id: waitId });
const originRef = (waitId: string) => ({ domain: 'wakeups.waitOrigin', id: waitId });
const roundEndRef = (attemptId: string) => ({ domain: 'wakeups.finishRound', id: attemptId });

function readFacts(tx: TransactionReader, services: WaitServices, role: RoleAddress, conversationId?: string) {
  // An owner can register on behalf of a role. Only evidence visible to that role may wake it.
  const viewer = { author: asMember(role) };
  const mailbox = tx.readRoleMailFacts
    ? tx.readRoleMailFacts(role, conversationId)
    : services.readMailbox(viewer, { role, afterSequence: 0, ...(conversationId !== undefined && { conversationId }) });
  const mailIds = new Set(mailbox.messages.map(mail => mail.messageId));
  const reveals = new Map<string, RevealDelivery>();
  for (const { value } of services.readRows('conversations.revealDelivery')) {
    if (mailIds.has(value.mail.messageId)) reveals.set(value.mail.messageId, value);
  }
  const facts: WaitFact[] = [];
  const deliveryMailIds = new Set<string>();
  for (const { value: delivery, commitSequence: sequence } of services.readRows('assignments.delivery')) {
    if (conversationId !== undefined && delivery.mail.conversationId !== conversationId) continue;
    if (tx.canReadWaitSource && !tx.canReadWaitSource(role, { kind: 'delivery', delivery })) continue;
    const { assignmentId, deliveryId, initiator, mail: { messageId }, sender: { role: { roleId } } } = delivery;
    deliveryMailIds.add(messageId);
    facts.push({ sequence, sources: [roleId, assignmentId, deliveryId, messageId],
      keys: { authorId: initiator.subjectId, roleId, assignmentId, deliveryId, messageId, replyId: messageId, causeId: assignmentId } });
  }

  function blindFact(conversationId: string, replyId: string, authorId: string, sequence: number): WaitFact {
    // A reveal can publish several letters for one answer. Keep the original identity in every view.
    const identity = JSON.stringify(['blind', conversationId, replyId]);
    return { sequence, sources: [authorId, replyId], keys: { authorId, replyId: identity, messageId: identity } };
  }
  for (const reply of mailbox.blindReplies ?? []) {
    facts.push(blindFact(reply.conversationId, reply.replyId, reply.author.subjectId, reply.receipt.commitSequence));
  }
  for (const mail of mailbox.messages) {
    const authorId = mail.sender.subjectId;
    const { messageId, causeId, commitSequence: sequence } = mail;
    if (deliveryMailIds.has(messageId) || !mail.recipients.some(recipient => isDeepStrictEqual(recipient, role))) continue;
    const reveal = reveals.get(messageId);
    if (reveal) {
      facts.push(blindFact(reveal.conversationId, reveal.replyId, authorId, sequence));
      continue;
    }
    if (mail.causeKind === 'assignment' && causeId) {
      const assignment = tx.readRow({ domain: 'assignments.assignment', id: causeId })?.value as Assignment | undefined;
      if (assignment?.origin.messageId === messageId) continue;
    }
    facts.push({ sequence, sources: causeId ? [authorId, causeId] : [authorId],
      keys: { authorId, messageId, replyId: messageId, ...(causeId && { causeId }) } });
  }
  for (const { value: todo, commitSequence: sequence } of services.readRows('assignments.todo')) {
    const { assignmentId, todoId, status } = todo;
    if (conversationId !== undefined) {
      const assignment = tx.readRow({ domain: 'assignments.assignment', id: assignmentId })?.value as Assignment | undefined;
      if ((todo.source?.conversationId ?? assignment?.origin.conversationId) !== conversationId) continue;
    }
    if (todo.source && !(tx.canReadWaitSource
      ? tx.canReadWaitSource(role, { kind: 'message', messageId: todo.source.messageId })
      : services.canReadMailSource(viewer, { holder: tx.world, sourceId: todo.source.messageId }))) continue;
    facts.push({ sequence, sources: [todoId, JSON.stringify([assignmentId, todoId, status])], keys: { assignmentId, todoId, status } });
  }
  return facts;
}

function progressWait(tx: TransactionReader, services: WaitServices, wait: WaitRegistration, origin: WaitOrigin,
  expectedVersion: number, commandId: string) {
  const nowMs = (services.now ?? Date.now)();
  const { match, progress } = evaluateWait(wait.condition, () => readFacts(tx, services, wait.role, origin.conversationId), nowMs, wait.seenThrough);
  const { nextDueAtMs: _nextDueAtMs, ...previous } = wait;
  const result: WaitRegistration = { ...previous, ...progress };
  const changes: Required<Pick<DomainChanges, 'rows' | 'outbox'>> = { rows: [], outbox: [] };
  if (match) {
    const next = createWaitOccurrence(result, { nowMs, ...(match.kind === 'deadline' && { deadlineMs: match.atMs }) },
      { commandId, commitSequence: tx.commitSequence }, origin.workspace);
    result.occurrenceId = next.occurrence.occurrenceId;
    changes.rows = next.changes.rows;
    changes.outbox = next.changes.outbox;
  }
  if (expectedVersion === 0 || !isDeepStrictEqual(wait, result)) {
    changes.rows = [{ ref: waitRef(wait.waitId), expectedVersion, next: { version: expectedVersion + 1, value: result } }, ...changes.rows];
  }
  return { status: 'applied' as const, result, changes };
}

function failed(commandId: string, code: 'WRITE_CONFLICT' | 'INVALID_ARGUMENT' | 'ACCESS_DENIED', location: string): FailedReceipt {
  return { commandId, status: 'failed', error: { code, location, correlationId: commandId,
    retry: code === 'WRITE_CONFLICT' ? 'reconcileFirst' : code === 'ACCESS_DENIED' ? 'none' : 'correctInput' } };
}

export function waitHandlers(services: WaitServices) {
  const register: CommandHandler<WaitRegistration> = {
    decide(tx, wire, caller: AuthenticatedCaller) {
      const { commandId, target: role, params } = wire as CollaborationRequest<'wakeups.wait'>;
      if (!sameWorld(tx.world, role) || (caller.principal === 'role' && caller.subjectId !== role.roleId))
        return failed(commandId, 'ACCESS_DENIED', 'target.roleId');
      if (tx.readRow(waitRef(params.waitId))) return failed(commandId, 'WRITE_CONFLICT', 'params.waitId');

      const { current, attempt } = occupancyOf(tx, role);
      const round = attempt?.binding.round;
      const session = (caller as AuthenticatedCaller & { session?: SessionToken }).session;
      const active = attempt?.state === 'inRound' || attempt?.state === 'waitingOwner' ||
        (attempt?.state === 'starting' && attempt.tree !== undefined);
      if (!round || !isDeepStrictEqual(round.role, role) || round.occupancyGeneration !== current?.occupancyGeneration ||
          round.sessionId !== current.sessionId || attempt.terminalSourceId || !active)
        return failed(commandId, 'WRITE_CONFLICT', 'occupancy.attempt');
      if (caller.principal === 'role' && (caller.sourceGeneration !== round.occupancyGeneration ||
          !sameInstance(caller.source, attempt.binding.execution) ||
          (session && (session.sessionId !== round.sessionId || !isDeepStrictEqual(session.tree, attempt.tree)))))
        return failed(commandId, 'ACCESS_DENIED', 'session');
      const scope = readExecutionScope(tx.world.worldId, attempt.binding);
      if (!isDeepStrictEqual(params.scope, scope)) return failed(commandId, 'INVALID_ARGUMENT', 'params.scope');

      const workspace = tx.readRow({ domain: 'execution.mailIntent', id: round.attemptId })?.value.workspace as WorkspaceRef | undefined;
      const origin = { ...(params.conversationId !== undefined && { conversationId: params.conversationId }), ...(workspace && { workspace }) };
      const wait: WaitRegistration = { waitId: params.waitId, role, scope, round, condition: params.condition,
        seenThrough: tx.commitSequence - 1, seenSources: [], missingSources: [], status: 'pending' };
      const decision = progressWait(tx, services, wait, origin, 0, commandId);
      decision.changes.rows = [{ ref: originRef(wait.waitId), expectedVersion: 0, next: { version: 1, value: origin } }, ...decision.changes.rows];

      const end = roundEndRef(round.attemptId);
      if (!tx.readRow(end)) {
        const value = { round, waitId: wait.waitId };
        const actionId = JSON.stringify([end.domain, end.id]);
        decision.changes.rows = [...decision.changes.rows, { ref: end, expectedVersion: 0, next: { version: 1, value } }];
        decision.changes.outbox = [{ actionId, commandId, kind: end.domain, payload: value }, ...decision.changes.outbox];
      }
      return decision;
    },
  };
  return { 'wakeups.wait': register };
}

type RowReader = Pick<TransactionReader, 'readRow'>;

export function readWait(tx: RowReader, waitId: string) {
  return tx.readRow(waitRef(waitId))?.value as WaitRegistration | undefined;
}

export function readWaitOccurrence(tx: RowReader, occurrenceId: string) {
  const occurrence = tx.readRow(occurrenceRef(occurrenceId))?.value as WakeOccurrence | undefined;
  if (occurrence?.kind === 'wait') return occurrence;
}

// A reply writer or deadline scan calls this inside its world transaction. Re-reading the
// visible facts also catches previously hidden replies that were revealed since the last scan.
export function recheckWait(tx: WriteTransaction, services: WaitServices, waitId: string, commandId: string) {
  const row = tx.readRow(waitRef(waitId));
  const wait = row?.value as WaitRegistration | undefined;
  if (!row || !wait || wait.status !== 'pending') return wait;
  const origin = tx.readRow(originRef(waitId))?.value as WaitOrigin;
  const { result, changes } = progressWait(tx, services, wait, origin, row.version, commandId);
  if (changes.rows.length) tx.apply(changes);
  return result;
}

// Host occupancy evidence is supplied by the in-use runtime. With no positive terminal or
// safe-boundary evidence, the occurrence remains pending for the existing admission path.
export function readyWaitOccurrence(tx: RowReader, occurrenceId: string, safeBoundary: (round: RoundRef) => boolean) {
  const occurrence = readWaitOccurrence(tx, occurrenceId);
  if (occurrence?.status !== 'pending' || !occurrence.waitId) return;
  const wait = readWait(tx, occurrence.waitId);
  if (wait?.occurrenceId !== occurrenceId) return;
  const round = wait.round;
  const attempt = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })?.value as RoundAttempt | undefined;
  if (attempt?.terminalSourceId && isDeepStrictEqual(attempt.binding.round, round) && safeBoundary(round)) return occurrence;
}
