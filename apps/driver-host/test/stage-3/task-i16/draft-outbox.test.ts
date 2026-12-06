import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as files from '@rawdesk/process-platform/files';
import { expect, it, vi } from 'vitest';
import { reportForPeer } from '@rawdesk/contracts/harness';
import { CheckpointFile, enqueue } from '../../../src/checkpoint.js';
import { header, setup } from '../../stage-2/task-7/fixtures.js';

it('orders two deltas in one stdout frame, retains only the complete speech after restart and skips old engines', async () => {
  const { tree, round } = setup('draft', '1');
  const dir = await mkdtemp(join(tmpdir(), 'rawdesk-i16-checkpoint-'));
  try {
    const file = join(dir, 'checkpoint.json');
    const store = await CheckpointFile.load(file, tree, 1, 'vendor');
    const target = { round, vendorConnectionGeneration: 1, vendorSessionId: 'vendor' };
    const report = { kind: 'driver.speechDraft' as const, target, segmentId: 'message', sequence: 1, observedAtMs: 10, delta: 'first' };
    const snapshots: string[][] = [];
    await store.record({ tree, header: header('output'), kind: 'tree.output', sequence: 1, stream: 'stdout', continued: false, bytesBase64: '' }, state => {
      enqueue(state, [report, { ...report, delta: 'second' }, { kind: 'driver.activity', target, sourceRef: 'speech', body: 'finished', activity: { kind: 'speech' } }]);
    }, () => snapshots.push(store.snapshot().extraReports!.map(e => e.report.kind)));
    expect(snapshots).toEqual([['driver.speechDraft', 'driver.speechDraft']]);
    const drafts = store.snapshot().extraReports!.map(e => e.report);
    expect(drafts).toMatchObject([{ sequence: 1, delta: 'first' }, { sequence: 2, delta: 'second' }]);
    const wire = { ...report, header: header('draft') };
    expect(reportForPeer(wire, { 'driver.speechDraft': 1 })).toEqual({ state: 'send', report: wire });
    expect(reportForPeer(wire)).toEqual({ state: 'localOnly' });
    expect(reportForPeer(wire, { 'driver.roundOpened': 1 })).toEqual({ state: 'localOnly' });
    expect(await readFile(file, 'utf8')).not.toContain('driver.speechDraft');
    const restored = (await CheckpointFile.load(file, tree, 1, 'vendor')).snapshot();
    expect(restored.extraReports).toEqual([]);
    expect(restored.reports).toMatchObject([{ report: { kind: 'driver.activity', body: 'finished' } }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('replays an acknowledged opening receipt under its original ID until the next durable write drains it', async () => {
  const { tree, round } = setup('receipt', '1');
  const dir = await mkdtemp(join(tmpdir(), 'rawdesk-i16-receipt-'));
  try {
    const file = join(dir, 'checkpoint.json');
    const restore = () => CheckpointFile.load(file, tree, 1, 'vendor');
    const store = await restore();
    const target = { round, vendorConnectionGeneration: 1, vendorSessionId: 'vendor' };
    await store.update(state => enqueue(state, [
      { kind: 'driver.accepted', target, messageIds: ['mail'], vendorRequestId: 'request', evidenceRef: 'echo' },
      { kind: 'driver.cancelReady', target, evidenceRef: 'running' },
    ]));
    const [receipt, ready] = store.snapshot().reports;
    await store.update(state => { state.reports.shift(); });
    expect(store.snapshot().reports).toEqual([ready]);
    expect((await restore()).snapshot().reports).toEqual([receipt, ready]);
    await store.update(state => { state.reports.shift(); });
    expect((await restore()).snapshot().reports).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('exposes each draft once both during and immediately after checkpoint persistence', async () => {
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
    const save = store.record({ tree, header: header('output'), kind: 'tree.output', sequence: 1,
      stream: 'stdout', continued: false, bytesBase64: '' }, state => enqueue(state, [{
      kind: 'driver.speechDraft', target: { round, vendorConnectionGeneration: 1, vendorSessionId: 'vendor' },
      sequence: 1, segmentId: 's', observedAtMs: 1, delta: 'first',
    }]), () => {});
    try {
      await entered.promise;
      expect(store.snapshot().extraReports).toHaveLength(1);
      release.resolve();
      await Promise.resolve();
      expect(store.snapshot().extraReports).toHaveLength(1);
    } finally { release.resolve(); await save; }
  } finally { hook.mockRestore(); await rm(dir, { recursive: true, force: true }); }
});
