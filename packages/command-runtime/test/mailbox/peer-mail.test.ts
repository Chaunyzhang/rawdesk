import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { WorldAddress, ConversationSnapshot, Message, MessageAuthor, Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { peerOutboxKey, peerParamsDigest, type AuthenticatedMailLink, type PeerMailAcknowledgement, type PeerMailEnvelope,
  type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { ChunkManifest, Delivery, RemoteAssignmentRef } from '@rawdesk/contracts/work';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { sameWorld } from '@rawdesk/conversations/members';
import type { PeerMailServices } from '../../src/assignment-commands.js';
import type { AuthenticatedCaller, TransactionPort, WriteTransaction } from '../../src/ports.js';

const engine = createRequire(new URL('../../../../apps/engine/package.json', import.meta.url));
const { openWorldDatabase } = engine('@rawdesk/sqlite-store/world-db') as {
  openWorldDatabase(options: { path: string; world: WorldAddress; testSkipFullfsync?: true; testSkipSync?: true }): DatabaseSync;
};
const { worldTransactions } = engine('@rawdesk/sqlite-store/writer') as { worldTransactions(db: DatabaseSync, world: WorldAddress): TransactionPort };
const { readGroupMailbox, mailWakesRole } = engine('@rawdesk/sqlite-store/group-read') as {
  readGroupMailbox(db: DatabaseSync, viewer: { author: MessageAuthor }, query: { role: RoleAddress; conversationId?: string }): ConversationSnapshot;
  mailWakesRole(db: DatabaseSync, role: RoleAddress, mail: Message): boolean;
};
const { execute } = engine('@rawdesk/command-runtime/execute') as typeof import('../../src/execute.js');
const { assignmentHandlers, peerSendHandler, workViews } = engine('@rawdesk/command-runtime/assignment-commands') as typeof import('../../src/assignment-commands.js');
type Commit = <T>(method: string, run: (tx: WriteTransaction) => T) => T;
const { worldCommit } = engine('./target/src/runtime/writer-commands.js') as {
  worldCommit(writer: TransactionPort, world: WorldAddress, caller: AuthenticatedCaller): Commit;
};
const { worldPeerMail } = engine('./target/src/execution/peer-receive.js') as {
  worldPeerMail(db: DatabaseSync, world: WorldAddress, writer: TransactionPort, commit: Commit): {
    index: PeerMailServices['index'];
    prepare(link: AuthenticatedMailLink, id: string): PeerMailEnvelope | undefined;
    cancel(id: string): string;
    lookup(link: AuthenticatedMailLink, mail: PeerMailRecord): PeerMailAcknowledgement | undefined;
    receive(link: AuthenticatedMailLink, envelope: PeerMailEnvelope): Promise<PeerMailAcknowledgement>;
    acknowledge(link: AuthenticatedMailLink, ack: PeerMailAcknowledgement): Promise<void>;
  };
};

const A = { deviceId: 'mac-a', instanceId: 'instance-a', worldId: 'world-a' };
const B = { deviceId: 'mac-b', instanceId: 'instance-b', worldId: 'world-b' };
const a = { ...A, roleId: 'editor' }, b = { ...B, roleId: 'editor' };
const observer = { ...B, roleId: 'reader' };
const ab = { source: A, target: B, sourceGeneration: 4, connectionGeneration: 1 };
const ba = { source: B, target: A, sourceGeneration: 2, connectionGeneration: 1 };
// SHA-256 of the three bytes "abc", also the digest of this single-chunk version.
const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const manifest: ChunkManifest = { uploadId: 'upload', byteLength: 3, chunks: [{ offset: 0, length: 3, digest }], asset: {
  scope: { scope: 'world', worldId: A.worldId },
  version: { artifactId: 'brief', version: 1, holder: { deviceId: A.deviceId, instanceId: A.instanceId },
    digest } } };

function rows<T>(db: DatabaseSync, domain: string): T[] {
  return db.prepare('SELECT value_json FROM current_rows WHERE domain=? ORDER BY commit_sequence').all(domain)
    .map(r => JSON.parse(String(r.value_json)) as T);
}

type FixtureOptions = { workspaceDeviceId?: string; otherRoutes?: AuthenticatedMailLink[]; disk?: boolean };
type Actor = Pick<AuthenticatedCaller, 'principal' | 'subjectId'>;
const boss: Actor = { principal: 'owner', subjectId: 'boss' };

interface MailMemSlot {
  db: DatabaseSync;
  rawClose: DatabaseSync['close'];
  rawPrepare: DatabaseSync['prepare'];
  rawExec: DatabaseSync['exec'];
  resetSql: string;
}
const mailMemPool: MailMemSlot[] = [];

function borrowMailMemDb(world: WorldAddress): DatabaseSync {
  let slot: MailMemSlot | undefined;
  while (mailMemPool.length > 0 && !slot) {
    const c = mailMemPool.pop()!;
    if (!c.db.isOpen || c.db.prepare !== c.rawPrepare || c.db.exec !== c.rawExec) {
      try { if (c.db.isOpen) c.rawClose.call(c.db); } catch {}
      continue;
    }
    try {
      if (c.db.isTransaction) c.rawExec.call(c.db, 'ROLLBACK');
      c.rawExec.call(c.db, c.resetSql);
      c.rawPrepare.call(c.db, 'UPDATE world_state SET device_id=?, instance_id=?, world_id=?, commit_sequence=0 WHERE singleton=1')
        .run(world.deviceId, world.instanceId, world.worldId);
      slot = c;
    } catch {
      try { if (c.db.isOpen) c.rawClose.call(c.db); } catch {}
    }
  }
  if (!slot) {
    const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
    const rawClose = db.close, rawPrepare = db.prepare, rawExec = db.exec;
    const tables = (rawPrepare.call(db,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'world_state'")
      .all() as { name: string }[]).map(r => r.name);
    const resetSql = 'BEGIN IMMEDIATE;\n' + tables.map(t => `DELETE FROM "${t}";`).join('\n') + '\nCOMMIT;';
    slot = { db, rawClose, rawPrepare, rawExec, resetSql };
  }
  const active = slot;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (!active.db.isOpen || active.db.prepare !== active.rawPrepare || active.db.exec !== active.rawExec) {
      try { if (active.db.isOpen) active.rawClose.call(active.db); } catch {}
      return;
    }
    mailMemPool.push(active);
  };
  Object.defineProperty(active.db, 'close', { configurable: true, writable: true, value: release });
  return active.db;
}

function seedOrganization(db: DatabaseSync, world: WorldAddress,
  office: { ownerDeviceId: string; rootId: string; relativePath: string },
  workspace: { ownerDeviceId: string; rootId: string; relativePath: string }) {
  const writer = worldTransactions(db, world);
  const actor: AuthenticatedCaller = { source: { deviceId: world.deviceId, instanceId: world.instanceId },
    principal: 'role', subjectId: 'editor', sourceGeneration: 1 };
  const commit = worldCommit(writer, world, actor);
  const put = (domain: string, id: string, value: Record<string, unknown>) => ({ ref: { domain, id }, expectedVersion: 0, next: { version: 1, value } });
  commit('fixture.organization', tx => tx.apply({ rows: [
    put('organization.world', world.worldId, { office }),
    put('organization.node', 'work', {
      roots: { preferredRoot: workspace, roots: [{ kind: 'folder', workspace }] },
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'work' },
          roots: { preferredRoot: workspace, roots: [{ kind: 'folder', workspace }] } } },
    }),
    ...['editor', 'reader'].flatMap(id => [put('organization.role', id, { displayName: id, scope: 'node', worldId: world.worldId, scopeId: 'work' }),
      put('occupancy.current', id, { occupancyGeneration: 1, sessionId: 'session-' + id })]),
  ] }));
}

