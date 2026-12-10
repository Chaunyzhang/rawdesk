import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { ApprovalPending, FormPending } from '@rawdesk/contracts/driver';
import { executionDigest, openRoundDigest, type ExecutionFrame, type LiveExecution, type OpenRoundV2, type SendEvidence,
  type SessionObservation } from '@rawdesk/contracts/harness';
import type { StreamACK, TreeOutput } from '@rawdesk/contracts/tree';
import { CheckpointFile, enqueue } from '../../src/checkpoint.js';
import { EngineLink, type EngineConnection } from '../../src/engine-link.js';
import { HostedSessions, type SessionProtocol } from '../../src/sessions.js';
import { device, header, setup } from './fixtures.js';

const caps = { permissionReply: false, formReply: false, interrupt: false, intervene: false,
  stopSubagent: false, accountProbe: false, accountIdentityAnchor: false };

async function createSessionRig() {
  const dir = await mkdtemp(join(tmpdir(), 'rd-sessions-'));
  const { seat, tree, round, open, permit, workspace } = setup('A', 'version');
  const store = await CheckpointFile.load(join(dir, 'checkpoint'), tree, 1, 'vendor-A', { testSkipSync: true });
  onTestFinished(async () => { await store.release().catch(() => {}); await rm(dir, { recursive: true, force: true }); });
  const engine = new EngineLink(store, 'host', async () => ({ ...device, engineLaunchId: 'engine' }), () => true);
  const pool = new HostedSessions('driver', 'version', 'host');
  const target = { round, vendorSessionId: 'vendor-A', vendorConnectionGeneration: 1 };
  const session = { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId };
  const authority = new Map<string, LiveExecution>();
  const v2: OpenRoundV2 = { ...open, kind: 'driver.openRoundV2', parameterDigest: '', inputs: [
    { kind: 'occurrence', occurrenceId: 'tick', scope: { scope: 'node', worldId: 'studio', scopeId: 'A' }, reason: 'scheduled' },
  ] };
  v2.parameterDigest = openRoundDigest(v2);
  let outputs: SessionObservation[] = [];
  const acks: StreamACK[] = [];
  const sent: ExecutionFrame[] = [];
  const encode = async (f: ExecutionFrame): Promise<SendEvidence> => {
    sent.push(f);
    return { state: 'possiblySent' as const, sourceRef: f.header.requestId };
  };
  const send = vi.fn(async () => ({ state: 'possiblySent' as const, sourceRef: v2.header.requestId }));
  const consume = vi.fn(async () => 'consumed' as const);
  const protocol: SessionProtocol = {
    engine, prepareOpen: async () => ({ send }), encoders: { formReply: encode, permissionReply: encode, interrupt: encode },
    io: work => work(), releaseAtSafePoint: async () => {},
    output: { header: id => header(id), map: () => ({ reports: outputs, mapping: { original: round.attemptId } }),
      async acknowledge(ack) {
        const check = await CheckpointFile.load(join(dir, 'checkpoint'), tree, 1, undefined, { testSkipSync: true });
        try {
          const disk = check.snapshot();
          expect(disk.contiguousThrough).toBeGreaterThanOrEqual(ack.position.contiguousThrough);
          expect(disk.mapping).toEqual({ original: round.attemptId });
        } finally { await check.release(); }
        acks.push(ack);
      } },
  };
  const endpoint = await pool.bind(store, seat, 1, protocol, { consumePermit: consume,
    issuedOpen: async id => id === v2.header.requestId ? { ...v2, originalRequestId: id } : undefined,
    execution: id => authority.get(id) });
  type Wire = Parameters<EngineConnection['deliver']>[0];
  const makeLink = (generation: number, customDeliver?: EngineConnection['deliver']) => {
    const delivered: Wire[] = [];
    const drainedResolvers: (() => void)[] = [];
    const matchWaiters: { match: (frame: Wire) => boolean; resolve: () => void }[] = [];
    const connection: EngineConnection = {
      peer: device, local: device, engineLaunchId: 'engine', generation,
      async deliver(frame) {
        delivered.push(frame);
        for (let i = matchWaiters.length - 1; i >= 0; i--) {
          if (matchWaiters[i]!.match(frame)) matchWaiters.splice(i, 1)[0]!.resolve();
        }
        if (customDeliver) return customDeliver(frame);
        if (frame.kind === 'driver.checkpoint') return {};
      },
      drained() {
        for (const ok of drainedResolvers.splice(0)) ok();
      },
    };
    return {
      connection, delivered,
      nextDrained: () => new Promise<void>(ok => drainedResolvers.push(ok)),
      waitFrame: (match: (frame: Wire) => boolean) => delivered.some(match)
        ? Promise.resolve()
        : new Promise<void>(resolve => matchWaiters.push({ match, resolve })),
    };
  };
  const handshake = (c: EngineConnection) => endpoint.handshake(c,
    { kind: 'driver.handshake', header: header('checkpoint', c.generation), tree, challenge: 'challenge' });
  return {
    dir, seat, tree, round, open, permit, workspace, store, engine, pool, target, session, authority, v2,
    setOutputs: (next: SessionObservation[]) => { outputs = next; },
    acks, sent, encode, send, consume, protocol, endpoint, makeLink, handshake,
  };
}

