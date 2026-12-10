import { expect, it, vi } from 'vitest';
import { installedDriver, printSessionDeclaration } from '../../src/installed-runtime.js';

function readDeclaration(command: '--session-declaration' | '--session-environment', driverId: string) {
  let output = '';
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    output += String(chunk);
    return true;
  });
  try {
    printSessionDeclaration(command, driverId);
  } finally {
    write.mockRestore();
  }
  return JSON.parse(output) as Record<string, unknown>;
}

it('prints each driver launch policy, script runner flag, and isolated Claude environment', () => {
  expect(readDeclaration('--session-declaration', 'agy')).toMatchObject({
    sharedHost: true,
    coldStartSerialization: true,
    singleDeviceSubscription: true,
    boundUsageProbe: true,
    scriptEntryWithNode: false,
  });
  expect(readDeclaration('--session-declaration', 'claude')).toMatchObject({
    sharedHost: true,
    coldStartSerialization: false,
    singleDeviceSubscription: false,
    boundUsageProbe: false,
    scriptEntryWithNode: true,
  });
  expect(readDeclaration('--session-declaration', 'codex')).toMatchObject({
    sharedHost: true,
    coldStartSerialization: false,
    singleDeviceSubscription: false,
    boundUsageProbe: false,
    scriptEntryWithNode: false,
  });
  expect(readDeclaration('--session-declaration', 'fixture')).toMatchObject({
    sharedHost: false,
    scriptEntryWithNode: false,
  });
  expect(readDeclaration('--session-environment', 'claude')).toEqual(installedDriver('claude').environment);
});

it('exposes verified Claude model capacities without fabricating Codex or agy capacities', () => {
  const claude = readDeclaration('--session-declaration', 'claude') as {
    modelCapacities?: Record<string, { contextTokens: number; outputReserveTokens: number; estimateMarginTokens: number; aliases?: readonly string[] }>;
  };
  expect(claude.modelCapacities?.['claude-opus-5-5']).toEqual({
    contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000, aliases: ['opus'],
  });
  expect(claude.modelCapacities?.['claude-sonnet-4-6']).toEqual({
    contextTokens: 200_000, outputReserveTokens: 32_000, estimateMarginTokens: 4_000,
  });
  expect(claude.modelCapacities?.['claude-haiku-4-5-20251001']).toEqual({
    contextTokens: 200_000, outputReserveTokens: 32_000, estimateMarginTokens: 4_000, aliases: ['claude-haiku-4-5'],
  });
  expect(claude.modelCapacities?.['official-default']).toBeUndefined();
  expect(readDeclaration('--session-declaration', 'codex').modelCapacities).toBeUndefined();
  expect(readDeclaration('--session-declaration', 'agy').modelCapacities).toBeUndefined();
});
