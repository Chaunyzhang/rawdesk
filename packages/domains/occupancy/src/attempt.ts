import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { WorldAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { RoundAttempt, RoundBinding, RoundPermit, RoundRef } from '@rawdesk/contracts/round';
import type { FirstInput } from './handoff.js';

type Reader = {
  world: WorldAddress;
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
};
export type SessionEndReason = 'handoff' | 'accountChanged' | 'executionChanged' | 'resumeRefused';
export type SessionReason = 'initial' | SessionEndReason;
export type SessionLifetimeDecision =
  | { action: 'keep'; sessionId: string; sessionReason: SessionReason }
  | { action: 'reopen'; reason: SessionEndReason };

export type OccupantSettings = Omit<RoundBinding, 'round'> & { sessionId: string };
export type Occupant = OccupantSettings & {
  role: RoleAddress;
  occupancyGeneration: number;
  attemptId?: string;
  sessionReason?: SessionReason;
};

/**
 * Single session-lifetime decision point across occupancy transitions.
 * Only explicit handoff, account/execution changes, or confirmed vendor
 * resume refusals end the current session; all other config/runtime/scope/
 * workspace changes preserve sessionId for round-boundary resume.
 */
export function decideSessionLifetime(
  current: Pick<Occupant, 'sessionId' | 'accountRef' | 'execution' | 'sessionReason'> | undefined,
  desired: Pick<OccupantSettings, 'accountRef' | 'execution'>,
  options: { explicitHandoff?: boolean; resumeRefused?: boolean } = {},
): SessionLifetimeDecision {
  if (!current?.sessionId) return { action: 'reopen', reason: 'handoff' };
  if (options.resumeRefused) return { action: 'reopen', reason: 'resumeRefused' };
  if (current.accountRef !== desired.accountRef) return { action: 'reopen', reason: 'accountChanged' };
  if (!isDeepStrictEqual(current.execution, desired.execution)) return { action: 'reopen', reason: 'executionChanged' };
  if (options.explicitHandoff) return { action: 'reopen', reason: 'handoff' };
  return { action: 'keep', sessionId: current.sessionId, sessionReason: current.sessionReason ?? 'initial' };
}
export const currentRef = (role: RoleAddress) => ({ domain: 'occupancy.current', id: role.roleId });
export const placementRef = (role: RoleAddress) => ({ domain: 'occupancy.placement', id: role.roleId });
export const handoffInputRef = (id: string) => ({ domain: 'occupancy.handoffInput', id });

function conflict(location: string) {
  return Object.assign(new Error(location), { code: 'WRITE_CONFLICT', location, retry: 'reconcileFirst' });
}

function checkRole(tx: Reader, role: RoleAddress) {
  if (role.worldId !== tx.world.worldId || role.deviceId !== tx.world.deviceId ||
      role.instanceId !== tx.world.instanceId) throw conflict('occupancy.role');
}

function change(domain: string, id: string, version: number, value: Record<string, unknown>) {
  return { ref: { domain, id }, expectedVersion: version, next: { version: version + 1, value } };
}

// Called when assigning a holder. Organization supplies the execution scope, including
// the inherited scope of a temporary worker. The admission request cannot override it.
export function assignOccupant(tx: Reader, role: RoleAddress, settings: OccupantSettings, expectedGeneration: number,
  authority?: 'start' | { handoffId: string }, sessionReason?: SessionReason) {
  checkRole(tx, role);
  const row = tx.readRow(currentRef(role));
  const current = row?.value as Occupant | undefined;
  const placement = tx.readRow(placementRef(role))?.value;
  if (typeof authority === 'object') {
    if (placement?.state !== 'pendingHandoff' || placement.handoffId !== authority.handoffId) throw conflict('occupancy.placement');
  } else if (authority === 'start') {
    if (current?.sessionId || placement?.state === 'pendingHandoff') throw conflict('occupancy.placement');
  } else if (placement && (placement.state !== 'active' || placement.handoffId)) throw conflict('occupancy.placement');
  if ((current?.occupancyGeneration ?? 0) !== expectedGeneration) throw conflict('occupancy.generation');
  const occupant: Occupant = {
    ...settings,
    role,
    occupancyGeneration: expectedGeneration + 1,
    sessionReason: sessionReason ?? (expectedGeneration === 0 ? 'initial' : 'handoff'),
  };
  return { rows: [change('occupancy.current', role.roleId, row?.version ?? 0, occupant)] };
}

// A settings change belongs to the next round. Reopening a driver connection
// preserves the session ID unless occupancy transitions via handoff, account/execution switch, or resume refusal.
export function prepareOccupant(tx: Reader, role: RoleAddress, desired: Omit<OccupantSettings, 'sessionId'>,
  options: { hotReload?: boolean; reopen?: boolean; resumeRefused?: boolean; explicitSelection?: boolean } = {}) {
  checkRole(tx, role);
  const placement = tx.readRow(placementRef(role))?.value;
  if (placement?.state === 'pendingHandoff' || placement?.state === 'closed') return;
  const ref = { domain: 'occupancy.current', id: role.roleId };
  const row = tx.readRow(ref);
  const current = row?.value as Occupant | undefined;
  if (!row) {
    const sessionId = randomUUID();
    return {
      sessionId,
      occupancyGeneration: 1,
      sessionReason: 'initial' as const,
      changes: assignOccupant(tx, role, { ...desired, sessionId }, 0, undefined, 'initial'),
    };
  }
  if (!current?.sessionId) return;
  const appointed = placement?.handoffId !== undefined;
  if (appointed && (current.accountRef !== desired.accountRef || !isDeepStrictEqual(current.execution, desired.execution))) return;
  // The appointed model, effort and permission mode belong to this placement across rounds unless
  // explicitly updated by the caller's live selection.
  if (appointed && !options.explicitSelection) {
    const { reasoningEffort: _inherited, permissionMode: _mode, ...rest } = desired;
    desired = { ...rest, model: current.model, ...(current.reasoningEffort !== undefined && { reasoningEffort: current.reasoningEffort }),
      ...(current.permissionMode !== undefined && { permissionMode: current.permissionMode }) };
  }
  const { role: _role, attemptId, sessionId, occupancyGeneration, sessionReason: _oldReason, ...settings } = current;
  const { grantVersion: _grant, ruleVersion: _rules, ...oldSettings } = settings;
  const { grantVersion, ruleVersion, sessionReason: _newReason, ...newSettings } =
    desired as Omit<OccupantSettings, 'sessionId'> & { sessionReason?: SessionReason };
  const explicitHandoff = options.reopen === true;
  const resumeRefused = options.resumeRefused === true;
  if (!explicitHandoff && !resumeRefused && isDeepStrictEqual(oldSettings, newSettings)) {
    return { sessionId, occupancyGeneration, sessionReason: current.sessionReason ?? 'initial', changes: { rows: [] } };
  }
  const attempt = attemptId && tx.readRow({ domain: 'occupancy.attempt', id: attemptId })?.value;
  if (attempt && !attempt.terminalSourceId && attempt.state !== 'released' && attempt.state !== 'terminated') return;
  const decision = decideSessionLifetime(current, desired, { explicitHandoff, resumeRefused });
  const nextSession = decision.action === 'keep' ? decision.sessionId : randomUUID();
  const sessionReason: SessionReason = decision.action === 'keep' ? decision.sessionReason : decision.reason;
  const { sessionReason: _ignoredReason, ...desiredSettings } =
    desired as Omit<OccupantSettings, 'sessionId'> & { sessionReason?: SessionReason };
  const next: Occupant = {
    ...desiredSettings,
    role,
    ...(attemptId !== undefined && { attemptId }),
    occupancyGeneration,
    sessionId: nextSession,
    sessionReason,
  };
  return {
    sessionId: nextSession,
    occupancyGeneration,
    sessionReason,
    ...(decision.action === 'reopen' && { retiredSessionId: sessionId }),
    changes: { rows: [change(ref.domain, ref.id, row.version, next)] },
  };
}

export function bindingMatchesSeat(seat: RoundBinding, binding: RoundBinding): boolean {
  if (isDeepStrictEqual(seat, binding)) return true;
  // Builtin RAW seat remains fixed on world scope while its round budget/credentials follow initiating scope.
  if (binding.round.role.roleId !== 'raw' || seat.scope !== 'world' || seat.worldId !== binding.worldId) {
    return false;
  }
  const { scope: _seatScope, worldId: _seatWorld, scopeId: _seatScopeId, ...seatBase } = seat;
  const { scope: _bScope, worldId: _bWorld, scopeId: _bScopeId, ...bindingBase } = binding;
  return (binding.scope === 'world' || (binding.scope === 'node' && typeof binding.scopeId === 'string' && binding.scopeId.length > 0))
    && isDeepStrictEqual(seatBase, bindingBase);
}

export function bind(tx: Reader, round: RoundRef): RoundBinding {
  checkRole(tx, round.role);
  if (tx.readRow(placementRef(round.role))?.value.state === 'pendingHandoff') throw conflict('occupancy.placement');
  const current = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value as Occupant | undefined;
  if (!current || current.occupancyGeneration !== round.occupancyGeneration || current.sessionId !== round.sessionId) {
    throw conflict('occupancy.generation');
  }
  const { role, occupancyGeneration, sessionId, attemptId, sessionReason: _reason, ...settings } = current;
  return { ...settings, round };
}

export function bindForRound(tx: Reader, round: RoundRef, roundScope?: { scope: 'world' | 'node'; worldId: string; scopeId?: string }): RoundBinding {
  const seat = bind(tx, round);
  if (!roundScope) return seat;
  const { scopeId: _seatScopeId, ...rest } = seat;
  const bound: RoundBinding = {
    ...rest,
    scope: roundScope.scope,
    worldId: roundScope.worldId,
    ...(roundScope.scope === 'node' && typeof roundScope.scopeId === 'string' && { scopeId: roundScope.scopeId }),
  };
  if (!bindingMatchesSeat(seat, bound)) throw conflict('occupancy.binding');
  return bound;
}

export function checkHolder(tx: Reader, binding: RoundBinding): void {
  // Budget pins the applicable rule revision at admission. A later limit change keeps the issued round live.
  const current = { ...bind(tx, binding.round), ruleVersion: binding.ruleVersion };
  if (!bindingMatchesSeat(current, binding)) throw conflict('occupancy.binding');
}

function firstInputFor(tx: Reader, round: RoundRef) {
  const head = tx.readRow(placementRef(round.role))?.value;
  if (head?.state !== 'active' || typeof head.handoffId !== 'string') return;
  const ref = handoffInputRef(head.handoffId);
  const row = tx.readRow(ref);
  if (!row) return;
  const { attemptId, input } = row.value;
  // Only a provably unsent first attempt can return the package for another attempt.
  if (typeof attemptId === 'string' && attemptId !== round.attemptId &&
      tx.readRow({ domain: 'occupancy.attempt', id: attemptId })?.value.state !== 'released') return;
  return { input: input as FirstInput, changes: { rows: attemptId === round.attemptId ? [] :
    [change(ref.domain, ref.id, row.version, { input, attemptId: round.attemptId })] } };
}

// Read the package reserved by ordinary round admission for this exact first attempt.
export function claimHandoffInput(tx: Reader, round: RoundRef) {
  const current = tx.readRow(currentRef(round.role))?.value;
  if (!current || !isDeepStrictEqual(current.role, round.role) || current.occupancyGeneration !== round.occupancyGeneration ||
      current.sessionId !== round.sessionId || current.attemptId !== round.attemptId ||
      tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })?.value.state === 'released') return;
  return firstInputFor(tx, round);
}

