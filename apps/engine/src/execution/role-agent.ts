import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { AgentRef, HarnessSelection } from '@rawdesk/contracts/harness';
import type { RoleInput } from './role-input.js';
import { readExecutionScope, type ExecutionScope, type InstanceAddress, type RoleAddress } from '@rawdesk/contracts/base';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import { inheritedBindingRef } from '@rawdesk/occupancy/accounts';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { organizationObject } from '@rawdesk/organization/relations';
import { resolveAccountConfig, type LegacyExecutionConfig } from './account-config.js';

// Retain the legacy variant solely in the type union until F05 in-flight callers (schedule.ts, account-recovery.ts) drop it.
type LegacyRoleSelection = {
  source: 'legacy'; inherited?: true; selection: HarnessSelection; version: 0;
  execution: InstanceAddress; config: LegacyExecutionConfig; binding?: undefined;
  agent: AgentRef; provenance: RoundAppointment['provenance']; selectionScope: ExecutionScope; model?: string;
};

// A supplied query scope is exact. Opening work may use a home appointment,
// but the work itself always keeps the scope from its mail or occurrence.
export function roleAgent(tx: TransactionReader, role: RoleAddress, scope?: ExecutionScope,
  _legacy?: LegacyExecutionConfig, useHomeScope = false) {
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
    return { selectionScope, selection, agent, execution: agent?.execution, version, provenance, model: selection?.model, ...result };
  }
  const current = !scope && occupancyOf(tx, role, false).current;
  const work = scope ?? (current && current.sessionId && (current.scope || current.businessId)
    ? readExecutionScope(tx.world.worldId, current) : workScope(tx, {}, role));
  const selected = at(work);
  if (scope && !useHomeScope || selected.provenance === 'explicit' || selected.provenance === 'inherited') {
    return selected as typeof selected | LegacyRoleSelection;
  }
  const home = organizationObject(tx, { kind: 'role', id: role.roleId })?.values.executionScope;
  if (!home || home.scope === work.scope && home.businessId === work.businessId) {
    return selected as typeof selected | LegacyRoleSelection;
  }
  const appointed = at(readExecutionScope(tx.world.worldId, home));
  return (appointed.provenance === undefined ? selected : appointed) as typeof selected | LegacyRoleSelection;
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
