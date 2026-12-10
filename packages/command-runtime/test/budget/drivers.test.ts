import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { modelUsageDifferences, type TokenUsage, type UsageReading } from '@rawdesk/contracts/round';
import { basis, comparable, fixture, global, scope } from '../stage-2/task-32/fixture.js';

// Load the adapters through the same installed subpaths as the driver host.
const host = createRequire(new URL('../../../../apps/driver-host/package.json', import.meta.url));
const provider = new URL('../../../../fixtures/provider-streams/', import.meta.url);
const rates = { input: 1_000_000, output: 2_000_000, cacheRead: 3_000_000, cacheCreation: 4_000_000 };

it('posts Codex thread deltas across a restored checkpoint and preserves the raw inclusive cache counters', () => {
  const f = fixture();
  try {
    const frames = readFileSync(new URL('codex/thread-meter.jsonl', provider), 'utf8').trim().split('\n').map(line => JSON.parse(line).params);
    const { CodexMeter } = host('@rawdesk/driver-codex/events');
    const place = f.seat('coder', f.register('codex', 'apiKey'));
    const first = place('first'), next = place('next');
    expect(f.publish({ ...comparable, models: [{ model: 'new', rates }] }).status).toBe('applied');
    expect(f.admit(first).admitted).toBe(true);
    let driver = new CodexMeter({ threadId: frames[0].threadId }, true);
    function ingest(p: typeof frames[number], sequence: number, round = first) {
      const binding = { target: { round, vendorSessionId: p.threadId, vendorRoundId: p.turnId, vendorConnectionGeneration: 1 },
        consumptionId: 'round/' + round.attemptId, model: 'new' };
      const sourceRef = 'frame/' + sequence;
      const reading: UsageReading | undefined = driver.update(p, binding, { sourceRef, sequence, observedAtMs: basis.observedAtMs });
      if (!reading) return;
      const raw = p.tokenUsage.total;
      const rawTokens = { input: raw.inputTokens, output: raw.outputTokens, cacheRead: raw.cachedInputTokens, cacheCreation: raw.cacheWriteInputTokens };
      const meter = { reading, rawSourceId: sourceRef, meterSequence: sequence, parentInclusion: 'unknown' as const };
      f.write(tx => tx.apply(f.budget.recordMeter(tx, meter, rawTokens)));
      f.write(tx => expect(f.budget.recordMeter(tx, meter, rawTokens).rows).toEqual([]));
      return reading;
    }
    for (let i = 0; i < 3; i++) expect(ingest(frames[i], i + 1)).toBeDefined();
    f.finish(first);
    driver = new CodexMeter(structuredClone(driver.checkpoint), false);
    expect(f.admit(next).admitted).toBe(true);
    expect(ingest({ ...frames[2], turnId: frames[3].turnId }, 4, next)).toBeUndefined();
    expect(ingest(frames[0], 5)).toBeUndefined();
    expect(ingest(frames[3], 6, next)?.tokens).toEqual({ input: 440, output: 44, cacheRead: 14720, cacheCreation: 0 });
    f.finish(next);
    expect(f.balance(global).used).toBe(83_647 + 44_688);
    const d = f.read({ ...scope, consumptionId: 'round/next' }).consumption!;
    expect(d.usage).toMatchObject([{ meterSequence: 6, amount: 44_688,
      reading: { consumptionId: 'round/next' }, rawTokens: { input: 60_255, cacheRead: 33_920, output: 120 } }]);
  } finally { f.db.close(); }
});