function open(root: string, link: AuthenticatedMailLink, options: FixtureOptions = {}) {
  const world = link.source;
  const office = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
  const workspace = options.workspaceDeviceId ? { ...office, ownerDeviceId: options.workspaceDeviceId, rootId: 'execution' } : office;
  let db: DatabaseSync;
  if (options.disk) {
    const path = join(root, world.instanceId);
    mkdirSync(path, { recursive: true });
    const dbPath = join(path, 'world.sqlite');
    const existed = existsSync(dbPath);
    db = openWorldDatabase({ path: dbPath, world, testSkipSync: true });
    if (!existed) seedOrganization(db, world, office, workspace);
  } else {
    db = borrowMailMemDb(world);
    seedOrganization(db, world, office, workspace);
  }
  const writer = worldTransactions(db, world);
  const actor: AuthenticatedCaller = { source: { deviceId: world.deviceId, instanceId: world.instanceId },
    principal: 'role', subjectId: 'editor', sourceGeneration: 1 };
  const commit = worldCommit(writer, world, actor);
  const mailbox = worldPeerMail(db, world, writer, commit);
  const peerMail: PeerMailServices = { index: mailbox.index,
    route: (tx, destination) => [link, ...options.otherRoutes ?? []].find(route =>
      sameWorld(tx.world, route.source) && sameWorld(destination, route.target)),
    manifest: (tx, _caller, asset) => sameWorld(tx.world, A) && asset.version.digest === manifest.asset.version.digest ? manifest : undefined };
  const handlers = { ...assignmentHandlers({ peerMail,
    settingsFor: () => { throw Error('unexpected placement'); }, artifacts: { registered: () => undefined },
    sessions: { revoke: () => { throw Error('unexpected revocation'); } } }), 'conversation.send': peerSendHandler(peerMail) };
  function call(method: 'assignments.dispatch' | 'assignments.deliver' | 'assignments.transfer' | 'assignments.withdraw' | 'conversation.send', commandId: string,
    params: Record<string, unknown>, role: RoleAddress = { ...world, roleId: 'editor' },
    caller: Actor = { principal: 'role', subjectId: role.roleId }) {
    const command: WireCommandEnvelope = { protocolMajor: 1, method, commandId, params, target: method === 'conversation.send' ? world : role };
    return execute(writer, command, { ...actor, ...caller }, handlers[method]);
  }
  return { db, mailbox, workspace, call };
}

