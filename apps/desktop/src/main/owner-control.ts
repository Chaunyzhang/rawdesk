import { createHash, randomUUID } from 'node:crypto';
import type {
  CommandError, WorldAddress, ErrorCode, FailedReceipt, InstanceAddress, Receipt, RequestEnvelope, Retry, RoleAddress,
  TargetAddress,
} from '@rawdesk/contracts/base';
import {
  credentialKey, ownerOperationBytes, scopeGrantKeys, settingsChallengeRequest, type ChallengeRequest, type CredentialSnapshot, type GrantSnapshot, type InboxItem, type InboxSnapshot, type ListGrantsParams, type ListInboxParams,
  type OwnerChallenge, type SignedProof, type SystemMessagePage,
} from '@rawdesk/contracts/owner';
import type { ReadUsageHistoryParams, UsageHistory } from '@rawdesk/contracts/accounting';
import type { OperationTypes as AccountingOperationTypes, operations as accountingOperations } from '@rawdesk/contracts/accounting/operations';
import type { OperationTypes as OwnerOperationTypes, operations as ownerOperations } from '@rawdesk/contracts/owner/operations';
import type { OperationTypes as RoundOperationTypes, operations as roundOperations } from '@rawdesk/contracts/round/operations';
import type { OwnerConfirmation } from '@rawdesk/system-integrations/darwin/owner-port';
import { credentialVault, type CredentialVault } from '@rawdesk/system-integrations/credentials/keychain';
import type { Outcome } from '../preload/mail.js';
import { isErrorCode, type FailureDetail } from '../renderer/errors.js';
import {
  ownerChannels, type BudgetSource, type BudgetView, type CredentialSave, type GrantChange, type LimitChange, type OwnerChange, type OwnerPreview,
  type OwnerResult,
} from '../preload/owner.js';
import { protocolMajor, type DesktopInstance, type Shell } from './shell.js';
import { carriedHint } from '../shared/hint.js';

type Operations = OwnerOperationTypes & RoundOperationTypes & AccountingOperationTypes;
type OwnerMethod = keyof Operations;
type Catalog = typeof ownerOperations & typeof roundOperations & typeof accountingOperations;
type OwnerMethodOfKind<Kind extends string> = {
  [M in OwnerMethod]: Catalog[M]['kind'] extends Kind ? M : never;
}[OwnerMethod];

export type OwnerEnvelope<M extends OwnerMethod> = RequestEnvelope<M, Operations[M]['target'], Operations[M]['params']>;
type CommandResult<M extends string> = M extends OwnerMethod ? Operations[M]['result'] : Record<string, unknown>;

// The trusted control connection of this desktop. The engine takes the control identity from the
// connection, so only this client can reach trustedOwner operations. Commands may belong to groups
// frozen later, such as approvals. Failures reject with `{ error: CommandError }`; an unknown outcome
// resolves as needsReconciliation; any other rejection means the request was lost.
export interface OwnerClient {
  readonly instance: InstanceAddress;
  command<M extends string>(request: RequestEnvelope<M, TargetAddress, Record<string, unknown>>): Promise<Receipt<CommandResult<M>>>;
  query<M extends OwnerMethodOfKind<'query'>>(request: OwnerEnvelope<M>): Promise<Operations[M]['result']>;
}

export type ConnectOwner = (endpoint: Pick<DesktopInstance, 'instanceId' | 'instanceRoot'>) => Promise<OwnerClient>;

// The native owner proof. details is the full preimage of the digest (the canonical command without its proof): a settings
// save is shown from it, and the development module shows every change from it. binding is an approval's action binding.
export interface DesktopSigner {
  confirmAndSign(challenge: OwnerChallenge, operationDigest: string, details?: string, binding?: string): Promise<OwnerConfirmation>;
}

// A trusted operation the desk may have the owner confirm. targetId names the row whose version
// expectedVersion carries; a row held once per company names the company the change is for. Params are
// untrusted renderer input and may be malformed; throwing refuses them.
export interface OwnerOperation {
  targetId(params: Record<string, unknown>, company: WorldAddress): string;
}

// Built in for this desk. Later desk modules register their own operations when the desk is wired.
export const ownerOperationsBuiltIn: Readonly<Record<string, OwnerOperation>> = {
  'budget.setLimit': {
    // One limit per ledger scope.
    targetId: params => {
      const { kind, scopeId, windowId } = (params as LimitChange['params']).limit.scope;
      return ['budget.limit', kind, scopeId, ...(windowId === undefined ? [] : [windowId])].join(':');
    },
  },
  'privacy.setGrant': {
    // One grant per world or node, execution and credential reference; the engine derives the same id.
    targetId: params => scopeGrantKeys((params as GrantChange['params']).grant).targetId,
  },
};

