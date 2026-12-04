import type { RoleAddress } from '@rawdesk/contracts/base';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { DispatchStatus } from '@rawdesk/contracts/work';
import type { bind } from './attempt.js';

type Reader = Parameters<typeof bind>[0];
export const dispatchRef = (role: RoleAddress) => ({ domain: 'occupancy.dispatch', id: role.roleId });
const currentRef = (role: RoleAddress) => ({ domain: 'occupancy.current', id: role.roleId });

function conflict(location: string) {
  return Object.assign(new Error(location), { code: 'WRITE_CONFLICT', location, retry: 'reconcileFirst' });
}

export function dispatchStatus(tx: Pick<Reader, 'readRow'>, role: RoleAddress): DispatchStatus {
  const status = tx.readRow(dispatchRef(role))?.value as DispatchStatus | undefined;
  return status ?? { role, paused: false, version: 0 };
}

export function setDispatch(tx: Reader, role: RoleAddress, paused: boolean, expectedVersion: number) {
  if (dispatchStatus(tx, role).version !== expectedVersion) throw conflict('expectedVersion');
  const result: DispatchStatus = { role, paused, version: expectedVersion + 1 };
  return { result, changes: { rows: [{ ref: dispatchRef(role), expectedVersion, next: { version: result.version, value: result } }] } };
}

export function occupancyOf(tx: Pick<Reader, 'readRow'>, role: RoleAddress, includeAttempt = true) {
  const current = tx.readRow(currentRef(role))?.value;
  const attempt = includeAttempt && typeof current?.attemptId === 'string'
    ? tx.readRow({ domain: 'occupancy.attempt', id: current.attemptId })?.value as RoundAttempt | undefined : undefined;
  return { current, attempt };
}

export function executionBusiness(tx: Reader, role: RoleAddress) {
  const businessId = tx.readRow(currentRef(role))?.value.businessId;
  return typeof businessId === 'string' ? businessId : undefined;
}

// Retain the generation and its last attempt for history. Removing the session
// binding prevents the closed occupant from receiving another round permit.
export function closeOccupant(tx: Reader, role: RoleAddress, generation: number) {
  const ref = currentRef(role);
  const row = tx.readRow(ref);
  if (!row || row.value.occupancyGeneration !== generation || typeof row.value.sessionId !== 'string') {
    throw conflict('occupancy.generation');
  }
  const value = { role, occupancyGeneration: generation, ...(typeof row.value.attemptId === 'string' && { attemptId: row.value.attemptId }) };
  return { rows: [{ ref, expectedVersion: row.version, next: { version: row.version + 1, value } }] };
}
