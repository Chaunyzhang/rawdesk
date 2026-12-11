import { afterAll } from 'vitest';

const poolCleanupsKey = Symbol.for('rawdesk.testPoolCleanups');

afterAll(async () => {
  const cleanups = globalThis[poolCleanupsKey];
  if (!cleanups) return;
  for (const cleanup of [...cleanups]) {
    await cleanup();
  }
});
