import { expect, it, vi } from 'vitest';
import type { RoundPermit, OpenRoundRejected } from '@rawdesk/contracts/driver';
import { load, rows, type Transaction } from '../delivery/world-round-fixture.js';
const { fixture, basis, device, global } = await load('packages/command-runtime/test/stage-2/task-32/fixture.ts');
const { correctUnsentSettlement, reconcileReservation } = await load('packages/domains/budget/src/settle.ts');
const { releaseUnsent } = await load('packages/domains/budget/src/reserve.ts');

function refusal(permit: RoundPermit): OpenRoundRejected {
  return { kind: 'driver.openRejected', dispatch: 'notSent', attemptId: permit.binding.round.attemptId, permitId: permit.permitId,
    header: { protocolMajor: 1, requestId: permit.intentId, sender: device, receiver: device, connectionGeneration: 1, engineLaunchId: 'engine' },
    error: { code: 'HOST_OFFLINE', retry: 'none', location: 'execution.openRound', correlationId: permit.intentId } };
}

it('a child meter covered by its parent precludes a refund before and after estimated settlement', () => {
  const f = fixture();
  try {
    const account = f.register('worker', 'apiKey');
    const { permit } = f.admit(f.seat('role', account)('metered-child'), { estimatedMicros: 20 });
    const meter = { parentInclusion: 'included', parentSourceId: 'parent', child: true, rawSourceId: 'raw-child', meterSequence: 1,
      reading: { consumptionId: permit.consumptionId, sourceId: 'child', model: 'new', basis, tokens: { input: 3 } } };
    f.write((tx: Transaction) => {
      tx.apply(f.budget.consumePermit(tx, permit));
      tx.apply(f.budget.recordMeter(tx, meter));
    });
    expect(() => f.write((tx: Transaction) => tx.apply(releaseUnsent(tx, permit, refusal(permit))))).toThrow();
    expect(f.balance(global)).toMatchObject({ reserved: 20, used: 0 });
    f.write((tx: Transaction) => tx.apply(reconcileReservation(tx, permit.consumptionId, 'lost').changes));
    expect(() => f.write((tx: Transaction) => tx.apply(correctUnsentSettlement(tx, permit, refusal(permit))))).toThrow();
    expect(f.balance(global)).toMatchObject({ reserved: 0, used: 20 });
  } finally { f.db.close(); }
});

