import { isDeepStrictEqual } from 'node:util';
import { modelSourceId } from '@rawdesk/contracts/round';
import type { RoundTerminal } from '@rawdesk/contracts/driver';
import type {
  BudgetPosting, LedgerScope, RoundBinding, TokenUsage, UsageBasis, UsageReading, WindowReading,
} from '@rawdesk/contracts/round';
import {
  budgetConflict, estimated, ledgerId, quantity, readLedger, rowChange, saveLedger, thresholdLevel,
  type BudgetChanges, type BudgetReader,
} from './limits.js';
import { budgetSource, moneyScopes, releaseReservationHolds, reservationFor, windowScope, type StoredReservation } from './reserve.js';

// All prices in a table belong to the bound account's vendor and currency. Unit prices
// are integer currency millionths per million tokens. The resolver supplies the version
// applicable to the original billing period, synchronously from local facts.
export type PriceTable = {
  vendor: string; currency: string; version: string; sourceRef: string;
  models: readonly { model: string; rates: Required<TokenUsage> }[];
};
export type PriceLookup = (
  binding: RoundBinding<'wire'>, currency: string, version: string | undefined, observedAtMs: number,
) => PriceTable | undefined;

type Quote = { amount: number; basis: UsageBasis; pricingVersion?: string; pricedModel?: string };
const tokenKinds = ['input', 'output', 'cacheRead', 'cacheCreation'] as const;

export { modelUsageDifferences, type ModelUsageSnapshot } from '@rawdesk/contracts/round';

function isZeroUsage(tokens: TokenUsage): boolean {
  const counts = Object.values(tokens);
  return counts.length > 0 && counts.every(count => count === 0);
}

export function priceUsage(
  model: string, tokens: TokenUsage, currency: string, basis: UsageBasis, localEstimate: number, table?: PriceTable,
): Quote {
  if (table && table.currency !== currency) throw budgetConflict('budget.pricing.currency');
  if (isZeroUsage(tokens)) return { amount: 0, basis };
  if (!table?.models.length || !Object.keys(tokens).length) {
    return { amount: quantity(localEstimate), basis: estimated(basis,
      table?.models.length ? '用量缺测，沿用本地预估' : '无公开价或同厂商可比价格，沿用本地预估') };
  }
  const exact = table.models.find(entry => entry.model === model);
  let chosen: { model: string; total: bigint } | undefined;
  for (const entry of exact ? [exact] : table.models) {
    let total = 0n;
    for (const key of tokenKinds) {
      total += BigInt(quantity(tokens[key] ?? 0)) * BigInt(quantity(entry.rates[key]));
    }
    if (!chosen || total > chosen.total) chosen = { model: entry.model, total };
  }
  let priceBasis = exact ? basis : estimated(basis, `无公开价，采用 ${table.vendor} 同厂商最高报价 ${chosen!.model}（${table.sourceRef}）`);
  if (tokens.input === undefined || tokens.output === undefined) priceBasis = estimated(priceBasis, '用量分项缺测');
  return { amount: quantity(Number((chosen!.total + 500000n) / 1000000n)), basis: priceBasis,
    pricingVersion: table.version, pricedModel: chosen!.model };
}

type Evidence = Quote & { reading: UsageReading };
type SourcePosition = { observedAtMs: number; sequence?: number };
type ModelCharge = { amount: number; unpriced: number; reconciled: boolean };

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

