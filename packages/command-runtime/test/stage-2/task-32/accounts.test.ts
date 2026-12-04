import { expect, it } from 'vitest';
import type { LedgerScope } from '@rawdesk/contracts/round';
import { rowChange } from '@rawdesk/budget/limits';
import { releaseUnsentPermit } from '@rawdesk/budget/reserve';
import { accountBindingChange } from '@rawdesk/occupancy/accounts';
import { assignOccupant, bind } from '@rawdesk/occupancy/attempt';
import { accountHandlers } from '../../../src/account-commands.js';
import { execute } from '../../../src/execute.js';
import { basis, boss, business, company, editor, fixture, global, ordinary, scope } from './fixture.js';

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
    expect(f.balance(money)).toMatchObject({ reserved: 100, used: 0, limitVersion: 1 });
    expect(f.admit(writer('held'), { estimatedMicros: 1 })).toMatchObject({ admitted: false, exhausted: [money] });
    expect(f.db.prepare("SELECT value_json ->> '$.body' AS body FROM current_rows WHERE domain='owner-inbox.item' ORDER BY id")
      .all().map(row => row.body)).toEqual(expect.arrayContaining([
        '账号 ' + a + ' 的金额预算已达限额的 80%。', '账号 ' + a + ' 的金额预算已用满，新派送已暂停。',
      ]));
    f.finish(active);
    f.finish(top);
    expect([business, global, money, other].map(s => f.balance(s).used)).toEqual([80, 100, 100, 0]);
    expect(f.admit(writer('held'), { estimatedMicros: 1 }).admitted).toBe(false);
    const switched = { ...active, roundId: 'after-switch', attemptId: 'after-switch', sessionId: 'after-switch', occupancyGeneration: 2 };
    f.write(tx => tx.apply({ rows: [rowChange('organization.role', active.role.roleId, 0, { businessId: business.scopeId }),
      rowChange('organization.business', business.scopeId, 0, {})] }));
    const handler = accountHandlers({ legacySelection: () => ({ accountRef: a }),
      // Exercise the real owner's command. Stand in for Task-25 at its committed handoff boundary.
      handoff(tx, intent) {
        expect(intent.previousSelection?.accountRef).toBe(a);
        const { round, ...settings } = bind(tx, active);
        const occupant = assignOccupant(tx, round.role, { ...settings, sessionId: switched.sessionId,
          accountRef: intent.binding.selection.accountRef }, round.occupancyGeneration);
        return { handoffId: 'owner-switch', changes: { rows: [...accountBindingChange(intent.binding).rows, ...occupant.rows] } };
      },
    });
    const change = execute(f.writer, { method: 'occupancy.bindAccount', protocolMajor: 1, commandId: 'owner-switch', target: active.role,
      expectedVersion: 0, params: { scope: { scope: 'business', companyId: company.companyId, businessId: business.scopeId },
        selection: { accountRef: b }, occupancyGeneration: 1, mode: 'carry' } }, boss, handler['occupancy.bindAccount']);
    expect(change).toMatchObject({ status: 'received', result: { selection: { accountRef: b } } });
    expect(f.admit(switched, { estimatedMicros: 17 }).admitted).toBe(true);
    f.finish(switched);
    const after = f.read({ ...scope, accountRef: b, includeAccountLimits: true, consumptionId: 'round/after-switch' }, 'CREDIT');
    expect(after).toMatchObject({ company: { used: 117 }, accountMoney: { used: 17, limitVersion: 0 },
      accountCredits: { used: 0, limitVersion: 0, creditsEnabled: false }, consumption: { accountRef: b } });
    expect(f.read({ ...scope, consumptionId: 'round/80' }).consumption?.accountRef).toBe(a);
    expect(f.balance(money).used).toBe(100);
    expect(f.db.prepare("SELECT count(*) AS n FROM events WHERE event_json->>'$.kind'='budget.threshold'").get()!.n).toBe(2);
  } finally { f.db.close(); }
});

it('requires owner-approved credits and holds their own unit until an official account balance covers the closed round', () => {
  const f = fixture();
  try {
    const a = f.register('subscription', 'subscription');
    const credits: LedgerScope = { kind: 'accountCredits', scopeId: a, currency: 'CREDIT' };
    const state = { accountRef: a, state: 'exhausted' as const, observedAtMs: 100, sourceRef: 'ordinary-spent',
      ordinaryUsageAllowed: false, credits: { currency: 'CREDIT', balanceMicros: 1_000, basis } };
    f.accountState(state);
    const round = f.seat('one', a)('credits'), next = f.seat('two', a, true)('next');
    const estimate = { estimatedMicros: 6, estimatedCredits: { currency: 'CREDIT', amount: 80 } };
    expect(f.admit(round, estimate).admitted).toBe(false);
    for (const actor of [editor, ordinary]) expect(f.setLimit({ scope: credits, limit: 100, creditsEnabled: true }, actor))
      .toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    for (const enabled of [true, false, true]) {
      expect(f.setLimit({ scope: credits, limit: 100, creditsEnabled: enabled }).status).toBe('applied');
    }
    const flags = f.db.prepare("SELECT event_json FROM events WHERE event_json->>'$.kind'='budget.limitChanged' ORDER BY commit_sequence")
      .all().map(row => JSON.parse(String(row.event_json)).data.creditsEnabled);
    expect(flags).toEqual([true, false, true]);
    expect(f.admit(round, estimate).admitted).toBe(true);
    expect(f.balance(credits)).toMatchObject({ reserved: 80, used: 0 });
    expect(f.admit(next, estimate)).toMatchObject({ admitted: false, exhausted: [credits] });
    const last = f.admit(next, { ...estimate, estimatedCredits: { currency: 'CREDIT', amount: 20 } });
    if (!last.admitted) throw Error('expected remaining 20 credits');
    expect(f.balance(credits).reserved).toBe(100);
    expect(f.admit(f.seat('three', a)('later'), estimate).admitted).toBe(false);
    f.write(tx => tx.apply(releaseUnsentPermit(tx, last.permit, { interruptCommandId: 'unsent' })));
    expect(f.balance(credits).reserved).toBe(80);
    f.finish(round);
    const closed = f.read({ ...scope, accountRef: a, includeAccountLimits: true });
    expect(closed).toMatchObject({ company: { used: 6, reserved: 0 }, accountMoney: { used: 0, reserved: 0 },
      accountCredits: { limitVersion: 3, creditsEnabled: true, reserved: 80, used: 0 } });
    const sample = { currency: 'CREDIT', balanceMicros: 925, basis: { ...basis, sourceRef: 'official/2', observedAtMs: Date.now() + 1 } };
    f.write(tx => tx.apply(f.budget.observeCredits(tx, a, sample)));
    f.write(tx => expect(f.budget.observeCredits(tx, a, sample).rows).toEqual([]));
    expect(f.balance(credits)).toMatchObject({ used: 75, reserved: 0, basis: sample.basis });
    expect(() => f.write(tx => tx.apply(f.budget.observeCredits(tx, a, { ...sample, currency: 'USD' })))).toThrow('budget.ledger.currency');
    expect(f.db.prepare("SELECT value_json ->> '$.body' AS body FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.kind'='budget.alert'")
      .all().map(r => r.body)).toContain('账号 ' + a + ' 的 credits 预算已达限额的 80%。');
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
    observe(100, 200);
    expect(f.admit(next, quote).admitted).toBe(true);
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
