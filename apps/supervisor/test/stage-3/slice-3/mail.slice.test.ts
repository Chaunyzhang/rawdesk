import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { connectLocal } from '@rawdesk/device-transport/local';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it, vi } from 'vitest';
import { pair, repo, wire, withInstances, type Guardian, type Site } from '../slice-5/instances.js';

const engine = createRequire(join(repo, 'apps/engine/package.json'));
const { issueSessionToken } = engine('@rawdesk/command-runtime/session-caller');
const role = (s: Site) => ({ ...s.world, roleId: 'editor' });
const workspace = (s: Site) => ({ ownerDeviceId: s.address.deviceId, rootId: 'docs', relativePath: '.' });

// Install only the two occupied seats before either writer starts. All business records come from the running engines.
function seat(site: Site) {
  const db = new DatabaseSync(site.database);
  try {
    const sessionId = randomUUID();
    const issued = issueSessionToken({ role: role(site), execution: site.address, occupancyGeneration: 1, sessionId,
      scope: 'world', worldId: site.id, tree: { launchId: sessionId, treeId: sessionId, treeGeneration: 1 } });
    worldTransactions(db, site.world).commit(wire(site.world, 'fixture.seat', {}, 'seat'),
      { principal: 'owner', source: site.address, subjectId: 'owner', sourceGeneration: 1 }, tx => {
        tx.apply({ rows: [
          { ref: { domain: 'organization.world', id: site.id }, expectedVersion: 0, next: { version: 1,
            value: { office: workspace(site), roleIds: ['editor'],
              organization: { archived: false, values: { executionScope: { scope: 'world', worldId: site.id }, office: workspace(site), relations: [] } } } } },
          { ref: { domain: 'organization.role', id: 'editor' }, expectedVersion: 0, next: { version: 1,
            value: { displayName: 'Editor', scope: 'world',
              organization: { archived: false, values: { displayName: 'Editor', executionScope: { scope: 'world', worldId: site.id } } } } } },
          { ref: { domain: 'occupancy.current', id: 'editor' }, expectedVersion: 0, next: { version: 1,
            value: { occupancyGeneration: 1, sessionId } } },
        ] });
        tx.apply(issued.changes);
        return { status: 'applied', commandId: 'seat', commitSequence: tx.commitSequence, result: {} };
      });
    return issued.secret as string;
  } finally { db.close(); }
}

