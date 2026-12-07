import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { readInheritedLegacyAgent } from '@rawdesk/command-runtime/organization-commands';
import { readExecutionScope, type ExecutionScope, type RoleAddress } from '@rawdesk/contracts/base';
import { organizationObject } from '@rawdesk/organization/relations';
import { canAppointRole } from '@rawdesk/organization/workers';
import { resolveAccountConfig, type LegacyExecutionConfig } from './account-config.js';

function scopedAgent(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope, legacy?: LegacyExecutionConfig) {
  const account = resolveAccountConfig(tx, role, scope, legacy);
  if ('binding' in account) return account;
  const selection = readInheritedLegacyAgent(tx, role, scope);
  if (!selection) return account;
  if (!legacy || selection.accountRef !== legacy.accountRef || selection.driverId !== 'claude' || !canAppointRole(tx, role))
    return { source: 'missing', inherited: true } as const;
  return { source: 'legacy', inherited: true, selection, version: 0,
    execution: { deviceId: role.deviceId, instanceId: role.instanceId }, config: { ...legacy, model: selection.model ?? legacy.model } } as const;
}

export function roleAgent(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope,
  legacy: LegacyExecutionConfig | undefined, useHomeScope = false) {
  const at = (selectionScope: ExecutionScope) => ({ ...scopedAgent(tx, role, selectionScope, legacy), selectionScope });
  const selected = at(scope);
  if (!useHomeScope || 'binding' in selected || 'inherited' in selected) return selected;
  const home = organizationObject(tx, { kind: 'role', id: role.roleId })?.values.executionScope;
  if (!home || home.scope === scope.scope && home.businessId === scope.businessId) return selected;
  // Work keeps its own budget, roots and grants even when the Agent is appointed at home.
  const appointed = at(readExecutionScope(tx.company.companyId, home));
  return appointed.source === 'missing' && !('inherited' in appointed)
    ? selected : appointed;
}
