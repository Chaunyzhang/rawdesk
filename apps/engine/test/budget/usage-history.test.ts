import { expect, it, onTestFinished } from 'vitest';
import { priceTableRef } from '@rawdesk/command-runtime/pricing-ports';
import type { ReadUsageHistoryParams, UsageHistory } from '@rawdesk/contracts/accounting';
import { getValidator } from '@rawdesk/contracts/accounting/validate';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { modelSourceId, type UsageReading } from '@rawdesk/contracts/round';
import { priceCatalog } from '@rawdesk/budget/prices';
import { readUsageHistory, usageHistoryReadDomains } from '@rawdesk/budget/history';
import type { StoredReservation } from '@rawdesk/budget/reserve';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { sessionReadContext, worldReaders } from '../../src/runtime/readers.js';
import { usageHistoryView } from '../../src/runtime/usage-history.js';
import { account, business, editor, fixture, host, owner, studio, world } from '../support/world.js';

// Rates are currency millionths per million tokens: each input token costs 1 millionth, each output token 2.
const rates = { input: 1_000_000, output: 2_000_000, cacheRead: 100_000, cacheCreation: 1_250_000 };

function harness() {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  onTestFinished(() => db.close());
  const f = fixture(db);
  const snap = snapshotReader(db);
  const reader = worldReaders({ instance: host, launch: 'unit' } as never, { localOwner: () => true } as never, {
    finalReader: () => ({ request: ({ params }: { params: ReadUsageHistoryParams }) => usageHistoryView(db, world, params) }),
  } as never)['budget.usageHistory']!;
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
  async function history(params: ReadUsageHistoryParams = {}, caller: unknown = owner): Promise<UsageHistory> {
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
  const summary = await h.history({ fromMs: 0, untilMs: 2, dayBoundariesMs: [0, 2] });
  expect(summary).toEqual({ commitSequence, rounds: [], days: [{ startedAtMs: 0, inputTokens: 16_000, outputTokens: 2_000,
    cacheTokens: 10_000, currency: 'USD', amount: round!.amount, workMs: 3_999 }] });
  expect(getValidator('#/definitions/UsageHistory')(summary)).toBe(true);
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

  expect(await h.history({ fromMs: 1, untilMs: 2 })).toEqual(await h.history());
  expect((await h.history({ fromMs: 2 })).rounds).toEqual([]);
  expect((await h.history({ untilMs: 1 })).rounds).toEqual([]);
  await expect(h.history({ dayBoundariesMs: [10, 9] })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

  const role = { source: host, principal: 'role', subjectId: editor.roleId, sourceGeneration: 1 };
  await expect(h.history({}, role)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
});

it('selects only linked evidence and keeps repriced independent child usage across date boundaries', () => {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  onTestFinished(() => db.close());
  const insert = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,1)');
  const add = (domain: string, id: string, value: object) => insert.run(domain, id, JSON.stringify(value));
  const selected = 'c,"x"';
  for (const [consumptionId, observedAtMs] of [[selected, 10], [selected + '1', 11]] as const) {
    const permit = { intentId: consumptionId, consumptionId, binding: { scope: 'world', worldId: world.worldId, round: { role: editor } } };
    add('budget.reservation', consumptionId, { permit, basis: { observedAtMs }, vendor: 'claude', currency: 'USD', state: 'settled', netMicros: 17 });
    const id = JSON.stringify([consumptionId, 'child']);
    const basis = { observedAtMs: 999, kind: 'reported' };
    const reading = { consumptionId, sourceId: 'child', model: 'm', tokens: { input: 1, cacheRead: 10 }, basis };
    add('budget.usageSource', id, { evidenceId: 'amended/' + id });
    add('budget.usage', id, { reading, basis, amount: 1, parentInclusion: 'independent' });
    add('budget.usage', 'amended/' + id, { reading, basis, amount: 2, pricingVersion: 'v2', pricedModel: 'm', repricesEvidenceId: id });
    add('budget.modelUsage', JSON.stringify(['independent', modelSourceId(consumptionId, 'm')]), { amount: 17, unpriced: 0 });
  }
  for (const version of ['v1', 'v2']) add('budget.priceTable', JSON.stringify(['claude', 'USD', version]),
    { vendor: 'claude', currency: 'USD', version, models: [{ model: 'm', rates }] });
  const read = snapshotReader(db);
  const params = { fromMs: 10, untilMs: 11 };
  const history = usageHistoryView(db, world, params);
  expect(history).toEqual(readUsageHistory(world, params, read({ domains: usageHistoryReadDomains })));
  expect(history.rounds).toMatchObject([{ consumptionId: selected, endedAtMs: 999,
    models: [{ independent: true, amount: 17, cacheSaved: 9 }] }]);
  const summary = usageHistoryView(db, world, { dayBoundariesMs: [10, 11] });
  expect(summary.days).toEqual([{ startedAtMs: 10, inputTokens: 1, outputTokens: 0, cacheTokens: 10,
    workMs: 989, currency: 'USD', amount: 17 }]);
  expect(summary.rounds).toMatchObject([{ consumptionId: selected + '1', models: [{ cacheSaved: 9 }] }]);
});

it('combines aggregate pages across 23 and 25 hour days without dropping detail at the final boundary', () => {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  onTestFinished(() => db.close());
  const insert = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,1)');
  const hour = 3_600_000;
  const binding = { scope: 'world', worldId: world.worldId, round: { role: editor } };
  for (let i = 0; i < 513; i++) {
    const id = String(i).padStart(3, '0');
    const permit = { intentId: id, consumptionId: id, binding };
    const observedAtMs = i < 511 ? 23 * hour - 1 : (i === 511 ? 23 : 48) * hour;
    const source = JSON.stringify([id, 'report']);
    const basis = { observedAtMs: observedAtMs + 10, kind: 'reported' };
    const reading = { consumptionId: id, sourceId: 'report', model: 'm', tokens: { input: 1, output: i }, basis };
    insert.run('budget.reservation', id, JSON.stringify({ permit, basis: { observedAtMs }, currency: 'USD', state: 'settled', netMicros: 1 }));
    insert.run('budget.usageSource', source, JSON.stringify({ evidenceId: source }));
    insert.run('budget.usage', source, JSON.stringify({ reading, basis, amount: 1 }));
  }
  const result = usageHistoryView(db, world, { dayBoundariesMs: [0, 23 * hour, 48 * hour] });
  expect(result.days).toMatchObject([{ startedAtMs: 0, amount: 511, inputTokens: 511, outputTokens: 510 * 511 / 2, workMs: 5110 },
    { startedAtMs: 23 * hour, amount: 1, outputTokens: 511 }]);
  expect(result.rounds).toMatchObject([{ consumptionId: '512', models: [{ tokens: { output: 512 } }] }]);
  const full = snapshotReader(db)({ domains: usageHistoryReadDomains });
  expect(usageHistoryView(db, world, {})).toEqual(readUsageHistory(world, {}, full));
});
