import { readFileSync, statSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker, parentPort, type MessagePort } from 'node:worker_threads';
import type { WorldAddress } from '@rawdesk/contracts/base';

export interface WorldDatabase {
  path: string;
  world: WorldAddress;
  readerPort?: MessagePort;
  samplePort?: MessagePort;
  // Logic tests still use SQLite transactions and synchronous=FULL unless testSkipSync is enabled.
  testSkipFullfsync?: true;
  testSkipSync?: true;
}

export type PageSize = 4096 | 16384;
export const worldPageSize: PageSize = 4096;
export const worldSchemaVersion = 25;

// Additive indexes for existing v25 worlds as well as new stores. Run on the
// writer only, after verifying the world. No history rewrite or version change.
const readIndexes = `
CREATE INDEX IF NOT EXISTS execution_file_version ON current_rows(value_json ->> '$.asset.version.artifactId',value_json ->> '$.asset.version.version')
  WHERE domain='artifacts.executionFile';
CREATE INDEX IF NOT EXISTS delivery_receipt_assignment ON current_rows(value_json ->> '$.assignmentId')
  WHERE domain='artifacts.deliveryReceipt';
-- Selective handoff reads never need to walk the tool/command payloads.
CREATE INDEX IF NOT EXISTS handoff_corrections ON current_rows(domain,value_json ->> '$.role.roleId',commit_sequence,id)
  WHERE domain='memory.original' AND value_json ->> '$.kind' IN ('correction','rejection');
CREATE INDEX IF NOT EXISTS handoff_history ON current_rows(value_json ->> '$.round.role.roleId',commit_sequence,id)
  WHERE domain IN ('execution.finalEvidence','execution.mailSource')
  AND (value_json ->> '$.activity.kind' IN ('speech','approval') OR value_json ->> '$.kind'='reply'
    OR (value_json ->> '$.activity' IS NULL AND (value_json ->> '$.kind'='action'
      OR (value_json ->> '$.kind'='result' AND substr(id,-6)=',null]'))));
`;

let cachedWorldSchema: string | undefined;
export function worldSchemaSql(): string {
  return cachedWorldSchema ??= readFileSync(
    join(dirname(findPackageJSON('./', import.meta.url)!), 'migrations', 'world.sql'),
    'utf8',
  ) + readIndexes;
}

export function emptyWorldSchema(db: DatabaseSync) {
  return db.prepare('PRAGMA user_version').get()?.user_version === 0 &&
    !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
}

// A killed first installer can leave only SQLite's header. A live WAL can
// also have a one-page main file, so consult SQLite before omitting it from discovery.
export function incompleteWorldInstall(path: string) {
  try {
    if (statSync(path).size > worldPageSize) return false;
    const db = new DatabaseSync(path, { readOnly: true });
    try { return emptyWorldSchema(db); } finally { db.close(); }
  } catch { return false; } // Surface existing database errors through the ordinary reader.
}

export function verifyWorldSchema(db: DatabaseSync): number {
  const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  if (version !== worldSchemaVersion) {
    throw new Error(`这不是当前版本建的库（数据库版本 ${version}，当前需要 ${worldSchemaVersion}）`);
  }
  return version;
}

export function verifyWorld(db: DatabaseSync, world: WorldAddress): void {
  verifyWorldSchema(db);
  const row = db.prepare('SELECT device_id, instance_id, world_id FROM world_state').get();
  if (row?.device_id !== world.deviceId || row.instance_id !== world.instanceId ||
      row.world_id !== world.worldId) throw new Error('World database address mismatch');
}

type SerializableDatabase = DatabaseSync & {
  serialize(dbName?: string): Uint8Array;
  deserialize(bytes: Uint8Array, dbName?: string): void;
};

const memoryTemplates = new Map<number, Uint8Array>();

function memoryTemplate(pageSize: PageSize): Uint8Array {
  const existing = memoryTemplates.get(pageSize);
  if (existing) return existing;
  const seed = new DatabaseSync(':memory:') as SerializableDatabase;
  try {
    seed.exec(`PRAGMA page_size=${pageSize}; PRAGMA auto_vacuum=INCREMENTAL`);
    seed.exec('BEGIN IMMEDIATE');
    seed.exec(worldSchemaSql());
    seed.exec("INSERT INTO world_state(singleton, device_id, instance_id, world_id) VALUES(1, '', '', '')");
    seed.exec(`PRAGMA user_version=${worldSchemaVersion}`);
    seed.exec('COMMIT');
    const bytes = seed.serialize();
    memoryTemplates.set(pageSize, bytes);
    return bytes;
  } finally {
    seed.close();
  }
}

