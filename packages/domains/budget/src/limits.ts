import { readExecutionScope, type ActivityEvent, type CompanyAddress, type RoleAddress } from '@rawdesk/contracts/base';
import type { AccountingSnapshot, ConsumptionDetail, PublishedPriceTable, ReadAccountingParams, UsageEvidence } from '@rawdesk/contracts/accounting';
import type { BudgetLimitEdit, SettingDecision } from '@rawdesk/contracts/owner';
import type { BudgetLimit, BudgetPosting, BudgetSnapshot, LedgerBalance, LedgerScope, UsageBasis, WindowReading } from '@rawdesk/contracts/round';
import type { AccountBudgetState, StoredReservation } from './reserve.js';

type Ref = { domain: string; id: string };
type Row = { version: number; value: Record<string, unknown> };

// The company writer supplies its current read view. The budget domain has no DB handle.
export interface BudgetReader {
  company: CompanyAddress;
  commitSequence: number;
  readRow(ref: Ref): Row | undefined;
  openWindowIntents?(scope: LedgerScope): Iterable<string>;
}

export function rowChange(domain: string, id: string, version: number, value: Record<string, unknown>) {
  return { ref: { domain, id }, expectedVersion: version, next: { version: version + 1, value } };
}

export type BudgetEvent = Omit<ActivityEvent, 'commitSequence'>;
export type BudgetChanges = { rows: ReturnType<typeof rowChange>[]; events: BudgetEvent[] };
export type BudgetSource = {
  role: RoleAddress; businessId?: string; companyId?: string; scope?: 'company' | 'business'; intentId: string; consumptionId: string; sourceId: string;
};

export function quantity(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Expected a non-negative safe integer budget quantity');
  return n;
}

export function budgetConflict(location: string) {
  return Object.assign(new Error(location), { code: 'WRITE_CONFLICT', location, retry: 'reconcileFirst' });
}

export function estimated(basis: UsageBasis, reason: string): UsageBasis {
  return { ...basis, kind: 'estimated', confidence: basis.confidence ?? 'low',
    reason: basis.reason ? `${reason}（${basis.reason}）` : reason };
}

export function ledgerId({ kind, scopeId, windowId }: LedgerScope): string {
  return JSON.stringify([kind, scopeId, windowId ?? null]);
}

// This is the target reference signed by the trusted desktop. Storage keys keep the tuple lossless.
export function limitTargetId({ kind, scopeId, windowId }: LedgerScope): string {
  return ['budget.limit', kind, scopeId, ...(windowId === undefined ? [] : [windowId])].join(':');
}

type StoredLedger = LedgerBalance & {
  limitChangedAt?: number;
  notified?: 80 | 100;
  lastSource?: BudgetSource;
  windowObservedAtMs?: number;
  windowReportedBps?: number;
  windowCycle?: number;
  windowResetAtMs?: number;
  retiredWindowReserved?: number;
  windowIntents?: string[];
  creditsBalance?: { amount: number; observedAtMs: number };
  pendingCredits?: { amount: number; throughMs: number }[];
};

function ledgerState(scope: LedgerScope, stored: Row | undefined, limitRow: Row | undefined,
  windowReservations: () => Iterable<StoredReservation | undefined>) {
  const rule = limitRow?.value as BudgetLimit | undefined;
  const usage = stored?.value as StoredLedger | undefined;
  if ((usage && usage.scope.currency !== scope.currency) || (rule && rule.scope.currency !== scope.currency)) {
    throw budgetConflict('budget.ledger.currency');
  }
  const value: StoredLedger = { scope, used: 0, reserved: 0, correction: 0, ...usage, limitVersion: limitRow?.version ?? 0 };
  if (value.retiredWindowReserved) {
    // Older databases can have an unindexed carry. Its stored size must never
    // consume a live reservation belonging to the current period after a downgrade.
    let current = 0;
    for (const r of windowReservations()) {
      if (r?.state !== 'reserved' || r.permit.binding.accountRef !== scope.scopeId) continue;
      const window = r.windows.find(w => w.windowId === scope.windowId);
      if (window && !isPriorWindow(value, window.cycle, r.basis.observedAtMs)) current += window.remainingBps ?? window.reservedBps;
    }
    value.retiredWindowReserved = Math.min(Math.max(0, value.reserved - current), value.retiredWindowReserved);
    value.reserved -= value.retiredWindowReserved;
  }
  if (rule?.limit !== undefined) value.limit = rule.limit;
  else delete value.limit;
  if (scope.kind === 'accountCredits') value.creditsEnabled = rule?.creditsEnabled ?? false;
  return { id: ledgerId(scope), version: stored?.version ?? 0, value };
}