function result<T>(receipt: Receipt) {
  if ('error' in receipt) throw new Error(JSON.stringify(receipt.error));
  return receipt.result as T;
}

it('commits the offline return locally, then files it once at the original role across a lost acknowledgement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-7-'));
  let first: ReturnType<typeof open> | undefined, second: ReturnType<typeof open> | undefined;
  try {
    first = open(root, ab, { disk: true });
    second = open(root, ba, { disk: true });
    const dispatch = { conversationId: 'project', messageId: 'brief', body: '修改原稿', offeredTo: b, workspace: first.workspace };
    expect(first.call('assignments.dispatch', 'local-only', dispatch)).toMatchObject({ error: { location: 'params.offeredTo' } });
    const sent = first.call('assignments.dispatch', 'assign', { dispatch, attachments: [manifest.asset] });
    expect(sent.status).toBe('received');
    const { remoteOriginal: original } = result<{ remoteOriginal: RemoteAssignmentRef }>(sent);
    expect(original).toMatchObject({ origin: { role: a, messageId: 'brief', conversationId: 'project' }, assignee: b,
      ownershipVersion: 1, participants: [a, b] });
    const intent = rows<PeerMailRecord>(first.db, 'devices.peerOutbox')[0]!;
    const letter = first.mailbox.prepare(ab, peerOutboxKey(intent))!;
    const ack = await second.mailbox.receive(ab, letter);
    expect(ack).toMatchObject({ confirmedThrough: 1, gaps: [], attachments: [{ asset: manifest.asset, state: 'pending' }],
      roles: [{ recipient: b, status: 'pending' }] });
    await first.mailbox.acknowledge(ab, ack);
    expect(rows(second.db, 'assignments.assignment')).toEqual([]);
    expect(rows(second.db, 'assignments.peerOriginal')).toMatchObject([{ original }]);
    expect(rows(second.db, 'artifacts.version')).toEqual([]);
    first.db.close();
    first = undefined;

    const delivery = { assignmentId: original.assignmentId, messageId: 'done', body: '改好的正文', artifacts: [],
      reported: { tests: [{ command: 'proofread', result: 'passed' }] } };
    expect(second.call('assignments.deliver', 'wrong-worker', { original, delivery }, observer)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(second.call('assignments.deliver', 'wrong-version', { original: { ...original, ownershipVersion: 2 }, delivery }))
      .toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    const filed = second.call('assignments.deliver', 'return', { original, delivery });
    const mail = result<PeerMailRecord>(filed);
    expect(filed).toMatchObject({ status: 'received' });
    expect(mail.targetCommitSequence).toBeUndefined();
    expect(rows(second.db, 'assignments.peerDelivery')).toMatchObject([{ delivery: { assignmentId: original.assignmentId } }]);
    expect(second.call('assignments.deliver', 'return', { original, delivery })).toEqual(filed);
    second.db.close();
    second = open(root, ba, { disk: true });
    first = open(root, ab, { disk: true });
    const id = peerOutboxKey(mail);
    const returned = second.mailbox.prepare(ba, id)!;
    const stale = { ...returned.content, original: { ...original, ownershipVersion: 2 } };
    await expect(first.mailbox.receive(ba, { ...returned, content: stale, mail: { ...mail, paramsDigest: peerParamsDigest(stale) } }))
      .rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    expect(rows(first.db, 'assignments.delivery')).toEqual([]);
    const received = await first.mailbox.receive(ba, returned);
    expect(rows<PeerMailRecord>(second.db, 'devices.peerOutbox')[0]?.targetCommitSequence).toBeUndefined();
    const reconnected = { ...ba, connectionGeneration: 2 };
    await expect(first.mailbox.receive(reconnected, returned)).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    const again = await first.mailbox.receive(reconnected, second.mailbox.prepare(reconnected, id)!);
    expect(again).toEqual({ ...received, connectionGeneration: 2 });
    await second.mailbox.acknowledge(reconnected, again);
    await second.mailbox.acknowledge(reconnected, again);
    const [record] = rows<Delivery>(first.db, 'assignments.delivery');
    expect(record).toMatchObject({ assignmentId: original.assignmentId, initiator: { subjectId: b.roleId },
      sender: { role: b }, mail: { role: a, conversationId: 'project', messageId: 'done' }, reported: delivery.reported });
    expect(rows(first.db, 'assignments.delivery')).toHaveLength(1);
    const originalMailbox = readGroupMailbox(first.db, { author: { ...A, kind: 'role', subjectId: a.roleId } }, { role: a });
    expect(originalMailbox.entries.filter(e => e.kind === 'message').map(e => e.value.body)).toEqual(['修改原稿', '改好的正文']);
    const firstMsgDeliveries = originalMailbox.entries.flatMap(e => e.kind === 'message' ? e.deliveries ?? [] : []);
    expect(firstMsgDeliveries).toMatchObject([{ messageId: 'done', recipient: a, status: 'pending' }]);
    expect(rows(first.db, 'wakeups.mail')).toMatchObject([{ recipient: a, messageId: 'done' }]);
    expect(rows(first.db, 'conversations.roundDelivery')).toHaveLength(1);
    expect(rows(second.db, 'devices.peerOutbox')).toEqual([again.mail]);
    expect(second.mailbox.prepare(reconnected, id)).toBeUndefined();
  } finally { first?.db.close(); second?.db.close(); rmSync(root, { recursive: true, force: true }); }
});

