import { homedir, userInfo } from 'node:os';
import { isAbsolute } from 'node:path';
import { probeOutput } from './probe-process.js';

const keys = new Set(['PATH', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'LANG']);

export async function loginShellEnvironment(inherited: NodeJS.ProcessEnv, signal?: AbortSignal) {
  if (process.platform === 'win32') return inherited;
  try {
    const shell = inherited.SHELL || userInfo().shell;
    if (!shell || !isAbsolute(shell)) return inherited;
    const home = inherited.HOME || homedir();
    const output = await probeOutput(shell, ['-ilc', "printf '\\0rawdesk-env\\0'; /usr/bin/env -0"], {
      cwd: home, env: inherited, timeout: 4000, signal,
    });
    const values = output.split('\0rawdesk-env\0')[1]?.split('\0');
    if (!values) return inherited;
    const result: NodeJS.ProcessEnv = {};
    for (const pair of values) {
      const separator = pair.indexOf('=');
      const key = pair.slice(0, separator);
      if (keys.has(key) && separator > 0) result[key] = pair.slice(separator + 1);
    }
    return result.PATH ? { ...inherited, ...result } : inherited;
  } catch {
    signal?.throwIfAborted();
    return inherited;
  }
}

const initialEnvironment = Object.fromEntries([...keys].map(key => [key, process.env[key]]));

export async function refreshLoginShell(signal?: AbortSignal) {
  const resolved = await loginShellEnvironment({ ...process.env, ...initialEnvironment }, signal);
  for (const key of keys) {
    if (resolved[key] === undefined) delete process.env[key];
    else process.env[key] = resolved[key];
  }
}
