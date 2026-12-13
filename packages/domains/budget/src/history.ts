import { readExecutionScope, type WorldAddress } from '@rawdesk/contracts/base';
import type { ModelUsage, PublishedPriceTable, ReadUsageHistoryParams, UsageHistory, UsageRound } from '@rawdesk/contracts/accounting';
import type { TokenUsage, UsageBasis } from '@rawdesk/contracts/round';
import type { BudgetRows } from './limits.js';
import { chargeModelId, type Evidence, type ModelCharge } from './prices.js';
import type { StoredReservation } from './reserve.js';

// The rows budget.usageHistory reads, all from one committed snapshot.
export const usageHistoryReadDomains = ['budget.reservation', 'budget.usage', 'budget.usageSource', 'budget.modelUsage', 'budget.priceTable'];

type Head = { evidenceId: string; total?: boolean };
type StoredEvidence = Evidence & { parentInclusion?: string; repricesEvidenceId?: string };
type Source = { evidence: StoredEvidence; key: string; independent: boolean; definitive: boolean };
// The rates a reading was charged at, or undefined when it had no price.
type RatesOf = (evidence: StoredEvidence) => PublishedPriceTable['models'][number]['rates'] | undefined;

const tokenKeys = ['input', 'output', 'cacheRead', 'cacheCreation'] as const;

function later(a: StoredEvidence, b: StoredEvidence) {
  const at = a.reading.basis.observedAtMs - b.reading.basis.observedAtMs;
  return at !== 0 ? at > 0 : (a.reading.sourceSequence ?? 0) > (b.reading.sourceSequence ?? 0);
}

// Each source head points at the evidence settlement currently counts. Within a
// model, a definitive reading (the model subtotal, or a round total) replaces the
// request reports that preceded it, exactly as accountMoney replaces the amount.
function modelUsage(sources: Source[], charges: ReadonlyMap<string, ModelCharge>, ratesOf: RatesOf): { models: ModelUsage[]; estimated: boolean } {
  const byKey = new Map<string, Source[]>();
  for (const source of sources) {
    const group = byKey.get(source.key);
    if (group) group.push(source);
    else byKey.set(source.key, [source]);
  }
  const models: ModelUsage[] = [];
  let estimated = false;
  for (const [key, group] of byKey) {
    const definitive = group.filter(source => source.definitive)
      .reduce<Source | undefined>((best, source) => !best || later(source.evidence, best.evidence) ? source : best, undefined);
    const counted = definitive ? [definitive] : group;
    const tokens: TokenUsage = {};
    // A partial sum would imply zero for each request missing the counter.
    for (const token of tokenKeys) {
      if (counted.every(({ evidence }) => evidence.reading.tokens[token] !== undefined)) {
        tokens[token] = counted.reduce((sum, { evidence }) => sum + evidence.reading.tokens[token]!, 0);
      }
    }
    const charge = charges.get(key);
    const amount = charge?.amount ?? counted.reduce((sum, { evidence }) => sum + evidence.amount, 0);
    const unpriced = charge ? charge.unpriced > 0 : counted.some(({ evidence }) => !evidence.pricedModel);
    if (unpriced || counted.some(({ evidence }) => evidence.basis.kind === 'estimated')) estimated = true;
    // Rates are millionths per million tokens, as in priceUsage.
    let saved: bigint | undefined;
    for (const { evidence } of counted) {
      const rates = ratesOf(evidence);
      const read = evidence.reading.tokens.cacheRead;
      if (read === undefined || rates?.input === undefined || rates.cacheRead === undefined) {
        saved = undefined;
        break;
      }
      const cheaper = BigInt(Math.max(0, rates.input - rates.cacheRead));
      saved = (saved ?? 0n) + BigInt(read) * cheaper;
    }
    models.push({ model: group[0]!.evidence.reading.model, independent: group[0]!.independent, tokens, amount, unpriced,
      ...(saved !== undefined && { cacheSaved: Number((saved + 500000n) / 1000000n) }) });
  }
  models.sort((a, b) => a.model.localeCompare(b.model) || Number(a.independent) - Number(b.independent));
  return { models, estimated };
}

function latest(...times: (number | undefined)[]) {
  const known = times.filter((time): time is number => time !== undefined);
  return known.length ? Math.max(...known) : undefined;
}