export function readLedger(tx: BudgetReader, scope: LedgerScope, originalIntent?: string) {
  const id = ledgerId(scope);
  const stored = tx.readRow({ domain: 'budget.ledger', id });
  return ledgerState(scope, stored, tx.readRow({ domain: 'budget.limit', id }), function* () {
    const state = stored?.value as StoredLedger | undefined;
    const intents = new Set(tx.openWindowIntents ? tx.openWindowIntents(scope) : state?.windowIntents);
    if (state?.lastSource) intents.add(state.lastSource.intentId);
    if (originalIntent) intents.add(originalIntent);
    for (const intent of intents) yield tx.readRow({ domain: 'budget.reservation', id: intent })?.value as StoredReservation | undefined;
  });
}

// A lower official reading can start a new period. A correction to our own
// estimate alone does not retire other rounds' outstanding reservations.
export function updateWindowReading(balance: StoredLedger, sample: WindowReading) {
  const lastReport = balance.windowReportedBps ?? (balance.basis?.kind === 'reported' ? balance.used : undefined);
  balance.used = quantity(sample.usedBps);
  balance.basis = sample.basis;
  balance.windowObservedAtMs = sample.basis.observedAtMs;
  if (sample.basis.kind !== 'reported') return false;
  balance.windowReportedBps = balance.used;
  return lastReport !== undefined && balance.used < lastReport;
}

// Move expired holds out of the list consumed by both old settlement and old
// not-sent release. Keep the original reservation and window as evidence.
export function resetWindow(tx: BudgetReader, changes: BudgetChanges, balance: StoredLedger, atMs: number,
  updating?: StoredReservation) {
  const intents = new Set(balance.windowIntents);
  if (balance.lastSource) intents.add(balance.lastSource.intentId);
  function archive(id: string) {
    const ref = { domain: 'budget.reservation', id };
    const staged = changes.rows.find(change => change.ref.domain === ref.domain && change.ref.id === id);
    const row = staged?.next ?? tx.readRow(ref);
    const current = updating?.permit.intentId === id ? updating : row?.value as StoredReservation | undefined;
    if (!current || current.state !== 'reserved' || current.permit.binding.accountRef !== balance.scope.scopeId) return;
    const window = current.windows.find(w => w.windowId === balance.scope.windowId);
    if (!window || isPriorWindow(balance, window.cycle, current.basis.observedAtMs)) return;
    balance.reserved -= window.remainingBps ?? window.reservedBps;
    const windows = current.windows.filter(w => w !== window);
    const retiredWindows = [...current.retiredWindows ?? [], { ...window, cycle: window.cycle ?? balance.windowCycle ?? 0, remainingBps: 0 }];
    if (current === updating) {
      updating.windows = windows;
      updating.retiredWindows = retiredWindows;
    } else {
      const value = { ...current, windows, retiredWindows };
      if (staged) staged.next.value = value;
      else changes.rows.push(rowChange(ref.domain, id, row!.version, value));
    }
  }
  for (const id of intents) archive(id);
  // The original writer never indexed holds by window. Discover those surviving
  // reservations from the same writer snapshot on the first rollover after upgrade.
  if (balance.reserved && tx.openWindowIntents) {
    for (const id of tx.openWindowIntents(balance.scope)) if (!intents.has(id)) archive(id);
  }
  delete balance.windowIntents;
  balance.windowCycle = (balance.windowCycle ?? 0) + 1;
  balance.windowResetAtMs = atMs;
  // Pre-index reservations may lack an intent reference on an upgraded ledger.
  balance.retiredWindowReserved = (balance.retiredWindowReserved ?? 0) + balance.reserved;
  balance.reserved = 0;
  delete balance.notified;
}

export function forgetWindowIntent(balance: StoredLedger, intentId: string) {
  if (balance.windowIntents) balance.windowIntents = balance.windowIntents.filter(id => id !== intentId);
}

export function isPriorWindow(balance: StoredLedger, cycle: number | undefined, reservedAtMs: number) {
  if (cycle !== undefined) return cycle !== (balance.windowCycle ?? 0);
  return balance.windowResetAtMs !== undefined && reservedAtMs < balance.windowResetAtMs;
}

export function releasePriorWindow(balance: StoredLedger, amount: number) {
  balance.retiredWindowReserved = Math.max(0, (balance.retiredWindowReserved ?? 0) - amount);
}

// Both domains come from the same committed reader snapshot. Include windows with
// only a limit and project just the public fields of each balance.
export type BudgetRows = { watermark: number; rows: readonly { ref: Ref; row: Row }[] };

