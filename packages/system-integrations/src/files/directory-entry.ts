import { spawnSync } from 'node:child_process';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OpenObject } from './guard.js';

const worker = fileURLToPath(new URL('./entry-worker' + extname(fileURLToPath(import.meta.url)), import.meta.url));
export function directoryEntry(parent: OpenObject, action: 'mkdir' | 'stage' | 'create' | 'unlink', name: string, arg = '', input?: Buffer) {
  parent.verify();
  const result = spawnSync(process.execPath, [worker, parent.id.volumeId, parent.id.fileId, action, name, arg], {
    cwd: parent.path, input, windowsHide: true, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const code = result.status === 2 ? 'EXDEV' : result.status === 3 ? 'WRITE_CONFLICT' : result.status === 5 ? 'ENOENT' : 'EIO';
    throw Object.assign(new Error('Holder directory operation failed'), { code });
  }
  parent.verify();
  return result.stdout;
}
