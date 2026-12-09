import type { FailedReceipt, RequestEnvelope } from '@rawdesk/contracts/base';
import type { AccountingSnapshot, PublishedPriceTable, ReadAccountingParams, SaveAccountingLimitParams } from '@rawdesk/contracts/accounting';
import type { OperationTypes as PricingOperations } from '@rawdesk/contracts/accounting/operations';
import type { MeterReading } from '@rawdesk/contracts/driver';
import { operations as owner, type OperationTypes as OwnerOperations } from '@rawdesk/contracts/owner/operations';
import type { BudgetLimit, BudgetPosting, LedgerBalance, Repricing, TokenUsage } from '@rawdesk/contracts/round';
import { operations as round, type OperationTypes as RoundOperations } from '@rawdesk/contracts/round/operations';
import { budgetConflict, ledgerId, limitTarget, quantity } from '@rawdesk/budget/limits';
import type { PriceLookup } from '@rawdesk/budget/settle';
import { canCarryBudgetLimit, readNodeScopeCapabilities } from '@rawdesk/organization/world';
import { organizationRef } from '@rawdesk/organization/relations';
import { OwnerDenial, settingsWrite, type SettingDecision, type RegisteredOwnerControl } from './owner-authorize.js';
import type { AuthenticatedCaller, DomainChanges, TransactionPort, TransactionReader } from './ports.js';
import type { BudgetPort } from './round-ports.js';

// Install these descriptors with the accounting validator and handlers. The
// original validators still recognize only requests their handlers can serve.
export const accountingVariants = {
  'budget.read': { ...round['budget.read'], description: 'Read budget balances, account limits or the evidence and prices for one consumption.',
    params: '#/definitions/ReadAccountingParams',
    result: '#/definitions/AccountingSnapshot', error: 'base.json#/definitions/CommandError' },
  'budget.setLimit': { ...owner['budget.setLimit'], params: '#/definitions/SaveAccountingLimitParams',
    result: 'owner.json#/definitions/OwnerChangeReceipt', error: 'base.json#/definitions/CommandError' },
} as const;

export type AccountingOperations = PricingOperations & {
  'budget.read': { target: RoundOperations['budget.read']['target']; params: ReadAccountingParams; result: AccountingSnapshot };
  'budget.setLimit': Omit<OwnerOperations['budget.setLimit'], 'params'> & { params: SaveAccountingLimitParams };
};
export type AccountingRequest<M extends keyof AccountingOperations> =
  RequestEnvelope<M, AccountingOperations[M]['target'], AccountingOperations[M]['params']>
  & (M extends 'budget.setLimit' ? { expectedVersion: number } : unknown);

// Drivers submit normalized deltas under their original source IDs. Budget owns
// durable deduplication and applies a published version to the original billing period.
export interface PricingPort {
  prices: PriceLookup;
  recordMeter(tx: TransactionReader, meter: MeterReading, rawTokens?: TokenUsage): DomainChanges;
  reprice(tx: TransactionReader, consumptionId: string, table: PublishedPriceTable): DomainChanges;
}

export function priceTableRef({ vendor, currency, version }: Pick<PublishedPriceTable, 'vendor' | 'currency' | 'version'>) {
  return { domain: 'budget.priceTable', id: JSON.stringify([vendor, currency, version]) };
}

// Sum this consumption's postings in this ledger for previousNetMicros. In one
// transaction, apply all new postings to their ledgers and set the reservation's
// netMicros to the recalculated amount. Settlement must also use repriced source
// amounts: a later reading replaces its own source at the new price, while a
// different request adds to the repriced total. Updating netMicros alone leaves
// the metered total and the previous source charge at their old prices.
export function prepareRepricing(tx: TransactionReader, table: PublishedPriceTable, billedAtMs: number,
  quote: Pick<BudgetPosting, 'consumptionId' | 'scope' | 'basis'> & { repricing: Repricing }) {
  const { consumptionId, scope, repricing } = quote;
  if (table.currency !== scope.currency) throw budgetConflict('budget.pricing.currency');
  if (billedAtMs < table.effectiveFromMs || (table.effectiveUntilMs !== undefined && billedAtMs >= table.effectiveUntilMs)) {
    throw budgetConflict('budget.pricing.period');
  }
  const pricingVersion = table.version;
  const sourceId = JSON.stringify(['repricing', pricingVersion]);
  const ref = { domain: 'budget.posting', id: JSON.stringify([consumptionId, ledgerId(scope), sourceId]) };
  if (tx.readRow(ref)) return;
  const amount = quantity(repricing.recalculatedMicros) - quantity(repricing.previousNetMicros);
  const value: BudgetPosting = { ...quote, sourceId, kind: 'correction', amount, pricingVersion };
  return { ref, expectedVersion: 0, next: { version: 1, value } };
}

