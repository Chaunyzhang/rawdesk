import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { withRoot } from '../task-6/fixture.js';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../../scripts/build.mjs';

it.runIf(process.platform === 'darwin')('requires the Mac addon before signing and verifies historical manifests without it', async () => {
  const build = testFixture('updater-build');
  await withRoot(async scratch => {
    const runner = join(scratch, 'signing-plan'), version = join(scratch, 'version');
    execFileSync('/usr/bin/xcrun', ['swiftc', '-I', join(build, 'Modules'), '-I', join(build, 'KeyAgentIPC.build'),
      '-module-cache-path', join(build, 'ModuleCache'), fileURLToPath(new URL('./signing-plan.swift', import.meta.url)),
      '-Xlinker', '-filelist', '-Xlinker', join(build, 'RawDeskUpdater.product/Objects.LinkFileList'),
      '-framework', 'Security', '-lsqlite3', '-o', runner]);
    for (const name of ['bin/RawDeskUpdater', 'runtime/bin/node', 'bin/rawdesk-tree-proxy', 'bin/rawdesk-launcher', 'bin/process-identity']) {
      const target = join(version, name);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(runner, target);
    }
    for (const name of ['engine', 'supervisor', 'cli', 'driver-host']) await writeFile(join(version, 'bin', name + '.js'), '');
    const plan = (mode: string) => spawnSync(runner, [version, mode], { encoding: 'utf8' });
    expect(plan('build').stderr).toContain('rawdesk_owner.node');
    const historical = plan('historical');
    expect(historical.status, historical.stderr).toBe(0);
    const addon = join(version, 'bin/rawdesk_owner.node');
    await copyFile(runner, addon);
    expect(plan('build').stdout.split('\n')).toContain('bin/rawdesk_owner.node');
    await writeFile(addon, 'invalid');
    expect(plan('historical').stderr).toContain('rawdesk_owner.node');
  });
}, 20_000);
