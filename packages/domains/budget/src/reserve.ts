import { randomUUID } from 'node:crypto';
import { readExecutionScope } from '@rawdesk/contracts/base';
import { isDeepStrictEqual } from 'node:util';
import type { AccountState, AuthMode, OpenRoundRejected } from '@rawdesk/contracts/driver';
import type {
  BudgetLimit, BudgetReservation, LedgerScope, PermitUse, RoundBinding, RoundPermit, TokenUsage, UsageBasis, WindowReading, WindowReservation,
} from '@rawdesk/contracts/round';
import {
  atLimit, budgetConflict, estimated, isPriorWindow, ledgerId, quantity, readLedger, resetWindow, rowChange, saveLedger, updateWindowReading,
  type BudgetChanges, type BudgetReader, type BudgetSource,
} from './limits.js';

export type ReservationInput = {
  intentId: string; binding: RoundBinding; currency: string; estimatedMicros: number;
  windows: WindowReservation[]; basis: UsageBasis; pricingVersion?: string; tokens?: TokenUsage; pricedModel?: string;
  estimatedCredits?: { currency: string; amount: number }; nodeBudget?: boolean;
  permitId?: string; reservationId?: string;
};

export type CreditBalance = { currency: string; balanceMicros: number; basis: UsageBasis };
export type AccountBudgetState = AccountState & { ordinaryUsageAllowed?: boolean | null; credits?: CreditBalance };
export type AdmissionAccount = { vendor?: string; authMode?: AuthMode; status?: AccountBudgetState };
type ReservedWindow = WindowReservation & { remainingBps?: number; observed?: boolean; estimatedAtReading?: number; cycle: number };
export type StoredReservation = Omit<BudgetReservation, 'windows'> & {
  limits: BudgetLimit[];
  windows: ReservedWindow[];
  tokens?: TokenUsage;
  pricedModel?: string;
  vendor?: string;
  accountMoney?: boolean;
  // Recorded for a turn the vendor had already started: nothing was held in advance.
  startedByVendor?: true;
  nodeBudget?: boolean;
  creditsHold?: { scope: LedgerScope; amount: number; baselineObservedAtMs?: number; throughMs?: number };
  repricedEstimate?: { amount: number; basis: UsageBasis; pricingVersion?: string; pricedModel?: string };
  repricedVersions?: string[];
  independentMicros?: number;
  meteredMicros: number;
  meteredBasis?: UsageBasis;
  unbilledMeterSource?: string;
  provisionalModels?: number;
  modelResultBasis?: UsageBasis;
  estimatedModelBases?: Record<string, UsageBasis>;
  unpricedSources?: number;
  netMicros?: number;
  terminalSourceId?: string;
  reconciliationSource?: string;
  rejectedRequestId?: string;
  lastTotal?: { sourceId: string; observedAtMs: number; sequence?: number };
};

export function moneyScopes(binding: RoundBinding, currency: string, accountMoney = false, carryNodeBudget = true): LedgerScope[] {
  const owner = readExecutionScope(binding.round.role.worldId, binding);
  const world: LedgerScope = { kind: 'world', scopeId: owner.worldId, currency };
  const scopes: LedgerScope[] = owner.scope === 'node' && carryNodeBudget ? [{ kind: 'node', scopeId: owner.scopeId, currency }, world] : [world];
  if (accountMoney) scopes.push({ kind: 'accountMoney', scopeId: binding.accountRef, currency });
  return scopes;
}

export function moneyHold(reservation: StoredReservation) {
  // Keep the in-flight money hold at the greater of the original estimate and metered use.
  return Math.max(reservation.reservedMicros, reservation.meteredMicros);
}

export function settlementEstimate(reservation: StoredReservation) {
  if (reservation.meteredBasis && !reservation.unpricedSources) return reservation.meteredMicros;
  return Math.max(reservation.repricedEstimate?.amount ?? reservation.reservedMicros, reservation.meteredMicros);
}

