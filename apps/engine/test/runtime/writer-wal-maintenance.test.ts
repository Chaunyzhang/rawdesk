import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BroadcastChannel, MessageChannel } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { startWalMaintenance } from '@rawdesk/sqlite-store/wal-maintenance';
import { worldThreadClient } from '@rawdesk/sqlite-store/world-db';
import type { FinalReaders } from '../../src/runtime/final-reader.js';
import { serveWriterCommands, startWorldCommits } from '../../src/runtime/writer-commands.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { host, world } from '../support/world.js';

const dirs: string[] = [];
const activeWorkers = () => (process.report.getReport() as { workers?: unknown[] }).workers?.length ?? 0;

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

it('starts a WAL maintenance thread with startWorldCommits and exits it when serveWriterCommands closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'writer-wal-'));
  dirs.push(dir);
  const path = join(dir, 'world.sqlite');
  const options: Start = {
    endpoint: { instanceId: host.instanceId, instanceRoot: dir },
    launch: 'writer-wal-test',
    instance: host,
    previous: [],
    buildId: 'test',
    build: { buildId: 'test', artifactDigest: 'b'.repeat(64) },
  };
  const readers: FinalReaders = {
    finalReader: () => ({ request: async () => [] }) as never,
    worldReader: () => ({}) as never,
    async closeFinalReaders() { return []; },
  };
  const baselineWorkers = activeWorkers();
  const started = startWorldCommits(options, world, { path, world, initializeEmpty: true, testSkipFullfsync: true }, readers);
  const { port1, port2 } = new MessageChannel();
  const client = worldThreadClient(port2);
  try {
    serveWriterCommands(new Map(), () => undefined, {
      state: started.state,
      sockets: new Set(),
      pending: new Map(),
      collection: started.collection,
      committed: started.committed,
      db: started.db,
      walMaintenance: started.walMaintenance,
    }, port1);

    await vi.waitFor(() => expect(activeWorkers()).toBe(baselineWorkers + 1), { timeout: 3000, interval: 10 });
    await client.close();

    expect(activeWorkers()).toBe(baselineWorkers);
    expect(started.db.isOpen).toBe(false);
    expect(() => started.committed.postMessage(1)).toThrow();
  } finally {
    await started.walMaintenance.close();
    try { started.committed.close(); } catch {}
    if (started.db.isOpen) started.db.close();
    port1.close();
    port2.close();
  }
});

it('closes committed and db cleanly when the maintenance worker throws inside serveWriterCommands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'writer-wal-err-'));
  dirs.push(dir);
  let errorSeen = () => {};
  const logged = new Promise<void>(resolve => { errorSeen = resolve; });
  // With no log installed, the fault comes out as one allowlisted JSON line on stderr.
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    if (String(chunk).includes('"segment":"wal-maintenance"')) errorSeen();
    return true;
  });
  const maintenance = startWalMaintenance(join(dir, 'bad\0world.sqlite'), { testSkipFullfsync: true });
  const db = new DatabaseSync(':memory:');
  const committed = new BroadcastChannel(randomUUID());
  const { port1, port2 } = new MessageChannel();
  const client = worldThreadClient(port2);
  try {
    serveWriterCommands(new Map(), () => undefined, {
      state: { closing: false, active: true, relinquished: false },
      sockets: new Set(),
      pending: new Map(),
      collection: { async close() {} },
      committed,
      db,
      walMaintenance: maintenance,
    }, port1);

    await logged;
    await new Promise(resolve => setImmediate(resolve));
    await expect(client.close()).resolves.toBeUndefined();

    expect(db.isOpen).toBe(false);
    expect(() => committed.postMessage(1)).toThrow();
  } finally {
    spy.mockRestore();
    await maintenance.close();
    try { committed.close(); } catch {}
    if (db.isOpen) db.close();
    port1.close();
    port2.close();
  }
});
