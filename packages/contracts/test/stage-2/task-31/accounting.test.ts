import { expect, it } from 'vitest';
import type { ConsumptionDetail, PublishedPriceTable } from '@rawdesk/contracts/accounting';
import { operations as accounting } from '@rawdesk/contracts/accounting/operations';
import { getValidator } from '@rawdesk/contracts/accounting/validate';
import { operations as owner } from '@rawdesk/contracts/owner/operations';
import { getValidator as legacyOwner } from '@rawdesk/contracts/owner/validate';
import { operations as round } from '@rawdesk/contracts/round/operations';
import { getValidator as legacyRound } from '@rawdesk/contracts/round/validate';

const target = { deviceId: 'mac', instanceId: 'test', worldId: 'studio' };
const envelope = { protocolMajor: 1, commandId: 'change', target };
const proof = { signature: 'signed', challenge: { challengeId: 'challenge', controlId: 'control', world: target,
  expiresAtMs: 10, request: { operation: 'budget.setLimit', operationDigest: 'a'.repeat(64), targetId: 'limit', targetVersion: 0 } } };
const rates = { input: 2, output: 12, cacheRead: 1, cacheCreation: 3 };
const table: PublishedPriceTable = { vendor: 'vendor', currency: 'USD', version: 'v2', sourceRef: 'catalog',
  tokensPerUnit: 1_000_000, effectiveFromMs: 100, effectiveUntilMs: 200, models: [{ model: 'new', rates }] };
const money = { kind: 'accountMoney', scopeId: 'account', currency: 'USD' };
const credits = { kind: 'accountCredits', scopeId: 'account', currency: 'CREDIT' };
const window = { kind: 'accountWindow', scopeId: 'account', windowId: 'weekly' };

it('keeps one entry per operation and routes account limits and detailed reads only to accounting-aware handlers', () => {
  expect(Object.keys(accounting)).toEqual(['pricing.publish']);
  expect(accounting['pricing.publish']).toMatchObject({ cli: ['pricing', 'publish'], mcp: 'pricing_publish', callers: ['owner', 'role'] });
  expect(owner['budget.setLimit'].callers).toEqual(['trustedOwner']);
  expect(round['budget.read'].kind).toBe('query');

  const read = { ...envelope, method: 'budget.read', params: { scope: 'node', worldId: 'studio', scopeId: 'b', accountRef: 'account' } };
  expect(legacyRound()(read)).toBe(true);
  expect(getValidator()(read)).toBe(true);
  for (const fields of [{ consumptionId: 'c' }, { includeAccountLimits: true }]) {
    const query = { ...read, params: { ...read.params, ...fields } };
    expect(getValidator()(query)).toBe(true);
    expect(legacyRound()(query)).toBe(false);
  }
  expect(getValidator()({ ...read, params: { scope: 'world', worldId: 'studio', consumptionId: 'c' } })).toBe(true);

  const set = (limit: object) => ({ ...envelope, method: 'budget.setLimit', expectedVersion: 0, params: { limit, proof } });
  for (const rule of [{ scope: window, limit: 10000 }, { scope: { ...money, kind: 'node' }, limit: 0 }]) {
    expect(legacyOwner()(set(rule))).toBe(true);
    expect(getValidator()(set(rule))).toBe(true);
  }
  for (const rule of [{ scope: money, limit: 10 }, { scope: credits, limit: 0 },
    { scope: credits, limit: 50, creditsEnabled: true }]) {
    expect(getValidator()(set(rule))).toBe(true);
    expect(legacyOwner()(set(rule))).toBe(false);
  }
  for (const rule of [{ scope: money, limit: 1, creditsEnabled: false }, { scope: { ...credits, windowId: 'w' }, limit: 1 },
    { scope: { ...window, currency: 'USD' }, limit: 100 }, { scope: window, limit: 10001 },
    { scope: credits, creditsEnabled: true }, { scope: { kind: 'accountCredits', scopeId: 'account' }, limit: 1 }]) {
    expect(getValidator()(set(rule))).toBe(false);
  }
});

