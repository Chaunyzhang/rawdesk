import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../scripts/build.mjs';
import { testEnvironment } from '../test-environment.mjs';
import { testUpdater } from './updater-proof.js';

it.runIf(process.platform === 'darwin')('runs the native first-install command sequence and stages the open-source runtime', async () => {
  const repo = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
  const temp = realpathSync(mkdtempSync('/private/tmp/rd-f09-install-'));
  onTestFinished(() => rmSync(temp, { recursive: true, force: true }));
  try {
    const instance = join(temp, '开发实例 数据');
    const staged = join(temp, 'version');
    const scratch = join(temp, 'compat-scratch');
    mkdirSync(join(instance, 'versions'), { recursive: true });
    const env = testEnvironment({ TMPDIR: temp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', COREPACK_ENABLE_NETWORK: '0' });
    const tools = join(temp, 'tools');
    const receipt = join(temp, 'compatibility-arguments');
    mkdirSync(tools);
    const path = (env.PATH ?? '').split(':').filter(isAbsolute).join(':');
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    const tool = fileURLToPath(new URL('./install-tools.mjs', import.meta.url));
    for (const name of ['pnpm', 'node', 'cargo']) {
      writeFileSync(join(tools, name), '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(tool) + ' "$0" "$@"\n', { mode: 0o700 });
    }
    writeFileSync(join(tools, 'fixture.json'), JSON.stringify({ repo, receipt, scratch, instance }));
    await testUpdater('testFirstInstallCompatibilityThroughToolchain', { ...env, RAWDESK_TEST_OPEN_SOURCE_PACKAGE: staged,
      RAWDESK_TEST_FIRST_INSTALL_PATH: tools + ':' + path, RAWDESK_TEST_FIRST_INSTALL_ROOT: instance });
    expect(readFileSync(receipt, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))).toEqual([
      ['pnpm', 'install', '--frozen-lockfile'],
      ['cargo', 'build', '--release', '--locked', '--manifest-path', 'apps/tree-proxy/Cargo.toml'],
      ['pnpm', 'build'],
      ['node', 'scripts/package-macos.mjs', 'dev-f09', instance],
    ]);
    expect(existsSync(join(staged, 'RawDesk.app'))).toBe(false);
    expect(execFileSync(join(staged, 'runtime/bin/node'), ['-p', 'process.versions.node.split(".")[0]'],
      { env, encoding: 'utf8' }).trim()).toBe('24');
    expect(readFileSync(join(staged, 'service/LaunchAgent.plist'), 'utf8')).toContain('@LAUNCHER@');
  } finally { rmSync(temp, { recursive: true, force: true }); }
}, 30_000);

it.runIf(process.platform === 'darwin')('builds the open-source package signing plan from the staged package', async () => {
  const staged = testFixture('open-source-package');
  const env = testEnvironment({ TMPDIR: tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', COREPACK_ENABLE_NETWORK: '0' });
  expect(existsSync(join(staged, 'RawDesk.app'))).toBe(false);
  await testUpdater('testOpenSourcePackageSigningPlan', { ...env, RAWDESK_TEST_OPEN_SOURCE_PACKAGE: staged });
});

it.runIf(process.platform === 'darwin')('verifies published payloads before resealing and keeps the selected version', async () => {
  for (const test of ['testPublishedFirstTargetRecoversItsSealAndRejectsLinks', 'testResumeMacValidatesBeforeSealing',
    'testSelectedFirstVersionFinishesWithoutRepointingCurrent']) await testUpdater(test);
});
