import { readdirSync, readFileSync, statSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker, parentPort, type MessagePort } from 'node:worker_threads';
import type { CompanyAddress } from '@rawdesk/contracts/base';

export interface CompanyDatabase {
  path: string;
  company: CompanyAddress;
  readerPort?: MessagePort;
  // Logic tests still use SQLite transactions and synchronous=FULL.
  testSkipFullfsync?: true;
}

export type PageSize = 4096 | 16384;
// Lower P99 across 500 measured commits after warmup on macOS, Node 24.22.1 / SQLite 3.53.4.
export const companyPageSize: PageSize = 4096;

export function emptyCompanySchema(db: DatabaseSync) {
  return db.prepare('PRAGMA user_version').get()?.user_version === 0 &&
    !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
}

// A killed first installer can leave only SQLite's header. A live WAL can
// also have a one-page main file, so consult SQLite before omitting it from discovery.
export function incompleteCompanyInstall(path: string) {
  try {
    if (statSync(path).size > companyPageSize) return false;
    const db = new DatabaseSync(path, { readOnly: true });
    try { return emptyCompanySchema(db); } finally { db.close(); }
  } catch { return false; } // Surface existing database errors through the ordinary reader.
}

export function verifyCompany(db: DatabaseSync, company: CompanyAddress): void {
  const row = db.prepare('SELECT device_id, instance_id, company_id FROM company_state').get();
  if (row?.device_id !== company.deviceId || row.instance_id !== company.instanceId ||
      row.company_id !== company.companyId) throw new Error('Company database address mismatch');
}

export function openCompanyDatabase({ path, company, testSkipFullfsync }: CompanyDatabase, pageSize = companyPageSize): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=500');
    const currentVersion = Number(db.prepare('PRAGMA user_version').get()!.user_version);
    if (currentVersion === 0) db.exec(`PRAGMA page_size=${pageSize}; PRAGMA auto_vacuum=INCREMENTAL`);
    else verifyCompany(db, company);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=${testSkipFullfsync ? 'OFF' : 'ON'};` +
      'PRAGMA secure_delete=ON; PRAGMA wal_autocheckpoint=0');
    const directory = join(dirname(findPackageJSON('./', import.meta.url)!), 'migrations');
    const pending = readdirSync(directory).flatMap(file => {
      const match = /^(\d+)-.*\.sql$/.exec(file);
      const version = match ? Number(match[1]) : 0;
      return version > currentVersion ? [{ file, version }] : [];
    }).sort((a, b) => a.version - b.version);
    // A new database has no intermediate schema to publish. Make its installation
    // atomic with one FULL commit. Existing companies retain their migration boundaries.
    if (currentVersion === 0) db.exec('BEGIN IMMEDIATE');
    for (const { file, version } of pending) {
      const migration = readFileSync(join(directory, file), 'utf8');
      if (currentVersion !== 0) db.exec('BEGIN IMMEDIATE');
      db.exec(migration);
      if (version === 1) {
        db.prepare('INSERT INTO company_state(singleton, device_id, instance_id, company_id) VALUES(1, ?, ?, ?)')
          .run(company.deviceId, company.instanceId, company.companyId);
      }
      db.exec(`PRAGMA user_version=${version}`);
      if (currentVersion !== 0) db.exec('COMMIT');
    }
    if (currentVersion === 0) {
      verifyCompany(db, company);
      db.exec('COMMIT');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function watermark(db: DatabaseSync): number {
  return Number(db.prepare('SELECT commit_sequence FROM company_state').get()!.commit_sequence);
}

// Called by maintenance on a separate connection. SQLite reports active readers for TRUNCATE.
export function checkpointCompany(path: string, mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE') {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA synchronous=FULL; PRAGMA fullfsync=ON');
    return db.prepare(`PRAGMA wal_checkpoint(${mode})`).get()!;
  } finally {
    db.close();
  }
}

// Worker entries install their trusted handlers locally. Only data crosses a thread boundary.
export function startCompanyThread<Input, Output, Options extends CompanyDatabase = CompanyDatabase>(entry: URL, options: Options,
  takePreloaded?: (data: Options) => Worker | undefined) {
  const worker = takePreloaded?.(options) ?? new Worker(entry, { workerData: options, transferList: options.readerPort ? [options.readerPort] : [] });
  return companyThreadClient<Input, Output>(worker);
}

export function companyThreadClient<Input, Output>(worker: Worker | MessagePort) {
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
    stopped ??= new Error('Company worker exited');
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
        stopped = new Error('Company worker is closing');
        worker.postMessage(null);
      }
      return exited;
    },
  };
}

export function serveCompanyThread<Input, Output>(
  handle: (input: Input) => Output | Promise<Output>, close: () => void | Promise<void>, port = parentPort,
  waitsOutsideQueue?: (input: Input) => boolean,
): void {
  if (!port) throw new Error('Company worker entry requires a dedicated thread');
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
