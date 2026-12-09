import type { DatabaseSync } from 'node:sqlite';
import type { Message } from '@rawdesk/contracts/base';
import type { MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import type { RoundAttempt, RoundPermit } from '@rawdesk/contracts/round';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { sameInstance } from '@rawdesk/command-runtime/session-caller';
import { reconcileReservation } from '@rawdesk/budget/settle';
import { returnUnconfirmedDelivery } from '@rawdesk/conversations/delivery';
import { requestsWake } from '@rawdesk/conversations/members';
import { placementRef, releaseUnsentAttempt } from '@rawdesk/occupancy/attempt';
import { isClosedWorker } from '@rawdesk/organization/workers';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import type { Commit } from '../runtime/writer-commands.js';
import { resolveInvalidReport } from './ingest.js';
import { closeProviderRequests } from './provider-requests.js';
import { attemptRef, batchRef, handOverRef, intentRef, openInputRef, put, reconnectRef, requeueUnsentMail,
  type HandOver, type MailIntent, type RoundBatch } from './wake.js';

// Why a local round's result went unrecorded. Kept for diagnosis; nobody is shown it.
export const lostRoundRef = (attemptId: string) => ({ domain: 'execution.lostRound', id: attemptId });

// Boss 2026-12-09: a round whose outcome is unknown goes to the role's own Agent, not to the boss.
// Call only once the round's process is gone: released by a handoff, released after its connection broke, or lost with its host.
// The attempt ends. Its unconsumed letters go back to the role's mailbox, and the role's next round opens with a note
// telling the Agent they may already be handled. What the lost round did outside stays unknown; checking it is the Agent's job.
// A letter wakes the role on its own once. Lost again, it waits for the role's next wake.
export function handOverRound(db: DatabaseSync, tx: WriteTransaction, attemptId: string, nowMs = Date.now()) {
  const ref = attemptRef(attemptId);
  const attempt = tx.readRow(ref)?.value as RoundAttempt | undefined;
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  if (!attempt || !intent || intent.summary || intent.vendorTurn || attempt.terminalSourceId || attempt.state === 'released' ||
      attempt.state === 'terminated' || !sameInstance(attempt.binding.execution, tx.world)) return;
  const { round } = intent;
  const hold = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value;
  const permit = hold?.permit as RoundPermit | undefined;
  if (permit && hold?.state === 'reserved' && !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId }) &&
      (attempt.state === 'starting' || attempt.state === 'needsReconciliation') &&
      attempt.inputState !== 'vendorAccepted' && attempt.inputState !== 'consumed') {
    // The permit was never used, so nothing reached the Agent: the hold is released and the letters simply go back.
    tx.apply(reconcileReservation(tx, permit.consumptionId, JSON.stringify(['execution.handOver', attemptId])).changes);
    tx.apply(releaseUnsentAttempt(tx, round));
    requeueUnsentMail(tx, intent);
    resolveInvalidReport(tx, attemptId);
    return 'unsent' as const;
  }
  put(tx, ref, { ...attempt, state: 'terminated' });
  tx.apply({ rows: closeProviderRequests(db, tx, attemptId, nowMs) });
  const reason = tx.readRow(lostRoundRef(attemptId))?.value.reason;
  const open = tx.readRow(openInputRef(attemptId))?.value as RoundBatch | undefined;
  let wakes = false;
  for (const row of db.prepare(`SELECT id, value_json FROM current_rows WHERE domain='execution.mailInput'
      AND value_json ->> '$.attemptId'=?`).all(attemptId)) {
    const deliveryId = String(row.id);
    const binding = JSON.parse(String(row.value_json)) as { promptId?: string };
    const [messageId] = JSON.parse(deliveryId) as [string, string];
    const receipt = tx.readRow({ domain: 'conversations.delivery', id: deliveryId })?.value;
    const batch = binding.promptId ? tx.readRow(batchRef(binding.promptId))?.value as RoundBatch | undefined : open;
    if (receipt?.status === 'consumed' || batch?.letters?.[messageId]?.state === 'consumed') continue;
    put(tx, { domain: 'execution.mailInput', id: deliveryId }, { attemptId: null });
    // Accepted by the lost round's vendor is not received by the role's next round.
    if (receipt?.status === 'received') put(tx, { domain: 'conversations.delivery', id: deliveryId },
      { ...receipt, status: 'pending', commitSequence: tx.commitSequence });
    const returned = returnUnconfirmedDelivery(tx, messageId, round);
    if (returned) tx.apply(returned);
    const count = ((tx.readRow(handOverRef(deliveryId))?.value as HandOver | undefined)?.count ?? 0) + 1;
    put(tx, handOverRef(deliveryId), { fromAttemptId: attemptId, atMs: nowMs, count, ...(typeof reason === 'string' && { reason }) } satisfies HandOver);
    const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
    if (count === 1 && mail && !tx.readRow({ domain: 'execution.mailSource', id: messageId })) {
      const membership = tx.readRow(membershipVersionRef(mail.conversationId, mail.memberVersion))?.value as MembershipSnapshot | undefined;
      wakes ||= requestsWake(mail, round.role, membership);
    }
  }
  if (wakes && !isClosedWorker(tx, round.role)) {
    const marker = tx.readRow(mailWakeupRef(round.role))?.value;
    if (marker && marker.status !== 'pending') put(tx, mailWakeupRef(round.role), { ...marker, status: 'pending' });
  }
  // Cards an earlier engine raised for this round are not the boss's to-do either.
  resolveInvalidReport(tx, attemptId);
  return 'handedOver' as const;
}

// At start: local rounds an earlier engine left unknown whose process cannot come back,
// because the seat has moved on (handoff, later round) or the host is gone.
export function handOverOrphanedRounds(db: DatabaseSync, commit: Commit) {
  const ids = db.prepare(`SELECT id FROM current_rows WHERE domain='occupancy.attempt'
    AND value_json ->> '$.state'='needsReconciliation' AND value_json ->> '$.terminalSourceId' IS NULL`).all().map(row => String(row.id));
  for (const id of ids) commit('execution.handOver', tx => {
    const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt | undefined;
    if (attempt?.state !== 'needsReconciliation' || !sameInstance(attempt.binding.execution, tx.world)) return;
    const { round } = attempt.binding;
    if (tx.readRow(placementRef(round.role))?.value.state === 'pendingHandoff') return;
    const seat = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
    if (seat?.occupancyGeneration !== round.occupancyGeneration || seat.sessionId !== round.sessionId || seat.attemptId !== id ||
        tx.readRow(reconnectRef(id))?.value.hostLost === true) handOverRound(db, tx, id);
  });
}
