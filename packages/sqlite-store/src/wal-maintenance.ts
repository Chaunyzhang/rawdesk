import { once } from 'node:events';
import { statSync } from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { checkpointWorld } from './world-db.js';

// Engineering standard 6. The world writer runs with wal_autocheckpoint=0, so nothing else ever shrinks
// its WAL. This maintenance connection lives on its own thread, apart from the writer and the readers:
// once the WAL passes 64 MiB it moves frames into the database without blocking the writer (PASSIVE);
// once the world has been quiet it moves the rest and truncates the WAL (TRUNCATE). TRUNCATE needs no
// writer and no reader on an older snapshot; when one is there it reports busy and is tried again.
// Every commit appends to the WAL, so its modification time tells when the world was last written.
export const walMoveBytes = 64 * 1024 * 1024;
export const walAlertBytes = 512 * 1024 * 1024;
export const walCheckMs = 5_000;
export const walQuietMs = 30_000;

interface Maintained { path: string; checkMs: number; quietMs: number }

export function startWalMaintenance(path: string, { checkMs = walCheckMs, quietMs = walQuietMs } = {}) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { rawDeskWalMaintenance: { path, checkMs, quietMs } satisfies Maintained } });
  worker.unref();
  const exited = once(worker, 'exit').then(() => {});
  worker.on('error', error => console.error('WAL maintenance stopped', path, error));
  return {
    async close() {
      // Unref'd, the worker would not keep a thread that has nothing else left alive until it has exited.
      worker.ref();
      worker.postMessage('close');
      await exited;
    },
  };
}

function maintain({ path, checkMs, quietMs }: Maintained) {
  const wal = path + '-wal';
  let writtenAt: number | undefined, seenAt = Date.now(), movedAt: number | undefined, alerted = false;
  function checkpoint(mode: 'PASSIVE' | 'TRUNCATE') {
    try { return checkpointWorld(path, mode); }
    catch (error) { console.error('WAL checkpoint', mode, path, error); }
  }
  function check() {
    const stat = statSync(wal, { throwIfNoEntry: false });
    if (!stat?.size) return;
    if (stat.mtimeMs !== writtenAt) [writtenAt, seenAt] = [stat.mtimeMs, Date.now()];
    if (stat.size > walAlertBytes && !alerted) console.error('WAL over 512 MiB', path, stat.size);
    alerted = stat.size > walAlertBytes;
    if (Date.now() - seenAt >= quietMs) {
      // Move the frames while a writer may still start, then take the brief exclusive step.
      checkpoint('PASSIVE');
      checkpoint('TRUNCATE');
    } else if (stat.size >= walMoveBytes && movedAt !== writtenAt) {
      checkpoint('PASSIVE');
      movedAt = writtenAt;
    }
  }
  const timer = setInterval(check, checkMs);
  parentPort!.once('message', () => {
    clearInterval(timer);
    parentPort!.close();
  });
  // A WAL left by an earlier engine is handled the same way as one grown by this writer.
  check();
}

if (!isMainThread && workerData?.rawDeskWalMaintenance) maintain(workerData.rawDeskWalMaintenance as Maintained);