// Keys sorted by UTF-16 code unit at every level, arrays in order, JSON.stringify escaping, no whitespace.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const withoutProof = (params: Record<string, unknown>) => {
  const { proof: _proof, ...rest } = params;
  return rest;
};

// The digest covers the request without its proof.
export function previewChange(change: OwnerChange, operation: OwnerOperation): OwnerPreview {
  const params = withoutProof(change.params);
  const canonical = canonicalJson({ method: change.operation, target: change.company, params, expectedVersion: change.expectedVersion });
  return {
    targetId: operation.targetId(params, change.company),
    targetVersion: change.expectedVersion,
    canonical,
    digest: createHash('sha256').update(canonical, 'utf8').digest('hex'),
  };
}

const challengeRequest = (change: OwnerChange, preview: OwnerPreview): ChallengeRequest => ({
  operation: change.operation, operationDigest: preview.digest, targetId: preview.targetId, targetVersion: preview.targetVersion,
});

const localError = (code: ErrorCode, retry: Retry): CommandError =>
  ({ code, retry, location: 'desktop.owner-control', correlationId: randomUUID() });

// The native owner proof rejects with its reason key as the error code; a version mismatch also carries the key
// agent's version and the version this desktop requires. A key outside the contract codes keeps the reason under
// ACCESS_DENIED.
export function nativeFailure(reason: unknown, location: string): CommandError & FailureDetail {
  const { code: key, version, requiredVersion } = (reason ?? {}) as { code?: unknown; version?: unknown; requiredVersion?: unknown };
  const code = isErrorCode(key) ? key : 'ACCESS_DENIED';
  const retry: Retry = code === 'PROTOCOL_UNSUPPORTED' || code === 'INSTANCE_MISMATCH' ? 'none'
    : code === 'INVALID_ARGUMENT' ? 'correctInput' : 'sameCommand';
  return {
    code, retry, location, correlationId: randomUUID(),
    ...(typeof key === 'string' && { reason: key }),
    ...(typeof version === 'number' && typeof requiredVersion === 'number' && { version, requiredVersion }),
  };
}

const carriedError = (reason: unknown): CommandError | undefined =>
  (reason as { error?: CommandError } | undefined)?.error;

// A failure this desktop made answers a known command: it carries that command's id, not a new one.
const ownId = (commandId: string, error: CommandError): CommandError =>
  error.location?.startsWith('desktop.') ? { ...error, correlationId: commandId } : error;

const failed = (commandId: string, error: CommandError, hint?: string): FailedReceipt =>
  ({ commandId, status: 'failed', error: ownId(commandId, error), ...(hint !== undefined ? { hint } : {}) });

// The proof of a first submission was consumed or lost with it. The owner checks the state, then makes a new change.
const unknownOutcome = (commandId: string, error?: CommandError): FailedReceipt =>
  ({ commandId, status: 'needsReconciliation', error: { ...ownId(commandId, error ?? localError('EFFECT_UNKNOWN', 'reconcileFirst')), retry: 'reconcileFirst' } });

const sameCompany = (a: WorldAddress, b: WorldAddress) =>
  a.worldId === b.worldId && a.deviceId === b.deviceId && a.instanceId === b.instanceId;

export interface OwnerControl {
  inboxList(company: WorldAddress, params: ListInboxParams): Promise<Outcome<InboxSnapshot>>;
  systemMessages(company: WorldAddress, params: ListInboxParams): Promise<Outcome<SystemMessagePage>>;
  inboxRead(company: WorldAddress, itemId: string): Promise<Outcome<InboxItem>>;
  budget(source: BudgetSource): Promise<Outcome<BudgetView>>;
  usageHistory(company: WorldAddress, params: ReadUsageHistoryParams): Promise<Outcome<UsageHistory>>;
  grants(company: WorldAddress, params: ListGrantsParams): Promise<Outcome<GrantSnapshot>>;
  prepare(change: OwnerChange): Outcome<OwnerPreview>;
  confirm(change: OwnerChange, shownDigest: string): Promise<OwnerResult>;
  credentials(company: WorldAddress): Promise<Outcome<CredentialSnapshot>>;
  saveCredential(save: CredentialSave): Promise<OwnerResult>;
}