it('charges Claude adjacent model readings and agy transcript steps using their original source identities', () => {
  const f = fixture();
  try {
    const claude = f.seat('writer', f.register('claude', 'subscription', 'claude'))('claude');
    const agy = f.seat('researcher', f.register('agy', 'apiKey', 'agy'), true)('agy');
    const model = 'gemini-4-carbon-medium';
    for (const [vendor, modelId] of [['claude', 'new'], ['agy', model]] as const) {
      expect(f.publish({ ...comparable, vendor, models: [{ model: modelId, rates }] }).status).toBe('applied');
    }
    expect(f.admit(claude).admitted).toBe(true);
    const previous = { sessionEpoch: 'session', sourceId: 'result/1', models: { new: { input: 10, output: 8, cacheRead: 4, cacheCreation: 1 } } };
    const current = { ...previous, sourceId: 'result/2', previousSourceId: previous.sourceId, basis, sourceSequence: 2,
      models: { new: { input: 12, output: 11, cacheRead: 6, cacheCreation: 2 } } };
    const reading = modelUsageDifferences('round/claude', previous, current)![0]!;
    const meter = { reading, rawSourceId: current.sourceId, meterSequence: current.sourceSequence, parentInclusion: 'unknown' as const };
    const provisional = { ...reading, sourceId: 'assistant/request-1', sourceSequence: 1, tokens: { input: 10, output: 0 } };
    f.write(tx => tx.apply(f.budget.recordMeter(tx, { ...meter, reading: provisional,
      rawSourceId: provisional.sourceId, meterSequence: 1 }, provisional.tokens)));
    expect(f.read({ ...scope, consumptionId: 'round/claude' }).consumption?.usage)
      .toMatchObject([{ amount: 10, reading: provisional }]);
    f.write(tx => expect(f.budget.correct(tx, provisional).rows).toEqual([]));
    f.write(tx => tx.apply(f.budget.recordMeter(tx, meter, current.models.new)));
    f.write(tx => expect(f.budget.recordMeter(tx, meter, current.models.new).rows).toEqual([]));
    f.write(tx => expect(f.budget.correct(tx, reading).rows).toEqual([]));
    f.finish(claude);
    expect(f.balance(global)).toMatchObject({ used: 18, reserved: 0, basis: { kind: 'reported' } });
    f.write(tx => expect(f.budget.correct(tx, { ...provisional, sourceId: 'late/assistant' }).rows).toEqual([]));
    expect(f.read({ ...scope, consumptionId: 'round/claude' }).consumption?.usage)
      .toEqual(expect.arrayContaining([expect.objectContaining({ amount: 18, reading, rawSourceId: 'result/2', rawTokens: current.models.new, meterSequence: 2 })]));
    expect(f.admit(agy).admitted).toBe(true);
    const { TranscriptSteps } = host('@rawdesk/driver-agy/events');
    const steps = new TranscriptSteps();
    const raw = JSON.parse(readFileSync(new URL('agy/model-steps.json', provider), 'utf8'))[1];
    const step: { sourceId: string; stepIndex: number; model: string; tokens: TokenUsage } = steps.observe('original-transcript', raw);
    expect(steps.observe('original-transcript', raw)).toBeUndefined();
    const metered = { sourceId: step.sourceId, consumptionId: 'round/agy', model: step.model, tokens: step.tokens, basis };
    f.write(tx => tx.apply(f.budget.recordMeter(tx, { reading: metered, rawSourceId: step.sourceId,
      meterSequence: step.stepIndex, parentInclusion: 'unknown' }, step.tokens)));
    f.finish(agy);
    const d = f.read({ ...scope, consumptionId: 'round/agy' }).consumption!;
    expect(d.usage).toMatchObject([{ amount: 41_229, meterSequence: 21, rawSourceId: step.sourceId,
      rawTokens: { input: 2427, cacheRead: 12826, output: 162 } }]);
    expect(d.usage[0]!.reading.tokens).not.toHaveProperty('cacheCreation');
    expect(f.balance(global).used).toBe(18 + 41_229);
    expect(f.publish({ ...comparable, vendor: 'claude', version: 'double', models: [{ model: 'new', rates: {
      input: 2_000_000, output: 4_000_000, cacheRead: 6_000_000, cacheCreation: 8_000_000,
    } }] }).status).toBe('applied');
    expect(f.balance(global).used).toBe(36 + 41_229);
    expect(f.read({ ...scope, consumptionId: 'round/claude' }).consumption!.postings.filter(p => p.scope.kind === 'world' && p.repricing))
      .toMatchObject([{ amount: 18, basis: { kind: 'reported' } }]);
  } finally { f.db.close(); }
});