it('keeps holes, member copies and wakeups independent for 1/3/3/2 and two sources with the same IDs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-7-'));
  let first: ReturnType<typeof open> | undefined, second: ReturnType<typeof open> | undefined;
  try {
    first = open(root, ab, { disk: true });
    second = open(root, ba, { disk: true });
    const sender = first, receiver = second;
    function send(seq: number) {
      const receipt = sender.call('conversation.send', 'send-' + seq, { destination: B,
        message: { conversationId: 'group', messageId: 'm' + seq, recipients: [b, observer], mentions: [b],
          body: '稿件 ' + seq, workspace: sender.workspace } });
      const mail = result<PeerMailRecord>(receipt);
      expect(mail.sourceSequence).toBe(seq);
      return sender.mailbox.prepare(ab, peerOutboxKey(mail))!;
    }
    const one = send(1), two = send(2), three = send(3);
    const acks = [];
    for (const env of [one, three, three, two]) {
      const ack = await receiver.mailbox.receive(ab, env);
      acks.push(ack);
      await sender.mailbox.acknowledge(ab, ack);
    }
    expect(acks.map(({ confirmedThrough, gaps }) => [confirmedThrough, gaps])).toEqual([
      [1, []], [1, [{ first: 2, last: 2 }]], [1, [{ first: 2, last: 2 }]], [3, []],
    ]);
    expect(acks[1]!.mail).toEqual(acks[2]!.mail);
    expect(sender.db.prepare("SELECT confirmed_through FROM peer_mail_watermarks WHERE domain='devices.peerOutbox'").get())
      .toEqual({ confirmed_through: 3 });
    const changed = { ...three.content, message: { ...three.content.message, body: '改参' } };
    await expect(receiver.mailbox.receive(ab, { ...three, content: changed, mail: { ...three.mail, paramsDigest: peerParamsDigest(changed) } }))
      .rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    // A second authenticated origin reuses both command and message IDs, and even the device ID.
    const other = { ...A, instanceId: 'other-instance', worldId: 'other-world' };
    const otherLink = { ...ab, source: other };
    const content = { ...one.content, message: { ...one.content.message, worldId: other.worldId,
      sender: { ...one.content.message.sender, ...other }, body: '独立来稿' } };
    const independent = { ...one, mail: { ...one.mail, source: other, paramsDigest: peerParamsDigest(content) }, content };
    await expect(receiver.mailbox.receive(ab, independent)).rejects.toMatchObject({ code: 'PEER_IDENTITY_MISMATCH' });
    const foreignAck = await receiver.mailbox.receive(otherLink, independent);
    expect(foreignAck.confirmedThrough).toBe(1);
    expect(await receiver.mailbox.receive(otherLink, independent)).toEqual(foreignAck);
    const visible = rows<Message>(receiver.db, 'conversations.message');
    expect(visible.map(m => m.body)).toEqual(['稿件 1', '稿件 3', '稿件 2', '独立来稿']);
    expect(new Set(visible.map(m => m.messageId)).size).toBe(4);
    expect(rows(receiver.db, 'conversations.delivery')).toHaveLength(8);
    expect(receiver.db.prepare("SELECT id,version FROM current_rows WHERE domain='wakeups.mail'").all()).toEqual([{ id: b.roleId, version: 4 }]);
    expect(rows(receiver.db, 'conversations.roundDelivery')).toHaveLength(4);
    expect(getValidator('#/definitions/PeerMailAcknowledgement')(foreignAck)).toBe(true);
    const queued = result<PeerMailRecord>(sender.call('conversation.send', 'cancel', { destination: B,
      message: { messageId: 'never-sent', conversationId: 'group', body: '撤回', recipients: [b], workspace: sender.workspace } }));
    expect(sender.mailbox.cancel(peerOutboxKey(queued))).toBe('cancelled');
    expect(sender.mailbox.prepare(ab, peerOutboxKey(queued))).toBeUndefined();
    const inFlight = send(5);
    const id = peerOutboxKey(inFlight.mail);
    expect(sender.mailbox.cancel(id)).toBe('needsReconciliation');
    expect(sender.mailbox.prepare(ab, id)).toBeUndefined();
    expect(receiver.mailbox.lookup(ab, inFlight.mail)).toBeUndefined();
    expect(rows(receiver.db, 'conversations.message')).toHaveLength(4);
    await receiver.mailbox.receive(ab, inFlight);
    const confirmed = receiver.mailbox.lookup(ab, inFlight.mail)!;
    expect(confirmed).toMatchObject({ confirmedThrough: 3, gaps: [{ first: 4, last: 4 }] });
    await sender.mailbox.acknowledge(ab, confirmed);
    expect(sender.mailbox.cancel(id)).toBe('confirmed');
  } finally { first?.db.close(); second?.db.close(); rmSync(root, { recursive: true, force: true }); }
});

