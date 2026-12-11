import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonicalJson, type InstanceAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { credentialKey, isChallengeControl, ownerChallengeBytes, scopeGrantKeys, type ApplySettingsParams, type InboxItem, type OwnerChallenge, type ScopeGrant } from '@rawdesk/contracts/owner';
import { getValidator as devicesValidator } from '@rawdesk/contracts/devices/validate';
import type { TrustSubject } from '@rawdesk/contracts/devices';
import type { CredentialVault } from '@rawdesk/system-integrations/credentials/keychain';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import { challengeRequest, executeWorldTrustChange, executeSetGrant, issueOwnerChallenge, readOwnerGrants } from '@rawdesk/command-runtime/owner-authorize';
import { executeSettings } from '@rawdesk/command-runtime/owner-settings';
import { execute } from '@rawdesk/command-runtime/execute';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { worldPairings, reconnectWorldPeer, trustRef } from '@rawdesk/privacy/device-trust';
import { injectNamedCredential } from '@rawdesk/privacy/injection';
import { grantRef } from '@rawdesk/privacy/grant';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { canReadEvidence, readWorldView } from '../../src/runtime/world-views.js';
import { freezePeerGrants, injectPeerGrants, removeLeftoverCredentialValues, runWithTestCredentials, scopedCredentialValue,
  type HeldCredential, type PeerGrantPort } from '../../src/execution/peer-grants.js';
import { attemptRef, intentRef, put, type MailIntent } from '../../src/execution/wake.js';
import { borrowMemoryWorldDb } from '../support/db-pool.js';

