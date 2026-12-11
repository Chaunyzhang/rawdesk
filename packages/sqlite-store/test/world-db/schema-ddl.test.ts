import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { openWorldDatabase, verifyWorld, verifyWorldSchema } from '@rawdesk/sqlite-store/world-db';
import { checkWorldSchema, openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';

const world = { deviceId: 'mac', instanceId: 'dev', worldId: 'studio' };

it('builds the world database with world_state singleton invariants and remote/correction constraints', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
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

    // Enforces UNIQUE constraints on remote execution/archive rows and rejects orphaned conversation corrections.
    const ins = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,?)');
    const role = { ...world, roleId: 'editor' };
    const round = { role, occupancyGeneration: 1, sessionId: 's-1', roundId: 'r-1', attemptId: 'att-1' };
    const execution = { deviceId: 'remote', instanceId: 'dev' };
    const tree = { launchId: 'l-1', treeId: 't-1', treeGeneration: 1 };
    const launch = {
      header: { protocolMajor: 1, sender: { deviceId: 'mac', instanceId: 'dev' }, receiver: execution,
        engineLaunchId: 'l-1', connectionGeneration: 1, requestId: 'req-1' },
      permit: { permitId: 'p-1', intentId: 'i-1', reservationId: 'res-1', consumptionId: 'c-1',
        binding: { round, scope: 'world', worldId: world.worldId, execution } },
    };
    const origin = { round, execution, tree };
    const seg = { origin, stream: 'mcp', first: 1 };
    const arch = { origin, stream: 'mcp', contiguousThrough: 1 };
    ins.run('execution.remoteLaunch', 'att-1', JSON.stringify(launch), 1);
    ins.run('artifacts.remoteSegment', 'seg-1', JSON.stringify(seg), 1);
    ins.run('artifacts.remoteArchive', 'arch-1', JSON.stringify(arch), 1);
    expect(() => ins.run('execution.remoteLaunch', 'att-dup', JSON.stringify(launch), 2)).toThrow(/UNIQUE/);
    expect(() => ins.run('artifacts.remoteSegment', 'seg-dup', JSON.stringify(seg), 2)).toThrow(/UNIQUE/);
    expect(() => ins.run('artifacts.remoteArchive', 'arch-dup', JSON.stringify(arch), 2)).toThrow(/UNIQUE/);

    expect(() => ins.run('conversations.correction', 'missing-mail', JSON.stringify({
      commandId: 'corr-1', message: { role, conversationId: 'owner/editor', messageId: 'missing-mail' },
      originalAction: { sourceId: 'src-1', holder: { deviceId: 'mac', instanceId: 'dev' }, round },
    }), 3)).toThrow('intervention does not match a role mailbox delivery');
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

it('keeps synchronous=FULL and fullfsync=ON by default while honoring opt-in testSkipFullfsync and testSkipSync', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-sync-modes-'));
  try {
    const cases: Array<{ name: string; opts: { testSkipFullfsync?: true; testSkipSync?: true }; expected: { synchronous: number; fullfsync: number } }> = [
      { name: 'default.sqlite', opts: {}, expected: { synchronous: 2, fullfsync: 1 } },
      { name: 'skip-fullfsync.sqlite', opts: { testSkipFullfsync: true }, expected: { synchronous: 2, fullfsync: 0 } },
      { name: 'skip-sync.sqlite', opts: { testSkipSync: true }, expected: { synchronous: 0, fullfsync: 0 } },
    ];
    for (const c of cases) {
      const db = openWorldDatabase({ path: join(dir, c.name), world, ...c.opts });
      try {
        expect(db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: c.expected.synchronous });
        if (process.platform === 'darwin') expect(db.prepare('PRAGMA fullfsync').get()).toEqual({ fullfsync: c.expected.fullfsync });
      } finally { db.close(); }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
