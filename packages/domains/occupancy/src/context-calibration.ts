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

// Empty until the owner-present calibration. Without an entry the handoff counts UTF-8 bytes.
export const calibrations: readonly CalibrationEntry[] = [];

export function calibrationFor(driverId: string, model: string, table: readonly CalibrationEntry[] = calibrations): ContextCalibration | undefined {
  const driver = driverId.toLowerCase();
  const name = model.toLowerCase();
  const entry = table.find(item => item.driverId === driver && item.models.includes(name)) ??
    table.find(item => item.driverId === driver && item.aliases.includes(name));
  if (!entry) return;
  const { version, asciiScaled, nonAsciiScaled, openingTokens } = entry;
  return { version, asciiScaled, nonAsciiScaled, openingTokens };
}
