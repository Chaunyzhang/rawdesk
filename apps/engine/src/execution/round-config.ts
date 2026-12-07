import { remoteProfile, seatChange } from './peer-placement.js';
import { placementFailure } from '@rawdesk/command-runtime/occupancy-commands';
import type { DatabaseSync } from 'node:sqlite';
import type { PricingHistory } from '@rawdesk/budget/prices';
import type { PriceLookup } from '@rawdesk/budget/settle';
import { pricingHandlers } from '@rawdesk/command-runtime/pricing-commands';
import { ledgerId } from '@rawdesk/budget/limits';
import { readRegisteredAccount, selectAccount } from '@rawdesk/occupancy/accounts';
import type { AccountBudgetState } from '@rawdesk/budget/reserve';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import type { CreatorAgent } from '@rawdesk/command-runtime/organization-commands';
import { sameInstance } from '@rawdesk/command-runtime/session-caller';
import { workScope, type assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { executeSettings } from '@rawdesk/command-runtime/owner-settings';
import { executeAccountingLimit, type AccountUnits, type AccountingRequest } from '@rawdesk/command-runtime/pricing-ports';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import { readExecutionScope, type CompanyAddress, type InstanceAddress } from '@rawdesk/contracts/base';
import type { CompanyCommand } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { explicitProfile, readLegacyExecutionConfig as executionConfig, type LegacyExecutionConfig } from './account-config.js';
import { roleAgent } from './role-agent.js';

export { executionConfig };

export function creatorAgent(root: string): CreatorAgent {
  return (tx, role, scope) => {
    const agent = roleAgent(tx, role, scope, executionConfig(root), true);
    return agent.source === 'legacy' ? agent.selection : agent.source === 'explicit' ? agent.binding.selection : undefined;
  };
}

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

export function assignmentSettings(options: Start, company: CompanyAddress, db?: DatabaseSync): Parameters<typeof assignmentHandlers>[0]['settingsFor'] {
  return (tx, worker, deviceId, request, creator) => {
    const root = options.endpoint.instanceRoot;
    const role = creator?.role ?? worker.parent;
    const seat = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value;
    const scope = creator ? readExecutionScope(company.companyId, creator) : seat?.sessionId && (seat.scope || seat.businessId)
      ? readExecutionScope(company.companyId, seat) : workScope(tx, {}, role);
    const params = request?.params;
    const qualified = params && 'instanceId' in params ? params : undefined;
    // Remote placement resolves its Agent on the execution device. Reading a
    // local launch profile here would make an unrelated local error block it.
    const remote = qualified && !sameInstance(qualified, options.instance);
    const legacy = remote ? undefined : executionConfig(root);
    const parent = roleAgent(tx, role, scope, legacy, true);
    const inherited = parent.source === 'legacy' ? parent.selection : parent.source === 'missing' ? undefined : parent.binding.selection;
    const requested = qualified?.selection ?? inherited;
    const registered = requested && readRegisteredAccount(tx, requested.accountRef);
    const driverId = registered?.account.registration.driverId ?? (requested?.accountRef === inherited?.accountRef ? inherited?.driverId : undefined);
    if (request && qualified?.selection?.driverId && driverId && qualified.selection.driverId !== driverId)
      return placementFailure(request.commandId, 'INVALID_ARGUMENT', 'params.selection.driverId');
    const selection = requested && selectAccount({ ...requested, ...(driverId && { driverId }) },
      inherited?.accountRef === requested.accountRef ? inherited : undefined);
    if (registered?.suspectedIdentitySourceRef && request) return placementFailure(request.commandId, 'EFFECT_UNKNOWN', 'account.identity');
    if (request && remote) {
      if (!selection) return placementFailure(request.commandId, 'INVALID_ARGUMENT', 'params.selection');
      const profile = remoteProfile(db, tx, worker.parent, request.commandId, { deviceId, instanceId: qualified.instanceId },
        selection, registered?.account, qualified.workspace);
      if ('error' in profile) return profile;
      const { execution, workspace, accountWindowIds, accountRef, accountConfigVersion, model, driverVersion } = profile;
      return { execution, accountWindowIds, accountRef, accountConfigVersion, model, driverVersion, selection,
        relationVersion: tx.readRow({ domain: 'organization.company', id: company.companyId })!.version,
        settingsVersion: '1', grantVersion: 0, ruleVersion: 0, changes: seatChange(tx, worker.role, 1, execution, workspace) };
    }
    if (request && qualified?.workspace && qualified.workspace.ownerDeviceId !== deviceId)
      return placementFailure(request.commandId, 'PEER_IDENTITY_MISMATCH', 'params.workspace');
    const useLegacy = parent.source === 'legacy' && selection?.accountRef === parent.selection.accountRef;
    if (request && useLegacy && qualified?.selection?.model === null)
      return placementFailure(request.commandId, 'INVALID_ARGUMENT', 'params.selection.model');
    if (request && qualified?.selection && !useLegacy) {
      if (!registered) return placementFailure(request.commandId, 'NOT_FOUND', 'params.selection.accountRef');
      if (!sameInstance(registered.account.registration.execution, options.instance))
        return placementFailure(request.commandId, 'PEER_IDENTITY_MISMATCH', 'params.selection.accountRef');
    }
    const config = qualified?.selection && registered && selection ? explicitProfile(root, registered.account, selection, legacy) : parent.source === 'explicit'
      ? sameInstance(parent.account.registration.execution, options.instance) && explicitProfile(root, parent.account, parent.binding.selection, legacy)
      : useLegacy ? { ...parent.config, model: selection?.model ?? parent.config.model }
      : !creator && !requested && parent.source === 'missing' ? legacy : undefined;
    if (!config || deviceId !== options.instance.deviceId)
      throw Object.assign(new Error('Missing local execution configuration'), { code: 'INVALID_ARGUMENT', location: 'execution', retry: 'correctInput' });
    const organization = tx.readRow({ domain: 'organization.company', id: company.companyId })!;
    return { ...settingsFor(options.instance, config, organization.version, 1),
      ...(qualified?.workspace && { changes: seatChange(tx, worker.role, 1, options.instance, qualified.workspace) }),
      ...(selection && { selection }) };
  };
}

export function budgetCommands(root: string, writer: TransactionPort, schedule: () => void, db: DatabaseSync,
  decisionsChanged: () => void): Record<string, CompanyCommand> {
  function services() {
    const config = executionConfig(root);
    const units: AccountUnits = (tx, id) => {
      const state = tx.readRow({ domain: 'occupancy.accountStatus', id })?.value as AccountBudgetState | undefined;
      const ledger = tx.readRow({ domain: 'budget.ledger', id: ledgerId({ kind: 'company', scopeId: tx.company.companyId }) })?.value.scope;
      const account = readRegisteredAccount(tx, id)?.account;
      const profile = account && explicitProfile(root, account, { accountRef: id }, config);
      return { companyCurrency: config?.currency ?? (ledger as { currency?: string } | undefined)?.currency ?? profile?.currency ?? 'USD',
        ...(state?.credits && { creditsCurrency: state.credits.currency }) };
    };
    return [budgetFor(config, db), units] as const;
  }
  return {
    'budget.setLimit'(command, caller, registered) {
      const receipt = executeAccountingLimit(writer, command as AccountingRequest<'budget.setLimit', 'wire'>, caller, registered, ...services());
      if (!('error' in receipt)) setImmediate(schedule);
      return receipt;
    },
    'owner.applySettings'(wire, caller, registered) {
      const command = wire as Parameters<typeof executeSettings>[1];
      const receipt = executeSettings(writer, command, caller, registered, ...services());
      if (!('error' in receipt)) {
        if (command.params.changes.some(item => item.method === 'budget.setLimit')) setImmediate(schedule);
        if (command.params.changes.some(item => item.method === 'privacy.setGrant' || item.method === 'approvals.setRules')) decisionsChanged();
      }
      return receipt;
    },
  };
}
