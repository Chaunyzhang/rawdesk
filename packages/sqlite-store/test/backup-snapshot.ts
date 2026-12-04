import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { execute } from '@rawdesk/command-runtime/execute';
import { openCompanyDatabase, watermark } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { caller, company, letter } from './task-2/letter.js';

const dir = mkdtempSync(join(tmpdir(), 'rawdesk-snapshot-'));
const source = join(dir, 'company.sqlite');
const dest = join(dir, 'copy.sqlite');
const writerDb = openCompanyDatabase({ path: source, company });
const writer = companyTransactions(writerDb, company);
const reader = new DatabaseSync(source, { readOnly: true });
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function appendReference(i: number) {
  const file = `artifact-${i}`;
  const bytes = Buffer.from(`原文 ${i}`);
  writeFileSync(join(dir, file), bytes);
  const value = { file, digest: sha256(bytes) };
  const receipt = execute(writer, letter(i), caller, { decide: () => ({
    status: 'applied', result: {}, changes: { rows: [
      { ref: { domain: 'artifact', id: file }, next: { version: 1, value } },
    ] },
  }) });
  assert.equal(receipt.status, 'applied');
}

function snapshot(db: DatabaseSync) {
  const sequence = watermark(db);
  const refs = db.prepare("SELECT value_json FROM current_rows WHERE domain='artifact' ORDER BY id")
    .all().map(row => {
      const ref = JSON.parse(String(row.value_json)) as { file: string; digest: string };
      assert.equal(sha256(readFileSync(join(dir, ref.file))), ref.digest);
      return ref;
    });
  return { sequence, refs };
}

try {
  appendReference(1);
  reader.exec('BEGIN');
  const pinned = snapshot(reader);
  let concurrentCommit: { sequence: number; remainingPages: number; totalPages: number } | undefined;
  const remaining: number[] = [];
  await backup(reader, dest, { rate: 1, progress: ({ remainingPages, totalPages }) => {
    remaining.push(remainingPages);
    if (!concurrentCommit && remainingPages > 0 && remainingPages < totalPages) {
      appendReference(2);
      concurrentCommit = { sequence: watermark(writerDb), remainingPages, totalPages };
    }
  } });
  reader.exec('COMMIT');
  assert.ok(remaining.length > 1);
  for (let i = 1; i < remaining.length; i++) {
    assert.ok(remaining[i]! < remaining[i - 1]!, 'remaining pages must strictly decrease');
  }
  assert.ok(concurrentCommit, 'requires a real commit between the first and last copy steps');
  assert.equal(watermark(writerDb), pinned.sequence + 1);
  assert.equal(snapshot(writerDb).refs.length, pinned.refs.length + 1);
  const replica = new DatabaseSync(dest, { readOnly: true });
  try {
    const integrity = replica.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check);
    assert.deepEqual(integrity, ['ok']);
    const copied = snapshot(replica);
    assert.deepEqual(copied, pinned);
    console.log(JSON.stringify({ node: process.version, sqlite: process.versions.sqlite, selected: 'node:sqlite.backup',
      pinned, concurrentCommit, remaining, integrity, copied }, null, 2));
  } finally { replica.close(); }
} finally {
  reader.close();
  writerDb.close();
  rmSync(dir, { recursive: true, force: true });
}
