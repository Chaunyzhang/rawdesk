import { isDeepStrictEqual } from 'node:util';
import type { MeterReading, OpenRoundRejected, RoundPermit, RoundTerminal } from '@rawdesk/contracts/driver';
import type {
  BudgetPosting, LedgerScope, TokenUsage, UsageBasis, UsageReading, WindowReading,
} from '@rawdesk/contracts/round';
import {
  budgetConflict, estimated, isPriorWindow, ledgerId, quantity, readLedger, resetWindow, rowChange, saveLedger, updateWindowReading,
  type BudgetChanges, type BudgetReader,
} from './limits.js';
import { budgetSource, closeCreditHold, latestWindowReadings, moneyHold, moneyScopes, releaseReservationHolds, reservationFor,
  settlementEstimate, windowScope, type StoredReservation } from './reserve.js';
import { amendedPrice, chargeModelId, effectiveEvidence, isZeroUsage, priceUsage,
  type Evidence, type ModelCharge, type PriceLookup, type Quote } from './prices.js';

export { priceUsage, type PriceLookup, type PriceTable } from './prices.js';
export { modelUsageDifferences, type ModelUsageSnapshot } from '@rawdesk/contracts/round';

// Set child on meters taken from a driver.subagent envelope, even if the vendor omitted its parent source.
export type BudgetMeter = MeterReading & { child?: true };

type SourcePosition = { observedAtMs: number; sequence?: number };

function older(reading: UsageReading, previous: SourcePosition): boolean {
  if (reading.sourceSequence !== undefined && previous.sequence !== undefined) return reading.sourceSequence < previous.sequence;
  return reading.basis.observedAtMs < previous.observedAtMs;
}

function posting(
  changes: BudgetChanges, scope: LedgerScope, consumptionId: string, sourceId: string,
  kind: BudgetPosting['kind'], amount: number, basis: UsageBasis, details: Partial<Evidence> = {},
) {
  const value: BudgetPosting = { consumptionId, sourceId, scope, kind, amount, basis,
    ...(details.pricingVersion !== undefined && { pricingVersion: details.pricingVersion }) };
  changes.rows.push(rowChange('budget.posting', JSON.stringify([consumptionId, ledgerId(scope), sourceId]), 0, {
    ...value, ...(details.pricedModel !== undefined && { pricedModel: details.pricedModel }),
    ...(details.reading && { reading: details.reading }),
  }));
}

function usageKey(reading: UsageReading, version?: string) {
  const { input, output, cacheCreation, cacheRead } = reading.tokens;
  return JSON.stringify(['usage', reading.sourceId, reading.sourceSequence ?? [input, output, cacheCreation, cacheRead], version ?? null]);
}

function recordWindowSample(
  tx: BudgetReader, changes: BudgetChanges, reservation: StoredReservation,
  ledger: ReturnType<typeof readLedger>, sample: WindowReading, reading: UsageReading,
  remaining = 0, keepZeroEvidence = false,
) {
  const { permit } = reservation;
  const balance = ledger.value;
  const sourceId = usageKey(reading);
  const previous = tx.readRow({ domain: 'budget.posting', id: JSON.stringify([permit.consumptionId, ledger.id, sourceId]) });
  if (!previous && sample.basis.observedAtMs >= (balance.windowObservedAtMs ?? -1)) {
    const previousUsed = balance.used;
    const reset = updateWindowReading(balance, sample);
    const delta = balance.used - previousUsed;
    const kind = reservation.state === 'settled' || delta < 0 ? 'correction' : 'used';
    if (kind === 'correction') balance.correction += delta;
    let nextRemaining = remaining;
    if (reservation.state === 'reserved') {
      const covered = Math.min(remaining, Math.max(0, delta));
      balance.reserved -= covered;
      nextRemaining -= covered;
    }
    posting(changes, balance.scope, permit.consumptionId, sourceId, kind, delta, sample.basis, { reading });
    return { recorded: true, reset, remaining: nextRemaining };
  }
  if (!previous && keepZeroEvidence && reservation.state === 'reserved') {
    // A newer account-wide sample already covers this one. Keep the evidence on
    // the original round so its terminal releases the hold without estimating it again.
    posting(changes, balance.scope, permit.consumptionId, sourceId, 'used', 0, sample.basis, { reading });
  }
  return { recorded: false, reset: false, remaining };
}

