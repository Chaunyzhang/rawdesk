import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { live, liveSuite } from '../slice-3g-18/live.js';

liveSuite();

// After the summary was registered, the remote target's model changes on the executor. Taking the draft checks the
// target once more over the executor link: the handoff fails with capacityUnknown and nothing is published.
it.concurrent('fails a summary whose remote target changed model after registration', ctx => live(ctx, async nodes => {
  const account = await nodes.registerAccount('codex');
  const role = await nodes.spawn(account, 'codex');
  await nodes.round(role, 'remember 青柠');
  nodes.mode('codex', 'hold');
  const commandId = randomUUID();
  const params = { occupancyGeneration: 1, selection: { accountRef: account, driverId: 'codex', model: 'remote-model' }, mode: 'summary' };
  const received = await nodes.cli(['occupancy', 'replace'], role, params, { commandId });
  expect(received).toMatchObject({ status: 'received' });
  const handoffId = received.actionId as string;
  await nodes.until(async () => expect((await nodes.status(role)).summaryHandoff).toEqual({ handoffId, phase: 'writing' }), 15_000);
  const config = join(nodes.x.instanceRoot, 'execution.json'), saved = JSON.parse(readFileSync(config, 'utf8'));
  saved.accounts.codex.contextCapacity = { ...saved.accounts.codex.contextCapacity, model: 'other-model' };
  writeFileSync(config, JSON.stringify(saved));
  nodes.release('codex');
  await nodes.until(async () => expect((await nodes.status(role, handoffId)).summaryHandoff).toEqual({ handoffId, phase: 'failed', reason: 'capacityUnknown' }), 15_000);
  // The CLI answers the replayed command with its failed receipt.
  await expect(nodes.cli(['occupancy', 'replace'], role, params, { commandId })).rejects.toThrow(/PROTOCOL_UNSUPPORTED[\s\S]*handoff\.summary\.capacityUnknown/);
  expect(nodes.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 1 });
  expect(nodes.row('occupancy.handoffInput', handoffId)).toBeUndefined();
  expect(nodes.rows('occupancy.attempt').filter(row => row.value.binding.round.occupancyGeneration === 2)).toEqual([]);
}), 30_000);