type World = ReturnType<typeof open>;

async function withWorlds(run: (first: World, second: World) => Promise<void> | void, options?: FixtureOptions) {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-7-'));
  let first: World | undefined, second: World | undefined;
  try {
    first = open(root, ab, options);
    second = open(root, ba);
    await run(first, second);
  } finally { first?.db.close(); second?.db.close(); rmSync(root, { recursive: true, force: true }); }
}

function dispatchLetter(first: World, caller?: Actor) {
  const dispatch = { conversationId: 'project', messageId: 'brief', body: '修改原稿', offeredTo: b, workspace: first.workspace };
  const sent = first.call('assignments.dispatch', 'assign', { dispatch, attachments: [manifest.asset] }, a, caller);
  const view = result<{ remoteOriginal: RemoteAssignmentRef; attachments?: ChunkManifest['asset'][] }>(sent);
  const [mail] = rows<PeerMailRecord>(first.db, 'devices.peerOutbox');
  return { view, original: view.remoteOriginal, envelope: first.mailbox.prepare(ab, peerOutboxKey(mail!))! };
}

function deliver(second: World, original: RemoteAssignmentRef, caller?: Actor) {
  return second.call('assignments.deliver', 'return', { original, delivery: {
    assignmentId: original.assignmentId, messageId: 'done', body: '改好的正文', artifacts: [],
  } }, b, caller);
}

