import { expect, it } from 'vitest';
import type { LedgerScope } from '@rawdesk/contracts/round';
import { ledgerId, rowChange } from '@rawdesk/budget/limits';
import { clearBudgetReminder } from '@rawdesk/owner-inbox/system-messages';
import { accountBindingChange, readAccountBinding, readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import { assignOccupant, bind } from '@rawdesk/occupancy/attempt';
import { accountHandlers } from '../../src/account-commands.js';
import { execute } from '../../src/execute.js';
import { basis, boss, business, device, world, fixture, global, scope } from '../support/world.js';

it('enforces the account money limit across business and office while another bound account can still open', () => {
  const f = fixture();
  try {
    const a = f.register('account-a', 'apiKey'), b = f.register('account-b', 'apiKey');
    const money: LedgerScope = { kind: 'accountMoney', scopeId: a, currency: 'USD' };
    const other = { ...money, scopeId: b };
    expect(f.setLimit({ scope: money, limit: 100 }).status).toBe('applied');
    const writer = f.seat('writer', a), office = f.seat('office', a, true);
    const active = writer('80'), top = office('20');
    expect(f.admit(active, { estimatedMicros: 80 }).admitted).toBe(true);
    expect(f.admit(top, { estimatedMicros: 20 }).admitted).toBe(true);
    const atLimit = f.read({ ...scope, accountRef: a, includeAccountLimits: true });
    expect(atLimit.accountMoney).toMatchObject({ reserved: 100, used: 0, limit: 100, limitVersion: 1 });
    expect(atLimit).not.toHaveProperty('accountCredits');
    expect(f.admit(writer('held'), { estimatedMicros: 1 })).toMatchObject({ admitted: false, exhausted: [money] });
    expect(f.db.prepare("SELECT value_json ->> '$.body' AS body FROM current_rows WHERE domain='owner-inbox.item' ORDER BY id")
      .all().map(row => row.body)).toEqual(expect.arrayContaining([
        'Codex 的额度已用到 80%。', 'Codex 的额度已用满，新的活已暂停。调高上限或等额度恢复后自动继续。',
      ]));
    f.finish(active);
    f.finish(top);
    expect([business, global, money, other].map(s => f.balance(s).used)).toEqual([80, 100, 100, 0]);
    expect(f.admit(writer('held'), { estimatedMicros: 1 }).admitted).toBe(false);
    const switched = { ...active, roundId: 'after-switch', attemptId: 'after-switch', sessionId: 'after-switch', occupancyGeneration: 2 };
    const roleScope = { scope: 'node' as const, worldId: world.worldId, scopeId: business.scopeId };
    f.write(tx => tx.apply({ rows: [rowChange('organization.role', active.role.roleId, 0, roleScope),
      ...accountBindingChange({ role: active.role, scope: roleScope, selection: { accountRef: a }, version: 1, occupancyGeneration: 0 }).rows] }));
    const handler = accountHandlers({
      agentLogin(tx, _agent, _prev, loginRef) {
        const account = loginRef ? readRegisteredAccount(tx, loginRef)?.account : undefined;
        return account && { registration: account.registration, accountRef: account.accountRef };
      },
      // Exercise the real owner's command. Stand in for Task-25 at its committed handoff boundary.
      handoff(tx, intent) {
        expect(intent.previousSelection?.accountRef).toBe(a);
        const { round, ...settings } = bind(tx, active);
        const occupant = assignOccupant(tx, round.role, { ...settings, sessionId: switched.sessionId,
          accountRef: intent.binding.selection.accountRef }, round.occupancyGeneration);
        return { handoffId: 'owner-switch', changes: { rows: [...accountBindingChange(intent.binding).rows, ...occupant.rows] } };
      },
    });
    const change = execute(f.writer, { method: 'occupancy.selectAgent', protocolMajor: 1, commandId: 'owner-switch', target: active.role,
      expectedVersion: 1, params: { scope: roleScope, agent: { driverId: 'codex', execution: device },
        loginRef: b, occupancyGeneration: 1, carryContext: true } }, boss, handler['occupancy.selectAgent']);
    expect(change).toMatchObject({ status: 'received', result: { state: 'pendingHandoff', handoffId: 'owner-switch' } });
    expect(f.write(tx => readAccountBinding(tx, active.role, roleScope)?.selection.accountRef)).toBe(b);
    expect(f.admit(switched, { estimatedMicros: 17 }).admitted).toBe(true);
    f.finish(switched);
    const after = f.read({ ...scope, accountRef: b, includeAccountLimits: true, consumptionId: 'round/after-switch' });
    expect(after).not.toHaveProperty('accountCredits');
    expect(after).toMatchObject({ world: { used: 117 }, accountMoney: { used: 17, limitVersion: 0 },
      consumption: { accountRef: b } });
    expect(f.read({ ...scope, consumptionId: 'round/80' }).consumption?.accountRef).toBe(a);
    expect(f.balance(money).used).toBe(100);
    const full = JSON.stringify(['budget.threshold', ledgerId(money), 1, 100]);
    expect(f.write(tx => tx.readRow({ domain: 'owner-inbox.item', id: full }))?.value.status).toBe('open');
    expect(f.write(tx => clearBudgetReminder(tx, money))).toMatchObject([{ ref: { id: full }, next: { value: { status: 'resolved' } } }]);
    expect(f.setLimit({ scope: money, limit: 200 }).status).toBe('applied');
    expect(f.write(tx => tx.readRow({ domain: 'owner-inbox.item', id: full }))?.value.status).toBe('resolved');
    expect(f.write(tx => clearBudgetReminder(tx, money))).toEqual([]);
    expect(f.db.prepare("SELECT count(*) AS n FROM events WHERE event_json->>'$.kind'='budget.threshold'").get()!.n).toBe(2);
  } finally { f.db.close(); }
});

it.each(['world', 'node', 'accountMoney'] as const)('allows paid subscription usage until the %s budget is full', kind => {
  const f = fixture();
  try {
    const accountRef = f.register('subscription', 'subscription');
    f.accountState({ accountRef, state: 'exhausted', observedAtMs: 100, sourceRef: 'ordinary-spent',
      ordinaryUsageAllowed: false, credits: { currency: 'CREDIT', balanceMicros: 1_000, basis } });
    const money: LedgerScope = { kind: 'accountMoney', scopeId: accountRef, currency: 'USD' };
    const obsolete = { kind: 'accountCredits', scopeId: accountRef, currency: 'CREDIT' };
    f.write(tx => tx.apply({ rows: [rowChange('budget.limit', JSON.stringify([obsolete.kind, accountRef, null]), 0,
      { scope: obsolete, limit: 0, creditsEnabled: false })] }));
    const budgets = [global, business, money];
    const target = budgets.find(item => item.kind === kind)!;
    expect(f.setLimit({ scope: target, limit: 6 }).status).toBe('applied');
    const seat = f.seat('writer', accountRef);
    const first = seat('paid');
    expect(f.admit(first, { estimatedMicros: 6 }).admitted).toBe(true);
    f.finish(first);
    expect(budgets.map(item => f.balance(item).used)).toEqual([6, 6, 6]);
    expect(f.read({ ...scope, accountRef, includeAccountLimits: true })).not.toHaveProperty('accountCredits');
    expect(f.admit(seat('next'), { estimatedMicros: 1 })).toMatchObject({ admitted: false, exhausted: [target] });
  } finally { f.db.close(); }
});

it('keeps a late window reading on its original round after the subscription window resets', () => {
  const f = fixture();
  try {
    const accountRef = f.register('periods', 'subscription');
    const windowId = 'short';
    const window: LedgerScope = { kind: 'accountWindow', scopeId: accountRef, windowId };
    const sample = (usedBps: number, observedAtMs: number) => ({ accountRef, windowId, usedBps,
      basis: { ...basis, observedAtMs } });
    const observe = (usedBps: number, atMs: number) => f.accountState({ accountRef, state: 'available', windows: [sample(usedBps, atMs)] });
    const quote = { windows: [{ windowId, reservedBps: 1_000 }] };
    const old = f.seat('old', accountRef, false, [windowId])('old-period');
    const next = f.seat('next', accountRef, true, [windowId])('new-period');
    expect(f.setLimit({ scope: window, limit: 10_000 }).status).toBe('applied');
    observe(9_000, 100);
    expect(f.admit(old, quote).admitted).toBe(true);
    expect(f.admit(next, quote)).toMatchObject({ admitted: false, exhausted: [window] });
    const full = { domain: 'owner-inbox.item', id: JSON.stringify(['budget.threshold', ledgerId(window), 1, 0, 100]) };
    expect(f.write(tx => tx.readRow(full))?.value.status).toBe('open');
    observe(100, 200);
    expect(f.admit(next, quote).admitted).toBe(true);
    expect(f.write(tx => tx.readRow(full))?.value.status).toBe('resolved');
    expect(f.read({ ...scope, accountRef }).accountWindows).toContainEqual(expect.objectContaining({ scope: window, used: 100, reserved: 1_000 }));
    const late = { consumptionId: 'round/old-period', sourceId: 'late-window', model: 'new', tokens: {},
      basis, accountWindows: [sample(9_800, 150)] };
    f.finish(old, late);
    expect(f.read({ ...scope, consumptionId: late.consumptionId }).consumption?.postings)
      .toContainEqual(expect.objectContaining({ scope: window, amount: 0, reading: late }));
    expect(f.balance(window)).toMatchObject({ used: 100, reserved: 1_000 });
    f.finish(next);
    expect(f.balance(window)).toMatchObject({ used: 1_100, reserved: 0, basis: { kind: 'estimated' } });
    const third = f.seat('third', accountRef, true, [windowId])('third');
    const fourth = f.seat('fourth', accountRef, true, [windowId])('fourth');
    expect(f.admit(third, quote).admitted).toBe(true);
    observe(350, 250); // Below our estimate, above the prior official 100: same window.
    expect(f.admit(fourth, quote).admitted).toBe(true);
    expect(f.balance(window)).toMatchObject({ used: 350, reserved: 2_000 });
  } finally { f.db.close(); }
});
