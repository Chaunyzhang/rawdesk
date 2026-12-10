import { expect, it } from 'vitest';
import { ledgerId } from '@rawdesk/budget/limits';
import { reconcileReservation, correctUnsentSettlement, priceUsage } from '@rawdesk/budget/settle';
import type { OpenRoundRejected } from '@rawdesk/contracts/driver';
import type { LedgerScope, WindowReading } from '@rawdesk/contracts/round';
import { basis, boss, comparable, device, editor, fixture, global, scope, tokens } from '../support/world.js';

function alerts(db: ReturnType<typeof fixture>['db']) {
  return db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.kind'='budget.alert' ORDER BY id")
    .all().map(row => {
      const item = JSON.parse(String(row.value_json)) as { itemId: string; status: string; body: string };
      const parts = JSON.parse(item.itemId) as [string, string, number, ...number[]];
      return { itemId: item.itemId, status: item.status, body: item.body, threshold: Number(parts[parts.length - 1]) };
    });
}

it('creates and settles account window ledgers even when omitted from reservation.windows and keeps money pricing intact', () => {
  const f = fixture();
  try {
    const claudeAccount = f.register('claude', 'subscription', 'claude');
    expect(f.setLimit({ scope: { kind: 'accountWindow', scopeId: claudeAccount, windowId: 'five_hour' }, limit: 5000 }).status)
      .toBe('applied');
    const fiveHour: LedgerScope = { kind: 'accountWindow', scopeId: claudeAccount, windowId: 'five_hour' };
    const sevenDay: LedgerScope = { kind: 'accountWindow', scopeId: claudeAccount, windowId: 'seven_day' };
    const coldAdmit = f.admit(f.seat('role', claudeAccount, false, [])('cold-round'), { estimatedMicros: 20 });
    if (!coldAdmit.admitted) throw new Error('expected cold-round to be admitted');
    const { permit } = coldAdmit;

    const readings: WindowReading[] = [
      { accountRef: claudeAccount, windowId: 'five_hour', usedBps: 9500, basis: { kind: 'reported', sourceRef: 'rl-1', observedAtMs: 2000 } },
      { accountRef: claudeAccount, windowId: 'seven_day', usedBps: 8800, basis: { kind: 'reported', sourceRef: 'rl-1', observedAtMs: 2000 } },
    ];
    const meter = {
      parentInclusion: 'independent' as const, meterSequence: 1, rawSourceId: 'raw-1',
      reading: { consumptionId: permit.consumptionId, sourceId: 'usage-r1', model: 'm1', tokens: {}, accountWindows: readings,
        basis: { kind: 'reported' as const, sourceRef: 'rl-1', observedAtMs: 2000 } },
    };
    f.write(tx => {
      tx.apply(f.budget.consumePermit(tx, permit));
      tx.apply(f.budget.recordMeter(tx, meter, undefined));
    });
    // Both five_hour and unreserved seven_day must already be posted from recordMeter alone, before any observeWindows call.
    expect(f.balance(fiveHour)).toMatchObject({ used: 9500, reserved: 0, limit: 5000 });
    expect(f.balance(sevenDay)).toMatchObject({ used: 8800, reserved: 0 });
    expect(alerts(f.db).map(a => ({ status: a.status, threshold: a.threshold }))).toEqual([
      { status: 'open', threshold: 100 },
      { status: 'open', threshold: 80 },
    ]);
    // Live accountState with newer timestamp records windowObservedAtMs without duplicating alerts or perturbing used.
    f.write(tx => tx.apply(f.budget.observeWindows(tx, claudeAccount, readings.map(r => ({
      ...r, basis: { ...r.basis, observedAtMs: 2500 },
    })), {
      role: permit.binding.round.role, worldId: scope.worldId, scope: 'world',
      intentId: permit.intentId, consumptionId: permit.consumptionId, sourceId: 'state-2500',
    })));
    // Replaying same sourceId at terminal does not double count or reduce used.
    f.finish(permit.binding.round, {
      consumptionId: permit.consumptionId, sourceId: 'usage-r1', model: 'm1', tokens: {}, accountWindows: readings,
      basis: { kind: 'reported', sourceRef: 'rl-1', observedAtMs: 2000 },
    });

    expect(f.balance(fiveHour)).toMatchObject({ used: 9500, reserved: 0, limit: 5000 });
    expect(f.balance(sevenDay)).toMatchObject({ used: 8800, reserved: 0 });
    expect(alerts(f.db).map(a => ({ status: a.status, threshold: a.threshold }))).toEqual([
      { status: 'open', threshold: 100 },
      { status: 'open', threshold: 80 },
    ]);

    // Coexisting money ledger on apiKey remains completely separate and price-table accurate.
    expect(f.publish(comparable, boss)).toMatchObject({ status: 'applied' });
    const api = f.register('api', 'apiKey', 'codex');
    const r2 = f.admit(f.seat('api-role', api)('money'), { estimatedMicros: 500 });
    if (!r2.admitted) throw new Error('expected r2 to be admitted');
    const priced = priceUsage('new', tokens, 'USD', basis, 500, comparable);
    f.finish(r2.permit.binding.round, { consumptionId: r2.permit.consumptionId, sourceId: 'money-end', model: 'new', tokens, basis });
    expect(f.balance(global).used).toBe(priced.amount + 20);
    expect(f.balance(fiveHour).used).toBe(9500);
  } finally { f.db.close(); }
});