function withContent(envelope: PeerMailEnvelope, content: PeerMailEnvelope['content']) {
  return { ...envelope, content, mail: { ...envelope.mail, paramsDigest: peerParamsDigest(content) } };
}

it('returns the authorized scoped attachments on the dispatch receipt', () => withWorlds(first => {
  expect(dispatchLetter(first).view.attachments).toEqual([manifest.asset]);
}));

it('rejects another caller addressing the assignee before allocating a return sequence', () => withWorlds(async (first, second) => {
  const { original, envelope } = dispatchLetter(first);
  await second.mailbox.receive(ab, envelope);
  const wakes = rows(second.db, 'wakeups.mail');
  expect(deliver(second, original, { principal: 'role', subjectId: observer.roleId })).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(rows(second.db, 'devices.peerOutbox')).toEqual([]);
  expect(rows(second.db, 'assignments.peerDelivery')).toEqual([]);
  expect(rows(second.db, 'wakeups.mail')).toEqual(wakes);
  expect(result<PeerMailRecord>(deliver(second, original)).sourceSequence).toBe(1);
}));

it('files the owner return for both frozen roles and wakes only the origin', () => withWorlds(async (first, second) => {
  const { original, envelope } = dispatchLetter(first);
  await second.mailbox.receive(ab, envelope);
  const wakes = rows(second.db, 'wakeups.mail'), rounds = rows(second.db, 'conversations.roundDelivery');
  const mail = result<PeerMailRecord>(deliver(second, original, boss));
  const returned = second.mailbox.prepare(ba, peerOutboxKey(mail))!;
  expect(returned.content.message).toMatchObject({ recipients: [a, b], mentions: [a], sender: { kind: 'owner' } });
  expect(rows(second.db, 'conversations.delivery')).toContainEqual(expect.objectContaining({ recipient: b, messageId: 'done' }));
  expect(rows(second.db, 'wakeups.mail')).toEqual(wakes);
  expect(rows(second.db, 'conversations.roundDelivery')).toEqual(rounds);
  await first.mailbox.receive(ba, returned);
  expect(rows(first.db, 'assignments.delivery')).toMatchObject([{ sender: { role: b }, initiator: { kind: 'owner' } }]);
  expect(rows(first.db, 'wakeups.mail')).toMatchObject([{ recipient: a, messageId: 'done' }]);
  const copy = rows<Message>(second.db, 'conversations.message').find(message => message.messageId === 'done')!;
  expect(mailWakesRole(second.db, b, copy)).toBe(false);
}));

it.each(['dispatch', 'message'] as const)('keeps the source execution workspace for %s without binding a local round to it', kind =>
  withWorlds(async (first, second) => {
    let envelope: PeerMailEnvelope;
    if (kind === 'dispatch') {
      envelope = dispatchLetter(first).envelope;
    } else {
      const sent = first.call('conversation.send', 'letter', { destination: B, message: { conversationId: 'project', messageId: 'mail',
        recipients: [b], body: '原始工作区', workspace: first.workspace } });
      envelope = first.mailbox.prepare(ab, peerOutboxKey(result<PeerMailRecord>(sent)))!;
    }
    expect(envelope.content.message.workspace).toEqual({ ownerDeviceId: 'win-exec', rootId: 'execution', relativePath: '.' });
    await second.mailbox.receive(ab, envelope);
    expect(rows(second.db, 'devices.peerLetter')).toMatchObject([{ workspace: first.workspace }]);
    const [local] = rows<Message>(second.db, 'conversations.message');
    expect(local).toMatchObject({ scope: 'node', worldId: B.worldId });
    expect(local).not.toHaveProperty('workspace');
    if (kind === 'dispatch')
      expect(rows(second.db, 'assignments.peerOriginal')).toMatchObject([{ assignment: { workspace: first.workspace } }]);
  }, { workspaceDeviceId: 'win-exec' }));