export function openWorldDatabase({ path, world, testSkipFullfsync, testSkipSync }: WorldDatabase, pageSize = worldPageSize): DatabaseSync {
  const db = new DatabaseSync(path);
  const syncPragma = `PRAGMA synchronous=${testSkipSync ? 'OFF' : 'FULL'}; PRAGMA fullfsync=${testSkipSync || testSkipFullfsync ? 'OFF' : 'ON'};`;
  try {
    if (path === ':memory:') {
      (db as SerializableDatabase).deserialize(memoryTemplate(pageSize));
      db.exec(`PRAGMA busy_timeout=500; ${syncPragma}` +
        'PRAGMA secure_delete=ON; PRAGMA wal_autocheckpoint=0');
      db.prepare('UPDATE world_state SET device_id=?, instance_id=?, world_id=? WHERE singleton=1')
        .run(world.deviceId, world.instanceId, world.worldId);
      return db;
    }
    db.exec('PRAGMA busy_timeout=500');
    const isEmpty = emptyWorldSchema(db);
    if (isEmpty) db.exec(`PRAGMA page_size=${pageSize}; PRAGMA auto_vacuum=INCREMENTAL`);
    else verifyWorld(db, world);
    db.exec(`PRAGMA journal_mode=WAL; ${syncPragma}` +
      'PRAGMA secure_delete=ON; PRAGMA wal_autocheckpoint=0');
    if (isEmpty) {
      db.exec('BEGIN IMMEDIATE');
      db.exec(worldSchemaSql());
      db.prepare('INSERT INTO world_state(singleton, device_id, instance_id, world_id) VALUES(1, ?, ?, ?)')
        .run(world.deviceId, world.instanceId, world.worldId);
      db.exec(`PRAGMA user_version=${worldSchemaVersion}`);
      verifyWorld(db, world);
      db.exec('COMMIT');
    } else {
      db.exec(readIndexes);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const watermarkStmtCache = new WeakMap<DatabaseSync, ReturnType<DatabaseSync['prepare']>>();

export function watermark(db: DatabaseSync): number {
  let stmt = watermarkStmtCache.get(db);
  if (!stmt) {
    stmt = db.prepare('SELECT commit_sequence FROM world_state');
    watermarkStmtCache.set(db, stmt);
  }
  return Number(stmt.get()!.commit_sequence);
}

// Called by maintenance on a separate connection. SQLite reports active readers for TRUNCATE.
export function checkpointWorld(path: string, mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE', testSkipFullfsync?: boolean, testSkipSync?: boolean) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA synchronous=${testSkipSync ? 'OFF' : 'FULL'}; PRAGMA fullfsync=${testSkipSync || testSkipFullfsync ? 'OFF' : 'ON'}`);
    return db.prepare(`PRAGMA wal_checkpoint(${mode})`).get()!;
  } finally {
    db.close();
  }
}

// Prewarmed threads and fresh workers receive the same dedicated ports.
export function worldPorts(options: WorldDatabase) {
  return [options.readerPort, options.samplePort].filter((port): port is MessagePort => port !== undefined);
}

// Worker entries install their trusted handlers locally. Only data crosses a thread boundary.
export function startWorldThread<Input, Output, Options extends WorldDatabase = WorldDatabase>(entry: URL, options: Options,
  takePreloaded?: (data: Options) => Worker | undefined) {
  const worker = takePreloaded?.(options) ?? new Worker(entry, { workerData: options, transferList: worldPorts(options) });
  return worldThreadClient<Input, Output>(worker);
}

export function worldThreadClient<Input, Output>(worker: Worker | MessagePort) {
  const pending = new Map<number, { resolve(value: Output): void; reject(reason: Error): void }>();
  let nextId = 0;
  let stopped: Error | undefined;
  worker.on('message', (reply: { id: number; result: Output } | { id: number; error: Error }) => {
    const request = pending.get(reply.id)!;
    pending.delete(reply.id);
    if ('error' in reply) request.reject(reply.error);
    else request.resolve(reply.result);
  });
  if (worker instanceof Worker) worker.on('error', error => { stopped = error; });
  const exited = new Promise<void>(resolve => worker.once(worker instanceof Worker ? 'exit' : 'close', () => {
    stopped ??= new Error('World worker exited');
    for (const request of pending.values()) request.reject(stopped);
    pending.clear();
    resolve();
  }));
  return {
    request(input: Input): Promise<Output> {
      return new Promise((resolve, reject) => {
        if (stopped) return reject(stopped);
        const id = ++nextId;
        worker.postMessage({ id, input });
        pending.set(id, { resolve, reject });
      });
    },
    close(): Promise<void> {
      if (!stopped) {
        stopped = new Error('World worker is closing');
        worker.postMessage(null);
      }
      return exited;
    },
  };
}

export function serveWorldThread<Input, Output>(
  handle: (input: Input) => Output | Promise<Output>, close: () => void | Promise<void>, port = parentPort,
  waitsOutsideQueue?: (input: Input) => boolean,
): void {
  if (!port) throw new Error('World worker entry requires a dedicated thread');
  let tail = Promise.resolve();
  const pending = new Set<Promise<void>>();
  let closing = false;
  port.on('message', (message: { id: number; input: Input } | null) => {
    if (closing) return;
    if (message === null) closing = true;
    tail = tail.then(async () => {
      if (message === null) {
        try { await Promise.all(pending); await close(); } finally { port.close(); }
        return;
      }
      const respond = async () => {
        try { port.postMessage({ id: message.id, result: await handle(message.input) }); }
        catch (error) { port.postMessage({ id: message.id, error }); }
      };
      const response = respond();
      if (!waitsOutsideQueue?.(message.input)) return response;
      pending.add(response);
      void response.finally(() => pending.delete(response));
    });
  });
}