it('updates budget.ledger during live rounds via observeWindows, blocks new dispatches while keeping running rounds, and preserves readings on 429', () => {
  const f = fixture();
  try {
    const a = f.register('sub', 'subscription', 'claude');
    const fiveHour: LedgerScope = { kind: 'accountWindow', scopeId: a, windowId: 'five_hour' };
    expect(f.setLimit({ scope: fiveHour, limit: 5000 }).status).toBe('applied');

    const r1 = f.seat('live', a, false, ['five_hour'])('r1');
    const admit1 = f.admit(r1, { windows: [{ windowId: 'five_hour', reservedBps: 1 }] });
    if (!admit1.admitted) throw new Error('expected r1 to be admitted');
    const source = {
      role: r1.role, worldId: scope.worldId, scope: 'world' as const,
      intentId: admit1.permit.intentId, consumptionId: admit1.permit.consumptionId, sourceId: 'live-1',
    };

    // 84% triggers only the 80% warning and leaves subsequent dispatches admitted.
    f.write(tx => tx.apply(f.budget.observeWindows(tx, a, [
      { accountRef: a, windowId: 'five_hour', usedBps: 4200, basis: { kind: 'reported', sourceRef: 's-84', observedAtMs: 100 } },
    ], source)));
    expect(alerts(f.db).map(a => a.threshold)).toEqual([80]);

    // Stale lower reading and empty window reading (e.g. 429 cooldown without windows) must not wipe or falsely reset.
    f.write(tx => tx.apply(f.budget.observeWindows(tx, a, [
      { accountRef: a, windowId: 'five_hour', usedBps: 100, basis: { kind: 'reported', sourceRef: 'stale', observedAtMs: 50 } },
    ], source)));
    f.write(tx => tx.apply(f.budget.observeWindows(tx, a, [], source)));
    expect(f.balance(fiveHour)).toMatchObject({ used: 4200, reserved: 1 });

    // 95% fires the 100% brake alert immediately while r1 is still open and blocks a new concurrent role.
    f.write(tx => tx.apply(f.budget.observeWindows(tx, a, [
      { accountRef: a, windowId: 'five_hour', usedBps: 9500, basis: { kind: 'reported', sourceRef: 's-95', observedAtMs: 200 } },
    ], { ...source, sourceId: 'live-2' })));
    expect(alerts(f.db).map(a => a.threshold).sort((x, y) => x - y)).toEqual([80, 100]);

    const r2 = f.admit(f.seat('blocked', a, false, ['five_hour'])('r2'), { windows: [{ windowId: 'five_hour', reservedBps: 1 }] });
    expect(r2).toMatchObject({ admitted: false, exhausted: [fiveHour] });

    // Running r1 can still finish cleanly and settle to used=9500, reserved=0.
    f.finish(r1, {
      consumptionId: admit1.permit.consumptionId, sourceId: 'end-r1', model: 'm1', tokens: {},
      accountWindows: [{ accountRef: a, windowId: 'five_hour', usedBps: 9500, basis: { kind: 'reported', sourceRef: 's-95', observedAtMs: 200 } }],
      basis: { kind: 'reported', sourceRef: 's-95', observedAtMs: 200 },
    });
    expect(f.balance(fiveHour)).toMatchObject({ used: 9500, reserved: 0 });
  } finally { f.db.close(); }
});

