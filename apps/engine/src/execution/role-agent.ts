import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { AgentRef } from '@rawdesk/contracts/harness';
import type { RoleInput } from './role-input.js';
import { readExecutionScope, type ExecutionScope, type RoleAddress } from '@rawdesk/contracts/base';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import { inheritedBindingRef } from '@rawdesk/occupancy/accounts';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { organizationObject } from '@rawdesk/organization/relations';
import { resolveAccountConfig } from './account-config.js';

// A supplied query scope is exact. Opening work may use a home appointment,
// but the work itself always keeps the scope from its mail or occurrence.
export function roleAgent(tx: TransactionReader, role: RoleAddress, scope?: ExecutionScope, useHomeScope = false) {
  if (scope && role.roleId === 'raw') {
    scope = { scope: 'world', worldId: role.worldId };
  }
  function at(selectionScope: ExecutionScope) {
    const result = resolveAccountConfig(tx, role, selectionScope);
    const binding = 'binding' in result ? result.binding : undefined;
    const selection = binding?.selection;
    const registration = 'account' in result ? result.account.registration : undefined;
    const agent = result.source === 'unavailable' ? result.agent : registration
      ? { driverId: registration.driverId, execution: registration.execution }
      : undefined;
    const version = binding?.version ?? 0;
    const inherited = !!binding &&
      tx.readRow(inheritedBindingRef(role, selectionScope))?.value.bindingVersion === version;
    const provenance: RoundAppointment['provenance'] | undefined = inherited ? 'inherited' : 'binding' in result ? 'explicit' : undefined;
    return { selectionScope, selection, agent, execution: agent?.execution, version, provenance, model: selection?.model,
      reasoningEffort: selection?.reasoningEffort, permissionMode: selection?.permissionMode, ...result };
  }
  const current = !scope && occupancyOf(tx, role, false).current;
  const work = scope ?? (current && current.sessionId && current.scope
    ? readExecutionScope(tx.world.worldId, current) : workScope(tx, {}, role));
  const selected = at(work);
  if (scope && !useHomeScope || selected.provenance === 'explicit' || selected.provenance === 'inherited') {
    return selected;
  }
  const home = organizationObject(tx, { kind: 'role', id: role.roleId })?.values.executionScope;
  if (!home || home.scope === work.scope && (home.scope !== 'node' || work.scope !== 'node' || home.scopeId === work.scopeId)) {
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
