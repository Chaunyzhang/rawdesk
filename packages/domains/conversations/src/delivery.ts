import { isDeepStrictEqual } from 'node:util';
import type { Message, RecipientReceipt, RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { Correction, MessageDelivery } from '@rawdesk/contracts/intervention';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { OriginalSource, RoundRef } from '@rawdesk/contracts/round';
import type { Assignment, MailboxRef } from '@rawdesk/contracts/work';
import { sameWorld } from './members.js';

type Reader = {
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
};

export const roundDeliveryRef = (messageId: string, role: RoleAddress) =>
  ({ domain: 'conversations.roundDelivery', id: JSON.stringify([messageId, role.roleId]) });

export function queuedDelivery(mail: Message, role: RoleAddress): MessageDelivery {
  const message: MailboxRef = { messageId: mail.messageId, conversationId: mail.conversationId, role };
  return { commandId: mail.commandId, message, state: 'queued' };
}

// A memory original (including a reply or platform control receipt) can be
// corrected just like a driver's source. The receiver supplies the canonical key.
export function correctionSource(tx: Reader, id: string, recordId?: string): OriginalSource | undefined {
  const driver = tx.readRow({ domain: 'memory.roundSource', id })?.value as OriginalSource | undefined;
  if (driver) return driver;
  const record = (tx.readRow({ domain: 'execution.finalEvidence', id })?.value ?? tx.readRow({ domain: 'execution.mailSource', id })?.value ??
    (recordId && tx.readRow({ domain: 'memory.original', id: recordId })?.value)) as OriginalRecord | undefined;
  if (!record?.round || record.sourceId !== id) return;
  const { sourceId, holder, commandId, round } = record;
  const settingsVersion = record.settingsVersion ?? (tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })?.value.binding as
    { settingsVersion: string } | undefined)?.settingsVersion;
  if (!settingsVersion) return;
  return { sourceId, holder, commandId, round, settingsVersion,
    originalRef: record.originalRef ?? sourceId, causeId: record.causeId ?? commandId,
    scope: record.scope, worldId: record.worldId, ...(record.scope === 'node' && record.scopeId !== undefined && { scopeId: record.scopeId }) };
}

// The writer appends these changes after the original mail and its per-role receipts.
export function correct(tx: Reader, mail: Message, delivery: RecipientReceipt, originalAction: OriginalSource, recordId?: string) {
  const role = delivery.recipient;
  if (mail.sender.kind !== 'owner' || mail.messageId !== delivery.messageId ||
      mail.memberVersion !== delivery.memberVersion || !mail.recipients.some(r => isDeepStrictEqual(r, role)) ||
      !isDeepStrictEqual(originalAction.round.role, role) || mail.causeId !== originalAction.sourceId ||
      !isDeepStrictEqual(correctionSource(tx, mail.causeId, recordId), originalAction)) {
    throw new Error('Correction does not address the original action');
  }
  const result: Correction = { message: queuedDelivery(mail, role).message, commandId: mail.commandId, originalAction };
  const ref = { domain: 'conversations.correction', id: mail.messageId };
  const previous = tx.readRow(ref);
  if (previous && !isDeepStrictEqual(previous.value, result)) throw new Error('Conflicting correction');
  return { result, changes: { rows: previous ? [] : [{ ref, expectedVersion: 0, next: { version: 1, value: result } }] } };
}

export function recordDelivery(tx: Reader, evidence: MessageDelivery) {
  const { message, round, state } = evidence;
  const ref = roundDeliveryRef(message.messageId, message.role);
  const stored = tx.readRow(ref);
  const prior = stored?.value as MessageDelivery | undefined;
  if ((round && !isDeepStrictEqual(round.role, message.role)) ||
      (prior && (prior.commandId !== evidence.commandId || !isDeepStrictEqual(prior.message, message))) ||
      (prior?.round && !isDeepStrictEqual(prior.round, round))) throw new Error('Delivery target mismatch');
  if ((state === 'consumed' || state === 'vendorAccepted') && (!round || !evidence.evidenceRef))
    throw new Error('Missing vendor input evidence');
  // A late acceptance can supply the missing source on an already-ended round.
  // Consumption is final, including when the host subsequently reports only acceptance.
  if (prior && ((prior.state === state && (prior.evidenceRef !== undefined || evidence.evidenceRef === undefined)) || prior.state === 'consumed' ||
      (state === 'queued' || state === 'dispatching') && prior.state !== 'queued' && prior.state !== 'nextRound')) {
    return { rows: [], events: [] };
  }
  return deliveryChange(ref, stored?.version ?? 0, evidence);
}

