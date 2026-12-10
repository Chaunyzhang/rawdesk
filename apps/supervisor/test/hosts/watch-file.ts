import { watch } from 'node:fs';
import { basename, dirname } from 'node:path';

export function waitForFile<T>(
  filePath: string,
  read: () => T | undefined,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(Error(`${label} aborted waiting for ${filePath}`, { cause: signal.reason }));
  const immediate = read();
  if (immediate !== undefined) return Promise.resolve(immediate);
  const targetName = basename(filePath);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(Error(`${label} aborted waiting for ${filePath}`, { cause: signal?.reason }));
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      watcher.close();
    };
    const check = () => {
      try {
        const value = read();
        if (value !== undefined) {
          cleanup();
          resolve(value);
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const watcher = watch(dirname(filePath), { persistent: false }, (_event, name) => {
      if (!name || String(name) === targetName) check();
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    watcher.on('error', error => {
      cleanup();
      reject(error);
    });
    check();
  });
}
