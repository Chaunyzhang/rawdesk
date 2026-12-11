import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { ExclusivePosition, Message, MessageAuthor, RecipientReceipt, RoleAddress } from '@rawdesk/contracts/base';
import { openRoleActivityRead } from '../../src/role-activity-read.js';
import { openWorldDatabase, watermark } from '../../src/world-db.js';
import { applyPendingMemoryReconciliation, worldTransactions } from '../../src/writer.js';

const world = { worldId: 'w-g10', deviceId: 'mac', instanceId: 'g10-unit' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const role = (roleId: string): RoleAddress => ({ ...world, roleId });
const roleAuthor = (r: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: r.roleId });
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const ownerViewer = { author: ownerAuthor, trustedOwner: true };

const change = (domain: string, id: string, value: Record<string, unknown>, version = 1) =>
  ({ ref: { domain, id }, expectedVersion: version - 1, next: { value, version } });
const ev = (kind: string, target: RoleAddress | typeof world, eventId: string, data: Record<string, unknown> = {}, causeId?: string) =>
  ({ kind, target, eventId, commandId: 'cmd-' + eventId, data, ...(causeId && { causeId }) });

interface PooledWal {
  dir: string;
  db: DatabaseSync;
  reader: DatabaseSync;
  rawPrepare: DatabaseSync['prepare'];
  rawExec: DatabaseSync['exec'];
  rawReaderPrepare: DatabaseSync['prepare'];
  rawClose: DatabaseSync['close'];
  rawReaderClose: DatabaseSync['close'];
  schemaCount: number;
  resetSql: string;
}

const walPool: PooledWal[] = [];
const activeSlots = new Set<PooledWal>();
const allocatedDirs = new Set<string>();

function destroySlot(slot: PooledWal): void {
  activeSlots.delete(slot);
  try { if (slot.reader.isOpen) slot.rawReaderClose.call(slot.reader); } catch {}
  try { if (slot.db.isOpen) slot.rawClose.call(slot.db); } catch {}
  allocatedDirs.delete(slot.dir);
  try { rmSync(slot.dir, { recursive: true, force: true }); } catch {}
}