it('rejects a mismatched seat and replays retained opening reports once after handshake', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-opened-'));
  let store: CheckpointFile | undefined;
  try {
    const { tree, round, permit, open, workspace, seat } = setup('A', 'version');
    store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A', { testSkipSync: true });
    const target = { round, vendorSessionId: 'vendor-A', vendorConnectionGeneration: 1 };
    const id = open.header.requestId;
    await store.update(state => {
      state.admission = { requestId: id, digest: openRoundDigest(open), permit, receipt: { state: 'possiblySent', sourceRef: id } };
      enqueue(state, [{ kind: 'driver.roundOpenedV2', openRequestId: id, sourceRef: 'raw/init', target,
        runtime: { driverId: 'driver', platform: 'darwin', authMode: 'subscription', execution: device,
          configurationDigest: 'config', accountRef: 'account-A', accountConfigVersion: '1', actualDriverVersion: 'version' },
        workspaceIdentity: { workspace, volumeId: '1', fileId: '2' },
        session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId } },
        { kind: 'driver.cancelReady', target, evidenceRef: 'raw/ready' }]);
    });
    const engine = new EngineLink(store, 'host', async () => ({ ...device, engineLaunchId: 'engine' }), () => true);
    await expect(new HostedSessions('driver', 'version', 'host').bind(store, { ...seat, sessionId: 'other-seat' }, 2,
      { engine } as SessionProtocol, { consumePermit: vi.fn(), issuedOpen: vi.fn(), execution: vi.fn() })).rejects.toThrow('Checkpoint seat mismatch');
    const facts: Parameters<EngineConnection['deliver']>[0][] = [];
    const drained = Promise.withResolvers<void>();
    const conn: EngineConnection = { peer: device, local: device, engineLaunchId: 'engine', generation: 1,
      async deliver(fact) { facts.push(fact); if (fact.kind === 'driver.checkpoint') return {}; },
      drained() { drained.resolve(); } };
    await engine.handshake(conn, { kind: 'driver.handshake', header: header('connect', 1), tree, challenge: 'q' }, caps);
    await drained.promise;
    expect(store.snapshot().reports).toHaveLength(0);
    expect(facts.map(f => f.kind)).toEqual(['driver.checkpoint', 'driver.roundOpenedV2', 'driver.cancelReady']);
    expect(facts[1]).toMatchObject({ kind: 'driver.roundOpenedV2', openRequestId: id, sourceRef: 'raw/init' });
  } finally { await store?.release().catch(() => {}); await rm(dir, { recursive: true, force: true }); }
});