export function windowScope(binding: RoundBinding, windowId: string): LedgerScope {
  return { kind: 'accountWindow', scopeId: binding.accountRef, windowId };
}

export function budgetSource(permit: Pick<RoundPermit, 'binding' | 'intentId' | 'consumptionId'>, sourceId: string): BudgetSource {
  const { binding } = permit;
  const owner = readExecutionScope(binding.round.role.worldId, binding);
  return { role: binding.round.role, ...owner,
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
  if (!previous) balance.creditsFirstObservedAtMs = sample.basis.observedAtMs;
  balance.creditsBalance = { amount: current, observedAtMs: sample.basis.observedAtMs };
  return true;
}

export function observeCreditsBalance(tx: BudgetReader, accountRef: string, sample: CreditBalance) {
  const changes: BudgetChanges = { rows: [], events: [] };
  const ledger = readLedger(tx, { kind: 'accountCredits', scopeId: accountRef, currency: sample.currency });
  if (applyCreditsBalance(ledger, sample)) saveLedger(changes, ledger);
  return changes;
}

export function latestWindowReadings(accountRef: string, windows: readonly WindowReading[]): Map<string, WindowReading> {
  const readings = new Map<string, WindowReading>();
  for (const sample of windows) {
    const prior = readings.get(sample.windowId);
    if (sample.accountRef === accountRef && (!prior || prior.basis.observedAtMs <= sample.basis.observedAtMs)) {
      readings.set(sample.windowId, sample);
    }
  }
  return readings;
}

// Live rounds and probes can observe subscription windows before a limit or window reservation exists.
// When attributed to an active consumed reservation on this account, cover its in-flight hold so
// drivers reporting only via driver.accountState or before driver.usage neither inflate reserved nor settle as estimates.
export function observeAccountWindows(
  tx: BudgetReader, accountRef: string, windows: readonly WindowReading[], source?: BudgetSource,
): BudgetChanges {
  const changes: BudgetChanges = { rows: [], events: [] };
  if (!windows.length) return changes;
  const reservationIndex = source?.consumptionId ? tx.readRow({ domain: 'budget.consumption', id: source.consumptionId }) : undefined;
  const intentId = typeof reservationIndex?.value.intentId === 'string' ? reservationIndex.value.intentId : undefined;
  const reservationRow = intentId ? tx.readRow({ domain: 'budget.reservation', id: intentId }) : undefined;
  const rawReservation = reservationRow?.value as StoredReservation | undefined;
  const activeReservation = rawReservation && rawReservation.state === 'reserved' &&
      rawReservation.permit.binding.accountRef === accountRef &&
      !rawReservation.accountMoney && !rawReservation.creditsHold &&
      tx.readRow({ domain: 'budget.permitUse', id: rawReservation.permit.permitId })
    ? { version: reservationRow!.version, value: { ...rawReservation, windows: rawReservation.windows.map(w => ({ ...w })) } }
    : undefined;
  let reservationChanged = false;
  for (const sample of latestWindowReadings(accountRef, windows).values()) {
    const ledger = readLedger(tx, { kind: 'accountWindow', scopeId: accountRef, windowId: sample.windowId });
    if (sample.basis.observedAtMs <= (ledger.value.windowObservedAtMs ?? -1)) continue;
    const previousUsed = ledger.value.used;
    const reset = updateWindowReading(ledger.value, sample);
    const held = activeReservation?.value.windows.find(w => w.windowId === sample.windowId);
    if (held && !isPriorWindow(ledger.value, held.cycle)) {
      const remaining = held.remainingBps ?? held.reservedBps;
      const delta = ledger.value.used - previousUsed;
      const covered = Math.min(remaining, Math.max(0, delta));
      ledger.value.reserved -= covered;
      held.remainingBps = remaining - covered;
      held.observed = true;
      reservationChanged = true;
    }
    if (reset) resetWindow(ledger.value);
    saveLedger(changes, ledger, source);
  }
  if (activeReservation && reservationChanged) {
    changes.rows.push(rowChange('budget.reservation', activeReservation.value.permit.intentId, activeReservation.version, activeReservation.value));
  }
  return changes;
}

export function closeCreditHold(tx: BudgetReader, changes: BudgetChanges, reservation: StoredReservation, sourceId: string, throughMs: number) {
  const hold = reservation.creditsHold;
  if (!hold) return;
  const ledger = readLedger(tx, hold.scope);
  if (hold.baselineObservedAtMs !== undefined) throughMs = Math.max(throughMs, hold.baselineObservedAtMs + 1);
  if (ledger.value.creditsBalance && ledger.value.creditsBalance.observedAtMs >= throughMs) ledger.value.reserved -= hold.amount;
  else {
    hold.throughMs = throughMs;
    ledger.value.pendingCredits = [...ledger.value.pendingCredits ?? [], { consumptionId: reservation.permit.consumptionId,
      amount: hold.amount, throughMs }];
  }
  saveLedger(changes, ledger, budgetSource(reservation.permit, sourceId));
}

export function reserve(tx: BudgetReader, input: ReservationInput, account: AdmissionAccount = {}, mode: 'admit' | 'running' = 'admit') {
  const { binding, intentId, basis, currency, windows } = input;
  // A turn already running is recorded, not admitted: no limit, account state or credits decide it, and it holds nothing.
  const running = mode === 'running';
  const { role, attemptId } = binding.round;
  const changes: BudgetChanges = { rows: [], events: [] };
  if (role.worldId !== tx.world.worldId || role.deviceId !== tx.world.deviceId ||
      role.instanceId !== tx.world.instanceId) throw budgetConflict('budget.world');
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
  const useCredits = !running && account.authMode !== 'apiKey' && status?.ordinaryUsageAllowed === false;
  if (!running && (status?.state === 'loginRequired' || (status?.state === 'exhausted' && !useCredits) ||
      (status?.state === 'cooldown' && (status.retryAtMs === undefined || status.retryAtMs > Date.now())))) {
    return { admitted: false as const, exhausted: [], accountState: status, changes };
  }
  const ids = new Set(windows.map(w => w.windowId));
  if (ids.size !== windows.length || !isDeepStrictEqual([...ids].sort(), [...binding.accountWindowIds].sort())) {
    throw budgetConflict('budget.reservation.accountWindows');
  }
  const reservedMicros = running ? 0 : quantity(input.estimatedMicros);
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
  // A subscription account keeps its window items at zero, so the round's window readings and settlement still post to them.
  const reservedWindows = accountMoney || useCredits ? [] : running ? windows.map(w => ({ ...w, reservedBps: 0 })) : windows;
  const commitments = [
    ...moneyScopes(binding, currency, accountMoney, input.nodeBudget ?? true).map(scope => ({ scope, amount: reservedMicros, basis })),
    ...reservedWindows.map(w => ({ scope: windowScope(binding, w.windowId), amount: quantity(w.reservedBps),
      basis: estimated(basis, '按本轮预计窗口用量预留') })),
  ].map(entry => {
    const ledger = readLedger(tx, entry.scope);
    const sample = entry.scope.kind === 'accountWindow' && status?.windows?.find(w =>
      w.accountRef === binding.accountRef && w.windowId === entry.scope.windowId);
    const observed = !!sample && sample.basis.observedAtMs > (ledger.value.windowObservedAtMs ?? -1);
    if (observed && updateWindowReading(ledger.value, sample)) resetWindow(ledger.value);
    return { ...entry, ledger, observed };
  });
  if (creditCommitment) commitments.push(creditCommitment);
  const exhausted = running ? [] : commitments.filter(({ ledger, amount }) => atLimit(ledger.value, amount)).map(c => c.scope);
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
  const permit: RoundPermit = { binding: { ...binding, ruleVersion: ruleRevision || binding.ruleVersion },
    consumptionId, intentId, permitId: input.permitId ?? randomUUID(), reservationId: input.reservationId ?? randomUUID() };
  const reservation: StoredReservation = {
    permit, limits, state: 'reserved', currency, reservedMicros, basis, meteredMicros: 0,
    ...(input.nodeBudget === false && { nodeBudget: false }),
    windows: reservedWindows.map(w => {
      const cycle = commitments.find(c => c.scope.windowId === w.windowId)?.ledger.value.windowCycle;
      return { ...w, cycle: cycle ?? 0 };
    }),
    ...(account.vendor && { vendor: account.vendor }), ...(accountMoney && { accountMoney }), ...(creditsHold && { creditsHold }),
    ...(running && { startedByVendor: true as const }),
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
    target: role, commandId: intentId, data: { consumptionId, reservationId: permit.reservationId, reservedMicros, currency,
      windows: reservedWindows, ...(creditsHold && { creditsHold: { scope: creditsHold.scope, amount: creditsHold.amount } }) } });
  return { admitted: true as const, permit, changes };
}