export function start(tx: Reader, permit: RoundPermit) {
  const { round } = permit.binding;
  checkHolder(tx, permit.binding);
  const row = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId });
  if (row) {
    const attempt = row.value as RoundAttempt;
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
  const attempt: RoundAttempt = { binding: permit.binding, state: 'starting', inputState: 'intentRecorded' };
  return { rows: [change('occupancy.attempt', round.attemptId, 0, attempt),
    change('occupancy.current', round.role.roleId, current.version, { ...current.value, attemptId: round.attemptId }),
    ...firstInputFor(tx, round)?.changes.rows ?? []] };
}

export function finishAttempt(tx: Reader, round: RoundRef, terminalSourceId: string) {
  const row = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId });
  const attempt = row?.value as RoundAttempt | undefined;
  if (!row || !attempt || attempt.state === 'released' || !isDeepStrictEqual(attempt.binding.round, round)) {
    throw conflict('occupancy.attempt');
  }
  if (attempt.terminalSourceId) return { rows: [] };
  return { rows: [change('occupancy.attempt', round.attemptId, row.version, { ...attempt, state: 'idle', terminalSourceId })] };
}

export function releaseUnsentAttempt(tx: Reader, round: RoundRef, rejection?: import('@rawdesk/contracts/driver').OpenRoundRejected) {
  const row = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId });
  const attempt = row?.value as RoundAttempt | undefined;
  if (!row || !attempt || !isDeepStrictEqual(attempt.binding.round, round)) throw conflict('occupancy.attempt');
  if (attempt.state === 'released') return { rows: [] };
  const rejectedOpen = attempt.state === 'inRound' && rejection?.kind === 'driver.openRejected' &&
    rejection.dispatch === 'notSent' && rejection.attemptId === round.attemptId;
  if ((!rejectedOpen && attempt.state !== 'starting' && attempt.state !== 'needsReconciliation') ||
      attempt.inputState === 'vendorAccepted' || attempt.inputState === 'consumed' || attempt.terminalSourceId) {
    throw conflict('occupancy.openRejected');
  }
  const { inputState, ...original } = attempt;
  return { rows: [change('occupancy.attempt', round.attemptId, row.version, { ...original, state: 'released' })] };
}
