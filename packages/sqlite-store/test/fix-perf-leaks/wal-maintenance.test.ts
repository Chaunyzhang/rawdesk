import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startWalMaintenance, walMoveBytes } from '@rawdesk/sqlite-store/wal-maintenance';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { world } from '../task-2/letter.js';

// The world writer keeps wal_autocheckpoint=0; before this maintenance nothing shrank the WAL
// (a dev world reached a 4 KiB database beside a 301 MB WAL after 1.5 days).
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

it('moves a WAL past 64 MiB while the writer keeps committing, and truncates it once the world is quiet', async () => {
  const maintenance = startWalMaintenance(path, { checkMs: 50, quietMs: 400 });
  try {
    // Steady small commits, never quiet for 400 ms, until the frames have moved into the database.
    const deadline = Date.now() + 15_000;
    while (statSync(path).size < walMoveBytes / 2) {
      expect(Date.now()).toBeLessThan(deadline);
      commit(20);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    // Moved by PASSIVE while the writer kept committing: the WAL was not truncated.
    expect(walBytes()).toBeGreaterThanOrEqual(walMoveBytes);
    await vi.waitFor(() => expect(walBytes()).toBe(0), { timeout: 5000, interval: 50 });
    expect(rows()).toBe(sequence);
  } finally { await maintenance.close(); }
}, 30_000);

it('finishes close() in a thread that has nothing else keeping it alive', async () => {
  // The world writer closes it last on shutdown; an unref'd maintenance worker let such a thread exit before close() returned.
  const module = pathToFileURL(createRequire(import.meta.url).resolve('@rawdesk/sqlite-store/wal-maintenance')).href;
  const thread = new Worker(`(async () => {
    const { startWalMaintenance } = await import(${JSON.stringify(module)});
    const { parentPort, workerData } = require('node:worker_threads');
    await startWalMaintenance(workerData).close();
    parentPort.postMessage('closed');
  })();`, { eval: true, workerData: path });
  const messages: unknown[] = [];
  thread.on('message', message => messages.push(message));
  await once(thread, 'exit');
  expect(messages).toEqual(['closed']);
});

it('waits for a reader on an older snapshot before truncating', async () => {
  commit(5);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    reader.exec('BEGIN');
    expect(Number(reader.prepare('SELECT count(*) AS n FROM current_rows').get()!.n)).toBe(5);
    commit(5);
    const maintenance = startWalMaintenance(path, { checkMs: 50, quietMs: 200 });
    try {
      await new Promise(resolve => setTimeout(resolve, 800));
      expect(walBytes()).toBeGreaterThan(0);
      expect(Number(reader.prepare('SELECT count(*) AS n FROM current_rows').get()!.n)).toBe(5);
      reader.exec('COMMIT');
      await vi.waitFor(() => expect(walBytes()).toBe(0), { timeout: 5000, interval: 50 });
      expect(rows()).toBe(10);
    } finally { await maintenance.close(); }
  } finally { reader.close(); }
}, 30_000);