// This relay never terminates TLS. Cut every socket before forwarding A's first bytes
// after its delivery transaction commits, so B cannot have received that confirmation.
async function relay(port: number, committed: () => boolean) {
  const sockets = new Set<Socket>();
  let armed = false;
  let dropped = false;
  function cut() { for (const socket of sockets) socket.destroy(); }
  const server = createServer(local => {
    const remote = createConnection({ host: '127.0.0.1', port });
    for (const [socket, other] of [[local, remote], [remote, local]] as const) {
      sockets.add(socket);
      socket.on('error', () => other.destroy());
      socket.once('close', () => { sockets.delete(socket); other.destroy(); });
    }
    remote.pipe(local);
    local.on('data', chunk => {
      if (armed && committed()) {
        armed = false;
        cut();
        dropped = true;
      } else remote.write(chunk);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { address: 'wss://127.0.0.1:' + (server.address() as AddressInfo).port, cut, get dropped() { return dropped; },
    arm() { armed = true; }, async close() {
      const done = once(server, 'close');
      server.close(); cut(); await done;
    } };
}

async function roleCli(site: Guardian, token: string, args: string[], params: object, id: string, target: Site['world'] = role(site)) {
  return site.cli([...args,
    '--instance', site.id, '--target', JSON.stringify(target), '--params', JSON.stringify(params), '--command-id', id],
  { ...site.env, RAWDESK_SESSION_TOKEN: token, RAWDESK_ROLE: JSON.stringify(role(site)) });
}

function positions(db: DatabaseSync, id: string) {
  return db.prepare('SELECT domain, stream_id, params_digest, source_sequence, source_commit_sequence, target_commit_sequence FROM peer_mail_positions WHERE command_id=?').all(id);
}
function wakes(db: DatabaseSync) {
  return db.prepare("SELECT id, version, value_json ->> '$.messageId' AS message FROM current_rows WHERE domain='wakeups.mail'").all();
}

it('returns an offline delivery to the issuing seat once after losing its first acknowledgement', async () => {
  let author: string, editor: string;
  await withInstances('world', async (a, b, resources) => {
    const left = resources.use(new DatabaseSync(a.database, { readOnly: true }));
    const right = resources.use(new DatabaseSync(b.database, { readOnly: true }));
    left.exec('PRAGMA busy_timeout=5000');
    right.exec('PRAGMA busy_timeout=5000');
    const { port } = await b.call(wire(b.address, 'pairing.info'));
    if (resources.disposed) throw Error('Slice instance closed');
    const listening = relay(port, () => positions(left, 'return').length === 1);
    resources.defer(async () => (await listening).close());
    const link = await listening;
    const reconnect = await pair(a, b, link.address);
    const read = async (s: Site) => (await connectLocal(s.endpoint)).query as (w: WireCommandEnvelope) => Promise<any>;
    const readA = await read(a), readB = await read(b);
    const offered = await roleCli(a, author, ['assignments', 'dispatch'], { dispatch: { conversationId: 'draft',
      messageId: 'brief', body: 'Revise the draft', offeredTo: role(b), workspace: workspace(a) } }, 'dispatch');
    const original = offered.result.remoteOriginal;
    expect(original).toMatchObject({ origin: { role: role(a), messageId: 'brief' }, assignee: role(b) });
    const status = (site: Site, query: typeof readA, commandId: string) =>
      query(wire(role(site), 'conversation.deliveryStatus', { commandId }));
    await vi.waitFor(async () => expect(await status(a, readA, 'dispatch')).toMatchObject({
      peerDeliveries: [{ confirmedThrough: 1, gaps: [], waitingForPeer: false }] }), { timeout: 3000 });
    const inbox = await readB(wire(role(b), 'conversation.read'));
    expect(inbox.entries).toMatchObject([{ kind: 'message', value: { messageId: 'brief', body: 'Revise the draft', mentions: [role(b)] } }]);
    const received = await readB(wire(role(b), 'assignments.read', { assignmentId: inbox.entries[0].value.causeId }));
    expect(received.remoteOriginal).toEqual(original);
    const bWake = wakes(right);
    expect(bWake).toEqual([{ id: 'editor', version: 1, message: 'brief' }]);
    link.cut();
    await Promise.all(([[a, b], [b, a]] as const).map(([local, peer]) => vi.waitFor(async () => {
      const snapshot = await local.call(wire(local.world, 'devices.status', { peer: peer.address }));
      expect(snapshot.devices).toMatchObject([{ state: 'offline', connectionGeneration: 2, peer: { address: peer.address } }]);
    }, { timeout: 3000 })));
    const filed = await roleCli(b, editor, ['assignments', 'deliver'], { original: received.remoteOriginal, delivery: {
      assignmentId: original.assignmentId, messageId: 'revision', body: 'Revised text', artifacts: [],
    } }, 'return');
    expect(filed.result).toMatchObject({ source: b.world, target: a.world, sourceSequence: 1, commandId: 'return' });
    expect(filed.result).not.toHaveProperty('targetCommitSequence');
    expect(positions(left, 'return')).toEqual([]);
    expect(await status(b, readB, 'return')).toMatchObject({
      peerDeliveries: [{ waitingForPeer: true, waitingReason: 'peerOffline', sendStatus: 'queued' }],
    });
    const newMail = await roleCli(b, editor, ['conversation', 'send'], { destination: a.world, message: {
      conversationId: 'followup', messageId: 'followup', body: 'Later request', recipients: [role(a)], workspace: workspace(b),
    } }, 'offline-request', b.world);
    const cancel = { source: b.world, target: a.world, sourceGeneration: newMail.result.sourceGeneration, commandId: 'offline-request' };
    await vi.waitFor(async () => expect(await status(b, readB, cancel.commandId)).toMatchObject({
      peerDeliveries: [{ waitingForPeer: true, waitingReason: 'peerOffline', sendStatus: 'queued' }] }), { timeout: 3000 });
    expect(await roleCli(b, editor, ['devices', 'cancel-mail'], cancel, 'cancel')).toMatchObject({ result: { status: 'cancelled' } });
    expect(await status(b, readB, cancel.commandId)).toMatchObject({ peerDeliveries: [{ waitingForPeer: false, sendStatus: 'cancelled' }] });
    link.arm();
    try { await reconnect(3); }
    catch (reason) {
      // The deliberate cut can also interrupt the chunks handshake after control delivered the return.
      if (!link.dropped || (reason as { error?: { code: string } })?.error?.code !== 'HOST_OFFLINE') throw reason;
    }
    await vi.waitFor(() => expect(link.dropped).toBe(true), { timeout: 3000 });
    const beforeReplay = positions(left, 'return');
    expect(beforeReplay).toMatchObject([{ domain: 'devices.peerInbox', target_commit_sequence: expect.any(Number) }]);
    expect(await status(b, readB, 'return')).toMatchObject({ peerDeliveries: [{ waitingForPeer: true, sendStatus: 'possiblySent' }] });
    const aWake = wakes(left);
    expect(aWake).toEqual([{ id: 'editor', version: 1, message: 'revision' }]);
    await reconnect(4);
    await vi.waitFor(async () => expect(await status(b, readB, 'return')).toMatchObject({
      peerDeliveries: [{ confirmedThrough: 1, gaps: [], waitingForPeer: false }] }), { timeout: 3000 });
    for (const [id, sender, receiver] of [['dispatch', left, right], ['return', right, left]] as const) {
      const source = positions(sender, id), target = positions(receiver, id);
      expect(source).toMatchObject([{ domain: 'devices.peerOutbox', source_sequence: 1,
        source_commit_sequence: expect.any(Number), target_commit_sequence: expect.any(Number) }]);
      expect(target).toEqual([{ ...source[0], domain: 'devices.peerInbox' }]);
    }
    const mailbox = await readA(wire(role(a), 'conversation.read', { conversationId: 'draft' }));
    expect(mailbox.entries).toMatchObject([
      { kind: 'message', value: { messageId: 'brief' } },
      { kind: 'message', value: { messageId: 'revision', body: 'Revised text',
        causeId: original.assignmentId, mentions: [role(a)], sender: { worldId: b.id, subjectId: 'editor' } } },
    ]);
    expect((await readA(wire(role(a), 'assignments.read', { original }))).deliveries).toMatchObject([
      { delivery: { assignmentId: original.assignmentId, sender: { role: role(b) } }, message: { messageId: 'revision' } },
    ]);
    expect((await readB(wire(role(b), 'conversation.read'))).entries.filter((e: { kind: string; value: { messageId?: string } }) =>
      e.kind === 'message' && e.value.messageId === 'brief')).toHaveLength(1);
    expect(positions(left, 'return')).toEqual(beforeReplay);
    expect(wakes(left)).toEqual(aWake);
    expect(wakes(right)).toEqual(bWake);
    expect(positions(left, 'offline-request')).toEqual([]);
    expect(left.prepare("SELECT count(*) AS n FROM events WHERE event_json ->> '$.kind'='assignments.delivered'").get()).toEqual({ n: 1 });
  }, (a, b) => { author = seat(a); editor = seat(b); });
}, 29_000);
