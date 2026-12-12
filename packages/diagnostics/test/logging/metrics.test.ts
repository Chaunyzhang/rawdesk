import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createDiagnostics } from '../../src/log.js';
import { startMetrics } from '../../src/metrics.js';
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
