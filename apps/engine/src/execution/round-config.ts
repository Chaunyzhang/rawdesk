import type { ScopeGrant } from '@rawdesk/contracts/owner';
import { removeLeftoverCredentialValues } from './peer-grants.js';
import { remoteProfile, seatChange } from './peer-placement.js';
import { placementFailure } from '@rawdesk/command-runtime/occupancy-commands';
import type { DatabaseSync } from 'node:sqlite';
import type { PricingHistory } from '@rawdesk/budget/prices';
import { pricingHandlers } from '@rawdesk/command-runtime/pricing-commands';
import { ledgerId } from '@rawdesk/budget/limits';
import { checkSelection, inheritedBindingChange, readRegisteredAccount, seatExecutionScope, selectAccount } from '@rawdesk/occupancy/accounts';
import type { AccountBudgetState } from '@rawdesk/budget/reserve';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import type { CreatorAgent } from '@rawdesk/command-runtime/organization-commands';
import { sameInstance } from '@rawdesk/command-runtime/session-caller';
import { type assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { executeSettings } from '@rawdesk/command-runtime/owner-settings';
import { executeAccountingLimit, type AccountUnits, type AccountingRequest } from '@rawdesk/command-runtime/pricing-ports';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import { readExecutionScope, type WorldAddress, type InstanceAddress } from '@rawdesk/contracts/base';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { WorldCommand } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { explicitProfile, type ExecutionConfig } from './account-config.js';
import { roleAgent } from './role-agent.js';
import { loginModelFacts } from './agent-models.js';

export function creatorAgent(root?: string): CreatorAgent {
  const creator: CreatorAgent = (tx, role, scope) => {
    const agent = roleAgent(tx, role, scope, true);
    return agent.source === 'explicit' ? agent.selection : undefined;
  };
  // The world writer runs on this instance, so its world address names the local instance.
  return root === undefined ? creator : Object.assign(creator, { modelFacts: (tx: Parameters<CreatorAgent>[0], account: RegisteredAccount) =>
    loginModelFacts(root, tx.world, account) });
}

export function settingsFor(execution: InstanceAddress, config: ExecutionConfig & { reasoningEffort?: string; permissionMode?: string }, relationVersion: number, roleVersion: number) {
  return { execution, accountRef: config.accountRef, accountConfigVersion: config.accountConfigVersion,
    accountWindowIds: config.windows.map(w => w.windowId), model: config.model, driverVersion: config.driverVersion,
    ...(config.reasoningEffort && { reasoningEffort: config.reasoningEffort }),
    ...(config.permissionMode && { permissionMode: config.permissionMode }),
    relationVersion, settingsVersion: String(roleVersion), grantVersion: 0, ruleVersion: 0 };
}

function budgetHistory(db: DatabaseSync): PricingHistory {
  return function* (_tx, domain, consumptionId) {
    for (const row of db.prepare('SELECT value_json FROM current_rows WHERE domain=?').iterate(domain)) {
      const value = JSON.parse(String(row.value_json));
      if (!consumptionId || value.consumptionId === consumptionId || value.reading?.consumptionId === consumptionId || value.permit?.consumptionId === consumptionId) yield value;
    }
  };
}

export function budgetFor() {
  return createBudgetPort();
}

export function worldPricing(db: DatabaseSync, _root?: string) {
  return pricingHandlers(budgetHistory(db));
}

export function assignmentSettings(options: Start, world: WorldAddress, db?: DatabaseSync): Parameters<typeof assignmentHandlers>[0]['settingsFor'] {
  return (tx, worker, deviceId, request, creator) => {
    const root = options.endpoint.instanceRoot;
    const role = creator?.role ?? worker.initiatorRole;
    const scope = seatExecutionScope(tx, role);
    const params = request?.params;
    const qualified = params && 'instanceId' in params ? params : undefined;
    // Remote placement resolves its Agent on the execution device. Reading a
    // local launch profile here would make an unrelated local error block it.
    const remote = qualified && !sameInstance(qualified, options.instance);
    const parent = roleAgent(tx, role, scope, true);
    const inherited = parent.selection;
    const requested = qualified?.selection ?? inherited;
    const registered = requested && readRegisteredAccount(tx, requested.accountRef);
    // A named login is checked for registration first, as on the other entries, then its selection.
    if (request && qualified?.selection && !registered) return placementFailure(request.commandId, 'NOT_FOUND', 'params.selection.accountRef');
    const driverId = registered?.account.registration.driverId ?? (requested?.accountRef === inherited?.accountRef ? inherited?.driverId : undefined);
    if (request && qualified?.selection?.driverId && driverId && qualified.selection.driverId !== driverId)
      return placementFailure(request.commandId, 'INVALID_ARGUMENT', 'params.selection.driverId');
    const merged = requested && selectAccount({ ...requested, ...(driverId && { driverId }) },
      inherited?.accountRef === requested.accountRef ? inherited : undefined);
    // Only a selection the request names is checked. The creator's own selection was checked when it was made.
    const checked = request && merged && qualified?.selection
      ? checkSelection(merged, registered ? loginModelFacts(root, options.instance, registered.account) : undefined) : merged;
    // A failed check means the request named the selection, so the request is present.
    if (checked && 'invalid' in checked) return placementFailure(request!.commandId, 'INVALID_ARGUMENT', 'params.selection.' + checked.invalid, checked.hint);
    const selection = checked;
    const inheritedRows = inherited && !qualified?.selection && registered ? [inheritedBindingChange(worker.role,
      readExecutionScope(world.worldId, worker))] : [];
    if (registered?.suspectedIdentitySourceRef && request) return placementFailure(request.commandId, 'EFFECT_UNKNOWN', 'account.identity');
    if (request && remote) {
      if (!selection) return placementFailure(request.commandId, 'INVALID_ARGUMENT', 'params.selection');
      const profile = remoteProfile(db, tx, worker.initiatorRole, request.commandId, { deviceId, instanceId: qualified.instanceId },
        selection, registered?.account, qualified.workspace);
      if ('error' in profile) return profile;
      const { execution, workspace, accountWindowIds, accountRef, accountConfigVersion, model, driverVersion, reasoningEffort, permissionMode } = profile;
      return { execution, accountWindowIds, accountRef, accountConfigVersion, model, driverVersion, ...(reasoningEffort && { reasoningEffort }), ...(permissionMode && { permissionMode }), selection,
        relationVersion: tx.readRow({ domain: 'organization.world', id: world.worldId })!.version,
        settingsVersion: '1', grantVersion: 0, ruleVersion: 0, changes: { rows: [...seatChange(tx, worker.role, 1, execution, workspace).rows, ...inheritedRows] } };
    }
    if (request && qualified?.workspace && qualified.workspace.ownerDeviceId !== deviceId)
      return placementFailure(request.commandId, 'PEER_IDENTITY_MISMATCH', 'params.workspace');
    if (request && qualified?.selection && registered && !sameInstance(registered.account.registration.execution, options.instance))
      return placementFailure(request.commandId, 'PEER_IDENTITY_MISMATCH', 'params.selection.accountRef');
    const config = qualified?.selection && registered && selection ? explicitProfile(root, registered.account, selection) : parent.source === 'explicit'
      ? sameInstance(parent.account.registration.execution, options.instance) && explicitProfile(root, parent.account, parent.binding.selection) : undefined;
    if (!config || deviceId !== options.instance.deviceId)
      throw Object.assign(new Error('Missing local execution configuration'), { code: 'INVALID_ARGUMENT', location: 'execution', retry: 'correctInput' });
    const organization = tx.readRow({ domain: 'organization.world', id: world.worldId })!;
    return { ...settingsFor(options.instance, config, organization.version, 1),
      changes: { rows: [...(qualified?.workspace ? seatChange(tx, worker.role, 1, options.instance, qualified.workspace).rows : []), ...inheritedRows] },
      ...(selection && { selection }) };
  };
}

// Grants of a credential that are on, read on the writer's connection inside the settings transaction.
function credentialGrants(db: DatabaseSync) {
  const select = db.prepare(`SELECT value_json FROM current_rows WHERE domain='privacy.grant'
    AND value_json->>'$.credentialRef'=? AND value_json->>'$.granted'=1`);
  return (_tx: unknown, credentialRef: string) => select.all(credentialRef).map(row => JSON.parse(String(row.value_json)) as ScopeGrant);
}

export function budgetCommands(root: string, writer: TransactionPort, schedule: () => void, db: DatabaseSync,
  decisionsChanged: () => void): Record<string, WorldCommand> {
  function services() {
    const units: AccountUnits = (tx, id) => {
      const state = tx.readRow({ domain: 'occupancy.accountStatus', id })?.value as AccountBudgetState | undefined;
      const ledger = tx.readRow({ domain: 'budget.ledger', id: ledgerId({ kind: 'world', scopeId: tx.world.worldId }) })?.value.scope;
      const account = readRegisteredAccount(tx, id)?.account;
      const profile = account && explicitProfile(root, account, { accountRef: id });
      return { worldCurrency: (ledger as { currency?: string } | undefined)?.currency ?? profile?.currency ?? 'USD',
        ...(state?.credits && { creditsCurrency: state.credits.currency }) };
    };
    return [budgetFor(), units] as const;
  }
  return {
    'budget.setLimit'(command, caller, registered) {
      const receipt = executeAccountingLimit(writer, command as AccountingRequest<'budget.setLimit'>, caller, registered, ...services());
      if (!('error' in receipt)) setImmediate(schedule);
      return receipt;
    },
    'owner.applySettings'(wire, caller, registered) {
      const command = wire as Parameters<typeof executeSettings>[1];
      const receipt = executeSettings(writer, command, caller, registered, ...services(), credentialGrants(db));
      if (!('error' in receipt)) {
        if (command.params.changes.some(item => item.method === 'budget.setLimit')) setImmediate(schedule);
        if (command.params.changes.some(item => item.method === 'privacy.setGrant' || item.method === 'privacy.setCredential' ||
          item.method === 'approvals.setRules')) decisionsChanged();
        if (command.params.changes.some(item => item.method === 'privacy.setCredential'))
          setImmediate(() => removeLeftoverCredentialValues(db, command.target));
      }
      return receipt;
    },
  };
}
