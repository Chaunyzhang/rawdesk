import { BroadcastChannel } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { markUnconfirmed } from '../../../src/execution/dispatch.js';
import { roundWriterActions } from '../../../src/execution/reconnect-actions.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { owner, world } from '../../stage-2/task-4/fixture.js';
import { running } from '../../stage-2/task-11/fixture.js';

it('K056 K300c a delayed host exit leaves an explicitly abandoned original settled', async () => {
  const f = running();
  const { permit } = f.frame;
  const committed = new BroadcastChannel(f.round.attemptId);
  const deps = { db: f.db, commit: worldCommit(f.writer, world, owner), identity: { world, engineLaunchId: 'replacement' },
    committed, liveControls: new Map(), schedule() {} };
  const actions = roundWriterActions(deps as Parameters<typeof roundWriterActions>[0]);
  const { rounds } = await actions.reconnectRounds!(undefined) as { rounds: { id: string; observation: unknown }[] };
  const observation = rounds.find(entry => entry.id === f.round.attemptId)!.observation;
  const exit = () => actions.markUnconfirmed!({ observation, reason: 'Original host exited' });
  const read = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id }));
  try {
    await exit();
    expect(f.check(permit.intentId)).toMatchObject({ result: { state: 'unknown' } });
    expect(f.check(permit.intentId, 'abandon')).toMatchObject({ result: { state: 'abandoned' } });
    const attempt = read('occupancy.attempt', f.round.attemptId);
    const reserve = read('budget.reservation', permit.intentId);
    const noticeId = JSON.stringify(['execution.invalidReport', f.round.attemptId]);
    const notice = read('owner-inbox.item', noticeId);
    expect(attempt?.value.state).toBe('terminated');
    expect(reserve?.value.state).toBe('settled');
    // Boss 2026-12-09: a local round whose result went unrecorded raises no card; the role's Agent takes it over.
    expect(notice).toBeUndefined();
    await exit();
    expect(read('occupancy.attempt', f.round.attemptId)).toEqual(attempt);
    expect(read('budget.reservation', permit.intentId)).toEqual(reserve);
    expect(read('owner-inbox.item', noticeId)).toEqual(notice);
  } finally { committed.close(); }
});

it('K300c the original dispatch disconnect after abandonment leaves the round and its notice settled', () => {
  const f = running();
  const disconnected = () => f.write(tx => markUnconfirmed(tx, { attemptId: f.round.attemptId, reason: 'Dispatch socket closed' }));
  disconnected();
  expect(f.check(f.frame.permit.intentId, 'abandon')).toMatchObject({ result: { state: 'abandoned' } });
  const original = () => f.write(tx => [
    tx.readRow({ domain: 'occupancy.attempt', id: f.round.attemptId }),
    tx.readRow({ domain: 'budget.reservation', id: f.frame.permit.intentId }),
    tx.readRow({ domain: 'owner-inbox.item', id: JSON.stringify(['execution.invalidReport', f.round.attemptId]) }),
  ]);
  const settled = original();
  // Boss 2026-12-09: no card for a local round whose result went unrecorded.
  expect(settled.map(row => row?.value.state ?? row?.value.status)).toEqual(['terminated', 'settled', undefined]);
  disconnected();
  expect(original()).toEqual(settled);
});
