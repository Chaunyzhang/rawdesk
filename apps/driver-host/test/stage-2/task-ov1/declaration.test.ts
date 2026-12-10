import { expect, it, vi } from 'vitest';
import { installedDriver, printSessionDeclaration } from '../../../src/installed-runtime.js';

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
