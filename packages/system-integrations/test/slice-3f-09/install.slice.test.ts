import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { testEnvironment } from '../test-environment.mjs';
import { testUpdater } from './updater-proof.js';

it.runIf(process.platform === 'darwin')('runs the full native first-install command sequence and packages the open-source runtime', async () => {
  const repo = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
  const temp = realpathSync(mkdtempSync('/private/tmp/rd-f09-install-'));
  try {
    const instance = join(temp, '开发实例 数据');
    const staged = join(temp, 'version');
    const scratch = join(temp, 'compat-scratch');
    mkdirSync(join(instance, 'versions'), { recursive: true });
    const env = testEnvironment({ TMPDIR: temp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
    const tools = join(temp, 'tools');
    const compatTools = join(temp, 'compat-tools');
    const receipt = join(temp, 'compatibility-arguments');
    mkdirSync(tools);
    mkdirSync(compatTools);
    const pnpm = execFileSync('/usr/bin/which', ['pnpm'], { env, encoding: 'utf8' }).trim();
    const path = (env.PATH ?? '').split(':').filter(isAbsolute).join(':');
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    const tool = fileURLToPath(new URL('./install-tools.mjs', import.meta.url));
    for (const name of ['pnpm', 'node', 'cargo']) {
      writeFileSync(join(tools, name), '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(tool) + ' "$0" "$@"\n', { mode: 0o700 });
    }
    symlinkSync(join(tools, 'pnpm'), join(compatTools, 'pnpm'));
    const packageEnv = { PNPM_CONFIG_OFFLINE: 'true', PNPM_CONFIG_STORE_DIR: env.PNPM_CONFIG_STORE_DIR,
      PNPM_CONFIG_CACHE_DIR: env.PNPM_CONFIG_CACHE_DIR };
    writeFileSync(join(tools, 'fixture.json'), JSON.stringify({ repo, pnpm, compatTools, receipt, scratch, instance, staged, path, packageEnv }));
    await testUpdater('testFirstInstallCompatibilityThroughToolchain', { ...env, RAWDESK_TEST_OPEN_SOURCE_PACKAGE: staged,
      RAWDESK_TEST_FIRST_INSTALL_PATH: tools + ':' + path, RAWDESK_TEST_FIRST_INSTALL_ROOT: instance }, 27_000);
    expect(readFileSync(receipt, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))).toEqual([
      ['pnpm', 'install', '--frozen-lockfile'],
      ['cargo', 'build', '--release', '--locked', '--manifest-path', 'apps/tree-proxy/Cargo.toml'],
      ['pnpm', 'build'],
      ['node', 'scripts/package-macos.mjs', 'dev-f09', instance],
      ['pnpm', 'test:compat', '--instance-root', instance, '--first-install', '--candidate', staged],
    ]);
    expect(existsSync(join(staged, 'RawDesk.app'))).toBe(false);
    await testUpdater('testOpenSourcePackageSigningPlan', { ...env, RAWDESK_TEST_OPEN_SOURCE_PACKAGE: staged });
    expect(execFileSync(join(staged, 'runtime/bin/node'), ['-p', 'process.versions.node.split(".")[0]'],
      { env, encoding: 'utf8' }).trim()).toBe('24');
    expect(readFileSync(join(staged, 'service/LaunchAgent.plist'), 'utf8')).toContain('@LAUNCHER@');
  } finally { rmSync(temp, { recursive: true, force: true }); }
}, 30_000);

it.runIf(process.platform === 'darwin')('verifies published payloads before resealing and keeps the selected version', async () => {
  for (const test of ['testPublishedFirstTargetRecoversItsSealAndRejectsLinks', 'testResumeMacValidatesBeforeSealing',
    'testSelectedFirstVersionFinishesWithoutRepointingCurrent']) await testUpdater(test);
});

it('locates the native launcher and registration template for Windows and Linux', async () => {
  const module = new URL('../../../../apps/supervisor/target/src/runtime/first-install.js', import.meta.url);
  const { packagedNativePaths } = await import(module.href);
  expect(packagedNativePaths('win32')).toEqual({ launcherPath: 'bin/rawdesk-launcher.exe', serviceTemplatePath: 'service/logon-task.xml' });
  expect(packagedNativePaths('linux')).toEqual({ launcherPath: 'bin/rawdesk-launcher', serviceTemplatePath: 'service/rawdesk.service' });
});
