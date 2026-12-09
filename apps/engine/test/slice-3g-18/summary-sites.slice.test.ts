import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { summaryTitle } from '@rawdesk/occupancy/handoff-input';
import { live, liveSuite, type Live } from './live.js';

liveSuite();

type Role = Awaited<ReturnType<Live['spawn']>>;
async function summarize(nodes: Live, role: Role, accountRef: string, placement?: object, commandId = randomUUID()) {
  const params = { occupancyGeneration: 1, selection: { accountRef, driverId: 'codex', model: 'remote-model' }, mode: 'summary', ...placement };
  const received = await nodes.cli(['occupancy', 'replace'], role, params, { commandId });
  expect(received).toMatchObject({ status: 'received' });
  return { id: received.actionId as string, replay: () => nodes.cli(['occupancy', 'replace'], role, params, { commandId }) };
}
const output = (nodes: Live, attemptId: string) => nodes.rows('budget.usage').filter(row => row.value.reading?.consumptionId === 'round/' + attemptId)
  .map(row => row.value.reading.tokens.output);

// The two instance roots swap the handing-over and taking-over sides. The world host's own seat lost its live tree;
// its summary resumes the original handle on a new local tree, and the successor starts on the executor.
it.concurrent('hands a local seat that lost its tree over to an Agent on the executor', ctx => live(ctx, async nodes => {
  const local = await nodes.registerAccount('codex', nodes.w.address), remote = await nodes.registerAccount('codex');
  const role = await nodes.spawn(local, 'codex', nodes.w.address);
  const first = await nodes.round(role, 'remember 青柠');
  const tree = (await nodes.inventory(nodes.w)).find(entry => entry.tree.launchId === first.attempt.tree.launchId)!;
  for (const pid of [tree.agent.pid, tree.proxy.pid]) process.kill(pid, 'SIGKILL');
  await nodes.until(async () => expect(await nodes.live(tree)).toBe(false));
  const handoff = await summarize(nodes, role, remote, { ...nodes.executor, workspace: { ownerDeviceId: nodes.executor.deviceId, rootId: 'docs', relativePath: '.' } });
  // A letter that arrives during the handoff waits for the successor.
  const letter = await nodes.send(role, 'recall');
  await nodes.until(() => expect(nodes.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 2, execution: nodes.executor }), 15_000);
  expect(await handoff.replay()).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  const writing = nodes.replies(role).find(reply => reply.body === 'summary: word 青柠')!;
  expect(nodes.row('execution.vendorRound', writing.round.attemptId)).toMatchObject({ vendorSessionId: first.handle.vendorSessionId, vendorConnectionGeneration: 2 });
  expect(nodes.row('occupancy.attempt', writing.round.attemptId).tree.launchId).not.toBe(first.attempt.tree.launchId);
  expect(nodes.events('codex', nodes.w).filter(entry => entry.event === 'resumed')).toEqual([expect.objectContaining({ thread: first.handle.vendorSessionId, otherHolders: [] })]);
  expect(nodes.events('codex', nodes.w).filter(entry => entry.event === 'turn').at(-1)!.inputs).toEqual([expect.objectContaining({ kind: 'occurrence' })]);
  // The successor's first round on the executor opens its own session with the summary and takes the letter.
  const answer = await nodes.until(() => nodes.replies(role).find(reply => reply.round.occupancyGeneration === 2) ?? expect.fail('no successor reply'), 15_000);
  const next = { id: answer.round.attemptId as string, reply: answer.body, attempt: nodes.row('occupancy.attempt', answer.round.attemptId) };
  expect(next).toMatchObject({ reply: 'word: unknown', attempt: { binding: { execution: nodes.executor, accountRef: remote } } });
  expect(nodes.events('codex').filter(entry => entry.event === 'turn').at(-1)!.inputs).toEqual([expect.objectContaining({ messageId: letter })]);
  expect(nodes.events('codex').find(entry => entry.event === 'instructions')!.text).toContain(summaryTitle + 'summary: word 青柠');
  // One bill for the summary round on the original account, the successor's first round separately.
  expect(nodes.row('occupancy.attempt', writing.round.attemptId).binding).toMatchObject({ accountRef: local, round: { occupancyGeneration: 1 } });
  const bills = (id: string) => nodes.rows('budget.reservation').filter(row => row.value.permit.consumptionId === 'round/' + id)
    .map(row => [row.value.permit.binding.accountRef, row.value.state]);
  expect([first.id, writing.round.attemptId, next.id].map(bills)).toEqual([[[local, 'settled']], [[local, 'settled']], [[remote, 'settled']]]);
  expect(await handoff.replay()).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  expect(nodes.rows('occupancy.attempt').filter(row => row.value.binding.round.occupancyGeneration === 1)).toHaveLength(2);
}), 30_000);