function readConsumption(consumptionId: string, { rows }: BudgetRows): ConsumptionDetail | undefined {
  const reservation = rows.find(({ ref, row }) => ref.domain === 'budget.reservation' &&
    (row.value as StoredReservation).permit.consumptionId === consumptionId)?.row.value as StoredReservation | undefined;
  if (!reservation) return;
  const { permit: { binding }, reservedMicros, basis, tokens, pricedModel, pricingVersion, currency, vendor } = reservation;
  const usage: UsageEvidence[] = [];
  const postings: BudgetPosting[] = [];
  const versions = new Set([pricingVersion, ...reservation.repricedVersions ?? []]);
  for (const { ref, row } of rows) {
    if (ref.domain === 'budget.usage' && !row.value.repricesEvidenceId) {
      const { child: _child, ...evidence } = row.value as UsageEvidence & { child?: true };
      if (evidence.reading.consumptionId === consumptionId) {
        usage.push(evidence);
        versions.add(evidence.pricingVersion);
      }
    } else if (ref.domain === 'budget.posting' && row.value.consumptionId === consumptionId) {
      const posting = row.value as BudgetPosting;
      postings.push(posting);
      versions.add(posting.pricingVersion);
    }
  }
  const priceTables = rows.filter(({ ref, row: { value } }) => ref.domain === 'budget.priceTable' &&
    value.vendor === vendor && value.currency === currency && versions.has(value.version as string))
    .map(({ row }) => row.value as PublishedPriceTable);
  return { consumptionId, accountRef: binding.accountRef, model: binding.model, currency, usage, postings, priceTables,
    originalEstimate: { amount: reservedMicros, basis, ...(tokens && { tokens }), ...(pricedModel && { pricedModel }),
      ...(pricingVersion && { pricingVersion }) } };
}

export function readBudget(company: CompanyAddress, currency: string, params: ReadAccountingParams, snapshot: BudgetRows,
  creditsCurrency?: string): BudgetSnapshot & AccountingSnapshot;
export function readBudget(company: CompanyAddress, currency: string, params: ReadAccountingParams<'wire'>, snapshot: BudgetRows,
  creditsCurrency?: string): BudgetSnapshot<'wire'> & AccountingSnapshot;
export function readBudget(
  company: CompanyAddress, currency: string, params: ReadAccountingParams<'wire'>, snapshot: BudgetRows, creditsCurrency?: string,
): AccountingSnapshot {
  const owner = readExecutionScope(company.companyId, params);
  const usages = new Map<string, Row>();
  const limits = new Map<string, Row>();
  const windows = new Map<string, LedgerScope>();
  for (const { ref, row } of snapshot.rows) {
    if (ref.domain === 'budget.ledger') usages.set(ref.id, row);
    else if (ref.domain === 'budget.limit') limits.set(ref.id, row);
    else continue;
    const scope = row.value.scope as LedgerScope;
    if (scope.kind === 'accountWindow' && scope.scopeId === params.accountRef) windows.set(ref.id, scope);
  }
  function balance(scope: LedgerScope): LedgerBalance {
    const id = ledgerId(scope);
    const { used, reserved, correction, limitVersion, limit, basis, creditsEnabled } = ledgerState(scope, usages.get(id), limits.get(id), function* () {
      for (const { ref, row } of snapshot.rows) if (ref.domain === 'budget.reservation') yield row.value as StoredReservation;
    }).value;
    return { scope, used, reserved, correction, limitVersion, ...(limit !== undefined && { limit }), ...(basis && { basis }),
      ...(creditsEnabled !== undefined && { creditsEnabled }) };
  }
  let accounts: Pick<AccountingSnapshot, 'accountMoney' | 'accountCredits'> = {};
  if (params.includeAccountLimits && params.accountRef) {
    const scopeId = params.accountRef;
    const id = ledgerId({ kind: 'accountCredits', scopeId });
    const state = snapshot.rows.find(({ ref }) => ref.domain === 'occupancy.accountStatus' && ref.id === scopeId)?.row.value as AccountBudgetState | undefined;
    const unit = creditsCurrency ?? state?.credits?.currency ?? ((limits.get(id) ?? usages.get(id))?.value.scope as LedgerScope | undefined)?.currency;
    accounts = { accountMoney: balance({ kind: 'accountMoney', scopeId, currency }),
      ...(unit && { accountCredits: balance({ kind: 'accountCredits', scopeId, currency: unit }) }) };
  }
  const consumption = params.consumptionId && readConsumption(params.consumptionId, snapshot);
  return { ...(owner.scope === 'business' && { business: balance({ kind: 'business', scopeId: owner.businessId, currency }) }),
    company: balance({ kind: 'company', scopeId: company.companyId, currency }),
    accountWindows: [...windows.values()].map(balance), ...accounts, ...(consumption && { consumption }), commitSequence: snapshot.watermark };
}

