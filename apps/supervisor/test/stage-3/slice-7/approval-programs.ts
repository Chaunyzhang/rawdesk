import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export function installApprovalPrograms(checkout: string, bin: string) {
  const windows = process.platform === 'win32';
  const proxy = windows ? 'rawdesk-tree-proxy.exe' : 'rawdesk-tree-proxy';
  copyFileSync(join(checkout, 'apps/tree-proxy/target/release', proxy), join(bin, proxy));
  if (process.platform === 'linux') return;
  const sources = windows ? [fileURLToPath(new URL('./vendor-launcher.rs', import.meta.url))] : [
    join(checkout, 'packages/process-platform/native/macos/process-identity.c'),
    join(checkout, 'apps/supervisor/test/stage-2/task-wire/boot-probe.c'),
  ];
  const hash = createHash('sha256').update(JSON.stringify([process.platform, process.arch, process.execPath]));
  for (const file of sources) hash.update(readFileSync(file));
  const dir = join(checkout, 'apps/supervisor/target/test/stage-3/slice-7', hash.digest('hex'));
  mkdirSync(dir, { recursive: true });
  // Vitest can start both Slice files at once. The OS releases the lock on worker exit.
  const lock = new DatabaseSync(join(dir, 'build.lock'), { timeout: 30_000 });
  try {
    lock.exec('BEGIN IMMEDIATE');
    for (const source of sources) {
      const identity = basename(source) === 'process-identity.c';
      const name = windows ? 'vendor.exe' : identity ? 'process-identity' : 'boot-probe.dylib';
      const output = join(dir, name);
      if (!existsSync(output)) {
        const tmp = output + (windows ? '.part.exe' : '.part');
        try {
          if (windows) execFileSync('rustc', [source, '-o', tmp], { env: { ...process.env, RAWDESK_FIXTURE_NODE: process.execPath } });
          else execFileSync('xcrun', ['clang', ...(identity ? ['-std=c17', source, '-lproc'] : ['-dynamiclib', source]), '-o', tmp]);
          renameSync(tmp, output);
        } finally { rmSync(tmp, { force: true }); }
      }
      copyFileSync(output, join(bin, name));
    }
    lock.exec('COMMIT');
  } finally { lock.close(); }
}
