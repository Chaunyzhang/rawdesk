import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { caller, world, letter, letterHandler } from '../task-2/letter.js';

it('preserves each committed letter and its receipt across 200 fixed-seed faults and retries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-fault-replay-'));
  const options = { world, path: join(dir, 'world.sqlite'), testSkipFullfsync: true as const };
  let db: ReturnType<typeof openWorldDatabase> | undefined;
  let dirty = false;
  function open() {
    db?.close();
    db = undefined;
    db = openWorldDatabase(options);
    // Keep the deferred FK failure trigger installed per connection so fault 1 does not
    // invalidate and recompile worldTransactions' main-table triggers on every rollback.
    db.exec(`CREATE TEMP TABLE fixture_parent(id PRIMARY KEY);
      CREATE TEMP TABLE fixture_child(id REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TABLE fixture_arm(armed INTEGER);
      CREATE TEMP TRIGGER fixture_fail_commit AFTER INSERT ON main.command_receipts
      WHEN EXISTS (SELECT 1 FROM temp.fixture_arm)
      BEGIN INSERT INTO fixture_child VALUES (1); END`);
    dirty = false;
    return {
      writer: worldTransactions(db, world),
      armFailCommit: db.prepare('INSERT INTO temp.fixture_arm VALUES (1)'),
      disarmFailCommit: db.prepare('DELETE FROM temp.fixture_arm'),
      hasEvent: db.prepare('SELECT 1 FROM events WHERE event_id=?'),
      counts: db.prepare(
        'SELECT (SELECT count(*) FROM events) AS events, (SELECT count(*) FROM outbox) AS outbox, (SELECT count(*) FROM command_receipts) AS command_receipts',
      ),
    };
  }
  const receipts = new Map<number, unknown>();
  let seed = 0x54524157;
  const next = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  try {
    let connection = open();
    for (let i = 0; i < 200; i++) {
      const id = next() % 48;
      const fault = next() % 4;
      const command = letter(id);
      const first = !receipts.has(id);
      const send = () => execute(connection.writer, command, caller, letterHandler);
      if (fault === 0 && dirty) connection = open();
      if (first && fault === 1) {
        connection.armFailCommit.run();
        try {
          expect(send).toThrow('FOREIGN KEY constraint failed');
        } finally {
          connection.disarmFailCommit.run();
        }
        expect(connection.hasEvent.get(command.params.messageId)).toBeUndefined();
      }
      const receipt = send();
      if (first) {
        expect(receipt).toMatchObject({ status: 'received', commitSequence: receipts.size + 1 });
        receipts.set(id, receipt);
        dirty = true;
      }
      if (fault === 2) {
        // The sender lost the acknowledgement and retries on a fresh connection.
        if (dirty) connection = open();
        expect(send()).toEqual(receipt);
      }
      expect(receipt).toEqual(receipts.get(id));
      const counts = connection.counts.get();
      for (const table of ['events', 'outbox', 'command_receipts'] as const) {
        expect(counts?.[table]).toBe(receipts.size);
      }
    }
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