export function createOwnerControl(
  instance: Pick<DesktopInstance, 'instanceId' | 'instanceRoot'>, connect: ConnectOwner, signer: DesktopSigner,
  operations: Readonly<Record<string, OwnerOperation>> = ownerOperationsBuiltIn,
  vault: () => CredentialVault = () => credentialVault(instance),
): OwnerControl {
  let connecting: Promise<OwnerClient> | undefined;
  let live: OwnerClient | undefined;

  async function client(company: WorldAddress): Promise<OwnerClient | CommandError> {
    if (company.instanceId !== instance.instanceId) return localError('INSTANCE_MISMATCH', 'none');
    const attempt = connecting ??= connect({ instanceId: instance.instanceId, instanceRoot: instance.instanceRoot });
    let connected: OwnerClient;
    try {
      connected = await attempt;
    } catch (reason) {
      if (connecting === attempt) connecting = undefined;
      return carriedError(reason) ?? localError('HOST_OFFLINE', 'sameCommand');
    }
    if (connected.instance.instanceId !== instance.instanceId) {
      if (connecting === attempt) connecting = undefined;
      return localError('INSTANCE_MISMATCH', 'none');
    }
    if (connecting === attempt) live = connected;
    // A company on another device is a wrong request, not a bad connection.
    return connected.instance.deviceId === company.deviceId ? connected : localError('INSTANCE_MISMATCH', 'none');
  }

  function forget(local: OwnerClient) {
    if (live !== local) return;
    live = undefined;
    connecting = undefined;
  }

  // A rejection without a CommandError means the connection is gone. The next request connects again.
  function failure(local: OwnerClient, reason: unknown): CommandError {
    const error = carriedError(reason);
    if (!error) forget(local);
    return error ?? localError('HOST_OFFLINE', 'sameCommand');
  }

  async function query<M extends OwnerMethodOfKind<'query'>>(
    company: WorldAddress, request: Omit<OwnerEnvelope<M>, 'protocolMajor' | 'commandId'>,
  ): Promise<Outcome<Operations[M]['result']>> {
    const local = await client(company);
    if ('code' in local) return { ok: false, error: local };
    const envelope = { protocolMajor, commandId: randomUUID(), ...request } as OwnerEnvelope<M>;
    return local.query(envelope).then(
      value => ({ ok: true as const, value }),
      reason => ({ ok: false as const, error: failure(local, reason) }),
    );
  }

  async function budget(source: BudgetSource): Promise<Outcome<BudgetView>> {
    if (!('role' in source)) {
      const read = await query<'budget.read'>(source.company, { method: 'budget.read', target: source.company, params: source.params });
      return read.ok ? { ok: true, value: { company: source.company, snapshot: read.value } } : read;
    }
    const role: RoleAddress = source.role;
    const company: WorldAddress = { worldId: role.worldId, deviceId: role.deviceId, instanceId: role.instanceId };
    const status = await query<'occupancy.status'>(company, { method: 'occupancy.status', target: role, params: {} });
    if (!status.ok) return status;
    const binding = status.value.attempt?.binding;
    if (!binding) return { ok: true, value: { company } };
    // An empty window list means the account brake does not apply to this round.
    const windows = new Set(binding.accountWindowIds);
    const read = await query<'budget.read'>(company, {
      method: 'budget.read', target: company,
      params: {
        ...(binding.scope === 'node' && binding.scopeId !== undefined
          ? { scope: 'node' as const, worldId: binding.worldId ?? role.worldId, scopeId: binding.scopeId }
          : { scope: 'world' as const, worldId: binding.worldId ?? role.worldId }),
        ...(windows.size === 0 ? {} : { accountRef: binding.accountRef }),
      },
    });
    if (!read.ok) return read;
    const accountWindows = read.value.accountWindows.filter(window =>
      window.scope.windowId !== undefined && windows.has(window.scope.windowId));
    return { ok: true, value: { company, binding, snapshot: { ...read.value, accountWindows } } };
  }

  function preview(change: OwnerChange): Outcome<OwnerPreview> {
    const operation = Object.hasOwn(operations, change.operation) ? operations[change.operation] : undefined;
    if (!operation) return { ok: false, error: localError('ACCESS_DENIED', 'none') };
    if (change.company.instanceId !== instance.instanceId) return { ok: false, error: localError('INSTANCE_MISMATCH', 'none') };
    try {
      return { ok: true, value: previewChange(change, operation) };
    } catch {
      return { ok: false, error: localError('INVALID_ARGUMENT', 'correctInput') };
    }
  }

  async function confirm(change: OwnerChange, shownDigest: string): Promise<OwnerResult> {
    const shown = preview(change);
    if (!shown.ok) return failed(change.commandId, shown.error);
    // The owner must have seen this exact change.
    if (shown.value.digest !== shownDigest) return failed(change.commandId, localError('INVALID_ARGUMENT', 'correctInput'));
    const local = await client(change.company);
    if ('code' in local) return failed(change.commandId, local);

    const request = challengeRequest(change, shown.value);
    const issued = await local.command<'owner.challenge'>({
      protocolMajor, commandId: randomUUID(), method: 'owner.challenge', target: change.company, params: request,
    }).catch((reason): FailedReceipt => failed(change.commandId, failure(local, reason)));
    // Nothing was signed or submitted, so the change itself has no outcome to reconcile.
    if ('error' in issued) {
      if (issued.status === 'needsReconciliation') forget(local);
      return failed(change.commandId, issued.error.code === 'EFFECT_UNKNOWN' ? localError('HOST_OFFLINE', 'sameCommand') : issued.error);
    }
    const challenge: OwnerChallenge = issued.result;
    if (canonicalJson(challenge.request) !== canonicalJson(request) || !sameCompany(challenge.world, change.company)) {
      return failed(change.commandId, localError('ACCESS_DENIED', 'none'));
    }

    let answer: SignedProof | 'cancelled';
    try {
      answer = await signer.confirmAndSign(challenge, shown.value.digest, shown.value.canonical);
    } catch (reason) {
      return failed(change.commandId, nativeFailure(reason, 'desktop.owner-control'));
    }
    if (answer === 'cancelled') return { status: 'cancelled' };

    const params = { ...withoutProof(change.params), proof: answer };
    const receipt = await local.command({
      protocolMajor, commandId: change.commandId, method: change.operation, target: change.company, params,
      expectedVersion: change.expectedVersion,
    }).catch((reason): FailedReceipt => {
      const error = carriedError(reason);
      const hint = carriedHint(reason);
      if (error && error.code !== 'EFFECT_UNKNOWN') return failed(change.commandId, error, hint);
      forget(local);
      return unknownOutcome(change.commandId, error);
    });
    if (receipt.status !== 'needsReconciliation') return receipt;
    forget(local);
    return unknownOutcome(change.commandId, receipt.error);
  }

  // Register, replace or remove one credential (owner.applySettings with privacy.setCredential, which needs the owner's
  // presence), as the CLI's `owner apply-settings --secret-stdin` does. The value goes to this computer's keychain only
  // after the engine committed the save, stamped with the committed row version; it never travels in the command.
  async function saveCredential(save: CredentialSave): Promise<OwnerResult> {
    const { commandId, company, credentialRef, expectedVersion, previousValueVersion, value } = save;
    const remove = value === undefined;
    if (typeof credentialRef !== 'string' || !credentialRef.trim() || credentialRef.length > 128 ||
        !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || !Number.isSafeInteger(previousValueVersion) || previousValueVersion < 0 ||
        (remove ? previousValueVersion === 0 : typeof value !== 'string' || value.length === 0)) {
      return failed(commandId, localError('INVALID_ARGUMENT', 'correctInput'));
    }
    if (company.instanceId !== instance.instanceId) return failed(commandId, localError('INSTANCE_MISMATCH', 'none'));
    const credential = (valueVersion: number) => ({ credential: { worldId: company.worldId, credentialRef, valueVersion } });
    const params = { changes: [{ method: 'privacy.setCredential' as const, expectedVersion,
      before: credential(previousValueVersion), params: credential(remove ? 0 : previousValueVersion + 1) }] };
    const details = ownerOperationBytes({ method: 'owner.applySettings', target: company, params });
    const digest = createHash('sha256').update(details, 'utf8').digest('hex');
    const request = settingsChallengeRequest(company, details, digest);
    const local = await client(company);
    if ('code' in local) return failed(commandId, local);
    const issued = await local.command<'owner.challenge'>({
      protocolMajor, commandId: randomUUID(), method: 'owner.challenge', target: company, params: request,
    }).catch((reason): FailedReceipt => failed(commandId, failure(local, reason)));
    if ('error' in issued) {
      if (issued.status === 'needsReconciliation') forget(local);
      return failed(commandId, issued.error.code === 'EFFECT_UNKNOWN' ? localError('HOST_OFFLINE', 'sameCommand') : issued.error);
    }
    const challenge: OwnerChallenge = issued.result;
    if (canonicalJson(challenge.request) !== canonicalJson(request) || !sameCompany(challenge.world, company)) {
      return failed(commandId, localError('ACCESS_DENIED', 'none'));
    }
    let answer: SignedProof | 'cancelled';
    try {
      answer = await signer.confirmAndSign(challenge, digest, details);
    } catch (reason) {
      return failed(commandId, nativeFailure(reason, 'desktop.owner-control'));
    }
    if (answer === 'cancelled') return { status: 'cancelled' };
    const receipt = await local.command<'owner.applySettings'>({
      protocolMajor, commandId, method: 'owner.applySettings', target: company, params: { ...params, proof: answer },
    }).catch((reason): FailedReceipt => {
      const error = carriedError(reason);
      if (error && error.code !== 'EFFECT_UNKNOWN') return failed(commandId, error, carriedHint(reason));
      forget(local);
      return unknownOutcome(commandId, error);
    });
    if (receipt.status === 'needsReconciliation') {
      forget(local);
      return unknownOutcome(commandId, receipt.error);
    }
    if (receipt.status !== 'applied') return receipt;
    const stamp = (receipt.result as { versions: number[] }).versions[0]!;
    try {
      const key = credentialKey(company, credentialRef);
      if (remove) vault().remove(key, stamp); else vault().write(key, stamp, value);
    } catch (reason) {
      // Saved in the engine without a value on this computer: replacing it again writes the next value.
      return failed(commandId, { ...localError((reason as { code?: string }).code === 'PROTOCOL_UNSUPPORTED' ? 'PROTOCOL_UNSUPPORTED' : 'EXTERNAL_UNAVAILABLE', 'none'),
        location: 'credential.keychain' });
    }
    return receipt;
  }

  return {
    credentials: company => query<'privacy.listCredentials'>(company, { method: 'privacy.listCredentials', target: company, params: {} }),
    saveCredential,
    inboxList: (company, params) => query<'inbox.list'>(company, { method: 'inbox.list', target: company, params }),
    systemMessages: (company, params) => query<'system.messages'>(company, { method: 'system.messages', target: company, params }),
    inboxRead: (company, itemId) => query<'inbox.read'>(company, { method: 'inbox.read', target: company, params: { itemId } }),
    budget,
    usageHistory: (company, params) => query<'budget.usageHistory'>(company, { method: 'budget.usageHistory', target: company, params }),
    grants: (company, params) => query<'privacy.listGrants'>(company, { method: 'privacy.listGrants', target: company, params }),
    prepare: preview,
    confirm,
  };
}

