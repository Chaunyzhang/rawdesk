import { isDeepStrictEqual } from 'node:util';
import type { PriceVersionRef, ReadAccountingParams } from '@rawdesk/contracts/accounting';
import { getValidator } from '@rawdesk/contracts/accounting/validate';
import { budgetConflict, rowChange } from '@rawdesk/budget/limits';
import { priceCatalog, repriceConsumption, type PricingHistory } from '@rawdesk/budget/prices';
import { reservationFor, type StoredReservation } from '@rawdesk/budget/reserve';
import { recordMeter, type BudgetMeter } from '@rawdesk/budget/settle';
import { readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import { transactionPrices, withBudgetAlerts } from './admit-round.js';
import type { CommandHandler } from './execute.js';
import type { RegisteredOwnerControl } from './owner-authorize.js';
import type { AuthenticatedCaller, DomainChanges, TransactionReader, VersionedRow } from './ports.js';
import { checkPricePublication, prepareRepricing, priceTableRef, type AccountingRequest, type PricingPort } from './pricing-ports.js';
import { isLocalOwner, sameInstance } from './session-caller.js';

export function accountingReadDomains(params: ReadAccountingParams) {
  const domains = ['budget.ledger', 'budget.limit'];
  if (params.includeAccountLimits) domains.push('occupancy.accountStatus');
  if (params.accountRef || params.consumptionId) domains.push('budget.reservation');
  if (params.consumptionId) domains.push('budget.usage', 'budget.posting', 'budget.priceTable');
  return domains;
}

function sourceGrantId(sourceRef: string, subjectId: string) {
  return JSON.stringify([sourceRef, subjectId]);
}

function isOwnerControl(tx: TransactionReader, caller: AuthenticatedCaller, control?: RegisteredOwnerControl): control is RegisteredOwnerControl {
  return caller.principal === 'owner' && !!control && sameInstance(control.address, caller.source) && sameInstance(control.address, tx.world);
}

// Only the authenticated owner's configuration path installs a maintenance
// grant. Publication is an ordinary command and cannot create or extend one.
export function setPriceSourceGrant(tx: TransactionReader, caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined,
  sourceRef: string, subjectId: string, granted: boolean) {
  if (!isOwnerControl(tx, caller, control)) throw Object.assign(new Error('pricing.sourceGrant'), { code: 'ACCESS_DENIED' });
  const id = sourceGrantId(sourceRef, subjectId);
  const prior = tx.readRow({ domain: 'budget.priceSourceGrant', id });
  return { rows: [rowChange('budget.priceSourceGrant', id, prior?.version ?? 0,
    { sourceRef, subjectId, granted, controlId: control.controlId })] };
}

export function createPricingPort(view: TransactionReader, history: PricingHistory) {
  return {
    prices: transactionPrices(view),
    recordMeter(tx, meter: BudgetMeter, rawTokens) {
      return withBudgetAlerts(tx, recordMeter(tx, meter, transactionPrices(tx), rawTokens));
    },
    reprice(tx, consumptionId, table) {
      if (!isDeepStrictEqual(tx.readRow(priceTableRef(table))?.value, table)) throw budgetConflict('budget.pricing.version');
      const r = reservationFor(tx, consumptionId).value;
      const originalVendor = r.vendor ?? readRegisteredAccount(tx, r.permit.binding.accountRef)?.account.registration.driverId;
      return withBudgetAlerts(tx, repriceConsumption(tx, consumptionId, table, history,
        (atMs, quote) => prepareRepricing(tx, table, atMs, quote), originalVendor));
    },
  } satisfies PricingPort;
}

const valid = getValidator();

type BuiltinPriceTable = AccountingRequest<'pricing.publish'>['params']['table'];

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function isValidPriceTableShape(table: unknown): table is BuiltinPriceTable {
  if (typeof table !== 'object' || table === null || Array.isArray(table)) return false;
  const candidate = table as Record<string, unknown>;
  if (!isNonEmptyString(candidate.version) || !isNonEmptyString(candidate.vendor)
    || !isNonEmptyString(candidate.currency) || !isNonEmptyString(candidate.sourceRef)) {
    return false;
  }
  if (candidate.tokensPerUnit !== 1_000_000) return false;
  if (!isSafeNonNegativeInt(candidate.effectiveFromMs)) return false;
  if (candidate.effectiveUntilMs !== undefined
    && (!isSafeNonNegativeInt(candidate.effectiveUntilMs) || candidate.effectiveUntilMs <= candidate.effectiveFromMs)) {
    return false;
  }
  if (!Array.isArray(candidate.models) || candidate.models.length === 0) return false;
  const seenModels = new Set<string>();
  for (const item of candidate.models) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
    const entry = item as Record<string, unknown>;
    if (!isNonEmptyString(entry.model) || seenModels.has(entry.model)) return false;
    seenModels.add(entry.model);
    if (typeof entry.rates !== 'object' || entry.rates === null || Array.isArray(entry.rates)) return false;
    const rates = entry.rates as Record<string, unknown>;
    if (!isSafeNonNegativeInt(rates.input) || !isSafeNonNegativeInt(rates.output)
      || !isSafeNonNegativeInt(rates.cacheRead) || !isSafeNonNegativeInt(rates.cacheCreation)) {
      return false;
    }
  }
  return true;
}

