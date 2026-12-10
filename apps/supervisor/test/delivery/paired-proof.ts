import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { duplexPair } from 'node:stream';
import { expect } from 'vitest';
import type { RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import { peerCommandKey, peerOutboxKey, type PeerIdentity } from '@rawdesk/contracts/devices';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { peerMailRoutes } from '../../src/peer-mail.js';
import { identity } from '../support/lan-fixture.js';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
const [
  { letterCompletion },
  { worldPeerMail },
  { readWorldView },
  { A, B, pairPorts, proofWorld, editor },
  { letters },
  { put },
  { trustRef },
] = await Promise.all([
  'apps/engine/src/runtime/final-collection.ts',
  'apps/engine/src/execution/peer-receive.ts',
  'apps/engine/src/runtime/world-views.ts',
  'apps/engine/test/support/execution.ts',
  'apps/engine/test/support/letters.ts',
  'apps/engine/src/execution/wake.ts',
  'packages/domains/privacy/src/device-trust.ts',
].map(load));

function peer(world: WorldAddress, fingerprint: string): PeerIdentity {
  const { worldId, ...address } = world;
  return { mode: 'world', worldId, address, fingerprint };
}

export function readCurrentRow(db: DatabaseSync, domain: string, id: string) {
  const found = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id) as { value_json: string } | undefined;
  return found && JSON.parse(String(found.value_json));
}

export function queryDeliveryStatus(store: ReturnType<typeof proofWorld>, role: RoleAddress, lookup: Record<string, unknown>) {
  store.db.exec('BEGIN');
  const stop = new AbortController();
  try {
    const stmt = store.db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?');
    const tx = {
      world: store.world,
      readRow(ref: { domain: string; id: string }) {
        const found = stmt.get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
        return found && { version: Number(found.version), value: JSON.parse(String(found.value_json)) };
      },
    };
    return readWorldView(store.db, tx, {
      caller: store.owner, trustedOwner: true,
      request: { protocolMajor: 1, commandId: randomUUID(), method: 'conversation.deliveryStatus', target: role, params: lookup },
    }) as DeliveryStatus;
  } finally {
    store.db.exec('ROLLBACK');
  }
}

