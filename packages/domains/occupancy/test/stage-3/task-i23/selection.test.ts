import { expect, it } from 'vitest';
import type { AgentModelTable, HarnessSelection } from '@rawdesk/contracts/harness';
import { checkSelection, selectAccount, type ModelFacts } from '@rawdesk/occupancy/accounts';

// A Claude list as initialize reports it: sonnet is the default and takes two efforts, haiku takes none.
const table: AgentModelTable = { state: 'listed', observedAtMs: 1, sourceRef: 'claude/initialize/1', models: [
  { model: 'claude-sonnet-x', aliases: ['sonnet'], efforts: ['low', 'high'], isDefault: true },
  { model: 'claude-haiku-x', aliases: ['haiku'], efforts: [] },
] };
const claude: ModelFacts = { table, omitted: 'sonnet', officialDefault: 'sonnet' };
const codex: ModelFacts = { table: { ...table, models: [
  { model: 'gpt-x', efforts: ['medium', 'xhigh'], isDefault: true }, { model: 'gpt-mini', efforts: ['low'] }] } };
const pick = (selection: Partial<HarnessSelection>, facts?: ModelFacts) =>
  checkSelection({ accountRef: 'login', driverId: 'claude', ...selection }, facts);
const refused = { invalid: 'reasoningEffort' };

it('stores a model the list knows by an alias as its exact ID and keeps other names as given', () => {
  expect(pick({ model: 'sonnet' }, claude)).toMatchObject({ model: 'claude-sonnet-x' });
  expect(pick({ model: 'claude-haiku-x' }, claude)).toMatchObject({ model: 'claude-haiku-x' });
  expect(pick({ model: 'custom-build' }, claude)).toMatchObject({ model: 'custom-build' });
  // Without a recorded list nothing is renamed.
  expect(pick({ model: 'sonnet' })).toMatchObject({ model: 'sonnet' });
});

it('refuses an effort a listed model does not take and accepts one it lists', () => {
  expect(pick({ model: 'haiku', reasoningEffort: 'high' }, claude)).toEqual(refused);
  expect(pick({ model: 'sonnet', reasoningEffort: 'max' }, claude)).toEqual(refused);
  expect(pick({ model: 'sonnet', reasoningEffort: 'high' }, claude)).toEqual(
    { accountRef: 'login', driverId: 'claude', model: 'claude-sonnet-x', reasoningEffort: 'high' });
});

it('accepts a null effort on every model, including one that takes no effort and agy', () => {
  expect(pick({ model: 'haiku', reasoningEffort: null }, claude)).toMatchObject({ model: 'claude-haiku-x', reasoningEffort: null });
  expect(pick({ driverId: 'agy', model: 'gemini-x-high', reasoningEffort: null })).toMatchObject({ reasoningEffort: null });
});

it('keeps an omitted effort for the same Agent and clears it for another Agent', () => {
  const previous = { accountRef: 'old', driverId: 'claude', model: 'claude-sonnet-x', reasoningEffort: 'high' };
  expect(selectAccount({ accountRef: 'login', driverId: 'claude' }, previous)).toEqual({ ...previous, accountRef: 'login' });
  expect(selectAccount({ accountRef: 'login', driverId: 'codex' }, previous)).toEqual({ accountRef: 'login', driverId: 'codex' });
  expect(selectAccount({ accountRef: 'login', driverId: 'codex', reasoningEffort: 'medium' }, previous))
    .toEqual({ accountRef: 'login', driverId: 'codex', reasoningEffort: 'medium' });
});

it('accepts any effort for a model or a login without a recorded list', () => {
  expect(pick({ model: 'custom-build', reasoningEffort: 'ultra' }, claude)).toMatchObject({ reasoningEffort: 'ultra' });
  expect(pick({ model: 'sonnet', reasoningEffort: 'ultra' })).toMatchObject({ reasoningEffort: 'ultra' });
  expect(pick({ model: 'sonnet', reasoningEffort: 'ultra' }, { table: { state: 'unavailable', reason: 'probeFailed', models: [] } }))
    .toMatchObject({ reasoningEffort: 'ultra' });
});

it('refuses any effort for agy, which carries the effort in its model ID, with or without a list', () => {
  expect(pick({ driverId: 'agy', model: 'gemini-x-high', reasoningEffort: 'high' })).toEqual(refused);
  expect(pick({ driverId: 'agy', reasoningEffort: 'low' }, { table: { ...table, models: [{ model: 'gemini-x-high', efforts: [] }] } }))
    .toEqual(refused);
  expect(pick({ driverId: 'agy', model: 'gemini-x-high' })).toMatchObject({ model: 'gemini-x-high' });
});

it('refuses a kept effort the newly named model does not take, and keeps it where the model takes it', () => {
  const previous = { accountRef: 'login', driverId: 'claude', model: 'claude-sonnet-x', reasoningEffort: 'high' };
  expect(checkSelection(selectAccount({ accountRef: 'login', driverId: 'claude', model: 'haiku' }, previous), claude)).toEqual(refused);
  expect(checkSelection(selectAccount({ accountRef: 'login', driverId: 'claude', model: 'haiku', reasoningEffort: null }, previous), claude))
    .toMatchObject({ model: 'claude-haiku-x', reasoningEffort: null });
  expect(checkSelection(selectAccount({ accountRef: 'login', driverId: 'claude', model: 'sonnet' }, previous), claude))
    .toMatchObject({ model: 'claude-sonnet-x', reasoningEffort: 'high' });
});

it('checks an omitted or null model against the model that actually launches', () => {
  // Claude launches its profile model for both; the profile names sonnet.
  expect(pick({ model: null, reasoningEffort: 'high' }, claude)).toMatchObject({ model: null, reasoningEffort: 'high' });
  expect(pick({ model: null, reasoningEffort: 'medium' }, claude)).toEqual(refused);
  expect(pick({ reasoningEffort: 'medium' }, { ...claude, omitted: 'haiku' })).toEqual(refused);
  // Null reads the official-default model even where an omitted model would launch another.
  expect(pick({ model: null, reasoningEffort: 'high' }, { ...claude, omitted: 'haiku' })).toMatchObject({ reasoningEffort: 'high' });
  // Codex picks its own default for null and for an omitted official-default profile: the list's default row.
  expect(pick({ driverId: 'codex', model: null, reasoningEffort: 'xhigh' }, codex)).toMatchObject({ reasoningEffort: 'xhigh' });
  expect(pick({ driverId: 'codex', model: null, reasoningEffort: 'low' }, codex)).toEqual(refused);
  expect(pick({ driverId: 'codex', reasoningEffort: 'low' }, { ...codex, omitted: 'gpt-mini' })).toMatchObject({ reasoningEffort: 'low' });
  expect(pick({ driverId: 'codex', model: null, reasoningEffort: 'xhigh' }, { ...codex, omitted: 'gpt-mini' })).toMatchObject({ reasoningEffort: 'xhigh' });
});