it('preserves a world-host workspace as source evidence without substituting the receiving office', () => withWorlds(async (first, second) => {
  const { envelope } = dispatchLetter(first);
  await second.mailbox.receive(ab, envelope);
  expect(rows<Message>(second.db, 'conversations.message')[0]).not.toHaveProperty('workspace');
  expect(rows(second.db, 'devices.peerLetter')).toMatchObject([{ workspace: first.workspace }]);
}));

it.each(['stateVersion', 'round generation', 'round role'] as const)('rejects inconsistent delivery %s before SQLite writes', variant =>
  withWorlds(async (first, second) => {
    const { original, envelope } = dispatchLetter(first);
    await second.mailbox.receive(ab, envelope);
    const mail = result<PeerMailRecord>(deliver(second, original));
    const returned = second.mailbox.prepare(ba, peerOutboxKey(mail))!;
    const delivery = returned.content.delivery!;
    const round = { role: variant === 'round role' ? observer : b, occupancyGeneration: variant === 'round generation' ? 2 : 1,
      sessionId: 'session-editor', roundId: 'round', attemptId: 'attempt' };
    const changed = variant === 'stateVersion' ? { ...delivery, stateVersion: 1 } : { ...delivery, sender: { ...delivery.sender, round } };
    await expect(first.mailbox.receive(ba, withContent(returned, { ...returned.content, delivery: changed })))
      .rejects.toMatchObject({ code: variant === 'stateVersion' ? 'WRITE_CONFLICT' : 'INVALID_ARGUMENT' });
    expect(rows(first.db, 'assignments.delivery')).toEqual([]);
    expect(rows(first.db, 'devices.peerInbox')).toEqual([]);
    const corrected = variant === 'stateVersion' ? returned : withContent(returned, { ...returned.content,
      delivery: { ...delivery, sender: { ...delivery.sender, round: { ...round, role: b, occupancyGeneration: 1 } } } });
    expect((await first.mailbox.receive(ba, corrected)).confirmedThrough).toBe(1);
  }));

it('reports a zero confirmed position and no gaps on an empty incoming stream', () => withWorlds((_first, second) => {
  expect(second.mailbox.index.receivedPosition(ab)).toEqual({ confirmedThrough: 0, gaps: [] });
}));

const C = { deviceId: 'mac-c', instanceId: 'instance-c', worldId: 'world-c' };
const ac = { ...ab, target: C };
it('freezes only the two addressed worlds when a conversation is shared with a third', () => withWorlds(async (first, second) => {
  const dispatch = { conversationId: 'project', messageId: 'other-brief', body: '另一份原稿', offeredTo: { ...C, roleId: 'editor' },
    workspace: first.workspace };
  const localReader = { ...A, roleId: 'reader' };
  // #18: paired worlds share an explicitly named conversation and reconcile the original occurrence.
  const initial = result<PeerMailRecord>(first.call('conversation.send', 'initial', { destination: C, message: { conversationId: 'project', messageId: 'start',
    recipients: [localReader, dispatch.offeredTo], body: '讨论两份原稿', workspace: first.workspace } }));
  const prepared = first.mailbox.prepare(ac, peerOutboxKey(initial))!;
  expect(prepared.mail).toEqual(initial);
  expect(prepared.content.message.conversationId).toBe('project');
  result(first.call('assignments.dispatch', 'assign-c', { dispatch }));
  const next = first.call('assignments.dispatch', 'assign-b', { dispatch: { ...dispatch, offeredTo: b, messageId: 'brief' } });
  expect(result<{ remoteOriginal: RemoteAssignmentRef }>(next).remoteOriginal.participants).toEqual([a, b, localReader]);
  const mail = rows<PeerMailRecord>(first.db, 'devices.peerOutbox').find(item => item.commandId === 'assign-b')!;
  const envelope = first.mailbox.prepare(ab, peerOutboxKey(mail))!;
  expect(envelope.content.message.recipients).toEqual([b, localReader]);
  await second.mailbox.receive(ab, envelope);
  expect(rows(second.db, 'assignments.peerOriginal')).toMatchObject([{ original: { participants: [a, b, localReader] } }]);
}, { otherRoutes: [ac] }));

