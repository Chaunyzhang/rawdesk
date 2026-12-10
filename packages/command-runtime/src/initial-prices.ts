import type { PublishedPriceTable } from '@rawdesk/contracts/accounting/types';

export type BuiltinPriceTable = PublishedPriceTable;

const TOKENS_PER_UNIT = 1_000_000;
const AGY_2027_EFFECTIVE_FROM_MS = Date.UTC(2027, 0, 1);

const AGY_THINKING_SUFFIXES = ['low', 'medium', 'high', 'xhigh'] as const;

type AgyBaseRates = {
  baseModel: string;
  rates: BuiltinPriceTable['models'][number]['rates'];
};

function expandEntry(entry: AgyBaseRates): [
  BuiltinPriceTable['models'][number],
  ...BuiltinPriceTable['models'][number][],
] {
  const [first, ...rest] = AGY_THINKING_SUFFIXES;
  return [
    { model: `${entry.baseModel}-${first}`, rates: { ...entry.rates } },
    ...rest.map(suffix => ({ model: `${entry.baseModel}-${suffix}`, rates: { ...entry.rates } })),
  ];
}

function expandAgyModels(entries: readonly [AgyBaseRates, ...AgyBaseRates[]]): BuiltinPriceTable['models'] {
  const [first, ...rest] = entries;
  const [head, ...tail] = expandEntry(first);
  return [head, ...tail, ...rest.flatMap(expandEntry)];
}

const CLAUDE_INITIAL_TABLE: BuiltinPriceTable = {
  version: 'builtin-claude-2026-12-10',
  vendor: 'claude',
  currency: 'USD',
  sourceRef: 'https://platform.claude.com/docs/en/about-claude/pricing (核实日期 2026-12-10)',
  tokensPerUnit: TOKENS_PER_UNIT,
  effectiveFromMs: 0,
  models: [
    { model: 'claude-fable-5-2', rates: { input: 8_000_000, cacheCreation: 10_000_000, cacheRead: 200_000, output: 40_000_000 } },
    { model: 'claude-fable-5-1', rates: { input: 10_000_000, cacheCreation: 12_500_000, cacheRead: 250_000, output: 50_000_000 } },
    { model: 'claude-fable-5', rates: { input: 10_000_000, cacheCreation: 12_500_000, cacheRead: 1_000_000, output: 50_000_000 } },
    { model: 'claude-opus-5-5', rates: { input: 4_000_000, cacheCreation: 5_000_000, cacheRead: 200_000, output: 20_000_000 } },
    { model: 'claude-opus-5', rates: { input: 5_000_000, cacheCreation: 6_250_000, cacheRead: 500_000, output: 25_000_000 } },
    { model: 'claude-opus-4-8', rates: { input: 5_000_000, cacheCreation: 6_250_000, cacheRead: 500_000, output: 25_000_000 } },
    { model: 'claude-opus-4-7', rates: { input: 5_000_000, cacheCreation: 6_250_000, cacheRead: 500_000, output: 25_000_000 } },
    { model: 'claude-opus-4-6', rates: { input: 5_000_000, cacheCreation: 6_250_000, cacheRead: 500_000, output: 25_000_000 } },
    { model: 'claude-sonnet-5-5', rates: { input: 2_000_000, cacheCreation: 2_500_000, cacheRead: 100_000, output: 10_000_000 } },
    { model: 'claude-sonnet-5', rates: { input: 2_000_000, cacheCreation: 2_500_000, cacheRead: 200_000, output: 10_000_000 } },
    { model: 'claude-sonnet-4-6', rates: { input: 3_000_000, cacheCreation: 3_750_000, cacheRead: 300_000, output: 15_000_000 } },
    { model: 'claude-haiku-5-5', rates: { input: 100_000, cacheCreation: 125_000, cacheRead: 10_000, output: 500_000 } },
    { model: 'claude-haiku-4-5-20251001', rates: { input: 1_000_000, cacheCreation: 1_250_000, cacheRead: 100_000, output: 5_000_000 } },
  ],
};

