import type { DatabaseSync } from 'node:sqlite';
import { readExecutionScope, type InstanceAddress } from '@rawdesk/contracts/base';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { RoundAttempt, RoundPermit } from '@rawdesk/contracts/round';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { sameInstance } from '@rawdesk/command-runtime/session-caller';
import { reconcileReservation } from '@rawdesk/budget/settle';
import { returnUnconfirmedDelivery } from '@rawdesk/conversations/delivery';
import { placementRef } from '@rawdesk/occupancy/attempt';
import { isClosedWorker } from '@rawdesk/organization/workers';
import { clearReminder, openReminder, organizationName } from '@rawdesk/owner-inbox/system-messages';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { holder } from './broker.js';
import { closeProviderRequests } from './provider-requests.js';
import { attemptRef, batchRef, handOverRef, intentRef, openInputRef, put, reconnectRef, wakeReturnedMail,
  type HandOver, type MailIntent, type RoundBatch } from './wake.js';

// Why a local round's result went unrecorded. Kept for diagnosis; nobody is shown it.
export const lostRoundRef = (attemptId: string) => ({ domain: 'execution.lostRound', id: attemptId });
export const processStopFailedItemId = (attemptId: string) => JSON.stringify(['execution.processStopFailed', attemptId]);

export type ReleaseTreePort = (seat: Pick<MailIntent['round'], 'role' | 'occupancyGeneration'> & { tree: MailIntent['tree'] }) => Promise<void>;
export type HandOverDeps = {
  db: DatabaseSync;
  options: Start;
  state: Pick<WriterState, 'closing' | 'relinquished'> & Partial<Pick<WriterState, 'active'>>;
  commit: Commit;
  schedule(): void;
  releaseTree?: ReleaseTreePort | undefined;
};

const inFlightHandOvers = new WeakMap<DatabaseSync, Set<string>>();

function readCurrentRow(db: DatabaseSync, domain: string, id: string) {
  const row = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
  return row && JSON.parse(String(row.value_json));
}

function closedSeatOrWorker(db: DatabaseSync, role: MailIntent['round']['role']) {
  const state = readCurrentRow(db, placementRef(role).domain, role.roleId)?.state;
  if (state === 'pendingHandoff' || state === 'closed') return true;
  return !!readCurrentRow(db, 'organization.role', role.roleId) &&
    readCurrentRow(db, 'organization.worker', role.roleId)?.archived === true;
}

function recordProcessStopFailed(tx: WriteTransaction, attemptId: string, reason: string) {
  const attempt = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt | undefined;
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  if (!attempt || !intent || intent.summary || attempt.terminalSourceId ||
      attempt.state !== 'needsReconciliation' || !sameInstance(attempt.binding.execution, tx.world)) return;
  const itemId = processStopFailedItemId(attemptId);
  if (tx.readRow({ domain: 'owner-inbox.item', id: itemId })?.value.status === 'open') return;
  const { role } = intent.round;
  const roleName = organizationName(tx, 'role', role.roleId) ?? '这个岗位';
  const scope = readExecutionScope(role.worldId, attempt.binding);
  const item: InboxItem = {
    itemId, kind: 'execution.processStopFailed', sourceId: attemptId, body: roleName + ' 这一轮的进程停不下来',
    sourceRole: role, conversationId: intent.conversationId, ...scope, status: 'open', visibility: 'owner',
  };
  tx.apply(openReminder(tx, item, { attemptId, roleId: role.roleId, ...scope, reason }));
}

// Boss 2026-12-09: a round whose outcome is unknown goes to the role's own Agent, not to the boss.
// Call only once the round's process is gone: released by a handoff, released after its connection broke, or lost with its host.
// The attempt ends. Its unconsumed letters go back to the role's mailbox, and the role's next round opens with a note
// telling the Agent they may already be handled. What the lost round did outside stays unknown; checking it is the Agent's job.
// A letter wakes the role on its own once. Lost again, it waits for the role's next wake.
export function handOverRound(db: DatabaseSync, tx: WriteTransaction, attemptId: string, nowMs = Date.now()) {
  const ref = attemptRef(attemptId);
  const attempt = tx.readRow(ref)?.value as RoundAttempt | undefined;
  const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
  // Summary handoffs have their own deadline closure; keep skipping them here.
  if (!attempt || !intent || intent.summary || attempt.terminalSourceId || attempt.state === 'released' ||
      attempt.state === 'terminated' || !sameInstance(attempt.binding.execution, tx.world)) return;
  const { round } = intent;
  put(tx, ref, { ...attempt, state: 'terminated' });
  tx.apply({ rows: closeProviderRequests(db, tx, attemptId, nowMs) });
  const hold = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value;
  const permit = hold?.permit as RoundPermit | undefined;
  if (permit && hold?.state === 'reserved') {
    tx.apply(reconcileReservation(tx, permit.consumptionId, JSON.stringify(['execution.handOver', attemptId])).changes);
  }
  if (!intent.vendorTurn) {
    const open = tx.readRow(openInputRef(attemptId))?.value as RoundBatch | undefined;
    const wakeIds: string[] = [];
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
      put(tx, handOverRef(deliveryId), { fromAttemptId: attemptId, atMs: nowMs, count } satisfies HandOver);
      if (count === 1) wakeIds.push(messageId);
    }
    wakeReturnedMail(tx, round.role, wakeIds);
  }
  tx.apply({ rows: clearReminder(tx, processStopFailedItemId(attemptId), 'execution.processStopFailed') });
  return 'handedOver' as const;
}

