import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { expect } from 'vitest';

const { updaterSwift, updaterTestBundle } =
  await import(new URL('../../../../scripts/build.mjs', import.meta.url).href);

export async function testUpdater(name: string, env = process.env, timeout = 4_000) {
  if (!existsSync(updaterTestBundle)) {
    throw Error('缺少更新器 Swift 测试夹具 ' + updaterTestBundle + '。先运行 pnpm build:test-fixtures（pnpm test 会自动构建）。');
  }
  // Test files run in parallel against one built bundle; the scratch lock would queue them behind long runs.
  const [swift, args, options] = updaterSwift('test', '--skip-build', '--disable-xctest', '--ignore-lock',
    '--filter', 'RawDeskUpdaterTests.ArtifactDigestTests/' + name + '\\(\\)');
  const child = spawn(swift, args, { ...options, env: { ...env, CLANG_MODULE_CACHE_PATH: options.env.CLANG_MODULE_CACHE_PATH },
    detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
