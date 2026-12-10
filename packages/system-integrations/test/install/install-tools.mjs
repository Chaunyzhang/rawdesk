// Toolchain already compiles the Swift caller. This test port gives it built
// inputs for the preparatory commands, then copies the prebuilt open-source package.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { testFixture } from '../../../../scripts/build.mjs';

const [invoked, ...args] = process.argv.slice(2);
const command = basename(invoked);
const config = JSON.parse(readFileSync(join(dirname(realpathSync(invoked)), 'fixture.json'), 'utf8'));
const { repo, receipt } = config;
const cwd = process.cwd();
assert.ok(cwd.startsWith(config.scratch + '/work.') && basename(cwd) === 'source', 'Expected isolated updater checkout');
appendFileSync(receipt, JSON.stringify([command, ...args]) + '\n');
if (command === 'cargo') {
  assert.deepEqual(args, ['build', '--release', '--locked', '--manifest-path', 'apps/tree-proxy/Cargo.toml']);
  assert.ok(existsSync(join(repo, 'apps/tree-proxy/target/release/rawdesk-tree-proxy')));
} else if (command === 'pnpm' && args[0] === 'install') {
  assert.deepEqual(args, ['install', '--frozen-lockfile']);
  assert.ok(existsSync(join(repo, 'node_modules/.pnpm')));
} else if (command === 'pnpm' && args[0] === 'build') {
  assert.deepEqual(args, ['build']);
  assert.ok(existsSync(join(repo, 'apps/engine/target/src/main.js')));
} else if (command === 'node') {
  assert.deepEqual(args, ['scripts/package-macos.mjs', 'dev-f09', config.instance]);
  const stagedVersion = join(cwd, 'target/version');
  mkdirSync(dirname(stagedVersion), { recursive: true });
  try {
    execFileSync('/bin/cp', ['-cR', testFixture('open-source-package'), stagedVersion]);
  } catch {
    cpSync(testFixture('open-source-package'), stagedVersion, { recursive: true, verbatimSymlinks: true });
  }
} else {
  throw Error('Unexpected first-install command: ' + [command, ...args].join(' '));
}
