import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const gate = await import(new URL('../../../../../scripts/test-3f-performance.mjs', import.meta.url).href);
const caller = await import(new URL('../../../../../scripts/test-field-regressions.mjs', import.meta.url).href);
const capture = JSON.parse(readFileSync(new URL('../slice-i14/performance-quick.json', import.meta.url), 'utf8'));
const health = capture.calibration;
const batch = () => structuredClone(capture.batches[0]);

it('accepts the captured five-read and five-delivery report at the F03 boundary', () => {
  const sample = gate.summarizeBatch(batch(), 5);
  const summary = gate.summarizeRun([sample]);
  expect(summary.medianColdMs).toBeCloseTo(258.95, 2);
  expect([sample.p50Ms, sample.maxMs].map(ms => Math.round(ms))).toEqual([66, 67]);
  // F03 checks the platform of the caller. The stored observations were captured on Darwin.
  const verify = () => caller.checkPerformance(capture, capture, 0);
  if (process.platform === capture.platform) expect(verify()).toBe(0);
  else expect(verify).toThrow(/身份/);
});

it('holds a single cold, hot or unstable quick run and accepts the exact limits', () => {
  const boundary = { medianColdMs: 300, medianHotP50Ms: 100, medianSpreadMs: health.quickSpreadMs };
  expect(gate.verdict('quick', boundary, undefined, health).code).toBe(0);
  for (const key of Object.keys(boundary) as (keyof typeof boundary)[])
    expect(gate.verdict('quick', { ...boundary, [key]: boundary[key] + 1 }, undefined, health)).toMatchObject({ code: 2, action: 'confirm' });
  expect(gate.verdict('quick', boundary, undefined, undefined)).toMatchObject({ code: 2, action: 'registerReference' });
});

it('judges three medians, preserves individual outliers, and prioritizes an unfit reference', () => {
  const cases = [250, 381, 382].map((coldMs, i) => ({ coldMs, p50Ms: [98, 99, 105][i], spreadMs: 0,
    hotMs: Array(20).fill([98, 99, 105][i]) }));
  const slow = gate.summarizeRun(cases);
  const valid = { ...slow, medianColdMs: 300, medianHotP50Ms: 100 };
  expect(slow).toMatchObject({ medianColdMs: 381, medianHotP50Ms: 99, p99Ms: 105, maxMs: 105 });
  expect(slow.exceedances).toHaveLength(22);
  expect(gate.verdict('confirm', slow, valid, health)).toMatchObject({ code: 1, action: 'reject' });
  expect(gate.verdict('confirm', slow, slow, health)).toMatchObject({ code: 2, action: 'recalibrateOnce' });
  expect(gate.verdict('slice', valid, undefined, health).code).toBe(0);
});

it('rejects a missing first read, receipt, warm-up or original-message timestamp', () => {
  const raw = batch();
  raw.page.reads.pop();
  expect(() => gate.summarizeBatch(raw, 5)).toThrow(/U03/);
  for (const field of ['receipt', 'stdinWrittenMs', 'correlationId']) {
    const raw = batch();
    delete raw.hot[0][field];
    expect(() => gate.summarizeBatch(raw, 5)).toThrow(/U14/);
  }
  const noWarmup = batch();
  delete noWarmup.warmup;
  expect(() => gate.summarizeBatch(noWarmup, 5)).toThrow(/U14/);
});

it('keeps a candidate pending across output directories until an independent confirmation resolves it', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'rd-f11-state-'));
  const run = (mode: string, code: number, action: string, slot: string) =>
    gate.schedulingDecision(dir, 'same-build', mode, { code, action }, join(dir, slot, 'report.json'));
  try {
    expect(run('quick', 2, 'confirm', 'b').code).toBe(2);
    expect(run('quick', 0, 'accept', 'new-b').code).toBe(2);
    expect(run('confirm', 2, 'recalibrateOnce', 'first').action).toBe('recalibrateOnce');
    expect(run('confirm', 2, 'recalibrateOnce', 'second')).toMatchObject({
      action: 'notifyDispatcher', previousOutput: join(dir, 'first', 'report.json'),
    });
    expect(run('confirm', 1, 'reject', 'confirmed-slow').code).toBe(1);
    expect(run('quick', 0, 'accept', 'third-b').code).toBe(1);
    expect(run('confirm', 0, 'accept', 'qualified').code).toBe(0);
    expect(run('quick', 0, 'accept', 'next').code).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
