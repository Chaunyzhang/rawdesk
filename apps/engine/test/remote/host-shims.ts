import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

// Same sandbox shims as slice-8: the boot UUID and kernel limits are hidden here. The tree proxy loads the boot probe,
// and each forked shared driver host is kept with its exit so a test can reach it and wait for it.
export function childProcessShim(
  actual: typeof import('node:child_process'),
  hostProcesses: Map<ChildProcess, Promise<unknown>>,
  proxyProcesses?: Map<number, Promise<unknown>>,
) {
  const run = promisify(actual.execFile);
  const wrapped = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  Object.defineProperty(wrapped, promisify.custom, { value(file: string, args: string[], ...rest: unknown[]) {
    if (process.platform === 'darwin' && file === '/usr/sbin/sysctl') return Promise.resolve({ stdout: args[1] === 'kern.bootsessionuuid' ? 'fixture-boot' : '20000\n200000\n2000' });
    return Reflect.apply(run, undefined, [file, args, ...rest]);
  } });
  return { ...actual, execFile: wrapped, fork(...args: Parameters<typeof actual.fork>) {
    const child = actual.fork(...args);
    if (Array.isArray(args[1]) && args[1].includes('--shared-host')) hostProcesses.set(child, once(child, 'exit'));
    return child;
  }, spawn: (...args: Parameters<typeof actual.spawn>) => {
    const options = args[2];
    if (process.platform === 'darwin' && typeof args[0] === 'string' && args[0].endsWith('/rawdesk-tree-proxy') && options?.env)
      options.env = { ...options.env, DYLD_INSERT_LIBRARIES: join(dirname(args[0]), 'boot-probe.dylib') };
    const child = actual.spawn(...args);
    if (proxyProcesses && typeof args[0] === 'string' && args[0].endsWith('/rawdesk-tree-proxy') && child.pid) {
      proxyProcesses.set(child.pid, once(child, 'exit'));
    }
    return child;
  } };
}
