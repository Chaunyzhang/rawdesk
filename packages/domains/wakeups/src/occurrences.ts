import type { ReceiptRef, WorkspaceRef } from '@rawdesk/contracts/base';
import type { WaitRegistration, WakeOccurrence } from '@rawdesk/contracts/collaboration';

export const occurrenceRef = (occurrenceId: string) => ({ domain: 'wakeups.occurrence', id: occurrenceId });
export const waitOccurrenceId = (waitId: string) => JSON.stringify(['wait', waitId]);

export function createWaitOccurrence(wait: WaitRegistration, decision: { nowMs: number; deadlineMs?: number },
  receipt: ReceiptRef, workspace?: WorkspaceRef) {
  const { waitId, role, scope } = wait;
  const occurrenceId = waitOccurrenceId(waitId);
  const actionId = JSON.stringify(['wakeups.dispatch', occurrenceId]);
  const { nowMs, deadlineMs } = decision;
  const occurrence: WakeOccurrence = { kind: 'wait', waitId, occurrenceId, actionId, role, scope, receipt,
    ...(workspace && { workspace }), occurredAt: nowMs, dueAtMs: deadlineMs ?? nowMs, status: 'pending',
    reason: deadlineMs === undefined ? 'Waiting condition satisfied' : `Waiting deadline reached (${deadlineMs} ms UTC)` };
  return { occurrence, changes: {
    rows: [{ ref: occurrenceRef(occurrenceId), expectedVersion: 0, next: { version: 1, value: occurrence } }],
    outbox: [{ actionId, commandId: receipt.commandId, kind: 'wakeups.dispatch', payload: { occurrenceId } }],
  } };
}
