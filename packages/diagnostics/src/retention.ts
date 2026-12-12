import { mkdir, readdir, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface RetentionLimits {
  // Records needed to trace a fault back to its source stay at least this long.
  retentionDays: number;
  // Logs, traces and crash summaries together.
  budgetBytes: number;
  // Never let diagnostics take more than this share of what the disk still has.
  freeShare: number;
  // Below this much free space the oldest low-priority shards go even inside the window.
  pressureFloorBytes: number;
  // Rescan after this many bytes written by this process.
  rescanBytes: number;
}

export const defaultLimits: RetentionLimits = {
  retentionDays: 30,
  budgetBytes: 2 * 1024 * 1024 * 1024,
  freeShare: 0.1,
  pressureFloorBytes: 1024 * 1024 * 1024,
  rescanBytes: 16 * 1024 * 1024,
};

const budgeted = ['ops', 'trace', 'crash'];

export interface ShardFile { path: string; stream: string; component: string; day: string; low: boolean; bytes: number }

export async function listShards(root: string, streams = budgeted): Promise<ShardFile[]> {
  const files: ShardFile[] = [];
  for (const stream of streams) {
    const base = join(root, 'logs', stream);
    let entries: string[];
    try { entries = await readdir(base); } catch { continue; }
    for (const component of entries) {
      const dir = join(base, component);
      let names: string[];
      try { names = await readdir(dir); } catch { continue; }
      for (const name of names) {
        const day = /^(\d{4}-\d{2}-\d{2})/.exec(name)?.[1];
        if (!day) continue;
        const path = join(dir, name);
        try { files.push({ path, stream, component, day, low: name.includes('.low'), bytes: (await stat(path)).size }); } catch { /* raced a prune */ }
      }
    }
  }
  return files.sort((a, b) => a.day.localeCompare(b.day) || a.path.localeCompare(b.path));
}

export type FreeSpace = (root: string) => Promise<number | undefined> | number | undefined;

export interface PruneResult { totalBytes: number; limitBytes: number; freeBytes: number | undefined;
  removedOld: number; removedLow: number; removedBytes: number; overBudget: boolean; pressure: boolean }

async function freeSpace(root: string) {
  try { const fs = await statfs(root); return fs.bavail * fs.bsize; } catch { return undefined; }
}

// One pass of the retention rule. Shards older than the window go first, oldest first.
// Inside the window nothing is deleted for size alone; new low-priority lines are
// refused instead. Only real disk pressure removes in-window low-priority shards,
// and that is written to pressure.json for the owner's view.
export async function prune(root: string, limits: RetentionLimits = defaultLimits, now = Date.now(),
  free: FreeSpace = freeSpace): Promise<PruneResult> {
  const shards = await listShards(root);
  let total = shards.reduce((sum, file) => sum + file.bytes, 0);
  const freeBytes = await free(root);
  const limit = Math.min(limits.budgetBytes, freeBytes === undefined ? Infinity : Math.max(0, (freeBytes + total) * limits.freeShare));
  const cutoff = new Date(now - limits.retentionDays * DAY_MS).toISOString().slice(0, 10);
  const result: PruneResult = { totalBytes: total, limitBytes: limit, freeBytes, removedOld: 0, removedLow: 0, removedBytes: 0,
    overBudget: false, pressure: false };
  const remove = async (file: ShardFile) => {
    try { await rm(file.path, { force: true }); } catch { return false; }
    total -= file.bytes;
    result.removedBytes += file.bytes;
    file.bytes = 0;
    return true;
  };
  for (const file of shards) {
    if (total <= limit) break;
    if (file.day < cutoff && await remove(file)) result.removedOld++;
  }
  const pressure = freeBytes !== undefined && freeBytes < limits.pressureFloorBytes;
  if (pressure) {
    for (const file of shards) {
      if (total <= limit) break;
      if (file.bytes && file.low && await remove(file)) result.removedLow++;
    }
  }
  result.totalBytes = total;
  result.overBudget = total > limit;
  result.pressure = pressure;
  if (pressure && (result.removedLow || result.overBudget)) {
    try {
      await mkdir(join(root, 'logs'), { recursive: true, mode: 0o700 });
      await writeFile(join(root, 'logs', 'pressure.json'), JSON.stringify({ time: new Date(now).toISOString(),
        freeBytes, totalBytes: total, limitBytes: limit, removedLowShards: result.removedLow, removedBytes: result.removedBytes }) + '\n', { mode: 0o600 });
    } catch { /* the same full disk */ }
  }
  return result;
}

export interface Retention {
  // Answers from the last finished scan; never waits for the disk.
  dropLow(): boolean;
  wrote(bytes: number): void;
  refresh(): Promise<PruneResult | undefined>;
  readonly last: PruneResult | undefined;
}

const shared = new Map<string, Retention>();

// One budget per instance root and process. Sinks share it so a burst in one
// stream counts against the same total. Scans run in the background.
export function retention(root: string, options: { now?: () => number; limits?: Partial<RetentionLimits>;
  free?: FreeSpace } = {}): Retention {
  const custom = options.limits || options.free;
  const cached = custom ? undefined : shared.get(root);
  if (cached) return cached;
  const limits = { ...defaultLimits, ...options.limits };
  const now = options.now ?? Date.now;
  let last: PruneResult | undefined;
  let since = 0;
  let lastAt = -Infinity;
  let running: Promise<PruneResult | undefined> | undefined;
  const refresh = () => {
    if (running) return running;
    since = 0;
    lastAt = now();
    running = prune(root, limits, lastAt, options.free).then(result => { last = result; return result; }, () => last)
      .finally(() => { running = undefined; });
    return running;
  };
  const budget: Retention = {
    get last() { return last; },
    refresh,
    dropLow() {
      if (now() - lastAt > 60 * 60 * 1000) void refresh();
      return !!last?.overBudget;
    },
    wrote(bytes) {
      since += bytes;
      if (last) last.totalBytes += bytes;
      if (since >= limits.rescanBytes || (last && !last.overBudget && last.totalBytes > last.limitBytes)) void refresh();
    },
  };
  if (!custom) shared.set(root, budget);
  return budget;
}
