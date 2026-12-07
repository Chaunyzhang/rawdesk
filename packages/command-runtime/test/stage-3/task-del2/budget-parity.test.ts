import { expect, it, vi } from 'vitest';
import type { PublishedPriceTable } from '@rawdesk/contracts/accounting';
import type { RoundTerminal } from '@rawdesk/contracts/driver';
import type { LedgerScope, RoundRef } from '@rawdesk/contracts/round';
import { ledgerId, readBudget, readLedger } from '@rawdesk/budget/limits';
import { repriceConsumption, type PricingHistory } from '@rawdesk/budget/prices';
import { consumePermit, releaseUnsentPermit, reserve } from '@rawdesk/budget/reserve';
import { correct, reconcileReservation, settle } from '@rawdesk/budget/settle';
import { prepareRepricing } from '../../../src/pricing-ports.js';
import { basis, business, device, fixture, global, scope, world } from '../../stage-2/task-32/fixture.js';

// Frozen baseline captured against unmodified f280e38 before removing rollback-window
// compatibility fields (retiredWindowReserved / windowIntents / budgetHistoryView).
const expectedBaseline = {
  afterReserveR1: [
    { used: 0, reserved: 10 },
    { used: 0, reserved: 10 },
    { used: 0, reserved: 10 },
  ],
  afterInterimMeterR1: [
    { used: 0, reserved: 20 },
    { used: 0, reserved: 20 },
    { used: 0, reserved: 20 },
  ],
  afterInFlightRepriceR1: [
    { used: 0, reserved: 40 },
    { used: 0, reserved: 40 },
    { used: 0, reserved: 40 },
  ],
  afterSettleR1: [
    { used: 40, reserved: 0 },
    { used: 40, reserved: 0 },
    { used: 40, reserved: 0 },
  ],
  afterReserveR2: {
    balances: [
      { used: 40, reserved: 50, notified: 80 },
      { used: 40, reserved: 50, notified: undefined },
      { used: 40, reserved: 50, notified: 80 },
    ],
    thresholds: [
      { kind: 'node', threshold: 80 },
      { kind: 'accountMoney', threshold: 80 },
    ],
  },
  afterReleaseR2: [
    { used: 40, reserved: 0 },
    { used: 40, reserved: 0 },
    { used: 40, reserved: 0 },
  ],
  windowAfterW1W2: { used: 8500, reserved: 1500, windowCycle: undefined, notified: 100 },
  windowAfterRolloverW3: { used: 100, reserved: 1200, windowCycle: 1, notified: undefined },
  windowAfterLateSettleAndPriorRelease: { used: 100, reserved: 1200, windowCycle: 1 },
  windowAfterSettleW3: { used: 1300, reserved: 0, windowCycle: 1 },
  creditsAfterObservation: { used: 75, reserved: 0 },
};

