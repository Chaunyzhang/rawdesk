import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const fixtures = {
  'process-identity': ['packages/process-platform/native/macos/process-identity.c', '-std=c17', '-O2', '-lproc'],
  'boot-probe.dylib': ['apps/supervisor/test/stage-2/task-wire/boot-probe.c', '-dynamiclib'],
  'rawdesk-file-publish': ['packages/system-integrations/native/macos/files/publish.c', '-Wall', '-Wextra', '-Werror'],
  'rawdesk-launcher': ['apps/supervisor/native/launcher.c', '-std=c17', '-Wall', '-Wextra', '-Werror'],
  'rawdesk-launcher-cold-start': ['apps/supervisor/native/launcher.c', '-std=c17', '-Wall', '-Wextra', '-Werror', '-DCOLD_START_OBSERVATION_MS=800'],
  'cold-start-probe': ['apps/supervisor/test/cold-start-probe.c', '-std=c17', '-Wall', '-Wextra', '-Werror'],
  'vendor.exe': ['apps/supervisor/test/stage-3/slice-7/vendor-launcher.rs'],
} as const;

export function cachedProgram(checkout: string, name: keyof typeof fixtures) {
  const [path, ...flags] = fixtures[name];
  const source = join(checkout, path);
  const hash = createHash('sha256').update(JSON.stringify([name, flags, process.platform, process.arch, process.execPath]))
    .update(readFileSync(source)).digest('hex');
  const dir = join(checkout, 'apps/supervisor/target/test/native-fixtures', hash);
  const output = join(dir, name);
  if (existsSync(output)) return output;
  mkdirSync(dir, { recursive: true });
  const lock = new DatabaseSync(join(dir, 'build.lock'), { timeout: 30_000 });
  try {
    lock.exec('BEGIN IMMEDIATE');
    if (!existsSync(output)) {
      const tmp = join(dir, 'building-' + name);
      try {
        if (name === 'vendor.exe') execFileSync('rustc', [source, '-o', tmp], { env: { ...process.env, RAWDESK_FIXTURE_NODE: process.execPath } });
        else execFileSync('xcrun', ['clang', source, ...flags, '-o', tmp]);
        renameSync(tmp, output);
      } finally { rmSync(tmp, { force: true }); }
    }
    lock.exec('COMMIT');
  } finally { lock.close(); }
  return output;
}

export function buildSupervisorTestFixtures(checkout: string) {
  const names: readonly (keyof typeof fixtures)[] = process.platform === 'win32'
    ? ['vendor.exe']
    : process.platform === 'darwin'
      ? ['process-identity', 'boot-probe.dylib', 'rawdesk-file-publish', 'rawdesk-launcher', 'rawdesk-launcher-cold-start', 'cold-start-probe']
      : [];
  for (const name of names) cachedProgram(checkout, name);
}

export const proxyName = process.platform === 'win32' ? 'rawdesk-tree-proxy.exe' : 'rawdesk-tree-proxy';

export function installApprovalPrograms(checkout: string, bin: string) {
  copyFileSync(join(checkout, 'apps/tree-proxy/target/release', proxyName), join(bin, proxyName));
  const names = process.platform === 'win32' ? ['vendor.exe'] as const :
    process.platform === 'darwin' ? ['process-identity', 'boot-probe.dylib'] as const : [];
  for (const name of names) copyFileSync(cachedProgram(checkout, name), join(bin, name));
}