// Stop the original process tree before handing over. Failed stops raise an owner reminder and retry on next schedule.
export async function handOverAttempt(deps: HandOverDeps, attemptId: string) {
  const { db, options, state, commit, schedule, releaseTree } = deps;
  if (state.closing || state.relinquished) return false;
  let active = inFlightHandOvers.get(db);
  if (!active) inFlightHandOvers.set(db, active = new Set());
  if (active.has(attemptId)) return false;
  const attempt = readCurrentRow(db, attemptRef(attemptId).domain, attemptId) as RoundAttempt | undefined;
  const intent = readCurrentRow(db, intentRef(attemptId).domain, attemptId) as MailIntent | undefined;
  if (!attempt || !intent || intent.summary || attempt.terminalSourceId ||
      attempt.state !== 'needsReconciliation' || !sameInstance(attempt.binding.execution, options.instance) ||
      closedSeatOrWorker(db, intent.round.role)) return false;
  const { round } = intent;
  active.add(attemptId);
  try {
    try {
      await (releaseTree ?? (seat => holder(options, 'releaseTree', seat)))({
        role: round.role, occupancyGeneration: round.occupancyGeneration, tree: intent.tree,
      });
    } catch (error) {
      if (state.closing || state.relinquished) return false;
      console.error('Hand-over of', attemptId, 'waits: its process could not be stopped', error);
      commit('execution.processStopFailed', tx => {
        recordProcessStopFailed(tx, attemptId, error instanceof Error ? error.message : String(error));
      });
      return false;
    }
    if (state.closing || state.relinquished) return false;
    const outcome = commit('execution.handOver', tx => {
      const current = tx.readRow(attemptRef(attemptId))?.value as RoundAttempt | undefined;
      if (current?.state !== 'needsReconciliation') return;
      const placementState = tx.readRow(placementRef(round.role))?.value.state;
      if (placementState === 'pendingHandoff' || placementState === 'closed' || isClosedWorker(tx, round.role)) return;
      return handOverRound(db, tx, attemptId);
    });
    if (outcome !== 'handedOver') return false;
    schedule();
    return true;
  } finally {
    active.delete(attemptId);
  }
}

function shouldHandOverOrphan(db: DatabaseSync, instance: InstanceAddress, attemptId: string) {
  const attempt = readCurrentRow(db, attemptRef(attemptId).domain, attemptId) as RoundAttempt | undefined;
  const intent = readCurrentRow(db, intentRef(attemptId).domain, attemptId) as MailIntent | undefined;
  if (!attempt || !intent || intent.summary || attempt.state !== 'needsReconciliation' || attempt.terminalSourceId ||
      !sameInstance(attempt.binding.execution, instance)) return false;
  const { round } = attempt.binding;
  if (closedSeatOrWorker(db, round.role)) return false;
  const seat = readCurrentRow(db, 'occupancy.current', round.role.roleId);
  const stopReminder = readCurrentRow(db, 'owner-inbox.item', processStopFailedItemId(attemptId));
  return seat?.occupancyGeneration !== round.occupancyGeneration || seat?.sessionId !== round.sessionId || seat?.attemptId !== attemptId ||
    readCurrentRow(db, reconnectRef(attemptId).domain, attemptId)?.hostLost === true ||
    (stopReminder?.kind === 'execution.processStopFailed' && stopReminder?.status === 'open');
}

// At start and on schedule: local rounds left unknown whose process can be stopped first
// (seat moved on, host is lost, or an earlier stop failed). Skip closed seats and retired workers.
export function handOverOrphanedRounds(deps: HandOverDeps) {
  const { db, options, state } = deps;
  if (state.closing || state.relinquished) return Promise.resolve();
  const ids = db.prepare(`SELECT id FROM current_rows WHERE domain='occupancy.attempt'
    AND value_json ->> '$.state'='needsReconciliation' AND value_json ->> '$.terminalSourceId' IS NULL`).all().map(row => String(row.id));
  if (!ids.length) return Promise.resolve();
  const tasks: Promise<boolean>[] = [];
  for (const id of ids) {
    if (shouldHandOverOrphan(db, options.instance, id)) tasks.push(handOverAttempt(deps, id));
  }
  return tasks.length ? Promise.all(tasks).then(() => undefined) : Promise.resolve();
}
