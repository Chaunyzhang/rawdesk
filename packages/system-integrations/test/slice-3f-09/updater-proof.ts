import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect } from 'vitest';

const { updaterTest } =
  await import(new URL('../../../../scripts/build.mjs', import.meta.url).href);

export async function testUpdater(name: string, env = process.env, timeout = 4_000) {
  const [host, args, runtime] = updaterTest(name);
  const child = spawn(host, args, { env: { ...env, ...runtime }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
  // A skipped or unmatched test also exits 0, so require this test's own pass line.
  expect(output).toContain('Test run with 1 test ');
  expect(output).toContain('✔ Test ' + name + '() passed');
}