function accountWindows(
  tx: BudgetReader, changes: BudgetChanges, reservation: StoredReservation,
  reading?: UsageReading, closingSource?: string, closingProblem?: string,
) {
  const { permit } = reservation;
  const readings = reading ? latestWindowReadings(permit.binding.accountRef, reading.accountWindows ?? []) : new Map<string, WindowReading>();
  const reservedIds = new Set<string>();
  for (const window of reservation.windows) {
    reservedIds.add(window.windowId);
    const sample = readings.get(window.windowId);
    if (!sample && !closingSource) continue;
    const scope = windowScope(permit.binding, window.windowId);
    const ledger = readLedger(tx, scope);
    const balance = ledger.value;
    let remaining = window.remainingBps ?? window.reservedBps;
    if (isPriorWindow(balance, window.cycle)) {
      if (sample && reading) {
        const sourceId = usageKey(reading);
        if (!tx.readRow({ domain: 'budget.posting', id: JSON.stringify([permit.consumptionId, ledger.id, sourceId]) })) {
          posting(changes, scope, permit.consumptionId, sourceId, 'correction', 0, sample.basis, { reading });
        }
        window.observed = true;
      }
      if (closingSource && remaining && reservation.state === 'reserved') {
        window.remainingBps = 0;
      }
      continue;
    }
    let reset = false;
    let changed = false;
    if (sample && reading) {
      // The reading is absolute for this verified account/window, including use outside this world.
      const applied = recordWindowSample(tx, changes, reservation, ledger, sample, reading, remaining, !window.observed);
      reset = applied.reset;
      changed = applied.recorded;
      remaining = applied.remaining;
      if (applied.recorded && reservation.state === 'reserved') window.remainingBps = remaining;
      window.observed = true;
    }
    if (closingSource && reservation.state === 'reserved') {
      balance.reserved -= remaining;
      if (!window.observed) {
        window.estimatedAtReading = balance.windowReadingVersion ?? 0;
        balance.used += remaining;
        balance.basis = estimated({ ...reservation.basis, observedAtMs: reading?.basis.observedAtMs ?? Date.now() },
          (closingProblem ?? '终态缺少账号窗口读数') + '，按原预留基点结算');
        posting(changes, scope, permit.consumptionId, closingSource, 'used', remaining, balance.basis);
      }
      window.remainingBps = 0;
      changed = true;
    }
    if (changed) {
      if (reset) resetWindow(balance);
      saveLedger(changes, ledger, budgetSource(permit, reading?.sourceId ?? closingSource!));
    }
  }
  if (reading && !reservation.accountMoney) {
    for (const [windowId, sample] of readings) {
      if (reservedIds.has(windowId)) continue;
      const ledger = readLedger(tx, windowScope(permit.binding, windowId));
      const applied = recordWindowSample(tx, changes, reservation, ledger, sample, reading);
      if (!applied.recorded) continue;
      if (applied.reset) resetWindow(ledger.value);
      saveLedger(changes, ledger, budgetSource(permit, reading.sourceId));
    }
  }
}

