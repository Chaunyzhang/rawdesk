import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MessageChannel } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import { startWorldThread } from '@rawdesk/sqlite-store/world-db';
import { firstWorldThreads } from '../../src/runtime/world-threads.js';
import { writerGauges } from '../../src/runtime/writer-metrics.js';

it('reads each page counter once per sample and reuses the prepared statements', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const read = db.prepare.bind(db);
    const keys: string[] = [];
    const compile = vi.spyOn(db, 'prepare').mockImplementation(sql => {
      const statement = read(sql);
      const get = statement.get.bind(statement);
      vi.spyOn(statement, 'get').mockImplementation(() => { keys.push(sql); return get(); });
      return statement;
    });
    let closing = false;
    const gauges = writerGauges(db, () => closing);
    expect(gauges.db()).toEqual({ pages: 0, freelistPages: 0, allocatedBytes: 0, freeBytes: 0 });
    db.exec('CREATE TABLE foo (id INTEGER); INSERT INTO foo VALUES(1); DROP TABLE foo');
    const size = Number(read('PRAGMA page_size').get()!.page_size);
    expect(gauges.db()).toEqual({ pages: 2, freelistPages: 1, allocatedBytes: size * 2, freeBytes: size });
    closing = true;
    expect(gauges.db()).toBeUndefined();
    expect(gauges.backlog()).toBeUndefined();
    const one = ['PRAGMA page_size', 'PRAGMA page_count', 'PRAGMA freelist_count'];
    expect(keys).toEqual([...one, ...one]);
    expect(compile).toHaveBeenCalledTimes(3);
  } finally { db.close(); }
});

it('skips unchanged large mail queues and recovers exact ages after local, external and rolled back SQL writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-gauges-'));
  const file = join(root, 'queue.sqlite');
  const db = new DatabaseSync(file);
  const peer = new DatabaseSync(file);
  try {
    let reads = 0;
    db.function('count_read', id => { reads++; return id; });
    db.exec(`CREATE TABLE rows (id TEXT, domain TEXT, value_json TEXT);
      CREATE VIEW current_rows AS SELECT count_read(id) AS id, domain, value_json FROM rows;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<300)
      INSERT INTO rows SELECT i, 'wakeups.mail', '{"status":"pending"}' FROM n`);
    let now = 10;
    const { backlog } = writerGauges(db, () => false, () => now);
    expect(backlog()).toEqual({ pendingMail: 300, oldestMailAgeMs: 0 });
    now += 40;
    expect(backlog()).toEqual({ pendingMail: 300, oldestMailAgeMs: 40 });
    const before = reads;
    now += 30;
    expect(backlog()).toEqual({ pendingMail: 300, oldestMailAgeMs: 70 });
    expect(reads).toBe(before);
    db.exec("BEGIN; DELETE FROM rows; ROLLBACK");
    expect(backlog()).toEqual({ pendingMail: 300, oldestMailAgeMs: 70 });
    db.exec("UPDATE rows SET id='new/'||id");
    expect(backlog()).toEqual({ pendingMail: 300, oldestMailAgeMs: 0 });
    now += 50;
    peer.exec("UPDATE rows SET id='other/'||id");
    expect(backlog()).toEqual({ pendingMail: 300, oldestMailAgeMs: 0 });
    now += 20;
    db.exec(`UPDATE rows SET value_json='{"status":"done"}' WHERE id<>'other/new/2'`);
    expect(backlog()).toEqual({ pendingMail: 1, oldestMailAgeMs: 20 });
    db.exec('DELETE FROM rows');
    expect(backlog()).toEqual({ pendingMail: 0, oldestMailAgeMs: 0 });
  } finally { peer.close(); db.close(); rmSync(root, { recursive: true, force: true }); }
});

it.each([false, true])('transfers separate reader and metric ports to a writer (prewarmed: %s)', async prewarm => {
  const entry = new URL('data:text/javascript,' + encodeURIComponent(`
    import { once } from 'node:events';
    import { workerData, parentPort } from 'node:worker_threads';
    const binding = workerData.worldBinding;
    const options = binding ? (await once(binding, 'message'))[0] : workerData;
    binding?.close();
    options.readerPort.postMessage('read');
    options.samplePort.postMessage('sample');
    parentPort.once('message', () => {
      options.readerPort.close();
      options.samplePort.close();
      parentPort.close();
    });
  `));
  const first = firstWorldThreads(entry);
  if (prewarm) first.prewarm();
  const reader = new MessageChannel();
  const samples = new MessageChannel();
  const world = { deviceId: 'dev', instanceId: 'instance', worldId: 'world' };
  const client = startWorldThread(entry, { world, path: ':memory:', readerPort: reader.port2, samplePort: samples.port2 }, first.take);
  try {
    const results = await Promise.all([once(reader.port1, 'message'), once(samples.port1, 'message')]);
    expect(results).toEqual([['read'], ['sample']]);
  } finally {
    await Promise.all([first.close(), client.close()]);
    reader.port1.close();
    samples.port1.close();
  }
});
