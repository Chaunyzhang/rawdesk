import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { openPressureGroup } from './pressure-assembly.mjs';

const group = await openPressureGroup({ trees: 2, hotPercent: 50 }, { recycleProbe: true });
const [waiting, free] = group.trees;
const original = group.peer(free).pid;
let replacement;
try {
  await group.rejection();
  group.registerWaitingTree();
  await group.holdConsumers();
  process.kill(original, 'SIGWINCH');
  const limit = Date.now() + 30000;
  while (group.peer(free).pid === original) {
    assert.ok(Date.now() < limit, 'sibling did not reach its safe point');
    await delay(50);
  }
  replacement = group.peer(free).pid;
  assert.equal(group.peer(waiting).pid, original);
  // Simulate a matrix failure with the approval and the other migration pending.
} finally { await group.close(); }
for (const pid of [original, replacement, ...group.trees.flatMap(t => [t.identity.proxy.pid, t.identity.agent.pid])])
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