// The signer is the native owner proof loaded in this main process. The renderer only reaches these channels.
// Desk wiring adds the operations of later desk modules; anything not registered is refused.
export function mountOwnerControl(
  shell: Pick<Shell, 'instance' | 'handle'>, connect: ConnectOwner, signer: DesktopSigner,
  extraOperations: Readonly<Record<string, OwnerOperation>> = {},
): void {
  const control = createOwnerControl(shell.instance, connect, signer, { ...extraOperations, ...ownerOperationsBuiltIn });
  shell.handle(ownerChannels.inboxList, (_, company: WorldAddress, params: ListInboxParams) => control.inboxList(company, params));
  shell.handle(ownerChannels.systemMessages, (_, company: WorldAddress, params: ListInboxParams) => control.systemMessages(company, params));
  shell.handle(ownerChannels.inboxRead, (_, company: WorldAddress, itemId: string) => control.inboxRead(company, itemId));
  shell.handle(ownerChannels.budget, (_, source: BudgetSource) => control.budget(source));
  shell.handle(ownerChannels.usageHistory, (_, company: WorldAddress, params: ReadUsageHistoryParams) => control.usageHistory(company, params));
  shell.handle(ownerChannels.grants, (_, company: WorldAddress, params: ListGrantsParams) => control.grants(company, params));
  shell.handle(ownerChannels.prepare, (_, change: OwnerChange) => control.prepare(change));
  shell.handle(ownerChannels.confirm, (_, change: OwnerChange, digest: string) => control.confirm(change, digest));
  shell.handle(ownerChannels.credentials, (_, company: WorldAddress) => control.credentials(company));
  shell.handle(ownerChannels.saveCredential, (_, save: CredentialSave) => control.saveCredential(save));
}
