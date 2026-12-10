import { expect, it } from 'vitest';
import { business } from '../support/world.js';
import { accountBindingRef } from '@rawdesk/occupancy/accounts';
import { live, liveSuite, type Live } from '../support/live.js';

liveSuite();

// The other two handoff ways through the CLI. A new appointment starts its own vendor session: the original handle
// is not resumed, so the earlier word is out of reach of the vendor; only the handed-over material carries it.
async function successor(nodes: Live, role: Awaited<ReturnType<Live['spawn']>>) {
  await nodes.until(() => expect(nodes.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 2 }));
  const next = await nodes.round(role, 'recall');
  const started = nodes.events('codex').filter(entry => entry.event === 'started');
  expect(started.map(entry => entry.thread)).toEqual([expect.any(String), next.handle.vendorSessionId]);
  expect(nodes.events('codex').filter(entry => entry.event === 'resumed')).toEqual([]);
  expect(next.attempt.binding.round.occupancyGeneration).toBe(2);
  return { next, instructions: nodes.events('codex').find(entry => entry.event === 'instructions' && entry.thread === next.handle.vendorSessionId)!.text as string };
}

it.concurrent('changes the Agent with the original material (carry)', ctx => live(ctx, async nodes => {
  const account = await nodes.registerAccount('codex');
  const role = await nodes.spawn(account, 'codex');
  const first = await nodes.round(role, 'remember 青柠');
  const scope = business('a'), binding = accountBindingRef(role, scope);
  const receipt = await nodes.cli(['occupancy', 'select-agent'], role, { scope, occupancyGeneration: 1,
    agent: { driverId: 'codex', execution: nodes.executor }, carryContext: true }, { expectedVersion: nodes.rows(binding.domain).find(row => row.id === binding.id)!.version });
  expect(receipt.status).toBe('applied');
  const { next, instructions } = await successor(nodes, role);
  expect(next.handle.vendorSessionId).not.toBe(first.handle.vendorSessionId);
  expect(next.reply).toBe('word: unknown');
  expect(instructions).toContain('remember 青柠');
}), 30_000);

it.concurrent('clears prior context from settings only through occupancy.reset CLI and rejects legacy mode', ctx => live(ctx, async nodes => {
  const account = await nodes.registerAccount('codex');
  const role = await nodes.spawn(account, 'codex');
  const first = await nodes.round(role, 'remember 青柠');
  await expect(nodes.cli(['occupancy', 'replace'], role, { occupancyGeneration: 1,
    selection: { accountRef: account, driverId: 'codex', model: 'remote-model' }, mode: 'clear' })).rejects.toThrow(/INVALID_ARGUMENT/);
  const receipt = await nodes.cli(['occupancy', 'reset'], role, { occupancyGeneration: 1 });
  expect(receipt.status).toBe('applied');
  const { next, instructions } = await successor(nodes, role);
  expect(next.handle.vendorSessionId).not.toBe(first.handle.vendorSessionId);
  expect(next.reply).toBe('word: unknown');
  expect(instructions).not.toContain('青柠');
  expect(instructions.startsWith(nodes.events('codex').find(entry => entry.event === 'instructions')!.text)).toBe(true);
}), 30_000);

// The seat never opened a round, so there is no original session to write in. The handoff fails as
// sessionNotEstablished: no vendor process starts and nothing is reserved; the original appointment stays.
it.concurrent('fails a summary at once when the original session was never established', ctx => live(ctx, async nodes => {
  const account = await nodes.registerAccount('codex');
  const role = await nodes.spawn(account, 'codex');
  const reservations = nodes.rows('budget.reservation').length;
  const params = { occupancyGeneration: 1, selection: { accountRef: account, driverId: 'codex', model: 'remote-model' }, carryContext: false };
  const commandId = (await import('node:crypto')).randomUUID();
  const sent = await nodes.cli(['occupancy', 'replace'], role, params, { commandId }).catch((error: Error) => error);
  const id = sent instanceof Error ? undefined : sent.actionId as string;
  if (id) await nodes.until(async () => expect((await nodes.status(role, id)).summaryHandoff).toMatchObject({ phase: 'failed', reason: 'sessionNotEstablished' }));
  await expect(nodes.cli(['occupancy', 'replace'], role, params, { commandId })).rejects.toThrow(/NOT_FOUND[\s\S]*handoff\.summary\.sessionNotEstablished/);
  expect(nodes.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 1 });
  expect(nodes.rows('budget.reservation')).toHaveLength(reservations);
  expect(nodes.events('codex').filter(entry => entry.event === 'process')).toEqual([]);
}), 30_000);
