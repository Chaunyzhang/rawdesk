import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { canonicalJson, type WorldAddress, type InstanceAddress, type Receipt, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { ApprovalCard } from '@rawdesk/contracts/approval';
import { getValidator as approvalSchema } from '@rawdesk/contracts/approval/validate';
import { trustChallengeRequest } from '@rawdesk/contracts/devices';
import { getValidator as deviceSchema } from '@rawdesk/contracts/devices/validate';
import { credentialKey, ownerChallengeFields, ownerOperationBytes, scopeGrantKeys, settingsChallengeRequest, type ApplySettingsParams, type BudgetLimitEdit, type DeviceOwnerChallenge, type OwnerChallenge } from '@rawdesk/contracts/owner';
import { getValidator as ownerSchema } from '@rawdesk/contracts/owner/validate';
import { localInstanceRoot, connectLocal, connectSupervisor, localFailure } from '@rawdesk/device-transport/local';
import { credentialVault, type CredentialVault } from '@rawdesk/system-integrations/credentials/keychain';
import { ensureOwnerRegistration, signOwnerChallenge } from './owner-service.js';

type Change = { method: string; targetId: string; expectedVersion?: number; params: Record<string, unknown>; binding?: string };
const invalid = () => localFailure('INVALID_ARGUMENT');
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

function settings(command: string, input: string, version: string | undefined, target: WorldAddress | InstanceAddress): Change {
  const params = JSON.parse(input);
  if (command === 'apply-settings') {
    if (!('worldId' in target) || version !== undefined || !params || Object.keys(params).length !== 1) throw invalid();
    if (!ownerSchema('#/definitions/ApplySettingsParams')(params)) {
      const failure = invalid();
      if (Array.isArray(params.changes)) {
        const index = params.changes.findIndex((item: unknown) => !ownerSchema('#/definitions/SettingsChange')(item));
        if (index >= 0) failure.error.location = 'params.changes[' + index + ']';
      }
      throw failure;
    }
    return { method: 'owner.applySettings', targetId: 'owner.settings:' + target.worldId, params: params as ApplySettingsParams };
  }
  if (!version || !/^\d+$/.test(version) || !Number.isSafeInteger(Number(version))) throw invalid();
  const expectedVersion = Number(version);
  if (command === 'pair' || command === 'unpair') {
    if (!deviceSchema('#/definitions/TrustSubject')(params?.subject)) throw invalid();
    const subject = params.subject;
    const pair = command === 'pair';
    if (Object.keys(params).length !== (pair ? 2 : 1) || (pair && (typeof params.pairingId !== 'string' || !params.pairingId))) throw invalid();
    const operation = pair ? { method: 'devices.pair' as const, params: { subject, pairingId: params.pairingId } }
      : { method: 'devices.unpair' as const, params: { subject } };
    const request = trustChallengeRequest({ ...operation, target, expectedVersion });
    return { ...operation, expectedVersion, targetId: request.targetId };
  }
  if (!('worldId' in target)) throw invalid();
  if (command === 'set-limit' && Object.keys(params ?? {}).length === 1 && ownerSchema('#/definitions/BudgetLimitEdit')(params?.limit)) {
    const { kind, scopeId, windowId } = (params.limit as BudgetLimitEdit).scope;
    return { method: 'budget.setLimit', params, expectedVersion, targetId: ['budget.limit', kind, scopeId, ...(windowId ? [windowId] : [])].join(':') };
  }
  if (command === 'set-grant' && ownerSchema('#/definitions/ScopeGrant')(params?.grant)) {
    if (Object.keys(params).length !== 1) throw invalid();
    return { method: 'privacy.setGrant', params, expectedVersion,
      targetId: scopeGrantKeys(params.grant).targetId };
  }
  if (command === 'set-rules' && approvalSchema('#/definitions/RuleSet')({ rules: params?.rules, version: expectedVersion })) {
    return { method: 'approvals.setRules', targetId: 'approvals.rules:' + target.worldId, expectedVersion, params };
  }
  throw invalid();
}

type OwnerClient = {
  query(request: WireCommandEnvelope): Promise<ApprovalCard>;
  command(request: WireCommandEnvelope): Promise<Receipt>;
};

async function decision(client: OwnerClient, target: WorldAddress, approvalId: string, reason?: string): Promise<Change> {
  const card = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'approvals.read', target, params: { approvalId } });
  const { bindingDigest } = card.action;
  const binding = canonicalJson(card.action.binding);
  const params = { approvalId, actionId: card.approval.actionId, bindingDigest, ...(reason !== undefined && { reason }) };
  return { method: reason === undefined ? 'approvals.approve' : 'approvals.reject',
    targetId: approvalId, params, expectedVersion: card.version, binding };
}