afterAll(() => {
  for (const slot of walPool.splice(0)) destroySlot(slot);
  for (const slot of [...activeSlots]) destroySlot(slot);
  for (const dir of [...allocatedDirs]) {
    allocatedDirs.delete(dir);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function withDb(run: (ctx: {
  db: DatabaseSync;
  reader: DatabaseSync;
  commit: (id: string, fn: (tx: Parameters<Parameters<ReturnType<typeof worldTransactions>['commit']>[2]>[0]) => void) => number;
}) => void) {
  let slot = walPool.pop();
  if (slot) {
    if (!slot.db.isOpen || !slot.reader.isOpen || slot.db.prepare !== slot.rawPrepare || slot.db.exec !== slot.rawExec || slot.reader.prepare !== slot.rawReaderPrepare) {
      try { if (slot.reader.isOpen) slot.rawReaderClose.call(slot.reader); } catch {}
      try { if (slot.db.isOpen) slot.rawClose.call(slot.db); } catch {}
      rmSync(slot.dir, { recursive: true, force: true });
      slot = undefined;
    } else {
      try {
        if (slot.db.isTransaction) slot.rawExec.call(slot.db, 'ROLLBACK');
        slot.rawExec.call(slot.db, slot.resetSql);
        slot.rawPrepare.call(slot.db, 'UPDATE world_state SET device_id=?, instance_id=?, world_id=?, commit_sequence=0 WHERE singleton=1')
          .run(world.deviceId, world.instanceId, world.worldId);
      } catch {
        try { if (slot.reader.isOpen) slot.rawReaderClose.call(slot.reader); } catch {}
        try { if (slot.db.isOpen) slot.rawClose.call(slot.db); } catch {}
        rmSync(slot.dir, { recursive: true, force: true });
        slot = undefined;
      }
    }
  }
  if (!slot) {
    const dir = mkdtempSync(join(tmpdir(), 'rd-g10-unit-'));
    allocatedDirs.add(dir);
    const dbPath = join(dir, 'world.sqlite');
    const db = openWorldDatabase({ path: dbPath, world, testSkipSync: true });
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'world_state'")
      .all() as { name: string }[]).map(row => row.name);
    const schemaCount = Number((db.prepare('SELECT count(*) AS c FROM sqlite_master').get() as { c: number }).c);
    slot = {
      dir,
      db,
      reader,
      rawPrepare: db.prepare,
      rawExec: db.exec,
      rawReaderPrepare: reader.prepare,
      rawClose: db.close,
      rawReaderClose: reader.close,
      schemaCount,
      resetSql: 'BEGIN IMMEDIATE;\n' + tables.map(t => `DELETE FROM "${t}";`).join('\n') + '\nCOMMIT;',
    };
    activeSlots.add(slot);
  }

  let released = false;
  const current = slot;
  const release = () => {
    if (released) return;
    released = true;
    const perm = current.db.isOpen ? current.rawPrepare.call(current.db, 'SELECT count(*) AS c FROM sqlite_master').get() as { c: number } : undefined;
    if (!current.db.isOpen || !current.reader.isOpen || current.db.prepare !== current.rawPrepare || current.db.exec !== current.rawExec ||
        current.reader.prepare !== current.rawReaderPrepare || perm?.c !== current.schemaCount) {
      try { if (current.reader.isOpen) current.rawReaderClose.call(current.reader); } catch {}
      try { if (current.db.isOpen) current.rawClose.call(current.db); } catch {}
      rmSync(current.dir, { recursive: true, force: true });
      return;
    }
    walPool.push(current);
  };
  try { onTestFinished(release); } catch {}
  try {
    const writer = worldTransactions(current.db, world, undefined, { now: () => 10_000 });
    const caller = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const commit = (id: string, fn: Parameters<typeof writer.commit>[2]) => {
      const r = writer.commit({ protocolMajor: 1, target: world, method: 'fixture', commandId: id, params: {} }, caller, tx => {
        fn(tx);
        return { status: 'applied', commandId: id, result: {}, commitSequence: tx.commitSequence };
      });
      expect(r.status).toBe('applied');
      return watermark(current.db);
    };
    run({
      db: current.db,
      reader: current.reader,
      commit: (id, fn) => commit(id, tx => { fn(tx); return { status: 'applied', commandId: id, result: {}, commitSequence: tx.commitSequence }; }),
    });
  } finally {
    release();
  }
}

it('uses SQLite indexes without full table scans and keeps readRoles query count constant across role counts', () => withDb(({ db, reader, commit }) => {
  const roles = Array.from({ length: 20 }, (_, i) => `r-${String(i).padStart(2, '0')}`);
  const rnd = (id: string) => ({
    role: role(id), attemptId: `att-${id}`, roundId: `rnd-${id}`, sessionId: `s-${id}`, occupancyGeneration: 1,
  });
  const initSeq = commit('init-20-roles', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { roleIds: roles }),
        ...roles.map(id => change('organization.role', id, { displayName: id })),
        ...roles.flatMap((id, i) => [
          change('wakeups.wait', `w-${id}`, {
            waitId: `w-${id}`, role: role(id), kind: 'timer', status: 'pending',
            round: rnd(id), seenThrough: i, nextDueAtMs: 50_000 + i,
          }),
          change('wakeups.occurrence', `occ-${id}`, {
            occurrenceId: `occ-${id}`, actionId: `act-occ-${id}`, kind: 'wait', waitId: `w-${id}`,
            dueAtMs: 50_000 + i, occurredAt: 10_000, receipt: { commandId: 'init-20-roles', commitSequence: tx.commitSequence },
            role: role(id), round: rnd(id), scope: { scope: 'world', worldId: world.worldId }, status: 'pending',
          }),
          change('occupancy.current', id, {
            role: role(id), sessionId: `s-${id}`, occupancyGeneration: 1, attemptId: `att-${id}`, execution: host,
          }),
          change('occupancy.attempt', `att-${id}`, { binding: { round: rnd(id), execution: host }, state: 'inRound' }),
          change('execution.vendorRound', `att-${id}`, {
            round: rnd(id), vendorSessionId: `vs-${id}`, vendorConnectionGeneration: 1, vendorRoundId: `vr-${id}`,
          }),
          change('occupancy.interrupt', `att-${id}`, { round: rnd(id), commandId: `cmd-int-${id}`, cancelState: 'sent' }),
          change('occupancy.liveResource', `res-${id}`, {
            resource: {
              kind: 'approval', requestId: `req-${id}`, sourceRef: `src-${id}`, state: 'live',
              target: { round: rnd(id), vendorSessionId: `vs-${id}`, vendorConnectionGeneration: 1, vendorRoundId: `vr-${id}` },
            },
          }),
          change('execution.providerRequest', JSON.stringify([`att-${id}`, `req-${id}`]), {
            attemptId: `att-${id}`, toolCallId: `tc-${id}`,
          }),
          change('execution.reconciliation', JSON.stringify([`att-${id}`, `req-${id}`, null]), {
            decision: { round: rnd(id), originalRequestId: `req-${id}`, state: 'abandoned' },
            externalEffect: { state: 'unknown', sourceRef: `src-rec-${id}` },
          }),
          change('assignments.assignment', `assn-${id}`, {
            assignmentId: `assn-${id}`, dispatchCommandId: `cmd-disp-${id}`,
            origin: { role: role(id), conversationId: `owner/${id}`, messageId: `msg-${id}` },
            offeredTo: role(id), workspace: { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: id },
            scope: 'world', worldId: world.worldId,
          }),
          change('conversations.message', `msg-${id}`, {
            messageId: `msg-${id}`, conversationId: `owner/${id}`, sender: ownerAuthor, recipients: [role(id)],
            memberVersion: 1, scope: 'world', worldId: world.worldId, body: `hi-${id}`,
            commandId: `cmd-disp-${id}`, commitSequence: tx.commitSequence,
          }),
          change('conversations.delivery', JSON.stringify([`msg-${id}`, id]), {
            messageId: `msg-${id}`, recipient: role(id), memberVersion: 1,
            commitSequence: tx.commitSequence, status: 'pending',
          }),
          change('assignments.delivery', `deliv-${id}`, {
            deliveryId: `deliv-${id}`, assignmentId: `assn-${id}`, commandId: `cmd-deliv-${id}`,
            sender: { role: role(id) }, initiator: roleAuthor(role(id)),
            mail: { role: role(id), conversationId: `owner/${id}`, messageId: `msg-${id}` }, artifacts: [],
          }),
        ]),
      ],
      events: roles.map(id => ev('fixture.roleEv', role(id), `ev-${id}`)),
    });
  });

  // Capture real production SQL from openRoleActivityRead and verify EXPLAIN QUERY PLAN uses indexes without table scans.
  const captured: { sql: string; args: unknown[] }[] = [];
  const captureDb = new DatabaseSync(db.location()!, { readOnly: true });
  try {
    const orig = captureDb.prepare.bind(captureDb);
    captureDb.prepare = ((sql: string) => {
      const stmt = orig(sql);
      for (const method of ['get', 'all', 'iterate'] as const) {
        const fn = stmt[method].bind(stmt);
        (stmt as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
          captured.push({ sql, args });
          return (fn as (...a: unknown[]) => unknown)(...args);
        };
      }
      return stmt;
    }) as typeof captureDb.prepare;
    const capturedGlobal = openRoleActivityRead(captureDb, { world }, ownerViewer);
    void capturedGlobal.readRoles(roles);
    void [...capturedGlobal.events(0, 10)];
    void [...capturedGlobal.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, 10)];
    void [...capturedGlobal.roleChangesAfter({ commitSequence: 0, atCommitEnd: true }, 10)];
    const capturedScoped = openRoleActivityRead(captureDb, { world, roleId: 'r-00' }, ownerViewer);
    void [...capturedScoped.events(0, 10)];
    void [...capturedScoped.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, 10)];
    void [...capturedScoped.roleChangesAfter({ commitSequence: 0, atCommitEnd: true }, 10)];
  } finally {
    captureDb.close();
  }
  const indexedQueries = captured.filter(q =>
    /\bFROM\b/.test(q.sql) && (
      q.sql.includes('activity_role_events') || q.sql.includes('activity_events') ||
      q.sql.includes('activity_role_changes') || q.sql.includes('activity_role_assignments') ||
      (q.sql.includes('current_rows') && q.sql.includes('WHERE'))
    ));
  expect(indexedQueries.length).toBeGreaterThanOrEqual(8);
  expect(indexedQueries.some(q => q.sql.includes("cr.domain='occupancy.liveResource'"))).toBe(true);
  expect(indexedQueries.some(q => q.sql.includes('activity_role_assignments'))).toBe(true);
  expect(indexedQueries.some(q => q.sql.includes("domain IN ('assignments.delivery','assignments.action'"))).toBe(true);
  for (const { sql, args } of indexedQueries) {
    const rows = reader.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[]));
    const details = rows.map(r => String((r as { detail: unknown }).detail)).join(' | ');
    expect(details, sql).toContain('SEARCH');
    expect(details, sql).not.toMatch(/\bSCAN (?:events|current_rows|cr|a|e|ae|are|c|activity_events|activity_role_events|activity_role_changes|activity_role_assignments)\b/);
    if (sql.includes("cr.domain='occupancy.liveResource'")) {
      expect(details, sql).toContain('activity_live_resource_role');
    }
    if (sql.includes('activity_role_assignments')) {
      expect(details, sql).toContain('sqlite_autoindex_activity_role_assignments_1');
    }
    if (sql.includes("domain IN ('assignments.delivery','assignments.action'")) {
      expect(details, sql).toContain('activity_work_by_assignment');
    }
    if (!sql.includes('LIMIT 1')) expect(details, sql).not.toContain('current_rows_sequence');
  }

  // Constant SQL statement count & execution count across role counts (including interrupts, waits, occurrences, liveResources, and batched deliveries).
  const isVisibilityProbe = (sql: string) =>
    sql.includes('memory_blind') || sql.includes('memory_pending_blind_replies') ||
    sql.includes('memory_message_map') || sql.includes('memory_pending_sources WHERE') ||
    sql.includes('conversations.revealDelivery') || sql.includes("domain='execution.finalEvidence'") ||
    sql.includes('device_id, instance_id, world_id FROM world_state') ||
    sql.includes('WHERE domain=? AND id=?') || sql.includes("domain='assignments.assignment' AND id=?") ||
    sql.includes("domain='memory.original' AND id=?");
  const countQueries = (ids: string[]) => {
    const dbPath = db.location()!;
    const freshReader = new DatabaseSync(dbPath, { readOnly: true });
    let prepared = 0;
    let readerExecuted = 0;
    let deliveryBatchQueries = 0;
    let singleInterruptLookups = 0;
    let singleDeliveryLookups = 0;
    const origPrepare = freshReader.prepare.bind(freshReader);
    freshReader.prepare = ((sql: string) => {
      if (!isVisibilityProbe(sql)) prepared++;
      const stmt = origPrepare(sql);
      const wrap = <T extends (...args: never[]) => unknown>(fn: T) => ((...args: Parameters<T>) => {
        if (sql.includes("domain='conversations.delivery'") && sql.includes('json_each')) deliveryBatchQueries++;
        if (sql.includes('WHERE domain=? AND id=?') && args[0] === 'occupancy.interrupt') singleInterruptLookups++;
        if (sql.includes('WHERE domain=? AND id=?') && args[0] === 'conversations.delivery') singleDeliveryLookups++;
        if (!isVisibilityProbe(sql)) readerExecuted++;
        return fn(...args);
      }) as T;
      stmt.get = wrap(stmt.get.bind(stmt));
      stmt.all = wrap(stmt.all.bind(stmt));
      stmt.iterate = wrap(stmt.iterate.bind(stmt));
      return stmt;
    }) as typeof freshReader.prepare;
    try {
      const r = openRoleActivityRead(freshReader, { world }, ownerViewer);
      const loaded = r.readRoles(ids);
      expect(loaded).toHaveLength(ids.length);
      for (const item of loaded) {
        expect(item.interrupt?.cancelState).toBe('sent');
        expect(item.deliveries).toHaveLength(1);
        expect(item.waits).toHaveLength(1);
        expect(item.occurrences).toHaveLength(1);
        expect(item.resources).toHaveLength(1);
        expect(item.originalRequests?.provider).toHaveLength(1);
        expect(item.originalRequests?.reconciliations).toHaveLength(1);
      }
      return { prepared, readerExecuted, deliveryBatchQueries, singleInterruptLookups, singleDeliveryLookups };
    } finally {
      freshReader.close();
    }
  };
  const for1 = countQueries([roles[0]!]);
  const for20 = countQueries(roles);
  expect(for20).toEqual({
    prepared: for1.prepared,
    readerExecuted: for1.readerExecuted,
    deliveryBatchQueries: 1,
    singleInterruptLookups: 0,
    singleDeliveryLookups: 0,
  });

  // Without per-role provenance items, even total (unfiltered) SQLite prepare & execution counts are identical for 1 vs 20 roles.
  withDb(({ db: pureDb, commit: pureCommit }) => {
    pureCommit('pure-20', tx => {
      tx.apply({
        rows: [
          change('organization.world', world.worldId, { roleIds: roles }),
          ...roles.map(id => change('organization.role', id, { displayName: id })),
          ...roles.flatMap((id, i) => [
            change('wakeups.wait', `pw-${id}`, {
              waitId: `pw-${id}`, role: role(id), kind: 'timer', status: 'pending', round: rnd(id), seenThrough: i, nextDueAtMs: 50_000 + i,
            }),
            change('occupancy.current', id, {
              role: role(id), sessionId: `s-${id}`, occupancyGeneration: 1, attemptId: `att-${id}`, execution: host,
            }),
            change('occupancy.attempt', `att-${id}`, { binding: { round: rnd(id), execution: host }, state: 'inRound' }),
            change('occupancy.interrupt', `att-${id}`, { round: rnd(id), commandId: `cmd-pint-${id}`, cancelState: 'sent' }),
          ]),
        ],
      });
    });
    const measureTotal = (ids: string[]) => {
      const rdb = new DatabaseSync(pureDb.location()!, { readOnly: true });
      let prepared = 0;
      let executed = 0;
      const orig = rdb.prepare.bind(rdb);
      rdb.prepare = ((sql: string) => {
        prepared++;
        const stmt = orig(sql);
        const wrap = <T extends (...args: never[]) => unknown>(fn: T) => ((...args: Parameters<T>) => {
          executed++;
          return fn(...args);
        }) as T;
        stmt.get = wrap(stmt.get.bind(stmt));
        stmt.all = wrap(stmt.all.bind(stmt));
        stmt.iterate = wrap(stmt.iterate.bind(stmt));
        return stmt;
      }) as typeof rdb.prepare;
      try {
        expect(openRoleActivityRead(rdb, { world }, ownerViewer).readRoles(ids)).toHaveLength(ids.length);
        return { prepared, executed };
      } finally { rdb.close(); }
    };
    expect(measureTotal(roles)).toEqual(measureTotal([roles[0]!]));
  });

  // Global roleChangesAfter with zero changes executes 0 current_rows role-existence queries.
  const noRoleEvSeq = commit('world-ev-only', tx => tx.apply({ events: [ev('fixture.worldOnly', world, 'ev-world-only')] }));
  const sqlList: string[] = [];
  const spyDb = new DatabaseSync(db.location()!, { readOnly: true });
  try {
    const origPrep = spyDb.prepare.bind(spyDb);
    spyDb.prepare = ((sql: string) => {
      const stmt = origPrep(sql);
      const wrap = <T extends (...args: never[]) => unknown>(fn: T) => ((...args: Parameters<T>) => {
        sqlList.push(sql);
        return fn(...args);
      }) as T;
      stmt.get = wrap(stmt.get.bind(stmt));
      stmt.all = wrap(stmt.all.bind(stmt));
      stmt.iterate = wrap(stmt.iterate.bind(stmt));
      return stmt;
    }) as typeof spyDb.prepare;
    const spyRead = openRoleActivityRead(spyDb, { world }, ownerViewer);
    sqlList.length = 0;
    expect([...spyRead.roleChangesAfter({ commitSequence: initSeq, atCommitEnd: true }, noRoleEvSeq)]).toEqual([]);
    expect(sqlList.some(s => s.includes('current_rows'))).toBe(false);
  } finally {
    spyDb.close();
  }
}));