function accountMoney(
  tx: BudgetReader, changes: BudgetChanges, reservation: StoredReservation, prices: PriceLookup,
  reading?: UsageReading, closingSource?: string, closingProblem?: string, meter?: BudgetMeter, rawTokens?: TokenUsage,
) {
  const { permit, currency } = reservation;
  const scopes = moneyScopes(permit.binding, currency, reservation.accountMoney, reservation.nodeBudget ?? true);
  const previousHold = moneyHold(reservation);
  const metered = reservation.meteredBasis && !reservation.unpricedSources;
  const estimate = reservation.repricedEstimate ?? reservation;
  const localEstimate = settlementEstimate(reservation);
  const resultBasis = !reservation.provisionalModels && reservation.modelResultBasis;
  const estimateReason = reservation.unpricedSources
    ? (closingProblem ? closingProblem + '，' : '') + '无可比价格，保留本地估算及原用量'
    : (closingProblem ?? '终态缺测') + '，按在途预估结算';
  let quote: Quote = { amount: localEstimate,
    basis: metered
      ? resultBasis || estimated(reservation.meteredBasis!, (closingProblem ?? '终态缺少汇总') + '，按已保存的用量分项结算')
      : estimated(estimate.basis, estimateReason),
    ...(!metered && estimate.pricingVersion && { pricingVersion: estimate.pricingVersion }),
    ...(!metered && estimate.pricedModel && { pricedModel: estimate.pricedModel }) };
  let sourceId = closingSource;
  let newNet = reservation.netMicros ?? 0;
  let ledgerBasis: UsageBasis | undefined;
  const settled = reservation.state === 'settled';
  const hasTokens = reading && Object.keys(reading.tokens).length > 0;
  if (hasTokens) {
    const id = JSON.stringify([permit.consumptionId, reading.sourceId]);
    const head = tx.readRow({ domain: 'budget.usageSource', id });
    const independent = meter?.parentInclusion === 'independent';
    const modelId = chargeModelId(reading, independent);
    const modelTotal = !independent && reading.sourceId === modelId;
    // Without a round subtotal, late requests still accumulate by model, including
    // when all of them arrive after the terminal. The terminal's own source is a total.
    const total = !!closingSource || (!meter && settled && !modelTotal &&
      (reading.sourceId === reservation.terminalSourceId || head?.value.total === true));
    if (settled && reservation.lastTotal && !total && !modelTotal && !independent) return;
    const previous = head && effectiveEvidence(tx, head.value);
    const billedAtMs = head?.value.billedAtMs as number | undefined ?? previous?.reading.basis.observedAtMs
      ?? reservation.lastTotal?.observedAtMs ?? reading.basis.observedAtMs;
    const table = amendedPrice(tx, reservation, billedAtMs, reading.model) ??
      prices(permit.binding, currency, reading.pricingVersion ?? reservation.pricingVersion, billedAtMs, reading.model);
    if (table && !reservation.vendor) reservation.vendor = table.vendor;
    const parentEstimate = total ? Math.max(0, localEstimate - (reservation.independentMicros ?? 0)) : 0;
    quote = priceUsage(reading.model, reading.tokens, currency, reading.basis, parentEstimate, table);
    const missingPrice = !quote.pricedModel && !isZeroUsage(reading.tokens);
    if (missingPrice) quote.basis = estimated(reservation.basis, '无可比价格，保留本地估算及原用量');
    sourceId = meter ? JSON.stringify(['meter', reading.sourceId]) : usageKey(reading, quote.pricingVersion);
    const evidenceId = meter ? id : JSON.stringify([permit.consumptionId, sourceId]);
    const recorded = tx.readRow({ domain: 'budget.usage', id: evidenceId });
    const samePrice = previous?.pricingVersion === quote.pricingVersion;
    const repriced = previous && !samePrice && isDeepStrictEqual(previous.reading.tokens, reading.tokens);
    if (!closingSource) {
      if (recorded) return;
      if (previous && (older(reading, { observedAtMs: previous.reading.basis.observedAtMs,
        ...(previous.reading.sourceSequence !== undefined && { sequence: previous.reading.sourceSequence }) }) ||
        (samePrice && previous.reading.model === reading.model && isDeepStrictEqual(previous.reading.tokens, reading.tokens)))) return;
      if (!independent && settled && reservation.lastTotal && older(reading, reservation.lastTotal) && !repriced) return;
    }
    // Request reports and the definitive per-model subtotal overlap. Replace just that
    // model's provisional amount. A single-model terminal may instead report the entire round.
    const modelRow = tx.readRow({ domain: 'budget.modelUsage', id: modelId });
    const model: ModelCharge = modelRow ? { ...modelRow.value as ModelCharge } : { amount: 0, unpriced: 0, reconciled: false };
    if (!total && !modelTotal && model.reconciled) return;
    if (!recorded) changes.rows.push(rowChange('budget.usage', evidenceId, 0, { ...meter, ...(rawTokens && { rawTokens }), ...quote, reading }));
    changes.rows.push(rowChange('budget.usageSource', id, head?.version ?? 0, { evidenceId, total, billedAtMs }));
    const replaceModel = modelTotal || total;
    const amountDelta = quote.amount - (replaceModel ? model.amount : previous?.amount ?? 0);
    const previousMissingPrice = !!previous && !previous.pricedModel && !isZeroUsage(previous.reading.tokens);
    const unpricedDelta = Number(missingPrice) - (replaceModel ? model.unpriced : Number(previousMissingPrice));
    model.amount = quantity(model.amount + amountDelta);
    model.unpriced += unpricedDelta;
    if (modelTotal) {
      if (modelRow && !model.reconciled && reservation.provisionalModels) reservation.provisionalModels--;
      // Each replacement removes only its own estimate. Other models can still
      // depend on comparable prices, independently of correction arrival order.
      const estimates = { ...reservation.estimatedModelBases };
      // Earlier reservations saved the aggregate estimate without its model key.
      if (!reservation.estimatedModelBases && reservation.modelResultBasis?.kind === 'estimated') {
        estimates.priorResult = reservation.modelResultBasis;
      }
      if (previous && isDeepStrictEqual(estimates.priorResult, previous.basis)) delete estimates.priorResult;
      if (quote.basis.kind === 'estimated') estimates[modelId] = quote.basis;
      else delete estimates[modelId];
      reservation.estimatedModelBases = estimates;
      reservation.modelResultBasis = Object.values(estimates)[0] ?? quote.basis;
      model.reconciled = true;
    } else if (!modelRow) {
      reservation.provisionalModels = (reservation.provisionalModels ?? 0) + 1;
    }
    changes.rows.push(rowChange('budget.modelUsage', modelId, modelRow?.version ?? 0, model));
    reservation.meteredMicros = quantity(reservation.meteredMicros + amountDelta);
    if (independent) reservation.independentMicros = quantity((reservation.independentMicros ?? 0) + amountDelta);
    reservation.unpricedSources = (reservation.unpricedSources ?? 0) + unpricedDelta;
    if (!missingPrice) reservation.meteredBasis = quote.basis;
    if (total) {
      newNet = quantity(quote.amount + (reservation.independentMicros ?? 0));
      reservation.lastTotal = { sourceId: reading.sourceId, observedAtMs: reading.basis.observedAtMs,
        ...(reading.sourceSequence !== undefined && { sequence: reading.sourceSequence }) };
    } else if (settled) {
      newNet = independent && reservation.lastTotal ? quantity(newNet + amountDelta) :
        settlementEstimate(reservation);
      if (reservation.unpricedSources) ledgerBasis = estimated(reservation.basis, '部分用量仍无可比价格，沿用本地预估');
      else if (modelTotal || reservation.modelResultBasis?.kind === 'estimated') ledgerBasis = reservation.modelResultBasis;
    }
  } else if (!closingSource || settled) {
    return; // A quota-only observation carries no monetary evidence.
  } else {
    newNet = localEstimate;
  }
  const heldDelta = settled ? 0 : closingSource ? -previousHold :
    moneyHold(reservation) - previousHold;
  const chargedDelta = newNet - (reservation.netMicros ?? 0);
  if (closingSource || settled) reservation.netMicros = quantity(newNet);
  const balanceBasis = ledgerBasis ?? quote.basis;
  for (const scope of scopes) {
    if (!heldDelta && !closingSource && !settled) continue;
    const ledger = readLedger(tx, scope);
    ledger.value.reserved += heldDelta;
    ledger.value.used += chargedDelta;
    if (closingSource || settled) {
      ledger.value.basis = balanceBasis;
      if (settled) ledger.value.correction += chargedDelta;
      posting(changes, scope, permit.consumptionId, sourceId!, settled ? 'correction' : 'used', chargedDelta,
        quote.basis, { ...quote, ...(reading && { reading }) });
    }
    saveLedger(changes, ledger, budgetSource(permit, reading?.sourceId ?? closingSource!), balanceBasis);
  }
}