it('rejects conflicting handshakes while connecting, replays roundOpenedV2 under new generation, and supersedes stale handshakes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-handshake-'));
  let store: CheckpointFile | undefined;
  try {
    const { tree, round, permit, open, workspace, seat } = setup('A', 'version');
    store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A', { testSkipSync: true });
    const id = open.header.requestId;
    await store.update(state => {
      state.admission = { requestId: id, digest: openRoundDigest(open), permit, receipt: { state: 'possiblySent', sourceRef: id } };
      enqueue(state, [{ kind: 'driver.roundOpenedV2', openRequestId: id, sourceRef: 'raw/init',
        target: { round, vendorSessionId: 'vendor-A', vendorConnectionGeneration: 1 },
        runtime: { driverId: 'driver', platform: 'darwin', authMode: 'subscription', execution: device,
          configurationDigest: 'config', accountRef: 'account-A', accountConfigVersion: '1', actualDriverVersion: 'version' },
        workspaceIdentity: { workspace, volumeId: '1', fileId: '2' },
        session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId } }]);
    });
    const engine = new EngineLink(store, 'host', async () => ({ ...device, engineLaunchId: 'engine' }), () => true);
    const facts: Parameters<EngineConnection['deliver']>[0][] = [];
    const link = (generation: number, deliver?: EngineConnection['deliver']): EngineConnection => ({
      peer: device, local: device, engineLaunchId: 'engine', generation,
      deliver: deliver ?? (async fact => { facts.push(fact); if (fact.kind === 'driver.checkpoint') return {}; }),
    });
    const connect = (c: EngineConnection, connected?: () => void) =>
      engine.handshake(c, { kind: 'driver.handshake', header: header('connect', c.generation), tree, challenge: 'q' }, caps, connected);
    await connect(link(1));

    const announced = Promise.withResolvers<void>(), ack2 = Promise.withResolvers<void>();
    const updated = link(2, async fact => {
      facts.push(fact);
      if (fact.kind === 'driver.checkpoint') { announced.resolve(); await ack2.promise; return {}; }
    });
    const connected = vi.fn(() => engine.require(updated, header('live', 2)));
    const pending = connect(updated, connected);
    await announced.promise;
    await expect(engine.handshake(link(3), { kind: 'driver.handshake', header: header('wrong', 3), tree: { ...tree, treeId: 'other' }, challenge: 'q' }, caps))
      .rejects.toThrow('Driver handshake does not match the registered engine or tree');
    await expect(connect(link(1))).rejects.toThrow('Driver handshake does not match the registered engine or tree');
    ack2.resolve();
    await pending;
    expect(connected).toHaveBeenCalledTimes(1);
    await engine.replayOpened(updated, header(id, 2));
    expect(facts.at(-1)).toMatchObject({ kind: 'driver.roundOpenedV2', openRequestId: id, header: expect.objectContaining({ connectionGeneration: 2 }) });

    const checkpointSent = Promise.withResolvers<void>(), ack3 = Promise.withResolvers<void>();
    const stale = link(3, async () => { checkpointSent.resolve(); await ack3.promise; });
    const obsoleteCallback = vi.fn();
    const superseded = connect(stale, obsoleteCallback);
    await checkpointSent.promise;
    await connect(link(4));
    ack3.resolve();
    await expect(superseded).rejects.toThrow('Handshake superseded');
    expect(obsoleteCallback).not.toHaveBeenCalled();
  } finally { await store?.release().catch(() => {}); await rm(dir, { recursive: true, force: true }); }
});