it('produces bit-for-bit identical reserve, in-flight meter, reprice, settle, release, rollover and credits results', () => {
  const f = fixture();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(405);
  try {
    const accountMoney = f.register('acct-money', 'apiKey');
    const accountWindow = f.register('acct-window', 'subscription');
    const accountCredits = f.register('acct-credits', 'subscription');

    const accM: LedgerScope = { kind: 'accountMoney', scopeId: accountMoney, currency: 'USD' };
    const accW: LedgerScope = { kind: 'accountWindow', scopeId: accountWindow, windowId: 'short' };
    const accC: LedgerScope = { kind: 'accountCredits', scopeId: accountCredits, currency: 'CREDIT' };
    const moneyScopes = [business, global, accM];

    const table1: PublishedPriceTable = {
      vendor: 'codex', currency: 'USD', sourceRef: 'catalog', version: 'v1',
      effectiveFromMs: 0, effectiveUntilMs: 1000, tokensPerUnit: 1_000_000,
      models: [{ model: 'new', rates: { input: 1_000_000, output: 2_000_000, cacheRead: 0, cacheCreation: 0 } }],
    };
    const table2: PublishedPriceTable = {
      ...table1, version: 'v2',
      models: [{ model: 'new', rates: { input: 2_000_000, output: 4_000_000, cacheRead: 0, cacheCreation: 0 } }],
    };

    const history: PricingHistory = (_tx, domain, id) => {
      const path = domain === 'budget.usage' ? '$.reading.consumptionId' : '$.consumptionId';
      const rows = id === undefined ? f.db.prepare('SELECT value_json FROM current_rows WHERE domain=?').all(domain) :
        f.db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND json_extract(value_json,?)=?').all(domain, path, id);
      return rows.map(r => JSON.parse(String(r.value_json)));
    };

    expect(f.setLimit({ scope: business, limit: 100 }).status).toBe('applied');
    expect(f.setLimit({ scope: global, limit: 200 }).status).toBe('applied');
    expect(f.setLimit({ scope: accM, limit: 100 }).status).toBe('applied');
    expect(f.setLimit({ scope: accW, limit: 10_000 }).status).toBe('applied');
    expect(f.setLimit({ scope: accC, limit: 150, creditsEnabled: true }).status).toBe('applied');

    const moneyBalances = () => moneyScopes.map(s => {
      const b = f.balance(s);
      return { used: b.used, reserved: b.reserved };
    });

    const mkBinding = (accountRef: string, id: string, windows: string[] = []) => ({
      round: { role: { ...world, roleId: 'worker-' + id }, occupancyGeneration: 1, sessionId: 's/' + id, roundId: id, attemptId: id },
      scope: 'node' as const, worldId: world.worldId, scopeId: 'books', execution: device, accountRef, accountConfigVersion: '1', accountWindowIds: windows,
      model: 'new', driverVersion: '1', settingsVersion: '1', relationVersion: 1, ruleVersion: 0, grantVersion: 0,
    });

    const mkTerminal = (round: RoundRef, sourceRef: string, reading?: RoundTerminal['reading']): RoundTerminal => ({
      header: { sender: device, receiver: device, connectionGeneration: 1, engineLaunchId: 'engine',
        protocolMajor: 1, requestId: sourceRef },
      kind: 'driver.terminal', sourceRef, state: 'completed', activityVersion: 1,
      target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
      ...(reading && { reading }),
    });

    // 1. Reserve -> interim meter raises moneyHold -> in-flight reprice raises moneyHold -> settle
    const r1Binding = mkBinding(accountMoney, 'r1');
    const r1 = f.write(tx => {
      const d = reserve(tx, {
        intentId: 'i/r1', binding: r1Binding, currency: 'USD',
        estimatedMicros: 10, tokens: { input: 4, output: 3 }, windows: [], basis,
      }, { vendor: 'codex', authMode: 'apiKey' });
      if (!d.admitted) throw Error('expected r1 admitted');
      tx.apply(d.changes);
      tx.apply(consumePermit(tx, d.permit));
      return d.permit;
    });
    expect(moneyBalances()).toEqual(expectedBaseline.afterReserveR1);

    f.write(tx => tx.apply(correct(tx, {
      consumptionId: r1.consumptionId, sourceId: 'm1', sourceSequence: 1, model: 'new',
      tokens: { input: 10, output: 5 }, basis: { ...basis, observedAtMs: 110 },
    }, () => table1)));
    expect(moneyBalances()).toEqual(expectedBaseline.afterInterimMeterR1);

    const repriced = f.write(tx => {
      const changes = repriceConsumption(tx, r1.consumptionId, table2, history,
        (billedAtMs, quote) => prepareRepricing(tx, table2, billedAtMs, quote));
      tx.apply(changes);
      return changes;
    });
    expect(repriced.rows.length).toBeGreaterThan(0);
    expect(moneyBalances()).toEqual(expectedBaseline.afterInFlightRepriceR1);

    f.write(tx => tx.apply(settle(tx, r1.consumptionId, mkTerminal(r1Binding.round, 'end/r1'), () => table2)));
    expect(moneyBalances()).toEqual(expectedBaseline.afterSettleR1);

    // 2. Reserve triggers 80% threshold -> third reserve rejected -> unsent release returns exact hold
    const r2 = f.write(tx => {
      const d = reserve(tx, {
        intentId: 'i/r2', binding: mkBinding(accountMoney, 'r2'), currency: 'USD',
        estimatedMicros: 50, windows: [], basis,
      }, { vendor: 'codex', authMode: 'apiKey' });
      if (!d.admitted) throw Error('expected r2 admitted');
      tx.apply(d.changes);
      return d;
    });
    expect(moneyScopes.map(s => {
      const b = f.balance(s);
      return { used: b.used, reserved: b.reserved, notified: b.notified };
    })).toEqual(expectedBaseline.afterReserveR2.balances);
    expect(r2.changes.events.filter(e => e.kind === 'budget.threshold').map(e => ({
      kind: (e.data as { scope: LedgerScope; threshold: number }).scope.kind,
      threshold: (e.data as { scope: LedgerScope; threshold: number }).threshold,
    }))).toEqual(expectedBaseline.afterReserveR2.thresholds);

    const r3 = f.write(tx => reserve(tx, {
      intentId: 'i/r3', binding: mkBinding(accountMoney, 'r3'), currency: 'USD',
      estimatedMicros: 20, windows: [], basis,
    }, { vendor: 'codex', authMode: 'apiKey' }));
    expect(r3).toMatchObject({ admitted: false, exhausted: [business, accM] });

    f.write(tx => tx.apply(releaseUnsentPermit(tx, r2.permit, { interruptCommandId: 'cancel/r2' })));
    expect(moneyBalances()).toEqual(expectedBaseline.afterReleaseR2);

    // 3. Account window: 80% + 100% alerts -> window rollover -> late settle & prior release -> settle current
    const windowSample = (usedBps: number, observedAtMs: number) =>
      ({ accountRef: accountWindow, windowId: 'short', usedBps, basis: { ...basis, observedAtMs } });
    const w1Binding = mkBinding(accountWindow, 'w1', ['short']);
    const w1 = f.write(tx => {
      const d = reserve(tx, {
        intentId: 'i/w1', binding: w1Binding, currency: 'USD',
        estimatedMicros: 0, windows: [{ windowId: 'short', reservedBps: 1000 }], basis,
      }, { vendor: 'codex', authMode: 'subscription', status: {
        accountRef: accountWindow, state: 'available', windows: [windowSample(8500, 200)],
      } });
      if (!d.admitted) throw Error('expected w1 admitted');
      tx.apply(d.changes);
      tx.apply(consumePermit(tx, d.permit));
      return d.permit;
    });
    const w2 = f.write(tx => {
      const d = reserve(tx, {
        intentId: 'i/w2', binding: mkBinding(accountWindow, 'w2', ['short']), currency: 'USD',
        estimatedMicros: 0, windows: [{ windowId: 'short', reservedBps: 500 }], basis,
      }, { vendor: 'codex', authMode: 'subscription' });
      if (!d.admitted) throw Error('expected w2 admitted');
      tx.apply(d.changes);
      return d.permit;
    });
    const w1w2 = f.balance(accW);
    expect({ used: w1w2.used, reserved: w1w2.reserved, windowCycle: w1w2.windowCycle, notified: w1w2.notified })
      .toEqual(expectedBaseline.windowAfterW1W2);

    const w3Binding = mkBinding(accountWindow, 'w3', ['short']);
    const w3 = f.write(tx => {
      const d = reserve(tx, {
        intentId: 'i/w3', binding: w3Binding, currency: 'USD',
        estimatedMicros: 0, windows: [{ windowId: 'short', reservedBps: 1200 }], basis,
      }, { vendor: 'codex', authMode: 'subscription', status: {
        accountRef: accountWindow, state: 'available', windows: [windowSample(100, 300)],
      } });
      if (!d.admitted) throw Error('expected w3 admitted');
      tx.apply(d.changes);
      tx.apply(consumePermit(tx, d.permit));
      return d.permit;
    });
    const afterRollover = f.balance(accW);
    expect({ used: afterRollover.used, reserved: afterRollover.reserved, windowCycle: afterRollover.windowCycle, notified: afterRollover.notified })
      .toEqual(expectedBaseline.windowAfterRolloverW3);

    // Confirm no rollback-window fields are stored on the rolled-over window ledger.
    const rawWindowLedger = f.write(tx => tx.readRow({ domain: 'budget.ledger', id: ledgerId(accW) })!.value);
    expect(rawWindowLedger).not.toHaveProperty('retiredWindowReserved');
    expect(rawWindowLedger).not.toHaveProperty('windowIntents');

    // Prior-window late settlement and unsent release do not disturb current windowCycle 1.
    f.write(tx => tx.apply(settle(tx, w1.consumptionId, mkTerminal(w1Binding.round, 'end/w1', {
      consumptionId: w1.consumptionId, sourceId: 'late-w1', model: 'new', tokens: {}, basis,
      accountWindows: [windowSample(9800, 250)],
    }), () => table2)));
    f.write(tx => tx.apply(releaseUnsentPermit(tx, w2, { interruptCommandId: 'cancel/w2' })));
    expect(f.balance(accW)).toMatchObject(expectedBaseline.windowAfterLateSettleAndPriorRelease);
    const snapshot = readBudget(world, 'USD', { ...scope, accountRef: accountWindow }, {
      rows: f.db.prepare("SELECT domain,id,version,value_json FROM current_rows WHERE domain IN ('budget.limit','budget.ledger')").all()
        .map(r => ({ ref: { domain: String(r.domain), id: String(r.id) }, row: { version: Number(r.version), value: JSON.parse(String(r.value_json)) } })),
      watermark: 1,
    });
    expect(snapshot.accountWindows).toContainEqual(expect.objectContaining({
      scope: accW, used: 100, reserved: 1200,
    }));

    f.write(tx => tx.apply(settle(tx, w3.consumptionId, mkTerminal(w3Binding.round, 'end/w3'), () => table2)));
    expect(f.balance(accW)).toMatchObject(expectedBaseline.windowAfterSettleW3);

    // 4. Credits hold -> reconcile -> official balance observation
    const c1 = f.write(tx => {
      const d = reserve(tx, {
        intentId: 'i/c1', binding: mkBinding(accountCredits, 'c1'), currency: 'USD',
        estimatedMicros: 0, estimatedCredits: { currency: 'CREDIT', amount: 80 }, windows: [], basis,
      }, { vendor: 'codex', authMode: 'subscription', status: {
        accountRef: accountCredits, state: 'exhausted', ordinaryUsageAllowed: false,
        credits: { currency: 'CREDIT', balanceMicros: 1000, basis: { ...basis, observedAtMs: 400 } },
      } });
      if (!d.admitted) throw Error('expected c1 admitted');
      tx.apply(d.changes);
      tx.apply(consumePermit(tx, d.permit));
      return d.permit;
    });
    f.write(tx => tx.apply(reconcileReservation(tx, c1.consumptionId, 'reconcile/c1').changes));
    f.write(tx => tx.apply(f.budget.observeCredits(tx, accountCredits, {
      currency: 'CREDIT', balanceMicros: 925, basis: { ...basis, sourceRef: 'credits/410', observedAtMs: 410 },
    })));
    expect(f.balance(accC)).toMatchObject(expectedBaseline.creditsAfterObservation);
    expect(f.write(tx => readLedger(tx, accC).value)).toMatchObject(expectedBaseline.creditsAfterObservation);
  } finally {
    clock.mockRestore();
    f.db.close();
  }
});
