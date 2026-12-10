import { execFile, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { vi } from 'vitest';

// Report both failures, keeping the original exception (including structured RPC failures) intact.
export async function withCleanup<T>(run: () => Promise<T>, cleanup: () => unknown) {
  let failed = false;
  try { return await run(); }
  catch (error) { failed = true; throw error; }
  finally {
    try { await cleanup(); }
    catch (error) {
      if (!failed) throw error;
      console.error('Additional slice fixture cleanup failure:', error);
    }
  }
}

function signal(pid: number, value: 0 | 'SIGKILL') {
  try { process.kill(pid, value); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

function enginePid(path: string) {
  let contents: string;
  try { contents = readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const pid = Number(contents);
  if (!Number.isSafeInteger(pid) || pid <= 1) throw Error('Invalid fixture engine PID');
  return pid;
}

async function terminate(pid: number) {
  if (process.platform !== 'win32') { signal(pid, 'SIGKILL'); return; }
  if (!signal(pid, 0)) return;
  try {
    await promisify(execFile)(join(process.env.SystemRoot!, 'System32', 'taskkill.exe'),
      ['/pid', String(pid), '/t', '/f'], { windowsHide: true, timeout: 2000 });
  } catch (error) { if (signal(pid, 0)) throw error; }
}

export async function stopChild(child: ChildProcess, exited: Promise<unknown>, stop: () => void, guardianEngineFile?: string) {
  const pid = child.pid;
  if (!pid) return; // spawn failed before assigning a PID
  const group = guardianEngineFile && process.platform !== 'win32' ? -pid : pid;
  await withCleanup(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const grace = new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); }); // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
      if (child.connected) stop();
      await Promise.race([exited, grace]);
    } finally { clearTimeout(timer); }
  }, async () => {
    // Even a failed disconnect or an already dead guardian can leave an engine behind.
    await withCleanup(() => terminate(group), async () => {
      const engine = guardianEngineFile && enginePid(guardianEngineFile);
      if (engine) await terminate(engine);
      await vi.waitFor(() => {
        for (const owned of new Set([pid, group, ...(engine ? [engine] : [])])) {
          if (signal(owned, 0)) throw Error('Fixture process still alive: ' + owned);
        }
      }, { timeout: 2000 });
    });
    await exited;
  });
}
