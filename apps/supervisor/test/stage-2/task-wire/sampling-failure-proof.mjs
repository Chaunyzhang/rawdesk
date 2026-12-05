import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectLocal } from '@rawdesk/device-transport/local';
import { measurePressureGroup } from '../../../target/test/stage-2/pressure-matrix.js';
import { openPressureGroup } from './pressure-assembly.mjs';

const quota = 4 * 1024 ** 2;
const primary = Error('sampler lost its engine');
const secondary = Error('secondary teardown failure');
const records = [];
const reading = Promise.withResolvers();
let interrupted = false;
let participants;
await assert.rejects(measurePressureGroup({ trees: 2, hotPercent: 100 }, async size => {
  const group = await openPressureGroup(size, { treeUnconfirmedBytes: quota });
  participants = [group.enginePid, ...group.trees.flatMap(t => [group.peer(t).pid, t.identity.proxy.pid, t.identity.agent.pid])];
  return { ...group, async sample(tree, signal) {
    if (tree !== group.trees[0]) reading.resolve();
    assert.equal(await readFile(join(tree.workspace, 'start-pressure'), 'utf8'), String(quota));
    if (tree === group.trees[0]) {
      await reading.promise;
      const client = await connectLocal(group.endpoint);
      assert.equal((await client.command(await group.rejection())).status, 'applied');
      await group.verifyDecision();
      process.kill(group.enginePid, 'SIGKILL');
      const end = Date.now() + 5000;
      for (;;) {
        try { process.kill(group.enginePid, 0); } catch (error) { if (error.code === 'ESRCH') break; throw error; }
        assert.ok(Date.now() < end, 'engine did not exit');
        await delay(25);
      }
      throw primary;
    }
    try { await delay(10000, undefined, { signal }); }
    finally { interrupted = signal.aborted; }
    return group.sample(tree, signal);
  }, async close() {
    await group.close();
    throw secondary;
  } };
}, record => records.push(record), 30000, quota), error => error === primary);
assert.ok(interrupted, 'the other hot tree must leave its pending read before teardown');
assert.ok(records.some(r => r.kind === 'teardownFailure' && r.error === String(secondary)));
for (const pid of new Set(participants)) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