it('validates open requests, rejects incompatible form updates, and replays unacknowledged forms with original requestId', async () => {
  const rig = await createSessionRig();
  expect(rig.pool.session(rig.session)).toBe(rig.endpoint);
  expect(() => rig.pool.session({ ...rig.session, vendorInstanceId: 'other' })).toThrow('Unknown host session');

  const lost = Promise.withResolvers<void>();
  const l1 = rig.makeLink(1, async r => { if (r.kind === 'driver.checkpoint') return {}; if (r.kind === 'driver.formPending') await lost.promise; });
  await rig.handshake(l1.connection);
  await expect(rig.endpoint.open(l1.connection, { ...rig.v2, permit: { ...rig.permit, reservationId: 'unissued' } })).rejects.toThrow('ACCESS_DENIED');
  await expect(rig.endpoint.open(l1.connection, { ...rig.v2, inputs: rig.open.inputs })).rejects.toThrow('ACCESS_DENIED');
  await expect(rig.endpoint.open(l1.connection, { ...rig.v2, tree: { ...rig.tree, treeId: 'B' } })).rejects.toThrow('No issued open for this host session');
  expect(rig.consume).not.toHaveBeenCalled();

  const receipt = await rig.endpoint.open(l1.connection, rig.v2);
  expect(await rig.endpoint.open(l1.connection, rig.v2)).toEqual(receipt);
  expect(rig.consume).toHaveBeenCalledTimes(1);
  expect(rig.send).toHaveBeenCalledTimes(1);

  const form: FormPending = { kind: 'driver.formPending', header: header('form-report'), session: rig.session, target: rig.target,
    vendorRequestId: 'original', sourceRef: 'raw/1', parameterDigest: 'original-digest', fields: [{ fieldId: 'comment', label: 'Comment', kind: 'text' }] };
  rig.setOutputs([form]);
  const output: TreeOutput = { kind: 'tree.output', header: header('data'), tree: rig.tree, sequence: 1, stream: 'stdout', continued: false, bytesBase64: '' };
  await expect(rig.endpoint.record({ ...output, sequence: 2 })).rejects.toThrow('Non-contiguous tree output');
  expect(rig.acks).toHaveLength(0);

  const firstFormDelivered = l1.waitFrame(r => r.kind === 'driver.formPending');
  await rig.endpoint.record(output);
  await firstFormDelivered;
  rig.endpoint.disconnect(l1.connection);

  const l2 = rig.makeLink(2);
  const drainedForm = l2.nextDrained();
  const checkpoint = await rig.handshake(l2.connection);
  await drainedForm;
  expect(checkpoint.positions[0]).toMatchObject({ consumer: 'driverHost', contiguousThrough: 1 });
  expect(checkpoint.liveRound).toMatchObject({ target: rig.target, consumptionId: rig.permit.consumptionId });
  expect(l2.delivered.map(r => r.kind)).toEqual(['driver.checkpoint', 'driver.formPending']);
  expect(l2.delivered[1]?.header.requestId).toBe(l1.delivered.at(-1)?.header.requestId);

  rig.setOutputs([{ ...form, fields: [{ fieldId: 'secret', kind: 'secret', label: 'Changed' }] }]);
  await expect(rig.endpoint.record({ ...output, sequence: 2 })).rejects.toThrow('Live form request changed');
  rig.setOutputs([{ ...form, parameterDigest: 'changed' }]);
  await expect(rig.endpoint.record({ ...output, sequence: 2 })).rejects.toThrow('Live form request changed');
  await rig.endpoint.record(output);
  expect(rig.acks.map(a => a.position.contiguousThrough)).toEqual([1, 1]);

  rig.setOutputs([
    { kind: 'driver.accountState', target: rig.target, session: rig.session, account: { accountRef: 'account-A', state: 'available', sourceRef: 'raw/2', observedAtMs: 1 }, header: header('account') },
    { kind: 'driver.cancelReady', target: rig.target, evidenceRef: 'raw/2', header: header('ready') },
  ]);
  const drainedBatch = l2.nextDrained();
  await rig.endpoint.record({ ...output, sequence: 2 });
  await drainedBatch;
  expect(l2.delivered.map(r => r.kind)).toEqual(['driver.checkpoint', 'driver.formPending', 'driver.accountState', 'driver.cancelReady']);
  expect(rig.store.snapshot().reports).toEqual([]);
  await rig.endpoint.record({ ...output, sequence: 2 });
  expect(l2.delivered.filter(r => r.kind === 'driver.cancelReady')).toHaveLength(1);

  // A delayed ACK from the detached link must not erase the live form; reconnect leaves forms intact.
  lost.resolve();
  const l3 = rig.makeLink(3);
  const drained3 = l3.nextDrained();
  await rig.handshake(l3.connection);
  await drained3;
  expect(rig.store.snapshot().reports).toEqual([]);
  expect(rig.store.snapshot().forms).toHaveLength(1);
});

