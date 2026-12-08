import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { duplexPair } from 'node:stream';
import { expect, it } from 'vitest';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { peerCommandKey, peerOutboxKey, type PeerIdentity, type PeerMailAcknowledgement } from '@rawdesk/contracts/devices';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { peerMailRoutes } from '../../src/peer-mail.js';
import { identity } from '../stage-3/task-17/lan-fixture.js';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
const [{ A, B, pairPorts, proofWorld, editor }, { letters }, { completePeerLetter }, { peerSendReleased }, { worldPeerMail },
  { readWorldView }, { put }, { trustRef }, { worldFile }, { worldCommit }] = await Promise.all([
  'apps/engine/test/stage-3/task-18/fixture.ts', 'apps/engine/test/stage-3/task-18/letters.ts',
  'packages/command-runtime/src/peer-inbox.ts', 'packages/command-runtime/src/peer-outbox.ts',
  'apps/engine/src/execution/peer-receive.ts', 'apps/engine/src/runtime/world-views.ts', 'apps/engine/src/execution/wake.ts',
  'packages/domains/privacy/src/device-trust.ts', 'apps/engine/src/runtime/writer-config.ts', 'apps/engine/src/runtime/writer-commands.ts',
].map(load));

type Store = { world: WorldAddress; db: DatabaseSync; owner: any; commit: any; writer: any; close(): Promise<void> };

function peer(world: WorldAddress, fingerprint: string): PeerIdentity {
  const { worldId, ...address } = world;
  return { mode: 'world', worldId, address, fingerprint };
}
const row = (db: DatabaseSync, domain: string, id: string) => {
  const found = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
  return found && JSON.parse(String(found.value_json));
};
const all = (db: DatabaseSync, domain: string) => db.prepare('SELECT value_json FROM current_rows WHERE domain=? ORDER BY commit_sequence,id')
  .all(domain).map(found => JSON.parse(String(found.value_json)));
// Every durable effect of a writer commit: rows, events, outbox, receipts and the commit counter.
const written = (db: DatabaseSync) => db.prepare(`SELECT (SELECT count(*) FROM current_rows) AS row_count,
  (SELECT max(commit_sequence) FROM current_rows) AS row_commit, (SELECT count(*) FROM events) AS event_count,
  (SELECT count(*) FROM outbox) AS outbox_count, (SELECT count(*) FROM command_receipts) AS receipt_count,
  (SELECT commit_sequence FROM world_state) AS world_commit`).get();

// The public read entry answers inside one read transaction.
function deliveryStatus(store: Store, role: object, params: object) {
  const read = store.db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?');
  const tx = { world: store.world, readRow(ref: { domain: string; id: string }) {
    const found = read.get(ref.domain, ref.id);
    return found && { version: Number(found.version), value: JSON.parse(String(found.value_json)) };
  } };
  store.db.exec('BEGIN');
  try {
    return readWorldView(store.db, tx, { request: { protocolMajor: 1, commandId: randomUUID(), method: 'conversation.deliveryStatus',
      target: role, params }, caller: store.owner, trustedOwner: true });
  } finally { store.db.exec('COMMIT'); }
}

// Stands in for G15's deletion transaction: the device record gets the completion position in a real writer
// commit, then the letter's transport rows are removed and the completion marker stays.
function finishLetter(store: Store, id: string) {
  const letter = row(store.db, 'devices.peerLetter', id);
  const message = row(store.db, 'conversations.message', letter.messageId);
  const position = store.commit('test.finishLetter', (tx: any) => {
    const completed = { commitSequence: tx.commitSequence, ordinal: 0 };
    completePeerLetter(tx, id, completed);
    return completed;
  });
  for (const domain of ['execution.mailInput', 'conversations.roundDelivery', 'conversations.delivery'])
    store.db.prepare("DELETE FROM current_rows WHERE domain=? AND value_json ->> '$.messageId'=?").run(domain, letter.messageId);
  store.db.prepare("DELETE FROM current_rows WHERE domain='conversations.message' AND id=?").run(letter.messageId);
  store.db.prepare('INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal) VALUES (?,?,?,?,?)')
    .run(store.world.worldId, letter.messageId, message.conversationId, position.commitSequence, position.ordinal);
  return { position, messageId: letter.messageId, conversationId: message.conversationId };
}

