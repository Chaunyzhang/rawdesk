import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { expect, it } from 'vitest';
import type { WorldAddress } from '@rawdesk/contracts/base';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { peerMailRoutes } from '../../src/peer-mail.js';
import { identity } from '../stage-3/task-17/lan-fixture.js';
import { load, rows, type Transaction } from '../stage-3/task-3g-13/fixture.js';

const [{ A, B, pairPorts, proofWorld, editor }, { letters }, { assignOccupant }, { prepareMailWake },
  { prepareDispatch, consumeOpenPermit }, { createBudgetPort, settleRound }, { issueSessionToken, sessionDigest },
  { openOnce }, { CheckpointFile }, { worldFile }, { worldCommit }] = await Promise.all(['apps/engine/test/stage-3/task-18/fixture.ts',
  'apps/engine/test/stage-3/task-18/letters.ts', 'packages/domains/occupancy/src/attempt.ts',
  'apps/engine/src/execution/wake.ts', 'apps/engine/src/execution/dispatch.ts', 'packages/command-runtime/src/admit-round.ts',
  'packages/command-runtime/src/session-caller.ts', 'apps/driver-host/src/session.ts', 'apps/driver-host/src/checkpoint.ts',
  'apps/engine/src/runtime/writer-config.ts', 'apps/engine/src/runtime/writer-commands.ts'].map(load));

function peer(world: WorldAddress, fingerprint: string): PeerIdentity {
  const { worldId, ...address } = world;
  return { mode: 'world', worldId, address, fingerprint };
}

