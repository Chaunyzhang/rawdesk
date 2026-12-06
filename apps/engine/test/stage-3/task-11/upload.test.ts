import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import { sameCompany, type ChunkProgress, type ChunkWriteHeader, type ChunkTransferRef, type PeerHello, type PeerMailAcknowledgement } from '@rawdesk/contracts/devices';
import type { ChunkManifest } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import type { ArtifactTransport } from '../../../src/execution/peer-artifacts.js';
import { A, B } from '../task-9/fixture.js';
import { office, peer, wire } from './office.js';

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
function offices(root: string, sites: Map<string, ReturnType<typeof office>>) {
  const ready = Promise.withResolvers<void>();
  const requests: string[] = [];
  const stats = { acknowledgements: 0, ackBytes: 0 };
  let online = false, generation = 1;
  let intercept: Intercept | undefined;
  const chunkRoot = join(root, B.instanceId, 'companies', 'company-' + B.companyId, 'artifacts', 'chunks');
  const receiver = createChunkReceiver(chunkRoot);
  function open(local: CompanyAddress, remote: CompanyAddress) {
    const hello = (channel: 'control' | 'chunks', gen: number): PeerHello => ({ source: peer(local), target: peer(remote),
      protocolMajors: [1], sourceGeneration: 1, connectionGeneration: gen, channel });
    function check(target: CompanyAddress, gen: number) {
      if (!online) throw localFailure('HOST_OFFLINE');
      if (!sameCompany(target, remote)) throw localFailure('PEER_IDENTITY_MISMATCH');
      if (gen !== generation) throw localFailure('WRITE_CONFLICT');
    }
    const site = office(root, local, peer(remote), {
      async control(target) {
        check(target, generation);
        return { peer: peer(remote), trustVersion: 1, connectionGeneration: generation, sourceGeneration: 1, commandVersions: methods };
      },
      async send(target, gen, w) {
        check(target, gen);
        const reply = await sites.get(remote.companyId)!.mail.incoming({ method: w.method, hello: hello('control', gen), payload: w.params.payload });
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
        const engine = sites.get(remote.companyId)!.artifacts;
        await engine.incoming(input);
        const payload = wire.params.payload;
        let progress: ChunkProgress;
        switch (wire.method) {
          case 'artifacts.chunk.open': progress = await receiver.open(payload as ChunkManifest, signal); break;
          case 'artifacts.chunk.write': progress = await receiver.write(payload as ChunkWriteHeader, bytes!, signal); break;
          case 'artifacts.chunk.finish': progress = await receiver.finish(payload as ChunkTransferRef, signal); break;
          default: throw localFailure('PROTOCOL_UNSUPPORTED');
        }
        // Exercise compatibility with a previous guardian that reports every durable block to the writer.
        await engine.incoming({ ...input, progress });
        return progress;
      },
    });
    sites.set(local.companyId, site);
    return site;
  }
  const a = open(A, B), b = open(B, A);
  mkdirSync(chunkRoot, { recursive: true });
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
it.each([4, 16])('keeps company evidence linear for %i blocks, including with an older guardian', blocks => withOffices(async link => {
  await link.submit(blocks);
  await link.connect();
  await link.ready;
  const left = evidence(link.a), right = evidence(link.b);
  expect(link.requests.filter(m => m === 'artifacts.chunk.write')).toHaveLength(blocks);
  const measurement = { blocks, ...link.stats, senderEvents: left.events, senderBytes: left.bytes, receiverEvents: right.events, receiverBytes: right.bytes };
  console.info('Attachment control measurements', JSON.stringify(measurement));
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