function accountWindows(
  tx: BudgetReader, changes: BudgetChanges, reservation: StoredReservation,
  reading?: UsageReading, closingSource?: string, closingProblem?: string,
) {
  const { permit } = reservation;
  const readings = new Map<string, WindowReading>();
  for (const sample of reading?.accountWindows ?? []) {
    const prior = readings.get(sample.windowId);
    if (sample.accountRef === permit.binding.accountRef && (!prior || prior.basis.observedAtMs <= sample.basis.observedAtMs)) {
      readings.set(sample.windowId, sample);
    }
  }
  for (const window of reservation.windows) {
    const sample = readings.get(window.windowId);
    if (!sample && !closingSource) continue;
    const scope = windowScope(permit.binding, window.windowId);
    const ledger = readLedger(tx, scope);
    const balance = ledger.value;
    const previousUsed = balance.used;
    let remaining = window.remainingBps ?? window.reservedBps;
    let changed = false;
    if (sample && reading) {
      // The reading is absolute for this verified account/window, including use outside this company.
      const sourceId = usageKey(reading);
      const previous = tx.readRow({ domain: 'budget.posting', id: JSON.stringify([permit.consumptionId, ledger.id, sourceId]) });
      if (!previous && sample.basis.observedAtMs >= (balance.windowObservedAtMs ?? -1)) {
        const delta = quantity(sample.usedBps) - balance.used;
        const kind = reservation.state === 'settled' || delta < 0 ? 'correction' : 'used';
        balance.used = sample.usedBps;
        if (kind === 'correction') balance.correction += delta;
        balance.basis = sample.basis;
        balance.windowObservedAtMs = sample.basis.observedAtMs;
        if (reservation.state === 'reserved') {
          const covered = Math.min(remaining, Math.max(0, delta));
          balance.reserved -= covered;
          remaining -= covered;
          window.remainingBps = remaining;
        }
        posting(changes, scope, permit.consumptionId, sourceId, kind, delta, sample.basis, { reading });
        changed = true;
      } else if (!previous && !window.observed && reservation.state === 'reserved') {
        // A newer account-wide sample already covers this one. Keep the evidence on
        // the original round so its terminal releases the hold without estimating it again.
        posting(changes, scope, permit.consumptionId, sourceId, 'used', 0, sample.basis, { reading });
      }
      window.observed = true;
    }
    if (closingSource && reservation.state === 'reserved') {
      balance.reserved -= remaining;
      if (!window.observed) {
        balance.used += remaining;
        balance.basis = estimated({ ...reservation.basis, observedAtMs: reading?.basis.observedAtMs ?? Date.now() },
          (closingProblem ?? '终态缺少账号窗口读数') + '，按原预留基点结算');
        posting(changes, scope, permit.consumptionId, closingSource, 'used', remaining, balance.basis);
      }
      window.remainingBps = 0;
      changed = true;
    }
    if (changed) {
      if (balance.used < previousUsed && balance.notified && thresholdLevel(balance) === 0) {
        balance.windowCycle = (balance.windowCycle ?? 0) + 1;
        delete balance.notified;
      }
      saveLedger(changes, ledger, budgetSource(permit, reading?.sourceId ?? closingSource!));
    }
  }
}

