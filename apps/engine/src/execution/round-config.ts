import type { DatabaseSync } from 'node:sqlite';
import type { PricingHistory } from '@rawdesk/budget/prices';
import type { PriceLookup } from '@rawdesk/budget/settle';
import { pricingHandlers } from '@rawdesk/command-runtime/pricing-commands';
import { ledgerId } from '@rawdesk/budget/limits';
import { readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import type { AccountBudgetState } from '@rawdesk/budget/reserve';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { sameInstance } from '@rawdesk/command-runtime/session-caller';
import { workScope, type assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { executeAccountingLimit, type AccountingRequest } from '@rawdesk/command-runtime/pricing-ports';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import { readExecutionScope, type CompanyAddress, type InstanceAddress } from '@rawdesk/contracts/base';
import type { CompanyCommand } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { explicitProfile, resolveAccountConfig, readLegacyExecutionConfig as executionConfig, type LegacyExecutionConfig } from './account-config.js';

export { executionConfig };

export function settingsFor(execution: InstanceAddress, config: LegacyExecutionConfig, relationVersion: number, roleVersion: number) {
  return { execution, accountRef: config.accountRef, accountConfigVersion: config.accountConfigVersion,
    accountWindowIds: config.windows.map(w => w.windowId), model: config.model, driverVersion: config.driverVersion,
    relationVersion, settingsVersion: String(roleVersion), grantVersion: 0, ruleVersion: 0 };
}

function configuredPrices(config: LegacyExecutionConfig | undefined): PriceLookup {
  return (binding, currency, version) => {
    const table = config?.priceTable;
    if (config && table?.currency === currency && (!version || table.version === version) &&
      binding.accountRef === config.accountRef && binding.accountConfigVersion === config.accountConfigVersion) return table;
  };
}

function budgetHistory(db: DatabaseSync): PricingHistory {
  return function* (_tx, domain, consumptionId) {
    for (const row of db.prepare('SELECT value_json FROM current_rows WHERE domain=?').iterate(domain)) {
      const value = JSON.parse(String(row.value_json));
      if (!consumptionId || value.consumptionId === consumptionId || value.reading?.consumptionId === consumptionId || value.permit?.consumptionId === consumptionId) yield value;
    }
  };
}

export function budgetFor(config: LegacyExecutionConfig | undefined, db?: DatabaseSync) {
  return createBudgetPort(configuredPrices(config), undefined, db && budgetHistory(db));
}

export function companyPricing(db: DatabaseSync, root: string) {
  return pricingHandlers(budgetHistory(db), undefined, (...args) => configuredPrices(executionConfig(root))(...args));
}

export function assignmentSettings(options: Start, company: CompanyAddress): Parameters<typeof assignmentHandlers>[0]['settingsFor'] {
  return (tx, worker, deviceId) => {
    const root = options.endpoint.instanceRoot;
    const legacy = executionConfig(root);
    const seat = tx.readRow({ domain: 'occupancy.current', id: worker.parent.roleId })?.value;
    const scope = seat?.sessionId && (seat.scope || seat.businessId)
      ? readExecutionScope(company.companyId, seat) : workScope(tx, {}, worker.parent);
    const parent = resolveAccountConfig(tx, worker.parent, scope, legacy);
    const config = parent.source === 'explicit'
      ? sameInstance(parent.account.registration.execution, options.instance) && explicitProfile(root, parent.account, parent.binding.selection, legacy)
      : parent.source === 'legacy' || parent.source === 'missing' ? legacy : undefined;
    if (!config || deviceId !== options.instance.deviceId)
      throw Object.assign(new Error('Missing local execution configuration'), { code: 'INVALID_ARGUMENT', location: 'execution', retry: 'correctInput' });
    const organization = tx.readRow({ domain: 'organization.company', id: company.companyId })!;
    return { ...settingsFor(options.instance, config, organization.version, 1),
      ...(parent.source === 'explicit' && { selection: parent.binding.selection }) };
  };
}

export function budgetCommands(root: string, writer: TransactionPort, schedule: () => void, db: DatabaseSync): Record<string, CompanyCommand> {
  return {
    'budget.setLimit'(command, caller, registered) {
      const config = executionConfig(root);
      const receipt = executeAccountingLimit(writer, command as AccountingRequest<'budget.setLimit'>, caller, registered,
        budgetFor(config, db), (tx, id) => {
          const state = tx.readRow({ domain: 'occupancy.accountStatus', id })?.value as AccountBudgetState | undefined;
          const ledger = tx.readRow({ domain: 'budget.ledger', id: ledgerId({ kind: 'company', scopeId: tx.company.companyId }) })?.value.scope;
          const account = readRegisteredAccount(tx, id)?.account;
          const profile = account && explicitProfile(root, account, { accountRef: id }, config);
          return { companyCurrency: config?.currency ?? (ledger as { currency?: string } | undefined)?.currency ?? profile?.currency ?? 'USD', ...(state?.credits && { creditsCurrency: state.credits.currency }) };
        });
      if (!('error' in receipt)) setImmediate(schedule);
      return receipt;
    },
  };
}
