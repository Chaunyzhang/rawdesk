import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { onTestFinished } from 'vitest';

interface PoolSlot {
  db: DatabaseSync;
  rawClose: DatabaseSync['close'];
  rawPrepare: DatabaseSync['prepare'];
  rawExec: DatabaseSync['exec'];
  schemaCount: number;
  resetSql: string;
  path: string;
  dir?: string;
}

const memoryPool: PoolSlot[] = [];
const diskPool = new Map<string, PoolSlot[]>();
const activeDiskRoots = new Set<string>();
const allSlots = new Set<PoolSlot>();

function destroySlot(slot: PoolSlot): void {
  allSlots.delete(slot);
  try { if (slot.db.isOpen) slot.rawClose.call(slot.db); } catch {}
  if (slot.dir) {
    activeDiskRoots.delete(slot.dir);
    try { rmSync(slot.dir, { recursive: true, force: true }); } catch {}
  }
}

export function drainDbPools(): void {
  for (const slot of memoryPool.splice(0)) destroySlot(slot);
  for (const bucket of diskPool.values()) {
    for (const slot of bucket.splice(0)) destroySlot(slot);
  }
  diskPool.clear();
  for (const slot of [...allSlots]) destroySlot(slot);
  for (const dir of [...activeDiskRoots]) {
    activeDiskRoots.delete(dir);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

const g = globalThis as Record<symbol, Set<() => unknown> | undefined>;
(g[Symbol.for('rawdesk.testPoolCleanups')] ??= new Set()).add(drainDbPools);

let cachedSchemaMeta: { schemaCount: number; resetSql: string } | undefined;
let cachedDiskTemplate: Buffer | undefined;

function getDiskTemplate(): Buffer {
  if (cachedDiskTemplate) return cachedDiskTemplate;
  const tplDir = mkdtempSync(join(tmpdir(), 'rd-disk-tpl-'));
  try {
    const tplPath = join(tplDir, 'tpl.sqlite');
    const flatPath = join(tplDir, 'flat.sqlite');
    const db = openWorldDatabase({ path: tplPath, world: { deviceId: '__tpl__', instanceId: '__tpl__', worldId: '__tpl__' }, testSkipSync: true });
    try { db.prepare('VACUUM INTO ?').run(flatPath); } finally { db.close(); }
    cachedDiskTemplate = readFileSync(flatPath);
    return cachedDiskTemplate;
  } finally {
    rmSync(tplDir, { recursive: true, force: true });
  }
}

function createSlot(world: WorldAddress, path: string, dir?: string): PoolSlot {
  let db: DatabaseSync;
  if (path !== ':memory:') {
    writeFileSync(path, getDiskTemplate());
    db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout=500; PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF; PRAGMA fullfsync=OFF; PRAGMA secure_delete=ON; PRAGMA wal_autocheckpoint=0');
    db.prepare('UPDATE world_state SET device_id=?, instance_id=?, world_id=?, commit_sequence=0 WHERE singleton=1')
      .run(world.deviceId, world.instanceId, world.worldId);
  } else {
    db = openWorldDatabase({ path, world });
  }
  const rawClose = db.close;
  const rawPrepare = db.prepare;
  const rawExec = db.exec;
  if (!cachedSchemaMeta) {
    const tables = (rawPrepare.call(db,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'world_state'")
      .all() as { name: string }[]).map(row => row.name);
    const schemaCount = Number((rawPrepare.call(db, 'SELECT count(*) AS c FROM sqlite_master').get() as { c: number }).c);
    const resetSql =
      'BEGIN IMMEDIATE;\n' +
      tables.map(t => `DELETE FROM "${t}";`).join('\n') +
      '\nCOMMIT;';
    cachedSchemaMeta = { schemaCount, resetSql };
  }
  return { db, rawClose, rawPrepare, rawExec, schemaCount: cachedSchemaMeta.schemaCount, resetSql: cachedSchemaMeta.resetSql, path, ...(dir !== undefined && { dir }) };
}

function isTainted(slot: PoolSlot): boolean {
  const { db, rawPrepare, rawExec, schemaCount, path } = slot;
  if (!db.isOpen || db.prepare !== rawPrepare || db.exec !== rawExec) return true;
  if (path !== ':memory:' && !existsSync(path)) return true;
  if (db.isTransaction) {
    try { rawExec.call(db, 'ROLLBACK'); } catch { return true; }
  }
  try {
    const temp = rawPrepare.call(db, 'SELECT count(*) AS c FROM sqlite_temp_master').get() as { c: number } | undefined;
    if ((temp?.c ?? 0) > 0) return true;
    const perm = rawPrepare.call(db, 'SELECT count(*) AS c FROM sqlite_master').get() as { c: number } | undefined;
    if (perm?.c !== schemaCount) return true;
    const mode = rawPrepare.call(db, 'PRAGMA query_only').get() as { query_only?: number } | undefined;
    if ((mode?.query_only ?? 0) !== 0) return true;
    return false;
  } catch {
    return true;
  }
}

function resetSlot(slot: PoolSlot, world: WorldAddress): void {
  const { db, rawPrepare, rawExec, resetSql } = slot;
  if (db.isTransaction) rawExec.call(db, 'ROLLBACK');
  rawExec.call(db, resetSql);
  rawPrepare.call(db, 'UPDATE world_state SET device_id=?, instance_id=?, world_id=?, commit_sequence=0 WHERE singleton=1')
    .run(world.deviceId, world.instanceId, world.worldId);
}

/**
 * Borrow a clean pooled `:memory:` world database for tests that never reopen SQLite from disk.
 */
export function borrowMemoryWorldDb(world: WorldAddress, registerFinish = true): { db: DatabaseSync; release: () => void } {
  let slot: PoolSlot | undefined;
  while (memoryPool.length > 0 && !slot) {
    const candidate = memoryPool.pop()!;
    if (isTainted(candidate)) {
      try { if (candidate.db.isOpen) candidate.rawClose.call(candidate.db); } catch {}
      continue;
    }
    try {
      resetSlot(candidate, world);
      slot = candidate;
    } catch {
      try { if (candidate.db.isOpen) candidate.rawClose.call(candidate.db); } catch {}
    }
  }
  if (!slot) {
    slot = createSlot(world, ':memory:');
    allSlots.add(slot);
  }

  const current = slot;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (isTainted(current)) {
      destroySlot(current);
      return;
    }
    memoryPool.push(current);
  };
  Object.defineProperty(current.db, 'close', { configurable: true, writable: true, value: release });
  if (registerFinish) {
    try { onTestFinished(release); } catch {}
  }
  return { db: current.db, release };
}

/**
 * Borrow a clean pooled disk WAL world database (`path` on disk, `testSkipSync` skips fsync/fullfsync).
 * Callers that also open read-only/worker handles must close them before calling `release` / `db.close()`.
 */
export function borrowDiskWorldDb(
  poolTag: string,
  world: WorldAddress,
  rawSubPath = 'world.sqlite',
  cleanEntries: string[] = [],
  registerFinish = true,
): { root: string; path: string; db: DatabaseSync; release: (taint?: boolean) => void } {
  const subPath = rawSubPath.replace(/^(?:\.[\\/])+/, '').replaceAll('\\', '/');
  const bucket = diskPool.get(poolTag) ?? [];
  diskPool.set(poolTag, bucket);
  let slot: PoolSlot | undefined;
  while (bucket.length > 0 && !slot) {
    const candidate = bucket.pop()!;
    if (isTainted(candidate)) {
      destroySlot(candidate);
      continue;
    }
    try {
      for (const rel of cleanEntries) rmSync(join(candidate.dir!, rel), { recursive: true, force: true });
      const protectedEntries = new Set([subPath, subPath + '-wal', subPath + '-shm', subPath + '-journal']);
      for (const entry of readdirSync(candidate.dir!)) {
        if (!subPath.startsWith(entry + '/') && !protectedEntries.has(entry)) {
          rmSync(join(candidate.dir!, entry), { recursive: true, force: true });
        }
      }
      resetSlot(candidate, world);
      slot = candidate;
    } catch {
      destroySlot(candidate);
    }
  }
  if (!slot) {
    const dir = mkdtempSync(join(tmpdir(), 'rd-disk-pool-'));
    activeDiskRoots.add(dir);
    const path = join(dir, ...subPath.split('/'));
    mkdirSync(dirname(path), { recursive: true });
    slot = createSlot(world, path, dir);
    allSlots.add(slot);
  }

  const current = slot;
  let released = false;
  const release = (taint = false) => {
    if (released) return;
    released = true;
    if (taint || isTainted(current)) {
      destroySlot(current);
      return;
    }
    bucket.push(current);
  };
  Object.defineProperty(current.db, 'close', { configurable: true, writable: true, value: () => release(false) });
  if (registerFinish) {
    try { onTestFinished(() => release(false)); } catch {}
  }
  return { root: current.dir!, path: current.path, db: current.db, release };
}
