import { watch } from 'node:fs';
import { basename, dirname } from 'node:path';

export function waitForFile<T>(
  filePath: string,
  read: () => T | undefined,
  label: string,
  timeoutMs = 8_000,
): Promise<T> {
  const immediate = read();
  if (immediate !== undefined) return Promise.resolve(immediate);
  const targetName = basename(filePath);
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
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
    const watcher = watch(dirname(filePath), (_event, name) => {
      if (!name || String(name) === targetName) check();
    });
    const timer = setTimeout(() => { // test-rules: allow 等待外部测试进程写出信号文件的兜底超时
      cleanup();
      reject(Error(`${label} timed out waiting for ${filePath}`));
    }, timeoutMs);
    watcher.on('error', error => {
      cleanup();
      reject(error);
    });
    check();
  });
}
