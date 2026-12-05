import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openPressureGroup } from './pressure-assembly.mjs';

let first;
const registering = Promise.withResolvers(), resume = Promise.withResolvers();
const group = await openPressureGroup({ trees: 2, hotPercent: 50 }, {
  recycleProbe: true,
  beforeRegisterHost(pid) {
    if (first === undefined) { first = pid; return; }
    registering.resolve(pid);
    return resume.promise;
  },
});
const [waiting, free] = group.trees;
const original = group.peer(free).pid;
let replacement;
try {
  await group.rejection();
  group.registerWaitingTree();
  await group.holdConsumers();
  process.kill(original, 'SIGWINCH');
  const limit = Date.now() + 30000;
  let timer;
  try {
    replacement = await Promise.race([registering.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('replacement did not start registering')), 30000);
    })]);
  } finally { clearTimeout(timer); }
  while (!existsSync(join(group.endpoint.instanceRoot, 'sampling-' + replacement))) {
    assert.ok(Date.now() < limit, 'replacement did not start sampling');
    await delay(25);
  }
  const load = group.finishLoad();
  assert.ok(!existsSync(join(group.endpoint.instanceRoot, 'sample-active')));
  resume.resolve();
  const { processes } = await load;
  assert.ok(processes.some(p => p.process === 'driverHost' && p.pid === replacement));
  while (group.peer(free).pid === original) {
    assert.ok(Date.now() < limit, 'sibling did not reach its safe point');
    await delay(50);
  }
  assert.equal(group.peer(free).pid, replacement);
  assert.equal(group.peer(waiting).pid, original);
  // Simulate a matrix failure with the approval and the other migration pending.
} finally { resume.resolve(); await group.close(); }
for (const pid of [original, replacement, ...group.trees.flatMap(t => [t.identity.proxy.pid, t.identity.agent.pid])])
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
