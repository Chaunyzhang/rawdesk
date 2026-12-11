import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as files from '@rawdesk/process-platform/files';
import { expect, it, vi } from 'vitest';
import type { DriverCapabilities } from '@rawdesk/contracts/driver';
import { CheckpointFile, enqueue } from '../../src/checkpoint.js';
import { EngineLink, type EngineConnection } from '../../src/engine-link.js';
import { device, header, setup } from './fixtures.js';

const caps: DriverCapabilities = { permissionReply: false, formReply: false, interrupt: false, intervene: false,
  stopSubagent: false, accountProbe: false, accountIdentityAnchor: false };

async function attach(store: CheckpointFile, tree: ReturnType<typeof setup>['tree'], generation: number,
  onDeliver: (report: Parameters<EngineConnection['deliver']>[0]) => Promise<unknown> | void) {
  const link = new EngineLink(store, 'host', async () => ({ ...device, engineLaunchId: 'engine' }), () => true);
  const waiters: (() => void)[] = [];
  const nextDrained = () => new Promise<void>(resolve => waiters.push(resolve));
  const connection: EngineConnection = {
    local: device, peer: device, engineLaunchId: 'engine', generation,
    async deliver(report) {
      if (report.kind === 'driver.checkpoint') return {};
      return onDeliver(report);
    },
    drained() { for (const resolve of waiters.splice(0)) resolve(); },
  };
  const initialDrain = nextDrained();
  await link.handshake(connection, { kind: 'driver.handshake', challenge: 'q', tree, header: header('connect', generation) }, caps);
  return { link, connection, nextDrained, drained: initialDrain };
}

