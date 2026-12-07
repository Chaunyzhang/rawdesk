import { expect, it, vi } from 'vitest';
import type { LedgerScope } from '@rawdesk/contracts/round';
import { ledgerId, rowChange } from '@rawdesk/budget/limits';
import { releaseUnsentPermit } from '@rawdesk/budget/reserve';
import { reconcileReservation } from '@rawdesk/budget/settle';
import { clearBudgetReminder } from '@rawdesk/owner-inbox/system-messages';
import { accountBindingChange } from '@rawdesk/occupancy/accounts';
import { assignOccupant, bind } from '@rawdesk/occupancy/attempt';
import { accountHandlers } from '../../../src/account-commands.js';
import { execute } from '../../../src/execute.js';
import { basis, boss, business, world, editor, fixture, global, ordinary, scope } from './fixture.js';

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
    const roleScope = { scope: 'business' as const, worldId: world.worldId, businessId: business.scopeId };
    f.write(tx => tx.apply({ rows: [rowChange('organization.role', active.role.roleId, 0, { businessId: business.scopeId }),
      rowChange('organization.business', business.scopeId, 0, {}),
      ...accountBindingChange({ role: active.role, scope: roleScope, selection: { accountRef: a }, version: 1, occupancyGeneration: 0 }).rows] }));
    const handler = accountHandlers({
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
      expectedVersion: 1, params: { scope: roleScope,
        selection: { accountRef: b }, occupancyGeneration: 1, mode: 'carry' } }, boss, handler['occupancy.bindAccount']);
    expect(change).toMatchObject({ status: 'received', result: { selection: { accountRef: b } } });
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
    expect(f.read({ ...scope, accountRef: a, includeAccountLimits: true }).accountCredits)
      .toMatchObject({ scope: credits, limitVersion: 0, creditsEnabled: false });
    for (const [i, enabled] of [true, false, true].entries()) {
      expect(f.setLimit({ scope: credits, limit: 100, creditsEnabled: enabled }).status).toBe('applied');
      expect(f.read({ ...scope, accountRef: a, includeAccountLimits: true })).toMatchObject({
        accountMoney: { limitVersion: 0 }, accountCredits: { limit: 100, limitVersion: i + 1, creditsEnabled: enabled } });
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
    f.finish(round, { consumptionId: 'round/credits', sourceId: 'end', tokens: {}, model: 'new', basis });
    const closed = f.read({ ...scope, accountRef: a, includeAccountLimits: true });
    expect(closed).toMatchObject({ world: { used: 6, reserved: 0 }, accountMoney: { used: 0, reserved: 0 },
      accountCredits: { limitVersion: 3, creditsEnabled: true, reserved: 80, used: 0 } });
    const sample = { currency: 'CREDIT', balanceMicros: 925, basis: { ...basis, sourceRef: 'official/2', observedAtMs: 110 } };
    f.write(tx => tx.apply(f.budget.observeCredits(tx, a, sample)));
    f.write(tx => expect(f.budget.observeCredits(tx, a, sample).rows).toEqual([]));
    expect(f.balance(credits)).toMatchObject({ used: 75, reserved: 0, basis: sample.basis });
    expect(() => f.write(tx => tx.apply(f.budget.observeCredits(tx, a, { ...sample, currency: 'USD' })))).toThrow('budget.ledger.currency');
    expect(f.db.prepare("SELECT value_json ->> '$.body' AS body FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.kind'='budget.alert'")
      .all().map(r => r.body)).toContain('Codex 的额度已用到 80%。');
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

it('reconciles and accepts a late terminal without releasing a concurrent credits hold twice', () => {
  const f = fixture();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(120);
  try {
    const a = f.register('concurrent', 'subscription');
    const credits: LedgerScope = { kind: 'accountCredits', scopeId: a, currency: 'CREDIT' };
    const sample = (amount: number, observedAtMs: number) => ({ currency: 'CREDIT', balanceMicros: amount, basis: { ...basis, observedAtMs } });
    f.accountState({ accountRef: a, state: 'exhausted', ordinaryUsageAllowed: false, credits: sample(1_000, 100) });
    expect(f.setLimit({ scope: credits, limit: 200, creditsEnabled: true }).status).toBe('applied');
    const one = f.seat('one', a)('one'), two = f.seat('two', a)('two');
    const quote = { estimatedCredits: { currency: 'CREDIT', amount: 80 } };
    const first = f.admit(one, quote);
    if (!first.admitted) throw Error('expected first permit');
    f.write(tx => tx.apply(f.budget.consumePermit(tx, first.permit)));
    expect(f.admit(two, quote).admitted).toBe(true);
    f.write(tx => tx.apply(reconcileReservation(tx, 'round/one', 'lost-host').changes));
    f.finish(one);
    f.finish(one);
    expect(f.balance(credits)).toMatchObject({ reserved: 160, pendingCredits: [{ amount: 80, throughMs: 120 }] });
    f.write(tx => tx.apply(f.budget.observeCredits(tx, a, sample(925, 125))));
    expect(f.balance(credits)).toMatchObject({ used: 75, reserved: 80 });
    f.finish(two, { consumptionId: 'round/two', sourceId: 'end/2', tokens: {}, model: 'new', basis: { ...basis, observedAtMs: 130 } });
    f.write(tx => tx.apply(f.budget.observeCredits(tx, a, sample(850, 135))));
    expect(f.balance(credits)).toMatchObject({ used: 150, reserved: 0 });
  } finally { clock.mockRestore(); f.db.close(); }
});

it('releases a closed credits hold immediately when the official balance already covers the reported terminal time', () => {
  const f = fixture();
  try {
    const a = f.register('balance-first', 'subscription');
    const credits: LedgerScope = { kind: 'accountCredits', scopeId: a, currency: 'CREDIT' };
    f.accountState({ accountRef: a, state: 'exhausted', ordinaryUsageAllowed: false,
      credits: { currency: 'CREDIT', balanceMicros: 1_000, basis: { ...basis, observedAtMs: 100 } } });
    expect(f.setLimit({ scope: credits, limit: 160, creditsEnabled: true }).status).toBe('applied');
    const one = f.seat('one', a)('covered');
    const quote = { estimatedCredits: { currency: 'CREDIT', amount: 80 } };
    expect(f.admit(one, quote).admitted).toBe(true);
    f.write(tx => tx.apply(f.budget.observeCredits(tx, a, { currency: 'CREDIT', balanceMicros: 925, basis: { ...basis, observedAtMs: 110 } })));
    f.finish(one, { consumptionId: 'round/covered', sourceId: 'terminal/105', model: 'new', tokens: {}, basis });
    expect(f.read({ ...scope, accountRef: a, includeAccountLimits: true })).toMatchObject({
      accountMoney: { scope: { currency: 'USD' }, limitVersion: 0 },
      accountCredits: { used: 75, reserved: 0, limitVersion: 1, creditsEnabled: true } });
  } finally { f.db.close(); }
});

it.each([false, true])('keeps the new window hold after rollback settlement or release, pre-index reservations = %s', preIndex => {
  for (const outcome of ['settled', 'released'] as const) {
    const f = fixture();
    try {
      const accountRef = f.register('versions', 'subscription'), windowId = 'short';
      const window: LedgerScope = { kind: 'accountWindow', scopeId: accountRef, windowId };
      const observation = (usedBps: number, at: number) => f.accountState({ accountRef, state: 'available',
        windows: [{ accountRef, windowId, usedBps, basis: { ...basis, observedAtMs: at } }] });
      const quote = { windows: [{ windowId, reservedBps: 1_000 }] };
      const old = f.seat('A', accountRef, false, [windowId])('A'), current = f.seat('B', accountRef, true, [windowId])('B');
      observation(9_000, 100);
      expect(f.admit(old, quote).admitted).toBe(true);
      if (preIndex) {
        const other = f.seat('other-old', accountRef, true, [windowId])('other-old');
        expect(f.admit(other, quote).admitted).toBe(true);
        // Historical reservations and their ledger have no period or per-intent index.
        f.write(tx => {
          for (const id of ['wake/A', 'wake/other-old']) {
            const row = tx.readRow({ domain: 'budget.reservation', id })!;
            tx.apply({ rows: [rowChange('budget.reservation', id, row.version, { ...row.value, windows: quote.windows })] });
          }
          const id = ledgerId(window), row = tx.readRow({ domain: 'budget.ledger', id })!;
          const { windowIntents: _index, ...legacy } = row.value;
          tx.apply({ rows: [rowChange('budget.ledger', id, row.version, legacy)] });
        });
      }
      observation(100, 200);
      expect(f.admit(current, quote).admitted).toBe(true);
      // Stage-1 debits remainingBps on settlement and reservedBps on an unsent release.
      // Both operations preserve fields they do not own and close the original reservation.
      f.write(tx => {
        const ref = { domain: 'budget.reservation', id: 'wake/A' };
        const r = tx.readRow(ref)!;
        const windows = r.value.windows as { windowId: string; reservedBps: number; remainingBps?: number }[];
        for (const w of windows) {
          const id = ledgerId({ kind: 'accountWindow', scopeId: accountRef, windowId: w.windowId });
          const row = tx.readRow({ domain: 'budget.ledger', id })!;
          const amount = outcome === 'settled' ? w.remainingBps ?? w.reservedBps : w.reservedBps;
          tx.apply({ rows: [rowChange('budget.ledger', id, row.version, { ...row.value, reserved: Number(row.value.reserved) - amount })] });
        }
        tx.apply({ rows: [rowChange(ref.domain, ref.id, r.version, { ...r.value, state: outcome })] });
      });
      expect(f.balance(window)).toMatchObject({ used: 100, reserved: 1_000 });
      expect(f.read({ ...scope, accountRef }).accountWindows[0]?.reserved).toBe(1_000);
      f.finish(current);
      expect(f.balance(window)).toMatchObject({ used: 1_100, reserved: 0 });
    } finally { f.db.close(); }
  }
});
