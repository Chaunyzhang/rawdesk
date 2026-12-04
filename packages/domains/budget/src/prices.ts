import type { PublishedPriceTable, UsageEvidence } from '@rawdesk/contracts/accounting';
import { modelSourceId, type BudgetPosting, type RoundBinding, type TokenUsage, type UsageBasis, type UsageReading } from '@rawdesk/contracts/round';
import { budgetConflict, estimated, ledgerId, quantity, readLedger, rowChange, saveLedger, type BudgetChanges, type BudgetReader } from './limits.js';
import { budgetSource, moneyHold, moneyScopes, reservationFor, settlementEstimate, type StoredReservation } from './reserve.js';

export type PricingHistory = (tx: BudgetReader, domain: 'budget.reservation' | 'budget.usage' | 'budget.posting',
  consumptionId?: string) => Iterable<Record<string, unknown>>;

export function budgetHistoryView(tx: BudgetReader, history?: PricingHistory): BudgetReader {
  if (!history) return tx;
  return { company: tx.company, commitSequence: tx.commitSequence, readRow: ref => tx.readRow(ref),
    *openWindowIntents(scope) {
      for (const row of history(tx, 'budget.reservation')) {
        const r = row as StoredReservation;
        if (r.state === 'reserved' && r.permit.binding.accountRef === scope.scopeId && r.windows.some(w => w.windowId === scope.windowId)) {
          yield r.permit.intentId;
        }
      }
    } };
}

export function priceCatalog(vendor: string, currency: string) {
  return { domain: 'budget.priceCatalog', id: JSON.stringify([vendor, currency]) };
}

export function appliesAt(table: PublishedPriceTable, atMs: number) {
  return atMs >= table.effectiveFromMs && (table.effectiveUntilMs === undefined || atMs < table.effectiveUntilMs);
}

// The catalog contains immutable table row IDs, in publication order. A newer
// table missing the requested model must not displace a known applicable rate.
export function publishedPrice(tx: BudgetReader, vendor: string, currency: string, version: string | undefined,
  atMs: number, model: string): PriceTable | undefined {
  const ids = tx.readRow(priceCatalog(vendor, currency))?.value.tableIds as string[] | undefined;
  const applicable: PublishedPriceTable[] = [];
  for (const id of ids?.toReversed() ?? []) {
    const table = tx.readRow({ domain: 'budget.priceTable', id })!.value as PublishedPriceTable;
    if ((version !== undefined && version !== table.version) || !appliesAt(table, atMs)) continue;
    if (table.models.some(entry => entry.model === model)) return table;
    applicable.push(table);
  }
  const [latest, ...earlier] = applicable;
  return latest && earlier.length ? { ...latest, comparableTables: earlier } : latest;
}

export function localPrices(tx: BudgetReader, vendor: string | undefined, legacy: PriceLookup): PriceLookup {
  return (binding, currency, version, atMs, model = binding.model) => {
    const fallback = legacy(binding, currency, version, atMs, model);
    const provider = vendor ?? fallback?.vendor;
    if (!provider) return;
    const published = publishedPrice(tx, provider, currency, version, atMs, model);
    if (published?.models.some(entry => entry.model === model)) return published;
    if (fallback?.vendor === provider && fallback.models.some(entry => entry.model === model)) return fallback;
    if (version !== undefined) {
      const known = publishedPrice(tx, provider, currency, undefined, atMs, model);
      if (known) return known;
    }
    return published ?? (fallback?.vendor === provider ? fallback : undefined);
  };
}

// All prices in a table belong to the bound account's vendor and currency. Unit prices
// are integer currency millionths per million tokens. The resolver supplies the version
// applicable to the original billing period, synchronously from local facts.
export type PriceTable = {
  vendor: string; currency: string; version: string; sourceRef: string;
  comparableTables?: readonly PriceTable[];
  models: readonly { model: string; rates: Required<TokenUsage> }[];
};
export type PriceLookup = (
  binding: RoundBinding<'wire'>, currency: string, version: string | undefined, observedAtMs: number, model?: string,
) => PriceTable | undefined;

export type Quote = { amount: number; basis: UsageBasis; pricingVersion?: string; pricedModel?: string };
const tokenKinds = ['input', 'output', 'cacheRead', 'cacheCreation'] as const;

export function isZeroUsage(tokens: TokenUsage): boolean {
  const counts = Object.values(tokens);
  return counts.length > 0 && counts.every(count => count === 0);
}

