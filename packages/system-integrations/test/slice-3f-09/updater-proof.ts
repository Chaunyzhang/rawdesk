import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

const bundle = fileURLToPath(new URL('../../../../apps/supervisor/target/test/stage-3/task-6/updater/build/debug/RawDeskUpdaterPackageTests.xctest', import.meta.url));

export async function testUpdater(name: string, env = process.env, timeout = 4_000) {
  const child = spawn('/usr/bin/xcrun', ['xctest', '-XCTest', 'RawDeskUpdaterTests.ArtifactDigestTests/' + name, bundle],
    { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const killGroup = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  };
  let output = '';
  child.stdout.on('data', bytes => { output += bytes.toString(); });
  child.stderr.on('data', bytes => { output += bytes.toString(); });
  const timer = setTimeout(killGroup, timeout);
  try {
    const [status, signal] = await once(child, 'close');
    expect(status, String(signal ?? '') + '\n' + output).toBe(0);
  } finally {
    clearTimeout(timer);
    killGroup();
  }
  expect(output).toContain('Executed 1 test, with 0 failures');
  expect(output).toMatch(/Test Case .* passed/);
}
