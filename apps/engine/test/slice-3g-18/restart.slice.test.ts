import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { live, liveSuite } from './live.js';

liveSuite();

// The second round retired the first tree, resumed the session on a new tree and took its input; the vendor holds
// the turn. The world host restarts and handles the same attempt again from its own records: the new tree is not
// opened again and the input is not spent again.
it.concurrent('opens and spends the resumed attempt once across a world host restart', ctx => live(ctx, async nodes => {
  const role = await nodes.spawn(await nodes.registerAccount('codex'), 'codex');
  const first = await nodes.round(role, 'remember 青柠');
  nodes.mode('codex', 'hold');
  await nodes.send(role, 'hold');
  await nodes.until(() => expect(nodes.events('codex').at(-1)).toMatchObject({ event: 'turn', inputs: [{ text: 'hold' }] }), 15_000);
  const id = nodes.row('occupancy.current', role.roleId).attemptId as string;
  await nodes.until(() => expect(nodes.row('occupancy.attempt', id)).toMatchObject({ state: 'inRound' }));
  expect(nodes.launchRecord(first.attempt.tree.launchId)).toMatchObject({ phase: 'retired' });
  await nodes.restart(nodes.w);
  nodes.release('codex');
  const done = await nodes.until(() => nodes.replies(role).find(reply => reply.round.attemptId === id) ?? expect.fail('no reply'), 15_000);
  expect(done.body).toBe('done');
  const events = nodes.events('codex');
  expect(events.filter(entry => entry.event === 'resumed')).toHaveLength(1);
  expect(events.filter(entry => entry.event === 'input')).toHaveLength(2);
  expect(nodes.rows('occupancy.attempt').map(row => row.id)).toEqual([first.id, id]);
  expect(nodes.rows('budget.permitUse').filter(row => row.value.attemptId === id)).toHaveLength(1);
  expect(nodes.launchRecord(nodes.row('occupancy.attempt', id).tree.launchId)).toMatchObject({ phase: 'opened' });
}), 30_000);

// The executor's supervisor goes down while the summary is being written; its trees stay. After it is back and the
// world host reconnects, the same summary attempt finishes and the handoff applies once.
it.concurrent('finishes the same summary attempt after the executor drops mid-writing', ctx => live(ctx, async nodes => {
  const account = await nodes.registerAccount('codex');
  const role = await nodes.spawn(account, 'codex');
  await nodes.round(role, 'remember 青柠');
  nodes.mode('codex', 'hold');
  const commandId = randomUUID();
  const params = { occupancyGeneration: 1, selection: { accountRef: account, driverId: 'codex', model: 'remote-model' }, mode: 'summary' };
  const id = (await nodes.cli(['occupancy', 'replace'], role, params, { commandId })).actionId as string;
  await nodes.until(async () => expect((await nodes.status(role)).summaryHandoff).toEqual({ handoffId: id, phase: 'writing' }), 15_000, 200);
  const writing = nodes.row('occupancy.current', role.roleId).attemptId as string;
  await nodes.stop(nodes.x);
  await nodes.start(nodes.x);
  await nodes.until(() => nodes.connectPeer(), 8000);
  nodes.release('codex');
  await nodes.until(() => expect(nodes.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 2 }), 15_000);
  expect(await nodes.cli(['occupancy', 'replace'], role, params, { commandId })).toMatchObject({ status: 'applied', actionId: id, result: { occupancyGeneration: 2 } });
  expect(nodes.replies(role).filter(reply => reply.round.attemptId === writing).map(reply => reply.body)).toEqual(['summary: word 青柠']);
  expect(nodes.rows('occupancy.attempt').filter(row => row.value.binding.round.occupancyGeneration === 1)).toHaveLength(2);
  expect(nodes.events('codex').filter(entry => entry.event === 'resumed')).toHaveLength(1);
  expect(nodes.rows('budget.permitUse').filter(row => row.value.attemptId === writing)).toHaveLength(1);
}), 30_000);
