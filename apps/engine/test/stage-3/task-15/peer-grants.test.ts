import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonicalJson, type InstanceAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { isChallengeControl, ownerChallengeBytes, scopeGrantKeys, type InboxItem, type OwnerChallenge, type ScopeGrant } from '@rawdesk/contracts/owner';
import { getValidator as devicesValidator } from '@rawdesk/contracts/devices/validate';
import type { TrustSubject } from '@rawdesk/contracts/devices';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import { challengeRequest, executeCompanyTrustChange, executeSetGrant, issueOwnerChallenge, readOwnerGrants } from '@rawdesk/command-runtime/owner-authorize';
import { execute } from '@rawdesk/command-runtime/execute';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { companyPairings, reconnectCompanyPeer, trustRef } from '@rawdesk/privacy/device-trust';
import { injectNamedCredential } from '@rawdesk/privacy/injection';
import { grantRef } from '@rawdesk/privacy/grant';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { canReadEvidence, readCompanyView } from '../../../src/runtime/company-views.js';
import { scopedCredentialValue } from '../../../src/execution/boundary-credentials.js';
import { freezePeerGrants, injectPeerGrants, type PeerGrantPort } from '../../../src/execution/peer-grants.js';
import { attemptRef, intentRef, put, type MailIntent } from '../../../src/execution/wake.js';

