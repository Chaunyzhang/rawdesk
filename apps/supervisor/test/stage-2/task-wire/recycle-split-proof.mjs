import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { connectLocal } from '@rawdesk/device-transport/local';
import { openPressureGroup } from './pressure-assembly.mjs';

async function wait(read, label) {
  const end = Date.now() + 60000;
  do { if (await read()) return; await delay(50); } while (Date.now() < end);
  throw Error(label);
}
function gone(pid) {
  try { process.kill(pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}
const group = await openPressureGroup({ trees: 4, hotPercent: 25 }, { recycleProbe: true });
const pids = () => group.trees.map(t => group.peer(t).pid);
const seen = new Set(group.trees.flatMap(t => [t.identity.agent.pid, t.identity.proxy.pid]));
try {
  const original = pids()[0];
  seen.add(original);
  assert.equal(new Set(pids()).size, 1);
  group.registerWaitingTree();
  const client = await connectLocal(group.endpoint);
  assert.equal((await client.command(await group.rejection())).status, 'applied');
  await group.verifyDecision();
  process.kill(original, 'SIGWINCH');
  await wait(() => pids().every(pid => pid !== original), 'first transfer stalled');
  await wait(() => gone(original), 'original host alive');
  const first = pids()[0];
  seen.add(first);
  assert.equal(new Set(pids()).size, 1);
  process.kill(first, 'SIGWINCH');
  await wait(() => pids().every(pid => pid !== first), 'second transfer stalled');
  await wait(() => gone(first), 'first replacement alive');
  const split = pids(), targets = new Set(split);
  for (const id of targets) seen.add(id);
  assert.deepEqual([...targets].map(id => split.filter(x => x === id).length), [2, 2]);
  await Promise.all(group.trees.map(async tree => {
    const { identity } = await group.sample(tree);
    assert.deepEqual(identity.proxy, tree.identity.proxy);
    assert.deepEqual(identity.agent, tree.identity.agent);
    assert.deepEqual(identity.activeRound, tree.identity.activeRound);
    assert.equal(group.peer(tree).checkpoint.host.generation, 3);
  }));
  console.log('RSS handoffs, 4 original active rounds', { original, first, split, generations: 3 });
} finally { await group.close(); }
for (const id of seen) assert.ok(gone(id), 'still alive: ' + id);
