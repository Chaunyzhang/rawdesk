// Toolchain already compiles the Swift caller. This test port gives it built
// inputs for the preparatory commands, then runs the real packager and check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { packageMac } from '../../../../scripts/package-macos.mjs';

const [invoked, ...args] = process.argv.slice(2);
const command = basename(invoked);
const config = JSON.parse(readFileSync(join(dirname(realpathSync(invoked)), 'fixture.json'), 'utf8'));
const { repo, pnpm, compatTools, receipt } = config;
const cwd = process.cwd();
const realEnv = { ...process.env, ...config.packageEnv, PATH: config.path };
const inCheckout = () => {
  assert.ok(cwd.startsWith(config.scratch + '/work.') && basename(cwd) === 'source', 'Expected isolated updater checkout');
};

if (command === 'pnpm' && cwd === repo) {
  // The checkout was already built before the slice. Keep the compatibility
  // program real while its nested incremental TypeScript check stays read-only.
  assert.deepEqual(args, ['exec', 'tsc', '-b', 'apps/engine', 'apps/supervisor']);
  execFileSync(pnpm, [...args, '--dry'], { cwd, env: realEnv, stdio: 'inherit' });
} else {
  inCheckout();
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
    Object.assign(process.env, realEnv, { CLANG_MODULE_CACHE_PATH: join(config.scratch, 'modules') });
    const swift = (args, capture) => {
      const path = flag => realpathSync(dirname(args[args.indexOf(flag) + 1]));
      assert.ok(path('--package-path').startsWith(config.scratch + '/'));
      assert.equal(path('--package-path'), path('--scratch-path'));
      return execFileSync('/usr/bin/swift', [...args, '-j', '2', '--disable-sandbox', '-Xswiftc', '-Onone',
        '--cache-path', join(config.scratch, 'cache'), '--config-path', join(config.scratch, 'config'),
        '--security-path', join(config.scratch, 'security'), '--manifest-cache', 'local'],
        { encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' });
    };
    await packageMac('dev-f09', config.instance, join(cwd, 'target/version'), swift);
  } else if (command === 'pnpm' && args[0] === 'test:compat') {
    assert.deepEqual(args, ['test:compat', '--instance-root', config.instance, '--first-install', '--candidate', config.staged]);
    execFileSync(pnpm, args, { cwd: repo, env: { ...realEnv, PATH: compatTools + ':' + config.path }, stdio: 'inherit' });
  } else {
    throw Error('Unexpected first-install command: ' + [command, ...args].join(' '));
  }
}