export function priceUsage(
  model: string, tokens: TokenUsage, currency: string, basis: UsageBasis, localEstimate: number, table?: PriceTable,
): Quote {
  if (table && table.currency !== currency) throw budgetConflict('budget.pricing.currency');
  if (!table?.models.length || !Object.keys(tokens).length) {
    if (isZeroUsage(tokens)) return { amount: 0, basis };
    return { amount: quantity(localEstimate), basis: estimated(basis,
      table?.models.length ? '用量缺测，沿用本地预估' : '无公开价或同厂商可比价格，沿用本地预估') };
  }
  const exact = table.models.find(entry => entry.model === model);
  let chosen: { model: string; total: bigint; table: PriceTable } | undefined;
  const seen = new Set<string>();
  for (const candidate of exact ? [table] : [table, ...table.comparableTables ?? []]) {
    for (const entry of exact ? [exact] : candidate.models) {
      // Effective tables are newest first. Each comparable model contributes its current rate once.
      if (seen.has(entry.model)) continue;
      seen.add(entry.model);
      let total = 0n;
      for (const key of tokenKinds) total += BigInt(quantity(tokens[key] ?? 0)) * BigInt(quantity(entry.rates[key]));
      if (!chosen || total > chosen.total) chosen = { model: entry.model, total, table: candidate };
    }
  }
  let priceBasis = exact ? basis : estimated(basis, `无公开价，采用 ${table.vendor} 同厂商最高报价 ${chosen!.model}（${chosen!.table.sourceRef}）`);
  if (tokens.input === undefined || tokens.output === undefined) priceBasis = estimated(priceBasis, '用量分项缺测');
  return { amount: quantity(Number((chosen!.total + 500000n) / 1000000n)), basis: priceBasis,
    pricingVersion: chosen!.table.version, pricedModel: chosen!.model };
}

export type Evidence = Quote & { reading: UsageReading };
export type ModelCharge = { amount: number; unpriced: number; reconciled: boolean };

export function chargeModelId(reading: UsageReading, independent: boolean) {
  const id = modelSourceId(reading.consumptionId, reading.model);
  return independent ? JSON.stringify(['independent', id]) : id;
}

export function effectiveEvidence(tx: BudgetReader, head: Record<string, unknown>): Evidence {
  return tx.readRow({ domain: 'budget.usage', id: head.evidenceId as string })!.value as Evidence;
}

export function amendedPrice(tx: BudgetReader, reservation: StoredReservation, billedAtMs: number, model: string) {
  if (!reservation.vendor) return;
  for (const version of reservation.repricedVersions?.toReversed() ?? []) {
    const table = publishedPrice(tx, reservation.vendor, reservation.currency, version, billedAtMs, model);
    if (table?.models.some(entry => entry.model === model)) return table;
  }
}

// The command runtime supplies Task-31's idempotent posting constructor. Source
// heads and the model totals are revalued in the same write as the signed delta.
type PriceAdjustment = (billedAtMs: number, quote: Pick<BudgetPosting, 'consumptionId' | 'scope' | 'basis'> &
  { repricing: NonNullable<BudgetPosting['repricing']> }) => BudgetChanges['rows'][number] | undefined;

