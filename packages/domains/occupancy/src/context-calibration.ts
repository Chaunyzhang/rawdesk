// Calibrated estimates of a successor's context, by driver and model. Each entry comes from a calibration run
// with the owner present and is recorded in docs/architecture/EXTERNAL_SERVICES.md under 交接预算标定.
// Coefficients are tokens per 10000 units, so an estimate is exact integer arithmetic.
export const calibrationScale = 10000;

export interface ContextCalibration {
  version: string;
  // Tokens per 10000 ASCII bytes and per 10000 non-ASCII code points, safety factor included.
  asciiScaled: number;
  nonAsciiScaled: number;
  // The vendor's own system prompt, built-in tools and the instruction files it reads by itself.
  openingTokens: number;
}

export interface CalibrationEntry extends ContextCalibration {
  driverId: string;
  // Lower-case model identifiers that were measured, and verified aliases that resolve to one of them.
  models: readonly string[];
  aliases: readonly string[];
  executableVersion: string;
  commit: string;
  evidence: string;
}

// Calibrated entries measured against real Claude Code 2.1.316 (@anthropic-ai/claude-agent-sdk 0.3.316) at commit 3a0a5b22.
// Codex (not logged in locally) and agy (cannot connect to local mock service) remain uncalibrated and fall back to UTF-8 bytes.
const claudeMeta = {
  driverId: 'claude',
  executableVersion: '2.1.316',
  commit: '3a0a5b22',
  evidence: 'docs/architecture/EXTERNAL_SERVICES.md#标定结果',
} as const;

export const calibrations: readonly CalibrationEntry[] = [
  { ...claudeMeta, version: 'claude-2.1.316-opus-5-5-v1', models: ['claude-opus-5-5'], aliases: ['opus'], asciiScaled: 6492, nonAsciiScaled: 12779, openingTokens: 20519 },
  { ...claudeMeta, version: 'claude-2.1.316-sonnet-5-5-v1', models: ['claude-sonnet-5-5'], aliases: ['sonnet'], asciiScaled: 6492, nonAsciiScaled: 12779, openingTokens: 20436 },
  { ...claudeMeta, version: 'claude-2.1.316-haiku-5-5-v1', models: ['claude-haiku-5-5'], aliases: ['haiku'], asciiScaled: 6492, nonAsciiScaled: 12787, openingTokens: 21418 },
  { ...claudeMeta, version: 'claude-2.1.316-fable-5-2-v1', models: ['claude-fable-5-2'], aliases: [], asciiScaled: 6487, nonAsciiScaled: 12787, openingTokens: 20610 },
  { ...claudeMeta, version: 'claude-2.1.316-fable-5-1-v1', models: ['claude-fable-5-1'], aliases: ['fable'], asciiScaled: 6492, nonAsciiScaled: 12787, openingTokens: 22744 },
  { ...claudeMeta, version: 'claude-2.1.316-sonnet-5-v1', models: ['claude-sonnet-5'], aliases: [], asciiScaled: 6506, nonAsciiScaled: 12791, openingTokens: 31214 },
  { ...claudeMeta, version: 'claude-2.1.316-opus-5-v1', models: ['claude-opus-5'], aliases: [], asciiScaled: 6492, nonAsciiScaled: 12791, openingTokens: 21676 },
  { ...claudeMeta, version: 'claude-2.1.316-fable-5-v1', models: ['claude-fable-5'], aliases: [], asciiScaled: 6490, nonAsciiScaled: 13041, openingTokens: 22010 },
  { ...claudeMeta, version: 'claude-2.1.316-opus-4-8-v1', models: ['claude-opus-4-8'], aliases: [], asciiScaled: 6492, nonAsciiScaled: 12779, openingTokens: 20468 },
  { ...claudeMeta, version: 'claude-2.1.316-opus-4-7-v1', models: ['claude-opus-4-7'], aliases: [], asciiScaled: 6691, nonAsciiScaled: 12794, openingTokens: 31662 },
  { ...claudeMeta, version: 'claude-2.1.316-opus-4-6-v1', models: ['claude-opus-4-6'], aliases: [], asciiScaled: 5313, nonAsciiScaled: 12787, openingTokens: 23284 },
  { ...claudeMeta, version: 'claude-2.1.316-sonnet-4-6-v1', models: ['claude-sonnet-4-6'], aliases: [], asciiScaled: 4980, nonAsciiScaled: 12787, openingTokens: 22865 },
  { ...claudeMeta, version: 'claude-2.1.316-haiku-4-5-v1', models: ['claude-haiku-4-5-20251001'], aliases: ['claude-haiku-4-5'], asciiScaled: 5313, nonAsciiScaled: 12794, openingTokens: 23504 },
];

export function calibrationFor(driverId: string, model: string, table: readonly CalibrationEntry[] = calibrations): ContextCalibration | undefined {
  const driver = driverId.toLowerCase();
  const name = model.toLowerCase();
  const entry = table.find(item => item.driverId === driver && item.models.includes(name)) ??
    table.find(item => item.driverId === driver && item.aliases.includes(name));
  if (!entry) return;
  const { version, asciiScaled, nonAsciiScaled, openingTokens } = entry;
  return { version, asciiScaled, nonAsciiScaled, openingTokens };
}
