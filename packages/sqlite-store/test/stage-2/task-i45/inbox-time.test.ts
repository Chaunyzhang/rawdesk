import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { inboxViews } from '@rawdesk/command-runtime/inbox-commands';
import type { InboxItem } from '@rawdesk/contracts/owner';
import { getValidator } from '@rawdesk/contracts/owner/validate';
import { openRuntimeDatabase, rehearseMigration } from '@rawdesk/sqlite-store/writer-epoch';

const company = { companyId: 'publisher', deviceId: 'device', instanceId: 'instance' };
const owner = { ...company, kind: 'owner' as const, subjectId: 'owner' };
const sourceRole = { ...company, roleId: 'ceo' };

it('reads legacy inbox rows and timestamps changes even when written in the old row format', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rawdesk-inbox-time-'));
  const path = join(directory, 'company.sqlite');
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path);
    const migrations = new URL('../../../migrations/', import.meta.url);
    db.exec('BEGIN IMMEDIATE');
    for (const file of readdirSync(migrations).filter(file => file < '012-').sort()) {
      db.exec(readFileSync(new URL(file, migrations), 'utf8'));
    }
    db.prepare('INSERT INTO company_state(singleton, company_id, device_id, instance_id) VALUES(1, ?, ?, ?)')
      .run(company.companyId, company.deviceId, company.instanceId);

    const legacy: InboxItem<'wire'> = { itemId: 'legacy', kind: 'organization.changed', sourceId: 'legacy',
      body: '历史变更', businessId: 'print', visibility: 'business', status: 'open', sourceRole, conversationId: 'owner/ceo' };
    const roleItem = { ...legacy, itemId: 'role', sourceId: 'role' };
    const unknownItem = { ...legacy, itemId: 'unknown', sourceId: 'unknown' };
    const current = { ...legacy, itemId: 'new', sourceId: 'new', kind: 'runtime.failed' };
    const dated = { ...current, itemId: 'dated', sourceId: 'dated', createdAtMs: 1_700_000_000_000, updatedAtMs: 1_700_000_000_100 };
    function put(item: InboxItem<'wire'>, sequence: number) {
      db!.prepare(`INSERT INTO current_rows(domain, id, version, value_json, commit_sequence)
        VALUES ('owner-inbox.item', ?, 1, ?, ?)
        ON CONFLICT(domain, id) DO UPDATE SET value_json=excluded.value_json, version=version+1, commit_sequence=excluded.commit_sequence`)
        .run(item.itemId, JSON.stringify(item), sequence);
    }
    function readRow({ domain, id }: { domain: string; id: string }) {
      const row = db!.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    }
    function read(itemId: string) {
      const item = readRow({ domain: 'owner-inbox.item', id: itemId })!.value;
      return inboxViews({ company, readRow }, [item], { author: owner, trustedOwner: true }, () => true).read(itemId)!;
    }
    const inboxRows = () => db!.prepare(`SELECT id, version, CAST(value_json AS BLOB) AS value_bytes, commit_sequence
      FROM current_rows WHERE domain='owner-inbox.item' ORDER BY id`).all();

    put(legacy, 1);
    put(roleItem, 2);
    put(unknownItem, 3);
    put(dated, 4);
    for (const [sequence, author] of [owner, { ...company, kind: 'role', subjectId: 'ceo' }].entries()) {
      const id = sequence === 0 ? legacy.sourceId : roleItem.sourceId;
      db.prepare('INSERT INTO events VALUES (?, ?, ?)').run(id, sequence + 1,
        JSON.stringify({ kind: 'organization.changed', data: { revisions: [{ author }] } }));
    }
    db.exec('COMMIT');
    const rowsBefore = inboxRows();
    db.close();
    db = openRuntimeDatabase({ path, company });
    db.exec('PRAGMA fullfsync=OFF');
    const migration = rehearseMigration(db);
    expect(migration.before.schemaVersion).toBe(11);
    expect(migration.after.schemaVersion).toBeGreaterThanOrEqual(12);
    expect(inboxRows()).toEqual(rowsBefore);
    const validate = getValidator('#/definitions/InboxItem');
    expect(validate(legacy)).toBe(false);
    expect(read(legacy.itemId)).toEqual({ ...legacy, status: 'resolved', createdAtMs: 0 });
    expect(validate(read(legacy.itemId))).toBe(true);
    expect(read(roleItem.itemId)).toEqual({ ...roleItem, createdAtMs: 0 });
    expect(read(unknownItem.itemId)).toEqual({ ...unknownItem, createdAtMs: 0 });
    expect(read(dated.itemId)).toEqual(dated);

    const before = Date.now();
    put(current, 5);
    const opened = read(current.itemId);
    expect(opened.createdAtMs).toBeGreaterThanOrEqual(before);
    expect(opened.createdAtMs).toBeLessThanOrEqual(Date.now());
    expect(opened.updatedAtMs).toBeUndefined();
    expect(readRow({ domain: 'owner-inbox.item', id: current.itemId })?.value).toEqual(current);
    put(current, 6);
    expect(read(current.itemId)).toEqual(opened);

    db.exec('BEGIN IMMEDIATE');
    put({ ...current, body: 'rolled back' }, 7);
    db.exec('ROLLBACK');
    expect(read(current.itemId)).toEqual(opened);

    put({ ...current, body: '补充说明' }, 7);
    const updated = read(current.itemId);
    expect(updated).toMatchObject({ body: '补充说明', createdAtMs: opened.createdAtMs });
    expect(updated.updatedAtMs).toBeGreaterThanOrEqual(opened.createdAtMs!);
    expect(updated.updatedAtMs).toBeLessThanOrEqual(Date.now());
    put({ ...roleItem, status: 'resolved' }, 8);
    expect(read(roleItem.itemId)).toMatchObject({ status: 'resolved', createdAtMs: 0, updatedAtMs: expect.any(Number) });

    put({ ...legacy, body: '后续写入' }, 9);
    expect(read(legacy.itemId)).toEqual({ ...legacy, body: '后续写入', createdAtMs: 0, updatedAtMs: expect.any(Number) });
    expect(readRow({ domain: 'owner-inbox.time', id: legacy.itemId })?.value).not.toHaveProperty('legacyResolved');
    put({ ...dated, body: '后续写入' }, 10);
    expect(read(dated.itemId)).toMatchObject({ createdAtMs: dated.createdAtMs, updatedAtMs: expect.any(Number) });
  } finally {
    if (db?.isOpen) db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