it('requires all four fixed-point rates and preserves the original estimate, source watermark, unknowns and signed delta', () => {
  const publish = (table: object) => getValidator()({ ...envelope, method: 'pricing.publish', params: { table } });
  expect(publish(table)).toBe(true);
  expect(publish({ ...table, tokensPerUnit: 1000 })).toBe(false);
  for (const bad of [{ input: 1, output: 1 }, { ...rates, cacheRead: -1 }, { ...rates, output: 0.5 }]) {
    expect(publish({ ...table, models: [{ model: 'new', rates: bad }] })).toBe(false);
  }
  const basis = { kind: 'reported', observedAtMs: 120, sourceRef: 'frame' } as const;
  const originalEstimate = { amount: 120, basis: { ...basis, kind: 'estimated', reason: 'no comparable price', confidence: 'low' } } as const;
  const meter = { reading: { consumptionId: 'c', model: 'new', sourceId: 's', basis, tokens: { input: 20, output: 0 } },
    rawSourceId: 'frame', rawTokens: { input: 50 }, meterSequence: 5, parentInclusion: 'unknown' } as const;
  const posting = { consumptionId: 'c', sourceId: 'amend', scope: { kind: 'world', scopeId: 'studio', currency: 'USD' },
    kind: 'correction', amount: -40, basis, pricingVersion: 'v2', repricing: { previousNetMicros: 120, recalculatedMicros: 80 } } as const;
  const detail: ConsumptionDetail = { consumptionId: 'c', accountRef: 'account', currency: 'USD', model: 'new',
    originalEstimate, usage: [meter], postings: [posting], priceTables: [table] };
  const snapshot = { accountWindows: [], commitSequence: 4, world: { scope: posting.scope, used: 80, correction: -40, reserved: 0, limitVersion: 0 },
    consumption: detail };
  const validate = getValidator('#/definitions/AccountingSnapshot');
  expect(validate(snapshot)).toBe(true);
  expect(legacyRound(round['budget.read'].result)(snapshot)).toBe(false);
  expect(snapshot.consumption.usage[0]!.reading.tokens).not.toHaveProperty('cacheRead');
  const accountSnapshot = { ...snapshot, accountMoney: { ...snapshot.world, scope: money, limitVersion: 4 },
    accountCredits: { ...snapshot.world, scope: credits, limitVersion: 7, creditsEnabled: true } };
  expect(validate(accountSnapshot)).toBe(true);
  expect(legacyRound(round['budget.read'].result)(accountSnapshot)).toBe(false);
  const evidence = getValidator('#/definitions/UsageEvidence');
  expect(evidence({ ...meter, parentInclusion: 'included' })).toBe(false);
  for (const parentInclusion of ['included', 'independent', 'unknown']) {
    expect(evidence({ ...meter, parentSourceId: 'parent', parentInclusion })).toBe(true);
  }
  const { pricingVersion: _version, ...unversioned } = posting;
  expect(getValidator('round.json#/definitions/BudgetPosting')(unversioned)).toBe(false);
  expect(validate({ ...snapshot, accountMoney: { ...snapshot.world, scope: credits } })).toBe(false);
});

it('shares the original consumption ID across token-priced ledgers and keeps credits and windows on their own units', () => {
  const validate = getValidator('round.json#/definitions/BudgetPosting');
  const posting = { consumptionId: 'round/one', sourceId: 'catalog-v2', kind: 'correction', amount: -2,
    basis: { kind: 'reported', observedAtMs: 120, sourceRef: 'frame' }, pricingVersion: 'v2' };
  const repricing = { previousNetMicros: 8, recalculatedMicros: 6 };
  for (const scope of [{ ...money, kind: 'node', scopeId: 'books' }, { ...money, kind: 'world', scopeId: 'studio' }, money]) {
    expect(validate({ ...posting, scope, repricing })).toBe(true);
  }
  for (const scope of [credits, { ...credits, currency: 'USD' }, window]) {
    expect(validate({ ...posting, scope, repricing })).toBe(false);
    expect(validate({ ...posting, scope })).toBe(true);
  }
});
