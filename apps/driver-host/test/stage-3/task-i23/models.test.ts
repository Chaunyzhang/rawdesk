import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { agyModelTable } from '@rawdesk/driver-agy/models';
import { claudeModelTable } from '@rawdesk/driver-claude/models';
import { codexModel, listCodexModels } from '@rawdesk/driver-codex/models';

const validModel = getValidator('#/definitions/AgentModel');
const valid = (models: unknown[] | undefined) => { for (const model of models ?? []) expect(validModel(model), JSON.stringify(model)).toBe(true); };

describe('Claude initialize models', () => {
  it('stores the exact model behind an alias, merges rows, and marks only the default row\'s target', () => {
    const table = claudeModelTable([
      { value: 'default', resolvedModel: 'claude-sonnet-x', displayName: 'Default (recommended)', description: 'Use the default',
        supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
      { value: 'opus', resolvedModel: 'claude-opus-y', displayName: 'Opus Y', description: 'Most capable',
        supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-x', displayName: 'Sonnet X', description: 'Balanced',
        supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max'] },
      { value: 'claude-haiku-z', displayName: 'Haiku Z', description: 'Fast', supportsEffort: false, supportedEffortLevels: ['low'] },
      { value: 'claude-legacy', displayName: 'Legacy', description: '' },
    ]);
    valid(table);
    expect(table).toEqual([
      // The default row lends no name or alias; its target keeps the Agent's own name for it.
      { model: 'claude-sonnet-x', efforts: ['low', 'high', 'max'], aliases: ['sonnet'], displayName: 'Sonnet X', description: 'Balanced', isDefault: true },
      { model: 'claude-opus-y', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], aliases: ['opus'], displayName: 'Opus Y', description: 'Most capable' },
      // supportsEffort false wins over a stray list. A missing list means no levels.
      { model: 'claude-haiku-z', efforts: [], displayName: 'Haiku Z', description: 'Fast' },
      { model: 'claude-legacy', efforts: [], displayName: 'Legacy', description: '' },
    ]);
    // Claude reports neither a context window nor a default level.
    for (const model of table) expect(model).not.toHaveProperty('contextWindow');
  });

  it('names no default when the default row does not resolve to a model', () => {
    expect(claudeModelTable([{ value: 'default', displayName: 'Default', description: '' },
      { value: 'claude-a', displayName: 'A', description: '' }])).toEqual([{ model: 'claude-a', efforts: [], displayName: 'A', description: '' }]);
  });
});

describe('Codex model/list', () => {
  const item = (model: string, extra: Record<string, unknown> = {}) => ({ id: model, model, displayName: model.toUpperCase(),
    description: 'about ' + model, hidden: false, isDefault: false, defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'l' }, { reasoningEffort: 'medium', description: 'm' }], ...extra });

  it('maps one entry and leaves hidden models to manual entry', () => {
    expect(codexModel(item('gpt-x', { id: 'gpt-x-preset', isDefault: true }))).toEqual({ model: 'gpt-x', aliases: ['gpt-x-preset'],
      efforts: ['low', 'medium'], defaultEffort: 'medium', isDefault: true, displayName: 'GPT-X', description: 'about gpt-x' });
    expect(codexModel(item('gpt-hidden', { hidden: true }))).toBeUndefined();
  });

  it('pages to the end, sends only model/list, and refuses a repeated cursor', async () => {
    const sent: unknown[] = [];
    const pages: Record<string, { data: unknown[]; nextCursor: string | null }> = {
      '': { data: [item('gpt-a', { isDefault: true }), item('gpt-hidden', { hidden: true })], nextCursor: 'p2' },
      p2: { data: [item('gpt-b', { supportedReasoningEfforts: [] }), item('gpt-a')], nextCursor: null },
    };
    const models = await listCodexModels(async (method, params) => {
      sent.push([method, params]);
      return { result: pages[String(params.cursor ?? '')]! };
    });
    valid(models);
    expect(sent).toEqual([['model/list', {}], ['model/list', { cursor: 'p2' }]]);
    expect(models.map(m => [m.model, m.isDefault, m.efforts])).toEqual([['gpt-a', true, ['low', 'medium']], ['gpt-b', false, []]]);
    await expect(listCodexModels(async () => ({ result: { data: [], nextCursor: 'same' } }))).rejects.toThrow('repeated a cursor');
    await expect(listCodexModels(async () => ({ result: {} }))).rejects.toThrow('no data');
  });
});

describe('agy session models', () => {
  // Recorded from agy 1.5.22 session/new on a real login.
  const recorded = JSON.parse(readFileSync(new URL('../../../../../fixtures/provider-streams/agy/session.json', import.meta.url), 'utf8'));
  const models = recorded.opened.result.models;

  it('reads the recorded list; a current model outside the list is not the default', () => {
    const table = agyModelTable(models, true);
    valid(table);
    expect(table).toEqual([
      { model: 'gemini-4-carbon-medium', efforts: [], displayName: 'Gemini 4 Carbon (Medium)' },
      { model: 'gemini-4-hydrogen-low', efforts: [], displayName: 'Gemini 4 Hydrogen (Low)' },
    ]);
  });

  it('marks the default only from a new session, and records nothing from an empty or missing list', () => {
    const listed = { ...models, currentModelId: 'gemini-4-hydrogen-low' };
    expect(agyModelTable(listed, true)!.find(m => m.isDefault)?.model).toBe('gemini-4-hydrogen-low');
    // A restored session reports the model it last switched to.
    expect(agyModelTable(listed, false)!.some(m => m.isDefault)).toBe(false);
    expect(agyModelTable({ currentModelId: 'x', availableModels: [] }, true)).toBeUndefined();
    expect(agyModelTable(undefined, true)).toBeUndefined();
  });
});