it('resets alerts on a new window cycle and isolates window ledgers across accounts', () => {
  const f = fixture();
  try {
    const a1 = f.register('claude-a', 'subscription', 'claude');
    const a2 = f.register('claude-b', 'subscription', 'claude');
    const w1: LedgerScope = { kind: 'accountWindow', scopeId: a1, windowId: 'five_hour' };
    const w2: LedgerScope = { kind: 'accountWindow', scopeId: a2, windowId: 'five_hour' };
    expect(f.setLimit({ scope: w1, limit: 5000 }).status).toBe('applied');
    expect(f.setLimit({ scope: w2, limit: 5000 }).status).toBe('applied');

    const r1 = f.seat('worker', a1, false, ['five_hour'])('a1-r1');
    const a1r1 = f.admit(r1, { windows: [{ windowId: 'five_hour', reservedBps: 1 }] });
    if (!a1r1.admitted) throw new Error('expected a1-r1 to be admitted');
    f.finish(r1, {
      consumptionId: a1r1.permit.consumptionId, sourceId: 'end-a1', model: 'm1', tokens: {},
      accountWindows: [{ accountRef: a1, windowId: 'five_hour', usedBps: 9500, basis: { kind: 'reported', sourceRef: 'hi', observedAtMs: 100 } }],
      basis: { kind: 'reported', sourceRef: 'hi', observedAtMs: 100 },
    });
    expect(f.admit(f.seat('worker2', a1, false, ['five_hour'])('a1-r2'), { windows: [{ windowId: 'five_hour', reservedBps: 1 }] }).admitted).toBe(false);
    expect(f.admit(f.seat('switched', a2, false, ['five_hour'])('a2-r1'), { windows: [{ windowId: 'five_hour', reservedBps: 1 }] }).admitted).toBe(true);

    // Lower official reading from a live observation triggers a new windowCycle and resolves the prior brake alert.
    f.write(tx => tx.apply(f.budget.observeWindows(tx, a1, [
      { accountRef: a1, windowId: 'five_hour', usedBps: 200, basis: { kind: 'reported', sourceRef: 'reset', observedAtMs: 300 } },
    ], {
      role: r1.role, worldId: scope.worldId, scope: 'world',
      intentId: a1r1.permit.intentId, consumptionId: a1r1.permit.consumptionId, sourceId: 'probe-reset',
    })));
    expect(f.balance(w1)).toMatchObject({ used: 200, reserved: 0, windowCycle: 1 });
    expect(alerts(f.db).filter(a => a.itemId.includes(ledgerId(w1)) && a.threshold === 100).every(a => a.status === 'resolved')).toBe(true);
    expect(f.admit(f.seat('worker3', a1, false, ['five_hour'])('a1-r3'), { windows: [{ windowId: 'five_hour', reservedBps: 1 }] }).admitted).toBe(true);

    // Rejecting an unsent round does not disturb an unaffected window ledger.
    const rReject = f.seat('unsent', a2, false, ['five_hour'])('a2-unsent');
    const a2r2 = f.admit(rReject, { windows: [{ windowId: 'five_hour', reservedBps: 1 }] });
    if (!a2r2.admitted) throw new Error('expected a2-r2 to be admitted');
    f.write(tx => {
      tx.apply(f.budget.consumePermit(tx, a2r2.permit));
      tx.apply(reconcileReservation(tx, a2r2.permit.consumptionId, 'lost').changes);
    });
    const rejection: OpenRoundRejected = {
      kind: 'driver.openRejected', dispatch: 'notSent', attemptId: a2r2.permit.binding.round.attemptId, permitId: a2r2.permit.permitId,
      header: { protocolMajor: 1, requestId: a2r2.permit.intentId, sender: device, receiver: device, connectionGeneration: 1, engineLaunchId: 'engine' },
      error: { code: 'HOST_OFFLINE', retry: 'none', location: 'execution.openRound', correlationId: a2r2.permit.intentId },
    };
    f.write(tx => tx.apply(correctUnsentSettlement(tx, a2r2.permit, rejection)));
    expect(f.balance(w2).used).toBe(0);
    expect(editor.subjectId).toBe('catalog-editor');
  } finally { f.db.close(); }
});