it.each(['beforeWriter', 'afterCommit'] as const)('confirms the finished letter at both ends by its original number after losing the processed acknowledgement %s',
  async fault => {
    const dir = await mkdtemp(join(tmpdir(), 'rd-g14-pair-'));
    const a: Store = proofWorld(dir, A);
    let b: Store = proofWorld(dir, B);
    const ak = identity(), bk = identity(), from = peer(A, ak.fingerprint), to = peer(B, bk.fingerprint);
    let left: ReturnType<typeof createLanNode>, right: typeof left;
    const am = letters(a, to, () => left);
    let bm = letters(b, from, () => right);
    const reports: string[] = [];
    const missing = peerMailRoutes().remote;
    let cut = true;
    // Drops the first processed acknowledgement before the sending writer, or after it has committed.
    const transport: LanPorts['deliver'] = async function* (kind, wire, hello, signal) {
      const processed = wire.method === 'devices.acknowledgeMail' &&
        (wire.params.payload as PeerMailAcknowledgement).state === 'processed';
      if (processed) reports.push(wire.commandId);
      if (cut && processed && fault === 'beforeWriter') {
        cut = false;
        yield* missing.deliver(kind, wire, hello, signal);
        return;
      }
      for await (const result of am.deliver(kind, wire, hello)) {
        if (cut && processed && fault === 'afterCommit') {
          cut = false;
          left.disconnect(to);
        }
        yield result;
      }
    };
    const ops = missing.operations;
    left = createLanNode(from, ak, { ...pairPorts(a, [to]), operations: ops, deliver: transport });
    const workerLink = (trust: PeerIdentity[]) => createLanNode(to, bk,
      { ...pairPorts(b, trust), operations: ops, deliver: (kind, wire, hello) => bm.deliver(kind, wire, hello) }, () => {
        const [client, server] = duplexPair();
        client.once('close', () => server.destroy()); server.once('close', () => client.destroy());
        left.acceptStream(server);
        return client;
      });
    right = workerLink([from]);
    const link = (generation: number) => right.connect('wss://paired-world.invalid', from, generation);
    try {
      await link(2);
      await am.assignTo(B);
      await am.settle();
      const [received] = all(b.db, 'devices.peerInbox');
      const id = peerCommandKey(received), sent = peerOutboxKey(received);
      const inFlight = row(a.db, 'devices.peerSendState', sent);
      expect(inFlight).toMatchObject({ status: 'confirmed', roles: [{ recipient: editor(B), status: 'pending' }] });
      expect(inFlight).not.toHaveProperty('completedPosition');

      const finished = finishLetter(b, id);
      await bm.settle();
      expect(reports).toEqual([received.commandId]);
      expect(row(a.db, 'devices.peerSendState', sent)).toEqual(fault === 'beforeWriter'
        ? inFlight : { status: 'confirmed', completedPosition: finished.position, attachments: [] });
      expect(all(b.db, 'devices.peerReceiptReport')).toEqual([]);

      // Restart the receiving end on the same root and reconnect under a new generation.
      left.disconnect(to); right.disconnect(from);
      bm.close();
      await right.close();
      const { world, owner } = b;
      const path = worldFile((b as any).options, world.worldId);
      await b.close();
      const db = openWorldDatabase({ path, world, testSkipFullfsync: true });
      const writer = worldTransactions(db, world);
      b = { ...b, db, writer, commit: worldCommit(writer, world, owner), close: async () => db.close() };
      bm = letters(b, from, () => right);
      right = workerLink([]);
      await link(3);
      await bm.settle();
      expect(reports).toEqual([received.commandId, received.commandId]);
      const state = row(a.db, 'devices.peerSendState', sent);
      expect(state).toEqual({ status: 'confirmed', completedPosition: finished.position, attachments: [] });
      expect(peerSendReleased(state, row(a.db, 'devices.peerSentLetter', sent))).toBe(true);
      const completions = a.db.prepare(`SELECT count(*) AS n FROM events WHERE event_json ->> '$.kind'='devices.deliveryChanged'
        AND event_json ->> '$.data.state'='processed'`).get();
      expect(completions).toEqual({ n: 1 });
      expect(all(b.db, 'devices.peerReceiptReport')).toEqual([{ through: expect.any(Number) }]);

      // Both ends answer by the original number with the receiver's whole-letter position and no role receipts.
      const original = { source: A, sourceGeneration: 1, commandId: received.commandId };
      const atSender = deliveryStatus(a, editor(A), original);
      const atReceiver = deliveryStatus(b, editor(B), original);
      for (const view of [atSender, atReceiver]) {
        expect(view.peerDeliveries).toHaveLength(1);
        expect(view.peerDeliveries[0]).toMatchObject({ state: 'processed', completedPosition: finished.position,
          mail: { commandId: received.commandId, targetCommitSequence: received.targetCommitSequence } });
        expect(view.peerDeliveries[0]).not.toHaveProperty('roles');
      }
      expect(atSender.peerDeliveries[0]).toMatchObject({ sendStatus: 'confirmed', waitingForPeer: false });
      expect(deliveryStatus(b, editor(B), { commandId: received.commandId })).toMatchObject({ messages: [], corrections: [],
        processed: [{ messageId: finished.messageId, conversationId: finished.conversationId, completedPosition: finished.position }] });

      // Without the outbox, the same processed report and a late in-flight report change nothing at the sender;
      // a wrong digest, a conflicting position or a wrong world is refused, also without writes.
      a.db.prepare("DELETE FROM outbox WHERE kind='devices.peerMail'").run();
      const ack = worldPeerMail(b.db, b.world, b.writer, b.commit)
        .lookup({ source: A, target: B, sourceGeneration: 1, connectionGeneration: 3 }, received);
      expect(ack).toMatchObject({ state: 'processed', completedPosition: finished.position, attachments: [] });
      expect(ack).not.toHaveProperty('roles');
      const send = (payload: object) => right.requestOnControl(from, 3, 'command', { protocolMajor: 1, commandId: received.commandId,
        method: 'devices.acknowledgeMail', target: A, params: { payload } }, AbortSignal.timeout(5_000));
      const before = written(a.db);
      const { completedPosition: _position, ...common } = ack;
      expect(await send(ack)).toEqual({ received: true });
      expect(await send({ ...common, state: 'inFlight', roles: inFlight.roles })).toEqual({ received: true });
      for (const payload of [{ ...ack, mail: { ...ack.mail, paramsDigest: 'f'.repeat(64) } },
        { ...ack, completedPosition: { ...finished.position, ordinal: finished.position.ordinal + 1 } },
        { ...ack, mail: { ...ack.mail, target: { ...B, worldId: 'elsewhere' } } }]) {
        await expect(send(payload)).rejects.toHaveProperty('error.code');
      }
      expect(written(a.db)).toEqual(before);
      expect(row(a.db, 'devices.peerSendState', sent)).toEqual(state);
      expect(all(a.db, 'budget.posting')).toEqual([]);

      // Unpairing afterwards leaves the receiver's finished letter and its device record in place.
      b.commit('test.unpair', (tx: any) => put(tx, trustRef(from.address), { ...row(b.db, 'devices.trust', trustRef(from.address).id), paired: false }));
      expect(deliveryStatus(b, editor(B), original).peerDeliveries[0]).toMatchObject({ state: 'processed', completedPosition: finished.position });
      expect(row(b.db, 'devices.peerLetter', id)).toMatchObject({ completedPosition: finished.position });
    } finally {
      am.close(); bm.close();
      try { await Promise.all([left.close(), right.close()]); }
      finally {
        try { await Promise.all([a.close(), b.db.isOpen && b.close()]); } finally { await rm(dir, { recursive: true, force: true }); }
      }
    }
  });
