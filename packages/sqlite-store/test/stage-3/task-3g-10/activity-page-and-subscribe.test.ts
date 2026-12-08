import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { ExclusivePosition, Message, MessageAuthor, RecipientReceipt, RoleAddress } from '@rawdesk/contracts/base';
import { openRoleActivityRead } from '../../../src/role-activity-read.js';
import { openWorldDatabase, watermark } from '../../../src/world-db.js';
import { applyPendingMemoryReconciliation, worldTransactions } from '../../../src/writer.js';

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

function withDb(run: (ctx: {
  db: DatabaseSync;
  reader: DatabaseSync;
  commit: (id: string, fn: (tx: Parameters<Parameters<ReturnType<typeof worldTransactions>['commit']>[2]>[0]) => void) => number;
}) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g10-unit-'));
  try {
    const dbPath = join(dir, 'world.sqlite');
    const db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
    try {
      const reader = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const writer = worldTransactions(db, world, undefined, { now: () => 10_000 });
        const caller = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
        const commit = (id: string, fn: Parameters<typeof writer.commit>[2]) => {
          const r = writer.commit({ protocolMajor: 1, target: world, method: 'fixture', commandId: id, params: {} }, caller, tx => {
            fn(tx);
            return { status: 'applied', commandId: id, result: {}, commitSequence: tx.commitSequence };
          });
          expect(r.status).toBe('applied');
          return watermark(db);
        };
        run({
          db,
          reader,
          commit: (id, fn) => commit(id, tx => { fn(tx); return { status: 'applied', commandId: id, result: {}, commitSequence: tx.commitSequence }; }),
        });
      } finally { reader.close(); }
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

it('uses SQLite indexes without full table scans and keeps readRoles query count constant across role counts', () => withDb(({ db, reader, commit }) => {
  const roles = Array.from({ length: 20 }, (_, i) => `r-${String(i).padStart(2, '0')}`);
  commit('init-20-roles', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { roleIds: roles }),
        ...roles.map(id => change('organization.role', id, { displayName: id })),
        ...roles.map((id, i) => change('wakeups.wait', `w-${id}`, {
          waitId: `w-${id}`, role: role(id), kind: 'timer', status: 'pending',
          round: { role: role(id), attemptId: `att-${id}`, roundId: `rnd-${id}`, sessionId: `s-${id}`, occupancyGeneration: 1 },
          seenThrough: i, nextDueAtMs: 50_000 + i,
        })),
        ...roles.map(id => change('occupancy.current', id, {
          role: role(id), sessionId: `s-${id}`, occupancyGeneration: 1, attemptId: `att-${id}`, execution: host,
        })),
        ...roles.map(id => change('occupancy.attempt', `att-${id}`, {
          binding: { round: { role: role(id), attemptId: `att-${id}`, roundId: `rnd-${id}`, sessionId: `s-${id}`, occupancyGeneration: 1 }, execution: host },
          state: 'inRound',
        })),
      ],
      events: roles.map(id => ev('fixture.roleEv', role(id), `ev-${id}`)),
    });
  });

  // EXPLAIN QUERY PLAN checks for index-backed single-role / global event & role-change scans and partial current_rows indexes.
  const plans = [
    reader.prepare(`EXPLAIN QUERY PLAN
      SELECT e.event_json, are.ordinal FROM activity_role_events are
      JOIN activity_events ae USING (event_id) JOIN events e USING (event_id)
      WHERE are.role_id = ? AND are.commit_sequence > ? AND are.commit_sequence <= ?
      ORDER BY are.commit_sequence DESC, are.ordinal DESC, are.event_id DESC`).all('r-00', 0, 10),
    reader.prepare(`EXPLAIN QUERY PLAN
      SELECT e.event_json, ae.ordinal FROM activity_events ae JOIN events e USING (event_id)
      WHERE ae.commit_sequence > ? AND ae.commit_sequence <= ?
      ORDER BY ae.commit_sequence DESC, ae.ordinal DESC, ae.event_id DESC`).all(0, 10),
    reader.prepare(`EXPLAIN QUERY PLAN
      SELECT commit_sequence, role_id FROM activity_role_changes
      WHERE role_id = ? AND commit_sequence >= ? AND commit_sequence <= ?
      ORDER BY commit_sequence ASC`).all('r-00', 0, 10),
    reader.prepare(`EXPLAIN QUERY PLAN
      SELECT value_json ->> '$.role.roleId' AS rid, value_json FROM current_rows
      WHERE domain='wakeups.wait' AND value_json ->> '$.status'='pending'
        AND value_json ->> '$.role.roleId' IN (SELECT value FROM json_each(?)) ORDER BY commit_sequence,id`).all(JSON.stringify(roles)),
  ];
  for (const rows of plans) {
    const details = rows.map(r => String((r as { detail: unknown }).detail)).join(' | ');
    expect(details).toContain('SEARCH');
    expect(details).not.toContain('SCAN events');
    expect(details).not.toContain('SCAN current_rows');
  }

  // Constant SQL statement count & execution count whether 1 role or all 20 roles are loaded.
  const countQueries = (ids: string[]) => {
    const dbPath = db.location()!;
    const freshReader = new DatabaseSync(dbPath, { readOnly: true });
    let prepared = 0;
    let executed = 0;
    const origPrepare = freshReader.prepare.bind(freshReader);
    freshReader.prepare = ((sql: string) => {
      prepared++;
      const stmt = origPrepare(sql);
      const wrap = <T extends (...args: never[]) => unknown>(fn: T) => ((...args: Parameters<T>) => {
        executed++;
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
      return { prepared, executed };
    } finally {
      freshReader.close();
    }
  };
  const for1 = countQueries([roles[0]!]);
  const for20 = countQueries(roles);
  expect(for20).toEqual(for1);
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
  commit('init', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { roleIds: ['collector', 'sender', 'peer', 'outsider'] }),
        ...[collector, sender, peer, outsider].map(r => change('organization.role', r.roleId, { displayName: r.roleId })),
        change('conversations.membership', 'direct-ab', {
          kind: 'group', members: [roleAuthor(sender), roleAuthor(peer)], memberVersion: 1,
        }),
      ],
    });
  });

  // 1. Committed direct mail + zero-recipient notice + blind reply.
  const mailMsg: Message = {
    messageId: 'msg-del', sender: roleAuthor(sender), conversationId: 'direct-ab', recipients: [peer],
    memberVersion: 1, scope: 'world', worldId: world.worldId, body: 'deleted after collection',
    commandId: 'cmd-mail-del', commitSequence: 2,
  };
  const noticeMsg: Message = {
    messageId: 'msg-notice', sender: roleAuthor(collector), conversationId: 'owner/collector', recipients: [],
    memberVersion: 1, scope: 'world', worldId: world.worldId, body: 'zero recipient approval notice',
    commandId: 'cmd-notice', causeKind: 'action', causeId: 'act-1', commitSequence: 2,
  };
  const deliveryReceipt: RecipientReceipt = { messageId: 'msg-del', recipient: peer, memberVersion: 1, commitSequence: 2, status: 'pending' };

  const sMail = commit('mail-and-notice', tx => {
    tx.apply({
      rows: [
        change('approvals.action', 'act-1', {
          binding: {
            actionId: 'act-1',
            execution: host,
            request: { kind: 'session', connectionId: 'c1', requestId: 'r1' },
            mailbox: { role: collector, conversationId: 'owner/collector', messageId: noticeMsg.messageId },
            originalAction: {
              holder: host,
              sourceId: 'src-act',
              round: { role: collector, attemptId: 'att-c', roundId: 'r-c', sessionId: 's-c', occupancyGeneration: 1 },
              sourceRef: 'src-act',
            },
          },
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
        change('conversations.message', noticeMsg.messageId, noticeMsg),
      ],
      events: [
        ev('conversation.sent', sender, 'ev-mail', { messageId: mailMsg.messageId }),
        ev('conversation.sent', collector, 'ev-notice', { messageId: noticeMsg.messageId }, 'act-1'),
      ],
    });
  });

  // Delete mail rows directly to simulate archival deletion while memory_message_map + memory.original persist.
  db.exec(`DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery') AND id LIKE '%msg-del%'`);
  db.exec(`DELETE FROM current_rows WHERE domain = 'conversations.message' AND id = 'msg-notice'`);

  const peerAfterDelete = openRoleActivityRead(reader, { world, roleId: peer.roleId }, { author: roleAuthor(peer) });
  expect([...peerAfterDelete.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, sMail)].map(e => ({
    eventId: e.eventId,
    sourceId: (e.data.source as { sourceId?: string } | undefined)?.sourceId,
  }))).toEqual([{ eventId: 'ev-mail', sourceId: 'msg-del' }]);

  const collectorAfterDelete = openRoleActivityRead(reader, { world, roleId: collector.roleId }, { author: roleAuthor(collector) });
  expect([...collectorAfterDelete.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, sMail)].map(e => e.eventId))
    .toEqual(['ev-notice']);

  // Outsider sees neither outsider-role-filtered events nor global blind-source action event 'ev-notice'.
  const outsiderScoped = openRoleActivityRead(reader, { world, roleId: outsider.roleId }, { author: roleAuthor(outsider) });
  expect([...outsiderScoped.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, sMail)]).toEqual([]);
  const outsiderGlobal = openRoleActivityRead(reader, { world }, { author: roleAuthor(outsider) });
  expect([...outsiderGlobal.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, sMail)].map(e => e.eventId))
    .toEqual(['ev-mail']);

  // 2. Pending source stops originalsThrough at P - 1 for visible viewer and triggers roleChange on reconciliation.
  const pendSeq = commit('pre-pending', tx => {
    tx.apply({ rows: [change('organization.role', collector.roleId, { displayName: 'collector-v2' }, 2)] });
  });
  const pendPos = pendSeq + 1;
  db.prepare('UPDATE world_state SET commit_sequence = ? WHERE singleton = 1').run(pendPos);
  const pendingRecId = originalId({ holder: host, sourceId: 'pend-msg' });
  db.prepare(`INSERT INTO memory_pending_sources (
    pending_id, category, holder_device_id, holder_instance_id, source_id, record_id,
    world_id, scope, scope_id, role_id, conversation_id, message_id, attempt_id,
    created_commit_sequence, created_ordinal, payload_json, error_message
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'pend-1', 'message', host.deviceId, host.instanceId, 'pend-msg', pendingRecId,
    world.worldId, 'world', null, collector.roleId, 'owner/collector', 'pend-msg', null,
    pendPos, 0, JSON.stringify({
      messageId: 'pend-msg', conversationId: 'owner/collector', sender: ownerAuthor, recipients: [collector],
      memberVersion: 1, scope: 'world', worldId: world.worldId, body: 'pending', commandId: 'cmd-pend', commitSequence: pendPos,
    }), 'simulated fault',
  );

  const whilePending = openRoleActivityRead(reader, { world, roleId: collector.roleId }, ownerViewer);
  expect(whilePending.committedThrough).toBe(pendPos);
  expect(whilePending.collection.throughSequence).toBe(pendPos - 1);
  expect([...whilePending.roleChangesAfter({ commitSequence: sMail, atCommitEnd: true }, pendPos)].map(r => r.commitSequence))
    .toEqual([pendSeq, pendPos]);

  const reconciledSeq = commit('reconcile-pend', tx => {
    const res = applyPendingMemoryReconciliation(db, world, tx, [{
      pendingId: 'pend-1', category: 'message', createdCommitSequence: pendPos, createdOrdinal: 0,
      conversationId: 'owner/collector', roleId: collector.roleId, occurredAtMs: 11_000,
      record: {
        holder: host, sourceId: 'pend-msg', recordId: pendingRecId, kind: 'message',
        scope: 'world', worldId: world.worldId, role: collector, author: ownerAuthor,
        commandId: 'cmd-pend', occurredAtMs: 11_000, body: 'pending', conversationId: 'owner/collector',
      },
      relations: [],
      message: {
        messageId: 'pend-msg', authorKind: 'owner', authorSubjectId: 'owner',
        scope: 'world', worldId: world.worldId, commandId: 'cmd-pend', memberVersion: 1,
      },
    }]);
    expect(res.failed).toEqual([]);
  });

  const afterReconcile = openRoleActivityRead(reader, { world, roleId: collector.roleId }, ownerViewer);
  expect(afterReconcile.collection.throughSequence).toBe(reconciledSeq);
  expect([...afterReconcile.roleChangesAfter({ commitSequence: pendPos, atCommitEnd: true }, reconciledSeq)].map(r => r.roleId))
    .toEqual([collector.roleId]);
}));
