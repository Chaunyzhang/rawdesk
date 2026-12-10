import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  applyWalCheckpoint, planWalMaintenance, startWalMaintenance, type WalMaintenanceState,
} from '@rawdesk/sqlite-store/wal-maintenance';
import { checkpointWorld, openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { world } from '../task-2/letter.js';

const MiB = 1024 * 1024;
const moveBytes = 64 * MiB;
const alertBytes = 512 * MiB;
const quietMs = 30_000;

let dir: string;
let path: string;
let db: DatabaseSync;
let sequence = 0;
const walBytes = () => statSync(path + '-wal', { throwIfNoEntry: false })?.size ?? 0;
const rows = () => Number(db.prepare('SELECT count(*) AS n FROM current_rows').get()!.n);
const value = JSON.stringify({ text: 'x'.repeat(60_000) });

function commit(count: number) {
  const put = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,?)');
  db.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < count; i++) put.run('test.blob', String(++sequence), value, sequence);
  db.exec('COMMIT');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wal-maintenance-'));
  path = join(dir, 'world.sqlite');
  db = openWorldDatabase({ path, world, testSkipFullfsync: true });
  sequence = 0;
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

it('plans PASSIVE, idle TRUNCATE, and 512 MiB alerts without wall-clock waits', () => {
  let state: WalMaintenanceState = { seenAt: 0, unmoved: false, alerted: false };

  // Below 64 MiB with a fresh write: wait for quiet window.
  let plan = planWalMaintenance({ size: 10 * MiB, mtimeMs: 1_000 }, 1_000, state);
  expect(plan).toMatchObject({ action: 'none', alert: false });
  state = plan.state;

  // Past 64 MiB with a new write: run PASSIVE.
  plan = planWalMaintenance({ size: moveBytes, mtimeMs: 6_000 }, 6_000, state);
  expect(plan).toMatchObject({ action: 'passive', alert: false });
  // Moving every frame clears unmoved so checks 5s later with no new writes do not repeat PASSIVE.
  state = applyWalCheckpoint(plan.state, { busy: 0, log: 1000, checkpointed: 1000 });
  plan = planWalMaintenance({ size: moveBytes, mtimeMs: 6_000 }, 11_000, state);
  expect(plan).toMatchObject({ action: 'none', alert: false });

  // New write past 64 MiB where PASSIVE leaves frames behind keeps retrying PASSIVE until caught up.
  plan = planWalMaintenance({ size: moveBytes + MiB, mtimeMs: 16_000 }, 16_000, plan.state);
  expect(plan).toMatchObject({ action: 'passive', alert: false });
  state = applyWalCheckpoint(plan.state, { busy: 0, log: 1200, checkpointed: 900 });
  plan = planWalMaintenance({ size: moveBytes + MiB, mtimeMs: 16_000 }, 21_000, state);
  expect(plan).toMatchObject({ action: 'passive', alert: false });
  state = applyWalCheckpoint(plan.state, { busy: 0, log: 1200, checkpointed: 1200 });
  plan = planWalMaintenance({ size: moveBytes + MiB, mtimeMs: 16_000 }, 26_000, state);
  expect(plan).toMatchObject({ action: 'none', alert: false });

  // Reaching quietMs runs PASSIVE+TRUNCATE (not before quietMs).
  plan = planWalMaintenance({ size: moveBytes + MiB, mtimeMs: 16_000 }, 16_000 + quietMs - 1, plan.state);
  expect(plan).toMatchObject({ action: 'none', alert: false });
  plan = planWalMaintenance({ size: moveBytes + MiB, mtimeMs: 16_000 }, 16_000 + quietMs, plan.state);
  expect(plan).toMatchObject({ action: 'passive+truncate', alert: false });

  // Exact 512 MiB does not alert; crossing it alerts once until reset.
  plan = planWalMaintenance({ size: alertBytes, mtimeMs: 50_000 }, 50_000, plan.state);
  expect(plan).toMatchObject({ action: 'passive', alert: false });
  plan = planWalMaintenance({ size: alertBytes + 1, mtimeMs: 55_000 }, 55_000, plan.state);
  expect(plan).toMatchObject({ action: 'passive', alert: true });
  plan = planWalMaintenance({ size: alertBytes + MiB, mtimeMs: 60_000 }, 60_000, plan.state);
  expect(plan).toMatchObject({ action: 'passive', alert: false });

  // Truncating to 0 resets alert state before early return so crossing 512 MiB later alerts again.
  plan = planWalMaintenance({ size: 0, mtimeMs: 90_000 }, 90_000, plan.state);
  expect(plan).toMatchObject({ action: 'none', alert: false, state: { alerted: false } });
  plan = planWalMaintenance({ size: alertBytes + 1, mtimeMs: 95_000 }, 95_000, plan.state);
  expect(plan).toMatchObject({ action: 'passive', alert: true });
});