it('rejects mismatched or stale execute frames, deduplicates formReply, and fences failed interrupts', async () => {
  const rig = await createSessionRig();
  const l1 = rig.makeLink(1);
  await rig.handshake(l1.connection);
  await rig.endpoint.open(l1.connection, rig.v2);
  const form: FormPending = { kind: 'driver.formPending', header: header('form-report'), session: rig.session, target: rig.target,
    vendorRequestId: 'original', sourceRef: 'raw/1', parameterDigest: 'original-digest', fields: [{ fieldId: 'comment', label: 'Comment', kind: 'text' }] };
  rig.setOutputs([form]);
  const drainedForm = l1.nextDrained();
  await rig.endpoint.record({ kind: 'tree.output', header: header('data'), tree: rig.tree, sequence: 1, stream: 'stdout', continued: false, bytesBase64: '' });
  await drainedForm;

  const staleLink = rig.makeLink(1).connection;
  const f: ExecutionFrame = { kind: 'harness.execute', session: rig.session, target: rig.target, permit: rig.permit, header: header('reply', 1),
    originalRequestId: form.vendorRequestId, parameterDigest: form.parameterDigest, intent: { kind: 'formReply', answers: [{ fieldId: 'comment', text: 'hello' }] } };
  rig.authority.set('reply', { ...f, form: { ...form, header: l1.delivered[1]!.header } });
  await expect(rig.endpoint.execute(staleLink, f)).rejects.toThrow('Engine connection is detached');
  await expect(rig.endpoint.execute(l1.connection, { ...f, session: { ...rig.session, vendorInstanceId: 'B' } })).rejects.toThrow('No live execution for this request');
  await expect(rig.endpoint.execute(l1.connection, { ...f, intent: { kind: 'permissionReply', basis: 'notListed', decision: 'allow', actionId: 'a', toolCallId: 't' } })).rejects.toThrow('ACCESS_DENIED');
  await expect(rig.endpoint.execute(l1.connection, { ...f, intent: { kind: 'formReply', answers: [{ fieldId: 'other', text: 'hello' }] } })).rejects.toThrow('ACCESS_DENIED');
  expect(rig.sent).toHaveLength(0);

  const [one, two] = await Promise.all([rig.endpoint.execute(l1.connection, f), rig.endpoint.execute(l1.connection, f)]);
  expect(one).toEqual(two);
  expect(rig.sent).toHaveLength(1);
  expect(await rig.endpoint.execute(l1.connection, f)).toEqual(one);

  const interrupt = { ...f, originalRequestId: rig.v2.header.requestId, header: header('interrupt', 1), intent: { kind: 'interrupt' } } as const;
  const stop = { ...interrupt, parameterDigest: executionDigest(interrupt) };
  rig.authority.set('interrupt', stop);
  const stopEncoder = vi.fn(rig.encode).mockResolvedValueOnce({ state: 'notSent', sourceRef: 'interrupt' });
  rig.protocol.encoders.interrupt = stopEncoder;
  const lookup = vi.spyOn(rig.authority, 'get').mockReturnValueOnce(stop).mockReturnValueOnce(undefined);
  await expect(rig.endpoint.execute(l1.connection, stop)).rejects.toThrow('No live execution');
  lookup.mockRestore();
  expect(stopEncoder).not.toHaveBeenCalled();
  expect(await rig.endpoint.execute(l1.connection, stop)).toMatchObject({ state: 'notSent' });
  const retry = { ...stop, header: header('interrupt-retry', 1) };
  rig.authority.set('interrupt-retry', retry);
  expect(await rig.endpoint.execute(l1.connection, retry)).toMatchObject({ state: 'possiblySent' });
  expect(stopEncoder).toHaveBeenCalledTimes(2);
  expect(rig.sent[1]?.intent.kind).toBe('interrupt');
});

