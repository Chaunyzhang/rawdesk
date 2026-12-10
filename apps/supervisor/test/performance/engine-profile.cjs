// Timings from the real engine workers. The probe never reads config contents or records a request body.
const fs = require('node:fs');
const sqlite = require('node:sqlite');
const threads = require('node:worker_threads');
const path = require('node:path');
const { subscribe } = require('node:diagnostics_channel');
const { syncBuiltinESMExports } = require('node:module');
const now = () => Number(process.hrtime.bigint()) / 1e6; // test-rules: allow 只记录：各段时间点供排查，毫秒不进断言、不判快慢
const log = (stage, at = now(), extra = {}) => fs.appendFileSync(path.join(process.cwd(), 'profile.jsonl'),
  JSON.stringify({ stage, at, thread: threads.threadId, ...extra }) + '\n');
// Keep FULL commit intervals in memory. Emit them after the writer exits so the
// disk probe adds no writes between receipt and stdin and can explain a slow sample.
const commits = [];
process.once('exit', () => {
  if (commits.length) fs.writeSync(2, 'I14 SQLite commits ' + JSON.stringify(commits) + '\n');
});
const OriginalDatabase = sqlite.DatabaseSync;
sqlite.DatabaseSync = class extends OriginalDatabase {
  constructor(file, options) {
    super(file, options ?? {});
    this.profileWriter = !options?.readOnly && String(file).endsWith('world.sqlite');
    if (String(file).endsWith('world.sqlite')) log(options?.readOnly ? 'readerDb' : 'writerDb');
  }
  exec(sql) {
    const start = this.profileWriter && sql === 'COMMIT' ? now() : undefined;
    const result = super.exec(sql);
    if (start !== undefined) commits.push([start, now()]);
    if (this.profileWriter && /\bPRAGMA user_version\s*=\s*\d+/i.test(sql)) this.migratedAt = now();
    if (start !== undefined && this.migratedAt !== undefined) {
      log('lastMigration', this.migratedAt);
      this.migratedAt = undefined;
    }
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
