import { expect, it } from 'vitest';
import { ledgerId } from '@rawdesk/budget/limits';
import { reconcileReservation, correctUnsentSettlement } from '@rawdesk/budget/settle';
import type { OpenRoundRejected } from '@rawdesk/contracts/driver';
import type { LedgerScope, WindowReading } from '@rawdesk/contracts/round';
import { basis, boss, comparable, device, fixture, global, scope, tokens } from '../support/world.js';

function alerts(db: ReturnType<typeof fixture>['db']) {
  return db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.kind'='budget.alert' ORDER BY id")
    .all().map(row => {
      const item = JSON.parse(String(row.value_json)) as { itemId: string; status: string; body: string };
      const parts = JSON.parse(item.itemId) as [string, string, number, ...number[]];
      return { itemId: item.itemId, ledgerKey: parts[1], status: item.status, body: item.body, threshold: Number(parts[parts.length - 1]) };
    });
}

it('creates and settles account window ledgers even when omitted from reservation.windows and keeps apiKey money pricing separate', () => {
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
    // Both five_hour and unreserved seven_day must already be posted from recordMeter alone.
    expect(f.balance(fiveHour)).toMatchObject({ used: 9500, reserved: 0, limit: 5000 });
    expect(f.balance(sevenDay)).toMatchObject({ used: 8800, reserved: 0 });
    expect(alerts(f.db).map(a => ({ status: a.status, threshold: a.threshold }))).toEqual([
      { status: 'open', threshold: 100 },
      { status: 'open', threshold: 80 },
    ]);
    // Terminal without accountWindows preserves reported readings.
    f.finish(permit.binding.round);
    expect(f.balance(fiveHour)).toMatchObject({ used: 9500, reserved: 0, basis: { kind: 'reported' } });
    expect(f.balance(sevenDay)).toMatchObject({ used: 8800, reserved: 0, basis: { kind: 'reported' } });

    // Coexisting money ledger on apiKey remains completely separate, hardcoded against comparable's rate table,
    // and ignores anomalous accountWindows on an apiKey round.
    expect(f.publish(comparable, boss)).toMatchObject({ status: 'applied' });
    const api = f.register('api', 'apiKey', 'codex');
    const r2 = f.admit(f.seat('api-role', api)('money'), { estimatedMicros: 500 });
    if (!r2.admitted) throw new Error('expected r2 to be admitted');
    // comparable model B: (2*200_000 + 3*1_600_000 + 2*200_000 + 1*100_000) / 1_000_000 = 5.7 -> rounded 6, plus cold-round 20 = 26.
    f.finish(r2.permit.binding.round, {
      consumptionId: r2.permit.consumptionId, sourceId: 'money-end', model: 'new', tokens, basis,
      accountWindows: [{ accountRef: api, windowId: 'five_hour', usedBps: 7777, basis }],
    });
    expect(f.balance(global).used).toBe(26);
    expect(f.balance(fiveHour).used).toBe(9500);
    expect(f.read({ ...scope, accountRef: api }).accountWindows).toEqual([]);
  } finally { f.db.close(); }
});