type Ledger = ReturnType<typeof readLedger>;

export function atLimit(balance: LedgerBalance, additional = 0): boolean {
  if (balance.limit === undefined) return false;
  const committed = BigInt(balance.used) + BigInt(balance.reserved);
  return committed >= BigInt(balance.limit) || committed + BigInt(additional) > BigInt(balance.limit);
}

export function thresholdLevel(balance: LedgerBalance): 0 | 80 | 100 {
  if (balance.limit === undefined) return 0;
  const committed = BigInt(balance.used) + BigInt(balance.reserved);
  const limit = BigInt(balance.limit);
  if (committed >= limit) return 100;
  return committed * 100n >= limit * 80n ? 80 : 0;
}

// Derive the dispatch brake and its durable alert from the same used + reserved quantities.
export function saveLedger(changes: BudgetChanges, ledger: Ledger, source = ledger.value.lastSource, basis = ledger.value.basis): void {
  const balance = ledger.value;
  quantity(balance.used);
  quantity(balance.reserved);
  if (!Number.isSafeInteger(balance.correction)) throw new RangeError('Budget correction exceeds the integer range');
  if (source) {
    balance.lastSource = source;
    if (balance.limit !== undefined) {
      const level = thresholdLevel(balance);
      for (const threshold of [80, 100] as const) {
        if (threshold === 80 && balance.limit === 0) continue;
        if ((balance.notified ?? 0) >= threshold || level < threshold) continue;
        balance.notified = threshold;
        const cycle = balance.scope.kind === 'accountWindow' ? [balance.windowCycle ?? 0] : [];
        changes.events.push({
          eventId: JSON.stringify(['budget.threshold', ledger.id, balance.limitVersion, ...cycle, threshold]),
          kind: 'budget.threshold', target: source.role, commandId: source.intentId, causeId: source.sourceId,
          data: { scope: balance.scope, threshold, limit: balance.limit, used: balance.used, reserved: balance.reserved,
            ...(source.businessId && { businessId: source.businessId }),
            ...(source.scope && { sourceScope: source.scope, companyId: source.companyId }), consumptionId: source.consumptionId, ...(basis && { basis }) },
        });
      }
    }
  }
  const { limit, creditsEnabled, ...usage } = balance;
  // Older writers release each outstanding reservation from this single total.
  if (balance.retiredWindowReserved) usage.reserved += balance.retiredWindowReserved;
  changes.rows.push(rowChange('budget.ledger', ledger.id, ledger.version, usage));
}

export function limitTarget(scope: LedgerScope) {
  return { targetId: limitTargetId(scope), row: { domain: 'budget.limit', id: ledgerId(scope) } };
}

// The command runtime checks the registered desktop or consumes a presence challenge in this transaction.
export function setLimit(tx: BudgetReader, request: BudgetLimitEdit, decision: SettingDecision): BudgetChanges {
  const { scope } = request;
  const limit = request.limit === 'unlimited' ? null : request.limit;
  if (limit !== null) quantity(limit);
  if ((limit === null && (scope.kind === 'accountCredits' || scope.kind === 'accountMoney')) ||
      (scope.kind === 'accountWindow' && limit !== null && limit > 10000) ||
      (scope.kind === 'company' && scope.scopeId !== tx.company.companyId)) {
    throw new RangeError('Invalid limit for this budget scope');
  }
  const ledger = readLedger(tx, scope);
  const version = ledger.value.limitVersion;
  if (decision.operation !== 'budget.setLimit' || decision.targetId !== limitTargetId(scope) ||
      decision.targetVersion !== version) throw budgetConflict('budget.limit.authorization');
  const previousLimit = ledger.value.limit ?? null;
  if (limit === null) delete ledger.value.limit;
  else ledger.value.limit = limit;
  ledger.value.limitVersion = version + 1;
  ledger.value.limitChangedAt = tx.commitSequence;
  const level = thresholdLevel(ledger.value);
  if (!level) delete ledger.value.notified;
  else if (ledger.value.notified && ledger.value.notified > level) ledger.value.notified = level;
  const changes: BudgetChanges = { rows: [rowChange('budget.limit', ledger.id, version, limit === null ? { scope } : request)], events: [{
    eventId: JSON.stringify(['budget.limitChanged', decision.decisionId, ledger.id, version + 1]), kind: 'budget.limitChanged',
    target: tx.company, commandId: decision.commandId, causeId: decision.decisionId,
    data: { scope, previousLimit, limit, version: version + 1, ...(scope.kind === 'accountCredits' && { creditsEnabled: request.creditsEnabled ?? false }) },
  }] };
  saveLedger(changes, ledger);
  return changes;
}
