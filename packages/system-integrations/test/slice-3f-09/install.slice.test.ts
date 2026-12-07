import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { testEnvironment } from '../test-environment.mjs';
import { testUpdater } from './updater-proof.js';

it.runIf(process.platform === 'darwin')('packages the open-source runtime, checks compatibility and reopens a published first version', () => {
  const repo = fileURLToPath(new URL('../../../../', import.meta.url));
  const temp = realpathSync(mkdtempSync('/private/tmp/rd-f09-install-'));
  try {
    const instance = join(temp, '开发实例 数据');
    const version = join(temp, 'version');
    mkdirSync(join(instance, 'versions'), { recursive: true });
    const env = testEnvironment({ TMPDIR: temp, PNPM_CONFIG_OFFLINE: 'true', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      CLANG_MODULE_CACHE_PATH: join(temp, 'modules') });
    const invoke = (exe: string, args: string[]) => execFileSync(exe, args, { cwd: repo, env, encoding: 'utf8', timeout: 24_000 });
    invoke(process.execPath, ['--input-type=module', '-e', `
      import { execFileSync } from 'node:child_process';
      import { join } from 'node:path';
      import { packageMac } from './scripts/package-macos.mjs';
      const [id, instance, version, temp] = process.argv.slice(1);
      const swift = (args, capture) => execFileSync('/usr/bin/swift', [...args, '-j', '2', '--disable-sandbox',
        '--cache-path', join(temp, 'cache'), '--config-path', join(temp, 'config'),
        '--security-path', join(temp, 'security'), '--manifest-cache', 'local'],
        { encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' });
      await packageMac(id, instance, version, swift);
    `, 'dev-f09', instance, version, temp]);
    expect(existsSync(join(version, 'RawDesk.app'))).toBe(false);
    testUpdater('testOpenSourcePackageSigningPlan', { ...env, RAWDESK_TEST_OPEN_SOURCE_PACKAGE: version });
    const node = join(version, 'runtime/bin/node');
    expect(invoke(node, ['-p', 'process.versions.node.split(".")[0]']).trim()).toBe('24');
    expect(readFileSync(join(version, 'service/LaunchAgent.plist'), 'utf8')).toContain('@LAUNCHER@');
    const tools = join(temp, 'tools');
    const receipt = join(temp, 'compatibility-arguments');
    mkdirSync(tools);
    const pnpm = invoke('/usr/bin/which', ['pnpm']).trim();
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    writeFileSync(join(tools, 'pnpm'), [
      '#!/bin/sh',
      'printf "%s\\n" "$@" >> ' + quote(receipt),
      'PATH=${PATH#*:}; export PATH',
      'exec ' + quote(pnpm) + ' "$@"',
    ].join('\n') + '\n', { mode: 0o700 });
    const path = [tools, ...(env.PATH ?? '').split(':').filter(isAbsolute)].join(':');
    testUpdater('testFirstInstallCompatibilityThroughToolchain', { ...env, RAWDESK_TEST_OPEN_SOURCE_PACKAGE: version,
      RAWDESK_TEST_FIRST_INSTALL_PATH: path, RAWDESK_TEST_FIRST_INSTALL_ROOT: instance,
      RAWDESK_TEST_FIRST_INSTALL_CHECKOUT: repo }, 10_000);
    expect(readFileSync(receipt, 'utf8').trimEnd().split('\n')).toEqual([
      'test:compat', '--instance-root', instance, '--first-install', '--candidate', version,
    ]);
    testUpdater('testPublishedFirstTargetRecoversItsSealAndRejectsLinks', env);
    testUpdater('testSelectedFirstVersionFinishesWithoutRepointingCurrent', env);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}, 30_000);

it('locates the native launcher and registration template for Windows and Linux', async () => {
  const module = new URL('../../../../apps/supervisor/target/src/runtime/first-install.js', import.meta.url);
  const { packagedNativePaths } = await import(module.href);
  expect(packagedNativePaths('win32')).toEqual({ launcherPath: 'bin/rawdesk-launcher.exe', serviceTemplatePath: 'service/logon-task.xml' });
  expect(packagedNativePaths('linux')).toEqual({ launcherPath: 'bin/rawdesk-launcher', serviceTemplatePath: 'service/rawdesk.service' });
});
