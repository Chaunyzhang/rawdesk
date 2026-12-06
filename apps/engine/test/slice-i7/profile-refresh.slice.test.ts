import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BroadcastChannel, Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { readLegacyExecutionConfig, watchExecutionConfig } from '../../src/execution/account-config.js';

it('one writer refreshes the main and sibling caches by broadcast and writers exit on close', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i7-workers-'));
  const workers: Worker[] = [];
  const channel = new BroadcastChannel(root);
  const main = watchExecutionConfig(root, channel);
  try {
    const ready = await Promise.all([0, 1].map(() => {
      const worker = new Worker(new URL('./config-worker.mjs', import.meta.url), { workerData: root });
      workers.push(worker);
      return once(worker, 'message');
    }));
    expect(ready).toEqual([[undefined], [undefined]]);
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ executable: 'agent', configDir: 'config',
      model: 'updated', accountRef: 'local', accountConfigVersion: '1', driverVersion: 'sdk', currency: 'USD',
      estimatedMicros: 1, estimateSource: 'preset', windows: [] }));
    expect(readLegacyExecutionConfig(root)).toBeUndefined();
    const mainUpdate = once(channel, 'message');
    const writerUpdates = Promise.all(workers.map(w => once(w, 'message')));
    workers[0]!.postMessage('publish');
    await mainUpdate;
    expect(readLegacyExecutionConfig(root)?.model).toBe('updated');
    expect(await writerUpdates).toEqual([['updated'], ['updated']]);
    const exits = workers.map(w => once(w, 'exit'));
    for (const worker of workers) worker.postMessage('close');
    expect(await Promise.all(exits)).toEqual([[0], [0]]);
  } finally {
    main.close();
    await Promise.all(workers.map(w => w.terminate()));
    rmSync(root, { recursive: true, force: true });
  }
});
