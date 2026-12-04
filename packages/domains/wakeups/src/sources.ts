import type { ReceiptRef, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { LoopRegistration, SourceRegistration, WakeOccurrence } from '@rawdesk/contracts/collaboration';
import { occurrenceRef } from './occurrences.js';

export const sourceRef = (sourceId: string) => ({ domain: 'wakeups.source', id: sourceId });
export const loopRef = (loopId: string) => ({ domain: 'wakeups.loop', id: loopId });

export function observedSource(registration: SourceRegistration) {
  return { sourceId: registration.source.sourceId, version: registration.version, cursor: registration.cursor };
}

export function createTriggerOccurrence(occurrence: Omit<WakeOccurrence, 'actionId' | 'status'>) {
  const { occurrenceId, receipt } = occurrence;
  const actionId = JSON.stringify(['wakeups.dispatch', occurrenceId]);
  const value: WakeOccurrence = { ...occurrence, actionId, status: 'pending' };
  return {
    rows: [{ ref: occurrenceRef(occurrenceId), expectedVersion: 0, next: { version: 1, value } }],
    outbox: [{ actionId, commandId: receipt.commandId, kind: 'wakeups.dispatch', payload: { occurrenceId } }],
  };
}

export function loopOccurrence(registration: LoopRegistration, terminal: {
  attemptId: string; terminalSourceId: string; role: RoleAddress; occurredAt: number; workspace: WorkspaceRef;
}, receipt: ReceiptRef) {
  const { loop } = registration;
  const { loopId, scope, prompt } = loop;
  const { attemptId, role, occurredAt, workspace } = terminal;
  return createTriggerOccurrence({
    kind: 'loop', occurrenceId: JSON.stringify(['loop', loopId, attemptId]), loopId, terminalAttemptId: attemptId,
    role, scope, workspace, occurredAt, dueAtMs: occurredAt, receipt, ...(prompt && { prompt }),
    reason: 'Previous round ended: ' + terminal.terminalSourceId,
  });
}
