import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { platformLayout } from '@rawdesk/contracts/base';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { applyFinalCollection, committedMail } from '../../src/memory/consume-final.js';
import { editor, fixture, global, host, office, world } from '../stage-2/task-4/fixture.js';

it('reopens the original archive reader through the writer port after its worker exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-f05-reader-'));
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, buildId: 'b', launch: 'engine',
    previous: [], presets: '', build: { buildId: 'b', artifactDigest: '1'.repeat(64) } };
  const entry = new URL('../../target/src/main.js', import.meta.url);
  const path = platformLayout().worldDatabase(root, world.worldId);
  const workers: Worker[] = [];
  const readers = createFinalReaders(entry, undefined, data => {
    const worker = new Worker(entry, { workerData: data });
    workers.push(worker);
    return worker;
  });
  const proxy = createFinalReaders(entry, readers.worldReader(options, world.worldId).writerPort());
  try {
    mkdirSync(dirname(path), { recursive: true });
    const f = fixture(openWorldDatabase({ path, world }));
    let sequence: number;
    try {
      const receipt = f.post(global, 'original-letter', office, editor);
      if ('error' in receipt) throw receipt.error;
      sequence = receipt.commitSequence;
      const original = committedMail(f.db, 'original-letter', sequence, { ...global, role: editor, occurredAtMs: 100 });
      f.write(tx => applyFinalCollection(tx, { after: 0, sequence, entries: [original] }));
    } finally { f.db.close(); }
    const reader = proxy.finalReader(options, world.worldId);
    const readArchive = async () => {
      expect(await reader.request({ kind: 'position' })).toEqual({ throughSequence: sequence });
      expect(await reader.request({ kind: 'snapshot', query: { domains: ['memory.original'] } })).toMatchObject({
        rows: [{ row: { value: { sourceId: 'original-letter', body: 'original-letter' } } }],
      });
    };
    await readArchive();
    await workers[0]!.terminate();
    await readArchive();
    expect(workers).toHaveLength(2);
    const closing = readers.closeFinalReaders();
    await expect(reader.request({ kind: 'position' })).rejects.toThrow();
    await closing;
    await expect(reader.request({ kind: 'position' })).rejects.toThrow();
    expect(workers.map(worker => worker.threadId)).toEqual([-1, -1]);
  } finally {
    try { await proxy.closeFinalReaders(); await readers.closeFinalReaders(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});
