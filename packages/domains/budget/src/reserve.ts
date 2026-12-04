import { randomUUID } from 'node:crypto';
import { readExecutionScope } from '@rawdesk/contracts/base';
import { isDeepStrictEqual } from 'node:util';
import type { OpenRoundRejected } from '@rawdesk/contracts/driver';
import type {
  BudgetLimit, BudgetReservation, LedgerScope, PermitUse, RoundBinding, RoundPermit, TokenUsage, UsageBasis, WindowReservation,
} from '@rawdesk/contracts/round';
import {
  atLimit, budgetConflict, estimated, quantity, readLedger, rowChange, saveLedger,
  type BudgetChanges, type BudgetReader, type BudgetSource,
} from './limits.js';

export type ReservationInput = {
  intentId: string; binding: RoundBinding<'wire'>; currency: string; estimatedMicros: number;
  windows: WindowReservation[]; basis: UsageBasis; pricingVersion?: string; tokens?: TokenUsage; pricedModel?: string;
};

type ReservedWindow = WindowReservation & { remainingBps?: number; observed?: boolean };
export type StoredReservation = Omit<BudgetReservation<'wire'>, 'windows'> & {
  limits: BudgetLimit[];
  windows: ReservedWindow[];
  tokens?: TokenUsage;
  pricedModel?: string;
  meteredMicros: number;
  meteredBasis?: UsageBasis;
  provisionalModels?: number;
  modelResultBasis?: UsageBasis;
  estimatedModelBases?: Record<string, UsageBasis>;
  unpricedSources?: number;
  netMicros?: number;
  terminalSourceId?: string;
  rejectedRequestId?: string;
  lastTotal?: { sourceId: string; observedAtMs: number; sequence?: number };
};

export function moneyScopes(binding: RoundBinding<'wire'>, currency: string): LedgerScope[] {
  const owner = readExecutionScope(binding.round.role.companyId, binding);
  const company: LedgerScope = { kind: 'company', scopeId: owner.companyId, currency };
  return owner.scope === 'business' ? [{ kind: 'business', scopeId: owner.businessId, currency }, company] : [company];
}

export function windowScope(binding: RoundBinding<'wire'>, windowId: string): LedgerScope {
  return { kind: 'accountWindow', scopeId: binding.accountRef, windowId };
}

export function budgetSource(permit: Pick<RoundPermit<'wire'>, 'binding' | 'intentId' | 'consumptionId'>, sourceId: string): BudgetSource {
  const { binding } = permit;
  const owner = readExecutionScope(binding.round.role.companyId, binding);
  return { role: binding.round.role, ...(owner.scope === 'business' && !binding.scope ? { businessId: owner.businessId } : owner),
    intentId: permit.intentId, consumptionId: permit.consumptionId, sourceId };
}

export function reservationFor(tx: BudgetReader, consumptionId: string) {
  const index = tx.readRow({ domain: 'budget.consumption', id: consumptionId });
  const intentId = index?.value.intentId;
  const row = typeof intentId === 'string' && tx.readRow({ domain: 'budget.reservation', id: intentId });
  if (!row) throw budgetConflict('budget.consumption');
  const reservation = row.value as StoredReservation;
  return { version: row.version, value: { ...reservation, windows: reservation.windows.map(w => ({ ...w })) } };
}

export function reserve(tx: BudgetReader, input: ReservationInput) {
  const { binding, intentId, basis, currency, windows } = input;
  const { role, attemptId } = binding.round;
  const changes: BudgetChanges = { rows: [], events: [] };
  if (role.companyId !== tx.company.companyId || role.deviceId !== tx.company.deviceId ||
      role.instanceId !== tx.company.instanceId) throw budgetConflict('budget.company');
  const prior = tx.readRow({ domain: 'budget.reservation', id: intentId })?.value as StoredReservation | undefined;
  if (prior) {
    const originalRules = { ...binding, ruleVersion: prior.permit.binding.ruleVersion };
    if (prior.state !== 'reserved' || !isDeepStrictEqual(prior.permit.binding, originalRules) || prior.currency !== currency) {
      throw budgetConflict('budget.reservation.intentId');
    }
    return { admitted: true as const, permit: prior.permit, changes };
  }
  // One attempt owns one consumption, independently of transport and command IDs.
  const consumptionId = 'round/' + attemptId;
  if (tx.readRow({ domain: 'budget.consumption', id: consumptionId })) throw budgetConflict('budget.reservation.attemptId');
  const ids = new Set(windows.map(w => w.windowId));
  if (ids.size !== windows.length || !isDeepStrictEqual([...ids].sort(), [...binding.accountWindowIds].sort())) {
    throw budgetConflict('budget.reservation.accountWindows');
  }
  const reservedMicros = quantity(input.estimatedMicros);
  const commitments = [
    ...moneyScopes(binding, currency).map(scope => ({ scope, amount: reservedMicros, basis })),
    ...windows.map(w => ({ scope: windowScope(binding, w.windowId), amount: quantity(w.reservedBps),
      basis: estimated(basis, '按本轮预计窗口用量预留') })),
  ].map(entry => ({ ...entry, ledger: readLedger(tx, entry.scope) }));
  const exhausted = commitments.filter(({ ledger, amount }) => atLimit(ledger.value, amount)).map(c => c.scope);
  const source = budgetSource({ binding, intentId, consumptionId }, intentId);
  if (exhausted.length) {
    // A zero limit can precede the first attempt. Attribute the existing brake to its source chat.
    for (const { ledger } of commitments) {
      if (atLimit(ledger.value) && ledger.value.notified !== 100) saveLedger(changes, ledger, source);
    }
    return { admitted: false as const, exhausted, changes };
  }
  const limits = commitments.flatMap(({ scope, ledger }) =>
    ledger.value.limit === undefined ? [] : [{ scope, limit: ledger.value.limit }]);
  const ruleRevision = commitments.reduce((latest, { ledger }) => Math.max(latest, ledger.value.limitChangedAt ?? 0), 0);
  const permit: RoundPermit<'wire'> = { binding: { ...binding, ruleVersion: ruleRevision || binding.ruleVersion },
    consumptionId, intentId, permitId: randomUUID(), reservationId: randomUUID() };
  const reservation: StoredReservation = {
    permit, limits, state: 'reserved', currency, reservedMicros, windows, basis, meteredMicros: 0,
    ...(input.pricingVersion !== undefined && { pricingVersion: input.pricingVersion }),
    ...(input.pricedModel !== undefined && { pricedModel: input.pricedModel }),
    ...(input.tokens !== undefined && { tokens: input.tokens }),
  };
  changes.rows.push(rowChange('budget.reservation', intentId, 0, reservation),
    rowChange('budget.consumption', consumptionId, 0, { intentId }));
  for (const { ledger, amount, basis: entryBasis } of commitments) {
    ledger.value.reserved += amount;
    saveLedger(changes, ledger, source, entryBasis);
  }
  changes.events.push({ eventId: JSON.stringify(['budget.reserved', consumptionId]), kind: 'budget.reserved',
    target: role, commandId: intentId, data: { consumptionId, reservationId: permit.reservationId, reservedMicros, currency, windows } });
  return { admitted: true as const, permit, changes };
}

