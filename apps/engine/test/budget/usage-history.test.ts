import { expect, it, onTestFinished } from 'vitest';
import { priceTableRef } from '@rawdesk/command-runtime/pricing-ports';
import type { UsageHistory } from '@rawdesk/contracts/accounting';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { modelSourceId, type UsageReading } from '@rawdesk/contracts/round';
import { priceCatalog } from '@rawdesk/budget/prices';
import type { StoredReservation } from '@rawdesk/budget/reserve';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { sessionReadContext, worldReaders } from '../../src/runtime/readers.js';
import { account, business, editor, fixture, host, owner, studio, world } from '../support/world.js';

// Rates are currency millionths per million tokens: each input token costs 1 millionth, each output token 2.
const rates = { input: 1_000_000, output: 2_000_000, cacheRead: 100_000, cacheCreation: 1_250_000 };

function harness() {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  onTestFinished(() => db.close());
  const f = fixture(db);
  const snap = snapshotReader(db);
  const reader = worldReaders({ instance: host, launch: 'unit' } as never, { localOwner: () => true } as never, {} as never)['budget.usageHistory']!;
  const roundAccount = f.write(tx => {
    const registered = registerAccount(tx, { driverId: 'claude', authMode: 'subscription', configRef: 'cfg-local', execution: host });
    tx.apply(registered.changes);
    const table = { vendor: 'claude', currency: 'USD', version: 'v1', effectiveFromMs: 0, sourceRef: 'prices/v1',
      tokensPerUnit: 1_000_000, models: [{ model: account.model, rates }] };
    tx.apply({ rows: [
      { ref: priceTableRef(table), expectedVersion: 0, next: { version: 1, value: table } },
      { ref: priceCatalog('claude', 'USD'), expectedVersion: 0, next: { version: 1, value: { tableIds: [priceTableRef(table).id] } } },
    ] });
    return { ...account, accountRef: registered.result.accountRef };
  });
  let sequence = 0;
  async function history(params: Record<string, number> = {}, caller: unknown = owner): Promise<UsageHistory> {
    const command: WireCommandEnvelope = { protocolMajor: 1, commandId: 'usage-' + ++sequence, method: 'budget.usageHistory', target: world, params };
    const context = { ...sessionReadContext(world, async query => snap(query)), caller } as never;
    for await (const view of reader(command, context)) return view as UsageHistory;
    throw new Error('No budget.usageHistory result');
  }
  async function reservation(consumptionId: string) {
    const view = await snap({ domains: ['budget.reservation'] });
    return view.rows.map(row => row.row.value as StoredReservation).find(r => r.permit.consumptionId === consumptionId)!;
  }
  function startRound(messageId: string) {
    expect(f.post(business('a'), messageId, studio, editor).status).toBe('received');
    const opened = f.open(editor, business('a'), studio, true, roundAccount);
    f.accept(opened.frame);
    return opened;
  }
  function report(consumptionId: string, sourceId: string, observedAtMs: number, tokens: UsageReading['tokens']) {
    const reading: UsageReading = { consumptionId, sourceId, sourceSequence: observedAtMs, model: account.model, pricingVersion: 'v1',
      tokens, basis: { kind: 'reported', sourceRef: sourceId, observedAtMs } };
    f.write(tx => tx.apply(f.budget.correct(tx, reading)));
  }
  return { f, history, reservation, startRound, report };
}

it('counts a model subtotal instead of the request reports it replaces', async () => {
  const h = harness();
  const { frame } = h.startRound('first');
  const { consumptionId } = frame.permit;
  h.report(consumptionId, 'request-1', 2_000, { input: 10_000, output: 1_000, cacheRead: 0, cacheCreation: 0 });
  h.report(consumptionId, 'request-2', 3_000, { input: 5_000, output: 500, cacheRead: 0, cacheCreation: 0 });
  h.report(consumptionId, modelSourceId(consumptionId, account.model), 4_000, { input: 16_000, output: 2_000, cacheRead: 10_000, cacheCreation: 0 });
  h.f.finish(frame);

  const { rounds, commitSequence } = await h.history();
  expect(commitSequence).toBeGreaterThan(0);
  expect(rounds).toHaveLength(1);
  const [round] = rounds;
  expect(round).toMatchObject({
    consumptionId, roleId: editor.roleId, scope: 'node', scopeId: 'a', model: account.model, vendor: 'claude',
    state: 'settled', currency: 'USD', estimated: false, startedAtMs: 1, endedAtMs: 4_000,
    // 16 000 + 2 × 2 000 + 0.1 × 10 000; reading the cache instead of input saved 0.9 × 10 000.
    models: [{ model: account.model, independent: false, tokens: { input: 16_000, output: 2_000, cacheRead: 10_000, cacheCreation: 0 },
      amount: 21_000, unpriced: false, cacheSaved: 9_000 }],
  });
  expect(round!.amount).toBe((await h.reservation(consumptionId)).netMicros);
});

it('sums request reports while a round runs, filters by start time and answers only the owner', async () => {
  const h = harness();
  const { frame } = h.startRound('running');
  const { consumptionId } = frame.permit;
  h.report(consumptionId, 'request-1', 2_000, { input: 10_000, output: 1_000, cacheRead: 0, cacheCreation: 0 });
  h.report(consumptionId, 'request-2', 3_000, { input: 5_000, output: 500, cacheRead: 0, cacheCreation: 0 });

  const [round] = (await h.history()).rounds;
  expect(round).toMatchObject({ state: 'reserved', endedAtMs: 3_000,
    models: [{ model: account.model, tokens: { input: 15_000, output: 1_500, cacheRead: 0, cacheCreation: 0 }, amount: 18_000, cacheSaved: 0 }] });
  expect(round!.amount).toBe((await h.reservation(consumptionId)).meteredMicros);

  expect((await h.history({ fromMs: 1, untilMs: 2 })).rounds).toHaveLength(1);
  expect((await h.history({ fromMs: 2 })).rounds).toEqual([]);
  expect((await h.history({ untilMs: 1 })).rounds).toEqual([]);

  const role = { source: host, principal: 'role', subjectId: editor.roleId, sourceGeneration: 1 };
  await expect(h.history({}, role)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
});
