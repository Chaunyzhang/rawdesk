import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { duplexPair } from 'node:stream';
import { expect, it } from 'vitest';
import { fileBlindReply } from '@rawdesk/command-runtime/collaboration-ports';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { issueSessionToken, revokeSessionTokens, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { WorldAddress, ConversationSnapshot, ErrorCode, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameWorld, type PeerIdentity, type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { AssignmentView, ChunkManifest, SessionToken } from '@rawdesk/contracts/work';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { readWorldTrust, reconnectWorldPeer, requireWorldPeer, trustRef } from '@rawdesk/privacy/device-trust';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { worldPeerMail } from '../../../src/execution/peer-receive.js';
import { peerMailCommits, peerMailWriter, type PeerMailTransport } from '../../../src/execution/peer-mail.js';
import type { AssignmentRead } from '../../../src/execution/peer-mail-read.js';
import { callCli, createSessionTools } from '../../../src/mcp/server.js';
import { createSessionIdentity } from '../../../src/mcp/identity.js';
import { readWorldView } from '../../../src/runtime/world-views.js';
import { createFinalReaders } from '../../../src/runtime/final-reader.js';
import { groups } from '../../../src/runtime/readers.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../../src/server.js';
import { applyFinalCollection, readFinalChanges, readFinalPosition, resolveFinalChange } from '../../../src/memory/consume-final.js';
import { mailEvidence } from '../../../src/memory/mail-evidence.js';
import { A, B, editor, proofWorld } from './fixture.js';

function identity({ worldId, ...address }: WorldAddress) {
  const { privateKey: key, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = spkiFingerprint(spki);
  const peer: PeerIdentity = { address, worldId, mode: 'world', fingerprint };
  return { peer, identity: { key, publicKey: spki, fingerprint } };
}

const authorA = identity(A), authorB = identity(B);
const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const manifest: ChunkManifest = { uploadId: 'upload-brief', byteLength: 3, chunks: [{ offset: 0, length: 3, digest }],
  asset: { scope: { scope: 'world', worldId: A.worldId }, version: { artifactId: 'brief', version: 1, holder: authorA.peer.address, digest } } };
const presets = resolve(import.meta.dirname, '../../../../../presets');
const { peerMailRoutes } = await import(new URL('../../../../supervisor/target/src/peer-mail.js', import.meta.url).href);
const withoutWriter: Pick<LanPorts, 'operations' | 'deliver'> = peerMailRoutes().remote;

function open(root: string, local: ReturnType<typeof identity>, remote: ReturnType<typeof identity>,
  world: WorldAddress, sourceGeneration: number, dial?: Parameters<typeof createLanNode>[3]) {
  const store = proofWorld(root, world);
  const { db, workspace, owner } = store;
  const readWorkers = createFinalReaders(new URL('../../../target/src/main.js', import.meta.url));
  let autoNotify = true;
  const writer = peerMailCommits(store.writer, () => { if (autoNotify) mailbox.notify(); });
  const commit = worldCommit(writer, world, owner);
  const role = editor(world);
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
        scope: 'world', worldId: world.worldId, tree: { launchId: sessionId, treeId: sessionId, treeGeneration: generation } });
      tx.apply(issued.changes);
      return issued.secret;
    });
  }
  let secret = token(1);
  const readRow = db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?');
  const tx = { world, readRow(ref: { domain: string; id: string }) {
    const row = readRow.get(ref.domain, ref.id); return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
  } };
  let droppedReply: { commandId: string; connected: Promise<void> } | undefined;
  let lastOnline: Promise<unknown> = Promise.resolve();
  let failedCommand: { id: string; code: ErrorCode } | undefined;
  const arrivals = new Map<string, PromiseWithResolvers<void>>();
  let controls = 0;
  const retries = new Map<() => void, number>();
  function scheduleRetry(run: () => void, delay: number) {
    retries.set(run, delay);
    return () => { retries.delete(run); };
  }
  const routed: { commandId: string; method: string }[] = [];
  let wakes = 0;
  const publications: number[] = [];
  const transport: PeerMailTransport = { async control(target, signal) {
    controls++;
    signal.throwIfAborted();
    if (!sameWorld(target, { ...remote.peer.address, worldId: remote.peer.worldId! })) throw localFailure('PEER_IDENTITY_MISMATCH');
    const connection = node.control(remote.peer);
    if (!connection) throw localFailure('HOST_OFFLINE');
    return connection;
  }, send(target, generation, wire, signal) {
    if (!sameWorld(target, wire.target as WorldAddress)) throw localFailure('PEER_IDENTITY_MISMATCH');
    return node.requestOnControl(remote.peer, generation, 'command', wire, signal);
  } };
  const createWriter = () => peerMailWriter({ db, world, state: { active: true, closing: false, relinquished: false },
    mailbox: worldPeerMail(db, world, writer, commit), commit, sourceGeneration, transport, scheduleRetry,
    publish: sequence => publications.push(sequence), wake: () => { wakes++; },
    manifest: (_tx, _caller, asset) => sameWorld(world, A) && asset.version.digest === digest ? manifest : undefined,
  });
  let mailbox = createWriter();
  const ports: LanPorts = {
    read: peer => readWorldTrust(tx, peer),
    reconnect(subject, addressed) {
      return commit('devices.connection', writerTx => {
        writerTx.apply(reconnectWorldPeer(writerTx, subject, addressed));
        const record = readWorldTrust(writerTx, subject.peer.address)!;
        return { connectionGeneration: record.connectionGeneration, trustVersion: record.version };
      });
    },
    require: (subject, addressed, binding) => requireWorldPeer(tx, subject, addressed, binding),
    exchange() { throw new Error('fixture starts paired'); }, observe() { throw new Error('fixture starts paired'); }, disconnect() {},
    changed(subject, binding, online) {
      lastOnline = mailbox.trust(async () => undefined)({ action: 'changed', observation: { ...binding, peer: subject.peer,
        state: online ? 'online' : 'offline' } });
    },
    operations: withoutWriter.operations,
    async *deliver(kind, wire, hello, signal) {
      routed.push({ commandId: wire.commandId, method: wire.method });
      if (wire.commandId === failedCommand?.id) {
        const { code } = failedCommand;
        failedCommand = undefined;
        if (code === 'HOST_OFFLINE') {
          yield* withoutWriter.deliver(kind, wire, hello, signal);
          return;
        }
        throw localFailure(code, wire.commandId);
      }
      const result = await mailbox.incoming({ method: wire.method, hello, payload: wire.params.payload });
      if (droppedReply?.commandId === wire.commandId) {
        await droppedReply.connected;
        droppedReply = undefined;
        node.disconnect(remote.peer); // drop the reply after the real receiving transaction
      }
      arrivals.get(wire.commandId)?.resolve();
      yield result;
    },
  };
  const node = createLanNode(local.peer, local.identity, ports, dial, sourceGeneration);
  function read(wire: WireCommandEnvelope, caller: AuthenticatedCaller) {
    if (wire.method === 'assignments.read') return readWorkers.finalReader(store.options, world.worldId).request({
      kind: 'assignment', request: wire as AssignmentRead, caller, trustedOwner: caller.principal === 'owner',
    });
    return readWorldView(db, tx, { request: wire, caller, trustedOwner: caller.principal === 'owner' });
  }
  function call(method: string, commandId: string, params: Record<string, unknown>, override?: string, expectedVersion?: number) {
    const assignments = assignmentHandlers({ peerMail: mailbox.services, sessions, artifacts: { registered: () => undefined },
      settingsFor() { throw new Error('Unexpected placement'); } });
    const commands = { ...assignments, ...worldMutations(db, mailHandlers(presets, world), () => true, mailbox.services) };
    const handlers = new Map<string, (request: WireCommandEnvelope, caller: AuthenticatedCaller) => Promise<unknown>>(Object.entries(commands).map(([name, handler]) => [name, async (request: WireCommandEnvelope, caller: AuthenticatedCaller) =>
      execute(writer, request, caller, handler)]));
    for (const name of ['assignments.read', 'conversation.read', 'conversation.deliveryStatus']) handlers.set(name, async (wire, caller) => read(wire, caller));
    const cli = createSessionTools(groups, handlers);
    return callCli(cli, sessions, override ?? secret, local.peer.address, local.peer.address, { method, commandId,
      params, target: method === 'conversation.send' ? world : role, protocolMajor: 1, ...(expectedVersion !== undefined && { expectedVersion }) });
  }
  return { ...store, commit, role, node, call, read, tx, publications,
    get routed() { return routed.map(call => call.commandId); },
    methodsFor(id: string) { return routed.filter(call => call.commandId === id).map(call => call.method); },
    get wakes() { return wakes; }, get token() { return secret; }, get controls() { return controls; },
    mail: () => readWorldView(db, tx, { request: { method: 'conversation.read', commandId: 'mail', params: {}, target: role,
      protocolMajor: 1 }, caller: owner, trustedOwner: true }) as ConversationSnapshot<'wire'>,
    async settle() { await lastOnline; await mailbox.kick(); },
    restartWriter() { mailbox.close(); mailbox = createWriter(); },
    failOnce(id: string, code: ErrorCode = 'HOST_OFFLINE') { failedCommand = { id, code }; }, retries,
    recoverWriter() { mailbox.recover(() => {})(); },
    waitForIncoming(id: string) {
      const arrival = Promise.withResolvers<void>();
      arrivals.set(id, arrival);
      return arrival.promise;
    },
    pauseCommitNotifications() { autoNotify = false; },
    async retry() {
      const run = retries.keys().next().value;
      expect(run).toBeDefined();
      retries.delete(run!);
      run!();
      await mailbox.kick();
    },
    replace() { secret = token(2, secret); }, drop(commandId: string, connected: Promise<void>) { droppedReply = { commandId, connected }; },
    async close() { mailbox.close(); try { await node.close(); } finally {
      try { await readWorkers.closeFinalReaders(); } finally { await store.close(); }
    } },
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
  const evidence: Parameters<typeof resolveFinalChange>[2] = { mail: mailEvidence(holder.db, holder.world.worldId),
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
    const link = (generation: number) => a!.node.connect('wss://world-b.invalid', authorB.peer, generation).catch(cause => {
      throw new Error('Connecting generation ' + generation, { cause });
    });
    a.commit('fixture.group', tx => tx.apply({ rows: [{ ref: { domain: 'organization.business', id: 'editorial' }, expectedVersion: 0,
      next: { version: 1, value: { organization: { archived: false, values: { executionScope: { scope: 'world', worldId: A.worldId },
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
    b.node.disconnect(authorA.peer);
    expect(b.node.control(authorA.peer)).toBeUndefined();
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
    expect(a.methodsFor('return')).toEqual(['devices.receiveMail', 'devices.lookupMail']);
    await expect(a.node.requestOnControl(authorB.peer, left.connectionGeneration, 'command', {
      target: B, protocolMajor: 1, method: 'devices.receiveMail', commandId: 'old-link', params: {},
    })).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(b.routed).not.toContain('old-link');
    const old = a.token;
    a.replace();
    await expect(Promise.resolve().then(() => a!.call('conversation.read', 'retired', {}, old))).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    const returned = await a.call('conversation.read', 'replacement', { conversationId: 'draft' }) as ConversationSnapshot<'wire'>;
    expect(returned.messages.filter(mail => mail.causeId === original.assignmentId && mail.sender.worldId === B.worldId)).toEqual([
      expect.objectContaining({ messageId: 'revised', body: '修订完成', groupId: 'editorial', mentions: [a.role] }),
    ]);
    expect(await a.call('conversation.deliveryStatus', 'replacement-by-original', { source: B, sourceGeneration: 7, commandId: 'return' }))
      .toMatchObject({ peerDeliveries: [{ mail: { source: B, target: A, commandId: 'return' }, roles: [{ recipient: a.role }] }] });
    for (const params of [{ assignmentId: original.assignmentId }, { original }]) {
      expect(await a.call('assignments.read', 'assignment-by-original', params)).toMatchObject({ remoteOriginal: original,
        deliveries: [{ delivery: { assignmentId: original.assignmentId, sender: { role: b.role } }, message: { messageId: 'revised' } }],
      });
    }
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
    const blindAuthor = { ...B, kind: 'role' as const, subjectId: 'reviewer' };
    const collector = { ...blindAuthor, subjectId: 'lead' };
    const source = { holder: authorB.peer.address, sourceId: letter.messageId,
      recordId: JSON.stringify([B.deviceId, B.instanceId, letter.messageId]) };
    b.commit('fixture.blind', tx => {
      tx.apply({ rows: [{ ref: { domain: 'conversations.membership', id: 'blind' }, expectedVersion: 0, next: { version: 1,
        value: { kind: 'blind', collector, members: [blindAuthor, collector, { ...collector, subjectId: b!.role.roleId }] } } }] });
      const reply = fileBlindReply(tx, { kind: 'blindReply', conversationId: 'blind', replyId: 'private', body: '评分', sourceRefs: [source] },
        blindAuthor, 'blind-submit');
      if ('error' in reply) throw reply.error;
      tx.apply(reply.changes);
    });
    const lookup = { source: A, sourceGeneration: 3, commandId: 'dispatch' };
    const hidden = await b.call('conversation.read', 'hidden-mail', {}) as ConversationSnapshot<'wire'>;
    expect(hidden.messages.map(message => message.messageId)).not.toContain(letter.messageId);
    expect(await b.call('conversation.deliveryStatus', 'hidden-receipt', lookup)).not.toHaveProperty('peerDeliveries');
    expect(b.read({ protocolMajor: 1, method: 'conversation.deliveryStatus', commandId: 'author-can-read', target: b.role, params: lookup },
      { ...b.owner, principal: 'role', subjectId: blindAuthor.subjectId })).toMatchObject({ peerDeliveries: [{ mail: { commandId: 'dispatch' } }] });
  } finally {
    try { await Promise.all([a?.close(), b?.close()]); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 4900);


it('resumes delivery and the role receipt after single RPC failures without changing the live link', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-9-retry-'));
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
    await a.node.connect('wss://world-b.invalid', authorB.peer, 2);
    await Promise.all([a.settle(), b.settle()]);
    a.pauseCommitNotifications();
    b.pauseCommitNotifications();
    const note = { destination: B, message: { conversationId: 'retry', messageId: 'retry-letter', body: '正文',
      recipients: [b.role], mentions: [b.role], workspace: a.workspace } };
    b.failOnce('retry');
    await a.call('conversation.send', 'retry', note);
    await a.settle();
    expect(b.mail().messages).toEqual([]);
    expect(await a.call('conversation.deliveryStatus', 'before-writer', { commandId: 'retry' })).toMatchObject({
      peerDeliveries: [{ sendStatus: 'queued' }],
    });
    expect(a.node.control(authorB.peer)?.connectionGeneration).toBe(2);
    await a.retry();
    expect(b.mail().messages).toMatchObject([{ messageId: 'retry-letter' }]);
    expect(b.routed).toEqual(['retry', 'retry']);
    expect(a.retries.size).toBe(0);

    a.failOnce('retry');
    b.commit('fixture.consumed', tx => {
      const ref = { domain: 'conversations.delivery', id: JSON.stringify(['retry-letter', b!.role.roleId]) };
      const row = tx.readRow(ref)!;
      tx.apply({ rows: [{ ref, expectedVersion: row.version, next: { version: row.version + 1,
        value: { ...row.value, status: 'consumed', commitSequence: tx.commitSequence } } }] });
    });
    await b.settle();
    expect(await a.call('conversation.deliveryStatus', 'still-pending', { commandId: 'retry' })).toMatchObject({
      peerDeliveries: [{ roles: [{ status: 'pending' }] }],
    });
    await b.retry();
    expect(await a.call('conversation.deliveryStatus', 'recovered-consumption', { commandId: 'retry' })).toMatchObject({
      peerDeliveries: [{ roles: [{ status: 'consumed' }] }],
    });
    expect(a.node.control(authorB.peer)?.connectionGeneration).toBe(2);
    expect(b.retries.size).toBe(0);
    await expect(b.node.requestOnControl(authorA.peer, 2, 'command', { method: 'devices.acknowledgeMail', target: A,
      protocolMajor: 1, commandId: 'future-ack', params: { payload: { protocolMajor: 2 } } }))
      .rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });

    b.failOnce('missing', 'INVALID_ARGUMENT');
    await a.call('conversation.send', 'missing', { ...note, message: { ...note.message, messageId: 'gap-2' } });
    await a.call('conversation.send', 'later', { ...note, message: { ...note.message, messageId: 'gap-3' } });
    await a.settle();
    const later = { source: A, sourceGeneration: 3, commandId: 'later' };
    expect(await b.call('conversation.deliveryStatus', 'has-gap', later)).toMatchObject({ peerDeliveries: [
      { confirmedThrough: 1, gaps: [{ first: 2, last: 2 }] },
    ] });
    a.restartWriter();
    a.recoverWriter();
    await a.settle();
    expect(b.routed.filter(id => id === 'missing')).toHaveLength(1);
    expect(await b.call('conversation.deliveryStatus', 'persistent-gap', later)).toMatchObject({ peerDeliveries: [
      { confirmedThrough: 1, gaps: [{ first: 2, last: 2 }] },
    ] });
  } finally {
    try { await Promise.all([a?.close(), b?.close()]); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 4900);

it('returns failed receipts for an executor destination and checks an offline world once per batch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-9-route-'));
  let a: ReturnType<typeof open> | undefined;
  try {
    a = open(root, authorA, authorB, A, 3);
    a.pauseCommitNotifications();
    const executorAddress = { deviceId: 'device-c', instanceId: 'exec-c' };
    const executor: PeerIdentity = { ...identity({ ...executorAddress, worldId: 'c' }).peer, mode: 'executor', allowedWorlds: [A] };
    delete executor.worldId;
    a.commit('fixture.executor-trust', tx => tx.apply({ rows: [{ ref: trustRef(executorAddress), expectedVersion: 0,
      next: { version: 1, value: { peer: executor, connectionGeneration: 1, paired: true, decisionId: 'fixture-c' } } }] }));
    const destination = { ...executorAddress, worldId: 'misaddressed-executor' };
    const message = { conversationId: 'world-mail', messageId: 'executor', body: '正文', recipients: [], workspace: a.workspace };
    for (const [method, params] of [['conversation.send', { destination, message }], ['assignments.dispatch', { dispatch: {
      conversationId: 'world-mail', messageId: 'offer', body: '正文', offeredTo: editor(destination), workspace: a.workspace,
    } }]] as const) {
      expect(await a.call(method, method, params)).toMatchObject({ status: 'failed', commandId: method,
        error: { code: 'PEER_IDENTITY_MISMATCH', location: 'peer.route', correlationId: method } });
    }
    expect(a.db.prepare("SELECT count(*) AS count FROM outbox WHERE kind='devices.peerMail'").get()).toEqual({ count: 0 });
    for (const id of ['queued-1', 'queued-2']) {
      expect(await a.call('conversation.send', id, { destination: B, message: { ...message, messageId: id } })).toMatchObject({ status: 'received' });
    }
    await a.settle();
    expect(a.controls).toBe(1);
    expect(a.retries.size).toBe(0);
  } finally {
    try { await a?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
