import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectLocal } from '@rawdesk/device-transport/local';
import { openPressureGroup } from './pressure-assembly.mjs';

async function until(test, label) {
  const end = Date.now() + 45000;
  while (Date.now() < end) { const value = await test(); if (value) return value; await delay(50); }
  throw Error('Timed out: ' + label);
}
const group = await openPressureGroup({ trees: 2, hotPercent: 50 }, { recycleProbe: true });
try {
  const [waiting, free] = group.trees;
  const original = group.peer(free).pid;
  assert.equal(group.peer(waiting).pid, original);
  const reject = await group.rejection();
  process.kill(original, 'SIGWINCH');
  await until(() => group.peer(free).pid !== original, 'sibling released independently');
  assert.equal(group.peer(waiting).pid, original);
  const client = await connectLocal(group.endpoint);
  const receipt = await client.command(reject);
  assert.equal(receipt.status, 'applied');
  const response = await until(async () => {
    try { return JSON.parse((await readFile(join(waiting.workspace, 'pressure-decisions'), 'utf8')).trim()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }, 'original CLI received original denied hook');
  assert.equal(response.response.request_id, 'pressure-card');
  assert.equal(response.pid, waiting.identity.agent.pid);
  assert.equal(response.response.response.hookSpecificOutput.permissionDecision, 'deny');
  await until(() => group.peer(waiting).pid === group.peer(free).pid, 'all safe points reached');
  for (const tree of group.trees) {
    const current = await group.sample(tree);
    assert.deepEqual(current.identity.proxy, tree.identity.proxy);
    assert.deepEqual(current.identity.agent, tree.identity.agent);
    assert.deepEqual(current.identity.activeRound, tree.identity.activeRound);
    assert.equal(group.peer(tree).checkpoint.host.generation, 2);
  }
  await until(() => { try { process.kill(original, 0); } catch (e) { if (e.code === 'ESRCH') return true; throw e; } }, 'old host exited');
} catch (error) { console.error('Recycle regression', error); throw error; } finally { await group.close(); }
