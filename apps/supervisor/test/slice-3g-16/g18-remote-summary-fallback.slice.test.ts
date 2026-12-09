import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { assertThreeWayLedgerZeroDiff, loadG18LiveHelpers } from './g18-ledger-check.js';

const { accountBindingRef, business, live } = await loadG18LiveHelpers();

// Delayed Items 2c & 3b: Summary writing hold -> oversized reply (> successor window) triggers inputTooLarge,
// keeps Gen 1 & full untruncated draft in memory.original -> fallback re-select clear -> Gen 2.
it('preserves full draft and Gen 1 account on inputTooLarge and succeeds on fallback clear re-select', () => live(async nodes => {
  const account = await nodes.registerAccount('codex');
  const scope = business('a');
  const rFail = await nodes.spawn(account, 'codex', undefined, 'FailSeat');
  // 900,000 UTF-8 bytes. The draft plus ~199k bytes of tool descriptions and reserves needs ~1.1M > remote-model 1,000,000
  // contextTokens. A longer word overflows macOS ARG_MAX (1 MiB) when the test CLI passes it in --params.
  const hugeWord = '长'.repeat(300_000);
  await nodes.round(rFail, 'remember ' + hugeWord);

  nodes.mode('codex', 'hold');
  const failCmdId = randomUUID();
  const failParams = { occupancyGeneration: 1, selection: { accountRef: account, driverId: 'codex', model: 'remote-model' }, mode: 'summary' };
  const failSent = await nodes.cli(['occupancy', 'replace'], rFail, failParams, { commandId: failCmdId });
  const failId = failSent.actionId as string;
  await nodes.until(() => expect(nodes.row('occupancy.summary', rFail.roleId)).toMatchObject({ handoffId: failId, phase: 'writing' }));
  expect((await nodes.status(rFail)).summaryHandoff).toEqual({ handoffId: failId, phase: 'writing' });

  nodes.mode('codex', '');
  nodes.release('codex');

  await nodes.until(() => expect(nodes.row('occupancy.summary', rFail.roleId)).toBeUndefined());
  expect((await nodes.status(rFail, failId)).summaryHandoff).toEqual({ handoffId: failId, phase: 'failed', reason: 'inputTooLarge' });
  await expect(nodes.cli(['occupancy', 'replace'], rFail, failParams, { commandId: failCmdId })).rejects.toThrow(/INVALID_ARGUMENT[\s\S]*handoff\.summary\.inputTooLarge/);

  expect(nodes.row('occupancy.current', rFail.roleId)).toMatchObject({ occupancyGeneration: 1, accountRef: account });
  expect(nodes.row('occupancy.handoffInput', failId)).toBeUndefined();
  const expectedDraft = 'summary: word ' + hugeWord;
  expect(nodes.rows('memory.original').some(r => r.value.body === expectedDraft)).toBe(true);

  const rFailBind = accountBindingRef(rFail, scope);
  const rFailBindVer = nodes.rows(rFailBind.domain).find(r => r.id === rFailBind.id)!.version;
  await nodes.cli(['occupancy', 'select-agent'], rFail, {
    scope, occupancyGeneration: 1,
    agent: { driverId: 'codex', execution: nodes.executor }, mode: 'clear',
  }, { expectedVersion: rFailBindVer });
  await nodes.until(() => expect(nodes.row('occupancy.current', rFail.roleId)).toMatchObject({ occupancyGeneration: 2 }), 8_000);
  const recovered = await nodes.round(rFail, 'recall');
  expect(recovered.reply).toBe('word: unknown');
  assertThreeWayLedgerZeroDiff(nodes.rows, rFail.roleId, 3);
}), 30_000);