// The holder confirmed that this attempt never wrote the batch to the SDK.
export function returnUnsentDelivery(tx: Reader, messageId: string, round: RoundRef) {
  const ref = roundDeliveryRef(messageId, round.role);
  const stored = tx.readRow(ref);
  if (!stored) return;
  const prior = stored.value as MessageDelivery;
  if (!isDeepStrictEqual(prior.round, round) || prior.evidenceRef !== undefined ||
      (prior.state !== 'dispatching' && prior.state !== 'needsReconciliation')) return;
  return deliveryChange(ref, stored.version, { commandId: prior.commandId, message: prior.message, state: 'nextRound' });
}

// The round's process is gone and nobody can tell how far its letters got. The role's own Agent takes them
// over in its next round, told that they may already be handled. Consumption stays final.
export function returnUnconfirmedDelivery(tx: Reader, messageId: string, round: RoundRef) {
  const ref = roundDeliveryRef(messageId, round.role);
  const stored = tx.readRow(ref);
  if (!stored) return;
  const prior = stored.value as MessageDelivery;
  if (!isDeepStrictEqual(prior.round, round) || prior.state === 'consumed' || prior.state === 'queued' || prior.state === 'nextRound') return;
  return deliveryChange(ref, stored.version, { commandId: prior.commandId, message: prior.message, state: 'nextRound' });
}

function deliveryChange(ref: ReturnType<typeof roundDeliveryRef>, version: number, evidence: MessageDelivery) {
  const { message, round, state } = evidence;
  const event = { eventId: JSON.stringify([ref.domain, ref.id, version + 1]), kind: ref.domain, target: message.role,
    commandId: evidence.commandId, causeId: message.messageId, data: { state, ...(round && { round }),
      ...(evidence.evidenceRef && { evidenceRef: evidence.evidenceRef }) } };
  return { rows: [{ ref, expectedVersion: version, next: { version: version + 1, value: evidence } }], events: [event] };
}

type FrozenLetters = Record<string, { state?: string } | undefined>;

// The per-role transport rows of a letter once every local recipient that owes it as input has consumed it:
// the receipt with the frozen member version, the in-round delivery and the input binding whose original batch
// records the consumption. The origin copy of an assignment only files history for a role other than the offered one.
// A closed temporary Worker takes no further rounds, so its unread deliveries do not hold up whole-letter completion.
export function consumedTransport(tx: Reader, world: WorldAddress, mail: Message) {
  const assignment = mail.causeId === undefined ? undefined
    : tx.readRow({ domain: 'assignments.assignment', id: mail.causeId })?.value as Assignment | undefined;
  const origin = assignment?.origin.messageId === mail.messageId ? assignment : undefined;
  const rows: { ref: { domain: string; id: string }; expectedVersion: number }[] = [];
  for (const role of mail.recipients) {
    if (!sameWorld(role, world)) continue;
    const closedWorker = tx.readRow({ domain: 'organization.worker', id: role.roleId })?.value.archived === true;
    const owed = !closedWorker && (!origin || isDeepStrictEqual(origin.offeredTo, role));
    const ref = { domain: 'conversations.delivery', id: JSON.stringify([mail.messageId, role.roleId]) };
    const receipt = tx.readRow(ref);
    const value = receipt?.value as RecipientReceipt | undefined;
    if (owed && (value?.status !== 'consumed' || value.memberVersion !== mail.memberVersion ||
        !isDeepStrictEqual(value.recipient, role))) return;
    if (receipt) rows.push({ ref, expectedVersion: receipt.version });
    const round = tx.readRow(roundDeliveryRef(mail.messageId, role));
    const roundState = (round?.value as MessageDelivery | undefined)?.state;
    if (round && ((owed && roundState !== 'consumed') || (closedWorker && roundState === 'needsReconciliation'))) return;
    if (round) rows.push({ ref: roundDeliveryRef(mail.messageId, role), expectedVersion: round.version });
    const inputRef = { domain: 'execution.mailInput', id: ref.id };
    const input = tx.readRow(inputRef);
    const { attemptId, promptId } = (input?.value ?? {}) as { attemptId?: string | null; promptId?: string };
    if (typeof attemptId === 'string') {
      if (owed && origin) {
        const attempt = tx.readRow({ domain: 'occupancy.attempt', id: attemptId })?.value;
        if (attempt && !attempt.terminalSourceId && attempt.state !== 'released' && attempt.state !== 'terminated') return;
      }
      const batch = tx.readRow(promptId === undefined ? { domain: 'execution.openInput', id: attemptId }
        : { domain: 'execution.mailBatch', id: promptId });
      const batchState = (batch?.value.letters as FrozenLetters | undefined)?.[mail.messageId]?.state;
      if (owed && batchState !== 'consumed') return;
      if (closedWorker && batchState !== 'consumed' &&
          tx.readRow({ domain: 'occupancy.attempt', id: attemptId })?.value.state !== 'released') return;
    }
    if (input) rows.push({ ref: inputRef, expectedVersion: input.version });
  }
  return rows;
}