it('preserves deterministic ordinals across >100 same-commit items, role filters, and cursor pagination', () => withDb(({ reader, commit }) => {
  const roles = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
  commit('init-roles', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { roleIds: roles }),
        ...roles.map(id => change('organization.role', id, { displayName: id })),
      ],
    });
  });

  // Burst 150 events + 5 role snapshot updates inside one single commit!
  const s1 = commit('burst-commit', tx => {
    tx.apply({
      rows: roles.map((id, idx) => change('organization.role', id, { displayName: `updated-${idx}` }, 2)),
      events: Array.from({ length: 150 }, (_, i) =>
        ev('fixture.burst', role(roles[i % roles.length]!), `b-${String(i).padStart(3, '0')}`, { idx: i })),
    });
    // Repeat touching 'alpha' in the same commit -> ON CONFLICT DO NOTHING keeps (s1, 'alpha') unique.
    tx.apply({ rows: [change('organization.role', 'alpha', { displayName: 'updated-0-twice' }, 3)] });
  });

  // Commit 2 adds 5 more events and updates only 'gamma' and 'alpha'.
  const s2 = commit('follow-commit', tx => {
    tx.apply({
      rows: [
        change('organization.role', 'gamma', { displayName: 'gamma-v3' }, 3),
        change('organization.role', 'alpha', { displayName: 'alpha-v4' }, 4),
      ],
      events: Array.from({ length: 5 }, (_, i) => ev('fixture.follow', role('gamma'), `f-${i}`, { i })),
    });
  });

  const globalReader = openRoleActivityRead(reader, { world }, ownerViewer);
  const base1 = globalReader.roleBaseOrdinal(s1);
  const base2 = globalReader.roleBaseOrdinal(s2);
  expect(base1).toBeGreaterThanOrEqual(150);
  expect(base2).toBeGreaterThanOrEqual(5);

  // Role changes in s1 are ranked deterministically alphabetically across all 5 roles with ordinals base1 + 0..4.
  const fromZero: ExclusivePosition = { commitSequence: 1, atCommitEnd: true };
  const globalRolesS1 = [...globalReader.roleChangesAfter(fromZero, s1)];
  expect(globalRolesS1).toEqual([
    { commitSequence: s1, ordinal: base1 + 0, roleId: 'alpha' },
    { commitSequence: s1, ordinal: base1 + 1, roleId: 'beta' },
    { commitSequence: s1, ordinal: base1 + 2, roleId: 'delta' },
    { commitSequence: s1, ordinal: base1 + 3, roleId: 'epsilon' },
    { commitSequence: s1, ordinal: base1 + 4, roleId: 'gamma' },
  ]);

  // Single-role filter for 'gamma' MUST compute the exact same global ordinal as global view.
  const gammaReader = openRoleActivityRead(reader, { world, roleId: 'gamma' }, ownerViewer);
  const gammaRoles = [...gammaReader.roleChangesAfter(fromZero, s2)];
  expect(gammaRoles).toEqual([
    { commitSequence: s1, ordinal: base1 + 4, roleId: 'gamma' },
    { commitSequence: s2, ordinal: base2 + 1, roleId: 'gamma' },
  ]);

  // Resume mid-commit right after event ordinal 99 in s1: must yield events 100..149 then all 5 role changes, zero skips/dups!
  const midCommitPos: ExclusivePosition = { commitSequence: s1, ordinal: 99 };
  const resumedEvs = [...globalReader.eventChangesAfter(midCommitPos, s1)];
  expect(resumedEvs.map(e => e.ordinal)).toEqual(Array.from({ length: 50 }, (_, i) => 100 + i));
  expect([...globalReader.roleChangesAfter(midCommitPos, s1)]).toEqual(globalRolesS1);

  // Resume mid-roleChanges right after 'delta' (base1 + 2) in s1: must yield remaining 'epsilon', 'gamma', then s2 roles.
  const midRolePos: ExclusivePosition = { commitSequence: s1, ordinal: base1 + 2 };
  expect([...globalReader.eventChangesAfter(midRolePos, s2)].map(e => e.eventId)).toEqual(['f-0', 'f-1', 'f-2', 'f-3', 'f-4']);
  expect([...globalReader.roleChangesAfter(midRolePos, s2)]).toEqual([
    { commitSequence: s1, ordinal: base1 + 3, roleId: 'epsilon' },
    { commitSequence: s1, ordinal: base1 + 4, roleId: 'gamma' },
    { commitSequence: s2, ordinal: base2 + 0, roleId: 'alpha' },
    { commitSequence: s2, ordinal: base2 + 1, roleId: 'gamma' },
  ]);

  // Descending events() tuple cursor pagination across 155 total events in global view: 100 -> 55, zero overlaps.
  const page1 = [...globalReader.events(0, s2)].slice(0, 100);
  expect(page1).toHaveLength(100);
  const boundary = page1.at(-1)!;
  const page2 = [...globalReader.events(0, boundary.commitSequence, boundary.ordinal, boundary.eventId)];
  expect(page2).toHaveLength(55);
  const allIds = [...page1, ...page2].map(e => e.eventId);
  expect(new Set(allIds).size).toBe(155);
}));