const CODEX_INITIAL_TABLE: BuiltinPriceTable = {
  version: 'builtin-codex-2026-12-10',
  vendor: 'codex',
  currency: 'USD',
  sourceRef: 'https://developers.openai.com/api/docs/pricing (核实日期 2026-12-10)',
  tokensPerUnit: TOKENS_PER_UNIT,
  effectiveFromMs: 0,
  models: [
    { model: 'gpt-6.2-astra', rates: { input: 8_000_000, cacheRead: 400_000, cacheCreation: 10_000_000, output: 40_000_000 } },
    { model: 'gpt-6.2-sol', rates: { input: 2_000_000, cacheRead: 100_000, cacheCreation: 2_500_000, output: 10_000_000 } },
    { model: 'gpt-6-astra', rates: { input: 10_000_000, cacheRead: 1_000_000, cacheCreation: 12_500_000, output: 50_000_000 } },
    { model: 'gpt-6.1-sol', rates: { input: 2_000_000, cacheRead: 100_000, cacheCreation: 2_500_000, output: 10_000_000 } },
    { model: 'gpt-6.1-terra', rates: { input: 1_000_000, cacheRead: 50_000, cacheCreation: 1_250_000, output: 5_000_000 } },
    { model: 'gpt-6-luna', rates: { input: 100_000, cacheRead: 10_000, cacheCreation: 125_000, output: 500_000 } },
    { model: 'gpt-6-sol', rates: { input: 2_000_000, cacheRead: 200_000, cacheCreation: 2_500_000, output: 10_000_000 } },
    { model: 'gpt-5.6-sol', rates: { input: 5_000_000, cacheRead: 500_000, cacheCreation: 6_250_000, output: 30_000_000 } },
    { model: 'gpt-5.6-terra', rates: { input: 2_000_000, cacheRead: 200_000, cacheCreation: 2_500_000, output: 12_000_000 } },
    { model: 'gpt-5.6-luna', rates: { input: 200_000, cacheRead: 20_000, cacheCreation: 250_000, output: 1_200_000 } },
    // OpenAI public pricing omits cacheCreation for gpt-5.3-codex; accounting TokenRates requires all four keys.
    { model: 'gpt-5.3-codex', rates: { input: 1_750_000, cacheRead: 175_000, cacheCreation: 0, output: 14_000_000 } },
  ],
};

// Google public pricing omits cache creation pricing; accounting TokenRates requires integer cacheCreation >= 0.
const AGY_SHARED_MODELS: readonly [AgyBaseRates, ...AgyBaseRates[]] = [
  { baseModel: 'gemini-4-carbon', rates: { input: 4_000_000, cacheRead: 200_000, cacheCreation: 0, output: 20_000_000 } },
  { baseModel: 'gemini-4-neon', rates: { input: 3_000_000, cacheRead: 150_000, cacheCreation: 0, output: 15_000_000 } },
  { baseModel: 'gemini-4-hydrogen', rates: { input: 1_500_000, cacheRead: 75_000, cacheCreation: 0, output: 7_500_000 } },
];

const AGY_INITIAL_2026_TABLE: BuiltinPriceTable = {
  version: 'builtin-agy-2026-12-10',
  vendor: 'agy',
  currency: 'USD',
  sourceRef: 'https://aistudio.google.com/docs/pricing (核实日期 2026-12-10)',
  tokensPerUnit: TOKENS_PER_UNIT,
  effectiveFromMs: 0,
  effectiveUntilMs: AGY_2027_EFFECTIVE_FROM_MS,
  models: expandAgyModels([
    ...AGY_SHARED_MODELS,
    { baseModel: 'gemini-3.8-flash', rates: { input: 750_000, cacheRead: 75_000, cacheCreation: 0, output: 3_750_000 } },
  ]),
};

const AGY_INITIAL_2027_TABLE: BuiltinPriceTable = {
  version: 'builtin-agy-2027-01-01',
  vendor: 'agy',
  currency: 'USD',
  sourceRef: 'https://aistudio.google.com/docs/pricing (核实日期 2026-12-10)',
  tokensPerUnit: TOKENS_PER_UNIT,
  effectiveFromMs: AGY_2027_EFFECTIVE_FROM_MS,
  models: expandAgyModels([
    ...AGY_SHARED_MODELS,
    { baseModel: 'gemini-3.8-flash', rates: { input: 1_500_000, cacheRead: 150_000, cacheCreation: 0, output: 7_500_000 } },
  ]),
};

export const INITIAL_PRICE_TABLES: readonly BuiltinPriceTable[] = [
  CLAUDE_INITIAL_TABLE,
  CODEX_INITIAL_TABLE,
  AGY_INITIAL_2026_TABLE,
  AGY_INITIAL_2027_TABLE,
];
