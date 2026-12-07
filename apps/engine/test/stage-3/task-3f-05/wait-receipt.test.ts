import { expect, it, vi } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { waitHandlers } from '@rawdesk/command-runtime/wait-commands';
import { put } from '../../../src/execution/wake.js';
import { waitServices } from '../../../src/execution/world-commands.js';
import { releaseWaitRounds } from '../../../src/execution/wait-boundary.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { editor, owner, repo, world } from '../../stage-2/task-4/fixture.js';
import { header, running, scope } from '../../stage-2/task-11/fixture.js';

function terminalWait() {
  const f = running();
  const command = { protocolMajor: 1, method: 'wakeups.wait', commandId: 'register', target: editor,
    params: { waitId: 'deadline', condition: { kind: 'deadline', atMs: 110 }, scope } };
  expect(execute(f.writer, command, { ...owner, principal: 'role', subjectId: editor.roleId, sourceGeneration: f.round.occupancyGeneration },
    waitHandlers(waitServices(f.db, () => 100))['wakeups.wait']).status).toBe('applied');
  f.report({ kind: 'driver.terminal', header: header('end'), target: f.target, state: 'completed', sourceRef: 'end' });
  return f;
}

it('K195d a delayed retained observation cannot overwrite the original committed release', async () => {
  const f = terminalWait();
  const released = { disposition: 'released' as const, sourceRef: 'original-release',
    resume: { vendorSessionId: f.target.vendorSessionId, generation: f.target.vendorConnectionGeneration + 1, sourceTree: f.session.tree } };
  const first = Promise.withResolvers<{ disposition: 'retained' }>();
  const started = Promise.withResolvers<void>();
  const forget = vi.fn();
  const release = (read: () => Promise<typeof released | { disposition: 'retained' }>) =>
    releaseWaitRounds(f.db, worldCommit(f.writer, world, owner), { active: () => true, forget, release(target, session) {
      expect(target).toEqual(f.target);
      expect(session).toMatchObject(f.session);
      return read();
    } });
  const pending = release(() => { started.resolve(); return first.promise; });
  try {
    await Promise.race([started.promise, pending.then(() => { throw Error('Original wait did not reach the holder'); })]);
    await release(async () => released);
    const read = () => f.write(tx => tx.readRow({ domain: 'wakeups.finishRound', id: f.round.attemptId }));
    const settled = read();
    expect(settled?.value).toMatchObject(released);
    first.resolve({ disposition: 'retained' });
    await pending;
    expect(read()).toEqual(settled);
    expect(forget).toHaveBeenCalledTimes(1);
  } finally { first.resolve({ disposition: 'retained' }); await pending; }
});


it('K195d a late release cannot forget the retained tree after the owner’s next letter takes the seat', async () => {
  const f = terminalWait();
  const commit = worldCommit(f.writer, world, owner);
  const held = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const forget = vi.fn();
  const old = releaseWaitRounds(f.db, commit, { active: () => true, forget, async release(target, session) {
    expect(target).toEqual(f.target);
    started.resolve();
    await held.promise;
    return { disposition: 'released', sourceRef: 'prior-cut', resume: {
      vendorSessionId: target.vendorSessionId, generation: target.vendorConnectionGeneration + 1, sourceTree: session.tree } };
  } });
  try {
    await Promise.race([started.promise, old.then(() => { throw Error('Original wait never reached its holder'); })]);
    await releaseWaitRounds(f.db, commit, { active: () => true, forget, release: async () => ({ disposition: 'retained' }) });
    const ref = { domain: 'wakeups.finishRound', id: f.round.attemptId };
    const retained = f.write(tx => tx.readRow(ref));
    expect(retained?.value.disposition).toBe('retained');
    expect(f.post(scope, 'owner-takeover', repo, editor).status).toBe('received');
    const replacement = f.open(editor, scope, repo);
    expect(replacement.intent.messageIds).toEqual(['owner-takeover']);
    expect(replacement.round.attemptId).not.toBe(f.round.attemptId);
    expect(replacement.frame.tree).toEqual(f.frame.tree);
    held.resolve();
    await old;
    expect(f.write(tx => tx.readRow(ref))).toEqual(retained);
    expect(f.row('occupancy.current', editor.roleId)?.attemptId).toBe(replacement.round.attemptId);
    expect(forget).not.toHaveBeenCalled();
  } finally { held.resolve(); await old; }
});

it('K195d a version handoff registered during a release keeps control of the tree', async () => {
  const f = terminalWait();
  const ref = { domain: 'wakeups.finishRound', id: f.round.attemptId };
  const original = f.write(tx => tx.readRow(ref));
  const forget = vi.fn();
  const release = vi.fn(async () => {
    const placement = { domain: 'occupancy.placement', id: editor.roleId };
    f.write(tx => put(tx, placement, { ...tx.readRow(placement)?.value, sessionBoundaryId: 'handoff' }));
    return { disposition: 'released' as const, sourceRef: 'wait-release', resume: {
      vendorSessionId: f.target.vendorSessionId, generation: f.target.vendorConnectionGeneration + 1, sourceTree: f.session.tree } };
  });
  await releaseWaitRounds(f.db, worldCommit(f.writer, world, owner), { active: () => true, release, forget });
  expect(release).toHaveBeenCalledOnce();
  expect(f.write(tx => tx.readRow(ref))).toEqual(original);
  expect(forget).not.toHaveBeenCalled();
});