function account(
  tx: BudgetReader, prices: PriceLookup, consumptionId: string, reading?: UsageReading, terminal?: RoundTerminal,
  meter?: BudgetMeter, rawTokens?: TokenUsage,
): BudgetChanges {
  const { value: reservation, version } = reservationFor(tx, consumptionId);
  if ((reading && reading.consumptionId !== consumptionId) ||
      (terminal && !isDeepStrictEqual(terminal.target.round, reservation.permit.binding.round))) {
    throw budgetConflict('budget.usage.round');
  }
  const changes: BudgetChanges = { rows: [], events: [] };
  const alreadySettled = reservation.state === 'settled';
  if (reservation.rejectedRequestId) throw budgetConflict('budget.openRejected');
  if (terminal && alreadySettled && reservation.terminalSourceId) return changes;
  if (reservation.state === 'released') throw budgetConflict('budget.reservation.released');
  accountMoney(tx, changes, reservation, prices, reading, terminal?.sourceRef, undefined, meter, rawTokens);
  accountWindows(tx, changes, reservation, reading, terminal?.sourceRef);
  if (terminal) {
    if (!alreadySettled) closeCreditHold(tx, changes, reservation, terminal.sourceRef, reading?.basis.observedAtMs ?? Date.now());
    reservation.state = 'settled';
    reservation.terminalSourceId = terminal.sourceRef;
  }
  if (changes.rows.length || terminal) {
    const kind = alreadySettled ? 'budget.corrected' : terminal ? 'budget.settled' : 'budget.usage';
    const source = reading?.sourceId ?? terminal!.sourceRef;
    changes.rows.push(rowChange('budget.reservation', reservation.permit.intentId, version, reservation));
    changes.events.push({ eventId: JSON.stringify([kind, consumptionId, version + 1]), kind,
      target: reservation.permit.binding.round.role, commandId: reservation.permit.intentId, causeId: source,
      data: { consumptionId, currency: reservation.currency, netMicros: reservation.netMicros ?? 0,
        ...(terminal && { terminalState: terminal.state, terminalSourceId: terminal.sourceRef }),
        ...(terminal?.error && { error: terminal.error }) } });
  }
  return changes;
}

