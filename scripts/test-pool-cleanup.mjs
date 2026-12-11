import { afterAll } from 'vitest';

const workerCleanupsKey = Symbol.for('rawdesk.testWorkerCleanups');
const poolCleanupsKey = Symbol.for('rawdesk.testPoolCleanups');

afterAll(async () => {
  const g = globalThis;
  for (const key of [workerCleanupsKey, poolCleanupsKey]) {
    const cleanups = g[key];
    if (!cleanups) continue;
    for (const cleanup of [...cleanups]) {
      await cleanup();
    }
  }
});
