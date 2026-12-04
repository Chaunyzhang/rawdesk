import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { limitTarget } from '@rawdesk/budget/limits';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import type { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { executeOwnerChange } from '@rawdesk/command-runtime/owner-authorize';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import type { CompanyAddress, InstanceAddress } from '@rawdesk/contracts/base';
import type { OwnerCommand } from '../runtime/owner-control.js';
import type { CompanyCommand } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import type { LegacyExecutionConfig } from './account-config.js';

export function executionConfig(root: string): LegacyExecutionConfig | undefined {
  try { return JSON.parse(readFileSync(join(root, 'execution.json'), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function settingsFor(execution: InstanceAddress, config: LegacyExecutionConfig, relationVersion: number, roleVersion: number) {
  return { execution, accountRef: config.accountRef, accountConfigVersion: config.accountConfigVersion,
    accountWindowIds: config.windows.map(w => w.windowId), model: config.model, driverVersion: config.driverVersion,
    relationVersion, settingsVersion: String(roleVersion), grantVersion: 0, ruleVersion: 0 };
}

export function budgetFor(config: LegacyExecutionConfig | undefined) {
  return createBudgetPort((binding, currency, version) => {
    const table = config?.priceTable;
    if (config && table?.currency === currency && (!version || table.version === version) &&
      binding.accountRef === config.accountRef && binding.accountConfigVersion === config.accountConfigVersion) return table;
  });
}

export function assignmentSettings(options: Start, company: CompanyAddress): Parameters<typeof assignmentHandlers>[0]['settingsFor'] {
  return (tx, _worker, deviceId) => {
    const config = executionConfig(options.endpoint.instanceRoot);
    if (!config || deviceId !== options.instance.deviceId)
      throw Object.assign(new Error('Missing local execution configuration'), { code: 'INVALID_ARGUMENT', location: 'execution', retry: 'correctInput' });
    const organization = tx.readRow({ domain: 'organization.company', id: company.companyId })!;
    return settingsFor(options.instance, config, organization.version, 1);
  };
}

export function budgetCommands(root: string, writer: TransactionPort, schedule: () => void): Record<string, CompanyCommand> {
  return {
    'budget.setLimit'(command, caller, registered) {
      const request = command as OwnerCommand<'budget.setLimit'>;
      const receipt = executeOwnerChange(writer, command, caller, registered, limitTarget(request.params.limit.scope),
        (tx, decision) => budgetFor(executionConfig(root)).setLimit(tx, request.params.limit, decision));
      if (!('error' in receipt)) setImmediate(schedule);
      return receipt;
    },
  };
}
