import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { assertThreeWayLedgerZeroDiff, loadG18LiveHelpers } from './g18-ledger-check.js';

const { roundDeliveryRef, summaryTitle, live } = await loadG18LiveHelpers();

// Delayed Items 2b & 3a: Busy ordinary round (`waiting`) + buffered mail + summary completion ->
// original draft immune to incoming mail & preserved after handoffInput deletion + Gen 2 first-round isolation + 3-way ledger zero-diff.
it('audits busy summary waiting, buffered mail, draft fidelity, Gen 2 input, and 3-way ledger', () => live(async nodes => {
  const account = await nodes.registerAccount('codex');
  const rSum = await nodes.spawn(account, 'codex', undefined, 'SummarySeat');
  nodes.mode('codex', 'hold');
  await nodes.send(rSum, 'hold');
  await nodes.until(() => expect(nodes.events('codex').some(e => e.event === 'turn' && e.inputs?.some((i: any) => i.text === 'hold'))).toBe(true));

  const sumCmdId = randomUUID();
  const sumParams = { occupancyGeneration: 1, selection: { accountRef: account, driverId: 'codex', model: 'remote-model' }, mode: 'summary' };
  const pending = await nodes.cli(['occupancy', 'replace'], rSum, sumParams, { commandId: sumCmdId });
  expect(pending).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
  const sumId = pending.actionId as string;
  await nodes.until(() => expect(nodes.row('occupancy.summary', rSum.roleId)).toMatchObject({ handoffId: sumId, phase: 'waiting' }));
  expect((await nodes.status(rSum)).summaryHandoff).toEqual({ handoffId: sumId, phase: 'waiting' });

  const bufferedMail = await nodes.send(rSum, 'remember 青柑');
  const delivery = roundDeliveryRef(bufferedMail, rSum);
  expect(['queued', 'nextRound']).toContain(nodes.row(delivery.domain, delivery.id).state);
  expect(nodes.row(delivery.domain, delivery.id).round).toBeUndefined();

  nodes.mode('codex', '');
  nodes.release('codex');
  const sumAnswer = await nodes.until(() => nodes.replies(rSum).find(r => r.round.occupancyGeneration === 2) ?? expect.fail('no gen 2 reply'), 15_000);
  expect(nodes.row('occupancy.current', rSum.roleId)).toMatchObject({ occupancyGeneration: 2 });
  const [applied, finalStatus] = await Promise.all([
    nodes.cli(['occupancy', 'replace'], rSum, sumParams, { commandId: sumCmdId }),
    nodes.status(rSum, sumId),
  ]);
  expect(applied).toMatchObject({ status: 'applied', actionId: sumId, result: { occupancyGeneration: 2 } });
  expect(finalStatus.summaryHandoff).toEqual({ handoffId: sumId, phase: 'applied', occupancyGeneration: 2 });
  expect(sumAnswer.body).toBe('noted');
  expect(nodes.rows('execution.finalEvidence').find(r => r.value.kind === 'reply' && r.value.body === 'summary: word unknown')).toBeDefined();

  // Original summary draft immune to bufferedMail, handoffInput deleted, full summary preserved in memory.original.
  const sumTurnEvent = nodes.events('codex').find(e => e.event === 'turn' && e.answer === 'summary: word unknown')!;
  expect(sumTurnEvent.inputs).toEqual([{ kind: 'occurrence', text: expect.stringContaining(sumId) }]);
  await nodes.until(() => expect(nodes.row('occupancy.handoffInput', sumId)).toBeUndefined());
  expect(nodes.rows('memory.original').some(r => r.value.body === 'summary: word unknown')).toBe(true);

  const baseInstr = nodes.events('codex').find(e => e.event === 'instructions')!.text as string;
  const sumGen2Thread = nodes.row('execution.vendorRound', sumAnswer.round.attemptId).vendorSessionId;
  const sumGen2Instr = nodes.events('codex').find(e => e.event === 'instructions' && e.thread === sumGen2Thread)!.text as string;
  const [toolsJson, summaryBlock, ...extra] = sumGen2Instr.slice(baseInstr.length).trim().split('\n\n');
  expect(extra).toEqual([]);
  expect(JSON.parse(toolsJson!)).toEqual({ mailbox: rSum, memoryTools: ['memory.graph'] });
  expect(summaryBlock).toBe(summaryTitle + 'summary: word unknown');
  const gen2Turn = nodes.events('codex').find(e => e.event === 'turn' && e.thread === sumGen2Thread)!;
  expect(gen2Turn.inputs).toEqual([expect.objectContaining({ messageId: bufferedMail, text: 'remember 青柑' })]);
  assertThreeWayLedgerZeroDiff(nodes.rows, rSum.roleId, 3);
  // Which generation and account each of the three holds belongs to: the held round and the summary round on Gen 1, the first Gen 2 round.
  const bills = nodes.rows('budget.reservation').filter(r => r.value.permit?.binding?.round?.role?.roleId === rSum.roleId)
    .map(r => [r.value.permit.binding.round.occupancyGeneration, r.value.permit.binding.accountRef, r.value.permit.consumptionId, r.value.state]);
  expect(bills.map(([gen, acc, , state]) => [gen, acc, state]).sort()).toEqual([
    [1, account, 'settled'], [1, account, 'settled'], [2, account, 'settled'],
  ]);
  expect(bills.find(([gen]) => gen === 2)![2]).toBe('round/' + sumAnswer.round.attemptId);
}), 30_000);