// The executor's seat hands over to an Agent on the world host. The old remote tree exits before the summary tree
// holds the session, the launch changes, the vendor session stays and its connection generation grows.
it.concurrent('hands a remote seat over to an Agent on the world host', ctx => live(ctx, async nodes => {
  const local = await nodes.registerAccount('codex', nodes.w.address), remote = await nodes.registerAccount('codex');
  const role = await nodes.spawn(remote, 'codex');
  const first = await nodes.round(role, 'remember 青柠');
  const handoff = await summarize(nodes, role, local);
  await nodes.until(() => expect(nodes.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 2, execution: nodes.w.address }), 15_000);
  const writing = nodes.replies(role).find(reply => reply.body === 'summary: word 青柠')!;
  const summaryTree = nodes.row('occupancy.attempt', writing.round.attemptId).tree.launchId;
  expect(summaryTree).not.toBe(first.attempt.tree.launchId);
  expect(nodes.row('execution.vendorRound', writing.round.attemptId)).toMatchObject({ vendorSessionId: first.handle.vendorSessionId, vendorConnectionGeneration: 2 });
  expect(nodes.launchRecord(first.attempt.tree.launchId)).toMatchObject({ phase: 'retired' });
  expect(nodes.events('codex').filter(entry => entry.event === 'resumed')).toEqual([expect.objectContaining({ thread: first.handle.vendorSessionId, otherHolders: [] })]);
  const next = await nodes.round(role, 'recall');
  expect(next).toMatchObject({ reply: 'word: unknown', attempt: { binding: { execution: { deviceId: 'mac', instanceId: 'instance' }, accountRef: local } } });
  expect(nodes.events('codex', nodes.w).find(entry => entry.event === 'instructions')!.text).toContain(summaryTitle + 'summary: word 青柠');
  expect([output(nodes, first.id), output(nodes, writing.round.attemptId), output(nodes, next.id)]).toEqual([[7], [7], [7]]);
  expect(await handoff.replay()).toMatchObject({ status: 'applied', actionId: handoff.id, result: { occupancyGeneration: 2 } });
}), 30_000);

// After the summary was registered, the remote target's model changes on the executor. Taking the draft checks the
// target once more over the executor link: the handoff fails with capacityUnknown and nothing is published.
it.concurrent('fails a summary whose remote target changed model after registration', ctx => live(ctx, async nodes => {
  const account = await nodes.registerAccount('codex');
  const role = await nodes.spawn(account, 'codex');
  await nodes.round(role, 'remember 青柠');
  nodes.mode('codex', 'hold');
  const handoff = await summarize(nodes, role, account);
  await nodes.until(async () => expect((await nodes.status(role)).summaryHandoff).toEqual({ handoffId: handoff.id, phase: 'writing' }), 15_000, 200);
  const config = join(nodes.x.instanceRoot, 'execution.json'), saved = JSON.parse(readFileSync(config, 'utf8'));
  saved.accounts.codex.contextCapacity = { ...saved.accounts.codex.contextCapacity, model: 'other-model' };
  writeFileSync(config, JSON.stringify(saved));
  nodes.release('codex');
  await nodes.until(async () => expect((await nodes.status(role, handoff.id)).summaryHandoff).toEqual({ handoffId: handoff.id, phase: 'failed', reason: 'capacityUnknown' }), 15_000, 200);
  // The CLI answers the replayed command with its failed receipt.
  await expect(handoff.replay()).rejects.toThrow(/PROTOCOL_UNSUPPORTED[\s\S]*handoff\.summary\.capacityUnknown/);
  expect(nodes.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 1 });
  expect(nodes.row('occupancy.handoffInput', handoff.id)).toBeUndefined();
  expect(nodes.rows('occupancy.attempt').filter(row => row.value.binding.round.occupancyGeneration === 2)).toEqual([]);
}), 30_000);