it('indexes deleted mail, zero-recipient notices, blind visibility, and pending-source reconciliation', () => withDb(({ db, reader, commit }) => {
  const collector = role('collector'), sender = role('sender'), peer = role('peer'), outsider = role('outsider');
  const rndC = { role: collector, attemptId: 'att-c', roundId: 'r-c', sessionId: 's-c', occupancyGeneration: 1 };
  commit('init', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { roleIds: ['collector', 'sender', 'peer', 'outsider'] }),
        ...[collector, sender, peer, outsider].map(r => change('organization.role', r.roleId, { displayName: r.roleId })),
        change('conversations.membership', 'direct-ab', {
          kind: 'group', members: [roleAuthor(sender), roleAuthor(peer)], memberVersion: 1,
        }),
        change('memory.original', originalId({ holder: host, sourceId: 'src-act' }), {
          recordId: originalId({ holder: host, sourceId: 'src-act' }), holder: host, sourceId: 'src-act',
          kind: 'action', scope: 'world', worldId: world.worldId, role: collector, round: rndC,
          author: roleAuthor(collector), commandId: 'cmd-src-act', occurredAtMs: 10_000, body: 'action source',
        }),
      ],
    });
  });

  // 1. Committed direct mail + assignment dispatch mail + zero-recipient notice + blind reply.
  const mailMsg: Message = {
    messageId: 'msg-del', sender: roleAuthor(sender), conversationId: 'direct-ab', recipients: [peer],
    memberVersion: 1, scope: 'world', worldId: world.worldId, body: 'deleted after collection',
    commandId: 'cmd-mail-del', commitSequence: 2,
  };
  const dispMsg: Message = {
    messageId: 'msg-disp-del', sender: roleAuthor(sender), conversationId: 'direct-ab', recipients: [peer],
    memberVersion: 1, scope: 'world', worldId: world.worldId, body: 'deleted assignment dispatch',
    commandId: 'cmd-disp-del', causeKind: 'assignment', causeId: 'job-del', commitSequence: 2,
  };
  const noticeMsg: Message = {
    messageId: 'msg-notice', sender: roleAuthor(collector), conversationId: 'owner/collector', recipients: [],
    memberVersion: 1, scope: 'world', worldId: world.worldId, body: 'zero recipient approval notice',
    commandId: 'cmd-notice', causeKind: 'action', causeId: 'act-1', commitSequence: 2,
  };
  const deliveryReceipt: RecipientReceipt = { messageId: 'msg-del', recipient: peer, memberVersion: 1, commitSequence: 2, status: 'pending' };
  const dispReceipt: RecipientReceipt = { messageId: 'msg-disp-del', recipient: peer, memberVersion: 1, commitSequence: 2, status: 'pending' };

  const sMail = commit('mail-and-notice', tx => {
    tx.apply({
      rows: [
        change('occupancy.current', collector.roleId, {
          role: collector, sessionId: 's-c', occupancyGeneration: 1, attemptId: 'att-c', execution: host,
        }),
        change('occupancy.attempt', 'att-c', { binding: { round: rndC, execution: host }, state: 'inRound' }),
        change('execution.vendorRound', 'att-c', {
          round: rndC, vendorSessionId: 'vs-c', vendorConnectionGeneration: 1, vendorRoundId: 'vr-c',
        }),
        change('approvals.action', 'act-1', {
          binding: {
            actionId: 'act-1',
            scope: 'world',
            worldId: world.worldId,
            execution: host,
            request: { kind: 'session', connectionId: 'c1', requestId: 'r1' },
            mailbox: { role: collector, conversationId: 'owner/collector', messageId: noticeMsg.messageId },
            originalAction: { holder: host, sourceId: 'src-act', round: rndC, sourceRef: 'src-act' },
          },
        }),
        change('owner-inbox.item', 'item-1', {
          itemId: 'item-1', kind: 'approval', sourceId: 'act-1', status: 'open',
          sourceRole: collector, conversationId: 'owner/collector', scope: 'world', worldId: world.worldId,
        }),
        change('approvals.approval', 'app-1', {
          approvalId: 'app-1', actionId: 'act-1', itemId: 'item-1', state: 'pending',
        }),
        change('execution.mailIntent', 'att-c', {
          round: rndC, intentId: 'intent-c', commandId: 'cmd-intent-c', conversationId: 'owner/collector',
          causeId: 'act-1', messageIds: [noticeMsg.messageId],
        }),
        change('execution.openInput', 'att-c', { vendorRequestId: 'open-c' }),
        change('execution.providerRequest', JSON.stringify(['att-c', 'req-c']), {
          attemptId: 'att-c', actionId: 'act-1', toolCallId: 'tool-c',
        }),
        change('occupancy.liveResource', 'res-c', {
          resource: {
            kind: 'approval', requestId: 'req-c', sourceRef: 'src-act', state: 'live',
            target: { round: rndC, vendorSessionId: 'vs-c', vendorConnectionGeneration: 1, vendorRoundId: 'vr-c' },
          },
        }),
        change('assignments.assignment', 'job-del', {
          assignmentId: 'job-del', dispatchCommandId: 'cmd-disp-del',
          origin: { role: sender, conversationId: 'direct-ab', messageId: dispMsg.messageId },
          offeredTo: peer, workspace: { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: 'peer' },
          scope: 'world', worldId: world.worldId,
        }),
        change('assignments.todo', 'todo-del', {
          todoId: 'todo-del', assignmentId: 'job-del', title: 'after deleted mail', status: 'open',
          source: { role: sender, conversationId: 'direct-ab', messageId: mailMsg.messageId },
        }),
        change('assignments.todo', 'todo-blind', {
          todoId: 'todo-blind', assignmentId: 'job-del', title: 'hidden blind todo', status: 'open',
          source: { role: collector, conversationId: 'owner/collector', messageId: noticeMsg.messageId },
        }),
        change('conversations.membership', 'blind-conv', {
          kind: 'blind', collector: roleAuthor(collector), members: [roleAuthor(collector), roleAuthor(sender)], memberVersion: 1,
        }),
        change('conversations.blindReply', 'blind-1', {
          conversationId: 'blind-conv', replyId: 'blind-1', memberVersion: 1, body: 'secret blind body',
          author: roleAuthor(sender), collector: roleAuthor(collector),
          sourceRefs: [{ holder: host, sourceId: 'src-act' }],
          receipt: { commandId: 'cmd-blind', commitSequence: tx.commitSequence },
        }),
        change('conversations.message', mailMsg.messageId, mailMsg),
        change('conversations.delivery', JSON.stringify([mailMsg.messageId, peer.roleId]), deliveryReceipt),
        change('conversations.message', dispMsg.messageId, dispMsg),
        change('conversations.delivery', JSON.stringify([dispMsg.messageId, peer.roleId]), dispReceipt),
        change('conversations.message', noticeMsg.messageId, noticeMsg),
      ],
      events: [
        ev('conversation.sent', sender, 'ev-mail', { messageId: mailMsg.messageId }),
        ev('conversation.sent', collector, 'ev-notice', { messageId: noticeMsg.messageId }, 'act-1'),
      ],
    });
  });

  // Delete mail rows directly to simulate archival deletion while memory_message_map + memory.original persist.
  db.exec(`DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery') AND (id LIKE '%msg-del%' OR id LIKE '%msg-disp-del%')`);
  db.exec(`DELETE FROM current_rows WHERE domain = 'conversations.message' AND id = 'msg-notice'`);

  const peerAfterDelete = openRoleActivityRead(reader, { world, roleId: peer.roleId }, { author: roleAuthor(peer) });
  expect([...peerAfterDelete.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, sMail)].map(e => ({
    eventId: e.eventId,
    sourceId: (e.data.source as { sourceId?: string } | undefined)?.sourceId,
  }))).toEqual([{ eventId: 'ev-mail', sourceId: 'msg-del' }]);
  const peerRoleState = peerAfterDelete.readRole(peer.roleId);
  expect(peerAfterDelete.committedThrough).toBe(sMail);
  expect(peerAfterDelete.collection.throughSequence).toBe(sMail);
  expect(peerRoleState.work.map(w => w.assignment.value.assignmentId)).toEqual(['job-del']);
  expect(peerRoleState.work[0]?.todos.map(t => t.todoId)).toEqual(['todo-del']);

  const collectorAfterDelete = openRoleActivityRead(reader, { world, roleId: collector.roleId }, { author: roleAuthor(collector) });
  expect([...collectorAfterDelete.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, sMail)].map(e => e.eventId))
    .toEqual(['ev-notice']);
  const collectorState = collectorAfterDelete.readRole(collector.roleId);
  expect(collectorAfterDelete.committedThrough).toBe(sMail);
  expect(collectorAfterDelete.collection.throughSequence).toBe(sMail);
  expect(collectorState.resources.map(r => r.resource.requestId)).toEqual(['req-c']);
  expect(collectorState.originalRequests?.open).toMatchObject({
    intentId: 'intent-c', vendorRequestId: 'open-c', messageIds: [noticeMsg.messageId],
  });
  expect(collectorState.originalRequests?.provider.map(p => p.vendorRequestId)).toEqual(['req-c']);
  expect(collectorState.originalRequests?.blocking.map(b => b.vendorRequestId)).toEqual(['req-c']);

  // Outsider sees neither outsider-role-filtered events nor global blind-source action event 'ev-notice' or collector's sealed requests.
  const outsiderScoped = openRoleActivityRead(reader, { world, roleId: outsider.roleId }, { author: roleAuthor(outsider) });
  expect([...outsiderScoped.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, sMail)]).toEqual([]);
  const outsiderGlobal = openRoleActivityRead(reader, { world }, { author: roleAuthor(outsider) });
  expect([...outsiderGlobal.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, sMail)].map(e => e.eventId))
    .toEqual(['ev-mail']);
  const outsiderOnCollector = outsiderGlobal.readRole(collector.roleId);
  expect(outsiderOnCollector.originalRequests?.open).toBeUndefined();
  expect(outsiderOnCollector.originalRequests?.provider).toEqual([]);
  expect(outsiderOnCollector.originalRequests?.blocking).toEqual([]);

  // 2. privacy.browserIdentityGrant triggers roleChange for active role (collector).
  const grantSeq = commit('browser-grant', tx => {
    tx.apply({
      rows: [change('privacy.browserIdentityGrant', JSON.stringify(['world', world.worldId, null, host.deviceId, host.instanceId, 'cred-1']), {
        scope: 'world', worldId: world.worldId, execution: host, credentialRef: 'cred-1', resourceKind: 'browserIdentity', granted: true,
      })],
    });
  });
  expect([...collectorAfterDelete.roleChangesAfter({ commitSequence: sMail, atCommitEnd: true }, grantSeq)].map(r => r.roleId))
    .toContain(collector.roleId);

  // 3. Pending multi-role message records activity_role_changes for recipient peer too, and stops peer's originalsThrough.
  const pendSeq = commit('pre-pending', tx => {
    tx.apply({ rows: [change('organization.role', collector.roleId, { displayName: 'collector-v2' }, 2)] });
  });
  const pendPos = pendSeq + 1;
  db.prepare('UPDATE world_state SET commit_sequence = ? WHERE singleton = 1').run(pendPos);
  const pendMail = {
    messageId: 'pend-msg', conversationId: 'direct-ab', sender: roleAuthor(collector), recipients: [peer],
    memberVersion: 1, scope: 'world', worldId: world.worldId, body: 'pending', commandId: 'cmd-pend', commitSequence: pendPos,
  };
  db.prepare("INSERT INTO current_rows (domain, id, version, value_json, commit_sequence) VALUES (?, ?, 1, ?, ?)")
    .run('conversations.message', 'pend-msg', JSON.stringify(pendMail), pendPos);
  db.prepare("INSERT INTO current_rows (domain, id, version, value_json, commit_sequence) VALUES (?, ?, 1, ?, ?)")
    .run('conversations.delivery', JSON.stringify(['pend-msg', peer.roleId]), JSON.stringify({
      messageId: 'pend-msg', recipient: peer, memberVersion: 1, commitSequence: pendPos, status: 'pending',
    }), pendPos);
  const pendingRecId = originalId({ holder: host, sourceId: 'pend-msg' });
  db.prepare(`INSERT INTO memory_pending_sources (
    pending_id, category, holder_device_id, holder_instance_id, source_id, record_id,
    world_id, scope, scope_id, role_id, conversation_id, message_id, attempt_id,
    created_commit_sequence, created_ordinal, payload_json, error_message
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'pend-1', 'message', host.deviceId, host.instanceId, 'pend-msg', pendingRecId,
    world.worldId, 'world', null, collector.roleId, 'direct-ab', 'pend-msg', null,
    pendPos, 0, JSON.stringify(pendMail), 'simulated fault',
  );

  const whilePending = openRoleActivityRead(reader, { world, roleId: peer.roleId }, { author: roleAuthor(peer) });
  expect(whilePending.committedThrough).toBe(pendPos);
  expect(whilePending.collection.throughSequence).toBe(pendPos - 1);
  expect([...whilePending.roleChangesAfter({ commitSequence: grantSeq, atCommitEnd: true }, pendPos)].map(r => r.roleId))
    .toEqual([peer.roleId]);

  const reconciledSeq = commit('reconcile-pend', tx => {
    const res = applyPendingMemoryReconciliation(db, world, tx, [{
      pendingId: 'pend-1', category: 'message', createdCommitSequence: pendPos, createdOrdinal: 0,
      conversationId: 'direct-ab', roleId: collector.roleId, occurredAtMs: 11_000,
      record: {
        holder: host, sourceId: 'pend-msg', recordId: pendingRecId, kind: 'message',
        scope: 'world', worldId: world.worldId, role: collector, author: roleAuthor(collector),
        commandId: 'cmd-pend', occurredAtMs: 11_000, body: 'pending', conversationId: 'direct-ab',
      },
      relations: [],
      message: {
        messageId: 'pend-msg', authorKind: 'role', authorSubjectId: collector.roleId,
        sender: roleAuthor(collector), recipients: [peer],
        scope: 'world', worldId: world.worldId, commandId: 'cmd-pend', memberVersion: 1,
      },
    }]);
    expect(res.failed).toEqual([]);
  });

  const afterReconcile = openRoleActivityRead(reader, { world, roleId: peer.roleId }, { author: roleAuthor(peer) });
  expect(afterReconcile.collection.throughSequence).toBe(reconciledSeq);
  expect([...afterReconcile.roleChangesAfter({ commitSequence: pendPos, atCommitEnd: true }, reconciledSeq)].map(r => r.roleId))
    .toEqual([peer.roleId]);

  // 4. Reconciling roundSource (writes memory.original only, no memory_entries) atomically records activity_role_changes.
  const pendRsPos = reconciledSeq + 1;
  db.prepare('UPDATE world_state SET commit_sequence = ? WHERE singleton = 1').run(pendRsPos);
  const rsRecId = originalId({ holder: host, sourceId: 'pend-rs' });
  db.prepare(`INSERT INTO memory_pending_sources (
    pending_id, category, holder_device_id, holder_instance_id, source_id, record_id,
    world_id, scope, scope_id, role_id, conversation_id, message_id, attempt_id,
    created_commit_sequence, created_ordinal, payload_json, error_message
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'pend-rs', 'roundSource', host.deviceId, host.instanceId, 'pend-rs', rsRecId,
    world.worldId, 'world', null, null, null, null, rndC.attemptId,
    pendRsPos, 0, '{}', 'simulated fault',
  );
  const worldPendChanges = [...openRoleActivityRead(reader, { world }, ownerViewer)
    .roleChangesAfter({ commitSequence: reconciledSeq, atCommitEnd: true }, pendRsPos)];
  expect(worldPendChanges.map(r => r.roleId).sort()).toEqual(['collector', 'outsider', 'peer', 'sender']);

  const reconciledRsSeq = commit('reconcile-rs', tx => {
    const res = applyPendingMemoryReconciliation(db, world, tx, [{
      pendingId: 'pend-rs', category: 'roundSource', createdCommitSequence: pendRsPos, createdOrdinal: 0,
      attemptId: rndC.attemptId, occurredAtMs: 11_500,
      record: {
        holder: host, sourceId: 'pend-rs', recordId: rsRecId, kind: 'reply',
        scope: 'world', worldId: world.worldId, role: collector, round: rndC, author: ownerAuthor,
        commandId: 'cmd-rs', occurredAtMs: 11_500, body: 'rs',
      },
      relations: [],
    }]);
    expect(res.failed).toEqual([]);
  });
  const rsChanges = [...openRoleActivityRead(reader, { world }, ownerViewer)
    .roleChangesAfter({ commitSequence: pendRsPos, atCommitEnd: true }, reconciledRsSeq)];
  expect(rsChanges.map(r => r.roleId).sort()).toEqual(['collector', 'outsider', 'peer', 'sender']);
}));

