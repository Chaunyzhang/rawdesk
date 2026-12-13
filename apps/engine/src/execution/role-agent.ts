import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { AgentRef } from '@rawdesk/contracts/harness';
import type { RoleInput } from './role-input.js';
import { readExecutionScope, type ExecutionScope, type RoleAddress } from '@rawdesk/contracts/base';
import { inheritedBindingRef, seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { resolveAccountConfig } from './account-config.js';

export function roleAgent(tx: TransactionReader, role: RoleAddress, scope?: ExecutionScope, useHomeScope = false) {
  function at(selectionScope: ExecutionScope) {
    const result = resolveAccountConfig(tx, role, selectionScope);
    const binding = 'binding' in result ? result.binding : undefined;
    const selection = binding?.selection;
    const registration = 'account' in result ? result.account.registration : undefined;
    const agent = result.source === 'unavailable' ? result.agent : registration
      ? { driverId: registration.driverId, execution: registration.execution }
      : undefined;
    // An appointment can survive the loss of its login route. Its origin still
    // follows the version of the appointment, independently of availability.
    const version = result.source === 'unavailable' ? result.version : binding?.version ?? 0;
    const inherited = version > 0 &&
      tx.readRow(inheritedBindingRef(role, selectionScope))?.value.bindingVersion === version;
    const provenance: RoundAppointment['provenance'] | undefined = inherited ? 'inherited' : 'binding' in result ? 'explicit' : undefined;
    return { selectionScope, selection, agent, execution: agent?.execution, version, provenance, model: selection?.model,
      reasoningEffort: selection?.reasoningEffort, permissionMode: selection?.permissionMode, ...result };
  }
  const seatScope = scope ? seatExecutionScope(role, scope) : seatExecutionScope(tx, role);
  const selected = at(seatScope);
  if (scope && !useHomeScope || selected.provenance === 'explicit' || selected.provenance === 'inherited') {
    return selected;
  }
  const home = seatExecutionScope(tx, role);
  if (home.scope === seatScope.scope && (home.scope !== 'node' || seatScope.scope !== 'node' || home.scopeId === seatScope.scopeId)) {
    return selected;
  }
  const appointed = at(readExecutionScope(tx.world.worldId, home));
  return appointed.provenance === undefined ? selected : appointed;
}

export interface RoundAppointment {
  scope: ExecutionScope;
  version: number;
  provenance: 'explicit' | 'inherited';
  agent: AgentRef;
  accountRef: string;
}

export type AppointedRoleInput = RoleInput & { appointment?: RoundAppointment };

export function appointedInput(input: RoleInput, selected: ReturnType<typeof roleAgent> | undefined): AppointedRoleInput {
  if (!selected?.agent || !selected.selection || !selected.provenance) return input;
  return { ...input, appointment: { scope: selected.selectionScope, version: selected.version, provenance: selected.provenance,
    agent: selected.agent, accountRef: selected.selection.accountRef } };
}
