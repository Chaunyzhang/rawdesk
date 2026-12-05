import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { duplexPair } from 'node:stream';
import { expect, it } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { issueSessionToken, revokeSessionTokens, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { CompanyAddress, ConversationSnapshot, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameCompany, type PeerIdentity, type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { AssignmentView, ChunkManifest, SessionToken } from '@rawdesk/contracts/work';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { readCompanyTrust, reconnectCompanyPeer, requireCompanyPeer, trustRef } from '@rawdesk/privacy/device-trust';
import { companyMutations } from '../../../src/execution/company-commands.js';
import { companyPeerMail } from '../../../src/execution/peer-receive.js';
import { peerMailCommits, peerMailWriter, type PeerMailTransport } from '../../../src/execution/peer-mail.js';
import { peerAssignment, type AssignmentRead } from '../../../src/execution/peer-mail-read.js';
import { callCli, createSessionTools } from '../../../src/mcp/server.js';
import { createSessionIdentity } from '../../../src/mcp/identity.js';
import { conversationViewer, readCompanyView } from '../../../src/runtime/company-views.js';
import { groups } from '../../../src/runtime/readers.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../../src/server.js';
import { applyFinalCollection, readFinalChanges, readFinalPosition, resolveFinalChange } from '../../../src/memory/consume-final.js';
import { mailEvidence } from '../../../src/memory/mail-evidence.js';
import { A, B, editor, proofCompany } from './fixture.js';

function identity({ companyId, ...address }: CompanyAddress) {
  const { privateKey: key, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = spkiFingerprint(spki);
  const peer: PeerIdentity = { address, companyId, mode: 'company', fingerprint };
  return { peer, identity: { key, publicKey: spki, fingerprint } };
}

const authorA = identity(A), authorB = identity(B);
const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const manifest: ChunkManifest = { uploadId: 'upload-brief', byteLength: 3, chunks: [{ offset: 0, length: 3, digest }],
  asset: { scope: { scope: 'company', companyId: A.companyId }, version: { artifactId: 'brief', version: 1, holder: authorA.peer.address, digest } } };
const presets = resolve(import.meta.dirname, '../../../../../presets');
const operations = { 'devices.receiveMail': { kind: 'command', version: 1 }, 'devices.acknowledgeMail': { kind: 'command', version: 1 } } as const;

function open(root: string, local: ReturnType<typeof identity>, remote: ReturnType<typeof identity>,
  company: CompanyAddress, sourceGeneration: number, dial?: Parameters<typeof createLanNode>[3]) {
  const store = proofCompany(root, company);
  const { db, workspace, owner } = store;
  const writer = peerMailCommits(store.writer, (): void => mailbox.notify());
  const commit = companyCommit(writer, company, owner);
  const role = editor(company);
  commit('fixture.trust', tx => tx.apply({ rows: [{ ref: trustRef(remote.peer.address), expectedVersion: 0, next: { version: 1,
    value: { peer: remote.peer, connectionGeneration: 1, paired: true, decisionId: 'fixture-pair' } } }] }));
  const tokens = db.prepare("SELECT value_json FROM current_rows WHERE domain='session.token' AND id=?");
  const sessions = createSessionIdentity(digest => {
    const row = tokens.get(digest);
    return row && JSON.parse(String(row.value_json)) as SessionToken;
  }, () => []);
  function token(generation: number, old?: string) {
    return commit('fixture.occupant', tx => {
      if (old) tx.apply(revokeSessionTokens(tx, [sessionDigest(old)], `session-${generation - 1}`));
      const sessionId = `session-${generation}`;
      const seat = { domain: 'occupancy.current', id: role.roleId };
      const current = tx.readRow(seat)!;
      tx.apply({ rows: [{ ref: seat, expectedVersion: current.version, next: { version: current.version + 1,
        value: { occupancyGeneration: generation, sessionId } } }] });
      const issued = issueSessionToken({ role, execution: local.peer.address, occupancyGeneration: generation, sessionId,
        scope: 'company', companyId: company.companyId, tree: { launchId: sessionId, treeId: sessionId, treeGeneration: generation } });
      tx.apply(issued.changes);
      return issued.secret;
    });
  }
  let secret = token(1);
  const readRow = db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?');
  const tx = { company, readRow(ref: { domain: string; id: string }) {
    const row = readRow.get(ref.domain, ref.id); return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
  } };
  let droppedReply: { commandId: string; connected: Promise<void> } | undefined;
  let lastOnline: Promise<unknown> = Promise.resolve();
  const routed: string[] = [];
  let wakes = 0;
  const publications: number[] = [];
  const transport: PeerMailTransport = { async control(target, signal) {
    signal.throwIfAborted();
    if (!sameCompany(target, { ...remote.peer.address, companyId: remote.peer.companyId! })) throw localFailure('PEER_IDENTITY_MISMATCH');
    const connection = node.control(remote.peer);
    if (!connection) throw localFailure('HOST_OFFLINE');
    return connection;
  }, send(target, generation, wire, signal) {
    if (!sameCompany(target, wire.target as CompanyAddress)) throw localFailure('PEER_IDENTITY_MISMATCH');
    return node.requestOnControl(remote.peer, generation, 'command', wire, signal);
  } };
  const createWriter = () => peerMailWriter({ db, company, state: { active: true, closing: false, relinquished: false },
    mailbox: companyPeerMail(db, company, writer, commit), commit, sourceGeneration, transport,
    publish: sequence => publications.push(sequence), wake: () => { wakes++; },
    manifest: (_tx, _caller, asset) => sameCompany(company, A) && asset.version.digest === digest ? manifest : undefined,
  });
  let mailbox = createWriter();
  const ports: LanPorts = {
    read: peer => readCompanyTrust(tx, peer),
    reconnect(subject, addressed) {
      return commit('devices.connection', writerTx => {
        writerTx.apply(reconnectCompanyPeer(writerTx, subject, addressed));
        const record = readCompanyTrust(writerTx, subject.peer.address)!;
        return { connectionGeneration: record.connectionGeneration, trustVersion: record.version };
      });
    },
    require: (subject, addressed, binding) => requireCompanyPeer(tx, subject, addressed, binding),
    exchange() { throw new Error('fixture starts paired'); }, observe() { throw new Error('fixture starts paired'); }, disconnect() {},
    changed(subject, binding, online) {
      if (online) lastOnline = mailbox.trust(async () => undefined)({ action: 'changed', observation: { ...binding, peer: subject.peer, state: 'online' } });
    },
    operations,
    async *deliver(_kind, wire, hello) {
      routed.push(wire.commandId);
      const result = await mailbox.incoming({ method: wire.method, hello, payload: wire.params.payload });
      if (droppedReply?.commandId === wire.commandId) {
        await droppedReply.connected;
        droppedReply = undefined;
        node.disconnect(remote.peer); // drop the reply after the real receiving transaction
      }
      yield result;
    },
  };
  const node = createLanNode(local.peer, local.identity, ports, dial, sourceGeneration);
  function read(wire: WireCommandEnvelope, caller: AuthenticatedCaller) {
    if (wire.method === 'assignments.read') return peerAssignment(db, conversationViewer(company, caller, caller.principal === 'owner'),
      wire as AssignmentRead, company).received;
    return readCompanyView(db, tx, { request: wire, caller, trustedOwner: caller.principal === 'owner' });
  }
  function call(method: string, commandId: string, params: Record<string, unknown>, override?: string, expectedVersion?: number) {
    const assignments = assignmentHandlers({ peerMail: mailbox.services, sessions, artifacts: { registered: () => undefined },
      settingsFor() { throw new Error('Unexpected placement'); } });
    const commands = { ...assignments, ...companyMutations(db, mailHandlers(presets, company), () => true, mailbox.services) };
    const handlers = new Map<string, (request: WireCommandEnvelope, caller: AuthenticatedCaller) => Promise<unknown>>(Object.entries(commands).map(([name, handler]) => [name, async (request: WireCommandEnvelope, caller: AuthenticatedCaller) =>
      execute(writer, request, caller, handler)]));
    for (const name of ['assignments.read', 'conversation.read', 'conversation.deliveryStatus']) handlers.set(name, async (wire, caller) => read(wire, caller));
    const cli = createSessionTools(groups, handlers);
    return callCli(cli, sessions, override ?? secret, local.peer.address, local.peer.address, { method, commandId,
      params, target: method === 'conversation.send' ? company : role, protocolMajor: 1, ...(expectedVersion !== undefined && { expectedVersion }) });
  }
  return { ...store, commit, role, node, call, read, tx, routed, publications,
    get wakes() { return wakes; }, get token() { return secret; },
    mail: () => readCompanyView(db, tx, { request: { method: 'conversation.read', commandId: 'mail', params: {}, target: role,
      protocolMajor: 1 }, caller: owner, trustedOwner: true }) as ConversationSnapshot<'wire'>,
    async settle() { await lastOnline; await mailbox.kick(); },
    restartWriter() { mailbox.close(); mailbox = createWriter(); },
    replace() { secret = token(2, secret); }, drop(commandId: string, connected: Promise<void>) { droppedReply = { commandId, connected }; },
    async close() { mailbox.close(); await node.close(); await store.close(); },
    workspace,
  };
}

function result<T>(reply: unknown) {
  const receipt = reply as Receipt;
  if ('error' in receipt) throw new Error(JSON.stringify(receipt.error));
  return receipt.result as T;
}

function collect(holder: ReturnType<typeof open>) {
  const unexpected = () => { throw new Error('Unexpected collection source'); };
  const evidence: Parameters<typeof resolveFinalChange>[2] = { mail: mailEvidence(holder.db, holder.company.companyId),
    event: () => [], round: unexpected, owner: unexpected, approval: unexpected };
  const changes = readFinalChanges(holder.db, 0);
  const sequences = [...new Set(changes.map(change => change.commitSequence))];
  let after = 0;
  for (const sequence of sequences) {
    const entries = changes.filter(change => change.commitSequence === sequence).flatMap(change => resolveFinalChange(holder.db, change, evidence));
    after = holder.commit('memory.collectFinal', tx => applyFinalCollection(tx, { after, sequence, entries })).throughSequence;
  }
  expect(readFinalPosition(holder.db)).toEqual({ throughSequence: sequences.at(-1) });
}

it('dispatches from a local role, returns while offline, and replays the original on a new authenticated link', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-9-mail-'));
  let a: ReturnType<typeof open> | undefined, b: ReturnType<typeof open> | undefined;
  try {
    b = open(root, authorB, authorA, B, 7);
    const receiver = b.node;
    a = open(root, authorA, authorB, A, 3, () => {
      const [local, remote] = duplexPair();
      local.once('close', () => remote.destroy()); remote.once('close', () => local.destroy());
      receiver.acceptStream(remote);
      return local;
    });
    const link = (generation: number) => a!.node.connect('wss://company-b.invalid', authorB.peer, generation).catch(cause => {
      throw new Error('Connecting generation ' + generation, { cause });
    });
    a.commit('fixture.group', tx => tx.apply({ rows: [{ ref: { domain: 'organization.business', id: 'editorial' }, expectedVersion: 0,
      next: { version: 1, value: { organization: { archived: false, values: { executionScope: { scope: 'company', companyId: A.companyId },
        relations: [{ relationId: 'member', kind: 'member', from: { kind: 'role', id: a!.role.roleId }, to: { kind: 'node', id: 'editorial' } }] } } } } }] }));
    const view = result<AssignmentView<'wire'>>(await a.call('assignments.dispatch', 'dispatch', { dispatch: {
      conversationId: 'draft', messageId: 'brief', body: '修订原稿', groupId: 'editorial', offeredTo: b.role, workspace: a.workspace,
    }, attachments: [manifest.asset] }));
    expect(view.remoteOriginal?.origin.role).toEqual(a.role);
    expect(await a.call('conversation.deliveryStatus', 'local-accept', { commandId: 'dispatch' })).toMatchObject({ peerDeliveries: [
      { waitingForPeer: true, confirmedThrough: 0, attachments: [{ state: 'pending' }] },
    ] });
    await link(2);
    await a.settle();
    const letter = b.mail().messages.find(mail => mail.body === '修订原稿')!;
    const read = await b.call('assignments.read', 'read-from-mail', { assignmentId: letter.causeId }) as AssignmentView<'wire'>;
    expect(read.remoteOriginal).toEqual(view.remoteOriginal);
    expect(read.assignment.groupId).toBe('editorial');
    expect(await b.call('assignments.read', 'read-qualified', { original: read.remoteOriginal })).toMatchObject({
      remoteOriginal: read.remoteOriginal, assignment: { groupId: 'editorial' },
    });
    expect(read.attachments).toBeUndefined();
    expect(await b.call('conversation.deliveryStatus', 'received', { source: A, sourceGeneration: 3, commandId: 'dispatch' })).toMatchObject({
      messages: [], peerDeliveries: [{ confirmedThrough: 1, attachments: [{ state: 'pending' }], roles: [{ status: 'pending', recipient: b.role }] }],
    });
    expect(await b.call('conversation.deliveryStatus', 'wrong-source', { source: B, sourceGeneration: 3, commandId: 'dispatch' })).not.toHaveProperty('peerDeliveries');
    expect(b.db.prepare("SELECT id FROM current_rows WHERE domain='artifacts.version'").all()).toEqual([]);
    const deliveryRef = JSON.stringify([letter.messageId, b.role.roleId]);
    b.commit('fixture.receivedInput', tx => {
      const ref = { domain: 'conversations.delivery', id: deliveryRef }, receipt = tx.readRow(ref)!;
      tx.apply({ rows: [{ ref, expectedVersion: receipt.version, next: { version: receipt.version + 1,
        value: { ...receipt.value, status: 'consumed', commitSequence: tx.commitSequence } } }] });
    });
    await b.settle();
    expect(await a.call('conversation.deliveryStatus', 'peer-consumed', { commandId: 'dispatch' })).toMatchObject({ peerDeliveries: [
      { waitingForPeer: false, confirmedThrough: 1, roles: [{ status: 'consumed', recipient: b.role }] },
    ] });

    const left = a.node.control(authorB.peer)!;
    a.node.disconnect(authorB.peer);
    const original = read.remoteOriginal!;
    const delivery = result<PeerMailRecord>(await b.call('assignments.deliver', 'return', { original, delivery: {
      assignmentId: original.assignmentId, messageId: 'revised', body: '修订完成', artifacts: [],
    } }));
    await b.settle();
    expect(delivery.targetCommitSequence).toBeUndefined();
    expect(a.mail().messages.map(mail => mail.messageId)).toEqual(['brief']);
    b.restartWriter();
    const connected = Promise.withResolvers<void>();
    a.drop('return', connected.promise);
    try { await link(3); } finally { connected.resolve(); }
    await b.settle();
    expect(a.routed).toEqual(['dispatch', 'return']); // first item is the later consumption receipt
    expect(await b.call('conversation.deliveryStatus', 'lost-receipt', { commandId: 'return' })).toMatchObject({
      peerDeliveries: [{ waitingForPeer: true }],
    });
    await link(4);
    await b.settle();
    expect(a.routed.filter(id => id === 'return')).toHaveLength(2);
    await expect(a.node.requestOnControl(authorB.peer, left.connectionGeneration, 'command', {
      target: B, protocolMajor: 1, method: 'devices.receiveMail', commandId: 'old-link', params: {},
    })).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(b.routed).not.toContain('old-link');
    const old = a.token;
    a.replace();
    await expect(Promise.resolve().then(() => a!.call('conversation.read', 'retired', {}, old))).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    const returned = await a.call('conversation.read', 'replacement', { conversationId: 'draft' }) as ConversationSnapshot<'wire'>;
    expect(returned.messages.filter(mail => mail.causeId === original.assignmentId && mail.sender.companyId === B.companyId)).toEqual([
      expect.objectContaining({ messageId: 'revised', body: '修订完成', groupId: 'editorial', mentions: [a.role] }),
    ]);
    expect(await a.call('conversation.deliveryStatus', 'replacement-by-original', { source: B, sourceGeneration: 7, commandId: 'return' }))
      .toMatchObject({ peerDeliveries: [{ mail: { source: B, target: A, commandId: 'return' }, roles: [{ recipient: a.role }] }] });
    expect(a.wakes).toBe(1);
    const deliveries = a.db.prepare("SELECT commit_sequence FROM current_rows WHERE domain='assignments.delivery'").all();
    expect(deliveries).toHaveLength(1);
    const receivedAt = deliveries[0]!.commit_sequence;
    expect(a.publications.filter(sequence => sequence === receivedAt)).toEqual([receivedAt]);
    expect(a.db.prepare("SELECT count(*) AS count FROM events WHERE event_json ->> '$.kind'='assignments.delivered'").get()).toEqual({ count: 1 });
    expect(await b.call('conversation.deliveryStatus', 'confirmed', { commandId: 'return' })).toMatchObject({
      peerDeliveries: [{ waitingForPeer: false, mail: { sourceGeneration: 7, sourceSequence: 1, targetCommitSequence: expect.any(Number) } }],
    });
    const note = { destination: A, message: { conversationId: 'shared-roles', messageId: 'same-role-note', body: '同步进度',
      recipients: [a.role, b.role], mentions: [a.role], workspace: b.workspace } };
    expect(await b.call('conversation.send', 'wrong-version', note, undefined, 1)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(result<PeerMailRecord>(await b.call('conversation.send', 'dispatch', note, undefined, 0)).sourceSequence).toBe(2);
    await b.settle();
    const shared = await a.call('conversation.read', 'shared', {}) as ConversationSnapshot<'wire'>;
    expect(shared.deliveries.filter(item => item.messageId === 'same-role-note')).toEqual([expect.objectContaining({ recipient: a.role })]);
    expect(await a.call('conversation.deliveryStatus', 'qualified', { source: B, sourceGeneration: 7, commandId: 'dispatch' })).toMatchObject({
      messages: [], peerDeliveries: [{ mail: { source: B, target: A, sourceSequence: 2 }, roles: [{ recipient: a.role }] }],
    });
    collect(a);
    collect(b);
    expect(await b.call('assignments.read', 'collected-original', { assignmentId: letter.causeId })).toMatchObject({
      recordId: JSON.stringify([B.deviceId, B.instanceId, 'brief']), remoteOriginal: original,
    });
  } finally {
    try { await Promise.all([a?.close(), b?.close()]); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 4900);
