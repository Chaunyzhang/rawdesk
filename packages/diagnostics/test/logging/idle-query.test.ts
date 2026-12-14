import { mkdtempSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createDiagnostics, SLOW_READ_MS } from '../../src/log.js';

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup(traceQueries?: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'rd-queries-'));
  dirs.push(root);
  const lines: { segment?: string; result: string; commandId: string }[] = [];
  const log = createDiagnostics({ root, component: 'engine', build: 'test', launchId: 'test',
    ...(traceQueries === undefined ? {} : { traceQueries }),
    append: async (_, data) => { lines.push(...data.trim().split('\n').map(row => JSON.parse(row))); } });
  return { root, log, lines };
}

it('retains timings but performs no appends for repeated successful foreground reads', async () => {
  const { log, lines } = setup(false);
  for (const segment of ['desktop.query', 'supervisor.query', 'engine.query']) {
    for (let i = 0; i < 1000; i++) {
      const span = log.span(segment, { commandId: 'q' }, 10);
      log.op({ method: 'organization.read', kind: 'query', result: 'read', durationMs: 2 });
      expect(span.end('read', { at: 12 })).toBe(2);
    }
  }
  await log.flush();
  expect(lines).toEqual([]);
  expect(log.takeMethodStats().get('organization.read')).toMatchObject({ count: 3000, failed: 0 });
});
it('keeps slow, failed and tagged reads, commands and subscriptions with paired trace rows', async () => {
  const { log, lines } = setup(false);
  const cases = [
    ['engine.query', 'error', 'ACCESS_DENIED', 1],
    ['engine.query', 'slow', 'read', SLOW_READ_MS],
    ['engine.query', 'tagged', 'read', 1],
    ['engine.query', 'call', 'read', 1],
    ['desktop.command', 'cmd', 'ok', 1],
    ['supervisor.subscription', 'sub', 'closed', 1],
  ] as const;
  for (const [segment, commandId, result, durationMs] of cases) {
    const tag = commandId === 'tagged' ? { attemptId: 'attempt-1' } : commandId === 'call' ? { callId: 'call-1' } : {};
    const span = log.span(segment, { commandId, ...tag }, 0);
    log.op({ method: 'example', commandId, ...tag, kind: segment.endsWith('query') ? 'query' : segment.endsWith('subscription') ? 'subscription' : 'command', result, durationMs });
    span.end(result, { at: durationMs });
    span.end('abandoned');
  }
  await log.flush();
  for (const [, id, result] of cases) {
    const group = lines.filter(row => row.commandId === id);
    expect(group).toHaveLength(3);
    expect(group.filter(row => row.segment).map(row => row.result)).toEqual(['started', result]);
  }
});
it('records a stalled query before its result and never emits a second start', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { log, lines } = setup(false);
  const span = log.span('desktop.query', { commandId: 'stalled' });
  vi.advanceTimersByTime(SLOW_READ_MS + 1);
  await log.flush();
  expect(lines.map(line => line.result)).toEqual(['started']);
  span.end('ok');
  await log.flush();
  expect(lines.map(line => line.result)).toEqual(['started', 'ok']);
});
it('enables a ten-minute instance trace and goes quiet after expiry', async () => {
  const { root, log, lines } = setup();
  mkdirSync(join(root, 'logs'), { recursive: true });
  const path = join(root, 'logs', 'trace-queries');
  writeFileSync(path, '');
  const start = Date.parse('2026-12-13T10:00:00Z');
  // The trace starts within the same clock tick as the first read.
  utimesSync(path, start / 1000, (start + 0.5) / 1000);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const read = () => log.span('engine.query', { commandId: 'q' }, 1).end('read', { at: 2 });
  read();
  // Wait for the asynchronous marker lookup without advancing the clock.
  await vi.waitFor(async () => { read(); await log.flush(); expect(lines.length).toBeGreaterThan(0); });
  const count = lines.length;
  vi.setSystemTime(start + 600_000);
  read();
  await log.flush();
  expect(lines).toHaveLength(count);
});