function round(reservation: StoredReservation, sources: Source[], charges: ReadonlyMap<string, ModelCharge>,
  tables: ReadonlyMap<string, PublishedPriceTable>): UsageRound {
  const { permit: { consumptionId, binding }, state, currency, vendor } = reservation;
  // Same owner as the money scopes the round was charged to.
  const owner = readExecutionScope(binding.round.role.worldId, binding);
  // A reading's price table row is [vendor, currency, version] of this round's vendor catalog.
  const ratesOf: RatesOf = ({ pricingVersion, pricedModel }) => pricingVersion === undefined || pricedModel === undefined ? undefined
    : tables.get(JSON.stringify([vendor, currency, pricingVersion]))?.models.find(entry => entry.model === pricedModel)?.rates;
  // The terminal parent total supersedes all provisional parent models, even
  // when the driver only learned the actual model after its first request.
  const total = reservation.lastTotal?.sourceId;
  const counted = total === undefined ? sources : sources.filter(s => s.independent || s.evidence.reading.sourceId === total);
  const { models, estimated } = modelUsage(counted, charges, ratesOf);
  const amount = state === 'reserved' ? reservation.meteredMicros : reservation.netMicros ?? 0;
  const endedAtMs = latest(...sources.map(({ evidence }) => evidence.reading.basis.observedAtMs),
    reservation.lastTotal?.observedAtMs, reservation.meteredBasis?.observedAtMs);
  return {
    consumptionId, roleId: binding.round.role.roleId, scope: owner.scope,
    ...(owner.scope === 'node' && { scopeId: owner.scopeId }),
    accountRef: binding.accountRef, model: binding.model, ...(vendor && { vendor }), state, currency, amount,
    // An amount with nothing reported behind it is the reservation's own estimate.
    estimated: estimated || !!reservation.unpricedSources || (amount > 0 && models.length === 0),
    startedAtMs: (reservation.basis as UsageBasis).observedAtMs,
    ...(endedAtMs !== undefined && { endedAtMs }),
    models,
  };
}

export function readUsageHistory(world: WorldAddress, params: ReadUsageHistoryParams, { watermark, rows }: BudgetRows): UsageHistory {
  const evidence = new Map<string, StoredEvidence>();
  const heads: { id: string; head: Head }[] = [];
  const charges = new Map<string, ModelCharge>();
  const reservations: StoredReservation[] = [];
  const tables = new Map<string, PublishedPriceTable>();
  for (const { ref, row } of rows) {
    if (ref.domain === 'budget.usage') evidence.set(ref.id, row.value as StoredEvidence);
    else if (ref.domain === 'budget.usageSource') heads.push({ id: ref.id, head: row.value as Head });
    else if (ref.domain === 'budget.modelUsage') charges.set(ref.id, row.value as ModelCharge);
    else if (ref.domain === 'budget.reservation') reservations.push(row.value as StoredReservation);
    else if (ref.domain === 'budget.priceTable') tables.set(ref.id, row.value as PublishedPriceTable);
  }
  const sources = new Map<string, Source[]>();
  for (const { id, head } of heads) {
    const found = evidence.get(head.evidenceId);
    if (!found || Object.keys(found.reading.tokens).length === 0) continue;
    const [consumptionId] = JSON.parse(id) as [string, string];
    // A repricing only stores its new quote. The original meter is keyed by
    // the same [consumptionId, sourceId] as the head and owns child attribution.
    const independent = (found.parentInclusion ?? evidence.get(id)?.parentInclusion) === 'independent';
    const key = chargeModelId(found.reading, independent);
    const definitive = head.total === true || (!independent && found.reading.sourceId === key);
    const source = { evidence: found, key, independent, definitive };
    const group = sources.get(consumptionId);
    if (group) group.push(source);
    else sources.set(consumptionId, [source]);
  }
  const { fromMs, untilMs } = params;
  const rounds = reservations
    .filter(({ permit, basis }) => permit.binding.round.role.worldId === world.worldId &&
      (fromMs === undefined || basis.observedAtMs >= fromMs) && (untilMs === undefined || basis.observedAtMs < untilMs))
    .map(reservation => round(reservation, sources.get(reservation.permit.consumptionId) ?? [], charges, tables))
    .sort((a, b) => a.startedAtMs - b.startedAtMs || a.consumptionId.localeCompare(b.consumptionId));
  return { rounds, commitSequence: watermark };
}
