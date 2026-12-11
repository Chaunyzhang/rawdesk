import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { sameWorld, type ChunkProgress, type ChunkWriteHeader, type ChunkTransferRef, type PeerHello, type PeerMailAcknowledgement } from '@rawdesk/contracts/devices';
import type { ChunkManifest } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import type { ArtifactTransport } from '../../src/execution/peer-artifacts.js';
import { A, B } from '../support/attachments-world.js';
import { office, peer, wire } from '../support/office.js';

const methods = Object.fromEntries(['devices.receiveMail', 'devices.acknowledgeMail',
  ...['open', 'status', 'write', 'finish', 'cancel'].map(name => 'artifacts.chunk.' + name)].map(name => [name, 1]));
type Intercept = (wire: Parameters<ArtifactTransport['chunk']>[2], signal: AbortSignal) => Promise<void> | void;

async function withOffices(
  run: (setup: ReturnType<typeof offices>) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), 'rd-upload-'));
  const sites = new Map<string, ReturnType<typeof office>>();
  try { await run(offices(root, sites)); }
  finally {
    try { await Promise.all([...sites.values()].map(site => site.close())); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}
function offices(root: string, sites: Map<string, ReturnType<typeof office>>, peerFor: (world: WorldAddress) => ReturnType<typeof peer> = peer) {
  const ready = Promise.withResolvers<void>();
  const requests: string[] = [];
  const stats = { acknowledgements: 0, ackBytes: 0 };
  let online = false, generation = 1;
  let intercept: Intercept | undefined;
  let chunkRoot: string | undefined;
  let receiverInstance: ReturnType<typeof createChunkReceiver> | undefined;
  function getReceiver() {
    if (receiverInstance) return receiverInstance;
    const target = sites.get(B.worldId) ?? open(B, A);
    chunkRoot = join(target.options.endpoint.instanceRoot, 'worlds', 'world-' + B.worldId, 'artifacts', 'chunks');
    mkdirSync(chunkRoot, { recursive: true });
    return (receiverInstance = createChunkReceiver(chunkRoot, { syncDirectory: async () => {}, syncFile: async () => {} }));
  }
  function open(local: WorldAddress, remote: WorldAddress) {
    const localPeer = peerFor(local), remotePeer = peerFor(remote);
    const hello = (channel: 'control' | 'chunks', gen: number): PeerHello => ({ source: localPeer, target: remotePeer,
      protocolMajors: [1], sourceGeneration: 1, connectionGeneration: gen, channel });
    function check(target: WorldAddress, gen: number) {
      if (!online) throw localFailure('HOST_OFFLINE');
      if (!sameWorld(target, remote)) throw localFailure('PEER_IDENTITY_MISMATCH');
      if (gen !== generation) throw localFailure('WRITE_CONFLICT');
    }
    const site = office(root, local, remotePeer, {
      async control(target) {
        check(target, generation);
        return { peer: remotePeer, trustVersion: 1, connectionGeneration: generation, sourceGeneration: 1, commandVersions: methods };
      },
      async send(target, gen, w) {
        check(target, gen);
        const reply = await sites.get(remote.worldId)!.mail.incoming({ method: w.method, hello: hello('control', gen), payload: w.params.payload });
        if (w.method === 'devices.acknowledgeMail') {
          stats.acknowledgements++;
          stats.ackBytes += Buffer.byteLength(JSON.stringify(w.params.payload));
          if ((w.params.payload as PeerMailAcknowledgement).attachments?.some(e => e.state === 'ready')) ready.resolve();
        }
        return reply;
      },
      async chunk(target, gen, wire, bytes, signal) {
        requests.push(wire.method);
        await intercept?.(wire, signal);
        signal.throwIfAborted();
        check(target, gen);
        const input = { wire, hello: hello('chunks', gen) };
        const engine = sites.get(remote.worldId)!.artifacts;
        await engine.incoming(input);
        const payload = wire.params.payload;
        let progress: ChunkProgress;
        switch (wire.method) {
          case 'artifacts.chunk.open': progress = await getReceiver().open(payload as ChunkManifest, signal); break;
          case 'artifacts.chunk.write': progress = await getReceiver().write(payload as ChunkWriteHeader, bytes!, signal); break;
          case 'artifacts.chunk.finish': progress = await getReceiver().finish(payload as ChunkTransferRef, signal); break;
          default: throw localFailure('PROTOCOL_UNSUPPORTED');
        }
        if (progress.ready || wire.method !== 'artifacts.chunk.write') await engine.incoming({ ...input, progress });
        return progress;
      },
    });
    sites.set(local.worldId, site);
    return site;
  }
  const a = open(A, B), b = open(B, A);
  void getReceiver();
  return { a, b, ready: ready.promise, requests, stats, intercept(fn: Intercept) { intercept = fn; },
    async submit(blocks: number, caller: Parameters<typeof a.call>[1] = a.owner) {
      const bytes = Buffer.alloc(blocks * 256 * 1024, 0x25);
      const asset = await a.source(bytes);
      const { remoteOriginal } = await a.call(wire('assignments.dispatch', a.role, { dispatch: {
        workspace: a.workspace, conversationId: 'remote', messageId: 'brief', body: 'check the file', offeredTo: b.role },
        attachments: [asset] }, 'dispatch-material'), caller);
      await a.mail.kick();
      return { asset, remoteOriginal };
    },
    async connect() { online = true; await a.mail.kick(); },
    setLink(nextOnline: boolean, nextGeneration?: number) {
      online = nextOnline;
      if (nextGeneration !== undefined && nextGeneration !== generation) {
        generation = nextGeneration;
        b.reconnect(generation);
      }
    },
    rotate() { generation++; a.reconnect(generation); b.reconnect(generation); },
    async unpair() {
      a.trust(false, generation);
      await a.mail.trust(async () => {})({ action: 'changed', observation: {
        peer: peer(B), state: 'offline', trustVersion: 1, connectionGeneration: generation } });
    },
  };
}

it('fulfils the committed role dispatch after its session is revoked while the recipient is offline', () => withOffices(async link => {
  const seat = link.a.session();
  const { asset, remoteOriginal } = await link.submit(2, seat);
  link.a.revoke(seat.session.tokenDigest);
  await expect(link.a.call(wire('artifacts.read', A, { asset }), seat)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  await link.connect();
  expect(link.requests).toContain('artifacts.chunk.open');
  await link.ready;
  expect(await link.b.call(wire('assignments.read', link.b.role, { original: remoteOriginal }))).toMatchObject({ attachments: [asset] });
}));

function evidence(site: ReturnType<typeof office>) {
  return site.db.prepare("SELECT count(*) AS events, sum(length(CAST(event_json AS BLOB))) AS bytes FROM events WHERE event_json->>'$.kind'='devices.deliveryChanged'").get()!;
}
it.each([4, 16])('keeps world evidence linear for %i blocks', blocks => withOffices(async link => {
  await link.submit(blocks);
  await link.connect();
  await link.ready;
  const left = evidence(link.a), right = evidence(link.b);
  expect(link.requests.filter(m => m === 'artifacts.chunk.write')).toHaveLength(blocks);
  expect(link.stats.acknowledgements).toBe(1);
  expect(Number(left.events)).toBeLessThanOrEqual(5);
  expect(Number(right.events)).toBeLessThanOrEqual(3);
}));

it('reselects the live generation after an in-flight link conflict without another online notification', () => withOffices(async link => {
  const first = Promise.withResolvers<void>();
  link.intercept(() => { if (link.requests.length === 1) { link.rotate(); first.resolve(); } });
  await link.submit(1);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await link.connect(); await first.promise; await nextTurn();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(link.requests.filter(m => m === 'artifacts.chunk.open')).toHaveLength(2);
    await link.ready;
  } finally { vi.useRealTimers(); }
}));

it('does not retry a conflicting transfer on a healthy link', () => withOffices(async link => {
  const failed = Promise.withResolvers<unknown>();
  link.intercept(async w => {
    const manifest = w.params.payload as ChunkManifest;
    const changed = { ...manifest, byteLength: manifest.byteLength + 1 };
    try { await link.b.artifacts.incoming({ hello: { source: peer(A), target: peer(B), sourceGeneration: 1,
      connectionGeneration: 1, channel: 'chunks', protocolMajors: [1] }, wire: { ...w, params: { payload: changed } } }); }
    catch (error) { failed.resolve(error); throw error; }
    throw Error('Conflicting transfer was accepted');
  });
  await link.submit(1);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await link.connect();
    expect(await failed.promise).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'transfer' } });
    await nextTurn(); await vi.advanceTimersByTimeAsync(30_000);
    link.a.artifacts.scan();
    await nextTurn();
    expect(link.requests).toEqual(['artifacts.chunk.open']);
  } finally { vi.useRealTimers(); }
}));