export function repriceConsumption(tx: BudgetReader, consumptionId: string, table: PublishedPriceTable, history: PricingHistory,
  prepare: PriceAdjustment, originalVendor?: string): BudgetChanges {
  const changes: BudgetChanges = { rows: [], events: [] };
  const { value: reservation, version } = reservationFor(tx, consumptionId);
  const { permit, currency } = reservation;
  if ((reservation.vendor ?? originalVendor) !== table.vendor || currency !== table.currency || reservation.state === 'released' ||
      reservation.repricedVersions?.includes(table.version)) return changes;
  const models = new Set(table.models.map(entry => entry.model));
  const previousHold = moneyHold(reservation);
  const sources = new Set<string>();
  const totals = new Map<string, { version: number; value: ModelCharge }>();
  let basis: UsageBasis | undefined;
  let parentAmount: number | undefined;
  let billedAtMs = reservation.basis.observedAtMs;
  for (const value of history(tx, 'budget.usage', consumptionId)) {
    const { reading, parentInclusion } = value as UsageEvidence;
    if (value.repricesEvidenceId || reading.consumptionId !== consumptionId || sources.has(reading.sourceId)) continue;
    sources.add(reading.sourceId);
    const id = JSON.stringify([consumptionId, reading.sourceId]);
    const head = tx.readRow({ domain: 'budget.usageSource', id });
    if (!head) continue; // Included or pending child, or a quota-only observation.
    const effective = effectiveEvidence(tx, head.value);
    const current = effective.reading;
    const at = head.value.billedAtMs as number | undefined ?? current.basis.observedAtMs;
    if (effective.pricingVersion === table.version || !models.has(current.model) || !appliesAt(table, at)) continue;
    const independent = parentInclusion === 'independent';
    if (!independent && reservation.lastTotal && current.sourceId !== reservation.lastTotal.sourceId) continue;
    const modelId = chargeModelId(current, independent);
    const row = tx.readRow({ domain: 'budget.modelUsage', id: modelId });
    if (!row) continue;
    const model = totals.get(modelId) ?? { version: row.version, value: { ...row.value as ModelCharge } };
    if (model.value.reconciled && !head.value.total && current.sourceId !== modelId) continue;
    const quote = priceUsage(current.model, current.tokens, currency, current.basis, effective.amount, table);
    const delta = quote.amount - effective.amount;
    model.value.amount = quantity(model.value.amount + delta);
    if (!effective.pricedModel && !isZeroUsage(current.tokens)) {
      model.value.unpriced--;
      reservation.unpricedSources = (reservation.unpricedSources ?? 1) - 1;
    }
    totals.set(modelId, model);
    reservation.meteredMicros = quantity(reservation.meteredMicros + delta);
    if (independent) reservation.independentMicros = quantity((reservation.independentMicros ?? 0) + delta);
    if (model.value.reconciled) {
      const estimates = { ...reservation.estimatedModelBases };
      if (quote.basis.kind === 'estimated') estimates[modelId] = quote.basis;
      else delete estimates[modelId];
      reservation.estimatedModelBases = estimates;
      reservation.modelResultBasis = Object.values(estimates)[0] ?? quote.basis;
    }
    reservation.meteredBasis = quote.basis;
    // Previous engines also find the active charge through evidenceId. Keep
    // the original measurement and point the head at its new valuation.
    const evidenceId = JSON.stringify([consumptionId, ['price', current.sourceId, table.version]]);
    changes.rows.push(rowChange('budget.usage', evidenceId, 0, { ...quote, reading: current, repricesEvidenceId: head.value.evidenceId }),
      rowChange('budget.usageSource', id, head.version, { ...head.value, billedAtMs: at, evidenceId }));
    if (current.sourceId === reservation.lastTotal?.sourceId) parentAmount = quote.amount;
    basis = quote.basis;
    billedAtMs = at;
  }
  if (reservation.tokens && models.has(permit.binding.model) && appliesAt(table, reservation.basis.observedAtMs) &&
      (reservation.state === 'reserved' || !reservation.meteredBasis || reservation.unpricedSources)) {
    const estimate = priceUsage(permit.binding.model, reservation.tokens, currency, reservation.basis, reservation.reservedMicros, table);
    reservation.repricedEstimate = { ...estimate, basis: estimated(estimate.basis, '按原预留 token 及适用价格重算') };
    basis ??= reservation.repricedEstimate.basis;
  }
  if (!basis && (!models.has(permit.binding.model) || !appliesAt(table, reservation.basis.observedAtMs) ||
      reservation.pricingVersion === table.version)) return changes;
  for (const [id, model] of totals) changes.rows.push(rowChange('budget.modelUsage', id, model.version, model.value));
  reservation.vendor = table.vendor;
  reservation.repricedVersions = [...reservation.repricedVersions ?? [], table.version];
  // Usage may first become available after publication. Remember its price
  // without creating a monetary correction until there are tokens to value.
  if (!basis) {
    changes.rows.push(rowChange('budget.reservation', permit.intentId, version, reservation));
    return changes;
  }
  const scopes = moneyScopes(permit.binding, currency, reservation.accountMoney);
  const source = budgetSource(permit, table.sourceRef);
  if (reservation.state === 'reserved') {
    const holdDelta = moneyHold(reservation) - previousHold;
    for (const scope of scopes) {
      const ledger = readLedger(tx, scope);
      ledger.value.reserved += holdDelta;
      saveLedger(changes, ledger, source, basis);
    }
  } else {
    let amount = settlementEstimate(reservation);
    if (reservation.lastTotal) {
      const id = JSON.stringify([consumptionId, reservation.lastTotal.sourceId]);
      const parent = parentAmount ?? effectiveEvidence(tx, tx.readRow({ domain: 'budget.usageSource', id })!.value).amount;
      amount = quantity(parent + (reservation.independentMicros ?? 0));
    }
    if (reservation.unpricedSources) basis = estimated(basis, '部分用量仍无可比价格，沿用本地预估');
    const posted = new Map<string, bigint>();
    for (const value of history(tx, 'budget.posting', consumptionId)) {
      const p = value as BudgetPosting;
      if (p.consumptionId !== consumptionId) continue;
      const id = ledgerId(p.scope);
      posted.set(id, (posted.get(id) ?? 0n) + BigInt(p.amount));
    }
    for (const scope of scopes) {
      const previousNetMicros = quantity(Number(posted.get(ledgerId(scope)) ?? 0n));
      const adjustment = prepare(billedAtMs, { consumptionId, scope, basis, repricing: { previousNetMicros, recalculatedMicros: amount } });
      if (!adjustment) continue;
      changes.rows.push(adjustment);
      const ledger = readLedger(tx, scope);
      const delta = amount - previousNetMicros;
      ledger.value.used += delta;
      ledger.value.correction += delta;
      ledger.value.basis = basis;
      saveLedger(changes, ledger, source);
    }
    reservation.netMicros = amount;
  }
  changes.rows.push(rowChange('budget.reservation', permit.intentId, version, reservation));
  return changes;
}
