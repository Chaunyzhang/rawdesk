import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isChallengeControl, type LocalOwnerControl, type OwnerChallenge } from '@rawdesk/contracts/owner';
import { expect, it } from 'vitest';
import { testUpdater } from '../../slice-3f-09/updater-proof.js';

const { macDesktopInputs, validateDesktopStyleInputs } =
  await import(new URL('../../../../../scripts/package-macos.mjs', import.meta.url).href);
const { developmentOwnerLayout } =
  await import(new URL('../../../../../scripts/build-owner-proof.mjs', import.meta.url).href);

function withRoot(check: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'rd-f09-field-'));
  try { check(root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

it.runIf(process.platform === 'darwin')('U01 publishes before sealing and reseals at the final path', () => {
  testUpdater('testPublishedFirstTargetRecoversItsSealAndRejectsLinks');
});

it('U02 omits desktop inputs in an open-source checkout', () => withRoot(root => {
  expect(macDesktopInputs(root, join(root, 'version'))).toBeUndefined();
}));

it.runIf(process.platform === 'darwin')('U06a first install runs only the compatibility check', () => {
  testUpdater('testFirstInstallOnlyRunsCompatibilityCheck');
});

it.runIf(process.platform !== 'win32')('U06c resumes the original bootstrap even after current was selected', () => withRoot(root => {
  const script = fileURLToPath(new URL('../../../native/macos/key-agent/install.sh', import.meta.url));
  const bootstrap = join(root, 'bootstrap/bin/RawDeskUpdater');
  const pending = () => {
    const result = spawnSync('/bin/bash', ['-c', 'source "$1"; pending_first_install "$2"', 'f09', script, root]);
    expect(result.error).toBeUndefined();
    expect(result.stderr.toString()).toBe('');
    expect(result.status).not.toBeNull();
    return result.status === 0;
  };
  mkdirSync(join(root, 'bootstrap/bin'), { recursive: true });
  writeFileSync(bootstrap, '');
  expect(pending()).toBe(false); // Key-only install.
  mkdirSync(join(root, 'versions/first'), { recursive: true });
  expect(pending()).toBe(true);
  symlinkSync('versions/first', join(root, 'current'));
  expect(pending()).toBe(true); // Selection survived, bootstrap still needs to finish.
  rmSync(bootstrap);
  expect(pending()).toBe(false);
}));

it('U07b resolves the development owner module and its compiler architecture', () => {
  const output = join('target', 'dev-owner-proof', 'dev-f09');
  const binary = join(output, 'owner-proof.node');
  expect(developmentOwnerLayout(output, 'arm64')).toEqual({ binary, machArchitecture: 'arm64' });
  expect(developmentOwnerLayout(output, 'x64')).toEqual({ binary, machArchitecture: 'x86_64' });
  expect(developmentOwnerLayout(output)).toEqual(developmentOwnerLayout(output, process.arch));
});

it('U07g requires the generated style inputs declared by the desktop component', () => withRoot(root => {
  const manifest = { styleInputs: ['generated/tokens.css'] };
  mkdirSync(join(root, 'generated'));
  expect(() => validateDesktopStyleInputs(root, {})).toThrow('must declare styleInputs');
  expect(() => validateDesktopStyleInputs(root, manifest)).toThrow('generated/tokens.css');
  writeFileSync(join(root, manifest.styleInputs[0]!), '');
  expect(() => validateDesktopStyleInputs(root, manifest)).toThrow('generated/tokens.css');
  writeFileSync(join(root, manifest.styleInputs[0]!), ':root { --surface: #eee; }');
  expect(() => validateDesktopStyleInputs(root, manifest)).not.toThrow();
}));

it('rejects an absent owner control before reading an untrusted challenge', () => {
  const world = { deviceId: 'mac', instanceId: 'test', worldId: 'studio' };
  const challenge: OwnerChallenge = { world, controlId: 'owner', challengeId: 'proof', expiresAtMs: 100,
    request: { operation: 'budget.setLimit', operationDigest: 'a'.repeat(64), targetId: 'budget.limit:world:studio', targetVersion: 1 } };
  const control: LocalOwnerControl = { address: world, controlId: 'owner', principal: 'owner' };
  expect(isChallengeControl(control, world, challenge)).toBe(true);
  expect(isChallengeControl(null as unknown as LocalOwnerControl, world, challenge)).toBe(false);
  expect(isChallengeControl(control, world, null as unknown as OwnerChallenge)).toBe(false);
});
