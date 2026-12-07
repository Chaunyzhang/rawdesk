import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { inboxViews } from '@rawdesk/command-runtime/inbox-commands';
import type { InboxItem } from '@rawdesk/contracts/owner';
import { getValidator } from '@rawdesk/contracts/owner/validate';
import { openWorldDatabase, worldSchemaVersion } from '@rawdesk/sqlite-store/world-db';
import { openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';

const world = { worldId: 'publisher', deviceId: 'device', instanceId: 'instance' };
const owner = { ...world, kind: 'owner' as const, subjectId: 'owner' };
const sourceRole = { ...world, roleId: 'ceo' };

it('reads legacy inbox rows and timestamps changes even when written in the old row format', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rawdesk-inbox-time-'));
  const path = join(directory, 'world.sqlite');
  let db: DatabaseSync | undefined;
  try {
    db = openWorldDatabase({ path, world, testSkipFullfsync: true });
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(worldSchemaVersion);

    const untimed: InboxItem = { itemId: 'new', kind: 'runtime.failed', sourceId: 'new',
      body: '历史变更', scope: 'node', worldId: world.worldId, scopeId: 'print', visibility: 'node', status: 'open', sourceRole, conversationId: 'owner/ceo' };
    const dated: InboxItem = { ...untimed, itemId: 'dated', sourceId: 'dated',
      createdAtMs: 1_700_000_000_000, updatedAtMs: 1_700_000_000_100 };
    function put(item: InboxItem, sequence: number) {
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
      return inboxViews({ world, readRow }, [item], { author: owner, trustedOwner: true }, () => true).read(itemId)!;
    }

    const validate = getValidator('#/definitions/InboxItem');
    expect(validate(untimed)).toBe(false);
    const before = Date.now();
    put(untimed, 1);
    put(dated, 2);
    const opened = read(untimed.itemId);
    const openedDated = read(dated.itemId);
    expect(opened.createdAtMs).toBeGreaterThanOrEqual(before);
    expect(opened.createdAtMs).toBeLessThanOrEqual(Date.now());
    expect(opened.updatedAtMs).toBeUndefined();
    expect(validate(opened)).toBe(true);
    expect(readRow({ domain: 'owner-inbox.item', id: untimed.itemId })?.value).toEqual(untimed);
    expect(openedDated.createdAtMs).toBeGreaterThanOrEqual(before);
    expect(openedDated.createdAtMs).toBeLessThanOrEqual(Date.now());

    put(untimed, 3);
    expect(read(untimed.itemId)).toEqual(opened);

    db.exec('BEGIN IMMEDIATE');
    put({ ...untimed, body: 'rolled back' }, 4);
    db.exec('ROLLBACK');
    expect(read(untimed.itemId)).toEqual(opened);

    db.close();
    db = openRuntimeDatabase({ path, world });
    db.exec('PRAGMA fullfsync=OFF');
    expect(read(untimed.itemId)).toEqual(opened);
    expect(read(dated.itemId)).toEqual(openedDated);

    put({ ...untimed, body: '补充说明' }, 5);
    const updated = read(untimed.itemId);
    expect(updated).toMatchObject({ body: '补充说明', createdAtMs: opened.createdAtMs });
    expect(updated.updatedAtMs).toBeGreaterThanOrEqual(opened.createdAtMs!);
    expect(updated.updatedAtMs).toBeLessThanOrEqual(Date.now());

    put({ ...dated, body: '后续写入' }, 6);
    expect(read(dated.itemId)).toMatchObject({ createdAtMs: openedDated.createdAtMs, updatedAtMs: expect.any(Number) });

    db.prepare("DELETE FROM current_rows WHERE domain='owner-inbox.item' AND id=?").run(dated.itemId);
    expect(readRow({ domain: 'owner-inbox.time', id: dated.itemId })).toBeUndefined();
  } finally {
    if (db?.isOpen) db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
