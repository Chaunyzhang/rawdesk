import { createHash } from 'node:crypto';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { AccountBinding, AccountRegistration, AgentBinding, AgentRef, HarnessSelection, RegisteredAccount } from '@rawdesk/contracts/harness';

type AccountReader = {
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
};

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

export function registerAccount(tx: AccountReader, registration: AccountRegistration, evidence?: AccountIdentityEvidence,
  legacyLoginRef?: string) {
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
  // Retain explicit legacy accountRef only while frozen field regression U17 pins handwritten Stage-1 profiles.
  const ownRef = legacyLoginRef ?? 'account-' + ref.id;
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

export function accountBindingRef(role: RoleAddress, scope: AccountBinding['scope']) {
  return { domain: 'occupancy.accountBinding', id: JSON.stringify([role.roleId, scope.scope, scope.businessId ?? null]) };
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
  const { agent: { execution, driverId }, model, ...placement } = appointed;
  const id = JSON.stringify([execution.deviceId, execution.instanceId, driverId, ref.id]);
  const route = tx.readRow({ domain: 'occupancy.agentLoginRoute', id });
  const loginRef = route?.version === appointed.version ? route.value.loginRef : undefined;
  const binding: AccountBinding | undefined = typeof loginRef === 'string' ? { ...placement,
    selection: { accountRef: loginRef, driverId, ...(model !== undefined && { model }) } } : undefined;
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
  const { handoffId: _handoffId, ...effective } = binding;
  return { rows: [rowChange(accountBindingRef(effective.role, effective.scope), effective.version - 1, effective)] };
}

export function selectAccount(selection: HarnessSelection, previous?: HarnessSelection): HarnessSelection {
  const { model: requested, ...rest } = selection;
  const compatible = !previous?.driverId || !rest.driverId || previous.driverId === rest.driverId;
  const model = requested === undefined && compatible ? previous?.model : requested;
  return { ...rest, ...(model !== undefined && { model }) };
}
