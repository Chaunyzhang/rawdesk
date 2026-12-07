import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const gate = await import(new URL('../../../../../scripts/test-3f-performance.mjs', import.meta.url).href);
const caller = await import(new URL('../../../../../scripts/test-field-regressions.mjs', import.meta.url).href);
const capture = JSON.parse(readFileSync(new URL('../slice-i14/performance-quick.json', import.meta.url), 'utf8'));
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

it('uses only cold and five-hot P50 for quick, including both exact limits', () => {
  const hotMs = [20, 60, 100, 110, 400];
  const measured = gate.summarizeRun([{ coldMs: 300, p50Ms: 100, hotMs, spreadMs: 380 }]);
  expect(measured).toMatchObject({ p99Ms: 400, maxMs: 400, medianSpreadMs: 380 });
  expect(measured.exceedances).toHaveLength(2);
  for (const metric of ['medianColdMs', 'medianHotP50Ms'])
    expect(gate.verdict('quick', { ...measured, [metric]: measured[metric] + 1 })).toMatchObject({ code: 2, action: 'confirm' });
  expect(gate.verdict('quick', measured)).toMatchObject({ code: 0, action: 'accept' });
});

const metrics = (cold: number, hot: number) => ({ medianColdMs: cold, medianHotP50Ms: hot });
it.each([
  // One metric can pass absolutely and the other relatively, including equality.
  { candidate: metrics(300, 150), reference: metrics(234, 125), code: 0 },
  { candidate: metrics(375, 100), reference: metrics(312.5, 50), code: 0 },
  { candidate: metrics(375.01, 100), reference: metrics(312.5, 50), code: 1 },
  { candidate: metrics(300, 150.01), reference: metrics(234, 125), code: 1 },
  { candidate: metrics(381, 65), reference: metrics(234, 65), code: 1 },
  { candidate: metrics(381, 150), reference: metrics(390, 155), code: 0 },
  { candidate: metrics(234, 65), reference: undefined, code: 2 },
  { candidate: metrics(234, 65), reference: metrics(234, NaN), code: 2 },
  { candidate: metrics(NaN, 65), reference: undefined, code: 1 },
])('compares each confirm metric against its own reference: %j', ({ candidate, reference, code }) => {
  expect(gate.verdict('confirm', candidate, reference).code).toBe(code);
});

it('compares the medians of three batches and retains all outliers in the report', () => {
  const batches = [250, 381, 382].map((coldMs, i) => ({ coldMs, p50Ms: [98, 99, 105][i], spreadMs: 0,
    hotMs: Array(20).fill([98, 99, 105][i]) }));
  const candidate = gate.summarizeRun(batches);
  expect(candidate).toMatchObject({ medianColdMs: 381, medianHotP50Ms: 99, p99Ms: 105, maxMs: 105 });
  expect(candidate.exceedances).toHaveLength(22);
  expect(gate.verdict('confirm', candidate, { ...candidate, medianSpreadMs: 500 }).code).toBe(0);
  expect(gate.verdict('slice', candidate).code).toBe(1);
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
