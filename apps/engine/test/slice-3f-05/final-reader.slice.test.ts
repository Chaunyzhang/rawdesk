import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { platformLayout } from '@rawdesk/contracts/base';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { host, world } from '../stage-2/task-4/fixture.js';

it('reopens the original archive reader through the writer port after its worker exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-f05-reader-'));
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, buildId: 'b', launch: 'engine',
    previous: [], presets: '', build: { buildId: 'b', artifactDigest: '1'.repeat(64) } };
  const entry = new URL('../../target/src/main.js', import.meta.url);
  const path = platformLayout().worldDatabase(root, world.worldId);
  let worker: Worker | undefined;
  const readers = createFinalReaders(entry, undefined, data => worker = new Worker(entry, { workerData: data }));
  const proxy = createFinalReaders(entry, readers.worldReader(options, world.worldId).writerPort());
  try {
    mkdirSync(dirname(path), { recursive: true });
    openWorldDatabase({ path, world }).close();
    const reader = proxy.finalReader(options, world.worldId);
    expect(await reader.request({ kind: 'position' })).toEqual({ throughSequence: 0 });
    await worker!.terminate();
    expect(await reader.request({ kind: 'position' })).toEqual({ throughSequence: 0 });
  } finally {
    try { await proxy.closeFinalReaders(); await readers.closeFinalReaders(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});
