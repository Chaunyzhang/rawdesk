import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openPressureGroup as openWiredGroup } from './pressure-assembly.mjs';

export async function openPressureGroup(size, options) {
  const group = await openWiredGroup(size, options);
  return { ...group, async holdConsumers() {
    const pids = [group.enginePid, ...group.trees.flatMap(t => [group.peer(t).pid, t.identity.proxy.pid, t.identity.agent.pid])];
    options.progress('blocked tree ' + group.trees[0].identity.tree.launchId + ' participants ' + pids.join(','));
    // A blocked group cannot emit its own heartbeat, handle SIGTERM, or run finally.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 90000);
    throw Error('The independent watchdog did not terminate the blocked worker');
  } };
}

if (import.meta.main) {
  const { supervisePressureGroup } = await import('../../../target/test/stage-2/pressure-matrix.js');
  await assert.rejects(supervisePressureGroup(fileURLToPath(import.meta.url), { trees: 2, hotPercent: 50 }, 10000), error => {
    const match = /blocked tree [\w-]+ participants ([\d,]+) exit SIGKILL/.exec(error.message);
    assert.ok(match, error.message);
    for (const pid of new Set(match[1].split(',').map(Number))) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    return true;
  });
}
