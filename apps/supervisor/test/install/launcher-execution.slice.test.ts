import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { macOSLayout } from '@rawdesk/contracts/base';
import { allocateDevInstance, openDevInstance } from '../../src/dev-instance.js';
import { installationRoot, registerInstanceRoot } from '../../src/launchd.js';
import { selectDirectory } from '../../src/runtime/launcher.js';
import { cachedProgram } from '../stage-3/slice-7/approval-programs.js';
import { checkout, copySupervisorEntry, installCleanupHook, instancePair } from './instance-fixture.js';

const macTest = it.runIf(process.platform === 'darwin');

installCleanupHook(() => vi.unstubAllEnvs());

macTest('rejects a dangling installation root, ancestor or existing instance registration with the same error', async () => {
  const { home } = await instancePair((k, v) => vi.stubEnv(k, v));
  const missing = join(home, 'uninstalled');
  const alias = join(home, 'dangling');
  await symlink(missing, alias);
  expect(() => installationRoot('custom', home, alias)).toThrow('INSTANCE_MISMATCH');
  expect(() => installationRoot('custom', home, join(alias, 'nested'))).toThrow('INSTANCE_MISMATCH');
  const target = join(home, 'custom-location');
  await mkdir(target);
  await symlink(missing, macOSLayout.instanceRoot(home, 'custom'));
  expect(() => registerInstanceRoot('custom', home, target)).toThrow('INSTANCE_MISMATCH');
});

macTest('launches the desktop at the installed root and starts the newly selected supervisor on its next invocation', async () => {
  const { home, prod } = await instancePair((k, v) => vi.stubEnv(k, v));
  const address = allocateDevInstance(home, join(home, 'custom build'));
  const dev = openDevInstance(address.instanceId, home);
  const launcher = join(dev.instanceRoot, macOSLayout.instanceFiles.launcher);
  await mkdir(dirname(launcher));
  await copyFile(cachedProgram(checkout, 'rawdesk-launcher'), launcher);
  const run = (program: string, extra: string[] = []) => spawnSync(launcher, ['--instance=' + dev.instance.instanceId, program, ...extra],
    { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8' });
  for (const id of ['first', 'next']) {
    const build = { buildId: id, artifactDigest: (id === 'first' ? 'a' : 'b').repeat(64) };
    const version = join(dev.instanceRoot, macOSLayout.versionDirectory(id, build.artifactDigest));
    await mkdir(join(version, 'runtime/bin'), { recursive: true });
    await mkdir(join(version, 'RawDesk.app/Contents/MacOS'), { recursive: true });
    await writeFile(join(version, 'runtime/bin/node'), '#!/bin/sh\npwd -P\n', { mode: 0o700 });
    await writeFile(join(version, 'RawDesk.app/Contents/MacOS/RawDesk'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    await selectDirectory(dev.instanceRoot, build);
    const started = run('supervisor');
    expect(started.status, started.stderr).toBe(0);
    expect(started.stdout.trim()).toBe(await realpath(version));
    const root = await realpath(dev.instanceRoot);
    expect(run('desktop').stdout.trim().split('\n')).toEqual([
      '--instance=' + dev.instance.instanceId, '--instance-root=' + root]);
    expect(run('desktop', ['--instance-root=' + root]).stdout.trim().split('\n')).toEqual([
      '--instance=' + dev.instance.instanceId, '--instance-root=' + root]);
    expect(run('desktop', ['--instance-root=' + prod.instanceRoot]).stderr).toContain('INSTANCE_MISMATCH');
  }
});

macTest('executes the installed launcher with its own target or either explicit prod spelling', async () => {
  const { dev, prod, home } = await instancePair((k, v) => vi.stubEnv(k, v));
  const instances = dirname(dev.instanceRoot);
  const relocated = join(home, 'instance-data');
  await rename(instances, relocated);
  await symlink(relocated, instances);
  const installed = await copySupervisorEntry(join(dev.instanceRoot, 'versions/build'));
  const entry = await copySupervisorEntry(join(dirname(relocated), 'versions/checkout'));
  for (const root of [dev.instanceRoot, prod.instanceRoot]) {
    const file = join(root, macOSLayout.instanceFiles.launcher);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '#!/bin/sh\nprintf "%s\\n" "$0" "$@" "$RAWDESK_INSTANCE_ID" "${RAWDESK_SESSION_TOKEN-unset}"\n',
      { mode: 0o700 });
  }
  const env = { HOME: home, PATH: '', RAWDESK_INSTANCE_ID: 'prod', RAWDESK_SESSION_TOKEN: 'foreign-token' };
  const query = ['conversation', 'read', '--world=world', '--role=ceo'];
  for (const [program, prefix, id] of [
    [installed, [], dev.instance.instanceId], [installed, ['--instance=prod'], 'prod'],
    [installed, ['--instance', 'prod'], 'prod'], [entry, [dev.instance.instanceId], dev.instance.instanceId],
  ] as const) {
    const output = execFileSync(process.execPath, [program, ...prefix, 'cli', ...query], { env, encoding: 'utf8' });
    expect(output.trim().split('\n')).toEqual([join(macOSLayout.instanceRoot(home, id), macOSLayout.instanceFiles.launcher),
      '--instance=' + id, 'cli', ...query, id, 'unset']);
  }
  const missing = spawnSync(process.execPath, [installed, '--instance'], { env, encoding: 'utf8' });
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain('INSTANCE_MISMATCH');
});
