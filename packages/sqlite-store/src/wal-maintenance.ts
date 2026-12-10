import { statSync } from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { checkpointWorld } from './world-db.js';

// Engineering standard 6. The world writer runs with wal_autocheckpoint=0, so nothing else ever shrinks
// its WAL. This maintenance connection lives on its own thread, apart from the writer and the readers:
// once the WAL passes 64 MiB it moves frames into the database without blocking the writer (PASSIVE);
// once the world has been quiet it moves the rest and truncates the WAL (TRUNCATE). TRUNCATE needs no
// writer and no reader on an older snapshot; when one is there it reports busy and is tried again.
// Every commit appends to the WAL, so its modification time tells when the world was last written.
const walMoveBytes = 64 * 1024 * 1024;
const walAlertBytes = 512 * 1024 * 1024;
const walCheckMs = 5_000;
const walQuietMs = 30_000;

export interface WalMaintenanceState {
  writtenAt?: number | undefined;
  seenAt: number;
  movedAt?: number | undefined;
  alerted: boolean;
}

export interface WalMaintenanceDecision {
  action: 'none' | 'passive' | 'passive+truncate';
  alert: boolean;
  state: WalMaintenanceState;
}

export function planWalMaintenance(
  stat: { size: number; mtimeMs: number } | undefined,
  nowMs: number,
  previous: WalMaintenanceState,
): WalMaintenanceDecision {
  const size = stat?.size ?? 0;
  // Reset alert state before returning on an empty/missing WAL so crossing 512 MiB later alerts again.
  const alerted = size > walAlertBytes;
  const alert = alerted && !previous.alerted;
  if (!size) {
    return {
      action: 'none',
      alert: false,
      state: { writtenAt: undefined, seenAt: nowMs, movedAt: undefined, alerted: false },
    };
  }
  const wrote = stat!.mtimeMs !== previous.writtenAt;
  const writtenAt = wrote ? stat!.mtimeMs : previous.writtenAt;
  const seenAt = wrote ? nowMs : previous.seenAt;
  // PASSIVE once per new write past 64 MiB; frames it could not move are moved by the quiet TRUNCATE.
  const action = nowMs - seenAt >= walQuietMs ? 'passive+truncate'
    : size >= walMoveBytes && previous.movedAt !== writtenAt ? 'passive'
    : 'none';
  const movedAt = action === 'passive' ? writtenAt : previous.movedAt;
  return { action, alert, state: { writtenAt, seenAt, movedAt, alerted } };
}

interface Maintained {
  path: string;
  testSkipFullfsync?: true | undefined;
}

export function startWalMaintenance(path: string, { testSkipFullfsync }: { testSkipFullfsync?: true | undefined } = {}) {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { rawDeskWalMaintenance: { path, testSkipFullfsync } satisfies Maintained },
  });
  worker.unref();
  // Listen only to 'exit' (not events.once) so a worker error does not reject an unawaited promise or fail close().
  const exited = new Promise<void>(resolve => worker.once('exit', () => resolve()));
  worker.on('error', error => console.error('WAL maintenance stopped', path, error));
  return {
    // Checkpoint calls inside the worker are synchronous, so close() waits for any in-flight
    // checkpoint (including a large leftover WAL inherited on startup) to finish before returning.
    async close() {
      // Unref'd, the worker would not keep a thread that has nothing else left alive until it has exited.
      worker.ref();
      worker.postMessage('close');
      await exited;
    },
  };
}

function maintain({ path, testSkipFullfsync }: Maintained) {
  const wal = path + '-wal';
  let state: WalMaintenanceState = { seenAt: Date.now(), alerted: false };
  function checkpoint(mode: 'PASSIVE' | 'TRUNCATE') {
    try { checkpointWorld(path, mode, testSkipFullfsync); }
    catch (error) { console.error('WAL checkpoint', mode, path, error); }
  }
  function check() {
    const stat = statSync(wal, { throwIfNoEntry: false });
    const plan = planWalMaintenance(stat, Date.now(), state);
    state = plan.state;
    if (plan.alert) console.error('WAL over 512 MiB', path, stat!.size);
    if (plan.action === 'passive+truncate') {
      // Move the frames while a writer may still start, then take the brief exclusive step.
      checkpoint('PASSIVE');
      checkpoint('TRUNCATE');
    } else if (plan.action === 'passive') {
      checkpoint('PASSIVE');
    }
  }
  const timer = setInterval(check, walCheckMs);
  parentPort!.once('message', () => {
    clearInterval(timer);
    parentPort!.close();
  });
  // A WAL left by an earlier engine is handled the same way as one grown by this writer.
  check();
}

if (!isMainThread && workerData?.rawDeskWalMaintenance) maintain(workerData.rawDeskWalMaintenance as Maintained);
