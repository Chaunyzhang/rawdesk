import { readExecutionScope, type ExecutionScope, type RoleAddress } from '@rawdesk/contracts/base';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { DispatchStatus } from '@rawdesk/contracts/work';
import { currentRef, placementRef, type bind } from './attempt.js';

type Reader = Parameters<typeof bind>[0];
export const dispatchRef = (role: RoleAddress) => ({ domain: 'occupancy.dispatch', id: role.roleId });

function conflict(location: string) {
  return Object.assign(new Error(location), { code: 'WRITE_CONFLICT', location, retry: 'reconcileFirst' });
}

export function dispatchStatus(tx: Pick<Reader, 'readRow'>, role: RoleAddress): DispatchStatus {
  const status = tx.readRow(dispatchRef(role))?.value as DispatchStatus | undefined;
  return status ?? { role, paused: false, version: 0 };
}

export function setDispatch(tx: Reader, role: RoleAddress, paused: boolean, expectedVersion: number) {
  if (dispatchStatus(tx, role).version !== expectedVersion) throw conflict('expectedVersion');
  const head = tx.readRow(placementRef(role));
  const held = head?.value.dispatchAfterRelease !== undefined;
  const result: DispatchStatus = { role, paused: held || paused, version: expectedVersion + 1 };
  const rows = [{ ref: dispatchRef(role), expectedVersion, next: { version: result.version, value: result as Record<string, unknown> } }];
  // An explicit pause/resume during release applies to the successor. Older schedulers
  // continue seeing the ordinary paused row until there is a writable placement.
  if (held) rows.push({ ref: placementRef(role), expectedVersion: head.version, next: { version: head.version + 1,
    value: { ...head.value, dispatchAfterRelease: { paused, version: result.version } } } });
  return { result, changes: { rows } };
}

export function occupancyOf(tx: Pick<Reader, 'readRow'>, role: RoleAddress, includeAttempt = true) {
  const current = tx.readRow(currentRef(role))?.value;
  const attempt = includeAttempt && typeof current?.attemptId === 'string'
    ? tx.readRow({ domain: 'occupancy.attempt', id: current.attemptId })?.value as RoundAttempt | undefined : undefined;
  return { current, attempt };
}

export function executionScope(tx: Reader, role: RoleAddress): ExecutionScope | undefined {
  const row = tx.readRow(currentRef(role))?.value;
  if (!row || (row.scope !== 'world' && row.scope !== 'node')) return undefined;
  return readExecutionScope(tx.world.worldId, row);
}

// Retain the generation and its last attempt for history. Removing the session
// binding prevents the closed occupant from receiving another round permit.
export function closeOccupant(tx: Reader, role: RoleAddress, generation: number, releasing?: { handoffId: string; attemptId?: string }) {
  const ref = currentRef(role);
  const row = tx.readRow(ref);
  const placement = tx.readRow(placementRef(role))?.value;
  if (placement?.state === 'pendingHandoff' && placement.handoffId !== releasing?.handoffId) throw conflict('occupancy.placement');
  if (!row || row.value.occupancyGeneration !== generation || typeof row.value.sessionId !== 'string') {
    throw conflict('occupancy.generation');
  }
  const attemptId = releasing?.attemptId ?? row.value.attemptId;
  const value = { role, occupancyGeneration: generation, ...(typeof attemptId === 'string' && { attemptId }) };
  return { rows: [{ ref, expectedVersion: row.version, next: { version: row.version + 1, value } }] };
}