const source = { deviceId: 'A', instanceId: 'host' };
const company = { ...source, companyId: 'studio' };
const caller = { source, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const owner = { ...company, kind: 'owner' as const, subjectId: 'owner' };
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const control = { address: source, controlId: 'test-control', publicKey: keys.publicKey };
const first = { deviceId: 'B', instanceId: 'one' }, second = { deviceId: 'C', instanceId: 'two' };
const name = 'account', credential = { credentialRef: name }, browser = { ...credential, resourceKind: 'browserIdentity' } as const;
const now = () => 1000;
let root: string;
let db: ReturnType<typeof openCompanyDatabase>;
let writer: ReturnType<typeof companyTransactions>;
const channels = new Set<MessageChannel>();
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rawdesk-peer-grants-'));
  mkdirSync(join(root, 'host'));
  db = openCompanyDatabase({ path: join(root, 'host', 'company.db'), company, testSkipFullfsync: true });
  writer = companyTransactions(db, company);
});
afterEach(() => {
  try {
    for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
    channels.clear();
    db?.close();
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
});

function command<M extends string, P extends Record<string, unknown>>(method: M, params: P, expectedVersion = 0) {
  return { protocolMajor: 1, commandId: randomUUID(), method, params, target: company, expectedVersion };
}

function transact<T>(work: (tx: WriteTransaction) => T): T {
  const request = command('test', {});
  const receipt = writer.commit(request, caller, tx => ({ commandId: request.commandId, status: 'applied',
    commitSequence: tx.commitSequence, result: { value: work(tx) } }));
  if ('error' in receipt) throw Error(receipt.error.location);
  return receipt.result.value;
}

function proof(request: WireCommandEnvelope, target: string) {
  const receipt = issueOwnerChallenge(writer, { protocolMajor: 1, commandId: randomUUID(), target: company,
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
  const subject: TrustSubject = { peer: { address, mode: 'executor', allowedCompanies: [company],
    fingerprint: createHash('sha256').update(key).digest('hex') }, connectionGeneration: 1 };
  writeFileSync(join(deviceRoot, 'identity.json'), JSON.stringify(subject.peer));
  const pairings = companyPairings(company, now);
  const pairingId = randomUUID();
  transact(tx => pairings.observe(tx, { pairingId, subject }));
  const request = command('devices.pair', { subject, pairingId });
  const ref = trustRef(address);
  const signed = { ...request, params: { ...request.params, proof: proof(request, ref.domain + ':' + ref.id) } };
  expect(executeCompanyTrustChange(writer, signed, caller, control, pairings, now).status).toBe('applied');
  return { subject, key };
}

// Independent instance root and a paired, authenticated in-memory channel per root process.
// The receiving endpoint has its own placement, session key, and resident environment.
function bind(device: ReturnType<typeof pair>, businessId: string, roleId: string,
  requests: Parameters<typeof freezePeerGrants>[2] = [credential]) {
  const execution = device.subject.peer.address;
  const role = { ...company, roleId };
  const round = { role, attemptId: randomUUID(), roundId: randomUUID(), sessionId: randomUUID(), occupancyGeneration: 1 };
  const tree = { treeId: randomUUID(), launchId: randomUUID(), treeGeneration: 1 };
  const placement = { company, execution, businessId, round, tree };
  const conversationId = 'owner/' + roleId;
  const origin = command('conversation.send', {});
  const messageId = origin.commandId;
  transact(tx => {
    const attempt: RoundAttempt<'wire'> = { state: 'starting', tree, binding: { businessId, round, execution,
      accountConfigVersion: '1', accountRef: 'vendor', accountWindowIds: [], driverVersion: '1', grantVersion: 0,
      model: 'model', relationVersion: 1, ruleVersion: 0, settingsVersion: '1' } };
    const intent: MailIntent = { round, tree, execution, workspace: { ownerDeviceId: execution.deviceId, rootId: 'w', relativePath: '.' },
      scope: { scope: 'business', companyId: company.companyId, businessId }, conversationId, causeId: messageId,
      commandId: origin.commandId, intentId: randomUUID(), messageIds: [messageId], credentials: [] };
    put(tx, attemptRef(round.attemptId), attempt);
    put(tx, intentRef(round.attemptId), intent);
    put(tx, { domain: 'conversations.message', id: messageId }, { businessId, conversationId, messageId,
      commandId: origin.commandId, workspace: intent.workspace, body: '开始', sender: owner, recipients: [role], memberVersion: 1, commitSequence: tx.commitSequence });
    freezePeerGrants(tx, round, requests);
  });
  const environment = new Map<string, string>();
  const resident: { credentialRef: string; version: number }[] = [];
  function connect(subject: TrustSubject) {
    const channel = new MessageChannel();
    channels.add(channel);
    const receiverIdentity = JSON.parse(readFileSync(join(root, execution.instanceId, 'identity.json'), 'utf8'));
    expect(receiverIdentity).toEqual(subject.peer);
    const receiverBinding = canonicalJson({ ...placement, generation: subject.connectionGeneration });
    const port: PeerGrantPort = { ...placement, subject, connectionGeneration: subject.connectionGeneration, trustVersion: 1,
      encrypted: true, signal: new AbortController().signal, processKind: 'root', resident: { placement, credentials: resident },
      inject(credentialRef, value, version) {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', device.key, iv);
        const { company, execution, businessId, round, tree, connectionGeneration: generation } = this;
        cipher.setAAD(Buffer.from(canonicalJson({ company, execution, businessId, round, tree, generation })));
        const payload = JSON.stringify({ credentialRef, value, version });
        channel.port1.postMessage({ iv, bytes: Buffer.concat([cipher.update(payload), cipher.final()]), tag: cipher.getAuthTag() });
        const packet = receiveMessageOnPort(channel.port2)!.message;
        const receiver = createDecipheriv('aes-256-gcm', device.key, packet.iv);
        receiver.setAuthTag(packet.tag);
        receiver.setAAD(Buffer.from(receiverBinding));
        const accepted = JSON.parse(Buffer.concat([receiver.update(packet.bytes), receiver.final()]).toString());
        environment.set(accepted.credentialRef, accepted.value);
        resident.push({ credentialRef: accepted.credentialRef, version: accepted.version });
      } };
    return port;
  }
  return { port: connect(device.subject), connect, environment, conversationId };
}

function deliver(port: PeerGrantPort) { return transact(tx => injectPeerGrants(tx, port)); }

function marker(businessId: string, execution: InstanceAddress) {
  const value = 'SECRET-' + randomUUID();
  const hash = createHash('sha256').update(JSON.stringify([company.companyId, businessId, execution.deviceId, execution.instanceId, name])).digest('hex');
  vi.stubEnv('RAWDESK_CREDENTIAL_' + hash, value);
  return value;
}

function items() {
  return snapshotReader(db)({ domains: ['owner-inbox.item'] }).rows.map(row => row.row.value as InboxItem<'wire'>);
}

it('delivers exactly one scoped value, keeps missing rounds ready, and closes the same chat and inbox decisions', () => {
  const b = pair(first), c = pair(second);
  const marks = [marker('edit', first), marker('sales', first), marker('edit', second)];
  decide({ ...credential, businessId: 'edit', execution: first, granted: true });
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
      const read = (method: string, params: Record<string, unknown>, target = company) =>
        readCompanyView(db, tx, { request: { protocolMajor: 1, commandId: randomUUID(), method, target, params },
          caller, trustedOwner: true });
      const itemId = result.missing[0]!.itemId!;
      const item = read('inbox.read', { itemId });
      expect(item).toMatchObject({ status: 'open', kind: 'decision', origin: { conversationId: target.conversationId }, recipient: owner });
      expect(read('inbox.list', { businessId: target.port.businessId })).toMatchObject({ items: expect.arrayContaining([item]) });
      expect(read('conversation.read', { conversationId: target.conversationId }, target.port.round.role)).toMatchObject({ itemIds: [itemId] });
    });
  }
  expect(items()).toHaveLength(3);
  decide({ ...credential, businessId: 'sales', execution: first, granted: true });
  expect(items().filter(i => i.businessId === 'sales').map(i => i.status)).toEqual(['resolved', 'resolved']);
  decide({ ...credential, businessId: 'edit', execution: second, granted: false });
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

// Exercise the installed CLI signing path. The test control independently verifies
// the displayed operation digest, then uses the same registered P-256 key as the writer.
async function cliGrant(params: Record<string, unknown>, version: number) {
  const cli = createRequire(import.meta.url)('../../../../cli/target/src/owner.js');
  const dispatch = (request: WireCommandEnvelope) => {
    if (request.method === 'owner.challenge') return issueOwnerChallenge(writer,
      request as Parameters<typeof issueOwnerChallenge>[1], caller, control, now);
    expect(devicesValidator()(request)).toBe(true);
    return executeSetGrant(writer, request as Parameters<typeof executeSetGrant>[1], caller, control, now);
  };
  return cli.runOwnerCli(['owner', 'set-grant', '--instance', source.instanceId, '--company', company.companyId,
    '--expected-version', String(version), '--params', JSON.stringify(params)], (id: string) => expect(id).toBe(source.instanceId), {
    connectLocal: async () => ({ instance: source, command: dispatch }),
    ensureOwnerRegistration: async () => control.controlId,
    signOwnerChallenge: async (_endpoint: unknown, challenge: OwnerChallenge, details: string) => {
      expect(isChallengeControl({ ...control, principal: 'owner' }, company, challenge)).toBe(true);
      expect(challenge.request.operationDigest).toBe(createHash('sha256').update(details).digest('hex'));
      return { challenge, signature: sign('sha256', ownerChallengeBytes(challenge), keys.privateKey).toString('base64') };
    },
  });
}

it('keeps same-name browser consent separate and never resolves it as a credential', async () => {
  const b = pair(first);
  const scope = { businessId: 'edit', execution: first, credentialRef: name };
  marker('edit', first);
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
    const attempt = tx.readRow(attemptRef(target.port.round.attemptId))!.value as RoundAttempt<'wire'>;
    const sink = vi.fn();
    expect(() => injectNamedCredential(tx, attempt, { ...target.port, peer: first, inject: sink }, browser, 1, resolver))
      .toThrow('privacy.inject.resourceKind');
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(sink).not.toHaveBeenCalled();
  });
  expect([...target.environment]).toEqual([[name, 'only-credential']]);
  expect(scopedCredentialValue(company.companyId, { ...scope, ...browser })).toBeUndefined();
  const read = () => readOwnerGrants(company, { protocolMajor: 1, commandId: randomUUID(),
    method: 'privacy.listGrants', target: company, params: { businessId: 'edit' } }, caller, control, 1,
    async query => snapshotReader(db)(query));
  expect((await read()).grants).toEqual([{ grant: { ...scope, granted: true }, version: 1 },
    { grant: { ...scope, ...browser, granted: true }, version: 1, runtimeAvailability: { available: false, reason } }]);
  decide({ ...scope, ...browser, granted: false }, 1);
  expect((await read()).grants.map(row => [row.grant.granted, row.version])).toEqual([[true, 1], [false, 2]]);
  expect(() => grantRef({ ...scope, resourceKind: 'other' as never })).toThrow('grant.resourceKind');
});