it('orders two deltas in one stdout frame and retains only the complete speech after restart', async () => {
  const { tree, round } = setup('draft', '1');
  const dir = await mkdtemp(join(tmpdir(), 'rawdesk-i16-checkpoint-'));
  try {
    const file = join(dir, 'checkpoint.json');
    const store = await CheckpointFile.load(file, tree, 1, 'vendor', { testSkipSync: true });
    const delivered: Record<string, unknown>[] = [];
    const firstPass = await attach(store, tree, 1, report => { delivered.push(report as Record<string, unknown>); });
    await firstPass.drained;
    const drainedAfterWrite = firstPass.nextDrained();
    const target = { round, vendorConnectionGeneration: 1, vendorSessionId: 'vendor' };
    const report = { kind: 'driver.speechDraft' as const, target, segmentId: 'message', sequence: 1, observedAtMs: 10, delta: 'first' };
    await store.record({ tree, header: header('output'), kind: 'tree.output', sequence: 1, stream: 'stdout', continued: false, bytesBase64: '' }, state => {
      enqueue(state, [report, { ...report, delta: 'second' }, { kind: 'driver.activity', target, sourceRef: 'speech', body: 'finished', activity: { kind: 'speech' } }]);
    }, () => firstPass.link.flush());
    firstPass.link.flush();
    await drainedAfterWrite;
    expect(delivered).toMatchObject([
      { kind: 'driver.speechDraft', sequence: 1, delta: 'first' },
      { kind: 'driver.speechDraft', sequence: 2, delta: 'second' },
      { kind: 'driver.activity', body: 'finished' },
    ]);
    expect(await readFile(file, 'utf8')).not.toContain('driver.speechDraft');

    // Simulate a second process restarting from disk while complete speech had not been persisted away.
    const store2 = await CheckpointFile.load(file, tree, 1, 'vendor', { testSkipSync: true });
    const replayed: Record<string, unknown>[] = [];
    const storePending = await CheckpointFile.load(join(dir, 'pending.json'), tree, 1, 'vendor', { testSkipSync: true });
    await storePending.record({ tree, header: header('output'), kind: 'tree.output', sequence: 1, stream: 'stdout', continued: false, bytesBase64: '' }, state => {
      enqueue(state, [report, { kind: 'driver.activity', target, sourceRef: 'speech', body: 'finished', activity: { kind: 'speech' } }]);
    }, () => {});
    const restarted = await attach(await CheckpointFile.load(join(dir, 'pending.json'), tree, 1, 'vendor', { testSkipSync: true }), tree, 2,
      report => { replayed.push(report as Record<string, unknown>); });
    await restarted.drained;
    expect(replayed).toMatchObject([{ kind: 'driver.activity', body: 'finished' }]);
    void store2;
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('replays an acknowledged opening receipt under its original ID until the next durable write drains it', async () => {
  const { tree, round } = setup('receipt', '1');
  const dir = await mkdtemp(join(tmpdir(), 'rawdesk-i16-receipt-'));
  try {
    const file = join(dir, 'checkpoint.json');
    const target = { round, vendorConnectionGeneration: 1, vendorSessionId: 'vendor' };
    const store = await CheckpointFile.load(file, tree, 1, 'vendor', { testSkipSync: true });
    await store.update(state => enqueue(state, [
      { kind: 'driver.accepted', target, messageIds: ['mail'], vendorRequestId: 'request', evidenceRef: 'echo' },
      { kind: 'driver.cancelReady', target, evidenceRef: 'running' },
    ]));
    const first: { kind: string; header: { requestId: string } }[] = [];
    const stopped = Promise.withResolvers<void>();
    await attach(store, tree, 1, report => {
      first.push(report as { kind: string; header: { requestId: string } });
      if (report.kind === 'driver.cancelReady') {
        stopped.resolve();
        throw new Error('drop before second report ACK');
      }
    });
    await stopped.promise;
    expect(first.map(r => r.kind)).toEqual(['driver.accepted', 'driver.cancelReady']);

    // Reload before another durable write: driver.accepted stays persisted and replays with its original requestId.
    const replayed: { kind: string; header: { requestId: string } }[] = [];
    const second = await attach(await CheckpointFile.load(file, tree, 1, 'vendor', { testSkipSync: true }), tree, 2, report => {
      replayed.push(report as { kind: string; header: { requestId: string } });
    });
    await second.drained;
    expect(replayed.map(r => r.kind)).toEqual(['driver.accepted', 'driver.cancelReady']);
    expect(replayed[0]!.header.requestId).toBe(first[0]!.header.requestId);

    // Once cancelReady is also durably flushed, a fresh process sees no remaining reports.
    const thirdReports: unknown[] = [];
    const third = await attach(await CheckpointFile.load(file, tree, 1, 'vendor', { testSkipSync: true }), tree, 3, report => {
      thirdReports.push(report);
    });
    await third.drained;
    expect(thirdReports).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('delivers each draft once when live flush overlaps with checkpoint persistence', async () => {
  const { tree, round } = setup('overlap', '1');
  const dir = await mkdtemp(join(tmpdir(), 'rawdesk-i16-checkpoint-'));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const replace = files.replaceFile;
  const hook = vi.spyOn(files, 'replaceFile').mockImplementation((...args) => {
    void replace(...args).then(entered.resolve, entered.reject);
    return release.promise;
  });
  try {
    const store = await CheckpointFile.load(join(dir, 'checkpoint.json'), tree, 1, 'vendor');
    const delivered: Record<string, unknown>[] = [];
    const connected = await attach(store, tree, 1, report => { delivered.push(report as Record<string, unknown>); });
    const draftDelivered = Promise.withResolvers<void>();
    const save = store.record({ tree, header: header('output'), kind: 'tree.output', sequence: 1,
      stream: 'stdout', continued: false, bytesBase64: '' }, state => enqueue(state, [{
      kind: 'driver.speechDraft', target: { round, vendorConnectionGeneration: 1, vendorSessionId: 'vendor' },
      sequence: 1, segmentId: 's', observedAtMs: 1, delta: 'first',
    }]), () => {
      connected.link.flush();
      draftDelivered.resolve();
    });
    try {
      await entered.promise;
      await draftDelivered.promise;
      release.resolve();
      await save;
      await connected.drained;
      expect(delivered).toMatchObject([{ kind: 'driver.speechDraft', delta: 'first' }]);
    } finally { release.resolve(); await save; }
  } finally { hook.mockRestore(); await rm(dir, { recursive: true, force: true }); }
});