export async function runPairedDeliveryCycle(
  parentDir: string,
  options?: {
    worldA?: WorldAddress;
    worldB?: WorldAddress;
    beforeClose?(ctx: {
      a: ReturnType<typeof proofWorld>;
      b: ReturnType<typeof proofWorld>;
      lookup: { source: WorldAddress; sourceGeneration: number; commandId: string };
      bCompletedPosition: { owner: RoleAddress['worldId'] extends string ? WorldAddress : never; commitSequence: number; [k: string]: unknown };
    }): Promise<void> | void;
  },
) {
  const worldA = options?.worldA ?? A;
  const worldB = options?.worldB ?? B;
  const pairDir = join(parentDir, 'paired');
  mkdirSync(pairDir, { recursive: true });
  const a = proofWorld(pairDir, worldA);
  const b = proofWorld(pairDir, worldB);
  const ak = identity(), bk = identity(), from = peer(worldA, ak.fingerprint), to = peer(worldB, bk.fingerprint);
  let left: ReturnType<typeof createLanNode> | undefined;
  let right: ReturnType<typeof createLanNode> | undefined;
  const am = letters(a, to, () => left);
  const bm = letters(b, from, () => right);
  const remote = peerMailRoutes().remote;
  left = createLanNode(from, ak, { ...pairPorts(a, [to]), operations: remote.operations, deliver: am.deliver });
  right = createLanNode(to, bk, { ...pairPorts(b, [from]), operations: remote.operations, deliver: bm.deliver }, () => {
    const [c, s] = duplexPair();
    c.once('close', () => s.destroy());
    s.once('close', () => c.destroy());
    left!.acceptStream(s);
    return c;
  });

  const stop = new AbortController();
  try {
    await right.connect('wss://pair-g16.invalid', from, 2);
    const original = await am.assignTo(worldB);
    await am.settle();
    const received = readCurrentRow(b.db, 'devices.peerInbox', b.db.prepare("SELECT id FROM current_rows WHERE domain='devices.peerInbox' LIMIT 1").get()!.id as string);
    const letterKey = peerCommandKey(received);
    const outboxKey = peerOutboxKey(received);
    const lookup = { source: worldA, sourceGeneration: 1, commandId: received.commandId };

    // 1. In-flight check on sender A.
    const inFlightPeer = queryDeliveryStatus(a, editor(worldA), lookup);
    expect(inFlightPeer.peerDeliveries).toHaveLength(1);
    expect(inFlightPeer.peerDeliveries![0]).toMatchObject({ state: 'inFlight' });
    const inFlightSendState = readCurrentRow(a.db, 'devices.peerSendState', outboxKey);
    expect(inFlightSendState.roles).toBeDefined();

    // 2. Receiver B consumes & completes deletion; bm pushes confirmed ACK back to sender A.
    const bMessageId = readCurrentRow(b.db, 'devices.peerLetter', letterKey).messageId as string;
    b.commit('test.consumeB', (tx: { readRow: (r: { domain: string; id: string }) => { version: number; value: Record<string, unknown> } | undefined; apply: (c: unknown) => void }) => {
      const id = JSON.stringify([bMessageId, editor(worldB).roleId]);
      const d = tx.readRow({ domain: 'conversations.delivery', id })!;
      const rd = tx.readRow({ domain: 'conversations.roundDelivery', id })!;
      tx.apply({ rows: [
        { ref: { domain: 'conversations.delivery', id }, expectedVersion: d.version, next: { version: d.version + 1, value: { ...d.value, status: 'consumed' } } },
        { ref: { domain: 'conversations.roundDelivery', id }, expectedVersion: rd.version, next: { version: rd.version + 1, value: { ...rd.value, state: 'consumed' } } },
      ] });
    });
    const bDone = letterCompletion(b.db, worldB).complete(b.writer, b.owner).completed;
    expect(bDone).toHaveLength(1);
    await bm.settle();
    expect(b.db.prepare("SELECT count(*) n FROM current_rows WHERE domain IN ('conversations.message','conversations.delivery')").get()).toEqual({ n: 0 });

    // 3. Sender A also executes REAL G15 letterCompletion deletion and clears its message + outbox!
    const aDone = letterCompletion(a.db, worldA).complete(a.writer, a.owner).completed;
    expect(aDone).toHaveLength(1);
    expect(a.db.prepare("SELECT count(*) n FROM current_rows WHERE domain='conversations.message'").get()).toEqual({ n: 0 });
    expect(a.db.prepare("SELECT count(*) n FROM outbox WHERE kind='devices.peerMail'").get()).toEqual({ n: 0 });
    expect(readCurrentRow(a.db, 'devices.peerSentLetter', outboxKey)).toBeDefined();
    expect(readCurrentRow(a.db, 'devices.peerSendState', outboxKey)).toMatchObject({
      status: 'confirmed', completedPosition: bDone[0]!.position,
    });

    // 4. Both A and B report state='processed' with B's completedPosition and NO roles after deletion on BOTH sides.
    for (const view of [queryDeliveryStatus(a, editor(worldA), lookup), queryDeliveryStatus(b, editor(worldB), lookup)]) {
      expect(view.peerDeliveries).toHaveLength(1);
      expect(view.peerDeliveries![0]).toMatchObject({ state: 'processed', completedPosition: bDone[0]!.position });
      expect(view.peerDeliveries![0]).not.toHaveProperty('roles');
    }

    // 5. Replaying stale inFlight acknowledgement cannot regress completedPosition or resurrect roles.
    const ack = worldPeerMail(b.db, b.world, b.writer, b.commit)
      .lookup({ source: worldA, target: worldB, sourceGeneration: 1, connectionGeneration: 2 }, received);
    const { completedPosition: _pos, ...common } = ack;
    await expect(right.requestOnControl(from, 2, 'command', {
      protocolMajor: 1, commandId: received.commandId, method: 'devices.acknowledgeMail', target: worldA,
      params: { payload: { ...common, state: 'inFlight', roles: inFlightSendState.roles } },
    }, stop.signal)).resolves.toEqual({ received: true });
    expect(readCurrentRow(a.db, 'devices.peerSendState', outboxKey)).toMatchObject({
      status: 'confirmed', completedPosition: bDone[0]!.position,
    });
    expect(readCurrentRow(a.db, 'devices.peerSendState', outboxKey)).not.toHaveProperty('roles');
    expect(original.assignmentId).toBeDefined();

    // 6. Unpair retains durable local completedPosition while cross-instance RPC fails trust check.
    b.commit('test.unpair', (tx: { apply: (c: unknown) => void }) => put(tx, trustRef(from.address), {
      peer: from, paired: false, connectionGeneration: 2, decisionId: 'unpair',
    }));
    expect(queryDeliveryStatus(b, editor(worldB), lookup).peerDeliveries![0]).toMatchObject({
      state: 'processed', completedPosition: bDone[0]!.position,
    });
    await expect(left.requestOnControl(to, 2, 'query', {
      protocolMajor: 1, commandId: randomUUID(), method: 'devices.lookupMail', target: worldB, params: { lookup },
    }, stop.signal)).rejects.toBeDefined();

    await options?.beforeClose?.({ a, b, lookup, bCompletedPosition: bDone[0]!.position });
  } finally {
    stop.abort();
    am.close();
    bm.close();
    await Promise.allSettled([left?.close(), right?.close(), a.close(), b.close()]);
  }
}
