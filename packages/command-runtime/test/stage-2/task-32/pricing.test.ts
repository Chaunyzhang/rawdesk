import { expect, it } from 'vitest';
import type { MeterReading } from '@rawdesk/contracts/driver';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { execute } from '../../../src/execute.js';
import { setPriceSourceGrant } from '../../../src/pricing-commands.js';
import { basis, boss, business, company, comparable, device, editor, exact, fixture, global, ordinary, scope, tokens } from './fixture.js';

it('publishes only for an owner-authorized source and binds an immutable version to its vendor and currency', () => {
  const f = fixture();
  try {
    for (const actor of [editor, ordinary]) {
      expect(() => f.write(tx => tx.apply(setPriceSourceGrant(tx, actor, undefined, 'catalog', editor.subjectId, true)))).toThrow('pricing.sourceGrant');
    }
    expect(f.publish(comparable, editor)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(f.publish({ ...comparable, version: 'owner-published' }, ordinary)).toMatchObject({ status: 'applied' });
    expect(() => f.write(tx => tx.apply(setPriceSourceGrant(tx, editor, f.control, 'catalog', editor.subjectId, true)))).toThrow();
    expect(execute(f.writer, { protocolMajor: 1, method: 'pricing.publish', target: company, commandId: 'self', params: {
      table: comparable, grant: { sourceRef: 'catalog', subjectId: editor.subjectId } } }, editor, f.handler))
      .toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    f.write(tx => tx.apply(setPriceSourceGrant(tx, boss, f.control, 'catalog', editor.subjectId, true)));
    expect(f.publish({ ...comparable, sourceRef: 'other' }, editor)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(f.publish({ ...comparable, effectiveUntilMs: 99 }, editor)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    const first = f.publish(comparable, editor, 'publish');
    expect(first).toMatchObject({ status: 'applied' });
    expect(f.publish(comparable, editor, 'publish')).toEqual(first);
    expect(f.publish({ ...exact, version: comparable.version }, editor)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    f.write(tx => tx.apply(setPriceSourceGrant(tx, boss, f.control, 'catalog', editor.subjectId, false)));
    expect(f.publish(exact, editor)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  } finally { f.db.close(); }
});

it('revalues each original ledger once and charges a later revision and a different late request at the new rate', () => {
  const f = fixture();
  try {
    const account = f.register('api', 'apiKey');
    const money = { kind: 'accountMoney', scopeId: account, currency: 'USD' } as const;
    const rounds = [f.seat('writer', account)('same'), f.seat('ceo', account, true)('other')];
    expect(f.publish(comparable).status).toBe('applied');
    const reading = (id: string) => ({ consumptionId: 'round/' + id, sourceId: 'request-5', sourceSequence: 5, model: 'new', tokens, basis });
    const detail = (id: string) => f.read({ ...scope, consumptionId: 'round/' + id }).consumption!;
    for (const round of rounds) {
      expect(f.admit(round, { tokens }).admitted).toBe(true);
      expect(detail(round.attemptId).originalEstimate).toMatchObject({ amount: 6, tokens, pricedModel: 'B', pricingVersion: 'listed' });
      // A quotes 1.95, B quotes 5.70. Taking the highest rate for each component would give 6.75.
      f.finish(round);
      f.write(tx => tx.apply(f.budget.correct(tx, reading(round.attemptId))));
    }
    expect(f.balance(business).used).toBe(6);
    expect(f.balance(global).used).toBe(12);
    expect(f.balance(money).used).toBe(12);
    expect(f.publish({ ...exact, version: 'next-period', effectiveFromMs: 110, effectiveUntilMs: 120 }).status).toBe('applied');
    expect(f.publish({ ...exact, vendor: 'agy' }).status).toBe('applied');
    expect(f.balance(global).used).toBe(12);
    expect(f.publish(exact).status).toBe('applied');
    expect(f.publish(exact).status).toBe('applied');
    expect([business, global, money].map(s => f.balance(s).used)).toEqual([3, 6, 6]); // 2.5 rounds half up to 3.
    for (const [id, ledgerCount] of [['same', 3], ['other', 2]] as const) {
      const d = detail(id);
      expect(d.priceTables).toEqual(expect.arrayContaining([comparable, exact]));
      expect(d.priceTables).toHaveLength(2);
      expect(d.usage).toEqual([expect.objectContaining({ reading: reading(id), amount: 6, pricedModel: 'B' })]);
      const corrections = d.postings.filter(p => p.repricing);
      expect(corrections).toHaveLength(ledgerCount);
      for (const row of corrections) expect(row).toMatchObject({ consumptionId: 'round/' + id, amount: -3, pricingVersion: 'public',
        repricing: { previousNetMicros: 6, recalculatedMicros: 3 } });
    }
    for (const [id, sourceId, output] of [['same', 'request-5', 6], ['other', 'request-7', 2]] as const) {
      const late = { ...reading(id), sourceSequence: 7, sourceId, pricingVersion: 'listed', tokens: { ...tokens, output } };
      f.write(tx => tx.apply(f.budget.correct(tx, late)));
      f.write(tx => expect(f.budget.correct(tx, late).rows).toEqual([]));
    }
    expect([business, global, money].map(s => f.balance(s).used)).toEqual([4, 9, 9]);
    expect(detail('same').postings.at(-1)).toMatchObject({ amount: 1, pricingVersion: 'public' });
    expect(detail('other').postings.at(-1)).toMatchObject({ amount: 2, pricingVersion: 'public' });
    expect(detail('same').originalEstimate.amount).toBe(6);
  } finally { f.db.close(); }
});

it('retains raw child evidence, bills the parent and independent deltas, and reconciles a local estimate without a comparable rate', () => {
  const f = fixture();
  try {
    const account = f.register('agy-profile', 'subscription', 'agy');
    const round = f.seat('editor', account)('usage');
    const consumptionId = 'round/usage';
    const initial = { ...basis, kind: 'estimated' as const, reason: '上轮本机估值', confidence: 'low' as const };
    expect(f.admit(round, { basis: initial, tokens }).admitted).toBe(true);
    const observe = (sourceId: string, sequence: number, parentInclusion: MeterReading['parentInclusion'], parentSourceId?: string) => {
      const meter = { rawSourceId: 'step/' + sequence, meterSequence: sequence, parentInclusion, ...(parentSourceId && { parentSourceId }),
        reading: { consumptionId, sourceId, sourceSequence: sequence, model: 'new', basis, tokens } };
      f.write(tx => tx.apply(f.budget.recordMeter(tx, meter, tokens)));
      f.write(tx => expect(f.budget.recordMeter(tx, meter, tokens).rows).toEqual([]));
    };
    observe('parent', 10, 'unknown');
    observe('already-counted', 12, 'included', 'parent');
    observe('unproven', 13, 'unknown', 'parent');
    observe('separate', 11, 'independent', 'parent'); // Independent source delivered out of order.
    f.finish(round);
    expect(f.balance(business)).toMatchObject({ used: 11, basis: { kind: 'estimated', confidence: 'low' } });
    const table = { ...exact, vendor: 'agy', models: [{ model: 'new', rates: {
      input: 1_000_000, output: 2_000_000, cacheRead: 3_000_000, cacheCreation: 4_000_000,
    } }] } satisfies typeof exact;
    expect(f.publish(table).status).toBe('applied');
    const d = f.read({ ...scope, consumptionId }).consumption!;
    expect(d.originalEstimate).toMatchObject({ amount: 11, tokens, basis: { kind: 'estimated', observedAtMs: 105, confidence: 'low' } });
    expect(d.usage).toHaveLength(4);
    for (const evidence of d.usage) {
      expect(evidence.rawTokens).toEqual(tokens);
      expect(evidence.rawSourceId).toBe('step/' + evidence.meterSequence);
      if (['already-counted', 'unproven'].includes(evidence.reading.sourceId)) expect(evidence).not.toHaveProperty('amount');
    }
    expect(d.priceTables).toEqual([table]);
    // 2×1 + 3×2 + 2×3 + 1×4 = 18 per billable source. The original 11 is still visible.
    expect(f.balance(business).used).toBe(36);
    expect(d.postings.filter(p => p.repricing).map(p => p.amount)).toEqual([25, 25]);
    observe('parent', 10, 'unknown');
    expect(f.balance(global).used).toBe(36);
  } finally { f.db.close(); }
});

it('keeps unlinked child evidence and adds only independent children to the original parent total and its repricing', () => {
  const f = fixture();
  try {
    const round = f.seat('parent', f.register('parent', 'apiKey'))('children');
    const consumptionId = 'round/children';
    expect(f.publish(comparable).status).toBe('applied');
    expect(f.admit(round, { tokens }).admitted).toBe(true);
    const reading = { consumptionId, sourceId: 'parent-total', model: 'new', tokens, basis };
    const child = (parentInclusion: MeterReading['parentInclusion'], meterSequence: number) => ({
      child: true as const, parentInclusion, meterSequence, rawSourceId: 'step/' + meterSequence,
      reading: { ...reading, sourceId: 'child/' + meterSequence },
    });
    expect(() => f.write(tx => tx.apply(f.budget.recordMeter(tx, child('included', 1), tokens)))).toThrow('budget.meter.parentSourceId');
    for (const meter of [child('unknown', 2), child('independent', 3)]) {
      f.write(tx => tx.apply(f.budget.recordMeter(tx, meter, tokens)));
      f.write(tx => expect(f.budget.recordMeter(tx, meter, tokens).rows).toEqual([]));
    }
    f.finish(round, reading);
    expect(f.balance(global).used).toBe(12);
    expect(f.publish(exact).status).toBe('applied');
    const detail = f.read({ ...scope, consumptionId }).consumption!;
    const pending = detail.usage.find(e => e.parentInclusion === 'unknown')!;
    expect(pending.rawSourceId).toBe('step/2');
    expect(pending).not.toHaveProperty('parentSourceId');
    expect(pending).not.toHaveProperty('amount');
    expect(detail.usage.map(e => e.reading.sourceId).sort()).toEqual(['child/2', 'child/3', 'parent-total']);
    expect(detail.postings.filter(p => p.scope.kind === 'company' && p.repricing)).toMatchObject([{ amount: -6 }]);
    expect(f.balance(global).used).toBe(6);
  } finally { f.db.close(); }
});

it('compares all applicable models across partial catalogs, using the newest rates for each model and the winning source', () => {
  const f = fixture();
  try {
    const account = f.register('catalogs', 'apiKey');
    const supplement = { ...exact, sourceRef: 'single-model-source' };
    for (const table of [comparable, supplement, { ...comparable, vendor: 'agy', version: 'other' },
      { ...comparable, currency: 'EUR', version: 'other-currency' },
      { ...comparable, effectiveFromMs: 0, effectiveUntilMs: 100, version: 'expired' }]) expect(f.publish(table).status).toBe('applied');
    const seat = f.seat('unknown', account, false, [], 0, 'unlisted');
    const first = seat('catalog1');
    expect(f.admit(first, { tokens }).admitted).toBe(true);
    const usage = { consumptionId: 'round/catalog1', sourceId: 'receipt', model: 'unlisted', tokens, basis };
    f.finish(first, usage);
    const detail = f.read({ ...scope, consumptionId: usage.consumptionId }).consumption!;
    for (const quote of [detail.originalEstimate, ...detail.usage]) {
      expect(quote).toMatchObject({ amount: 6, pricedModel: 'B', pricingVersion: comparable.version,
        basis: { reason: expect.stringContaining(comparable.sourceRef) } });
    }
    expect(detail.priceTables).toEqual([comparable]);
    const cheaperB: typeof exact = { ...exact, version: 'B-revision', sourceRef: 'revised-B', models: [{ ...exact.models[0]!, model: 'B',
      rates: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } }] };
    expect(f.publish(cheaperB).status).toBe('applied');
    const second = seat('catalog2');
    expect(f.admit(second, { tokens }).admitted).toBe(true);
    expect(f.read({ ...scope, consumptionId: 'round/catalog2' }).consumption?.originalEstimate)
      .toMatchObject({ amount: 3, pricedModel: 'new', pricingVersion: supplement.version, basis: { reason: expect.stringContaining(supplement.sourceRef) } });
  } finally { f.db.close(); }
});

it('returns the published price for a consumption admitted before account registration', () => {
  const f = fixture();
  try {
    const config = { driverId: 'codex', configRef: 'legacy', authMode: 'subscription' as const, execution: device };
    const account = f.write(tx => registerAccount(tx, config).result.accountRef);
    expect(f.publish(exact).status).toBe('applied');
    const round = f.seat('legacy', account)('legacy');
    expect(f.admit(round, { tokens }).admitted).toBe(true);
    expect(f.write(tx => tx.readRow({ domain: 'budget.reservation', id: 'wake/legacy' })?.value)).not.toHaveProperty('vendor');
    expect(f.register(config.configRef, config.authMode)).toBe(account);
    f.finish(round, { consumptionId: 'round/legacy', sourceId: 'original-report', tokens, basis, model: 'new' });
    const detail = f.read({ ...scope, consumptionId: 'round/legacy' }).consumption!;
    expect(detail).toMatchObject({ originalEstimate: { amount: 11, tokens }, usage: [{ amount: 3, pricingVersion: exact.version }],
      priceTables: [exact] });
  } finally { f.db.close(); }
});
