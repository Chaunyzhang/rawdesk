import { expect, it } from 'vitest';
import { live, liveSuite } from '../slice-3g-18/live.js';

liveSuite();

// The vendor exits after the input arrived, without an answer. Whether the input was sent is unknown, so the
// attempt waits for reconciliation by its own ID: a later schedule opens no other attempt for this seat.
it.concurrent('waits for the original attempt when the send result is unknown', ctx => live(ctx, async nodes => {
  const account = await nodes.registerAccount('codex');
  const role = await nodes.spawn(account, 'codex');
  await nodes.round(role, 'remember 青柠');
  nodes.mode('codex', 'die-on-input');
  await nodes.send(role, 'recall');
  await nodes.until(() => expect(nodes.events('codex').at(-1)).toMatchObject({ event: 'died' }));
  const id = nodes.row('occupancy.current', role.roleId).attemptId as string;
  await nodes.until(() => expect(nodes.row('occupancy.attempt', id)).toMatchObject({ state: 'needsReconciliation', inputState: 'possiblySent' }));
  expect(nodes.launchRecord(nodes.row('occupancy.attempt', id).tree.launchId)).toMatchObject({ phase: 'opened' });
  expect(nodes.rows('owner-inbox.item').map(row => row.value.body)).toEqual([expect.stringContaining('这一轮的执行结果没能记下，还需要核对')]);
  // Another letter, a reconnect and a marker seat's round: the seat still holds only the original attempt.
  nodes.mode('codex', 'normal');
  await nodes.send(role, 'later');
  await nodes.connectPeer();
  const marker = await nodes.spawn(account, 'codex', undefined, 'Marker');
  await nodes.round(marker, 'remember 柚子');
  expect(nodes.row('occupancy.current', role.roleId).attemptId).toBe(id);
  expect(nodes.rows('occupancy.attempt').filter(row => row.value.binding.round.role.roleId === role.roleId)).toHaveLength(2);
  expect(nodes.row('occupancy.attempt', id)).toMatchObject({ state: 'needsReconciliation' });
}), 30_000);
