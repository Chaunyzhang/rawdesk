import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { openWorldDatabase, verifyWorld, verifyWorldSchema, worldSchemaVersion } from '@rawdesk/sqlite-store/world-db';
import { checkWorldSchema, openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';

type SchemaObject = { type: string; name: string; tbl_name: string; sql: string };
type LegacySnapshot = { sourceCommit: string; migrationCount: number; sourceSha256: string; objects: SchemaObject[] };

const world = { deviceId: 'mac', instanceId: 'dev', worldId: 'studio' };
const normalize = (sql: string) =>
  sql.replace(/\s+/g, ' ').replace(/\s*\(\s*/g, '(').replace(/\s*\)\s*/g, ')').replace(/\s*,\s*/g, ', ').trim();

function dumpSchema(db: DatabaseSync) {
  const rows = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name`).all() as SchemaObject[];
  return new Map(rows.map(row => [`${row.type}:${row.name}`, { ...row, normalized: normalize(row.sql) }]));
}

it('builds the exact sqlite_master DDL of 001..016 minus removed backfill view and rollback-window fields', () => {
  const legacy = JSON.parse(readFileSync(new URL('./legacy-schema-snapshot.json', import.meta.url), 'utf8')) as LegacySnapshot;
  expect(legacy.migrationCount).toBe(16);
  const legacyMap = new Map(legacy.objects.map(row => [`${row.type}:${row.name}`, { ...row, normalized: normalize(row.sql) }]));

  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(worldSchemaVersion);
    const currentMap = dumpSchema(db);

    const removed = [...legacyMap.keys()].filter(key => !currentMap.has(key)).sort();
    const added = [...currentMap.keys()].filter(key => !legacyMap.has(key)).sort();
    expect(removed).toEqual(['view:inbox_full_budget', 'view:inbox_legacy_account_reminders']);
    expect(added).toEqual([]);

    const changed: string[] = [];
    for (const [key, before] of legacyMap) {
      const after = currentMap.get(key);
      if (!after) continue;
      expect(after.tbl_name).toBe(before.tbl_name);
      if (after.normalized !== before.normalized) changed.push(key);
    }
    expect(changed.sort()).toEqual([
      'table:world_state',
      'trigger:inbox_budget_recovered',
      'trigger:inbox_time_update',
      'view:inbox_recovered_account_reminders',
    ]);

    // Verify each intentional diff matches expected del2/del3 schema removals.
    const expectedWorldState = normalize(
      legacyMap.get('table:world_state')!.sql.replace(
        /,\s*minimum_engine_version\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+1\s+CHECK\s*\(minimum_engine_version\s*>=\s*1\)/,
        '',
      ),
    );
    expect(currentMap.get('table:world_state')!.normalized).toBe(expectedWorldState);

    const expectedBudgetTrigger = normalize(
      legacyMap.get('trigger:inbox_budget_recovered')!.sql.replace(
        /\s*-\s*coalesce\(NEW\.value_json\s*->>\s*'\$\.retiredWindowReserved'\s*,\s*0\)/,
        '',
      ),
    );
    expect(currentMap.get('trigger:inbox_budget_recovered')!.normalized).toBe(expectedBudgetTrigger);

    const expectedInboxTimeUpdate = normalize(
      legacyMap.get('trigger:inbox_time_update')!.sql.replace(
        /json_remove\(json_set\(([^)]+)\),\s*'\$\.legacyResolved'\)/,
        'json_set($1)',
      ),
    );
    expect(currentMap.get('trigger:inbox_time_update')!.normalized).toBe(expectedInboxTimeUpdate);

    const expectedRecoveredView = normalize(
      legacyMap.get('view:inbox_recovered_account_reminders')!.sql.replace(
        /SELECT id FROM inbox_legacy_account_reminders WHERE account_ref=s\.id\s+UNION ALL\s+/,
        '',
      ),
    );
    expect(currentMap.get('view:inbox_recovered_account_reminders')!.normalized).toBe(expectedRecoveredView);
  } finally {
    db.close();
  }
});

it('rejects databases created by older schema versions without migrating them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-del2-old-db-'));
  try {
    for (const version of [1, 16]) {
      const path = join(dir, `v${version}.sqlite`);
      const seed = new DatabaseSync(path);
      try {
        seed.exec(`CREATE TABLE world_state(singleton INTEGER PRIMARY KEY, device_id TEXT, instance_id TEXT, world_id TEXT, commit_sequence INTEGER DEFAULT 0);
          INSERT INTO world_state(singleton, device_id, instance_id, world_id) VALUES (1, 'mac', 'dev', 'studio');
          PRAGMA user_version = ${version};`);
        expect(() => verifyWorldSchema(seed)).toThrow('这不是当前版本建的库');
        expect(() => verifyWorld(seed, world)).toThrow('这不是当前版本建的库');
        expect(() => checkWorldSchema(seed)).toThrow('这不是当前版本建的库');
      } finally {
        seed.close();
      }
      expect(() => openWorldDatabase({ path, world })).toThrow('这不是当前版本建的库');
      expect(() => openRuntimeDatabase({ path, world })).toThrow('这不是当前版本建的库');
      expect(() => openRuntimeDatabase({ path, world }, { initializeEmpty: true })).toThrow('这不是当前版本建的库');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps active budget recovery, account recovery, and agent binding projection triggers working on fresh worlds', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const put = db.prepare(`INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,?)
      ON CONFLICT(domain,id) DO UPDATE SET version=version+1,value_json=excluded.value_json,commit_sequence=excluded.commit_sequence`);
    const read = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
    const json = (domain: string, id: string) => {
      const row = read.get(domain, id);
      return row ? JSON.parse(String(row.value_json)) : undefined;
    };

    // 1. Budget 100% threshold alert clears when limit is removed or window cycles.
    const scope = { kind: 'world', scopeId: world.worldId, currency: 'USD' };
    const ledger = JSON.stringify(['world', world.worldId, null]);
    const alertId = JSON.stringify(['budget.threshold', ledger, 1, 100]);
    put.run('budget.limit', ledger, JSON.stringify({ scope, limit: 100 }), 1);
    put.run('budget.ledger', ledger, JSON.stringify({ scope, used: 100, reserved: 0, limitVersion: 1 }), 1);
    put.run('owner-inbox.item', alertId, JSON.stringify({ itemId: alertId, kind: 'budget.alert', status: 'open' }), 1);
    db.prepare('INSERT INTO events(event_id,commit_sequence,event_json) VALUES(?,1,?)')
      .run(alertId, JSON.stringify({ eventId: alertId, kind: 'budget.threshold', data: { scope, threshold: 100 } }));
    expect(json('owner-inbox.budgetActive', ledger)).toEqual({ itemId: alertId });
    expect(json('owner-inbox.item', alertId)?.status).toBe('open');
    put.run('budget.limit', ledger, JSON.stringify({ scope }), 2);
    put.run('budget.ledger', ledger, JSON.stringify({ scope, used: 100, reserved: 0, limitVersion: 2 }), 2);
    expect(json('owner-inbox.item', alertId)?.status).toBe('resolved');

    // 2. Account recovery triggers clear login-only and full availability reminders.
    const loginId = JSON.stringify(['execution.ACCOUNT_LOGIN_REQUIRED', 'account', 'acc-1']);
    const quotaId = JSON.stringify(['execution.ACCOUNT_QUOTA_EXHAUSTED', 'account', 'acc-1']);
    put.run('owner-inbox.item', loginId, JSON.stringify({ itemId: loginId, kind: 'execution.ACCOUNT_LOGIN_REQUIRED', status: 'open' }), 3);
    put.run('owner-inbox.item', quotaId, JSON.stringify({ itemId: quotaId, kind: 'execution.ACCOUNT_QUOTA_EXHAUSTED', status: 'open' }), 3);
    put.run('occupancy.accountStatus', 'acc-1', JSON.stringify({ state: 'unknown', sourceRef: 's1', loginOnlySourceRef: 's1' }), 4);
    expect(json('owner-inbox.item', loginId)?.status).toBe('resolved');
    expect(json('owner-inbox.item', quotaId)?.status).toBe('open');
    put.run('occupancy.accountStatus', 'acc-1', JSON.stringify({ state: 'available', sourceRef: 's2' }), 5);
    expect(json('owner-inbox.item', quotaId)?.status).toBe('resolved');

    // 3. Agent binding projection triggers mirror accountBinding to agentBinding and agentLoginRoute.
    const execution = { deviceId: world.deviceId, instanceId: world.instanceId };
    put.run('occupancy.account', 'acc-1', JSON.stringify({ accountRef: 'acc-1', registration: { driverId: 'codex', execution } }), 6);
    const bindingId = JSON.stringify(['ceo', 'world', null]);
    put.run('occupancy.accountBinding', bindingId, JSON.stringify({
      role: { ...world, roleId: 'ceo' }, scope: { scope: 'world', worldId: world.worldId },
      selection: { accountRef: 'acc-1', model: 'm1' }, occupancyGeneration: 0, version: 1,
    }), 6);
    expect(json('occupancy.agentBinding', bindingId)).toMatchObject({
      agent: { driverId: 'codex', execution }, model: 'm1',
    });
    expect(json('occupancy.agentLoginRoute', JSON.stringify([execution.deviceId, execution.instanceId, 'codex', bindingId])))
      .toEqual({ loginRef: 'acc-1' });
  } finally {
    db.close();
  }
});