// The value of a credential being registered comes on standard input, never in arguments or the command:
// the command is kept in receipts. One trailing line break, as an echo or a pasted line leaves, is not part of it.
async function readSecret(input: AsyncIterable<Buffer | string> = process.stdin) {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

const ownerServices: {
  connectLocal: typeof connectLocal; connectSupervisor: typeof connectSupervisor;
  ensureOwnerRegistration: typeof ensureOwnerRegistration; signOwnerChallenge: typeof signOwnerChallenge;
  stdin?: AsyncIterable<Buffer | string>; vault?: (endpoint: { instanceId: string; instanceRoot: string }) => CredentialVault;
} = { connectLocal, connectSupervisor, ensureOwnerRegistration, signOwnerChallenge, vault: endpoint => credentialVault(endpoint) };

// `index` is the change's place in the save; the receipt's version at that place is the registry row version, the keychain stamp.
type CredentialChange = { credentialRef: string; valueVersion: number; index: number };

function credentialChanges(change: Change) {
  if (change.method !== 'owner.applySettings') return [];
  return (change.params as ApplySettingsParams).changes.flatMap((item, index) => item.method === 'privacy.setCredential'
    ? [{ ...(item.params as { credential: Omit<CredentialChange, 'index'> }).credential, index }] : []);
}

// After the engine committed the change, this computer's keychain gets the value, or loses it when the credential was removed.
// The keychain is only written once the owner confirmed the save. If it fails, the saved credential has no or an old value
// until the owner replaces it again with the next valueVersion; the engine removes a value left after a removal at its
// next start or credential save, and never reads it.
function storeCredentials(vault: CredentialVault, world: WorldAddress, credentials: CredentialChange[], versions: number[],
  secret: string | undefined) {
  try {
    for (const { credentialRef, valueVersion, index } of credentials) {
      const key = credentialKey(world, credentialRef);
      if (valueVersion > 0) vault.write(key, versions[index]!, secret!); else vault.remove(key, versions[index]!);
    }
  } catch (error) {
    throw localFailure((error as { code?: string }).code === 'PROTOCOL_UNSUPPORTED' ? 'PROTOCOL_UNSUPPORTED' : 'EXTERNAL_UNAVAILABLE',
      undefined, 'credential.keychain');
  }
}

type OwnerCliServices = typeof ownerServices & { instanceRoot?: string };

export async function runOwnerCli(args: string[], checkInstance: (id: string) => void, services: OwnerCliServices = ownerServices) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    instance: { type: 'string' }, world: { type: 'string' }, approval: { type: 'string' }, reason: { type: 'string' },
    params: { type: 'string' }, 'expected-version': { type: 'string' }, 'command-id': { type: 'string' }, json: { type: 'boolean' },
    'secret-stdin': { type: 'boolean' },
  } });
  const instanceId = values.instance ?? process.env.RAWDESK_INSTANCE_ID ?? process.env.RAWDESK_INSTANCE;
  const [group, command] = positionals;
  const trust = command === 'pair' || command === 'unpair';
  if (!instanceId || (!values.world && !trust) || values.world === '' || group !== 'owner' || positionals.length !== 2) throw invalid();
  checkInstance(instanceId);
  const endpoint = { instanceId, instanceRoot: services.instanceRoot ?? process.env.RAWDESK_INSTANCE_ROOT ?? localInstanceRoot(homedir(), instanceId) };
  const client = values.world === undefined ? await services.connectSupervisor(endpoint) : await services.connectLocal(endpoint);
  const world = values.world === undefined ? undefined : { ...client.instance, worldId: values.world };
  const target = world ?? client.instance;
  const publicClient = client as unknown as OwnerClient;
  let change: Change;
  if (command === 'approve' || command === 'reject') {
    if (!world || !values.approval || values.params !== undefined || values['expected-version'] !== undefined ||
        (command === 'approve' ? values.reason !== undefined : !values.reason?.trim())) throw invalid();
    change = await decision(publicClient, world, values.approval, values.reason);
  } else {
    if (values.reason !== undefined || values.approval !== undefined || !values.params || !command) throw invalid();
    change = settings(command, values.params, values['expected-version'], target);
  }
  // Exactly one value comes with --secret-stdin, for the one credential registered or replaced in this save.
  const credentials = credentialChanges(change);
  const valued = credentials.filter(item => item.valueVersion > 0).length;
  if (values['secret-stdin'] ? valued !== 1 : valued !== 0) throw localFailure('INVALID_ARGUMENT', undefined, 'secret-stdin');
  let secret: string | undefined;
  if (values['secret-stdin']) {
    secret = await readSecret(services.stdin);
    if (!secret) throw localFailure('INVALID_ARGUMENT', undefined, 'secret-stdin');
  }
  const { method, params, expectedVersion } = change;
  const unsigned = { protocolMajor: 1 as const, commandId: values['command-id'] ?? randomUUID(), method, target, params,
    ...(expectedVersion !== undefined && { expectedVersion }) };
  const batch = method === 'owner.applySettings';
  if (batch && (params as ApplySettingsParams).changes.every(item => item.method === 'notifications.configure'))
    return publicClient.command(unsigned);
  const details = ownerOperationBytes(unsigned);
  const request = batch ? settingsChallengeRequest(world!, details, hash(details)) :
    { operation: method, operationDigest: hash(details), targetVersion: expectedVersion!, targetId: change.targetId };
  await services.ensureOwnerRegistration(endpoint);
  const issued = await publicClient.command({ protocolMajor: 1, commandId: randomUUID(), method: 'owner.challenge', target, params: request });
  if ('error' in issued) throw { error: issued.error };
  const challenge = issued.result as OwnerChallenge | DeviceOwnerChallenge;
  if (trust || batch) {
    if (batch && challenge.kind !== 'settings') throw localFailure('PROTOCOL_UNSUPPORTED');
    const definition = values.world === undefined ? 'DeviceOwnerChallenge' : 'OwnerChallenge';
    if (!ownerSchema('#/definitions/' + definition)(ownerChallengeFields(challenge)) || !isDeepStrictEqual(challenge.request, request) ||
        !isDeepStrictEqual('world' in challenge ? challenge.world : challenge.device, target)) throw localFailure('ACCESS_DENIED');
  }
  const proof = await services.signOwnerChallenge(endpoint, challenge, details, change.binding);
  const receipt = await publicClient.command({ ...unsigned, params: { ...params, proof } });
  if (credentials.length && !('error' in receipt) && receipt.status === 'applied')
    storeCredentials((services.vault ?? credentialVault)(endpoint), world!, credentials, (receipt.result as { versions: number[] }).versions, secret);
  return receipt;
}
