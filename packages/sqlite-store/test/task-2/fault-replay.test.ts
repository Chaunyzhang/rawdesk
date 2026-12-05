import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { caller, company, letter, letterHandler } from './letter.js';

it('preserves each committed letter and its receipt across 200 fixed-seed faults and retries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-fault-replay-'));
  const options = { company, path: join(dir, 'company.sqlite'), testSkipFullfsync: true as const };
  const open = () => openCompanyDatabase(options);
  const receipts = new Map<number, unknown>();
  let seed = 0x54524157;
  const next = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  let db: ReturnType<typeof open> | undefined;
  try {
    db = open();
    for (let i = 0; i < 200; i++) {
      const id = next() % 48;
      const fault = next() % 4;
      const command = letter(id);
      const first = !receipts.has(id);
      const send = () => execute(companyTransactions(db!, company), command, caller, letterHandler);
      if (fault === 0) {
        db.close();
        db = undefined;
        db = open();
      }
      if (first && fault === 1) {
        db.exec(`CREATE TEMP TABLE fixture_parent(id PRIMARY KEY);
          CREATE TEMP TABLE fixture_child(id REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TEMP TRIGGER fixture_fail_commit AFTER INSERT ON main.command_receipts
          BEGIN INSERT INTO fixture_child VALUES (1); END`);
        expect(send).toThrow('FOREIGN KEY constraint failed');
        db.exec('DROP TRIGGER fixture_fail_commit; DROP TABLE fixture_child; DROP TABLE fixture_parent');
        expect(db.prepare('SELECT 1 FROM events WHERE event_id=?').get(command.params.messageId)).toBeUndefined();
      }
      const receipt = send();
      if (first) {
        expect(receipt).toMatchObject({ status: 'received', commitSequence: receipts.size + 1 });
        receipts.set(id, receipt);
      }
      if (fault === 2) {
        // The sender lost the acknowledgement and retries on a fresh connection.
        db.close();
        db = undefined;
        db = open();
        expect(send()).toEqual(receipt);
      }
      expect(receipt).toEqual(receipts.get(id));
      for (const table of ['events', 'outbox', 'command_receipts']) {
        expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n).toBe(receipts.size);
      }
    }
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
