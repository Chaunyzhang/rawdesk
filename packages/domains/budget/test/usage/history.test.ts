import { expect, it } from 'vitest';
import { readUsageHistory } from '../../src/history.js';

const world = { deviceId: 'd', instanceId: 'i', worldId: 'w' };
const binding = { worldId: 'w', scope: 'world', round: { role: { ...world, roleId: 'r' } } };
const reservation = { permit: { consumptionId: 'c', binding }, basis: { observedAtMs: 10 }, vendor: 'codex', currency: 'USD' };
const row = (domain: string, id: string, value: Record<string, unknown>) => ({ ref: { domain, id }, row: { value, version: 1 } });
function report(sourceId: string, model: string, tokens: object) {
  const id = JSON.stringify(['c', sourceId]);
  const reading = { consumptionId: 'c', sourceId, model, tokens, basis: { observedAtMs: 11, kind: 'reported' } };
  return [row('budget.usageSource', id, { evidenceId: id }), row('budget.usage', id, {
    reading, basis: reading.basis, amount: 1, pricingVersion: 'v', pricedModel: model,
  })] as const;
}

it('keeps unknown counters and cache savings absent when only part of a model has measurements', () => {
  const { rounds } = readUsageHistory(world, {}, { watermark: 1, rows: [
    row('budget.reservation', 'r', reservation),
    row('budget.priceTable', '["codex","USD","v"]', { models: [{ model: 'm', rates: { input: 1000000, cacheRead: 0 } }] }),
    ...report('one', 'm', { input: 4, output: 2, cacheRead: 3 }),
    ...report('two', 'm', { input: 5, output: 0, cacheCreation: 0 }),
  ] });
  expect(rounds[0]!.models[0]!.tokens).toEqual({ input: 9, output: 2 });
  expect(rounds[0]!.models[0]).not.toHaveProperty('cacheSaved');
});

it('counts the definitive parent and independently billed child once across repricing and a change of model', () => {
  const [head, original] = report('child', 'm', { input: 1, output: 2 });
  const { rounds } = readUsageHistory(world, {}, { watermark: 1, rows: [
    row('budget.reservation', 'r', { ...reservation, lastTotal: { sourceId: 'final' } }),
    ...report('early', 'unknown', { input: 8, output: 1 }),
    ...report('final', 'm', { input: 10, output: 3 }),
    row('budget.usageSource', head.ref.id, { evidenceId: 'price' }),
    row('budget.usage', original.ref.id, { ...original.row.value, parentInclusion: 'independent' }),
    row('budget.usage', 'price', { ...original.row.value, repricesEvidenceId: original.ref.id }),
  ] });
  expect(rounds[0]!.models.map(({ independent, tokens }) => ({ independent, tokens }))).toEqual([
    { independent: false, tokens: { input: 10, output: 3 } }, { independent: true, tokens: { input: 1, output: 2 } },
  ]);
});
