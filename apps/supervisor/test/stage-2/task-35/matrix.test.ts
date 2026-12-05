import { expect, it } from 'vitest';
import { controlDurations, latencySummary } from '@rawdesk/diagnostics/control-timing';
import { backupOverlap, matrixQuotaBytes, performanceViolations, pressureGroups, sampleDeadline, vendorEvidence } from '../pressure-matrix.js';

it('keeps the control clocks, missing vendor evidence, tail latency and timeouts distinct', () => {
  const marks = { requestId: 'q', attemptId: 'a', enteredMs: 2, osReceiptMs: 7, commitQueuedMs: 9,
    committedMs: 16, vendorReplyMs: null, terminalMs: null };
  expect(controlDurations('q', 'a', 1, marks)).toEqual({ entryMs: 1, localMs: 6, receiptToQueueMs: 2, commitMs: 7, durableMs: 15, vendorMs: null, terminalMs: null });
  expect(controlDurations('q', 'a', 1, { ...marks, vendorReplyMs: 26, terminalMs: 21 })).toMatchObject({ vendorMs: 25, terminalMs: 20 });
  expect(() => controlDurations('other', 'a', 1, marks)).toThrow();
  expect(() => controlDurations('q', 'other', 1, marks)).toThrow();
  expect(() => controlDurations('q', 'a', 3, marks)).toThrow();
  expect(latencySummary(Array.from({ length: 100 }, (_, i) => i + 1), 3)).toEqual({ samples: 100, p99Ms: 99, maxMs: 100, timeouts: 3 });
  expect(latencySummary([])).toMatchObject({ samples: 0, p99Ms: null, maxMs: null });
  expect(matrixQuotaBytes).toBe(32 * 1024 ** 2);
  expect(pressureGroups.map(s => [s.trees, s.trees * s.hotPercent / 100])).toEqual([[50,5],[50,15]]);
});

it('counts interrupt sends inside and outside a short SQLite copy window', () => {
  const window = { startedMs: 100, endedMs: 103 };
  const sends = [101, 102, 103, 120];
  expect(backupOverlap(window, sends)).toEqual({ inside: 2, outside: 2, overlapsBatch: true });
  expect(backupOverlap(window, [99, 101])).toEqual({ inside: 1, outside: 1, overlapsBatch: false });
  expect(backupOverlap(window, [103, 110])).toEqual({ inside: 0, outside: 2, overlapsBatch: false });
  expect(backupOverlap(window, [])).toEqual({ inside: 0, outside: 0, overlapsBatch: false });
});

it('preserves the published limits for an explicitly selected larger benchmark', () => {
  const atLimit = { local: latencySummary([100]), commit: latencySummary([50]), ordinary: latencySummary([200]),
    processes: [{ maxStallMs: 50 }] };
  const overLimit = { local: latencySummary([101]), commit: latencySummary([51]), ordinary: latencySummary([201]),
    processes: [{ maxStallMs: 0 }, { maxStallMs: 51 }] };
  for (const size of [...pressureGroups, { trees: 300, hotPercent: 30 }]) {
    expect(performanceViolations(size, atLimit)).toEqual([]);
    const failures = performanceViolations(size, overLimit);
    if (size.trees === 300 && size.hotPercent === 30) {
      expect(failures).toEqual(['local P99 > 100 ms', 'critical commit P99 > 50 ms', 'ordinary commit P99 > 200 ms', 'main thread stall > 50 ms']);
      for (const field of ['local', 'commit', 'ordinary', 'processes'] as const) {
        expect(performanceViolations(size, { ...atLimit, [field]: overLimit[field] })).toHaveLength(1);
      }
    } else expect(failures).toEqual([]);
  }
});

it('includes forwarding time in end-to-end durability and keeps missing commits out of latency samples', () => {
  const marks = { requestId: 'q', attemptId: 'a', enteredMs: 2, osReceiptMs: 5, commitQueuedMs: 105,
    committedMs: 107, vendorReplyMs: null, terminalMs: null };
  expect(controlDurations('q', 'a', 1, marks)).toMatchObject({ receiptToQueueMs: 100, commitMs: 2, durableMs: 106 });
  expect(controlDurations('q', 'a', 1, { ...marks, committedMs: null })).toMatchObject({ commitMs: null, durableMs: null });
  expect(() => controlDurations('q', 'a', 1, { ...marks, commitQueuedMs: 4 })).toThrow();
});

it.each([
  [[], [], 'no vendor reply observed, no original-round terminal observed'],
  [[0], [], 'vendor reply observed, no original-round terminal observed'],
  [[], [0], 'no vendor reply observed, original-round terminal observed'],
  [[0], [0], 'vendor reply observed, original-round terminal observed'],
] as const)('reports vendor and terminal evidence independently (%j, %j)', (vendor, terminal, expected) => {
  expect(vendorEvidence(latencySummary(vendor), latencySummary(terminal))).toBe(expected);
});


it('keeps the archive deadline fixed while the host continues and drops completed readers', () => {
  const marks = new Map<string, { high: number; at: number }>();
  expect(sampleDeadline(marks, { archive: 10, engine: 10, driverHost: 20 }, 0, 240)).toBe(240);
  expect(sampleDeadline(marks, { archive: 10, engine: 12, driverHost: 40 }, 200, 240)).toBe(240);
  expect(sampleDeadline(marks, { archive: 10, driverHost: 60 }, 239, 240)).toBe(240);
  expect(sampleDeadline(marks, { driverHost: 80 }, 240, 240)).toBe(480);
});
