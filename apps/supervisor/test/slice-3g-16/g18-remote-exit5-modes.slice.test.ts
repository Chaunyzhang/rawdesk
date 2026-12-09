import { expect, it } from 'vitest';
import { assertThreeWayLedgerZeroDiff, loadG18LiveHelpers } from './g18-ledger-check.js';

const { accountBindingRef, business, live } = await loadG18LiveHelpers();

// Delayed Item 2a: Dual-instance remote Exit 5 selectAgent(carry, loginRef) + selectAgent(clear) across generations with zero ledger diff.
it('verifies remote selectAgent(carry) and selectAgent(clear) across generations with zero ledger diff', () => live(async nodes => {
  const account = await nodes.registerAccount('codex');
  const scope = business('a');
  const seat = await nodes.spawn(account, 'codex', undefined, 'ModesSeat');
  const m1 = await nodes.round(seat, 'remember 青柠');
  const binding = accountBindingRef(seat, scope);
  const bindVersion = () => nodes.rows(binding.domain).find(r => r.id === binding.id)!.version;

  await nodes.cli(['occupancy', 'select-agent'], seat, {
    scope, occupancyGeneration: 1,
    agent: { driverId: 'codex', execution: nodes.executor }, loginRef: account, model: 'remote-model', mode: 'carry',
  }, { expectedVersion: bindVersion() });
  await nodes.until(() => expect(nodes.row('occupancy.current', seat.roleId)).toMatchObject({ occupancyGeneration: 2 }), 15_000);
  const m2 = await nodes.round(seat, 'recall');
  expect(m2.handle.vendorSessionId).not.toBe(m1.handle.vendorSessionId);
  expect(m2.reply).toBe('word: unknown');
  const m2Instr = nodes.events('codex').find(e => e.event === 'instructions' && e.thread === m2.handle.vendorSessionId)!.text as string;
  expect(m2Instr).toContain('remember 青柠');

  await nodes.cli(['occupancy', 'select-agent'], seat, {
    scope, occupancyGeneration: 2,
    agent: { driverId: 'codex', execution: nodes.executor }, mode: 'clear',
  }, { expectedVersion: bindVersion() });
  await nodes.until(() => expect(nodes.row('occupancy.current', seat.roleId)).toMatchObject({ occupancyGeneration: 3 }), 15_000);
  const m3 = await nodes.round(seat, 'recall');
  expect(m3.handle.vendorSessionId).not.toBe(m2.handle.vendorSessionId);
  const baseInstr = nodes.events('codex').find(e => e.event === 'instructions')!.text as string;
  const m3Instr = nodes.events('codex').find(e => e.event === 'instructions' && e.thread === m3.handle.vendorSessionId)!.text as string;
  expect(m3Instr.startsWith(baseInstr)).toBe(true);
  expect(m3Instr).not.toContain('青柠');
  assertThreeWayLedgerZeroDiff(nodes.rows, seat.roleId, 3);
}), 30_000);
