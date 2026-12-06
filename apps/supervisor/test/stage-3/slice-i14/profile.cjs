// Timings from the real engine workers. The probe never reads config contents or records a request body.
const fs = require('node:fs');
const sqlite = require('node:sqlite');
const threads = require('node:worker_threads');
const path = require('node:path');
const { subscribe } = require('node:diagnostics_channel');
const { syncBuiltinESMExports } = require('node:module');
const now = () => Number(process.hrtime.bigint()) / 1e6;
const log = (stage, at = now(), extra = {}) => fs.appendFileSync(path.join(process.cwd(), 'profile.jsonl'),
  JSON.stringify({ stage, at, thread: threads.threadId, ...extra }) + '\n');
const OriginalDatabase = sqlite.DatabaseSync;
sqlite.DatabaseSync = class extends OriginalDatabase {
  constructor(file, options) {
    super(file, options ?? {});
    if (String(file).endsWith('company.sqlite')) log(options?.readOnly ? 'readerDb' : 'writerDb');
  }
  exec(sql) {
    const result = super.exec(sql);
    if (sql.includes('PRAGMA user_version=14') || sql.includes('PRAGMA user_version = 14')) log('lastMigration');
    return result;
  }
};
const OriginalWorker = threads.Worker;
threads.Worker = class extends OriginalWorker {
  constructor(entry, options) {
    const at = now();
    super(entry, options);
    log('workerSpawn', at, { worker: this.threadId });
  }
};
subscribe('rawdesk.writer-settings', () => log('writerReady'));
const read = fs.readFileSync;
fs.readFileSync = function(file, ...args) {
  if (typeof file !== 'string' || !file.endsWith(path.sep + 'execution.json')) return read.call(this, file, ...args);
  const at = now();
  try { return read.call(this, file, ...args); }
  finally { log('configRead', at, { duration: now() - at }); }
};
syncBuiltinESMExports();