it('covers held bps cleanly for Codex accountState-only rounds and Claude accountState-before-usage near 100% without false brake', () => {
  const f = fixture();
  try {
    // 1. Codex / probe sequence: only observeWindows (9500) during live round, then terminal with NO accountWindows.
    const codex = f.register('codex', 'subscription', 'codex');
    const codexFive: LedgerScope = { kind: 'accountWindow', scopeId: codex, windowId: 'five_hour' };
    expect(f.setLimit({ scope: codexFive, limit: 5000 }).status).toBe('applied');
    const codexRound = f.seat('codex-worker', codex, false, ['five_hour'])('codex-r1');
    const cAdmit = f.admit(codexRound, { windows: [{ windowId: 'five_hour', reservedBps: 1 }] });
    if (!cAdmit.admitted) throw new Error('expected codex-r1 to be admitted');
    f.write(tx => {
      tx.apply(f.budget.consumePermit(tx, cAdmit.permit));
      tx.apply(f.budget.observeWindows(tx, codex, [
        { accountRef: codex, windowId: 'five_hour', usedBps: 9500, basis: { kind: 'reported', sourceRef: 'codex-state', observedAtMs: 2500 } },
      ], {
        role: codexRound.role, worldId: scope.worldId, scope: 'world',
        intentId: cAdmit.permit.intentId, consumptionId: cAdmit.permit.consumptionId, sourceId: 'codex-state',
      }));
    });
    expect(f.balance(codexFive)).toMatchObject({ used: 9500, reserved: 0, basis: { kind: 'reported', sourceRef: 'codex-state' } });
    f.finish(codexRound);
    expect(f.balance(codexFive)).toMatchObject({ used: 9500, reserved: 0, basis: { kind: 'reported', sourceRef: 'codex-state' } });

    // 2. Claude sequence near limit (limit=5000, reserved=1, reported=4999):
    // FIRST driver.accountState, THEN driver.usage (same observedAtMs=2500), THEN terminal with no accountWindows.
    const claude = f.register('claude-near', 'subscription', 'claude');
    const claudeFive: LedgerScope = { kind: 'accountWindow', scopeId: claude, windowId: 'five_hour' };
    expect(f.setLimit({ scope: claudeFive, limit: 5000 }).status).toBe('applied');
    const r1 = f.seat('claude-near-role', claude, false, ['five_hour'])('near-r1');
    const admit1 = f.admit(r1, { windows: [{ windowId: 'five_hour', reservedBps: 1 }] });
    if (!admit1.admitted) throw new Error('expected near-r1 to be admitted');
    const sample4999: WindowReading = { accountRef: claude, windowId: 'five_hour', usedBps: 4999,
      basis: { kind: 'reported', sourceRef: 'rl-near', observedAtMs: 2500 } };
    f.write(tx => {
      tx.apply(f.budget.consumePermit(tx, admit1.permit));
      tx.apply(f.budget.observeWindows(tx, claude, [sample4999], {
        role: r1.role, worldId: scope.worldId, scope: 'world',
        intentId: admit1.permit.intentId, consumptionId: admit1.permit.consumptionId, sourceId: 'rl-near',
      }));
    });
    expect(f.balance(claudeFive)).toMatchObject({ used: 4999, reserved: 0 });
    expect(alerts(f.db).filter(a => a.ledgerKey === ledgerId(claudeFive)).map(a => a.threshold)).toEqual([80]);

    f.write(tx => tx.apply(f.budget.correct(tx, {
      consumptionId: admit1.permit.consumptionId, sourceId: 'usage-near', model: 'm1', tokens: {},
      accountWindows: [sample4999], basis: { kind: 'reported', sourceRef: 'rl-near', observedAtMs: 2500 },
    })));
    f.finish(r1);
    expect(f.balance(claudeFive)).toMatchObject({ used: 4999, reserved: 0, basis: { kind: 'reported', sourceRef: 'rl-near' } });
    expect(alerts(f.db).filter(a => a.ledgerKey === ledgerId(claudeFive)).map(a => a.threshold)).toEqual([80]);
    expect(f.admit(f.seat('claude-r2', claude, false, ['five_hour'])('near-r2'),
      { windows: [{ windowId: 'five_hour', reservedBps: 1 }] }).admitted).toBe(true);
  } finally { f.db.close(); }
});

it('updates budget.ledger during live rounds, blocks concurrent dispatches while keeping running rounds, and ignores stale or empty 429 readings', () => {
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

    // Stale lower reading and empty window reading (e.g. 429 cooldown without windows) must not wipe or falsely reset.
    f.write(tx => {
      tx.apply(f.budget.consumePermit(tx, admit1.permit));
      tx.apply(f.budget.observeWindows(tx, a, [
        { accountRef: a, windowId: 'five_hour', usedBps: 4200, basis: { kind: 'reported', sourceRef: 's-84', observedAtMs: 100 } },
      ], source));
    });
    expect(alerts(f.db).map(a => a.threshold)).toEqual([80]);

    f.write(tx => tx.apply(f.budget.observeWindows(tx, a, [
      { accountRef: a, windowId: 'five_hour', usedBps: 100, basis: { kind: 'reported', sourceRef: 'stale', observedAtMs: 50 } },
    ], source)));
    f.write(tx => tx.apply(f.budget.observeWindows(tx, a, [], source)));
    expect(f.balance(fiveHour)).toMatchObject({ used: 4200, reserved: 0 });

    // 95% fires the 100% brake alert immediately while r1 is still open and blocks a new concurrent role.
    f.write(tx => tx.apply(f.budget.observeWindows(tx, a, [
      { accountRef: a, windowId: 'five_hour', usedBps: 9500, basis: { kind: 'reported', sourceRef: 's-95', observedAtMs: 200 } },
    ], { ...source, sourceId: 'live-2' })));
    expect(alerts(f.db).map(a => a.threshold).sort((x, y) => x - y)).toEqual([80, 100]);

    const r2 = f.admit(f.seat('blocked', a, false, ['five_hour'])('r2'), { windows: [{ windowId: 'five_hour', reservedBps: 1 }] });
    expect(r2).toMatchObject({ admitted: false, exhausted: [fiveHour] });

    f.finish(r1);
    expect(f.balance(fiveHour)).toMatchObject({ used: 9500, reserved: 0, basis: { kind: 'reported' } });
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
    const resolved100 = alerts(f.db).filter(a => a.ledgerKey === ledgerId(w1) && a.threshold === 100);
    expect(resolved100).toHaveLength(1);
    expect(resolved100[0]!.status).toBe('resolved');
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
  } finally { f.db.close(); }
});