export type PublishPriceOptions = {
  /** World creation runs in a hot cold-start path; internal initial tables use lightweight shape validation instead of compiling the 11-schema Ajv group. */
  skipSchemaValidation?: boolean;
};

export function decidePricePublication(
  tx: TransactionReader,
  wire: AccountingRequest<'pricing.publish'> | { commandId: string; method: string; target?: unknown; params?: { table?: unknown } },
  caller: AuthenticatedCaller,
  history: PricingHistory,
  options: PublishPriceOptions = {},
): ReturnType<CommandHandler<PriceVersionRef>['decide']> {
  const { commandId } = wire;
  const tableCandidate = (wire as { params?: { table?: unknown } }).params?.table;
  const structurallyValid = options.skipSchemaValidation
    ? wire.method === 'pricing.publish' && isValidPriceTableShape(tableCandidate)
    : wire.method === 'pricing.publish' && valid(wire);
  if (!structurallyValid) {
    return { status: 'failed', commandId, error: { code: 'INVALID_ARGUMENT', location: 'pricing.table', correlationId: commandId, retry: 'correctInput' } };
  }
  const request = wire as AccountingRequest<'pricing.publish'>;
  const { table } = request.params;
  const rejected = checkPricePublication(tx, request, caller, (reader, actor, source) =>
    isLocalOwner(actor, reader.world) || (actor.principal === 'role' && reader.readRow({
      domain: 'budget.priceSourceGrant', id: sourceGrantId(source, actor.subjectId),
    })?.value.granted === true));
  if (rejected) return rejected;
  const { vendor, currency, sourceRef, version } = table;
  const result = { vendor, currency, sourceRef, version };
  const ref = priceTableRef(table);
  const existing = tx.readRow(ref);
  if (existing) {
    if (isDeepStrictEqual(existing.value, table)) return { status: 'applied', result, changes: {} };
    return { status: 'failed', commandId, error: { code: 'WRITE_CONFLICT', location: 'pricing.version', correlationId: commandId, retry: 'reconcileFirst' } };
  }
  const catalog = priceCatalog(vendor, currency);
  const previous = tx.readRow(catalog);
  const tableIds = previous?.value.tableIds as string[] | undefined;
  const rows: NonNullable<DomainChanges['rows']>[number][] = [rowChange(ref.domain, ref.id, 0, table),
    rowChange(catalog.domain, catalog.id, previous?.version ?? 0, { tableIds: [...tableIds ?? [], ref.id] })];
  const events: NonNullable<DomainChanges['events']>[number][] = [];
  // Every consumption sees earlier changes to the same world/account
  // balance. The writer applies the complete publication in one transaction.
  const pending = new Map<string, VersionedRow>();
  const key = (r: { domain: string; id: string }) => JSON.stringify([r.domain, r.id]);
  for (const row of rows) pending.set(key(row.ref), row.next);
  const staged: TransactionReader = { ...tx, readRow: r => pending.get(key(r)) ?? tx.readRow(r) };
  const pricing = createPricingPort(staged, history);
  for (const value of history(tx, 'budget.reservation')) {
    const r = value as StoredReservation;
    if (r.currency !== currency || (r.vendor && r.vendor !== vendor) || r.state === 'released') continue;
    const amendment = pricing.reprice(staged, r.permit.consumptionId, table);
    for (const row of amendment.rows ?? []) {
      rows.push(row);
      pending.set(key(row.ref), row.next);
    }
    events.push(...amendment.events ?? []);
  }
  return { status: 'applied', result, changes: { rows, events } };
}

export function pricingHandlers(history: PricingHistory, _ownerControl?: (caller: AuthenticatedCaller) => RegisteredOwnerControl | undefined) {
  const publish: CommandHandler<PriceVersionRef> = {
    decide(tx, wire, caller) {
      return decidePricePublication(tx, wire, caller, history);
    },
  };
  return { 'pricing.publish': publish };
}
