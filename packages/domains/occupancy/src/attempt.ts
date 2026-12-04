import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CompanyAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { RoundAttempt, RoundBinding, RoundPermit, RoundRef } from '@rawdesk/contracts/round';

type Reader = {
  company: CompanyAddress;
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
};
export type OccupantSettings = Omit<RoundBinding<'wire'>, 'round'> & { sessionId: string };
type Occupant = OccupantSettings & { role: RoleAddress; occupancyGeneration: number; attemptId?: string };

function conflict(location: string) {
  return Object.assign(new Error(location), { code: 'WRITE_CONFLICT', location, retry: 'reconcileFirst' });
}

function checkRole(tx: Reader, role: RoleAddress) {
  if (role.companyId !== tx.company.companyId || role.deviceId !== tx.company.deviceId ||
      role.instanceId !== tx.company.instanceId) throw conflict('occupancy.role');
}

function change(domain: string, id: string, version: number, value: Record<string, unknown>) {
  return { ref: { domain, id }, expectedVersion: version, next: { version: version + 1, value } };
}

// Called when assigning a holder. Organization supplies the execution business, including
// the inherited business of a temporary worker. The admission request cannot override it.
export function assignOccupant(tx: Reader, role: RoleAddress, settings: OccupantSettings, expectedGeneration: number) {
  checkRole(tx, role);
  const row = tx.readRow({ domain: 'occupancy.current', id: role.roleId });
  const current = row?.value as Occupant | undefined;
  if ((current?.occupancyGeneration ?? 0) !== expectedGeneration) throw conflict('occupancy.generation');
  const occupant: Occupant = { ...settings, role, occupancyGeneration: expectedGeneration + 1 };
  return { rows: [change('occupancy.current', role.roleId, row?.version ?? 0, occupant)] };
}

// A settings change belongs to the next round. Reopening a driver connection
// replaces its session ID while the appointed occupant keeps its generation.
export function prepareOccupant(tx: Reader, role: RoleAddress, desired: Omit<OccupantSettings, 'sessionId'>,
  options: { hotReload: boolean; reopen?: boolean }) {
  checkRole(tx, role);
  const ref = { domain: 'occupancy.current', id: role.roleId };
  const row = tx.readRow(ref);
  const current = row?.value as Occupant | undefined;
  if (!row) {
    const sessionId = randomUUID();
    return { sessionId, occupancyGeneration: 1, changes: assignOccupant(tx, role, { ...desired, sessionId }, 0) };
  }
  if (!current?.sessionId) return;
  const { role: _role, attemptId, sessionId, occupancyGeneration, ...settings } = current;
  const { grantVersion: _grant, ruleVersion: _rules, ...oldSettings } = settings;
  const { grantVersion, ruleVersion, ...newSettings } = desired;
  if (!options.reopen && isDeepStrictEqual(oldSettings, newSettings)) {
    return { sessionId, occupancyGeneration, changes: { rows: [] } };
  }
  const attempt = attemptId && tx.readRow({ domain: 'occupancy.attempt', id: attemptId })?.value;
  if (attempt && !attempt.terminalSourceId && attempt.state !== 'released' && attempt.state !== 'terminated') return;
  // A new process environment or a different account cannot be applied to an existing connection.
  const reusable = !options.reopen && options.hotReload && settings.businessId === desired.businessId &&
    isDeepStrictEqual(settings.execution, desired.execution) && settings.accountRef === desired.accountRef &&
    settings.accountConfigVersion === desired.accountConfigVersion && settings.driverVersion === desired.driverVersion;
  const nextSession = reusable ? sessionId : randomUUID();
  const next = { ...desired, role, attemptId, occupancyGeneration, sessionId: nextSession };
  return { sessionId: nextSession, occupancyGeneration, ...(reusable ? {} : { retiredSessionId: sessionId }),
    changes: { rows: [change(ref.domain, ref.id, row.version, next)] } };
}

export function bind(tx: Reader, round: RoundRef): RoundBinding<'wire'> {
  checkRole(tx, round.role);
  const current = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value as Occupant | undefined;
  if (!current || current.occupancyGeneration !== round.occupancyGeneration || current.sessionId !== round.sessionId) {
    throw conflict('occupancy.generation');
  }
  const { role, occupancyGeneration, sessionId, attemptId, ...settings } = current;
  return { ...settings, round };
}

export function checkHolder(tx: Reader, binding: RoundBinding<'wire'>): void {
  // Budget pins the applicable rule revision at admission. A later limit change keeps the issued round live.
  const current = { ...bind(tx, binding.round), ruleVersion: binding.ruleVersion };
  if (!isDeepStrictEqual(current, binding)) throw conflict('occupancy.binding');
}

export function start(tx: Reader, permit: RoundPermit<'wire'>) {
  const { round } = permit.binding;
  checkHolder(tx, permit.binding);
  const row = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId });
  if (row) {
    const attempt = row.value as RoundAttempt<'wire'>;
    if (attempt.state === 'released' || attempt.terminalSourceId || !isDeepStrictEqual(attempt.binding, permit.binding)) {
      throw conflict('occupancy.attempt');
    }
    return { rows: [] };
  }
  const current = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })!;
  const previousId = current.value.attemptId;
  if (typeof previousId === 'string') {
    const state = tx.readRow({ domain: 'occupancy.attempt', id: previousId })?.value.state;
    if (state === 'starting' || state === 'inRound' || state === 'waitingOwner') throw conflict('occupancy.active');
  }
  const attempt: RoundAttempt<'wire'> = { binding: permit.binding, state: 'starting', inputState: 'intentRecorded' };
  return { rows: [change('occupancy.attempt', round.attemptId, 0, attempt),
    change('occupancy.current', round.role.roleId, current.version, { ...current.value, attemptId: round.attemptId })] };
}

export function finishAttempt(tx: Reader, round: RoundRef, terminalSourceId: string) {
  const row = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId });
  const attempt = row?.value as RoundAttempt<'wire'> | undefined;
  if (!row || !attempt || attempt.state === 'released' || !isDeepStrictEqual(attempt.binding.round, round)) {
    throw conflict('occupancy.attempt');
  }
  if (attempt.terminalSourceId) return { rows: [] };
  return { rows: [change('occupancy.attempt', round.attemptId, row.version, { ...attempt, state: 'idle', terminalSourceId })] };
}

export function releaseUnsentAttempt(tx: Reader, round: RoundRef) {
  const row = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId });
  const attempt = row?.value as RoundAttempt<'wire'> | undefined;
  if (!row || !attempt || !isDeepStrictEqual(attempt.binding.round, round)) throw conflict('occupancy.attempt');
  if (attempt.state === 'released') return { rows: [] };
  if ((attempt.state !== 'starting' && attempt.state !== 'needsReconciliation') ||
      attempt.inputState === 'vendorAccepted' || attempt.inputState === 'consumed' || attempt.terminalSourceId) {
    throw conflict('occupancy.openRejected');
  }
  const { inputState, ...original } = attempt;
  return { rows: [change('occupancy.attempt', round.attemptId, row.version, { ...original, state: 'released' })] };
}