function accountMoney(
  tx: BudgetReader, changes: BudgetChanges, reservation: StoredReservation, prices: PriceLookup,
  reading?: UsageReading, closingSource?: string, closingProblem?: string,
) {
  const { permit, currency } = reservation;
  const scopes = moneyScopes(permit.binding, currency);
  const previousHold = Math.max(reservation.reservedMicros, reservation.meteredMicros);
  const metered = reservation.meteredBasis && !reservation.unpricedSources;
  const localEstimate = metered ? reservation.meteredMicros : previousHold;
  const resultBasis = !reservation.provisionalModels && reservation.modelResultBasis;
  const estimateReason = reservation.unpricedSources
    ? (closingProblem ? closingProblem + '，' : '') + '无可比价格，保留本地估算及原用量'
    : (closingProblem ?? '终态缺测') + '，按在途预估结算';
  let quote: Quote = { amount: localEstimate,
    basis: metered
      ? resultBasis || estimated(reservation.meteredBasis!, (closingProblem ?? '终态缺少汇总') + '，按已保存的用量分项结算')
      : estimated(reservation.basis, estimateReason),
    ...(!metered && reservation.pricingVersion && { pricingVersion: reservation.pricingVersion }),
    ...(!metered && reservation.pricedModel && { pricedModel: reservation.pricedModel }) };
  let sourceId = closingSource;
  let newNet = reservation.netMicros ?? 0;
  let ledgerBasis: UsageBasis | undefined;
  const settled = reservation.state === 'settled';
  const hasTokens = reading && Object.keys(reading.tokens).length > 0;
  if (hasTokens) {
    const id = JSON.stringify([permit.consumptionId, reading.sourceId]);
    const head = tx.readRow({ domain: 'budget.usageSource', id });
    const modelId = modelSourceId(permit.consumptionId, reading.model);
    const modelTotal = reading.sourceId === modelId;
    // Without a round subtotal, late requests still accumulate by model, including
    // when all of them arrive after the terminal. The terminal's own source is a total.
    const total = !!closingSource || (settled && !modelTotal &&
      (reading.sourceId === reservation.terminalSourceId || head?.value.total === true));
    if (settled && reservation.lastTotal && !total && !modelTotal) return;
    const previous = head && tx.readRow({ domain: 'budget.usage', id: head.value.evidenceId as string })!.value as Evidence;
    const billedAtMs = previous?.reading.basis.observedAtMs ?? reservation.lastTotal?.observedAtMs ?? reading.basis.observedAtMs;
    const table = prices(permit.binding, currency, reading.pricingVersion ?? reservation.pricingVersion, billedAtMs);
    quote = priceUsage(reading.model, reading.tokens, currency, reading.basis, total ? localEstimate : 0, table);
    const missingPrice = !quote.pricedModel && !isZeroUsage(reading.tokens);
    if (missingPrice) quote.basis = estimated(reservation.basis, '无可比价格，保留本地估算及原用量');
    sourceId = usageKey(reading, quote.pricingVersion);
    const evidenceId = JSON.stringify([permit.consumptionId, sourceId]);
    const recorded = tx.readRow({ domain: 'budget.usage', id: evidenceId });
    const samePrice = previous?.pricingVersion === quote.pricingVersion;
    const repriced = previous && !samePrice && isDeepStrictEqual(previous.reading.tokens, reading.tokens);
    if (!closingSource) {
      if (recorded) return;
      if (previous && (older(reading, { observedAtMs: previous.reading.basis.observedAtMs,
        ...(previous.reading.sourceSequence !== undefined && { sequence: previous.reading.sourceSequence }) }) ||
        (samePrice && previous.reading.model === reading.model && isDeepStrictEqual(previous.reading.tokens, reading.tokens)))) return;
      if (settled && reservation.lastTotal && older(reading, reservation.lastTotal) && !repriced) return;
    }
    // Request reports and the definitive per-model subtotal overlap. Replace just that
    // model's provisional amount. A single-model terminal may instead report the entire round.
    const modelRow = tx.readRow({ domain: 'budget.modelUsage', id: modelId });
    const model: ModelCharge = modelRow ? { ...modelRow.value as ModelCharge } : { amount: 0, unpriced: 0, reconciled: false };
    if (!total && !modelTotal && model.reconciled) return;
    if (!recorded) changes.rows.push(rowChange('budget.usage', evidenceId, 0, { ...quote, reading }));
    changes.rows.push(rowChange('budget.usageSource', id, head?.version ?? 0, { evidenceId, total }));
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
    reservation.unpricedSources = (reservation.unpricedSources ?? 0) + unpricedDelta;
    if (!missingPrice) reservation.meteredBasis = quote.basis;
    if (total) {
      newNet = quote.amount;
      reservation.lastTotal = { sourceId: reading.sourceId, observedAtMs: reading.basis.observedAtMs,
        ...(reading.sourceSequence !== undefined && { sequence: reading.sourceSequence }) };
    } else if (settled) {
      newNet = reservation.unpricedSources ? Math.max(reservation.reservedMicros, reservation.meteredMicros) : reservation.meteredMicros;
      if (reservation.unpricedSources) ledgerBasis = estimated(reservation.basis, '部分用量仍无可比价格，沿用本地预估');
      else if (modelTotal || reservation.modelResultBasis?.kind === 'estimated') ledgerBasis = reservation.modelResultBasis;
    }
  } else if (!closingSource) {
    return; // A quota-only observation carries no monetary evidence.
  } else {
    newNet = localEstimate;
  }
  const heldDelta = settled ? 0 : closingSource ? -previousHold :
    Math.max(reservation.reservedMicros, reservation.meteredMicros) - previousHold;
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
): BudgetChanges {
  const { value: reservation, version } = reservationFor(tx, consumptionId);
  if ((reading && reading.consumptionId !== consumptionId) ||
      (terminal && !isDeepStrictEqual(terminal.target.round, reservation.permit.binding.round))) {
    throw budgetConflict('budget.usage.round');
  }
  const changes: BudgetChanges = { rows: [], events: [] };
  const alreadySettled = reservation.state === 'settled';
  if (terminal && alreadySettled && reservation.terminalSourceId) return changes;
  if (reservation.state === 'released') throw budgetConflict('budget.reservation.released');
  accountMoney(tx, changes, reservation, prices, reading, terminal?.sourceRef);
  accountWindows(tx, changes, reservation, reading, terminal?.sourceRef);
  if (terminal) {
    reservation.state = 'settled';
    reservation.terminalSourceId = terminal.sourceRef;
  }
  if (changes.rows.length) {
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
export function reconcileReservation(tx: BudgetReader, consumptionId: string, sourceRef: string) {
  const { value: reservation, version } = reservationFor(tx, consumptionId);
  const changes: BudgetChanges = { rows: [], events: [] };
  if (reservation.state !== 'reserved') return { state: reservation.state, changes };
  const { permit } = reservation;
  const consumed = tx.readRow({ domain: 'budget.permitUse', id: permit.permitId });
  if (consumed) {
    const reason = '驱动回报未通过校验';
    accountMoney(tx, changes, reservation, () => undefined, undefined, sourceRef, reason);
    accountWindows(tx, changes, reservation, undefined, sourceRef, reason);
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
      reason: 'invalidDriverReport' } });
  return { state: reservation.state, changes };
}

export function settle(tx: BudgetReader, consumptionId: string, terminal: RoundTerminal, prices: PriceLookup) {
  if (terminal.kind !== 'driver.terminal') throw budgetConflict('budget.terminal');
  return account(tx, prices, consumptionId, terminal.reading, terminal);
}

export function correct(tx: BudgetReader, reading: UsageReading, prices: PriceLookup) {
  return account(tx, prices, reading.consumptionId, reading);
}
