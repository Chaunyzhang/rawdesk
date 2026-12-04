import { randomUUID } from 'node:crypto';
import { readExecutionScope } from '@rawdesk/contracts/base';
import { isDeepStrictEqual } from 'node:util';
import type { AccountState, AuthMode, OpenRoundRejected } from '@rawdesk/contracts/driver';
import type {
  BudgetLimit, BudgetReservation, LedgerScope, PermitUse, RoundBinding, RoundPermit, TokenUsage, UsageBasis, WindowReservation,
} from '@rawdesk/contracts/round';
import {
  atLimit, budgetConflict, estimated, forgetWindowIntent, isPriorWindow, ledgerId, quantity, readLedger, releasePriorWindow, resetWindow, rowChange, saveLedger, updateWindowReading,
  type BudgetChanges, type BudgetReader, type BudgetSource,
} from './limits.js';

export type ReservationInput = {
  intentId: string; binding: RoundBinding<'wire'>; currency: string; estimatedMicros: number;
  windows: WindowReservation[]; basis: UsageBasis; pricingVersion?: string; tokens?: TokenUsage; pricedModel?: string;
  estimatedCredits?: { currency: string; amount: number };
};

export type CreditBalance = { currency: string; balanceMicros: number; basis: UsageBasis };
export type AccountBudgetState = AccountState & { ordinaryUsageAllowed?: boolean | null; credits?: CreditBalance };
export type AdmissionAccount = { vendor?: string; authMode?: AuthMode; status?: AccountBudgetState };
type ReservedWindow = WindowReservation & { remainingBps?: number; observed?: boolean; cycle?: number };
export type StoredReservation = Omit<BudgetReservation<'wire'>, 'windows'> & {
  limits: BudgetLimit[];
  windows: ReservedWindow[];
  retiredWindows?: ReservedWindow[];
  tokens?: TokenUsage;
  pricedModel?: string;
  vendor?: string;
  accountMoney?: boolean;
  creditsHold?: { scope: LedgerScope; amount: number; baselineObservedAtMs?: number };
  repricedEstimate?: { amount: number; basis: UsageBasis; pricingVersion?: string; pricedModel?: string };
  repricedVersions?: string[];
  independentMicros?: number;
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

export function moneyScopes(binding: RoundBinding<'wire'>, currency: string, accountMoney = false): LedgerScope[] {
  const owner = readExecutionScope(binding.round.role.companyId, binding);
  const company: LedgerScope = { kind: 'company', scopeId: owner.companyId, currency };
  const scopes: LedgerScope[] = owner.scope === 'business' ? [{ kind: 'business', scopeId: owner.businessId, currency }, company] : [company];
  if (accountMoney) scopes.push({ kind: 'accountMoney', scopeId: binding.accountRef, currency });
  return scopes;
}

export function moneyHold(reservation: StoredReservation) {
  // Older writers release the greater of the original estimate and metered
  // use. Keep outstanding commitments readable across a rollback.
  return Math.max(reservation.reservedMicros, reservation.meteredMicros);
}

export function settlementEstimate(reservation: StoredReservation) {
  if (reservation.meteredBasis && !reservation.unpricedSources) return reservation.meteredMicros;
  return Math.max(reservation.repricedEstimate?.amount ?? reservation.reservedMicros, reservation.meteredMicros);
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
  return { version: row.version, value: { ...reservation, windows: reservation.windows.map(w => ({ ...w })),
    ...(reservation.retiredWindows && { retiredWindows: reservation.retiredWindows.map(w => ({ ...w })) }) } };
}

// Official credits are account-wide. The first balance is a baseline. Later
// decreases count once, including external use; a top-up only resets the baseline.
function applyCreditsBalance(ledger: ReturnType<typeof readLedger>, sample: CreditBalance) {
  const balance = ledger.value;
  const previous = balance.creditsBalance;
  if (previous && previous.observedAtMs >= sample.basis.observedAtMs) return false;
  const current = quantity(sample.balanceMicros);
  const pending = balance.pendingCredits ?? [];
  const covered = pending.filter(hold => hold.throughMs <= sample.basis.observedAtMs);
  const released = covered.reduce((sum, hold) => sum + hold.amount, 0);
  balance.reserved -= released;
  balance.pendingCredits = pending.filter(hold => hold.throughMs > sample.basis.observedAtMs);
  // Without an opening balance, keep the covered local estimate identifiable.
  balance.used += previous ? Math.max(0, previous.amount - current) : released;
  balance.basis = !previous && released ? estimated(sample.basis, '首次余额前的消费按原 credits 预留估算') : sample.basis;
  balance.creditsBalance = { amount: current, observedAtMs: sample.basis.observedAtMs };
  return true;
}

export function observeCreditsBalance(tx: BudgetReader, accountRef: string, sample: CreditBalance) {
  const changes: BudgetChanges = { rows: [], events: [] };
  const ledger = readLedger(tx, { kind: 'accountCredits', scopeId: accountRef, currency: sample.currency });
  if (applyCreditsBalance(ledger, sample)) saveLedger(changes, ledger);
  return changes;
}

export function closeCreditHold(tx: BudgetReader, changes: BudgetChanges, reservation: StoredReservation, sourceId: string, throughMs: number) {
  const hold = reservation.creditsHold;
  if (!hold) return;
  const ledger = readLedger(tx, hold.scope);
  if (hold.baselineObservedAtMs !== undefined) throughMs = Math.max(throughMs, hold.baselineObservedAtMs + 1);
  if (ledger.value.creditsBalance && ledger.value.creditsBalance.observedAtMs >= throughMs) ledger.value.reserved -= hold.amount;
  else ledger.value.pendingCredits = [...ledger.value.pendingCredits ?? [], { amount: hold.amount, throughMs }];
  saveLedger(changes, ledger, budgetSource(reservation.permit, sourceId));
}

export function reserve(tx: BudgetReader, input: ReservationInput, account: AdmissionAccount = {}) {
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
  const status = account.status;
  if (status && status.accountRef !== binding.accountRef) throw budgetConflict('budget.accountRef');
  const useCredits = account.authMode !== 'apiKey' && status?.ordinaryUsageAllowed === false;
  if (status?.state === 'loginRequired' || (status?.state === 'exhausted' && !useCredits) ||
      (status?.state === 'cooldown' && (status.retryAtMs === undefined || status.retryAtMs > Date.now()))) {
    return { admitted: false as const, exhausted: [], accountState: status, changes };
  }
  const ids = new Set(windows.map(w => w.windowId));
  if (ids.size !== windows.length || !isDeepStrictEqual([...ids].sort(), [...binding.accountWindowIds].sort())) {
    throw budgetConflict('budget.reservation.accountWindows');
  }
  const reservedMicros = quantity(input.estimatedMicros);
  const accountMoney = account.authMode === 'apiKey';
  const source = budgetSource({ binding, intentId, consumptionId }, intentId);
  let creditsHold: StoredReservation['creditsHold'];
  let creditCommitment;
  if (useCredits) {
    const scope: LedgerScope = { kind: 'accountCredits', scopeId: binding.accountRef };
    const rule = tx.readRow({ domain: 'budget.limit', id: ledgerId(scope) })?.value as BudgetLimit | undefined;
    if (!rule?.creditsEnabled) return { admitted: false as const, exhausted: rule ? [rule.scope] : [], accountState: status, changes };
    const ledger = readLedger(tx, rule.scope);
    const sample = status.credits;
    if ((sample && sample.currency !== rule.scope.currency) || (input.estimatedCredits && input.estimatedCredits.currency !== rule.scope.currency)) {
      throw budgetConflict('budget.accountCredits.currency');
    }
    const observed = sample ? applyCreditsBalance(ledger, sample) : false;
    const remaining = Math.max(0, rule.limit - ledger.value.used - ledger.value.reserved);
    const available = ledger.value.creditsBalance?.amount;
    // Without a quote in the authorized unit, hold the available allowance until
    // the next official balance. Token prices never convert money to credits.
    const availableAfterHolds = available === undefined ? undefined : Math.max(0, available - ledger.value.reserved);
    const amount = quantity(input.estimatedCredits?.amount ?? Math.min(remaining, availableAfterHolds ?? remaining));
    if (availableAfterHolds !== undefined && (availableAfterHolds === 0 || amount > availableAfterHolds)) {
      if (observed) saveLedger(changes, ledger, source);
      return { admitted: false as const, exhausted: [rule.scope], changes };
    }
    creditsHold = { scope: rule.scope, amount, ...(ledger.value.creditsBalance && { baselineObservedAtMs: ledger.value.creditsBalance.observedAtMs }) };
    creditCommitment = { ledger, scope: rule.scope, amount, observed, basis: estimated(basis, '按独立 credits 限额及本轮估值预留') };
  }
  const reservedWindows = accountMoney || useCredits ? [] : windows;
  const commitments = [
    ...moneyScopes(binding, currency, accountMoney).map(scope => ({ scope, amount: reservedMicros, basis })),
    ...reservedWindows.map(w => ({ scope: windowScope(binding, w.windowId), amount: quantity(w.reservedBps),
      basis: estimated(basis, '按本轮预计窗口用量预留') })),
  ].map(entry => {
    const ledger = readLedger(tx, entry.scope);
    const sample = entry.scope.kind === 'accountWindow' && status?.windows?.find(w =>
      w.accountRef === binding.accountRef && w.windowId === entry.scope.windowId);
    const observed = !!sample && sample.basis.observedAtMs > (ledger.value.windowObservedAtMs ?? -1);
    if (observed && updateWindowReading(ledger.value, sample)) resetWindow(tx, changes, ledger.value, sample.basis.observedAtMs);
    return { ...entry, ledger, observed };
  });
  if (creditCommitment) commitments.push(creditCommitment);
  const exhausted = commitments.filter(({ ledger, amount }) => atLimit(ledger.value, amount)).map(c => c.scope);
  if (exhausted.length) {
    // A zero limit can precede the first attempt. Attribute the existing brake to its source chat.
    for (const { ledger, observed } of commitments) {
      if (observed || (atLimit(ledger.value) && ledger.value.notified !== 100)) saveLedger(changes, ledger, source);
    }
    return { admitted: false as const, exhausted, changes };
  }
  const limits = commitments.flatMap(({ scope, ledger }) =>
    ledger.value.limit === undefined ? [] : [{ scope, limit: ledger.value.limit }]);
  const ruleRevision = commitments.reduce((latest, { ledger }) => Math.max(latest, ledger.value.limitChangedAt ?? 0), 0);
  const permit: RoundPermit<'wire'> = { binding: { ...binding, ruleVersion: ruleRevision || binding.ruleVersion },
    consumptionId, intentId, permitId: randomUUID(), reservationId: randomUUID() };
  const reservation: StoredReservation = {
    permit, limits, state: 'reserved', currency, reservedMicros, basis, meteredMicros: 0,
    windows: reservedWindows.map(w => {
      const cycle = commitments.find(c => c.scope.windowId === w.windowId)?.ledger.value.windowCycle;
      return { ...w, cycle: cycle ?? 0 };
    }),
    ...(account.vendor && { vendor: account.vendor }), ...(accountMoney && { accountMoney }), ...(creditsHold && { creditsHold }),
    ...(input.pricingVersion !== undefined && { pricingVersion: input.pricingVersion }),
    ...(input.pricedModel !== undefined && { pricedModel: input.pricedModel }),
    ...(input.tokens !== undefined && { tokens: input.tokens }),
  };
  changes.rows.push(rowChange('budget.reservation', intentId, 0, reservation),
    rowChange('budget.consumption', consumptionId, 0, { intentId }));
  for (const { ledger, amount, basis: entryBasis } of commitments) {
    ledger.value.reserved += amount;
    if (ledger.value.scope.kind === 'accountWindow' && amount) ledger.value.windowIntents = [...ledger.value.windowIntents ?? [], intentId];
    saveLedger(changes, ledger, source, entryBasis);
  }
  changes.events.push({ eventId: JSON.stringify(['budget.reserved', consumptionId]), kind: 'budget.reserved',
    target: role, commandId: intentId, data: { consumptionId, reservationId: permit.reservationId, reservedMicros, currency,
      windows: reservedWindows, ...(creditsHold && { creditsHold: { scope: creditsHold.scope, amount: creditsHold.amount } }) } });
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
  const holds: { scope: LedgerScope; amount: number; cycle?: number }[] = [
    ...moneyScopes(permit.binding, value.currency, value.accountMoney).map(scope => ({ scope, amount: moneyHold(value) })),
    ...value.windows.map(w => ({ scope: windowScope(permit.binding, w.windowId), cycle: w.cycle, amount: w.remainingBps ?? w.reservedBps })),
    ...(value.creditsHold ? [value.creditsHold] : [])];
  for (const hold of holds) {
    const { scope, amount } = hold;
    const ledger = readLedger(tx, scope, permit.intentId);
    if (scope.kind === 'accountWindow' && isPriorWindow(ledger.value, hold.cycle, value.basis.observedAtMs)) releasePriorWindow(ledger.value, amount);
    else ledger.value.reserved -= amount;
    if (scope.kind === 'accountWindow') forgetWindowIntent(ledger.value, permit.intentId);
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
  if (value.state !== 'reserved' || value.meteredBasis || value.unpricedSources || [...value.windows, ...value.retiredWindows ?? []].some(w => w.observed)) {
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
