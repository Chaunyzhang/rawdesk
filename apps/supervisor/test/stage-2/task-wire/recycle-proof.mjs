import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectLocal } from '@rawdesk/device-transport/local';
import { openPressureGroup } from './pressure-assembly.mjs';

async function until(test, label) {
  const end = Date.now() + 45000;
  while (Date.now() < end) { const value = await test(); if (value) return value; await delay(50); }
  throw Error('Timed out: ' + label);
}
function gone(pid) {
  try { process.kill(pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}
const group = await openPressureGroup({ trees: 2, hotPercent: 50 }, { recycleProbe: true });
const progress = () => process.send?.('recycle-progress');
try {
  const [waiting, free] = group.trees;
  const original = group.peer(free).pid;
  assert.equal(group.peer(waiting).pid, original);
  const reject = await group.rejection();
  await group.holdConsumers();
  const siblingReleased = group.waitForRecycledPeer(free, original);
  progress();
  process.kill(original, 'SIGWINCH');
  const replacement = await siblingReleased;
  progress();
  assert.notEqual(replacement, original);
  assert.equal(group.peer(waiting).pid, original);
  group.registerWaitingTree();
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
  progress();
  await until(() => group.peer(waiting).pid === group.peer(free).pid, 'all safe points reached');
  await group.resumeConsumers();
  for (const tree of group.trees) {
    const current = await group.sample(tree);
    assert.deepEqual(current.identity.proxy, tree.identity.proxy);
    assert.deepEqual(current.identity.agent, tree.identity.agent);
    assert.deepEqual(current.identity.activeRound, tree.identity.activeRound);
    assert.equal(group.peer(tree).checkpoint.host.generation, 2);
  }
  await until(() => { try { process.kill(original, 0); } catch (e) { if (e.code === 'ESRCH') return true; throw e; } }, 'old host exited');
  progress();
  const stopped = await group.stopOriginalChild(free);
  assert.ok(['requested', 'stopped'].includes(stopped.result.state), JSON.stringify(stopped.result));
  assert.equal(stopped.result.impact, 'childOnly');
  const observed = JSON.parse(await readFile(join(free.workspace, 'child-stopped'), 'utf8'));
  assert.equal(observed.pid, free.identity.agent.pid);
  assert.deepEqual(observed.request, { subtype: 'stop_task', task_id: 'child-before-recycle' });
  assert.ok(observed.request_id);
  console.log('original child stop', { originalHost: original, replacement, cli: observed.pid,
    request: observed.request, requestId: observed.request_id, state: stopped.result.state });
  const load = await group.finishLoad();
  assert.deepEqual(load.processes.filter(p => p.process === 'driverHost').map(p => p.pid).sort(), [original, replacement].sort());
  await Promise.all(group.trees.map(async tree => {
    const first = group.peer(tree).checkpoint;
    const oldPrompt = await readFile(join(tree.workspace, 'vendor-inputs'), 'utf8');
    for (const prompt of new Set([first.active.promptId, ...first.active.interventionMail.batches.map(input => input.promptId), oldPrompt]))
      await writeFile(join(tree.workspace, 'finish-' + prompt), '');
    await until(() => group.terminal(tree.identity.activeRound), 'original terminal committed');
    progress();
    if (tree === free) group.migratedReports(tree.identity.activeRound, first.host.driverLaunchId, stopped.result.subagentId);
    await group.nextRound(tree);
    const next = await until(async () => {
      assert.ifError(group.roundFailure(tree.identity.activeRound.role.roleId));
      const prompt = await readFile(join(tree.workspace, 'vendor-inputs'), 'utf8');
      const opened = group.peer(tree).checkpoint.admission?.opened;
      return prompt && prompt !== oldPrompt && opened?.target.round.attemptId !== tree.identity.activeRound.attemptId && opened;
    }, 'new round on original CLI');
    progress();
    assert.notEqual(next.target.round.attemptId, tree.identity.activeRound.attemptId);
    assert.equal(next.target.round.sessionId, tree.identity.activeRound.sessionId);
    assert.equal(next.target.vendorSessionId, first.vendorSessionId);
    assert.deepEqual(next.session.tree, tree.identity.tree);
    assert.equal(next.session.driverLaunchId, first.host.driverLaunchId);
    assert.notEqual(next.session.driverLaunchId, first.admission.opened.session.driverLaunchId);
    const live = (await group.sample(tree)).identity;
    assert.deepEqual(live.activeRound, next.target.round);
    assert.deepEqual(live.agent, tree.identity.agent);
    assert.deepEqual(live.proxy, tree.identity.proxy);
    await writeFile(join(tree.workspace, 'finish-' + await readFile(join(tree.workspace, 'vendor-inputs'), 'utf8')), '');
    await until(() => group.terminal(next.target.round), 'next terminal committed');
    await group.release(tree);
    for (const {pid} of [tree.identity.proxy, tree.identity.agent]) await until(() => gone(pid), 'original native process released');
    progress();
  }));
  await until(() => gone(replacement), 'last shared slot released');
} catch (error) { console.error('Recycle regression', error); throw error; } finally { await group.close(); }