// Only committed readings and the original estimate may affect this settlement.
export function reconcileReservation(tx: BudgetReader, consumptionId: string, sourceRef: string,
  cause: 'invalidDriverReport' | 'abandoned' = 'invalidDriverReport') {
  const { value: reservation, version } = reservationFor(tx, consumptionId);
  const changes: BudgetChanges = { rows: [], events: [] };
  if (reservation.state !== 'reserved') return { state: reservation.state, changes };
  const { permit } = reservation;
  const consumed = tx.readRow({ domain: 'budget.permitUse', id: permit.permitId });
  if (consumed) {
    const reason = cause === 'abandoned' ? '老板已放弃原请求，按已知用量和原预估结清' : '驱动回报未通过校验';
    accountMoney(tx, changes, reservation, () => undefined, undefined, sourceRef, reason);
    accountWindows(tx, changes, reservation, undefined, sourceRef, reason);
    closeCreditHold(tx, changes, reservation, sourceRef, Date.now());
    reservation.reconciliationSource = sourceRef;
    reservation.state = 'settled';
  } else {
    releaseReservationHolds(tx, changes, reservation, sourceRef);
    reservation.state = 'released';
  }
  changes.rows.push(rowChange('budget.reservation', permit.intentId, version, reservation));
  const kind = consumed ? 'budget.settled' : 'budget.released';
  changes.events.push({ eventId: JSON.stringify([kind, consumptionId, sourceRef]), kind,
    target: permit.binding.round.role, commandId: permit.intentId, causeId: sourceRef,
    data: { consumptionId, currency: reservation.currency, netMicros: reservation.netMicros ?? 0,
      reason: cause } });
  return { state: reservation.state, changes };
}