// The receiver resolves maintenance grants for the authenticated publisher.
// The wire request supplies the table's source, never the grant or identity.
export type MayPublishPrices = (tx: TransactionReader, caller: AuthenticatedCaller, sourceRef: string) => boolean;

export function checkPricePublication(tx: TransactionReader, command: AccountingRequest<'pricing.publish'>,
  caller: AuthenticatedCaller, mayPublish: MayPublishPrices): FailedReceipt | undefined {
  const { commandId, params: { table } } = command;
  if (!mayPublish(tx, caller, table.sourceRef)) {
    return { commandId, status: 'failed', error: { code: 'ACCESS_DENIED', location: 'pricing.sourceRef',
      correlationId: commandId, retry: 'none' } };
  }
  // Wire validation checks each unit price and the fixed token denominator.
  function invalid(location: string): FailedReceipt {
    return { commandId, status: 'failed', error: { code: 'INVALID_ARGUMENT', location, correlationId: commandId, retry: 'correctInput' } };
  }
  if (table.effectiveUntilMs !== undefined && table.effectiveUntilMs <= table.effectiveFromMs) return invalid('pricing.effectiveUntilMs');
  if (new Set(table.models.map(entry => entry.model)).size !== table.models.length) return invalid('pricing.models');
}

// These units come from the holding world and the official balance for this
// account. Pure credits are CREDIT. An absent unit is an unknown observation.
export type AccountUnits = (tx: TransactionReader, accountRef: string) => { worldCurrency: string; creditsCurrency?: string };

export function accountingLimitChanges(tx: TransactionReader, limit: SaveAccountingLimitParams['limit'],
  decision: SettingDecision, budget: Pick<BudgetPort, 'setLimit'>, accountUnits: AccountUnits) {
  const { scope } = limit;
  const target = limitTarget(scope);
  if (scope.kind === 'world' && scope.scopeId !== tx.world.worldId)
    throw new OwnerDenial('INSTANCE_MISMATCH', 'budget.limit.world');
  if (scope.kind === 'world') {
    if (!canCarryBudgetLimit({ kind: 'world' })) {
      throw new OwnerDenial('INVALID_ARGUMENT', 'budget.limit.world');
    }
  } else if (scope.kind === 'node') {
    const hasOrgContext = Boolean(
      tx.readRow(organizationRef({ kind: 'world', id: tx.world.worldId })) ??
      tx.readRow(organizationRef({ kind: 'node', id: scope.scopeId })),
    );
    if (hasOrgContext) {
      const caps = readNodeScopeCapabilities(tx, scope.scopeId);
      if (!caps || caps.archived || !caps.carriesBudget) {
        throw new OwnerDenial('INVALID_ARGUMENT', 'budget.limit.node');
      }
    }
  }
  if (scope.kind === 'accountMoney' || scope.kind === 'accountCredits') {
    const units = accountUnits(tx, scope.scopeId);
    const currency = scope.kind === 'accountMoney' ? units.worldCurrency : units.creditsCurrency
      ?? (tx.readRow(target.row)?.value as BudgetLimit | undefined)?.scope.currency
      ?? (tx.readRow({ domain: 'budget.ledger', id: target.row.id })?.value as LedgerBalance | undefined)?.scope.currency;
    if (!currency || currency !== scope.currency) throw budgetConflict('budget.limit.currency');
  }
  const rule = scope.kind === 'accountCredits' ? { ...limit, creditsEnabled: limit.creditsEnabled ?? false } : limit;
  return budget.setLimit(tx, rule, decision);
}

export function executeAccountingLimit(writer: TransactionPort, command: AccountingRequest<'budget.setLimit'>,
  caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined, budget: Pick<BudgetPort, 'setLimit'>,
  accountUnits: AccountUnits) {
  const { limit, desktop } = command.params;
  const target = limitTarget(limit.scope);
  return settingsWrite(writer, command, caller, control, target, desktop ? 'desktop' : 'presence', (tx, decisionId) => {
    const decision = { decisionId, commandId: command.commandId, operation: command.method, targetId: target.targetId,
      targetVersion: command.expectedVersion };
    return { changes: accountingLimitChanges(tx, limit, decision, budget, accountUnits),
      result: { decisionId, version: command.expectedVersion + 1 } };
  });
}
