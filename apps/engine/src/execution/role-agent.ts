import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { readInheritedLegacyAgent } from '@rawdesk/command-runtime/organization-commands';
import type { AgentRef } from '@rawdesk/contracts/harness';
import type { RoleInput } from './role-input.js';
import { readExecutionScope, type ExecutionScope, type RoleAddress } from '@rawdesk/contracts/base';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import { inheritedBindingRef } from '@rawdesk/occupancy/accounts';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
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

// A supplied query scope is exact. Opening work may use a home appointment,
// but the work itself always keeps the scope from its mail or occurrence.
export function roleAgent(tx: TransactionReader, role: RoleAddress, scope?: ExecutionScope,
  legacy?: LegacyExecutionConfig, useHomeScope = false) {
  function at(selectionScope: ExecutionScope) {
    const result = scopedAgent(tx, role, selectionScope, legacy);
    const binding = 'binding' in result ? result.binding : undefined;
    const selection = binding?.selection ?? (result.source === 'legacy' ? result.selection : undefined);
    const registration = 'account' in result ? result.account.registration : undefined;
    const agent = result.source === 'unavailable' ? result.agent : registration
      ? { driverId: registration.driverId, execution: registration.execution }
      : result.source === 'legacy' ? { driverId: 'claude', execution: result.execution } : undefined;
    const version = binding?.version ?? ('version' in result ? result.version : 0);
    const inherited = 'inherited' in result || !!binding &&
      tx.readRow(inheritedBindingRef(role, selectionScope))?.value.bindingVersion === version;
    const provenance: RoundAppointment['provenance'] | undefined = inherited ? 'inherited' : result.source === 'legacy' ? 'legacy' : 'binding' in result ? 'explicit' : undefined;
    return { selectionScope, selection, agent, execution: agent?.execution, version, provenance, model: selection?.model, ...result };
  }
  const current = !scope && occupancyOf(tx, role, false).current;
  const work = scope ?? (current && current.sessionId && (current.scope || current.businessId)
    ? readExecutionScope(tx.world.worldId, current) : workScope(tx, {}, role));
  const selected = at(work);
  if (scope && !useHomeScope || selected.provenance === 'explicit' || selected.provenance === 'inherited') return selected;
  const home = organizationObject(tx, { kind: 'role', id: role.roleId })?.values.executionScope;
  if (!home || home.scope === work.scope && home.businessId === work.businessId) return selected;
  const appointed = at(readExecutionScope(tx.world.worldId, home));
  return appointed.provenance === undefined ? selected : appointed;
}

export interface RoundAppointment {
  scope: ExecutionScope;
  version: number;
  provenance: 'explicit' | 'inherited' | 'legacy';
  agent: AgentRef;
  accountRef: string;
}

export type AppointedRoleInput = RoleInput & { appointment?: RoundAppointment };

export function appointedInput(input: RoleInput, selected: ReturnType<typeof roleAgent> | undefined): AppointedRoleInput {
  if (!selected?.agent || !selected.selection || !selected.provenance) return input;
  return { ...input, appointment: { scope: selected.selectionScope, version: selected.version, provenance: selected.provenance,
    agent: selected.agent, accountRef: selected.selection.accountRef } };
}
