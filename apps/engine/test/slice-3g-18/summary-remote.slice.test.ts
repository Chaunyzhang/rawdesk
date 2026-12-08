import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { summaryTitle } from '@rawdesk/occupancy/handoff-input';
import { drivers, live } from './live.js';

// The owner replaces a busy remote seat's Agent with a summary through the CLI. The summary is written in the
// original vendor session; a letter that arrives meanwhile waits for the successor. The vendor holds the summary
// turn until the test releases it, so the letter and a reconnect both reach the seat while it is writing.
it.concurrent.each(drivers)('hands a remote %s seat over with a summary written in its original session', driver => live(async nodes => {
  const account = await nodes.registerAccount(driver);
  const role = await nodes.spawn(account, driver);
  const first = await nodes.round(role, 'remember 青柠');
  nodes.mode(driver, 'hold');
  const commandId = randomUUID();
  const params = { occupancyGeneration: 1, selection: { accountRef: account, driverId: driver, model: 'remote-model' }, mode: 'summary' };
  const received = await nodes.cli(['occupancy', 'replace'], role, params, { commandId });
  expect(received).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
  const id = received.actionId as string;
  const letter = await nodes.send(role, 'recall');
  await nodes.until(async () => expect((await nodes.status(role)).summaryHandoff).toEqual({ handoffId: id, phase: 'writing' }), 15_000, 200);
  // The reconnect control drives the seat again while the summary is being written.
  await nodes.connectPeer();
  const writing = nodes.events(driver).filter(entry => entry.event === 'turn').at(-1)!;
  expect(writing).toMatchObject({ thread: first.handle.vendorSessionId, inputs: [{ kind: 'occurrence', text: expect.stringContaining(id) }] });
  expect(nodes.events(driver).filter(entry => entry.event === 'resumed')).toEqual([expect.objectContaining({ thread: first.handle.vendorSessionId, otherHolders: [] })]);
  const delivery = roundDeliveryRef(letter, role);
  expect(nodes.row(delivery.domain, delivery.id)).toMatchObject({ state: 'queued' });
  expect(nodes.row(delivery.domain, delivery.id).round).toBeUndefined();

  nodes.release(driver);
  await nodes.until(() => expect(nodes.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 2 }), 15_000);
  const applied = await nodes.cli(['occupancy', 'replace'], role, params, { commandId });
  expect(applied).toMatchObject({ status: 'applied', actionId: id, result: { occupancyGeneration: 2 } });
  expect(await nodes.cli(['occupancy', 'replace'], role, params, { commandId })).toEqual(applied);
  // The successor's first round opens a new vendor session with the settings and the summary word for word, and takes the letter.
  const answer = await nodes.until(() => nodes.replies(role).find(reply => reply.round.occupancyGeneration === 2) ?? expect.fail('no successor reply'), 15_000);
  expect(answer.body).toBe('word: unknown');
  const started = nodes.events(driver).filter(entry => entry.event === 'started');
  expect(started).toHaveLength(2);
  expect(started[1]!.thread).not.toBe(first.handle.vendorSessionId);
  const instructions = nodes.events(driver).filter(entry => entry.event === 'instructions');
  const base = instructions[0]!.text as string, successor = instructions.find(entry => entry.thread === started[1]!.thread)!.text as string;
  expect(successor.startsWith(base)).toBe(true);
  const [tools, summary, ...rest] = successor.slice(base.length).trim().split('\n\n');
  expect(rest).toEqual([]);
  expect(JSON.parse(tools!)).toEqual({ mailbox: role, memoryTools: ['memory.graph'] });
  expect(summary).toBe(summaryTitle + 'summary: word 青柠');
  expect(nodes.events(driver).filter(entry => entry.event === 'turn').at(-1)).toMatchObject({ thread: started[1]!.thread,
    inputs: [expect.objectContaining({ messageId: letter, text: 'recall' })] });
  await nodes.until(() => expect(nodes.row('occupancy.handoffInput', id)).toBeUndefined());
  // By ID the role reads its applied handoff. Another role's ID and an unknown ID read the same as no ID.
  expect((await nodes.status(role, id)).summaryHandoff).toEqual({ handoffId: id, phase: 'applied', occupancyGeneration: 2 });
  const other = await nodes.spawn(account, driver, undefined, 'Other');
  const plain = await nodes.status(other);
  expect(plain).not.toHaveProperty('summaryHandoff');
  expect(await nodes.status(other, id)).toEqual(plain);
  const { commitSequence: _, ...own } = await nodes.status(role);
  expect(await nodes.status(role, 'unknown')).toMatchObject(own);
}), 30_000);
