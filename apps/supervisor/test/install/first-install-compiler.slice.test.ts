import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { allocateDevInstance } from '../../src/dev-instance.js';
import { checkout, installCleanupHook, instancePair } from './instance-fixture.js';

const macTest = it.runIf(process.platform === 'darwin');

installCleanupHook(() => vi.unstubAllEnvs());

macTest('runs the first-install compiler outside a Unicode instance root and removes its scratch on failure', async () => {
  const { home } = await instancePair((k, v) => vi.stubEnv(k, v));
  const root = join(home, '开发实例 自选目录');
  const { instanceId } = allocateDevInstance(home, root);
  const inherited = join(root, '临时 目录');
  const tools = join(home, 'tools');
  await mkdir(inherited);
  await mkdir(tools);
  const repository = join(home, 'source');
  execFileSync('/usr/bin/git', ['init', '--quiet', repository]);
  execFileSync('/usr/bin/git', ['-C', repository, 'remote', 'add', 'origin', 'https://github.com/fixture/rawdesk.git']);
  // The first Node version check runs inside the actual installer environment.
  // Probe Swift there and end the install before it fetches or creates keys.
  await writeFile(join(tools, 'node'), [
    '#!/bin/sh', 'set -eu', 'pwd -P > "$HOME/workdir"', 'printf "%s\\n" "$TMPDIR" > "$HOME/scratch"',
    '/usr/bin/stat -f "%Lp" "$TMPDIR" > "$HOME/mode"',
    '/usr/bin/xcrun swiftc -print-target-info > "$HOME/target-info.json"', 'echo 23', '',
  ].join('\n'), { mode: 0o700 });
  const installer = join(checkout, 'packages/system-integrations/native/macos/key-agent/install.sh');
  const result = spawnSync(installer, ['first-install', instanceId, root, 'fixture/rawdesk', '0'.repeat(40), 'simulated', '../source'], {
    cwd: root, env: { HOME: home, TMPDIR: inherited, PATH: [tools, '/usr/bin', '/bin'].join(delimiter) }, encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Expected Node 24');
  const scratch = (await readFile(join(home, 'scratch'), 'utf8')).trim();
  expect(scratch).toMatch(/^\/[\x20-\x7e]+$/);
  expect(scratch.startsWith(await realpath(root) + '/')).toBe(false);
  expect((await readFile(join(home, 'workdir'), 'utf8')).trim()).toBe(scratch);
  expect((await readFile(join(home, 'mode'), 'utf8')).trim()).toBe('700');
  expect(JSON.parse(await readFile(join(home, 'target-info.json'), 'utf8')).target.triple).toContain('apple-macos');
  expect(existsSync(scratch)).toBe(false);
});