it('aborts a pending block request on unpair even when disconnect reports the previous trust version', () => withOffices(async link => {
  const waiting = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  link.intercept(async (_w, signal) => { waiting.resolve(signal); await release.promise; signal.throwIfAborted(); });
  try {
    await link.submit(1); await link.connect();
    const signal = await waiting.promise;
    await link.unpair();
    expect(signal.aborted).toBe(true);
  } finally { release.resolve(); await nextTurn(); }
}));

it('keeps an in-flight chunk upload running when learnName emits a display-only name update', async () => {
  const { generateKeyPairSync, randomUUID } = await import('node:crypto');
  const { duplexPair } = await import('node:stream');
  const { checkPeerIdentity } = await import('@rawdesk/contracts/devices');
  const { createLanNode } = await import('@rawdesk/device-transport/lan');
  const { spkiFingerprint } = await import('@rawdesk/device-transport/pair-channel');
  const { snapshotReader } = await import('@rawdesk/sqlite-store/read-worker');
  const { deviceWriter } = await import('../../src/runtime/device-routes.js');
  const { startPairing } = await import(new URL('../../../supervisor/src/pairing.ts', import.meta.url).href);
  const { deviceNames } = await import(new URL('../../../supervisor/src/device-name.ts', import.meta.url).href);

  const keyFor = (world: WorldAddress) => {
    const { privateKey: key, publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const publicKey = pub.export({ type: 'spki', format: 'der' }), fingerprint = spkiFingerprint(publicKey);
    return { identity: { key, publicKey, fingerprint }, peer: { mode: 'world' as const, worldId: world.worldId, address: { deviceId: world.deviceId, instanceId: world.instanceId }, fingerprint } };
  };
  const keysA = keyFor(A), keysB = keyFor(B);
  const root = mkdtempSync(join(tmpdir(), 'rd-upload-name-'));
  const sites = new Map<string, ReturnType<typeof office>>();
  const link = offices(root, sites, world => world.worldId === A.worldId ? keysA.peer : keysB.peer);
  const allowNameReply = Promise.withResolvers<void>();
  const namedCommitted = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  let serverGeneration = 1;
  const serverB = createLanNode(keysB.peer, keysB.identity, {
    read: () => ({ peer: keysA.peer, paired: true, version: 1, connectionGeneration: serverGeneration }),
    reconnect(subject, world) {
      if (checkPeerIdentity(keysA.peer, subject.peer, world)) throw localFailure('ACCESS_DENIED');
      serverGeneration = subject.connectionGeneration;
      return { connectionGeneration: serverGeneration, trustVersion: 1 };
    },
    require() { },
    exchange() { throw Error('no pending offer'); }, observe() { throw Error('no pending exchange'); }, disconnect() { },
    changed() { },
    operations: { 'devices.name': { kind: 'query', version: 1 } },
    async *deliver() {
      await allowNameReply.promise;
      yield { name: 'Studio Mac', source: 'owner', version: 1, revisions: [] };
    },
  });
  let lanLink!: ReturnType<typeof createLanNode>;
  const pairingA = await startPairing({ instanceId: A.instanceId, instanceRoot: link.a.options.endpoint.instanceRoot },
    { address: keysA.peer.address, kind: 'test', mode: 'world' }, {
      identity: { open: () => keysA.identity },
      settings: { host: '127.0.0.1', port: 0, loopback: true, worldId: A.worldId },
      names: deviceNames(link.a.options.endpoint.instanceRoot, { system: () => 'Host Mac' }),
      bindListener: async (node: ReturnType<typeof createLanNode>) => { lanLink = node; return 0; },
      dial() {
        const [clientSide, serverSide] = duplexPair();
        serverSide.once('close', () => clientSide.destroy()); clientSide.once('close', () => serverSide.destroy());
        serverB.acceptStream(serverSide); return clientSide;
      },
    });
  const read = snapshotReader(link.a.db);
  const devices = deviceWriter(link.a.options, A, link.a.db, link.a.writer, link.a.commit, async q => read(q), { postMessage() { } });
  const trustHandler = link.a.mail.trust(devices.trust);
  pairingA.bind(async (_id: string, value: any) => {
    const out = await trustHandler(value);
    if (value.action === 'reconnect') link.setLink(true, value.subject.connectionGeneration);
    if (value.action === 'changed' && value.observation?.name === 'Studio Mac') namedCommitted.resolve();
    return out;
  }, () => [A.worldId]);

  try {
    link.intercept(async (w, signal) => {
      if (w.method === 'artifacts.chunk.open') { waiting.resolve(signal); await release.promise; }
      signal.throwIfAborted();
    });
    const { asset, remoteOriginal } = await link.submit(1);
    await lanLink.connect('wss://127.0.0.1', keysB.peer);
    const signal = await waiting.promise;

    allowNameReply.resolve();
    await namedCommitted.promise;
    expect(signal.aborted).toBe(false);

    release.resolve();
    await link.ready;
    expect(link.requests.filter(m => m === 'artifacts.chunk.open')).toHaveLength(1);
    expect(await link.b.call(wire('assignments.read', link.b.role, { original: remoteOriginal }))).toMatchObject({ attachments: [asset] });
    const status = await pairingA.engine({ method: 'devices.status', params: {}, target: A, commandId: randomUUID(), protocolMajor: 1 });
    expect(status).toMatchObject({ devices: [{ state: 'online', name: 'Studio Mac' }] });
    const row = link.a.db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.observation'").get() as { value_json: string };
    expect(JSON.parse(row.value_json)).toMatchObject({ state: 'online', name: 'Studio Mac' });
  } finally {
    allowNameReply.resolve();
    release.resolve();
    try { await pairingA.close(); } finally {
      try { await serverB.close(); } finally {
        try { await Promise.all([...sites.values()].map(site => site.close())); }
        finally { rmSync(root, { recursive: true, force: true }); }
      }
    }
  }
});
