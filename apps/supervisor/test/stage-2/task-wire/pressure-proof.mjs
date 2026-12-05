import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { measurePressureGroup, checkStopped } from '../../../target/test/stage-2/pressure-matrix.js';
import { openPressureGroup } from './pressure-assembly.mjs';

const quota = 4 * 1024 ** 2;
let oldPid, newPid;
const phases = [];
await measurePressureGroup({ trees: 2, hotPercent: 50 }, async size => {
  const group = await openPressureGroup(size, { recycleProbe: true, treeUnconfirmedBytes: quota });
  const [hot, sibling] = group.trees;
  oldPid = group.peer(hot).pid;
  assert.equal(group.peer(sibling).pid, oldPid);
  return { ...group, async sample(tree) {
    const sample = await group.sample(tree);
    if (!newPid && tree === hot && checkStopped(sample, hot, quota)) {
      const messageId = await group.nextRound(hot);
      const deadline = Date.now() + 20000;
      for (;;) {
        const prompt = await readFile(join(hot.workspace, 'vendor-inputs'), 'utf8');
        const batches = group.peer(hot).checkpoint.active.interventionMail?.batches ?? [];
        if (batches.some(batch => batch.promptId === prompt && batch.messageIds.includes(messageId))) break;
        assert.ok(Date.now() < deadline, 'original CLI did not receive the live mail while the archive ACK was held');
        await delay(50);
      }
      process.kill(oldPid, 'SIGWINCH');
      while (group.peer(sibling).pid === oldPid) {
        assert.ok(Date.now() < deadline, 'sibling failed to move with original callback pending');
        await delay(50);
      }
      newPid = group.peer(sibling).pid;
      assert.equal(group.peer(hot).pid, oldPid);
      group.registerWaitingTree();
    }
    return sample;
  }, async finishLoad() {
    const deadline = Date.now() + 30000;
    while (group.peer(hot).pid !== newPid) {
      assert.ok(Date.now() < deadline, 'original hot tree failed to finish its handoff after the decision and replay');
      await delay(50);
    }
    const live = (await group.sample(hot)).identity;
    assert.deepEqual(live.agent, hot.identity.agent);
    assert.deepEqual(live.proxy, hot.identity.proxy);
    assert.deepEqual(live.activeRound, hot.identity.activeRound);
    console.log('recycled', oldPid, newPid, live.tree.launchId);
    return group.finishLoad();
  } };
}, record => {
  phases.push(record.kind);
  if (record.kind === 'measurementFailure') console.error(record.error);
  if (['held', 'resumed'].includes(record.kind)) {
    const { identity, boundary } = record.sample;
    if (record.kind === 'held') {
      assert.equal(boundary.positions.find(p => p.consumer === 'archive').contiguousThrough, 0);
      assert.ok(boundary.positions.find(p => p.consumer === 'engine').contiguousThrough > 0);
    }
    console.log(record.kind, identity.agent.pid, identity.proxy.pid, identity.unconfirmedBytes, boundary.pipeWait, boundary.positions);
  }
  if (record.kind === 'summary') {
    assert.equal(record.timeouts, 0);
    assert.equal(record.local.samples, 2);
    assert.equal(record.approval.samples, 1);
    console.log('summary', record.local, record.commit, record.approval, record.backupOverlap);
  }
}, 30000, quota);
assert.ok(newPid && newPid !== oldPid);
assert.ok(['stopped', 'held', 'resumed', 'summary'].every(phase => phases.includes(phase)));
