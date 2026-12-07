import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isChallengeControl, type LocalOwnerControl, type OwnerChallenge } from '@rawdesk/contracts/owner';
import { expect, it } from 'vitest';
import { testUpdater } from '../../slice-3f-09/updater-proof.js';

const { macDesktopInputs } = await import(new URL('../../../../../scripts/package-macos.mjs', import.meta.url).href);
const { validateDesktopStyleInputs } = await import(new URL('../../../../../scripts/desktop-style-inputs.mjs', import.meta.url).href);
const { developmentOwnerLayout } =
  await import(new URL('../../../../../scripts/build-owner-proof.mjs', import.meta.url).href);

function withRoot(check: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'rd-f09-field-'));
  try { check(root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

it('U02 omits desktop inputs in an open-source checkout', () => withRoot(root => {
  const version = join(root, 'version');
  expect(macDesktopInputs(root, version)).toBeUndefined();
  const desktop = join(root, 'apps', 'desktop');
  mkdirSync(join(desktop, 'src'), { recursive: true });
  writeFileSync(join(desktop, 'src', 'main.ts'), '');
  expect(macDesktopInputs(root, version)).toEqual({
    manifest: join(desktop, 'package.json'), app: join(version, 'RawDesk.app'),
  });
}));

if (process.platform === 'darwin') {
  it('U01 publishes before sealing and reseals at the final path', async () => {
    await testUpdater('testPublishedFirstTargetRecoversItsSealAndRejectsLinks');
    await testUpdater('testResumeMacValidatesBeforeSealing');
  });

  it('U06a first install runs only the compatibility check', () =>
    testUpdater('testFirstInstallOnlyRunsCompatibilityCheck'));

  it('U06c resumes the original bootstrap even after current was selected', () => withRoot(root => {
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
    expect(pending()).toBe(false);
    mkdirSync(join(root, 'versions/first'), { recursive: true });
    expect(pending()).toBe(true);
    symlinkSync('versions/first', join(root, 'current'));
    expect(pending()).toBe(true);
    rmSync(bootstrap);
    expect(pending()).toBe(false);
  }));
}

it('U07b resolves the development owner module and its compiler architecture', () => {
  const output = join('target', 'dev-owner-proof', 'dev-f09');
  const binary = join(output, 'owner-proof.node');
  expect(developmentOwnerLayout(output, 'arm64')).toEqual({ binary, machArchitecture: 'arm64' });
  expect(developmentOwnerLayout(output, 'x64')).toEqual({ binary, machArchitecture: 'x86_64' });
  if (process.arch === 'arm64' || process.arch === 'x64') {
    expect(developmentOwnerLayout(output)).toEqual({ binary, machArchitecture: process.arch === 'arm64' ? 'arm64' : 'x86_64' });
  } else {
    expect(() => developmentOwnerLayout(output)).toThrow('Unsupported development owner module architecture');
  }
  expect(() => developmentOwnerLayout(output, 'ia32')).toThrow('Unsupported development owner module architecture: ia32');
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

  const component = join(root, 'component'), outside = join(root, 'outside');
  mkdirSync(component);
  mkdirSync(outside);
  writeFileSync(join(outside, 'tokens.css'), ':root { --surface: #eee; }');
  const check = (input: string) => () => validateDesktopStyleInputs(component, { styleInputs: [input] });
  for (const input of [join(outside, 'tokens.css'), 'C:tokens.css', 'C:\\tokens.css', '/tokens.css', '\\\\server\\share\\tokens.css',
    '../outside/tokens.css', './tokens.css', 'nested//tokens.css', 'nested\\..\\tokens.css']) {
    expect(check(input)).toThrow('Invalid desktop style input');
  }
  mkdirSync(join(component, 'directory'));
  expect(check('directory')).toThrow(expect.objectContaining({
    cause: expect.objectContaining({ message: 'Expected a nonempty style file' }),
  }));
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(outside, join(component, 'linked'), kind);
  expect(check('linked/tokens.css')).toThrow(expect.objectContaining({
    cause: expect.objectContaining({ message: 'Style input leaves the component root' }),
  }));
  symlinkSync(component, join(component, 'self'), kind);
  expect(check('self')).toThrow(expect.objectContaining({
    cause: expect.objectContaining({ message: 'Style input leaves the component root' }),
  }));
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