it.each(['beforeWriter', 'afterCommit'])('pairs two worlds and recovers the same delivery after %s', async fault => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-g13-pair-'));
  const a = proofWorld(dir, A);
  let b = proofWorld(dir, B);
  const ak = identity(), bk = identity(), from = peer(A, ak.fingerprint), to = peer(B, bk.fingerprint);
  let left: ReturnType<typeof createLanNode>, right: typeof left;
  const am = letters(a, to, () => left);
  let bm = letters(b, from, () => right);
  const methods: string[] = [], received: string[] = [];
  const missing = peerMailRoutes().remote;
  let cut = true;
  const transport: LanPorts['deliver'] = async function* (kind, wire, hello, signal) {
    if (wire.commandId === 'return') methods.push(wire.method);
    if (cut && wire.commandId === 'return' && fault === 'beforeWriter') {
      cut = false;
      yield* missing.deliver(kind, wire, hello, signal);
      return;
    }
    for await (const result of am.deliver(kind, wire, hello)) {
      if (cut && wire.commandId === 'return' && fault === 'afterCommit') {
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
    const original = await am.assignTo(B);
    await am.settle();
    expect(rows(b.db, 'devices.peerInbox')).toHaveLength(1);
    const role = editor(B), budget = createBudgetPort();
    const round = { role, occupancyGeneration: 2, sessionId: 'work-session', attemptId: 'work-attempt', roundId: 'work-round' };
    const tree = { treeId: 'work-tree', treeGeneration: 1, launchId: 'work-launch' };
    const scope = { scope: 'world', worldId: B.worldId };
    const { frame, caller } = b.commit('fixture.admitOriginal', (tx: Transaction) => {
      tx.apply(assignOccupant(tx, role, { ...scope, execution: b.owner.source, accountRef: 'worker-account', accountConfigVersion: '1',
        driverVersion: '1', settingsVersion: '1', model: 'worker', accountWindowIds: [], relationVersion: 1, grantVersion: 0,
        ruleVersion: 0, sessionId: round.sessionId }, 1));
      const intent = prepareMailWake(b.db, tx, budget, { round, tree, credentialRefs: [], workspace: b.workspace,
        estimate: { intentId: 'open-work', currency: 'USD', estimatedMicros: 20, windows: [],
          basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'worker-quote' } } });
      const { frame } = prepareDispatch(tx, intent, { local: b.owner.source, peer: b.owner.source,
        engineLaunchId: 'worker-world', connectionGeneration: 1 }, 'fixture');
      const binding = { ...scope, role, execution: b.owner.source, tree, occupancyGeneration: round.occupancyGeneration, sessionId: round.sessionId };
      const token = issueSessionToken(binding);
      tx.apply(token.changes);
      return { frame, caller: { source: b.owner.source, principal: 'role', subjectId: role.roleId,
        sourceGeneration: round.occupancyGeneration, session: { ...binding, tokenDigest: sessionDigest(token.secret), revoked: false } } };
    });
    const checkpoint = await CheckpointFile.load(join(dir, 'driver.json'), tree, 1, 'fixture-worker');
    try {
      const submit = () => openOnce(checkpoint, frame, () => {}, (permit: typeof frame.permit) =>
        b.commit('execution.consume', (tx: Transaction) => consumeOpenPermit(tx, budget, permit)), async () => ({ send: async () => {
          received.push(...frame.inputs.map((input: { messageId: string }) => input.messageId));
          return { state: 'vendorAccepted', sourceRef: 'worker-input' };
        } }));
      await submit();
      await submit();
    } finally { await checkpoint.release(); }
    expect(received).toEqual(['brief']);
    const delivery = await bm.handlers.get('assignments.deliver')({ protocolMajor: 1, method: 'assignments.deliver',
      commandId: 'return', target: role, params: { original, delivery: { assignmentId: original.assignmentId,
        messageId: 'finished', body: '交回原稿', artifacts: [] } } }, caller);
    expect(delivery.status).toBe('received');
    b.commit('execution.terminal', (tx: Transaction) => tx.apply(settleRound(tx, budget, frame.permit.consumptionId,
      { kind: 'driver.terminal', header: frame.header, target: { round, vendorSessionId: 'fixture-worker', vendorConnectionGeneration: 1 },
        state: 'completed', sourceRef: 'work-finished' })));
    const state = () => rows(b.db, 'devices.peerSendState')[0]?.status;
    await bm.settle();
    expect(state()).toBe(fault === 'beforeWriter' ? 'queued' : 'possiblySent');
    expect(rows(a.db, 'assignments.delivery')).toHaveLength(fault === 'beforeWriter' ? 0 : 1);
    left.disconnect(to); right.disconnect(from);
    bm.close();
    await right.close();
    const { world, owner, workspace, options } = b;
    const path = worldFile(options, world.worldId);
    await b.close();
    const db = openWorldDatabase({ path, world, testSkipFullfsync: true });
    const writer = worldTransactions(db, world);
    b = { world, owner, workspace, db, writer, commit: worldCommit(writer, world, owner), close: async () => db.close() };
    bm = letters(b, from, () => right);
    right = workerLink([]);
    await link(3);
    await bm.settle();
    await bm.settle();
    expect(methods).toEqual(['devices.receiveMail', fault === 'beforeWriter' ? 'devices.receiveMail' : 'devices.lookupMail']);
    expect(state()).toBe('confirmed');
    expect(rows(a.db, 'assignments.delivery')).toHaveLength(1);
    expect(rows(a.db, 'conversations.message').filter(m => m.messageId === 'finished')).toMatchObject([{ causeId: original.assignmentId }]);
    expect(rows(b.db, 'devices.peerOutbox')).toHaveLength(1);
    expect(rows(b.db, 'budget.permitUse')).toHaveLength(1);
    expect(rows(a.db, 'approvals.consumption')).toHaveLength(0);
    expect(rows(b.db, 'approvals.consumption')).toHaveLength(0);
    expect(rows(b.db, 'budget.posting')).toMatchObject([{ amount: 20, consumptionId: frame.permit.consumptionId }]);
    expect(rows(b.db, 'budget.ledger')).toMatchObject([{ reserved: 0, used: 20 }]);
    expect(rows(a.db, 'budget.reservation')).toEqual([]);
  } finally {
    am.close(); bm.close();
    try { await Promise.all([left.close(), right.close()]); }
    finally {
      try { await Promise.all([a.close(), b.db.isOpen && b.close()]); } finally { await rm(dir, { recursive: true, force: true }); }
    }
  }
});
