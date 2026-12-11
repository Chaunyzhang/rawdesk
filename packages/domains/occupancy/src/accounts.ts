import { createHash } from 'node:crypto';
import { readExecutionScope, type ExecutionScope, type RoleAddress } from '@rawdesk/contracts/base';
import type { AccountBinding, AccountRegistration, AgentBinding, AgentModelTable, AgentRef, HarnessSelection, RegisteredAccount } from '@rawdesk/contracts/harness';

type AccountReader = {
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
};

export type SeatScopeReader = AccountReader & { world?: { worldId: string } };

// Supplied by the trusted execution side from an official observation.
export interface AccountIdentityEvidence {
  sourceRef: string;
  registration: Omit<AccountRegistration, 'identityEvidenceRef'>;
  subjectId: string;
}

type Identity = { key: string; sourceRef: string };
type Configuration = { accountRef: string; identity?: Identity; suspected?: Identity };

function digest(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function executionKey({ execution, driverId, authMode }: AccountRegistration) {
  return [execution.deviceId, execution.instanceId, driverId, authMode];
}

function configurationRef(registration: AccountRegistration) {
  return { domain: 'occupancy.accountConfig', id: digest([...executionKey(registration), registration.configRef]) };
}

const accountRow = (id: string) => ({ domain: 'occupancy.account', id });
const identityRef = (id: string) => ({ domain: 'occupancy.accountIdentity', id });

function rowChange(ref: { domain: string; id: string }, expectedVersion: number, value: Record<string, unknown>) {
  return { ref, expectedVersion, next: { version: expectedVersion + 1, value } };
}

export function readRegisteredAccount(tx: AccountReader, accountRef: string) {
  const account = tx.readRow(accountRow(accountRef))?.value as RegisteredAccount | undefined;
  if (!account) return;
  const link = tx.readRow(configurationRef(account.registration))?.value as Configuration | undefined;
  return { account, ...(link?.suspected && { suspectedIdentitySourceRef: link.suspected.sourceRef }) };
}

export function registerAccount(tx: AccountReader, registration: AccountRegistration, evidence?: AccountIdentityEvidence) {
  // An opaque reference supplied by the command is insufficient to link accounts.
  const { identityEvidenceRef, execution, driverId, configRef, authMode } = registration;
  const ref = configurationRef(registration);
  const identity = evidence?.subjectId && evidence.sourceRef === identityEvidenceRef &&
    configurationRef(evidence.registration).id === ref.id
    ? { key: digest([...executionKey(registration), evidence.subjectId]), sourceRef: evidence.sourceRef }
    : undefined;
  const row = tx.readRow(ref);
  const link = row?.value as Configuration | undefined;
  const rows: ReturnType<typeof rowChange>[] = [];

  if (link?.identity && identity && identity.key !== link.identity.key) {
    if (link.suspected?.sourceRef !== identity.sourceRef) {
      rows.push(rowChange(ref, row!.version, { ...link, suspected: identity }));
    }
    return { result: readRegisteredAccount(tx, link.accountRef)!.account, changes: { rows }, pending: true };
  }
  const verifiedAlias = identity && tx.readRow(identityRef(identity.key))?.value.accountRef as string | undefined;
  const ownRef = 'account-' + ref.id;
  const accountRef = verifiedAlias ?? link?.accountRef ?? ownRef;
  const existing = readRegisteredAccount(tx, accountRef);
  const account = existing?.account;
  // A later verified match can clear a suspected change without switching accounts.
  if (!link || (identity && (!link.identity || link.suspected || link.accountRef !== accountRef))) {
    const confirmed = link?.identity ?? identity;
    rows.push(rowChange(ref, row?.version ?? 0, { accountRef, ...(confirmed && { identity: confirmed }) }));
  }
  if (identity && !verifiedAlias) {
    rows.push(rowChange(identityRef(identity.key), 0, { accountRef }));
  }

  // Later registrations can resolve through a verified alias. Previously
  // issued references still resolve to their original configurations.
  if (account && (!identity || account.registration.identityEvidenceRef || accountRef !== ownRef)) {
    const resolvingHold = accountRef === ownRef && identity && link?.suspected;
    const pending = !!(link?.suspected && !identity || existing.suspectedIdentitySourceRef && !resolvingHold);
    return { result: account, changes: { rows }, pending };
  }
  const result: RegisteredAccount = { accountRef, version: (account?.version ?? 0) + 1,
    registration: { execution: { deviceId: execution.deviceId, instanceId: execution.instanceId }, driverId, configRef, authMode,
      ...(identity && { identityEvidenceRef: identity.sourceRef }) } };
  rows.push(rowChange(accountRow(accountRef), account?.version ?? 0, result));
  return { result, changes: { rows }, pending: false };
}

function scopeFromFields(worldId: string, fields: unknown): ExecutionScope | undefined {
  if (!fields || typeof fields !== 'object') return undefined;
  const rec = fields as { scope?: unknown; worldId?: unknown; scopeId?: unknown };
  if (rec.scope !== 'world' && rec.scope !== 'node') return undefined;
  try {
    return readExecutionScope(worldId, rec as Parameters<typeof readExecutionScope>[1]);
  } catch {
    return undefined;
  }
}

/**
 * Single authoritative resolver for a seat's execution scope:
 * - `raw` always executes on the world scope;
 * - an organizational role executes on its `executionScope` node (or world);
 * - a temporary worker executes on the scope recorded on `organization.worker`;
 * - falls back to `occupancy.current` only when neither org nor worker row records a scope.
 */
export function seatExecutionScope(tx: SeatScopeReader, role: RoleAddress): ExecutionScope;
export function seatExecutionScope(role: RoleAddress, scope: ExecutionScope): ExecutionScope;
export function seatExecutionScope(role: RoleAddress, scope: AccountBinding['scope']): AccountBinding['scope'];
export function seatExecutionScope(
  txOrRole: SeatScopeReader | RoleAddress,
  roleOrScope: RoleAddress | AccountBinding['scope'],
): ExecutionScope | AccountBinding['scope'] {
  if (!('readRow' in txOrRole)) {
    const role = txOrRole;
    const scope = roleOrScope as AccountBinding['scope'];
    // Built-in `raw` owns the whole world seat; any caller-supplied node scope stays normalized to world.
    return role.roleId === 'raw' ? { scope: 'world', worldId: role.worldId } : scope;
  }
  const tx = txOrRole;
  const role = roleOrScope as RoleAddress;
  const worldId = tx.world?.worldId ?? role.worldId;
  if (role.roleId === 'raw' || (tx.world && role.worldId !== tx.world.worldId)) return { scope: 'world', worldId: role.worldId };

  const seat = tx.readRow({ domain: 'organization.role', id: role.roleId })?.value;
  const orgValues = seat?.organization && typeof seat.organization === 'object'
    ? (seat.organization as { values?: { executionScope?: unknown } }).values
    : undefined;
  const fromSeat = scopeFromFields(worldId, orgValues?.executionScope) ?? scopeFromFields(worldId, seat);
  if (fromSeat) return fromSeat;

  const worker = tx.readRow({ domain: 'organization.worker', id: role.roleId })?.value;
  const fromWorker = scopeFromFields(worldId, worker);
  if (fromWorker) return fromWorker;

  const current = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value;
  const fromCurrent = scopeFromFields(worldId, current);
  if (fromCurrent) return fromCurrent;

  return { scope: 'world', worldId: role.worldId };
}

export function accountBindingRef(role: RoleAddress, scope: AccountBinding['scope']) {
  return { domain: 'occupancy.accountBinding', id: JSON.stringify([role.roleId, scope.scope, scope.scope === 'node' ? scope.scopeId : null]) };
}

export function sameAgent(a: AgentRef, b: AgentRef) {
  return a.driverId === b.driverId && a.execution.deviceId === b.execution.deviceId && a.execution.instanceId === b.execution.instanceId;
}

export function agentBindingRef(role: RoleAddress, scope: AccountBinding['scope']) {
  return { domain: 'occupancy.agentBinding', id: accountBindingRef(role, scope).id };
}

export function readAgentBinding(tx: AccountReader, role: RoleAddress, scope: AccountBinding['scope']) {
  return tx.readRow(agentBindingRef(role, scope))?.value as AgentBinding | undefined;
}

export function readAppointmentBinding(tx: AccountReader, role: RoleAddress, scope: AccountBinding['scope']) {
  const ref = accountBindingRef(role, scope);
  const appointed = readAgentBinding(tx, role, scope);
  if (!appointed) return { appointed, binding: tx.readRow(ref)?.value as AccountBinding | undefined };
  const { agent: { execution, driverId }, model, reasoningEffort, permissionMode, ...placement } = appointed;
  const id = JSON.stringify([execution.deviceId, execution.instanceId, driverId, ref.id]);
  const route = tx.readRow({ domain: 'occupancy.agentLoginRoute', id });
  const loginRef = route?.version === appointed.version ? route.value.loginRef : undefined;
  const binding: AccountBinding | undefined = typeof loginRef === 'string' ? { ...placement,
    selection: { accountRef: loginRef, driverId, ...(model !== undefined && { model }),
      ...(reasoningEffort !== undefined && { reasoningEffort }), ...(permissionMode !== undefined && { permissionMode }) } } : undefined;
  return { appointed, binding };
}

export function readAccountBinding(tx: AccountReader, role: RoleAddress, scope: AccountBinding['scope']) {
  return readAppointmentBinding(tx, role, scope).binding;
}

// Creation and a later explicit reappointment can choose the very same login.
// Keep the creation provenance outside the binding that previous releases read.
export const inheritedBindingRef = (role: RoleAddress, scope: AccountBinding['scope']) =>
  ({ domain: 'organization.inheritedAgent', id: accountBindingRef(role, scope).id });

export function inheritedBindingChange(role: RoleAddress, scope: AccountBinding['scope']) {
  return rowChange(inheritedBindingRef(role, scope), 0, { bindingVersion: 1 });
}

// The first idle binding and Task-25's placement publication use the same
// conditional write. A pending handoff receipt is never the effective binding.
export function accountBindingChange(binding: AccountBinding) {
  const { handoffId: _handoffId, ...rawEffective } = binding;
  const effective = { ...rawEffective, scope: seatExecutionScope(rawEffective.role, rawEffective.scope) };
  return { rows: [rowChange(accountBindingRef(effective.role, effective.scope), effective.version - 1, effective)] };
}

// Clean up stale binding, agent projection, login route, and inheritance marker rows when a role leaves a scope.
export function deleteScopeBindingChanges(tx: AccountReader, role: RoleAddress, scope: AccountBinding['scope']) {
  const ref = accountBindingRef(role, scope);
  const agentRef = agentBindingRef(role, scope);
  const inheritedRef = inheritedBindingRef(role, scope);
  const bindingRow = tx.readRow(ref);
  const agentRow = tx.readRow(agentRef);
  const inheritedRow = tx.readRow(inheritedRef);
  const appointed = agentRow?.value as AgentBinding | undefined;
  const binding = bindingRow?.value as AccountBinding | undefined;
  const account = binding?.selection.accountRef ? readRegisteredAccount(tx, binding.selection.accountRef)?.account : undefined;
  const routeIds = new Set<string>();
  const addRoute = (execution?: AgentRef['execution'], driverId?: string) => {
    if (execution && driverId) routeIds.add(JSON.stringify([execution.deviceId, execution.instanceId, driverId, ref.id]));
  };
  addRoute(appointed?.agent.execution, appointed?.agent.driverId);
  addRoute(account?.registration.execution, account?.registration.driverId ?? binding?.selection.driverId);
  const deletes: { ref: { domain: string; id: string }; expectedVersion: number }[] = [];
  for (const [candidateRef, candidateRow] of [[ref, bindingRow], [agentRef, agentRow], [inheritedRef, inheritedRow]] as const) {
    if (candidateRow) deletes.push({ ref: candidateRef, expectedVersion: candidateRow.version });
  }
  for (const id of routeIds) {
    const routeRef = { domain: 'occupancy.agentLoginRoute', id };
    const routeRow = tx.readRow(routeRef);
    if (routeRow) deletes.push({ ref: routeRef, expectedVersion: routeRow.version });
  }
  return { deletes };
}

// An omitted model, effort or permission mode keeps the previous one for the same Agent and is cleared for another.
export function selectAccount(selection: HarnessSelection, previous?: HarnessSelection): HarnessSelection {
  const { model: requested, reasoningEffort: effort, permissionMode: mode, ...rest } = selection;
  const compatible = !previous?.driverId || !rest.driverId || previous.driverId === rest.driverId;
  const model = requested === undefined && compatible ? previous?.model : requested;
  const reasoningEffort = effort === undefined && compatible ? previous?.reasoningEffort : effort;
  const permissionMode = mode === undefined && compatible ? previous?.permissionMode : mode;
  return { ...rest, ...(model !== undefined && { model }), ...(reasoningEffort !== undefined && { reasoningEffort }),
    ...(permissionMode !== undefined && { permissionMode }) };
}

// What the engine knows about one login's models: the list its Agent reported, and the model it
// launches when the selection names none. A null model leaves the choice to the vendor: the list's default row.
export type ModelFacts = { table?: AgentModelTable; omitted?: string };

// Applied to the merged selection at every entry that chooses a role's Agent. A model the list knows,
// by its ID or an alias, is stored as its exact ID. An effort is refused only when it cannot take effect:
// agy carries the effort in its model ID and takes no effort parameter, and a listed model takes only
// its listed efforts. A model the list does not know, and a null effort, are accepted.
// A permission mode must be one the Agent's list names, when there is a list; agy requires an observed list.
export function checkSelection(selection: HarnessSelection, facts?: ModelFacts):
  HarnessSelection | { invalid: 'reasoningEffort' | 'permissionMode'; hint?: string } {
  const rows = facts?.table?.state === 'listed' ? facts.table.models : [];
  const find = (name: string) => rows.find(row => row.model === name || row.aliases?.includes(name));
  const listed = typeof selection.model === 'string' ? find(selection.model) : undefined;
  const { reasoningEffort } = selection;
  if (typeof reasoningEffort === 'string') {
    if (selection.driverId === 'agy') return { invalid: 'reasoningEffort' };
    const launched = selection.model === null ? undefined : selection.model ?? facts?.omitted;
    const row = launched === undefined ? rows.find(model => model.isDefault) : find(launched);
    if (row && !row.efforts.includes(reasoningEffort)) return { invalid: 'reasoningEffort' };
  }
  const modes = facts?.table?.state === 'listed' ? facts.table.permissionModes : undefined;
  if (typeof selection.permissionMode === 'string') {
    if (selection.driverId === 'agy' && !modes?.length)
      return { invalid: 'permissionMode', hint: '先让这个 Agent 开一次会话，取得可用权限模式后再选。' };
    if (modes?.length && !modes.some(row => row.mode === selection.permissionMode))
      return { invalid: 'permissionMode' };
  }
  return listed ? { ...selection, model: listed.model } : selection;
}