// An authenticated refusal can arrive after F05 has estimated the cost. Preserve
// the original settlement and permit use. Reverse only estimates still charged.
export function correctUnsentSettlement(tx: BudgetReader, permit: RoundPermit, report: OpenRoundRejected): BudgetChanges {
  const { value: reservation, version } = reservationFor(tx, permit.consumptionId);
  const requestId = report.header.requestId;
  if (report.kind !== 'driver.openRejected' || report.dispatch !== 'notSent' || report.permitId !== permit.permitId ||
      report.attemptId !== permit.binding.round.attemptId || requestId !== permit.intentId ||
      !isDeepStrictEqual(permit, reservation.permit) || !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId }) ||
      reservation.state !== 'settled' || !reservation.reconciliationSource || reservation.terminalSourceId ||
      reservation.meteredBasis || reservation.unbilledMeterSource || reservation.unpricedSources || reservation.windows.some(w => w.observed))
    throw budgetConflict('budget.openRejected.settlement');
  const changes: BudgetChanges = { rows: [], events: [] };
  if (reservation.rejectedRequestId === requestId) return changes;
  const sourceId = JSON.stringify(['driver.openRejected', requestId]);
  const basis: UsageBasis = { kind: 'reported', sourceRef: requestId, observedAtMs: Date.now(), reason: '原宿主确认输入未发出' };
  const source = budgetSource(permit, sourceId);
  function reverse(ledger: ReturnType<typeof readLedger>, amount: number) {
    if (!amount) return;
    ledger.value.used = quantity(ledger.value.used - amount);
    ledger.value.correction -= amount;
    posting(changes, ledger.value.scope, permit.consumptionId, sourceId, 'correction', -amount, basis);
    saveLedger(changes, ledger, source);
  }
  for (const scope of moneyScopes(permit.binding, reservation.currency, reservation.accountMoney, reservation.nodeBudget))
    reverse(readLedger(tx, scope), reservation.netMicros ?? 0);
  for (const window of reservation.windows) {
    const ledger = readLedger(tx, windowScope(permit.binding, window.windowId));
    if (isPriorWindow(ledger.value, window.cycle) || window.estimatedAtReading !== (ledger.value.windowReadingVersion ?? 0)) continue;
    const original = tx.readRow({ domain: 'budget.posting',
      id: JSON.stringify([permit.consumptionId, ledger.id, reservation.reconciliationSource]) });
    if (original) reverse(ledger, Number(original.value.amount));
  }
  const hold = reservation.creditsHold;
  if (hold?.throughMs !== undefined) {
    const ledger = readLedger(tx, hold.scope);
    const pending = ledger.value.pendingCredits ?? [];
    if (pending.some(entry => entry.consumptionId === permit.consumptionId)) {
      ledger.value.pendingCredits = pending.filter(entry => entry.consumptionId !== permit.consumptionId);
      ledger.value.reserved -= hold.amount;
      saveLedger(changes, ledger, source);
    } else if ((ledger.value.creditsFirstObservedAtMs ?? -1) >= hold.throughMs) reverse(ledger, hold.amount);
  }
  changes.rows.push(rowChange('budget.reservation', permit.intentId, version, { ...reservation, netMicros: 0, rejectedRequestId: requestId }));
  changes.events.push({ eventId: JSON.stringify(['budget.corrected', permit.consumptionId, sourceId]), kind: 'budget.corrected',
    target: permit.binding.round.role, commandId: permit.intentId, causeId: requestId,
    data: { consumptionId: permit.consumptionId, currency: reservation.currency, netMicros: 0, dispatch: report.dispatch } });
  return changes;
}

export function settle(tx: BudgetReader, consumptionId: string, terminal: RoundTerminal, prices: PriceLookup) {
  if (terminal.kind !== 'driver.terminal') throw budgetConflict('budget.terminal');
  return account(tx, prices, consumptionId, terminal.reading, terminal);
}

export function correct(tx: BudgetReader, reading: UsageReading, prices: PriceLookup) {
  return account(tx, prices, reading.consumptionId, reading);
}

export function recordMeter(tx: BudgetReader, meter: BudgetMeter, prices: PriceLookup, rawTokens?: TokenUsage): BudgetChanges {
  if (meter.parentInclusion === 'included' && !meter.parentSourceId) throw budgetConflict('budget.meter.parentSourceId');
  const { reading } = meter;
  const id = JSON.stringify([reading.consumptionId, reading.sourceId]);
  if (tx.readRow({ domain: 'budget.usage', id })) return { rows: [], events: [] };
  const { value: reservation, version } = reservationFor(tx, reading.consumptionId);
  if (reservation.state === 'released' || reservation.rejectedRequestId) throw budgetConflict('budget.reservation.released');
  // A root reading can have unknown child coverage. Only an actual child
  // needs independent evidence before its deltas can add to the parent's.
  const billable = meter.parentInclusion === 'independent' || (!meter.child && !meter.parentSourceId && meter.parentInclusion === 'unknown');
  const alreadyBilled = tx.readRow({ domain: 'budget.usageSource', id });
  const changes: BudgetChanges = billable && !alreadyBilled
    ? account(tx, prices, reading.consumptionId, reading, undefined, meter, rawTokens) : { rows: [], events: [] };
  if (!changes.rows.some(row => row.ref.domain === 'budget.usage')) {
    changes.rows.push(rowChange('budget.usage', id, 0, { ...meter, ...(rawTokens && { rawTokens }) }));
  }
  // A child covered by its parent adds no independent charge, but its observed use rules out an unsent round.
  if (!billable && !reservation.unbilledMeterSource && Object.values(reading.tokens).some(count => count > 0))
    changes.rows.push(rowChange('budget.reservation', reservation.permit.intentId, version, { ...reservation, unbilledMeterSource: reading.sourceId }));
  return changes;
}
