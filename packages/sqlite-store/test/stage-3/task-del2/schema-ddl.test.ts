import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { openWorldDatabase, verifyWorld, verifyWorldSchema, worldSchemaVersion } from '@rawdesk/sqlite-store/world-db';
import { checkWorldSchema, openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';

type SchemaObject = { type: string; name: string; tbl_name: string; sql: string };

const world = { deviceId: 'mac', instanceId: 'dev', worldId: 'studio' };

function dumpSchema(db: DatabaseSync) {
  const rows = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name`).all() as SchemaObject[];
  return new Map(rows.map(row => [`${row.type}:${row.name}`, row]));
}

it('builds the v21 world database with world_state singleton invariants and without retired backfill views or rollback columns', () => {
  expect(worldSchemaVersion).toBe(24);
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(worldSchemaVersion);

    // Production openWorldDatabase seeds exactly one world_state singleton row bound to the world address.
    const rows = db.prepare('SELECT singleton, device_id, instance_id, world_id, commit_sequence FROM world_state').all();
    expect(rows).toEqual([{
      singleton: 1,
      device_id: world.deviceId,
      instance_id: world.instanceId,
      world_id: world.worldId,
      commit_sequence: 0,
    }]);
    expect(() =>
      db.prepare('INSERT INTO world_state(singleton, device_id, instance_id, world_id) VALUES (?, ?, ?, ?)')
        .run(2, world.deviceId, world.instanceId, world.worldId),
    ).toThrow(/CHECK constraint failed/i);
    expect(() =>
      db.prepare('INSERT INTO world_state(singleton, device_id, instance_id, world_id) VALUES (?, ?, ?, ?)')
        .run(1, world.deviceId, world.instanceId, world.worldId),
    ).toThrow(/UNIQUE constraint failed/i);

    const schema = dumpSchema(db);
    // Retired backfill views must be absent from v21 schema.
    expect(schema.has('view:inbox_full_budget')).toBe(false);
    expect(schema.has('view:inbox_legacy_account_reminders')).toBe(false);

    // Retired rollback-window column must be absent from world_state.
    const columns = (db.prepare('PRAGMA table_info(world_state)').all() as { name: string }[]).map(col => col.name);
    expect(columns).toEqual(['singleton', 'device_id', 'instance_id', 'world_id', 'commit_sequence']);
    expect(columns).not.toContain('minimum_engine_version');

    // Retired fields/views must also stay out of active recovery triggers and views.
    expect(schema.get('trigger:inbox_budget_recovered')?.sql).toBeDefined();
    expect(schema.get('trigger:inbox_budget_recovered')?.sql).not.toContain('retiredWindowReserved');
    expect(schema.get('trigger:inbox_time_update')?.sql).toBeDefined();
    expect(schema.get('trigger:inbox_time_update')?.sql).not.toContain('legacyResolved');
    expect(schema.get('view:inbox_recovered_account_reminders')?.sql).toBeDefined();
    expect(schema.get('view:inbox_recovered_account_reminders')?.sql).not.toContain('inbox_legacy_account_reminders');
  } finally {
    db.close();
  }
});

it('rejects databases created by older schema versions without migrating them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-del2-old-db-'));
  try {
    for (const version of [1, 16, 17]) {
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
    const bindingId = JSON.stringify(['raw', 'world', null]);
    put.run('occupancy.accountBinding', bindingId, JSON.stringify({
      role: { ...world, roleId: 'raw' }, scope: { scope: 'world', worldId: world.worldId },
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