it('rejects a different holder or stale link and retires a prewarmed process after signed revocation', () => {
  const b = pair(first);
  const scope = { ...credential, execution: first, businessId: 'edit' };
  decide({ ...scope, granted: true });
  const target = bind(b, 'edit', 'editor');
  const { port } = target;
  for (const change of [{ encrypted: false }, { signal: AbortSignal.abort() }, { processKind: 'subsession' as const },
    { execution: { ...first, instanceId: 'other' } }, { businessId: 'sales' }, { company: { ...company, companyId: 'other' } },
    { tree: { ...port.tree, launchId: 'other' } }, { round: { ...port.round, sessionId: 'other' } },
    { subject: { ...port.subject, peer: { ...port.subject.peer, fingerprint: 'f'.repeat(64) } } }]) {
    expect(() => deliver({ ...port, ...change })).toThrow();
  }
  const secret = marker('edit', first);
  expect(deliver(port).status).toBe('ready');
  expect(target.environment.get(name)).toBe(secret);
  decide({ ...scope, granted: false }, 1);
  const subject = { ...b.subject, connectionGeneration: 2 };
  transact(tx => tx.apply(reconnectCompanyPeer(tx, subject, company)));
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

it('keeps a chat refusal separate from consent and resolves outstanding items on signed revocation', () => {
  const b = pair(first);
  const approved = { ...credential, execution: first, businessId: 'edit', granted: true };
  decide(approved);
  const one = bind(b, 'edit', 'editor'), two = bind(b, 'edit', 'producer');
  for (const target of [one, two]) {
    transact(tx => {
      put(tx, { domain: 'organization.role', id: target.port.round.role.roleId }, { displayName: target.port.round.role.roleId,
        scope: 'business', businessId: 'edit' });
      expect(injectPeerGrants(tx, target.port, () => undefined)).toMatchObject({ status: 'ready', missing: [
        { credentialRef: name, reason: 'credentialUnavailable', itemId: expect.any(String) }] });
    });
  }
  const original = items().find(i => i.conversationId === one.conversationId)!;
  const handler = inboxHandlers({ trustedOwner: identity => identity === caller,
    canReadSource: (_tx, viewer, source) => canReadEvidence(db, viewer, source) })['inbox.reply'];
  const reply = command('inbox.reply', { kind: 'decision', option: '拒绝', itemId: original.itemId,
    causeKind: 'message', causeId: original.sourceId, messageId: randomUUID() }, 1);
  expect(execute(writer, reply, caller, handler)).toMatchObject({ status: 'applied', result: { status: 'resolved', version: 2 } });
  expect(transact(tx => tx.readRow(grantRef(approved)))).toMatchObject({ version: 1, value: { granted: true } });
  decide({ ...approved, granted: false }, 1);
  expect(items().find(i => i.itemId === original.itemId)).toMatchObject({ version: 2, responses: [{ option: '拒绝' }] });
  expect(items().find(i => i.conversationId === two.conversationId)).toMatchObject({ version: 2, status: 'resolved',
    body: expect.stringContaining('本人已撤销授权') });
});