const source = { deviceId: 'A', instanceId: 'host' };
const world = { ...source, worldId: 'studio' };
const caller = { source, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const owner = { ...world, kind: 'owner' as const, subjectId: 'owner' };
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const control = { address: source, controlId: 'test-control', publicKey: keys.publicKey };
const first = { deviceId: 'B', instanceId: 'one' }, second = { deviceId: 'C', instanceId: 'two' };
const name = 'account', credential = { credentialRef: name }, browser = { ...credential, resourceKind: 'browserIdentity' } as const;
const now = () => 1000;
let root: string;
let db: ReturnType<typeof openWorldDatabase>;
let writer: ReturnType<typeof worldTransactions>;
const channels = new Set<MessageChannel>();
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rawdesk-peer-grants-'));
  mkdirSync(join(root, 'host'));
  db = borrowMemoryWorldDb(world, false).db;
  const putOrgRow = db.prepare('INSERT INTO current_rows (domain, id, version, value_json, commit_sequence) VALUES (?, ?, 1, ?, 0)');
  putOrgRow.run('organization.world', world.worldId, JSON.stringify({
    world, organization: { archived: false, values: { executionScope: { scope: 'world', worldId: world.worldId }, relations: [] } },
  }));
  for (const nodeId of ['edit', 'sales']) {
    putOrgRow.run('organization.node', nodeId, JSON.stringify({
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: nodeId } } },
    }));
  }
  writer = worldTransactions(db, world);
});
afterEach(() => {
  try {
    for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
    channels.clear();
    db?.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function command<M extends string, P extends Record<string, unknown>>(method: M, params: P, expectedVersion = 0) {
  return { protocolMajor: 1, commandId: randomUUID(), method, params, target: world, expectedVersion };
}

function transact<T>(work: (tx: WriteTransaction) => T): T {
  const request = command('test', {});
  const receipt = writer.commit(request, caller, tx => ({ commandId: request.commandId, status: 'applied',
    commitSequence: tx.commitSequence, result: { value: work(tx) } }));
  if ('error' in receipt) throw Error(receipt.error.location);
  return receipt.result.value;
}

function proof(request: WireCommandEnvelope, target: string) {
  const receipt = issueOwnerChallenge(writer, { protocolMajor: 1, commandId: randomUUID(), target: world,
    method: 'owner.challenge', params: challengeRequest(request, target) }, caller, control, now);
  if ('error' in receipt) throw Error(receipt.error.location);
  return { challenge: receipt.result, signature: sign('sha256', ownerChallengeBytes(receipt.result), keys.privateKey).toString('base64') };
}

function decide(grant: ScopeGrant, version = 0) {
  const change = command('privacy.setGrant', { grant }, version);
  const signed = { ...change, params: { grant, proof: proof(change, scopeGrantKeys(grant).targetId) } };
  expect(devicesValidator()(signed)).toBe(true);
  expect(executeSetGrant(writer, signed, caller, control, now)).toMatchObject({ status: 'applied', result: { version: version + 1 } });
}

function pair(address: InstanceAddress) {
  const deviceRoot = join(root, address.instanceId);
  mkdirSync(deviceRoot);
  const key = randomBytes(32);
  const subject: TrustSubject = { peer: { address, mode: 'executor', allowedWorlds: [world],
    fingerprint: createHash('sha256').update(key).digest('hex') }, connectionGeneration: 1 };
  writeFileSync(join(deviceRoot, 'identity.json'), JSON.stringify(subject.peer));
  const pairings = worldPairings(world, now);
  const pairingId = randomUUID();
  transact(tx => pairings.observe(tx, { pairingId, subject }));
  const request = command('devices.pair', { subject, pairingId });
  const ref = trustRef(address);
  const signed = { ...request, params: { ...request.params, proof: proof(request, ref.domain + ':' + ref.id) } };
  expect(executeWorldTrustChange(writer, signed, caller, control, pairings, now).status).toBe('applied');
  return { subject, key };
}

// Independent instance root and a paired, authenticated in-memory channel per root process.
// The receiving endpoint has its own placement, session key, and resident environment.
function bind(device: ReturnType<typeof pair>, businessId: string | undefined, roleId: string,
  requests: Parameters<typeof freezePeerGrants>[2] = [credential], trigger: 'message' | 'timer' = 'message') {
  const execution = device.subject.peer.address;
  const role = { ...world, roleId };
  const round = { role, attemptId: randomUUID(), roundId: randomUUID(), sessionId: randomUUID(), occupancyGeneration: 1 };
  const tree = { treeId: randomUUID(), launchId: randomUUID(), treeGeneration: 1 };
  const scope = businessId === undefined ? { scope: 'world' as const, worldId: world.worldId }
    : { scope: 'node' as const, worldId: world.worldId, scopeId: businessId };
  const placement = { world, execution, ...scope, round, tree };
  const conversationId = 'owner/' + roleId;
  const origin = command('conversation.send', {});
  const messageId = origin.commandId;
  transact(tx => {
    const attempt: RoundAttempt = { state: 'starting', tree, binding: { ...scope, round, execution,
      accountConfigVersion: '1', accountRef: 'vendor', accountWindowIds: [], driverVersion: '1', grantVersion: 0,
      model: 'model', relationVersion: 1, ruleVersion: 0, settingsVersion: '1' } };
    const intent: MailIntent = { round, tree, execution, workspace: { ownerDeviceId: execution.deviceId, rootId: 'w', relativePath: '.' },
      scope, conversationId, causeId: messageId,
      commandId: origin.commandId, intentId: randomUUID(), messageIds: trigger === 'message' ? [messageId] : [], credentials: [] };
    put(tx, attemptRef(round.attemptId), attempt);
    put(tx, intentRef(round.attemptId), intent);
    if (trigger === 'message') put(tx, { domain: 'conversations.message', id: messageId }, { ...scope, conversationId, messageId,
      commandId: origin.commandId, workspace: intent.workspace, body: '开始', sender: owner, recipients: [role], memberVersion: 1, commitSequence: tx.commitSequence });
    freezePeerGrants(tx, round, requests);
  });
  const environment = new Map<string, string>();
  const resident: HeldCredential[] = [];
  function connect(subject: TrustSubject) {
    const channel = new MessageChannel();
    channels.add(channel);
    const receiverIdentity = JSON.parse(readFileSync(join(root, execution.instanceId, 'identity.json'), 'utf8'));
    expect(receiverIdentity).toEqual(subject.peer);
    const receiverBinding = canonicalJson({ ...placement, generation: subject.connectionGeneration });
    const port: PeerGrantPort = { ...placement, subject, connectionGeneration: subject.connectionGeneration, trustVersion: 1,
      encrypted: true, signal: new AbortController().signal, processKind: 'root', resident: { placement, credentials: resident },
      inject(credentialRef, value, version, valueStamp) {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', device.key, iv);
        const { world, execution, scope, worldId, round, tree, connectionGeneration: generation } = this;
        const scopeId = this.scope === 'node' ? this.scopeId : undefined;
        cipher.setAAD(Buffer.from(canonicalJson({ world, execution, scope, worldId, ...(scopeId !== undefined && { scopeId }), round, tree, generation })));
        const payload = JSON.stringify({ credentialRef, value, version, valueStamp });
        channel.port1.postMessage({ iv, bytes: Buffer.concat([cipher.update(payload), cipher.final()]), tag: cipher.getAuthTag() });
        const packet = receiveMessageOnPort(channel.port2)!.message;
        const receiver = createDecipheriv('aes-256-gcm', device.key, packet.iv);
        receiver.setAuthTag(packet.tag);
        receiver.setAAD(Buffer.from(receiverBinding));
        const accepted = JSON.parse(Buffer.concat([receiver.update(packet.bytes), receiver.final()]).toString());
        environment.set(accepted.credentialRef, accepted.value);
        resident.push({ credentialRef: accepted.credentialRef, version: accepted.version, valueStamp: accepted.valueStamp });
      } };
    return port;
  }
  return { port: connect(device.subject), connect, environment, conversationId };
}

function deliver(port: PeerGrantPort) { return transact(tx => injectPeerGrants(tx, port)); }

function marker(businessId: string, execution: InstanceAddress, vars: Record<string, string>) {
  const value = 'SECRET-' + randomUUID();
  const hash = createHash('sha256').update(JSON.stringify(['node', world.worldId, businessId, execution.deviceId, execution.instanceId, name])).digest('hex');
  vars['RAWDESK_CREDENTIAL_' + hash] = value;
  return value;
}

// The owner registers, replaces or removes the credential's value through a signed owner.applySettings. Returns the
// registry row version, the stamp its value is kept with.
function setCredentialValue(from: number, to: number, expectedVersion: number, ref = name) {
  const named = (valueVersion: number) => ({ credential: { worldId: world.worldId, credentialRef: ref, valueVersion } });
  const changes: ApplySettingsParams['changes'] = [{ method: 'privacy.setCredential', expectedVersion, before: named(from), params: named(to) }];
  const save = { protocolMajor: 1 as const, commandId: randomUUID(), method: 'owner.applySettings' as const, target: world, params: { changes } };
  const issued = issueOwnerChallenge(writer, { protocolMajor: 1, commandId: randomUUID(), target: world, method: 'owner.challenge',
    params: challengeRequest(save, 'owner.settings:' + world.worldId) }, caller, control);
  if ('error' in issued) throw Error(issued.error.location);
  const proof = { challenge: issued.result, signature: sign('sha256', ownerChallengeBytes(issued.result), keys.privateKey).toString('base64') };
  const receipt = executeSettings(writer, { ...save, params: { ...save.params, proof } }, caller, control, {} as never, {} as never);
  if ('error' in receipt) throw Error(receipt.error.location);
  return receipt.result.versions[0]!;
}

function items() {
  return snapshotReader(db)({ domains: ['owner-inbox.item'] }).rows.map(row => row.row.value as InboxItem);
}

it('delivers exactly one scoped value, keeps missing rounds ready, and closes the same chat and inbox decisions', () => {
  const vars: Record<string, string> = {};
  return runWithTestCredentials(vars, () => {
    const b = pair(first), c = pair(second);
    const marks = [marker('edit', first, vars), marker('sales', first, vars), marker('edit', second, vars)];
    decide({ ...credential, scope: 'node', worldId: world.worldId, scopeId: 'edit', execution: first, granted: true });
    const authorized = bind(b, 'edit', 'editor');
    const sales = bind(b, 'sales', 'seller'), other = bind(c, 'edit', 'reviewer'), colleague = bind(b, 'sales', 'manager');
    expect(deliver(authorized.port)).toEqual({ status: 'ready', missing: [] });
    expect([...authorized.environment]).toEqual([[name, marks[0]]]);
    for (const target of [sales, other, colleague]) {
      const result = deliver(target.port);
      expect(result).toMatchObject({ status: 'ready', missing: [{ credentialRef: name, reason: 'notGranted', itemId: expect.any(String) }] });
      expect(deliver(target.port)).toEqual(result);
      expect(target.environment.size).toBe(0);
      transact(tx => {
        const read = (method: string, params: Record<string, unknown>, target = world) =>
          readWorldView(db, tx, { request: { protocolMajor: 1, commandId: randomUUID(), method, target, params },
            caller, trustedOwner: true });
        const itemId = result.missing[0]!.itemId!;
        const item = read('inbox.read', { itemId });
        expect(item).toMatchObject({ status: 'open', kind: 'decision', origin: { conversationId: target.conversationId }, recipient: owner });
        const filter = target.port.scope === 'node'
          ? { scope: 'node', worldId: target.port.worldId, scopeId: target.port.scopeId }
          : { scope: 'world', worldId: target.port.worldId };
        expect(read('inbox.list', filter)).toMatchObject({ items: expect.arrayContaining([item]) });
        expect(read('inbox.subscribe', { ...filter, afterSequence: 0 })).toMatchObject({ items: expect.arrayContaining([item]) });
        expect(read('conversation.read', { conversationId: target.conversationId }, target.port.round.role)).toMatchObject({
          entries: expect.arrayContaining([expect.objectContaining({ kind: 'ownerItem', key: expect.objectContaining({ itemId }) })]),
        });
      });
    }
    expect(items()).toHaveLength(3);
    decide({ ...credential, scope: 'node', worldId: world.worldId, scopeId: 'sales', execution: first, granted: true });
    expect(items().filter(i => i.scope === 'node' && i.scopeId === 'sales').map(i => i.status)).toEqual(['resolved', 'resolved']);
    decide({ ...credential, scope: 'node', worldId: world.worldId, scopeId: 'edit', execution: second, granted: false });
    expect(items().every(i => i.status === 'resolved')).toBe(true);
    // A replay retains the original zero version. Only a new attempt can use the new grant.
    transact(tx => freezePeerGrants(tx, sales.port.round, []));
    expect(deliver(sales.port).missing[0]?.reason).toBe('grantChanged');
    expect(sales.environment.size).toBe(0);
    const next = bind(b, 'sales', 'sales-next');
    expect(deliver(next.port).missing).toEqual([]);
    expect([...next.environment.values()]).toEqual([marks[1]]);
    for (const path of readdirSync(root, { recursive: true, withFileTypes: true }).filter(p => p.isFile())) {
      const contents = readFileSync(join(path.parentPath, path.name));
      for (const value of marks) expect(contents.includes(value)).toBe(false);
    }
  });
});

// Exercise the installed CLI signing path. The test control independently verifies
// the displayed operation digest, then uses the same registered P-256 key as the writer.
async function cliGrant(params: Record<string, unknown>, version: number) {
  const cli = createRequire(import.meta.url)('../../../cli/target/src/owner.js');
  const dispatch = (request: WireCommandEnvelope) => {
    if (request.method === 'owner.challenge') return issueOwnerChallenge(writer,
      request as Parameters<typeof issueOwnerChallenge>[1], caller, control, now);
    expect(devicesValidator()(request)).toBe(true);
    return executeSetGrant(writer, request as Parameters<typeof executeSetGrant>[1], caller, control, now);
  };
  return cli.runOwnerCli(['owner', 'set-grant', '--instance', source.instanceId, '--world', world.worldId,
    '--expected-version', String(version), '--params', JSON.stringify(params)], (id: string) => expect(id).toBe(source.instanceId), {
    connectLocal: async () => ({ instance: source, command: dispatch }),
    ensureOwnerRegistration: async () => control.controlId,
    signOwnerChallenge: async (_endpoint: unknown, challenge: OwnerChallenge, details: string) => {
      expect(isChallengeControl({ ...control, principal: 'owner' }, world, challenge)).toBe(true);
      expect(challenge.request.operationDigest).toBe(createHash('sha256').update(details).digest('hex'));
      return { challenge, signature: sign('sha256', ownerChallengeBytes(challenge), keys.privateKey).toString('base64') };
    },
  });
}

it('keeps same-name browser consent separate and never resolves it as a credential', async () => {
  const vars: Record<string, string> = {};
  return runWithTestCredentials(vars, async () => {
    const b = pair(first);
    const scope = { scope: 'node' as const, worldId: world.worldId, scopeId: 'edit', execution: first, credentialRef: name };
    marker('edit', first, vars);
    decide({ ...scope, granted: true });
    const absent = bind(b, 'edit', 'before-browser', [browser]);
    expect(deliver(absent.port).missing[0]?.itemId).toBeTruthy();
    const grant = { ...scope, ...browser, granted: true };
    await expect(cliGrant({ grant, extra: true }, 0)).rejects.toBeDefined();
    expect(await cliGrant({ grant }, 0)).toMatchObject({ status: 'applied', result: { version: 1 } });
    expect(items()[0]?.status).toBe('resolved');
    const target = bind(b, 'edit', 'both', [browser, credential]);
    const resolver = vi.fn(() => 'only-credential');
    const result = transact(tx => injectPeerGrants(tx, target.port, resolver));
    const reason = '本构建尚无浏览实例运行时（Stage-5 交付）';
    expect(result).toEqual({ status: 'ready', missing: [{ ...browser, reason }] });
    expect(resolver.mock.calls).toHaveLength(1);
    expect(resolver).toHaveBeenCalledWith(scope);
    transact(tx => {
      const attempt = tx.readRow(attemptRef(target.port.round.attemptId))!.value as RoundAttempt;
      const sink = vi.fn();
      expect(() => injectNamedCredential(tx, attempt, { round: target.port.round, scope, peer: first, inject: sink }, browser, 1, resolver))
        .toThrow('privacy.inject.resourceKind');
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(sink).not.toHaveBeenCalled();
    });
    expect([...target.environment]).toEqual([[name, 'only-credential']]);
    expect(scopedCredentialValue({ world, readRow: () => undefined }, { ...scope, ...browser })).toBeUndefined();
    const read = () => readOwnerGrants(world, { protocolMajor: 1, commandId: randomUUID(),
      method: 'privacy.listGrants', target: world, params: { scope: 'node', worldId: world.worldId, scopeId: 'edit' } }, caller, control, 1,
      async query => snapshotReader(db)(query));
    expect((await read()).grants).toEqual([{ grant: { ...scope, granted: true }, version: 1 },
      { grant: { ...scope, ...browser, granted: true }, version: 1, runtimeAvailability: { available: false, reason } }]);
    decide({ ...scope, ...browser, granted: false }, 1);
    expect((await read()).grants.map(row => [row.grant.granted, row.version])).toEqual([[true, 1], [false, 2]]);
    expect(() => grantRef({ ...scope, resourceKind: 'other' as never })).toThrow('grant.resourceKind');
  });
});

it('rejects a different holder or stale link and retires a prewarmed process after signed revocation', () => {
  const vars: Record<string, string> = {};
  return runWithTestCredentials(vars, () => {
    const b = pair(first);
    const scope = { ...credential, execution: first, scope: 'node' as const, worldId: world.worldId, scopeId: 'edit' };
    decide({ ...scope, granted: true });
    const target = bind(b, 'edit', 'editor');
    const { port } = target;
    for (const change of [{ encrypted: false }, { signal: AbortSignal.abort() }, { processKind: 'subsession' as const },
      { execution: { ...first, instanceId: 'other' } }, { scopeId: 'sales' }, { world: { ...world, worldId: 'other' } },
      { tree: { ...port.tree, launchId: 'other' } }, { round: { ...port.round, sessionId: 'other' } },
      { subject: { ...port.subject, peer: { ...port.subject.peer, fingerprint: 'f'.repeat(64) } } }]) {
      expect(() => deliver({ ...port, ...change })).toThrow();
    }
    const secret = marker('edit', first, vars);
    expect(deliver(port).status).toBe('ready');
    expect(target.environment.get(name)).toBe(secret);
    decide({ ...scope, granted: false }, 1);
    const subject = { ...b.subject, connectionGeneration: 2 };
    transact(tx => tx.apply(reconnectWorldPeer(tx, subject, world)));
    expect(() => deliver(port)).toThrow('devices.connectionGeneration');
    const restored = target.connect(subject);
    const resolve = vi.fn(() => secret);
    expect(transact(tx => injectPeerGrants(tx, restored, resolve))).toEqual({ status: 'replaceProcess', missing: [] });
    transact(tx => {
      const ref = attemptRef(port.round.attemptId);
      put(tx, ref, { ...tx.readRow(ref)!.value, state: 'released' });
    });
    const fresh = bind({ ...b, subject }, 'edit', 'editor');
    expect(transact(tx => injectPeerGrants(tx, fresh.port, resolve))).toMatchObject({ status: 'ready', missing: [
      { ...credential, resourceKind: 'credential', reason: 'notGranted', itemId: expect.any(String) }] });
    expect(resolve).not.toHaveBeenCalled();
    expect(fresh.environment.size).toBe(0);
  });
});

it('replaces a process that holds an older value once the owner replaces the registered credential\'s value', () => {
  const b = pair(first);
  decide({ ...credential, execution: first, scope: 'node', worldId: world.worldId, scopeId: 'edit', granted: true });
  setCredentialValue(0, 1, 0);
  const target = bind(b, 'edit', 'editor');
  expect(transact(tx => injectPeerGrants(tx, target.port, () => 'first-value'))).toEqual({ status: 'ready', missing: [] });
  expect(target.environment.get(name)).toBe('first-value');
  const reconnect = (connectionGeneration: number) => {
    const subject = { ...b.subject, connectionGeneration };
    transact(tx => tx.apply(reconnectWorldPeer(tx, subject, world)));
    return target.connect(subject);
  };
  const same = reconnect(2);
  expect(transact(tx => injectPeerGrants(tx, same, () => 'first-value'))).toEqual({ status: 'ready', missing: [] });
  setCredentialValue(1, 2, 1);
  const replaced = reconnect(3);
  expect(transact(tx => injectPeerGrants(tx, replaced, () => 'second-value'))).toEqual({ status: 'replaceProcess', missing: [] });
  expect(target.environment.get(name)).toBe('first-value');
});

it('removes a value its removal left in the keychain on the next try, and keeps the values of registered credentials', () => {
  const stored = new Map<string, { stamp: number; value: string }>();
  let locked = false;
  const vault: CredentialVault = {
    read: (key, stamp) => stored.get(key)?.stamp === stamp ? stored.get(key)!.value : undefined,
    write(key, stamp, value) { if ((stored.get(key)?.stamp ?? 0) <= stamp) stored.set(key, { stamp, value }); },
    remove(key, stamp) {
      if (locked) throw Error('locked');
      if ((stored.get(key)?.stamp ?? Infinity) <= stamp) stored.delete(key);
    },
  };
  const account = credentialKey(world, name), other = credentialKey(world, 'other');
  vault.write(account, setCredentialValue(0, 1, 0), 'account-value');
  vault.write(other, setCredentialValue(0, 1, 0, 'other'), 'other-value');
  // The owner's client failed to remove the value after this save.
  setCredentialValue(1, 0, 1);
  locked = true;
  removeLeftoverCredentialValues(db, world, vault);
  expect(stored.has(account)).toBe(true);
  locked = false;
  removeLeftoverCredentialValues(db, world, vault);
  expect([...stored.keys()]).toEqual([other]);
  vault.write(account, setCredentialValue(0, 1, 2), 'registered-again');
  removeLeftoverCredentialValues(db, world, vault);
  expect(new Map([...stored].map(([key, item]) => [key, item.value]))).toEqual(new Map([[other, 'other-value'], [account, 'registered-again']]));
});

function refuse(item: InboxItem) {
  const handler = inboxHandlers({ trustedOwner: identity => identity === caller,
    canReadSource: (_tx, viewer, source) => canReadEvidence(db, viewer, source) })['inbox.reply'];
  const reply = command('inbox.reply', { kind: 'decision', option: '拒绝', itemId: item.itemId,
    causeKind: 'message', causeId: item.sourceId, messageId: randomUUID() }, 1);
  expect(execute(writer, reply, caller, handler)).toMatchObject({ status: 'applied', result: { status: 'resolved', version: 2 } });
}

function release(port: PeerGrantPort) {
  transact(tx => {
    const ref = attemptRef(port.round.attemptId);
    put(tx, ref, { ...tx.readRow(ref)!.value, state: 'released' });
  });
}

it('keeps a chat refusal separate from consent and resolves outstanding items on signed revocation', () => {
  const b = pair(first);
  const approved = { ...credential, execution: first, scope: 'node' as const, worldId: world.worldId, scopeId: 'edit', granted: true };
  decide(approved);
  const one = bind(b, 'edit', 'editor'), two = bind(b, 'edit', 'producer');
  for (const target of [one, two]) {
    transact(tx => {
      put(tx, { domain: 'organization.role', id: target.port.round.role.roleId }, { displayName: target.port.round.role.roleId,
        scope: 'node', worldId: world.worldId, scopeId: 'edit' });
      expect(injectPeerGrants(tx, target.port, () => undefined)).toMatchObject({ status: 'ready', missing: [
        { credentialRef: name, reason: 'credentialUnavailable', itemId: expect.any(String) }] });
    });
  }
  const original = items().find(i => i.conversationId === one.conversationId)!;
  refuse(original);
  const replay = transact(tx => injectPeerGrants(tx, one.port, () => undefined));
  expect(replay.missing[0]?.itemId).toBe(original.itemId);
  expect(items()).toHaveLength(2);
  expect(transact(tx => tx.readRow(grantRef(approved)))).toMatchObject({ version: 1, value: { granted: true } });
  decide({ ...approved, granted: false }, 1);
  expect(items().find(i => i.itemId === original.itemId)).toMatchObject({ version: 2, responses: [{ option: '拒绝' }] });
  expect(items().find(i => i.conversationId === two.conversationId)).toMatchObject({ version: 2, status: 'resolved',
    body: expect.stringContaining('本人已撤销授权') });
});

it('keeps retries idempotent but opens a replyable item for a new source after a timer or refusal', () => {
  const device = pair(first);
  const role = 'editor';
  transact(tx => put(tx, { domain: 'organization.role', id: role }, { displayName: role, scope: 'node', worldId: world.worldId, scopeId: 'edit' }));
  const timer = bind(device, 'edit', role, [credential], 'timer');
  const itemId = (port: PeerGrantPort) => deliver(port).missing[0]!.itemId!;
  const timerId = itemId(timer.port);
  expect(items().find(i => i.itemId === timerId)?.origin).toBeUndefined();
  release(timer.port);
  const chat = bind(device, 'edit', role);
  const chatId = itemId(chat.port);
  expect(chatId).not.toBe(timerId);
  expect(items().find(i => i.itemId === chatId)?.origin?.conversationId).toBe(chat.conversationId);
  release(chat.port);
  const pending = bind(device, 'edit', role);
  expect(itemId(pending.port)).toBe(chatId);
  refuse(items().find(i => i.itemId === chatId)!);
  expect(itemId(pending.port)).toBe(chatId);
  expect(items()).toHaveLength(2);
  release(pending.port);
  const next = bind(device, 'edit', role);
  const newId = itemId(next.port);
  expect(newId).not.toBe(chatId);
  expect(items().find(i => i.itemId === newId)).toMatchObject({ status: 'open', origin: { conversationId: next.conversationId } });
  expect(itemId(next.port)).toBe(newId);
  decide({ ...credential, execution: first, scope: 'node', worldId: world.worldId, scopeId: 'edit', granted: true });
  expect(items().filter(i => i.itemId === timerId || i.itemId === newId).map(i => i.status)).toEqual(['resolved', 'resolved']);
});

it('checks the resident process even for a world round with no credential requests', () => {
  const device = pair(first);
  expect(() => bind(device, undefined, 'ceo', [credential])).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  const { port } = bind(device, undefined, 'ceo', []);
  expect(deliver(port)).toEqual({ status: 'ready', missing: [] });
  expect(deliver({ ...port, resident: 'unknown' }).status).toBe('replaceProcess');
  expect(deliver({ ...port, resident: { placement: { ...port, scope: 'node', scopeId: 'edit' },
    credentials: [{ credentialRef: name, version: 1 }] } }).status).toBe('replaceProcess');
  expect(() => transact(tx => freezePeerGrants(tx, port.round, [browser]))).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
});

it('checks every resident credential version and its original business and session', () => {
  const device = pair(first);
  const grant = { ...credential, execution: first, scope: 'node' as const, worldId: world.worldId, scopeId: 'edit', granted: true };
  decide(grant);
  decide(grant, 1);
  const { port } = bind(device, 'edit', 'editor');
  const current = { credentialRef: name, version: 2 };
  expect(deliver({ ...port, resident: { placement: port, credentials: [current, current] } }).status).toBe('ready');
  for (const credentials of [[{ ...current, version: 1 }, current], [current, { ...current, version: 1 }]]) {
    expect(deliver({ ...port, resident: { placement: port, credentials } }).status).toBe('replaceProcess');
  }
  for (const placement of [{ ...port, scopeId: 'sales' }, { ...port, round: { ...port.round, sessionId: 'previous' } }]) {
    expect(deliver({ ...port, resident: { placement, credentials: [current] } }).status).toBe('replaceProcess');
  }
});

it('stops before resolving another secret on disconnect and audits an uncertain handoff', () => {
  const device = pair(first);
  const grant = { ...credential, execution: first, scope: 'node' as const, worldId: world.worldId, scopeId: 'edit', granted: true };
  const secondRef = { credentialRef: 'second' };
  decide(grant);
  decide({ ...grant, ...secondRef });
  const { port } = bind(device, 'edit', 'editor', [credential, secondRef]);
  const abort = new AbortController();
  const resolve = vi.fn(() => 'test-value');
  const result = transact(tx => injectPeerGrants(tx, { ...port, signal: abort.signal, inject(...args) {
    port.inject(...args);
    abort.abort();
  } }, resolve));
  expect(result.status).toBe('replaceProcess');
  expect(resolve).toHaveBeenCalledTimes(1);
  const audit = () => snapshotReader(db)({ domains: ['privacy.injectionAudit'] }).rows.map(r => r.row.value);
  const fresh = bind(device, 'edit', 'other', [secondRef]);
  const unknown = transact(tx => injectPeerGrants(tx, { ...fresh.port, inject() { throw Error('handoff lost'); } }, resolve));
  expect(unknown.status).toBe('replaceProcess');
  expect(audit()).toContainEqual(expect.objectContaining({ attemptId: fresh.port.round.attemptId, result: 'effectUnknown' }));
});

it('records a denial audit for a frozen credential whose version changed', () => {
  const { port } = bind(pair(first), 'edit', 'editor');
  decide({ ...credential, execution: first, scope: 'node', worldId: world.worldId, scopeId: 'edit', granted: true });
  const resolve = vi.fn(() => 'test-value');
  expect(transact(tx => injectPeerGrants(tx, port, resolve)).missing).toEqual([{ ...credential, resourceKind: 'credential', reason: 'grantChanged' }]);
  expect(resolve).not.toHaveBeenCalled();
  expect(snapshotReader(db)({ domains: ['privacy.injectionAudit'] }).rows.map(r => r.row.value)).toMatchObject([
    { attemptId: port.round.attemptId, authorizationVersion: 1, result: 'notGranted' }]);
  expect(items()).toHaveLength(0);
});

it('authenticates before rejecting and auditing an invalid direct grant request', () => {
  const grant = { ...credential, scope: 'node' as const, worldId: world.worldId, scopeId: 'edit', execution: first, granted: true };
  const change = command('privacy.setGrant', { grant });
  const signed = { ...change, params: { proof: proof(change, scopeGrantKeys(grant).targetId), grant: { ...grant, resourceKind: 'unknown' as never } } };
  expect(executeSetGrant(writer, signed, caller, undefined, now)).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
  expect(executeSetGrant(writer, signed, caller, control, now)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
  const rows = snapshotReader(db)({ domains: ['owner.audit', 'owner.decision', 'privacy.grant', 'privacy.browserIdentityGrant'] }).rows;
  expect(rows.map(r => [r.ref.domain, r.row.value.result, r.row.value.commandId])).toEqual([
    ['owner.audit', 'denied', signed.commandId], ['owner.audit', 'denied', signed.commandId]]);
});