export function consumePermit(tx: BudgetReader, permit: RoundPermit<'wire'>): BudgetChanges {
  const reservation = tx.readRow({ domain: 'budget.reservation', id: permit.intentId })?.value as StoredReservation | undefined;
  if (reservation?.state !== 'reserved' || !isDeepStrictEqual(permit, reservation.permit) ||
      tx.readRow({ domain: 'budget.permitUse', id: permit.permitId })) throw budgetConflict('budget.permitUse');
  const use: PermitUse = { permitId: permit.permitId, intentId: permit.intentId,
    consumptionId: permit.consumptionId, attemptId: permit.binding.round.attemptId };
  return { rows: [rowChange('budget.permitUse', permit.permitId, 0, use)], events: [] };
}

/** @internal Both release paths have established that this reservation has no usage to settle. */
export function releaseReservationHolds(tx: BudgetReader, changes: BudgetChanges, value: StoredReservation, sourceId: string) {
  const { permit } = value;
  const holds = [...moneyScopes(permit.binding, value.currency).map(scope => ({ scope, amount: value.reservedMicros })),
    ...value.windows.map(w => ({ scope: windowScope(permit.binding, w.windowId), amount: w.reservedBps }))];
  for (const { scope, amount } of holds) {
    const ledger = readLedger(tx, scope);
    ledger.value.reserved -= amount;
    saveLedger(changes, ledger, budgetSource(permit, sourceId));
  }
}

// Called with the matched original open. The driver's notSent evidence releases the
// outstanding commitments without creating vendor usage or a zero-cost posting.
export function releaseUnsent(tx: BudgetReader, permit: RoundPermit<'wire'>, rejection: OpenRoundRejected): BudgetChanges {
  if (rejection.kind !== 'driver.openRejected' || rejection.dispatch !== 'notSent' ||
      rejection.permitId !== permit.permitId || rejection.attemptId !== permit.binding.round.attemptId) {
    throw budgetConflict('budget.openRejected');
  }
  return releaseUnsentPermit(tx, permit, { rejectedRequestId: rejection.header.requestId, error: rejection.error });
}

export function releaseUnsentPermit(tx: BudgetReader, permit: RoundPermit<'wire'>,
  evidence: { interruptCommandId: string } | { rejectedRequestId: string; error: OpenRoundRejected['error'] }): BudgetChanges {
  const { value, version } = reservationFor(tx, permit.consumptionId);
  if (!isDeepStrictEqual(value.permit, permit)) throw budgetConflict('budget.reservation.permit');
  const rejected = 'rejectedRequestId' in evidence;
  const sourceId = rejected ? evidence.rejectedRequestId : evidence.interruptCommandId;
  const changes: BudgetChanges = { rows: [], events: [] };
  if (rejected && value.state === 'released' && value.rejectedRequestId === sourceId) return changes;
  if (!rejected && tx.readRow({ domain: 'budget.permitUse', id: permit.permitId })) throw budgetConflict('budget.permitUse');
  if (value.state !== 'reserved' || value.meteredBasis || value.unpricedSources || value.windows.some(w => w.observed)) {
    throw budgetConflict('budget.openRejected.state');
  }
  releaseReservationHolds(tx, changes, value, sourceId);
  changes.rows.push(rowChange('budget.reservation', permit.intentId, version, {
    ...value, state: 'released', ...(rejected && { rejectedRequestId: sourceId }),
  }));
  changes.events.push({ eventId: JSON.stringify(['budget.released', permit.consumptionId]), kind: 'budget.released',
    target: permit.binding.round.role, commandId: rejected ? permit.intentId : sourceId, causeId: rejected ? sourceId : permit.intentId,
    data: { consumptionId: permit.consumptionId, permitId: permit.permitId, attemptId: permit.binding.round.attemptId,
      dispatch: 'notSent', ...(rejected && { error: evidence.error }) } });
  return changes;
}
