import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createDiagnostics } from '../../src/log.js';
import { prune, retention } from '../../src/retention.js';
import { logs } from '../../src/query.js';

const day = 86_400_000;
const now = Date.parse('2026-12-11T08:00:00Z');
const MiB = 1024 * 1024;

it('returns to the caller at once and keeps working when the disk refuses every write', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-sink-'));
  try {
    let refuse = true;
    const appended: string[] = [];
    const diagnostics = createDiagnostics({ root, component: 'supervisor', build: 'b', launchId: 'l', now: () => now,
      retention: retention(root, { free: () => 100 * 1024 * MiB, limits: {} }),
      append: async (_file, text) => { if (refuse) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); appended.push(text); } });
    let result = 'unset';
    const business = () => { diagnostics.op({ method: 'worlds.create', commandId: 'c1', kind: 'command', result: 'applied', durationMs: 3 }); result = 'applied'; };
    business();
    expect(result).toBe('applied');
    await diagnostics.flush();
    refuse = false;
    diagnostics.op({ method: 'worlds.create', commandId: 'c2', kind: 'command', result: 'applied', durationMs: 3 });
    await diagnostics.flush();
    const lines = appended.join('').trim().split('\n').map(line => JSON.parse(line));
    expect(lines[0]).toMatchObject({ kind: 'dropped', readings: { failed: 1 } });
    expect(lines.at(-1)).toMatchObject({ commandId: 'c2' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('drops low-priority lines first when the queue is full and says how many', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-queue-'));
  try {
    const diagnostics = createDiagnostics({ root, component: 'engine', build: 'b', launchId: 'l', now: () => now, maxQueued: 2,
      retention: retention(root, { free: () => 100 * 1024 * MiB, limits: {} }) });
    diagnostics.note({ kind: 'process', segment: 'low-1' }, 'low');
    diagnostics.note({ kind: 'process', segment: 'high-1' });
    diagnostics.note({ kind: 'process', segment: 'high-2' });
    diagnostics.note({ kind: 'process', segment: 'low-2' }, 'low');
    await diagnostics.flush();
    const seen = (await logs(root, { since: 0 })).map(line => line.segment ?? line.kind);
    expect(seen).toEqual(['dropped', 'high-1', 'high-2']);
    expect((await logs(root, { since: 0, kind: 'dropped' }))[0]).toMatchObject({ readings: { low: 2, high: 0 } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function shard(root: string, stream: string, component: string, name: string, bytes: number) {
  const dir = join(root, 'logs', stream, component);
  mkdirSync(dir, { recursive: true });
  // Retention uses stat.size. Keep all size boundaries without writing filler.
  const file = join(dir, name);
  writeFileSync(file, '');
  truncateSync(file, bytes);
}
const dayName = (offset: number) => new Date(now - offset * day).toISOString().slice(0, 10);
const listed = (root: string, stream: string, component: string) => readdirSync(join(root, 'logs', stream, component)).sort();

it('keeps every shard inside 30 days and removes older ones first once the total passes the budget', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-keep-'));
  try {
    shard(root, 'ops', 'engine', dayName(40) + '.jsonl', 2 * MiB);
    shard(root, 'trace', 'engine', dayName(35) + '.jsonl', 2 * MiB);
    shard(root, 'ops', 'engine', dayName(29) + '.low.jsonl', 2 * MiB);
    shard(root, 'ops', 'engine', dayName(0) + '.jsonl', 2 * MiB);
    const limits = { retentionDays: 30, budgetBytes: 5 * MiB, freeShare: 1, pressureFloorBytes: 0, rescanBytes: MiB };
    const result = await prune(root, limits, now, () => 1024 * MiB);
    expect(listed(root, 'ops', 'engine')).toEqual([dayName(29) + '.low.jsonl', dayName(0) + '.jsonl']);
    expect(listed(root, 'trace', 'engine')).toEqual([]);
    expect(result).toMatchObject({ removedOld: 2, removedLow: 0, overBudget: false });

    shard(root, 'ops', 'engine', dayName(1) + '.jsonl', 2 * MiB);
    const budget = retention(root, { now: () => now, limits, free: () => 1024 * MiB });
    await budget.refresh();
    expect(budget.dropLow()).toBe(true);
    expect(listed(root, 'ops', 'engine')).toHaveLength(3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('removes in-window low-priority shards only under disk pressure and tells the owner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-pressure-'));
  try {
    shard(root, 'ops', 'engine', dayName(3) + '.low.jsonl', 2 * MiB);
    shard(root, 'ops', 'engine', dayName(2) + '.jsonl', 2 * MiB);
    const limits = { retentionDays: 30, budgetBytes: 3 * MiB, freeShare: 1, pressureFloorBytes: 512 * MiB, rescanBytes: MiB };
    await prune(root, limits, now, () => 100 * MiB);
    expect(listed(root, 'ops', 'engine')).toEqual([dayName(2) + '.jsonl']);
    expect(JSON.parse(readFileSync(join(root, 'logs', 'pressure.json'), 'utf8'))).toMatchObject({ removedLowShards: 1, freeBytes: 100 * MiB });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('keeps an installed version directory as the build instead of blanking it as a secret', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-build-'));
  try {
    const appended: string[] = [];
    const commit = 'ae413c879c834f06983ba7736dc2b9266f15e8d7';
    const digest = '9f3e674c64107ea227215950434a05068814809607c4405de52bbc7c1ace89b5';
    const diagnostics = createDiagnostics({ root, component: 'desktop', build: `${commit}-${digest}`, launchId: 'l', now: () => now,
      retention: retention(root, { free: () => 100 * 1024 * MiB, limits: {} }),
      append: async (_file, text) => { appended.push(text); } });
    diagnostics.note({ kind: 'process', segment: 'desktop', result: 'started' });
    await diagnostics.flush();
    const [line] = appended.join('').trim().split('\n').map(text => JSON.parse(text));
    expect(line.build).toBe('ae413c879c83-9f3e674c6410');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
