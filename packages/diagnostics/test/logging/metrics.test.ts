import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { createDiagnostics } from '../../src/log.js';
import { metricSampleWriter, startMetrics } from '../../src/metrics.js';
import { metrics } from '../../src/query.js';

it('keeps raw samples and an hourly summary with per-method latency, and answers the latest reading from the series', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-metrics-'));
  try {
    let clock = Date.parse('2026-12-11T08:59:50Z');
    const now = () => clock;
    const diagnostics = createDiagnostics({ root, component: 'supervisor', build: 'b', launchId: 'l', now });
    const series = startMetrics(diagnostics, { now, intervalMs: 3_600_000, gauges: { disk: () => ({ freeBytes: 5e9 }) } });
    for (const ms of [10, 20, 30, 400]) diagnostics.op({ method: 'worlds.create', kind: 'command', result: 'applied', durationMs: ms });
    await series.sample();
    expect(series.latest()).toMatchObject({ 'disk.freeBytes': 5e9, heapUsedBytes: expect.any(Number), handles: expect.any(Number) });
    clock += 20_000;
    await series.sample();
    await series.stop();
    await diagnostics.flush();
    const view = await metrics(root, { since: 0 });
    expect(view.current).toHaveLength(1);
    expect(view.trend.map(line => line.hour)).toEqual(['2026-12-11T08', '2026-12-11T09']);
    expect(view.trend[0]!.readings).toMatchObject({ 'disk.freeBytes.max': 5e9 });
    expect(view.methods).toEqual([{ method: 'worlds.create', count: 4, failed: 0, p50Ms: 20, p95Ms: 400, maxMs: 400 }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('batches engine raw samples by file without changing timestamps, daily shards, errors or per-worker summaries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-shared-metrics-'));
  const at = Date.parse('2026-12-11T23:59:59.990Z');
  const shared: { file: string; data: string }[] = [];
  const local: string[] = [];
  const writer = metricSampleWriter(root, 'engine', { now: () => at,
    append: async (file, data) => { shared.push({ file, data }); } });
  try {
    const samples = [0, 1, 2, 10].map(offset => {
      const now = () => at + offset;
      const diagnostics = createDiagnostics({ root, component: 'engine', build: 'b', launchId: 'l', now });
      diagnostics.observe('conversation.send', 42, true);
      return startMetrics(diagnostics, { samplePort: writer.workerPort(), now, process: false,
        gauges: { db: () => ({ pages: offset, 'invalid\nkey': 1 }) }, append: async (_, data) => { local.push(data); } });
    });
    await Promise.all(samples.map(series => series.sample()));
    await Promise.all(samples.map(series => series.stop()));
    await writer.close();
    expect(shared).toHaveLength(2);
    const raw = shared.flatMap(({ file, data }) => data.trim().split('\n').map(line => {
      const value = JSON.parse(line);
      expect(file.endsWith(value.time.slice(0, 10) + '.low.jsonl')).toBe(true);
      expect(value.kind).toBe('sample');
      expect(value.readings).toEqual({ 'db.pages': Date.parse(value.time) - at });
      return value.readings['db.pages'];
    }));
    expect(raw.sort((a, b) => a - b)).toEqual([0, 1, 2, 10]);
    const summaries = local.join('').trim().split('\n').map(line => JSON.parse(line));
    expect(summaries.filter(s => s.kind === 'summary')).toHaveLength(4);
    expect(summaries.filter(s => s.kind === 'method' && s.readings.failed === 1)).toHaveLength(4);
  } finally { await writer.close(); rmSync(root, { recursive: true, force: true }); }
});

it('uses the local bounded sink while the previous sample awaits admission', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-slow-metrics-'));
  const local: string[] = [];
  const shared: string[] = [];
  const writer = metricSampleWriter(root, 'engine', { append: async (_, data) => { shared.push(data); } });
  try {
    const diagnostics = createDiagnostics({ root, component: 'engine', build: 'b', launchId: 'l' });
    let counter = 0;
    const series = startMetrics(diagnostics, { process: false, samplePort: writer.workerPort(),
      gauges: { count: () => ++counter }, append: async (_, data) => { local.push(data); } });
    await series.sample();
    await series.sample();
    await series.stop();
    await writer.close();
    expect(JSON.parse(shared.join(''))).toMatchObject({ kind: 'sample', readings: { count: 1 } });
    expect(local.join('').trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
      { kind: 'sample', readings: { count: 2 } }, { kind: 'summary', readings: { 'count.last': 2 } },
    ]);
  } finally { await writer.close(); rmSync(root, { recursive: true, force: true }); }
});

it('drains an unacknowledged sample locally if the engine port closes during shutdown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-closed-metrics-'));
  const { port1, port2 } = new MessageChannel();
  const local: string[] = [];
  try {
    const diagnostics = createDiagnostics({ root, component: 'engine', build: 'b', launchId: 'l' });
    const series = startMetrics(diagnostics, { process: false, samplePort: port2, gauges: { backlog: () => 5 },
      append: async (_, data) => { local.push(data); } });
    await series.sample();
    port1.close();
    await series.stop();
    const lines = local.join('').trim().split('\n').map(line => JSON.parse(line));
    expect(lines).toContainEqual(expect.objectContaining({ kind: 'sample', readings: { backlog: 5 } }));
    expect(lines).toContainEqual(expect.objectContaining({ kind: 'summary' }));
  } finally { port1.close(); port2.close(); rmSync(root, { recursive: true, force: true }); }
});
