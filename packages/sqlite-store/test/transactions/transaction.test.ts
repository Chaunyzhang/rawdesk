import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions, startWorldWriter } from '@rawdesk/sqlite-store/writer';
import { caller, world, letter, letterHandler } from '../letter.js';

const dirs: string[] = [];
function database() {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-transaction-'));
  dirs.push(dir);
  return { world, path: join(dir, 'world.sqlite'), testSkipSync: true as const };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('replays the committed receipt, rejects conflicts and reads only committed work', async () => {
  const options = database();
  const entry = new URL('../../target/test/transactions/writer-entry.js', import.meta.url);
  const writer = startWorldWriter(options, entry);
  try {
    const first = letter(1);
    const original = await writer.request({ command: first, caller });
    expect(original).toMatchObject({ status: 'received', commitSequence: 1 });
    const reader = startWorldReader(options);
    try {
      const reordered = { ...first, params: Object.fromEntries(Object.entries(first.params).reverse()) };
      expect(await writer.request({ command: reordered, caller })).toEqual(original);
      const changed = { ...first, params: { ...first.params, body: '另一封信' } };
      expect(await writer.request({ command: changed, caller })).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
      const stale = { ...letter(2), expectedVersion: 0 };
      expect(await writer.request({ command: stale, caller })).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
      const next = letter(3);
      await expect(writer.request({ command: { ...next, params: { ...next.params, requiredWakeVersion: 2 } }, caller }))
        .rejects.toThrow('write authority denied');
      const snapshot = await reader.request({ domains: ['messages', 'mailbox', 'wakeups'], eventsAfter: 0 });
      expect(snapshot.rows).toHaveLength(3);
      expect(snapshot.events.map(event => event.eventId)).toEqual(['letter-1']);
      expect(snapshot.watermark).toBe(1);
    } finally { await reader.close(); }
  } finally { await writer.close(); }
  const reopened = startWorldWriter(options, entry);
  try {
    expect(await reopened.request({ command: letter(1), caller })).toMatchObject({ status: 'received', commitSequence: 1 });
  } finally { await reopened.close(); }
});

it('accepts the original command after a retryable failure clears', () => {
  const db = openWorldDatabase(database());
  try {
    const writer = worldTransactions(db, world);
    const command = letter(1);
    const failed = execute(writer, command, caller, { decide: () => ({
      status: 'failed', commandId: command.commandId, error: {
        code: 'HOST_OFFLINE', location: 'recipient', correlationId: command.commandId, retry: 'sameCommand',
      },
    }) });
    expect(failed).toMatchObject({ status: 'failed', error: { retry: 'sameCommand' } });
    expect(watermark(db)).toBe(0);
    expect(db.prepare('SELECT count(*) AS n FROM command_receipts').get()?.n).toBe(0);
    expect(execute(writer, command, caller, letterHandler)).toMatchObject({ status: 'received', commitSequence: 1 });
  } finally { db.close(); }
});

it('rolls back the message, wakeup, event, action and receipt if COMMIT itself fails', () => {
  const options = database();
  const db = openWorldDatabase(options);
  try {
    const writer = worldTransactions(db, world);
    // Deferring this violation forces SQLite to fail at COMMIT, after the receipt insert succeeded.
    db.exec(`CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER fail_commit AFTER INSERT ON main.command_receipts BEGIN INSERT INTO child VALUES (1); END`);
    expect(() => execute(writer, letter(1), caller, letterHandler)).toThrow(/FOREIGN KEY constraint/);
    expect(watermark(db)).toBe(0);
    for (const table of ['command_receipts', 'current_rows', 'events', 'outbox']) {
      expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n).toBe(0);
    }
    db.exec('DROP TRIGGER fail_commit');
    expect(execute(writer, letter(1), caller, letterHandler)).toMatchObject({ status: 'received', commitSequence: 1 });
  } finally { db.close(); }
});