it('keeps roleBaseOrdinal immutable across later-commit overwrites and records role changes on organization.world insert', () => withDb(({ reader, commit }) => {
  const roles = ['a', 'b', 'c'];
  commit('init-roles-first', tx => {
    tx.apply({ rows: roles.map(id => change('organization.role', id, { displayName: id })) });
  });
  const worldInsertSeq = commit('insert-world-later', tx => {
    tx.apply({ rows: [change('organization.world', world.worldId, { roleIds: roles })] });
  });
  const gReader = openRoleActivityRead(reader, { world }, ownerViewer);
  expect([...gReader.roleChangesAfter({ commitSequence: worldInsertSeq - 1, atCommitEnd: true }, worldInsertSeq)].map(r => r.roleId))
    .toEqual(roles);

  const s1 = commit('s1-events-and-roles', tx => {
    tx.apply({
      rows: roles.map(id => change('organization.role', id, { displayName: `${id}-s1` }, 2)),
      events: Array.from({ length: 99 }, (_, i) => ev('fixture.tick', role('a'), `t-${String(i).padStart(2, '0')}`)),
    });
  });
  // Overwrite exact same (organization.role, a|b|c) keys in s2 before resuming s1 mid-commit at ordinal 99!
  const s2 = commit('s2-overwrite-roles', tx => {
    tx.apply({ rows: roles.map(id => change('organization.role', id, { displayName: `${id}-s2` }, 3)) });
  });

  const resumed = [...gReader.roleChangesAfter({ commitSequence: s1, ordinal: 99 }, s2)];
  expect(resumed).toEqual([
    { commitSequence: s1, ordinal: 100, roleId: 'b' },
    { commitSequence: s1, ordinal: 101, roleId: 'c' },
    { commitSequence: s2, ordinal: 0, roleId: 'a' },
    { commitSequence: s2, ordinal: 1, roleId: 'b' },
    { commitSequence: s2, ordinal: 2, roleId: 'c' },
  ]);
}));
