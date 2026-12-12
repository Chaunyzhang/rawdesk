import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const runExecFile = promisify(execFile);

// Status helpers may start a vendor CLI themselves. A probe owns that whole tree.
export async function probeOutput(program: string, args: string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; timeout: number; signal?: AbortSignal | undefined;
  firstLine?: (line: string) => void;
}) {
  const deadline = AbortSignal.timeout(options.timeout);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  signal.throwIfAborted();
  const windows = process.platform === 'win32';
  const child = spawn(program, args, { cwd: options.cwd, env: options.env, windowsHide: true,
    detached: !windows, stdio: ['ignore', 'pipe', 'ignore'] });
  const stop = () => {
    if (!child.pid) return;
    child.stdout.destroy();
    if (windows) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      execFile(join(process.env.SystemRoot!, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 1000 }, error => { if (error) child.kill('SIGKILL'); });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL'); }
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  const chunks: Buffer[] = [];
  let firstLine = options.firstLine;
  let bytes = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    const prior = bytes;
    bytes += chunk.length;
    if (bytes <= 1024 * 1024) chunks.push(chunk);
    else if (prior <= 1024 * 1024) stop();
    if (firstLine && chunk.includes(10)) {
      firstLine(Buffer.concat(chunks).toString('utf8').split('\n')[0]!);
      firstLine = undefined;
    }
  });
  try {
    const [code] = await once(child, 'close');
    signal.throwIfAborted();
    if (code !== 0 || bytes > 1024 * 1024) throw Error('Agent probe failed');
    return Buffer.concat(chunks).toString('utf8');
  } finally { signal.removeEventListener('abort', stop); }
}