it('rejects an owner dispatch that omits the original role from the frozen participants', () => withWorlds(async (first, second) => {
  const { original, envelope } = dispatchLetter(first, boss);
  const content: typeof envelope.content = { ...envelope.content, original: { ...original, participants: [b] },
    message: { ...envelope.content.message, recipients: [b] } };
  await expect(second.mailbox.receive(ab, withContent(envelope, content))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(rows(second.db, 'assignments.peerOriginal')).toEqual([]);
  expect(rows(second.db, 'wakeups.mail')).toEqual([]);
  await second.mailbox.receive(ab, envelope);
  expect(deliver(second, original).status).toBe('received');
}));

it('retains empty but recorded attachment progress when the initial acknowledgement arrives late', () => withWorlds(async (first, second) => {
  const { envelope } = dispatchLetter(first);
  const ack = await second.mailbox.receive(ab, envelope);
  const progress = { uploadId: manifest.uploadId, asset: manifest.asset, ready: false, received: [], missing: manifest.chunks };
  const attachments = [{ asset: manifest.asset, state: 'pending' as const, progress }];
  await first.mailbox.acknowledge(ab, { ...ack, attachments });
  await first.mailbox.acknowledge(ab, ack);
  expect(rows(first.db, 'devices.peerSendState')).toMatchObject([{ status: 'confirmed', attachments }]);
}));

it('distinguishes a missing acknowledgement version from an unsupported one', () => withWorlds(async first => {
  await expect(first.mailbox.acknowledge(ab, {} as PeerMailAcknowledgement)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(first.mailbox.acknowledge(ab, { protocolMajor: 2 } as unknown as PeerMailAcknowledgement))
    .rejects.toMatchObject({ code: 'PROTOCOL_UNSUPPORTED' });
}));

it('rejects a remote old assignee delivery at the originating world after local transfer or withdrawal', async () => {
  const localReader = { ...A, roleId: 'reader' };
  for (const kind of ['transfer', 'withdraw'] as const) {
    await withWorlds(async (first, second) => {
      const { original, envelope } = dispatchLetter(first);
      await second.mailbox.receive(ab, envelope);

      const action = first.call(kind === 'transfer' ? 'assignments.transfer' : 'assignments.withdraw', 'act-' + kind, kind === 'transfer'
        ? { assignmentId: original.assignmentId, stateVersion: 1, actionId: 'act-' + kind, toRole: localReader, reason: 'Hand off' }
        : { assignmentId: original.assignmentId, stateVersion: 1, actionId: 'act-' + kind, reason: 'Withdraw' }, a);
      expect(action.status).toBe('applied');

      const mail = result<PeerMailRecord>(deliver(second, original));
      const returned = second.mailbox.prepare(ba, peerOutboxKey(mail))!;
      await expect(first.mailbox.receive(ba, returned)).rejects.toMatchObject({
        code: 'WRITE_CONFLICT', location: 'peer.ownershipVersion',
      });

      const snapshotRows = first.db.prepare('SELECT domain, id, version, value_json FROM current_rows ORDER BY commit_sequence, id').all()
        .map(row => ({
          ref: { domain: String(row.domain), id: String(row.id) },
          row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
        }));
      const assignmentView = workViews({ watermark: 0, rows: snapshotRows }, () => undefined)['assignments.read']({
        method: 'assignments.read', protocolMajor: 1, commandId: 'read-' + kind, target: A, params: { assignmentId: original.assignmentId },
      });
      expect(assignmentView.deliveries).toEqual([]);
      expect(assignmentView.state?.status).toBe(kind === 'transfer' ? 'claimed' : 'withdrawn');
      expect(rows(first.db, 'devices.peerInbox')).toEqual([]);
      const mailbox = readGroupMailbox(first.db, { author: { ...A, kind: 'role', subjectId: a.roleId } }, { role: a });
      expect(mailbox.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['brief']);
    });
  }
});
