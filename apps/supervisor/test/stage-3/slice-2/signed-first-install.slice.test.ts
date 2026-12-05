import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, expect, it } from 'vitest';
import type { NativeInstallPort, Platform, SignedPlatformBuild } from '@rawdesk/contracts/update';
import { testEnvironment } from '../../../../../packages/system-integrations/test/test-environment.mjs';
import { enrollBuildKey, firstInstallerFor } from '../../../src/runtime/first-install.js';
import { withRoot } from '../task-6/fixture.js';

const swift = promisify(execFile);
const updater = fileURLToPath(new URL('../../../../../packages/system-integrations/native/macos/updater/', import.meta.url));
const build = fileURLToPath(new URL('../../../target/test/stage-3/task-6/updater/', import.meta.url));
const swiftOptions = ['--package-path', updater, '--disable-sandbox', '--scratch-path', join(build, 'build'),
  '--cache-path', join(build, 'cache'), '--manifest-cache', 'local', '--config-path', join(build, 'config'), '--security-path', join(build, 'security')];
const env = testEnvironment({ CLANG_MODULE_CACHE_PATH: join(build, 'modules') });

beforeAll(async () => {
  if (process.platform === 'darwin') await swift('/usr/bin/swift', ['build', '--build-tests', ...swiftOptions], { env });
}, 20_000);

it.runIf(process.platform === 'darwin')('installs the three envelopes emitted by the Mac packer with a temporary P-256 key', async () => {
  await withRoot(async root => {
    const mac = join(root, 'mac');
    await swift('/usr/bin/swift', ['test', '--skip-build', ...swiftOptions, '--filter', 'testSignedFirstInstallPackages'],
      { env: { ...env, RAWDESK_TEST_PACKAGE_OUTPUT: mac } });
    const point = await readFile(join(mac, 'build-public-key.x963'));
    const fingerprint = await readFile(join(mac, 'fingerprint'), 'utf8');
    for (const platform of ['darwin', 'win32', 'linux'] satisfies Platform[]) {
      const target = { platform, arch: 'x64' as const };
      const payloadDirectory = join(mac, platform), instanceRoot = join(root, 'second-' + platform);
      const signed: SignedPlatformBuild = JSON.parse(await readFile(join(payloadDirectory, 'build-manifest.json'), 'utf8'));
      const instance = { address: { instanceId: 'second-' + platform, deviceId: 'second' }, mode: 'company', kind: 'test' } as const;
      let selected: string | undefined, registered: string | undefined;
      const native: NativeInstallPort = {
        async components() { throw new Error('Build inputs are on the Mac'); },
        async selectVersion(input) {
          expect(input.target).toEqual(target);
          expect(input.instanceRoot).toBe(instanceRoot);
          selected = input.versionDirectory;
        },
        async registerService(input) {
          expect(input.instance).toEqual(instance);
          expect(input.launcherPath).toBe(join(selected!, 'bin/rawdesk-launcher' + (platform === 'win32' ? '.exe' : '')));
          expect(await readFile(input.launcherPath, 'utf8')).toBe(platform);
          expect(await readFile(input.serviceTemplatePath, 'utf8')).toBe(input.serviceTemplatePath.split('/').at(-1));
          registered = input.launcherPath;
        },
        async startService(input) { expect(input.launcherPath).toBe(registered); },
      };
      const buildPublicKeyPath = await enrollBuildKey(instanceRoot, point, fingerprint);
      const result = await firstInstallerFor(target).install({ instance, systemUserId: 'test-user', target,
        instanceRoot, signed, payloadDirectory, buildPublicKeyPath, confirmedKeyFingerprint: fingerprint }, native);
      expect(result.versionDirectory).toBe(selected);
      expect(registered).toBeDefined();
    }
  });
}, 20_000);
