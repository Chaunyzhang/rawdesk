import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { checkPeerIdentity, peerParamsDigest, sameInstance, type PeerIdentity, type PeerMailEnvelope } from '@rawdesk/contracts/devices';
import { checkRemoteOpenRound, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import { deviceTls, openPairSocket, spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { failure } from '../../../src/execution/broker.js';
import { consumeOpenPermit } from '../../../src/execution/dispatch.js';
import { worldPeerMail } from '../../../src/execution/peer-receive.js';
import { A, B, editor, proofWorld } from '../task-9/fixture.js';
import { fixture, opened, route } from '../task-21/fixture.js';

const checkout = fileURLToPath(new URL('../../../../../', import.meta.url));
const loadSupervisor = (file: string): Promise<Record<string, any>> => import(pathToFileURL(join(checkout, 'apps/supervisor/src', file)).href);

function device(world: WorldAddress, mode: 'world' | 'executor' = 'world') {
  const { worldId, ...address } = world;
  const { privateKey: key, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = spkiFingerprint(spki);
  const peer: PeerIdentity = mode === 'world'
    ? { mode: 'world', worldId, address, fingerprint }
    : { mode: 'executor', allowedWorlds: [world], address, fingerprint };
  return { world, address, peer, identity: { key, publicKey: spki, fingerprint } };
}

function trustPorts(trusted: PeerIdentity): Omit<LanPorts, 'operations' | 'deliver'> {
  let connectionGeneration = 1;
  return {
    read: () => ({ peer: trusted, version: 1, paired: true, connectionGeneration }),
    reconnect(subject, world) {
      const error = checkPeerIdentity(trusted, subject.peer, world);
      if (error) throw localFailure(error);
      if (subject.connectionGeneration <= connectionGeneration) throw localFailure('WRITE_CONFLICT');
      connectionGeneration = subject.connectionGeneration;
      return { connectionGeneration, trustVersion: 1 };
    },
    require(subject, world, binding) {
      const error = checkPeerIdentity(trusted, subject.peer, world);
      if (error) throw localFailure(error);
      if (binding.connectionGeneration !== connectionGeneration || subject.connectionGeneration !== connectionGeneration ||
        binding.trustVersion !== 1) throw localFailure('WRITE_CONFLICT');
    },
    exchange() { throw Error('Fixture already paired'); }, observe() {}, disconnect() {}, changed() {},
  };
}

async function pairedWorld(root: string, local: ReturnType<typeof device>, trusted: PeerIdentity,
  worldRemote: Pick<LanPorts, 'operations' | 'deliver'>, extra: Record<string, unknown> = {}) {
  const { startPairing } = await loadSupervisor('pairing.ts');
  const instanceRoot = join(root, local.address.instanceId);
  mkdirSync(instanceRoot, { recursive: true });
  let node!: ReturnType<typeof createLanNode>;
  const pairing = await startPairing({ instanceId: local.address.instanceId, instanceRoot },
    { address: local.address, mode: 'world', kind: 'test' }, {
      identity: { open: () => local.identity },
      settings: { host: '127.0.0.1', port: 0, loopback: true, worldId: local.world.worldId },
      worldRemote,
      bindListener: async (instance: ReturnType<typeof createLanNode>) => { node = instance; return 0; },
      ...extra,
    });
  let generation = 1;
  pairing.bind(async (_id: string, value: any) => {
    const { action, peer, subject, world, binding } = value;
    if (action === 'read') return peer && sameInstance(trusted.address, peer)
      ? { peer: trusted, paired: true, version: 1, connectionGeneration: generation } : undefined;
    if (action === 'changed') return;
    if (!subject || checkPeerIdentity(trusted, subject.peer, world)) throw localFailure('ACCESS_DENIED');
    if (action === 'require') {
      if (binding.trustVersion !== 1 || binding.connectionGeneration !== generation || subject.connectionGeneration !== generation)
        throw localFailure('WRITE_CONFLICT');
      return 1;
    }
    if (action === 'reconnect' && subject.connectionGeneration > generation) {
      generation = subject.connectionGeneration;
      return { trustVersion: 1, connectionGeneration: generation };
    }
    throw localFailure('WRITE_CONFLICT');
  }, () => [local.world.worldId]);
  return { pairing, node };
}

function dialTo(target: ReturnType<typeof createLanNode>) {
  return () => {
    const [a, b] = duplexPair();
    a.once('close', () => b.destroy());
    b.once('close', () => a.destroy());
    target.acceptStream(b);
    return a;
  };
}

it('accepts same-version paired worlds, delivers mail cleanly and rejects mismatched capabilities or majors at handshake', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-s3-22-pairing-'));
  const left = device(A), right = device(B);
  const target = proofWorld(root, B);
  const mailbox = worldPeerMail(target.db, B, target.writer, target.commit);
  const [{ peerMailRoutes }, { peerArtifactRoutes, withArtifactRoutes }, { peerRoundRoute }] = await Promise.all([
    loadSupervisor('peer-mail.ts'),
    loadSupervisor('peer-artifacts.ts'),
    loadSupervisor('peer-round-route.ts'),
  ]);
  const fullMail = peerMailRoutes();
  const fullArtifacts = peerArtifactRoutes(join(root, B.instanceId));
  const fullRemote: Pick<LanPorts, 'operations' | 'deliver'> = {
    operations: withArtifactRoutes(fullMail.remote, fullArtifacts.remote).operations,
    async *deliver(_kind, wire, hello) {
      const link = { source: { ...hello.source.address, worldId: hello.source.worldId! },
        target: B, connectionGeneration: hello.connectionGeneration, sourceGeneration: hello.sourceGeneration };
      try { yield await mailbox.receive(link, wire.params.payload as PeerMailEnvelope<'wire'>); }
      catch (error) { throw failure(error, wire.commandId); }
    },
  };
  const rightWorld = await pairedWorld(root, right, left.peer, fullRemote);
  const leftWorld = await pairedWorld(root, left, right.peer, withArtifactRoutes(peerMailRoutes().remote, peerArtifactRoutes(join(root, A.instanceId)).remote),
    { dial: dialTo(rightWorld.node) });

  const { 'devices.acknowledgeMail': _dropped, ...partialOps } = fullMail.remote.operations;
  const strictWorld = device({ ...A, instanceId: 'strict-left' });
  const incompleteWorld = createLanNode(right.peer, right.identity, {
    ...trustPorts(strictWorld.peer), operations: { ...partialOps, ...fullArtifacts.remote.operations },
    async *deliver() { throw Error('Must reject incomplete peer during handshake'); },
  });
  const strictLeft = await pairedWorld(root, strictWorld, right.peer,
    withArtifactRoutes(peerMailRoutes().remote, peerArtifactRoutes(join(root, 'strict-left')).remote),
    { dial: dialTo(incompleteWorld) });

  const worldExecSpec = device({ ...A, instanceId: 'world-exec' });
  const execPeer: ReturnType<typeof device> = {
    world: worldExecSpec.world,
    address: { deviceId: 'exec', instanceId: 'exec' },
    identity: device({ ...B, deviceId: 'exec', instanceId: 'exec' }, 'executor').identity,
    peer: { mode: 'executor', address: { deviceId: 'exec', instanceId: 'exec' }, allowedWorlds: [worldExecSpec.world], fingerprint: '' },
  };
  execPeer.peer.fingerprint = execPeer.identity.fingerprint;
  const worldRoute = peerRoundRoute({ instanceId: 'world-exec', instanceRoot: join(root, 'world-exec') }, root, () => strictLeft.pairing as never);
  const worldHost = await pairedWorld(root, worldExecSpec, execPeer.peer, fullRemote,
    { remote: worldRoute.options({ address: worldExecSpec.address, mode: 'world', kind: 'test' }).remote, dial: dialTo(incompleteWorld) });
  const incompleteExecutor = createLanNode(execPeer.peer, execPeer.identity, {
    ...trustPorts(worldExecSpec.peer),
    operations: { 'execution.approval': { kind: 'command', version: 1 } },
    async *deliver() { throw Error('Must reject executor missing execution.openRound during handshake'); },
  }, dialTo(worldHost.node));

  try {
    const commandId = 'same-mail';
    const content = { kind: 'message' as const, attachments: [], message: {
      scope: 'world' as const, worldId: A.worldId, conversationId: 'office', messageId: 'marked-message',
      commandId, commitSequence: 11, memberVersion: 1, recipients: [editor(B)], body: 'same-version-marker',
      sender: { ...A, kind: 'role' as const, subjectId: editor(A).roleId },
    } };
    const mail = { source: A, target: B, commandId, sourceGeneration: 1, sourceSequence: 1,
      sourceCommitSequence: 11, paramsDigest: peerParamsDigest(content) };
    const signal = AbortSignal.timeout(3500);
    await leftWorld.node.connect('wss://peer.invalid', right.peer, 2);
    expect(leftWorld.node.control(right.peer)?.commandVersions).toMatchObject({
      'devices.receiveMail': 1, 'devices.acknowledgeMail': 1, 'artifacts.chunk.open': 1,
    });
    const send = (connectionGeneration: number) => leftWorld.node.request(right.peer, 'command', {
      protocolMajor: 1, target: B, method: 'devices.receiveMail', commandId,
      params: { payload: { protocolMajor: 1, connectionGeneration, mail, content } },
    }, undefined, signal);
    const first = await send(2);
    expect(first).toMatchObject({ mail: { commandId, sourceSequence: 1, targetCommitSequence: expect.any(Number) }, confirmedThrough: 1 });
    leftWorld.node.disconnect(right.peer);
    await leftWorld.node.connect('wss://peer.invalid', right.peer, 3);
    await expect(send(2)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(await send(3)).toMatchObject({ ...(first as object), connectionGeneration: 3 });
    expect(target.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='conversations.message'").get()?.n).toBe(1);

    await expect(strictLeft.node.connect('wss://peer.invalid', right.peer, 2)).rejects.toMatchObject({
      error: { code: 'PROTOCOL_UNSUPPORTED', location: 'lan.peerCapabilities:devices.acknowledgeMail' },
    });
    await expect(incompleteExecutor.connect('wss://peer.invalid', worldExecSpec.peer, 2)).rejects.toMatchObject({
      error: { code: 'PROTOCOL_UNSUPPORTED', location: expect.stringContaining('lan.peerCapabilities:execution.') },
    });

    const majorMismatch = await openPairSocket('wss://peer.invalid', deviceTls(left.identity), AbortSignal.timeout(2000), dialTo(rightWorld.node));
    try {
      expect((await majorMismatch.read()).frame.peer).toEqual(right.peer);
      await majorMismatch.send({ type: 'link', hello: {
        source: left.peer, target: right.peer, protocolMajors: [2], channel: 'control',
        sourceGeneration: 1, connectionGeneration: 4, commandVersions: { 'devices.receiveMail': 1 },
      } });
      expect((await majorMismatch.read()).frame).toEqual({ error: expect.objectContaining({ code: 'PROTOCOL_UNSUPPORTED', location: 'lan.protocolMajor' }) });
    } finally { majorMismatch.close(); }
  } finally {
    try {
      await Promise.allSettled([
        leftWorld.pairing.close(), rightWorld.pairing.close(), strictLeft.pairing.close(),
        incompleteWorld.close(), worldHost.pairing.close(), incompleteExecutor.close(),
      ]);
    } finally { try { await target.close(); } finally { rmSync(root, { recursive: true, force: true }); } }
  }
});

it('rejects the old remote launch permit on a new generation and keeps its single recorded consumption', () => {
  const f = fixture();
  try {
    const { launch, round, permit, budget } = opened(f);
    const context = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.peerOpenContext' AND id=?").get(round.attemptId);
    const { open } = JSON.parse(String(context?.value_json)) as { open: { inputs: RemoteOpenRound['inputs'] } };
    const frame: RemoteOpenRound = { kind: 'execution.openRound', launch, inputs: open.inputs };
    const link = { ...route(1, launch.header.engineLaunchId, launch.permit.binding.accountRef) };
    expect(checkRemoteOpenRound(link, launch, frame)).toBeUndefined();
    expect(checkRemoteOpenRound({ ...link, commandVersions: {} }, launch, frame)).toBe('PROTOCOL_UNSUPPORTED');
    const reconnected = { ...link, connectionGeneration: 2 };
    expect(checkRemoteOpenRound(reconnected, launch, frame)).toBe('WRITE_CONFLICT');
    expect(checkRemoteOpenRound(reconnected, launch, {
      ...frame, launch: { ...launch, header: { ...launch.header, connectionGeneration: 2 } },
    })).toBe('WRITE_CONFLICT');
    expect(f.write(tx => consumeOpenPermit(tx, budget, permit))).toBe('alreadyUsed');
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='budget.permitUse'").all()).toEqual([{ id: permit.permitId }]);
  } finally { f.db.close(); }
});