it('an old terminal and replayed quota reading clear only the original window hold', () => {
  const f = fixture();
  try {
    const account = f.register('calendar', 'subscription');
    const scope = { kind: 'accountWindow', scopeId: account, windowId: 'short' };
    const sample = (usedBps: number, observedAtMs: number) => ({ accountRef: account, windowId: 'short', usedBps,
      basis: { ...basis, observedAtMs } });
    const read = (usage: number, time: number) => f.accountState({ state: 'available', accountRef: account, windows: [sample(usage, time)] });
    read(8500, 200);
    const oldRound = f.seat('old-seat', account, false, ['short'])('old-cycle');
    const { permit } = f.admit(oldRound, { windows: [{ windowId: 'short', reservedBps: 500 }] });
    f.write((tx: Transaction) => tx.apply(f.budget.consumePermit(tx, permit)));
    read(100, 300);
    f.admit(f.seat('new-seat', account, false, ['short'])('new-cycle'), { windows: [{ windowId: 'short', reservedBps: 1200 }] });
    const before = f.balance(scope);
    const reading = { consumptionId: permit.consumptionId, sourceId: 'old-reading', model: 'new', tokens: {},
      basis: { ...basis, observedAtMs: 250 }, accountWindows: [sample(9100, 250)] };
    f.finish(oldRound);
    for (let n = 0; n < 2; n++) f.write((tx: Transaction) => tx.apply(f.budget.correct(tx, reading)));
    expect(before).toMatchObject({ windowCycle: 1, used: 100, reserved: 1200 });
    expect(f.balance(scope)).toEqual(before);
    expect(rows(f.db, 'budget.reservation').find(r => r.permit.consumptionId === permit.consumptionId)?.windows)
      .toMatchObject([{ remainingBps: 0 }]);
  } finally { f.db.close(); }
});
it.each(['pending', 'first-balance', 'official-decrease'])('reverses only the original credit estimate at %s', mode => {
  const f = fixture(), clock = vi.spyOn(Date, 'now').mockReturnValue(200);
  try {
    const account = f.register('credits', 'subscription'), scope = { kind: 'accountCredits', scopeId: account, currency: 'CREDIT' };
    expect(f.setLimit({ scope, creditsEnabled: true, limit: 1000 }).status).toBe('applied');
    const balance = (amount: number, time: number) => ({ currency: 'CREDIT', balanceMicros: amount, basis: { ...basis, observedAtMs: time } });
    f.accountState({ state: 'exhausted', accountRef: account, ordinaryUsageAllowed: false,
      ...(mode === 'official-decrease' && { credits: balance(400, 100) }) });
    const admit = (id: string, amount: number) => f.admit(f.seat(id, account)(id), { estimatedMicros: 20,
      estimatedCredits: { amount, currency: 'CREDIT' } }).permit;
    const original = admit('original', 60);
    admit('unrelated', 15);
    f.write((tx: Transaction) => {
      tx.apply(f.budget.consumePermit(tx, original));
      tx.apply(reconcileReservation(tx, original.consumptionId, 'abandoned', 'abandoned').changes);
    });
    if (mode !== 'pending') f.write((tx: Transaction) => tx.apply(f.budget.observeCredits(tx, account, balance(330, 300))));
    const reject = () => f.write((tx: Transaction) => tx.apply(correctUnsentSettlement(tx, original, refusal(original))));
    expect(f.balance(scope)).toMatchObject({ used: mode === 'pending' ? 0 : mode === 'first-balance' ? 60 : 70,
      reserved: mode === 'pending' ? 75 : 15 });
    reject(); reject();
    expect(f.balance(scope)).toMatchObject({ used: mode === 'official-decrease' ? 70 : 0, reserved: 15 });
    expect(rows(f.db, 'budget.posting').filter(p => p.scope.kind === 'accountCredits').map(p => p.amount))
      .toEqual(mode === 'first-balance' ? [-60] : []);
    expect(rows(f.db, 'budget.permitUse')).toHaveLength(1);
    expect(rows(f.db, 'budget.reservation').find(r => r.permit.intentId === original.intentId)).toMatchObject({ state: 'settled', netMicros: 0 });
  } finally { clock.mockRestore(); f.db.close(); }
});

it.each(['estimate', 'covered', 'new-cycle'])('late refusal updates the window only while its estimate is outstanding (%s)', mode => {
  const f = fixture();
  try {
    const account = f.register('subscription', 'subscription'), scope = { kind: 'accountWindow', scopeId: account, windowId: 'short' };
    const official = (usedBps: number, observedAtMs: number) => f.accountState({ state: 'available', accountRef: account,
      windows: [{ accountRef: account, windowId: 'short', usedBps, basis: { ...basis, observedAtMs } }] });
    const admit = (id: string, bps: number) => f.admit(f.seat(id, account, false, ['short'])(id), {
      windows: [{ windowId: 'short', reservedBps: bps }] }).permit;
    official(2400, 100);
    const original = admit('original-window', 500);
    f.write((tx: Transaction) => {
      tx.apply(f.budget.consumePermit(tx, original));
      tx.apply(reconcileReservation(tx, original.consumptionId, 'lost-host').changes);
    });
    if (mode !== 'estimate') official(mode === 'covered' ? 3200 : 100, 200);
    admit('next-window', 1200);
    const reject = () => f.write((tx: Transaction) => tx.apply(correctUnsentSettlement(tx, original, refusal(original))));
    reject(); reject();
    expect(f.balance(scope)).toMatchObject({ used: mode === 'estimate' ? 2400 : mode === 'covered' ? 3200 : 100, reserved: 1200 });
    expect(rows(f.db, 'budget.posting').filter(p => p.scope.kind === 'accountWindow').map(p => p.amount)).toEqual(mode === 'estimate' ? [500, -500] : [500]);
  } finally { f.db.close(); }
});
