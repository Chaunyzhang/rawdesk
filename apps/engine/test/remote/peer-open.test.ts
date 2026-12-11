import { afterAll, expect, it } from 'vitest';
import type { PeerExecutionPort } from '../../src/execution/peer-placement.js';
import { editor } from '../support/world.js';
import { drainPlacementPool, setup } from '../handoff/peer-placement-fixture.js';

afterAll(() => { drainPlacementPool(); });

it('a late timeout on one original lookup cannot retract another lookup’s accepted launch', async () => {
  const f = setup();
  expect(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 })).toMatchObject({ status: 'applied' });
  f.post(editor, 'original');
  f.behavior.drop = true;
  await f.wake(editor);
  const { launch } = f.frames[0]!;
  const { attemptId } = launch.permit.binding.round;
  const lookup = f.deps.peer.lookup.bind(f.deps.peer);
  const entered = Promise.withResolvers<void>();
  const lost = Promise.withResolvers<void>();
  const calls: string[] = [];
  f.deps.peer.lookup = async (...args: Parameters<PeerExecutionPort['lookup']>) => {
    const reply = await lookup(...args);
    calls.push(args[1].header.requestId);
    if (calls.length === 1) {
      entered.resolve();
      await lost.promise;
      throw Error('Original lookup connection closed');
    }
    return reply;
  };
  const earlier = f.wake(editor);
  try {
    await Promise.race([entered.promise, earlier.then(() => { throw Error('Original lookup never reached the executor'); })]);
    await f.wake(editor);
    const admission = f.row('execution.peerAdmission', attemptId);
    expect(admission).toMatchObject({ requestId: launch.header.requestId, link: { connectionGeneration: 1 } });
    lost.resolve();
    await earlier;
    expect(f.row('execution.peerAdmission', attemptId)).toEqual(admission);
    expect(f.row('occupancy.attempt', attemptId).state).toBe('starting');
    expect(f.row('budget.reservation', launch.permit.intentId).state).toBe('reserved');
    expect(f.frames).toHaveLength(1);
    expect(calls).toEqual([launch.header.requestId, launch.header.requestId]);
  } finally { lost.resolve(); await earlier; }
});