it('enforces permission expiry on ownerDecision, persists receipts on reconnect, and releases cleanly', async () => {
  const rig = await createSessionRig();
  const l1 = rig.makeLink(1);
  await rig.handshake(l1.connection);
  await rig.endpoint.open(l1.connection, rig.v2);
  const init: TreeOutput = { kind: 'tree.output', header: header('data'), tree: rig.tree, sequence: 1, stream: 'stdout', continued: false, bytesBase64: '' };
  await rig.endpoint.record(init);
  const output: TreeOutput = { ...init, sequence: 2 };
  const pending: ApprovalPending = { kind: 'driver.approvalPending', header: header('raw'), target: rig.target,
    vendorRequestId: 'permission', parameterDigest: 'tool-digest', sourceRef: 'raw/3', toolCallId: 'tool' };
  rig.setOutputs([pending]);
  await rig.endpoint.record({ ...output, stream: 'stderr' });
  expect(rig.store.snapshot().protocolRound?.pendingRequests).toEqual([]);
  const drainedPending = l1.nextDrained();
  await rig.endpoint.record({ ...output, sequence: 3 });
  await drainedPending;

  const allow = { kind: 'harness.execute', session: rig.session, target: rig.target, permit: rig.permit, header: header('decide', 1),
    originalRequestId: 'permission', parameterDigest: 'tool-digest',
    intent: { kind: 'permissionReply', basis: 'ownerDecision', actionId: 'action', toolCallId: 'tool', decision: 'allow', decisionId: 'owner' } } as const;
  const expiresAtMs = Date.now() + 60_000;
  const permission = { basis: 'ownerDecision', binding: { actionId: 'action', scope: 'node', worldId: rig.round.role.worldId, scopeId: 'A', execution: device, operation: 'apply',
    originalAction: { commandId: 'open-A', sourceId: 'mail-A', scope: 'node', worldId: rig.round.role.worldId, scopeId: 'A', causeId: 'mail-A', holder: device, round: rig.round, settingsVersion: 'config', originalRef: 'raw/3' },
    mailbox: { role: rig.round.role, messageId: 'mail-A', conversationId: 'A' }, request: { kind: 'vendor', target: rig.target, vendorRequestId: 'permission', toolCallId: 'tool' },
    target: { kind: 'object', objectId: 'object', version: '1' }, parameterDigest: 'tool-digest', expiresAtMs, ruleVersion: 1, grantVersion: 1 },
    decision: { actionId: 'action', decisionId: 'owner', approvalId: 'approval', outcome: 'approved' },
    consumption: { actionId: 'action', decisionId: 'owner', approvalId: 'approval', consumptionId: 'once', consumedAtMs: 8,
      commandId: 'decision', dispatchState: 'releasedUnconfirmed' }, nowMs: 9 } as const;
  rig.authority.set('decide', { ...allow, permission: { ...permission, binding: { ...permission.binding, expiresAtMs: Date.now() - 1 } } });
  await expect(rig.endpoint.execute(l1.connection, allow)).rejects.toThrow('ACCESS_DENIED');
  rig.authority.set('decide', { ...allow, permission });
  const permissionReceipt = await rig.endpoint.execute(l1.connection, allow);
  expect(permissionReceipt).toMatchObject({ state: 'possiblySent' });

  const l2 = rig.makeLink(2);
  const afterReply = await rig.handshake(l2.connection);
  expect(afterReply.liveRound?.pendingRequests).toEqual([]);
  rig.setOutputs([{ kind: 'driver.vendorReply', target: rig.target, vendorRequestId: 'permission', outcome: 'acknowledged', sourceRef: 'raw/5', header: header('resolved') }]);
  await rig.endpoint.record({ ...output, sequence: 4 });
  expect(await rig.endpoint.execute(l2.connection, { ...allow, header: header('decide', 2) })).toEqual(permissionReceipt);
  expect(rig.sent.map(item => item.intent.kind)).toEqual(['permissionReply']);
  await rig.endpoint.releaseAtSafePoint();
  expect(() => rig.pool.session(rig.session)).toThrow('Unknown host session');
});
