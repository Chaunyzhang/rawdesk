import { execFileSync, fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import type { WorldAddress } from '@rawdesk/contracts/base';
import type { ChunkProgress, PeerAttachmentEvidence, PeerIdentity } from '@rawdesk/contracts/devices';
import { localFailure } from '@rawdesk/device-transport/local';
import { worldKeys, dial, endpoint } from './link.js';
import { rpc } from './ipc.js';

const A = { deviceId: 'one', instanceId: 'one', worldId: 'studio' }, B = { deviceId: 'two', instanceId: 'two', worldId: 'press' };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const wire = (method: string, target: WorldAddress, params: object, commandId = method) => ({ method, target, params, commandId, protocolMajor: 1 });
const role = (world: WorldAddress) => ({ ...world, roleId: 'editor' });

function worldProcess(world: WorldAddress, other: PeerIdentity, selected: () => Awaited<ReturnType<typeof endpoint>>,
  onWrite?: (offset: number) => Promise<void>) {
  const child = fork(join(repo, 'apps/supervisor/target/test/attachments/world.js'), [repo], {
    execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = once(child, 'exit');
  const stop = new AbortController();
  const link = rpc(packet => child.send(packet), async (method, { target, gen, wire, bytes }) => {
    const site = selected();
    const current = await site.pairing.worldControl(world, target);
    if (method === 'control') return current;
    if (current.connectionGeneration !== gen) throw localFailure('WRITE_CONFLICT');
    if (method === 'send') return site.pairing.requestOnControl(other, gen, 'command', wire, stop.signal);
    if (method === 'chunk') {
      const progress = await site.pairing.requestOnChunks(other, gen, wire, Buffer.from(bytes ?? []), stop.signal);
      if (wire.method === 'artifacts.chunk.write') await onWrite?.(wire.params.payload.chunk.offset);
      return progress;
    }
    throw Error('Unexpected transport method');
  });
  child.on('message', packet => void link.receive(packet as Parameters<typeof link.receive>[0]));
  child.once('exit', () => { stop.abort(Error('World process exited')); link.close(); });
  return { call: link.request, async close() {
    stop.abort();
    const deadline = setTimeout(() => child.kill('SIGKILL'), 1_500).unref(); // test-rules: allow 收尾兜底：清理阶段子进程未响应 close 请求时强杀
    try { if (child.connected) await link.request('close'); } finally {
      clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exit;
    }
  }, exit };
}

it('resumes a 4 MiB letter attachment over a new authenticated generation and reads the retained bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-11-'));
  const left = worldKeys(A), right = worldKeys(B);
  let a!: Awaited<ReturnType<typeof endpoint>>, b!: typeof a;
  const accepted = Promise.withResolvers<void>(), paused = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const ackArrived = Promise.withResolvers<void>(), acceptAck = Promise.withResolvers<void>();
  const opens: { gen: number; received: number; uploadId: string }[] = [], writes: number[] = [];
  let partialWriterReports = 0;
  const one = worldProcess(A, right.peer, () => a, async offset => {
    writes.push(offset);
    if (writes.length === 3) { paused.resolve(); await release.promise; }
  }), two = worldProcess(B, left.peer, () => b);
  const guard = async <T>(step: Promise<T>) => Promise.race([step,
    ...[one, two].map(c => c.exit.then((): never => { throw Error('World exited during transfer'); }))]);
  let cleaned = false;
  const finishCleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    release.resolve();
    acceptAck.resolve();
    try { await Promise.all([a?.pairing.close(), b?.pairing.close()]); }
    finally { try { await Promise.all([one.close(), two.close()]); } finally { rmSync(root, { recursive: true, force: true }); } }
  };
  onTestFinished(finishCleanup);
  try {
    await guard(Promise.all([one.call('init', { root, world: A, other: right.peer }), two.call('init', { root, world: B, other: left.peer })]));
    b = await endpoint(root, right, left.peer, async (_writer, method, args: any) => {
      const result = await two.call(method, args);
      if (method === 'peerArtifact' && args.progress) {
        const progress = args.progress as ChunkProgress;
        if (args.wire.method === 'artifacts.chunk.open') opens.push({ gen: args.hello.connectionGeneration,
          received: progress.received.length, uploadId: progress.uploadId });
        if (args.wire.method === 'artifacts.chunk.write' && !progress.ready) partialWriterReports++;
      }
      return result;
    }, { reconnect: gen => two.call('reconnect', gen) });
    a = await endpoint(root, left, right.peer, async (_writer, method, args: any) => {
      const ready = method === 'peerMail' && args.method === 'devices.acknowledgeMail' &&
        args.payload.attachments.some((e: PeerAttachmentEvidence) => e.state === 'ready');
      if (ready) { ackArrived.resolve(); await acceptAck.promise; }
      const result = await one.call(method, args);
      if (ready) accepted.resolve();
      return result;
    }, { dial: dial(b.node), reconnect: gen => one.call('reconnect', gen) });
    await a.node.connect('wss://press.invalid', right.peer, 2);
    const bytes = randomBytes(4 * 1024 * 1024);
    const checkout = join(root, A.instanceId + '-checkout');
    const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args]);
    mkdirSync(checkout, { recursive: true });
    git('init', '-q');
    writeFileSync(join(checkout, 'material.bin'), bytes);
    git('add', 'material.bin');
    writeFileSync(join(checkout, 'notes'), 'untracked draft');
    const gitState = () => ({ status: git('status', '--porcelain=v1').toString(), index: digest(git('ls-files', '--stage')),
      bytes: digest(readFileSync(join(checkout, 'material.bin'))), notes: readFileSync(join(checkout, 'notes'), 'utf8') });
    const before = gitState();
    const asset = await one.call('source', bytes);
    const { remoteOriginal: original } = await one.call('call', wire('assignments.dispatch', role(A), { dispatch: {
      workspace: { ownerDeviceId: A.deviceId, rootId: 'office', relativePath: '.' }, conversationId: 'files', messageId: 'material',
      body: 'review the attachment', offeredTo: role(B) }, attachments: [asset] }, 'send-material'));
    await guard(paused.promise);
    const view = () => two.call('call', wire('assignments.read', role(B), { original }));
    expect(await view()).not.toHaveProperty('attachments');
    const read = (offset: number) => two.call('call', wire('artifacts.read', B, { asset, offset, length: 65536 }));
    await expect(read(0)).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
    a.node.disconnect(right.peer);
    await Promise.all([one.call('changed', { state: 'offline', gen: 2 }), two.call('changed', { state: 'offline', gen: 2 })]);
    release.resolve();
    await a.node.connect('wss://press.invalid', right.peer, 3);
    await Promise.all([one.call('changed', { state: 'online', gen: 3 }), two.call('changed', { state: 'online', gen: 3 })]);
    await guard(ackArrived.promise);
    expect(await view()).toMatchObject({ attachments: [asset] });
    expect(await one.call('call', wire('assignments.read', role(A), { original }))).not.toHaveProperty('attachments');
    acceptAck.resolve();
    await guard(accepted.promise);
    expect(await one.call('call', wire('assignments.read', role(A), { original }))).toMatchObject({ attachments: [asset] });
    expect(opens).toEqual([{ gen: 2, received: 0, uploadId: opens[0]!.uploadId }, { gen: 3, received: 3, uploadId: opens[0]!.uploadId }]);
    expect(partialWriterReports).toBe(0);
    expect(writes).toEqual(Array.from({ length: 16 }, (_, i) => i * 262144));
    expect(await view()).toMatchObject({ attachments: [asset] });
    a.node.disconnect(right.peer);
    const whole = createHash('sha256');
    for (let offset = 0; offset < bytes.length; offset += 65536) {
      const range = await read(offset), part = Buffer.from(range.bytesBase64, 'base64');
      expect(range).toMatchObject({ offset, byteLength: bytes.length, nextOffset: offset + 65536,
        complete: offset + 65536 === bytes.length, digest: digest(bytes.subarray(offset, offset + 65536)) });
      whole.update(part);
    }
    expect(whole.digest('hex')).toBe(digest(bytes));
    await two.call('unpair', 3);
    for (const offset of [0, 65536]) await expect(read(offset)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(gitState()).toEqual(before);
  } finally {
    await finishCleanup();
  }
}, 19_500);
