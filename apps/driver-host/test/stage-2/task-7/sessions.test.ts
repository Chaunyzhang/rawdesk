import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ApprovalPending, FormPending } from '@rawdesk/contracts/driver';
import { executionDigest, openRoundDigest, type ExecutionFrame, type LiveExecution, type OpenRoundV2, type SendEvidence,
  type SessionObservation } from '@rawdesk/contracts/harness';
import type { StreamACK, TreeOutput } from '@rawdesk/contracts/tree';
import { CheckpointFile, enqueue } from '../../../src/checkpoint.js';
import { EngineLink, type EngineConnection } from '../../../src/engine-link.js';
import { HostedSessions, type SessionProtocol } from '../../../src/sessions.js';
import { device, header, setup } from './fixtures.js';

it('retains an SDK opening with partial evidence until an engine can accept it under its original ID', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-opened-'));
  try {
    const { tree, round, permit, open, workspace, seat } = setup('A', 'version');
    const store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A');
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
    const link = (generation: number): EngineConnection => ({ peer: device, local: device, engineLaunchId: 'engine', generation,
      async deliver(fact) {
        facts.push(fact);
        if (fact.kind === 'driver.checkpoint') return {};
      } });
    const caps = { permissionReply: false, formReply: false, interrupt: false, intervene: false,
      stopSubagent: false, accountProbe: false, accountIdentityAnchor: false };
    const connect = (c: EngineConnection) => engine.handshake(c, { kind: 'driver.handshake', header: header('connect', c.generation), tree, challenge: 'q' }, caps);
    await connect(link(1));
    await vi.waitFor(() => expect(store.snapshot().reports).toHaveLength(0));
    expect(facts.map(f => f.kind)).toEqual(['driver.checkpoint', 'driver.roundOpenedV2', 'driver.cancelReady']);
    const opened = facts[1]!;
    expect(opened).toMatchObject({ kind: 'driver.roundOpenedV2', openRequestId: id, sourceRef: 'raw/init' });
    const updated = link(2);
    const acknowledged = Promise.withResolvers<void>();
    const announcing = Promise.withResolvers<void>();
    const deliver = updated.deliver;
    updated.deliver = async fact => {
      if (fact.kind === 'driver.checkpoint') { announcing.resolve(); await acknowledged.promise; }
      return deliver(fact);
    };
    const connected = vi.fn(() => engine.require(updated, header('live', 2)));
    const pending = engine.handshake(updated, { kind: 'driver.handshake', header: header('connect', 2), tree, challenge: 'q' }, caps, connected);
    await announcing.promise;
    const invalid = link(3);
    await expect(engine.handshake(invalid, { kind: 'driver.handshake', header: header('wrong', 3), tree: { ...tree, treeId: 'other' }, challenge: 'q' }, caps)).rejects.toThrow();
    await expect(connect(link(1))).rejects.toThrow();
    acknowledged.resolve();
    await pending;
    expect(connected).toHaveBeenCalledTimes(1);
    await engine.replayOpened(updated, header(id, 2));
    expect(facts.at(-1)).toMatchObject({ ...opened, header: expect.objectContaining({ connectionGeneration: 2 }) });

    const newer = link(3), checkpointSent = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>();
    newer.deliver = async () => { checkpointSent.resolve(); await ack.promise; };
    const obsoleteCallback = vi.fn();
    const superseded = engine.handshake(newer, { kind: 'driver.handshake', tree, header: header('connect', 3), challenge: 'q' }, caps, obsoleteCallback);
    await checkpointSent.promise;
    await connect(link(4));
    ack.resolve();
    await expect(superseded).rejects.toThrow('Handshake superseded');
    expect(obsoleteCallback).not.toHaveBeenCalled();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('checks a registered encoder against the live request and keeps committed reports and receipts across a reconnect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-sessions-'));
  try {
    const { seat, tree, round, open, permit } = setup('A', 'version');
    const store = await CheckpointFile.load(join(dir, 'checkpoint'), tree, 1, 'vendor-A');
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
          const disk = (await CheckpointFile.load(join(dir, 'checkpoint'), tree, 1)).snapshot();
          expect(disk.contiguousThrough).toBeGreaterThanOrEqual(ack.position.contiguousThrough);
          expect(disk.mapping).toEqual({ original: round.attemptId });
          acks.push(ack);
        } },
    };
    const endpoint = await pool.bind(store, seat, 1, protocol, { consumePermit: consume,
      issuedOpen: async id => id === v2.header.requestId ? { ...v2, originalRequestId: id } : undefined,
      execution: id => authority.get(id) });
    expect(pool.session(session)).toBe(endpoint);
    expect(() => pool.session({ ...session, vendorInstanceId: 'other' })).toThrow();
    const link = (generation: number, deliver: EngineConnection['deliver']): EngineConnection =>
      ({ peer: device, local: device, engineLaunchId: 'engine', generation, deliver });
    const handshake = (c: EngineConnection) => endpoint.handshake(c,
      { kind: 'driver.handshake', header: header('checkpoint', c.generation), tree, challenge: 'challenge' });
    type Wire = Parameters<EngineConnection['deliver']>[0];
    const first: Wire[] = [], old: Wire[] = [], resumed: Wire[] = [];
    const lost = Promise.withResolvers<void>();
    const c1 = link(1, async r => {
      first.push(r);
      if (r.kind === 'driver.checkpoint') return {};
      if (r.kind === 'driver.formPending') await lost.promise;
    });
    await handshake(c1);
    await expect(endpoint.open(c1, { ...v2, permit: { ...permit, reservationId: 'unissued' } })).rejects.toThrow();
    await expect(endpoint.open(c1, { ...v2, inputs: open.inputs })).rejects.toThrow();
    await expect(endpoint.open(c1, { ...v2, tree: { ...tree, treeId: 'B' } })).rejects.toThrow();
    expect(consume).not.toHaveBeenCalled();
    const receipt = await endpoint.open(c1, v2);
    expect(await endpoint.open(c1, v2)).toEqual(receipt);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    const form: FormPending = { kind: 'driver.formPending', header: header('form-report'), session, target,
      vendorRequestId: 'original', sourceRef: 'raw/1', parameterDigest: 'original-digest', fields: [{ fieldId: 'comment', label: 'Comment', kind: 'text' }] };
    outputs = [form];
    const output: TreeOutput = { kind: 'tree.output', header: header('data'), tree, sequence: 1, stream: 'stdout', continued: false, bytesBase64: '' };
    await expect(endpoint.record({ ...output, sequence: 2 })).rejects.toThrow();
    expect(acks).toHaveLength(0);
    await endpoint.record(output);
    await vi.waitFor(() => expect(first.at(-1)).toMatchObject({ kind: 'driver.formPending' }));
    endpoint.disconnect(c1);
    const c2 = link(2, async r => { old.push(r); });
    const checkpoint = await handshake(c2);
    expect(checkpoint.positions[0]).toMatchObject({ consumer: 'driverHost', contiguousThrough: 1 });
    expect(checkpoint.liveRound).toMatchObject({ target, consumptionId: permit.consumptionId });
    outputs = [{ ...form, fields: [{ fieldId: 'secret', kind: 'secret', label: 'Changed' }] }];
    await expect(endpoint.record({ ...output, sequence: 2 })).rejects.toThrow('Live form request changed');
    outputs = [{ ...form, parameterDigest: 'changed' }];
    await expect(endpoint.record({ ...output, sequence: 2 })).rejects.toThrow('Live form request changed');
    expect(store.snapshot().forms).toEqual([form]);
    await endpoint.record(output);
    expect(acks.map(a => a.position.contiguousThrough)).toEqual([1, 1]);
    await vi.waitFor(() => expect(old.map(r => r.kind)).toEqual(['driver.checkpoint', 'driver.formPending']));
    expect(old[1]?.header.requestId).toBe(first.at(-1)?.header.requestId);
    outputs = [{ kind: 'driver.accountState', target, session, account: { accountRef: 'account-A', state: 'available', sourceRef: 'raw/2', observedAtMs: 1 }, header: header('account') },
      { kind: 'driver.cancelReady', target, evidenceRef: 'raw/2', header: header('ready') }];
    await endpoint.record({ ...output, sequence: 2 });
    await vi.waitFor(() => expect(old.map(r => r.kind)).toEqual(['driver.checkpoint', 'driver.formPending', 'driver.accountState', 'driver.cancelReady']));
    await vi.waitFor(() => expect(store.snapshot().reports).toEqual([]));
    await endpoint.record({ ...output, sequence: 2 });
    expect(old.filter(r => r.kind === 'driver.cancelReady')).toHaveLength(1);
    lost.resolve(); // a delayed ACK from the detached link must not erase the live form
    const c3 = link(3, async r => {
      resumed.push(r);
      if (r.kind === 'driver.checkpoint') return {};
    });
    await handshake(c3);
    await vi.waitFor(() => expect(store.snapshot().reports).toEqual([]));
    const f: ExecutionFrame = { kind: 'harness.execute', session, target, permit, header: header('reply', 3),
      originalRequestId: form.vendorRequestId, parameterDigest: form.parameterDigest, intent: { kind: 'formReply', answers: [{ fieldId: 'comment', text: 'hello' }] } };
    authority.set('reply', { ...f, form: { ...form, header: old[1]!.header } });
    await expect(endpoint.execute(c1, f)).rejects.toThrow();
    await expect(endpoint.execute(c3, { ...f, session: { ...session, vendorInstanceId: 'B' } })).rejects.toThrow();
    await expect(endpoint.execute(c3, { ...f, intent: { kind: 'permissionReply', basis: 'notListed', decision: 'allow', actionId: 'a', toolCallId: 't' } })).rejects.toThrow();
    await expect(endpoint.execute(c3, { ...f, intent: { kind: 'formReply', answers: [{ fieldId: 'other', text: 'hello' }] } })).rejects.toThrow();
    expect(sent).toHaveLength(0);
    const [one, two] = await Promise.all([endpoint.execute(c3, f), endpoint.execute(c3, f)]);
    expect(one).toEqual(two);
    expect(sent).toHaveLength(1);
    expect(store.snapshot().forms).toEqual([]);
    expect(await endpoint.execute(c3, f)).toEqual(one);
    const interrupt = { ...f, originalRequestId: v2.header.requestId, header: header('interrupt', 3), intent: { kind: 'interrupt' } } as const;
    const stop = { ...interrupt, parameterDigest: executionDigest(interrupt) };
    authority.set('interrupt', stop);
    const stopEncoder = vi.fn(encode).mockResolvedValueOnce({ state: 'notSent', sourceRef: 'interrupt' });
    protocol.encoders.interrupt = stopEncoder;
    const lookup = vi.spyOn(authority, 'get').mockReturnValueOnce(stop).mockReturnValueOnce(undefined);
    await expect(endpoint.execute(c3, stop)).rejects.toThrow('No live execution');
    lookup.mockRestore();
    expect(stopEncoder).not.toHaveBeenCalled();
    expect(store.snapshot().commands?.some(c => c.id === 'interrupt')).toBe(false);
    expect(await endpoint.execute(c3, stop)).toMatchObject({ state: 'notSent' });
    expect(store.snapshot().commands?.some(c => c.id === 'interrupt')).toBe(false);
    const retry = { ...stop, header: header('interrupt-retry', 3) };
    authority.set('interrupt-retry', retry);
    expect(await endpoint.execute(c3, retry)).toMatchObject({ state: 'possiblySent' });
    expect(stopEncoder).toHaveBeenCalledTimes(2);
    expect(sent[1]?.intent.kind).toBe('interrupt');
    const pending: ApprovalPending = { kind: 'driver.approvalPending', header: header('raw'), target,
      vendorRequestId: 'permission', parameterDigest: 'tool-digest', sourceRef: 'raw/3', toolCallId: 'tool' };
    outputs = [pending];
    await endpoint.record({ ...output, sequence: 3, stream: 'stderr' });
    expect(store.snapshot().protocolRound?.pendingRequests).toEqual([]);
    await endpoint.record({ ...output, sequence: 4 });
    const allow = { ...f, header: header('decide', 3), originalRequestId: 'permission', parameterDigest: 'tool-digest',
      intent: { kind: 'permissionReply', basis: 'ownerDecision', actionId: 'action', toolCallId: 'tool', decision: 'allow', decisionId: 'owner' } } as const;
    const expiresAtMs = Date.now() + 60_000;
    const permission = { basis: 'ownerDecision', binding: { actionId: 'action', scope: 'node', worldId: round.role.worldId, scopeId: 'A', execution: device, operation: 'apply',
      originalAction: { commandId: 'open-A', sourceId: 'mail-A', scope: 'node', worldId: round.role.worldId, scopeId: 'A', causeId: 'mail-A', holder: device, round, settingsVersion: 'config', originalRef: 'raw/3' },
      mailbox: { role: round.role, messageId: 'mail-A', conversationId: 'A' }, request: { kind: 'vendor', target, vendorRequestId: 'permission', toolCallId: 'tool' },
      target: { kind: 'object', objectId: 'object', version: '1' }, parameterDigest: 'tool-digest', expiresAtMs, ruleVersion: 1, grantVersion: 1 },
      decision: { actionId: 'action', decisionId: 'owner', approvalId: 'approval', outcome: 'approved' },
      consumption: { actionId: 'action', decisionId: 'owner', approvalId: 'approval', consumptionId: 'once', consumedAtMs: 8,
        commandId: 'decision', dispatchState: 'releasedUnconfirmed' }, nowMs: 9 } as const;
    authority.set('decide', { ...allow, permission: { ...permission, binding: { ...permission.binding, expiresAtMs: Date.now() - 1 } } });
    await expect(endpoint.execute(c3, allow)).rejects.toThrow();
    authority.set('decide', { ...allow, permission });
    const permissionReceipt = await endpoint.execute(c3, allow);
    expect(permissionReceipt).toMatchObject({ state: 'possiblySent' });
    const c4 = link(4, async () => {});
    const afterReply = await handshake(c4);
    expect(afterReply.liveRound?.pendingRequests).toEqual([]);
    expect(store.snapshot().forms).toEqual([]);
    outputs = [{ kind: 'driver.vendorReply', target, vendorRequestId: 'permission', outcome: 'acknowledged', sourceRef: 'raw/5', header: header('resolved') }];
    await endpoint.record({ ...output, sequence: 5 });
    expect(await endpoint.execute(c4, { ...allow, header: header('decide', 4) })).toEqual(permissionReceipt);
    expect(await endpoint.execute(c4, { ...f, header: header('reply', 4) })).toEqual(one);
    expect(sent.map(item => item.intent.kind)).toEqual(['formReply', 'interrupt', 'permissionReply']);
    await endpoint.releaseAtSafePoint();
    expect(() => pool.session(session)).toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
