import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { loadNativeOwnerAddon, nativeOwnerAddonPath } from '../../../src/native-owner/helper.js';

it.runIf(process.platform === 'darwin')('loads the staged Mac bridge and rejects an unregistered holder before Keychain access', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fxb-mac-')));
  try {
    const bin = join(dir, 'bin'), root = join(dir, 'isolated');
    mkdirSync(bin); mkdirSync(root);
    const { buildMacDeviceAddon } = await import(new URL('../../../../../scripts/package-macos.mjs', import.meta.url).href);
    buildMacDeviceAddon(join(bin, 'rawdesk_owner.node'));
    const installed = pathToFileURL(join(dir, 'packages/system-integrations/target/src/native-owner/helper.js'));
    const addon = loadNativeOwnerAddon<{ device(root: string, id: string, device: string): Buffer }>(
      nativeOwnerAddonPath(installed.href));
    expect(() => addon.device(root, 'isolated', 'test-device')).toThrow('ACCESS_DENIED');
    // The bridge refuses a production ID paired with a temporary directory.
    expect(() => addon.device(root, 'prod', 'test-device')).toThrow('INSTANCE_MISMATCH');
    expect(Object.getOwnPropertyNames(addon)).toEqual(['device']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('resolves the source helper and compiled workspace helper to the same development addon', () => {
  const root = mkdtempSync(join(tmpdir(), 'fxb-helper-'));
  try {
    const pkg = join(root, 'packages/system-integrations'), native = join(pkg, 'native/owner');
    mkdirSync(native, { recursive: true });
    writeFileSync(join(native, 'binding.gyp'), '{}');
    for (const helper of ['src/native-owner/helper.ts', 'target/src/native-owner/helper.js']) {
      expect(nativeOwnerAddonPath(pathToFileURL(join(pkg, helper)).href)).toBe(join(native, 'build/Release/rawdesk_owner.node'));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