it('moves frames on PASSIVE without truncating, and waits for an active reader before TRUNCATE', () => {
  commit(5);
  const dbBefore = statSync(path).size;
  const walBefore = walBytes();
  expect(walBefore).toBeGreaterThan(0);

  const passive = checkpointWorld(path, 'PASSIVE', true);
  expect(Number(passive.log)).toBeGreaterThan(0);
  expect(Number(passive.checkpointed)).toBe(Number(passive.log));
  expect(statSync(path).size).toBeGreaterThan(dbBefore);
  expect(walBytes()).toBe(walBefore);
  expect(rows()).toBe(5);

  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    reader.exec('BEGIN');
    expect(Number(reader.prepare('SELECT count(*) AS n FROM current_rows').get()!.n)).toBe(5);
    commit(5);

    const blocked = checkpointWorld(path, 'TRUNCATE', true);
    expect(Number(blocked.busy)).toBe(1);
    expect(walBytes()).toBeGreaterThan(0);
    expect(Number(reader.prepare('SELECT count(*) AS n FROM current_rows').get()!.n)).toBe(5);

    reader.exec('COMMIT');
    const truncated = checkpointWorld(path, 'TRUNCATE', true);
    expect(Number(truncated.busy)).toBe(0);
    expect(walBytes()).toBe(0);
    expect(rows()).toBe(10);
  } finally { reader.close(); }
});

it('finishes close() in a thread that has nothing else keeping it alive', async () => {
  // The world writer closes it last on shutdown; an unref'd maintenance worker let such a thread exit before close() returned.
  const module = pathToFileURL(createRequire(import.meta.url).resolve('@rawdesk/sqlite-store/wal-maintenance')).href;
  const thread = new Worker(`(async () => {
    const { startWalMaintenance } = await import(${JSON.stringify(module)});
    const { parentPort, workerData } = require('node:worker_threads');
    await startWalMaintenance(workerData, { testSkipFullfsync: true }).close();
    parentPort.postMessage('closed');
  })();`, { eval: true, workerData: path });
  const messages: unknown[] = [];
  thread.on('message', message => messages.push(message));
  const [code] = await once(thread, 'exit');
  expect(code).toBe(0);
  expect(messages).toEqual(['closed']);
});

it('keeps its caller thread alive and returns normally from close() when the maintenance worker throws', async () => {
  const module = pathToFileURL(createRequire(import.meta.url).resolve('@rawdesk/sqlite-store/wal-maintenance')).href;
  const thread = new Worker(`(async () => {
    const { startWalMaintenance } = await import(${JSON.stringify(module)});
    const { parentPort, workerData } = require('node:worker_threads');
    let failed = () => {};
    const errorLogged = new Promise(resolve => { failed = resolve; });
    console.error = (...args) => {
      if (args[0] === 'WAL maintenance stopped') failed();
    };
    const keepAlive = setInterval(() => {}, 1000);
    const maintenance = startWalMaintenance(workerData, { testSkipFullfsync: true });
    await errorLogged;
    clearInterval(keepAlive);
    // Let any unhandledRejection from the error event fire before close() is called.
    await new Promise(resolve => setImmediate(resolve));
    await maintenance.close();
    parentPort.postMessage('closed');
  })();`, { eval: true, workerData: join(dir, 'bad\0world.sqlite') });
  const messages: unknown[] = [];
  thread.on('message', message => messages.push(message));
  const [code] = await once(thread, 'exit');
  expect(code).toBe(0);
  expect(messages).toEqual(['closed']);
});
