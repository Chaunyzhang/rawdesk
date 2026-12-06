import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FileIdentity } from '@rawdesk/contracts/work';
import type { OpenObject } from './guard.js';

const worker = fileURLToPath(new URL('./entry-worker' + extname(fileURLToPath(import.meta.url)), import.meta.url));
type Action = 'mkdir' | 'stage' | 'create' | 'unlink';
function start(parent: OpenObject, action: Action, name: string, arg: string, input?: Buffer, pin = false) {
  try { parent.verify(); } catch (error) { throw Object.assign(error as Error, { unpublished: true }); }
  const child = spawn(process.execPath, [worker, parent.id.volumeId, parent.id.fileId, action, name, arg], {
    cwd: parent.path, windowsHide: true, env: { SystemRoot: process.env.SystemRoot },
    stdio: ['pipe', 'pipe', 'ignore', ...(pin ? ['ipc' as const] : [])],
  });
  let output = '', inputError: Error | undefined;
  child.stdout!.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stdin!.on('error', error => { inputError = error; });
  child.stdin!.end(input);
  const done = once(child, 'close').then(([status]) => {
    if (status !== 0) {
      const code = status === 2 ? 'EXDEV' : status === 3 ? 'WRITE_CONFLICT' : status === 5 ? 'ENOENT' : 'EIO';
      throw Object.assign(new Error('Holder directory operation failed'), { code });
    }
    if (inputError && input) throw inputError;
    return output;
  });
  return { child, done };
}
export function directoryEntry(parent: OpenObject, action: Action, name: string, arg = '', input?: Buffer) {
  return start(parent, action, name, arg, input).done;
}

// On a volume without /proc fd paths the worker's cwd pins the staging
// directory until the action either cleans its entry or leaves it for recovery.
export async function holdStage(parent: OpenObject, name: string, mode: number, input: Buffer) {
  const { child, done } = start(parent, 'stage', name, String(mode), input, true);
  try {
    const row = await Promise.race([
      once(child, 'message').then(([result]) => result as FileIdentity & { stamp: string }),
      done.then(() => { throw new Error('Stage worker exited before confirming the file'); }),
    ]);
    return {
      id: { volumeId: row.volumeId, fileId: row.fileId }, stamp: BigInt(row.stamp),
      async remove(owned: FileIdentity[]) {
        if (!child.connected) throw new Error('Stage worker disconnected before cleanup');
        await new Promise<void>((resolve, reject) => child.send(owned, error => error ? reject(error) : resolve()));
        return (await done) === 'removed';
      },
      async close() {
        if (child.connected) child.disconnect();
        // remove() reports worker failures. Closing the pin only waits for exit.
        await done.catch(() => {});
      },
    };
  } catch (error) {
    if (child.connected) child.disconnect();
    throw error;
  }
}
