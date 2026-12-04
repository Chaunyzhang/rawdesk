import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkpointCompany, openCompanyDatabase, watermark, type PageSize } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { caller, company, letter, letterHandler } from './task-2/letter.js';

const warmup = 50;
const count = 500;
const total = warmup + count;
const dir = mkdtempSync(join(tmpdir(), 'rawdesk-pages-'));
function candidate(size: PageSize) {
  const path = join(dir, `${size}.sqlite`);
  const db = openCompanyDatabase({ path, company }, size);
  return { size, path, db, writer: companyTransactions(db, company), times: [] as number[] };
}
const candidates = [candidate(4096), candidate(16384)];
try {
  // Alternate the first writer so both page sizes see the same workload over the same interval.
  for (let i = 1; i <= total; i++) {
    const command = letter(i);
    for (const c of (i % 2 ? candidates : [...candidates].reverse())) {
      const start = performance.now();
      const receipt = execute(c.writer, command, caller, letterHandler);
      if (i > warmup) c.times.push(performance.now() - start);
      assert.equal(receipt.status, 'received');
    }
  }
  const results = candidates.map(({ db, path, size, times }) => {
    const reader = new DatabaseSync(path, { readOnly: true });
    try {
      for (const [pragma, value] of Object.entries({
        page_size: size, auto_vacuum: 2, journal_mode: 'wal', synchronous: 2, fullfsync: 1,
        secure_delete: 1, wal_autocheckpoint: 0,
      })) assert.equal(db.prepare(`PRAGMA ${pragma}`).get()?.[pragma], value);
      assert.equal(watermark(reader), total);
      assert.equal(reader.prepare("SELECT version FROM current_rows WHERE domain='wakeups' AND id='ceo'").get()?.version, total);
      const read = reader.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
      const receipt = reader.prepare('SELECT receipt_json FROM command_receipts WHERE commit_sequence=?');
      for (let i = 1; i <= total; i++) {
        const { params } = letter(i);
        assert.equal(JSON.parse(String(read.get('messages', params.messageId)?.value_json)).body, params.body);
        const delivery = JSON.parse(String(read.get('mailbox', params.messageId)?.value_json));
        assert.equal(delivery.commitSequence, i);
        assert.deepEqual(JSON.parse(String(receipt.get(i)?.receipt_json)), {
          commandId: `send-${i}`, commitSequence: i, status: 'received', result: delivery,
        });
      }
      times.sort((a, b) => a - b);
      const result = { pageSize: size, correct: true, p50ms: times[Math.ceil(count * 0.50) - 1]!,
        p99ms: times[Math.ceil(count * 0.99) - 1]!, maxMs: times[count - 1]!,
        dbBytes: statSync(path).size, walBytes: statSync(path + '-wal').size };
      const checkpoint = checkpointCompany(path);
      assert.equal(checkpoint.checkpointed, checkpoint.log);
      return result;
    } finally { reader.close(); }
  });
  results.sort((a, b) => a.p99ms - b.p99ms || a.walBytes - b.walBytes || a.pageSize - b.pageSize);
  console.log(JSON.stringify({ node: process.version, sqlite: process.versions.sqlite, platform: process.platform,
    warmup, count, results, selectedPageSize: results[0]!.pageSize }, null, 2));
} finally {
  for (const { db } of candidates) db.close();
  rmSync(dir, { recursive: true, force: true });
}
