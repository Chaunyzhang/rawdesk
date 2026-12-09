import { writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { assertThreeWayLedgerZeroDiff, loadG18LiveHelpers } from './g18-ledger-check.js';

const { live } = await loadG18LiveHelpers();

// Delayed Item 1: Dual-instance two ordinary remote rounds reusing the same vendorSessionId cleanly.
it('records dual-instance G18 remote session reuse across two ordinary rounds', () => live(async nodes => {
  const account = await nodes.registerAccount('codex');
  const role = await nodes.spawn(account, 'codex');
  const r1 = await nodes.round(role, 'remember 青柠');
  expect(r1.reply).toBe('noted');
  const r2 = await nodes.round(role, 'recall');
  expect(r2.reply).toBe('word: 青柠');

  expect(r2.handle.vendorSessionId).toBe(r1.handle.vendorSessionId);
  expect(r1.handle.vendorConnectionGeneration).toBe(1);
  expect(r2.handle.vendorConnectionGeneration).toBe(2);
  expect(r2.attempt.tree.launchId).not.toBe(r1.attempt.tree.launchId);
  expect(nodes.launchRecord(r1.attempt.tree.launchId)).toMatchObject({ phase: 'retired' });

  const events = nodes.events('codex');
  expect(events.filter(e => e.event === 'started')).toHaveLength(1);
  expect(events.filter(e => e.event === 'resumed')).toEqual([
    expect.objectContaining({ thread: r1.handle.vendorSessionId, otherHolders: [] }),
  ]);

  const usage = (id: string) => nodes.rows('budget.usage')
    .filter(r => r.value.reading?.consumptionId === 'round/' + id)
    .map(r => r.value.reading.tokens.output);
  expect([usage(r1.id), usage(r2.id)]).toEqual([[7], [7]]);
  assertThreeWayLedgerZeroDiff(nodes.rows, role.roleId, 2);

  if (process.env.RAWDESK_CAPTURE_G18_SAMPLE) {
    writeFileSync(process.env.RAWDESK_CAPTURE_G18_SAMPLE, JSON.stringify({
      world: nodes.world,
      executor: nodes.executor,
      role,
      vendorSessionId: r1.handle.vendorSessionId,
      round1: { attemptId: r1.id, launchId: r1.attempt.tree.launchId, generation: r1.handle.vendorConnectionGeneration, reply: r1.reply },
      round2: { attemptId: r2.id, launchId: r2.attempt.tree.launchId, generation: r2.handle.vendorConnectionGeneration, reply: r2.reply },
      resumedEvents: events.filter(e => e.event === 'resumed'),
      usageOutputTokens: [usage(r1.id), usage(r2.id)],
    }, null, 2));
  }
}), 30_000);