// The entry for a turn the vendor already started: see reserve's running mode.
export function recordRunningConsumption(tx: BudgetReader, input: ReservationInput, account: AdmissionAccount = {}) {
  return reserve(tx, input, account, 'running');
}

export function consumePermit(tx: BudgetReader, permit: RoundPermit): BudgetChanges {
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
    ...moneyScopes(permit.binding, value.currency, value.accountMoney, value.nodeBudget ?? true).map(scope => ({ scope, amount: moneyHold(value) })),
    ...value.windows.map(w => ({ scope: windowScope(permit.binding, w.windowId), cycle: w.cycle, amount: w.remainingBps ?? w.reservedBps })),
    ...(value.creditsHold ? [value.creditsHold] : [])];
  for (const window of value.windows) window.remainingBps = 0;
  for (const hold of holds) {
    const { scope, amount } = hold;
    const ledger = readLedger(tx, scope);
    if (hold.cycle !== undefined && isPriorWindow(ledger.value, hold.cycle)) continue;
    ledger.value.reserved -= amount;
    saveLedger(changes, ledger, budgetSource(permit, sourceId));
  }
}

// Called with the matched original open. The driver's notSent evidence releases the
// outstanding commitments without creating vendor usage or a zero-cost posting.
export function releaseUnsent(tx: BudgetReader, permit: RoundPermit, rejection: OpenRoundRejected): BudgetChanges {
  if (rejection.kind !== 'driver.openRejected' || rejection.dispatch !== 'notSent' ||
      rejection.permitId !== permit.permitId || rejection.attemptId !== permit.binding.round.attemptId) {
    throw budgetConflict('budget.openRejected');
  }
  return releaseUnsentPermit(tx, permit, { rejectedRequestId: rejection.header.requestId, error: rejection.error });
}

export function releaseUnsentPermit(tx: BudgetReader, permit: RoundPermit,
  evidence: { interruptCommandId: string } | { rejectedRequestId: string; error: OpenRoundRejected['error'] }): BudgetChanges {
  const { value, version } = reservationFor(tx, permit.consumptionId);
  if (!isDeepStrictEqual(value.permit, permit)) throw budgetConflict('budget.reservation.permit');
  const rejected = 'rejectedRequestId' in evidence;
  const sourceId = rejected ? evidence.rejectedRequestId : evidence.interruptCommandId;
  const changes: BudgetChanges = { rows: [], events: [] };
  if (rejected && value.state === 'released' && value.rejectedRequestId === sourceId) return changes;
  if (!rejected && tx.readRow({ domain: 'budget.permitUse', id: permit.permitId })) throw budgetConflict('budget.permitUse');
  if (value.state !== 'reserved' || value.meteredBasis || value.unbilledMeterSource || value.unpricedSources || value.windows.some(w => w.observed)) {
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
