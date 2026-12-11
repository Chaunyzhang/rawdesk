import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { fileBlindReply, revealDeliveryRef } from '@rawdesk/command-runtime/collaboration-ports';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { Message, MessageAuthor, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import type { RevealDelivery } from '@rawdesk/contracts/collaboration';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { openRoleActivityRead } from '../../src/role-activity-read.js';
import { canReadMailSource, createSourceAccess, readBlindReply } from '../../src/source-visibility.js';
import { openWorldDatabase, watermark } from '../../src/world-db.js';
import { worldTransactions } from '../../src/writer.js';

const world = { worldId: 'w-perf3', deviceId: 'local', instanceId: 'perf3-inst' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const workspace: WorkspaceRef = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
const role = (roleId: string): RoleAddress => ({ ...world, roleId });
const roleAuthor = (r: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: r.roleId });
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const ownerCaller = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const roleCaller = (r: RoleAddress) => ({ source: host, principal: 'role' as const, subjectId: r.roleId, sourceGeneration: 1 });
const ownerViewer = { author: ownerAuthor, trustedOwner: true };

const change = (domain: string, id: string, value: Record<string, unknown>, version = 1) =>
  ({ ref: { domain, id }, expectedVersion: version - 1, next: { value, version } });

function wire(method: string, commandId: string, params: Record<string, unknown>): WireCommandEnvelope {
  return { protocolMajor: 1, target: world, method, commandId, params };
}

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
  writer: ReturnType<typeof worldTransactions>;
  groups: ReturnType<typeof groupHandlers>;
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
    const dir = mkdtempSync(join(tmpdir(), 'rd-perf3-unit-'));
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
  const current = slot;
  const { db, reader } = current;
  let released = false;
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
        const writer = worldTransactions(db, world, undefined, { now: () => 20_000 });
        const groups = groupHandlers({ trustedOwner: c => c.principal === 'owner', readBlindReply: (v, c, r) => readBlindReply(db, v, c, r), now: () => 20_000 });
        const commit = (id: string, fn: (tx: Parameters<Parameters<typeof writer.commit>[2]>[0]) => void) => {
          const r = writer.commit({ protocolMajor: 1, target: world, method: 'fixture', commandId: id, params: {} }, ownerCaller, tx => {
            fn(tx);
            return { status: 'applied', commandId: id, result: {}, commitSequence: tx.commitSequence };
          });
          expect(r.status).toBe('applied');
          return watermark(db);
        };
        run({ db, reader, writer, groups, commit });
  } finally { release(); }
}

function instrumentReads(db: DatabaseSync) {
  let execCalls = 0;
  let rowsReturned = 0;
  const origPrepare = db.prepare.bind(db);
  const bySql = new Map<string, { calls: number; rows: number }>();
  db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    const wrapAll = stmt.all.bind(stmt);
    const wrapGet = stmt.get.bind(stmt);
    const wrapIter = stmt.iterate.bind(stmt);
    const record = (n: number) => {
      execCalls++;
      rowsReturned += n;
      const cur = bySql.get(sql) ?? { calls: 0, rows: 0 };
      cur.calls++;
      cur.rows += n;
      bySql.set(sql, cur);
    };
    stmt.all = ((...args: unknown[]) => {
      const out = (wrapAll as (...a: unknown[]) => unknown[])(...args);
      record(out.length);
      return out;
    }) as typeof stmt.all;
    stmt.get = ((...args: unknown[]) => {
      const out = (wrapGet as (...a: unknown[]) => unknown)(...args);
      record(out === undefined ? 0 : 1);
      return out;
    }) as typeof stmt.get;
    stmt.iterate = ((...args: unknown[]) => {
      const it = (wrapIter as (...a: unknown[]) => IterableIterator<unknown>)(...args);
      record(0);
      return it;
    }) as typeof stmt.iterate;
    return stmt;
  }) as typeof db.prepare;
  return {
    snapshot() { return { execCalls, rowsReturned, bySql }; },
    restore() { db.prepare = origPrepare; },
  };
}

it('keeps SQLite calls and prefetched row allocations bounded for mapped mails and shares empty canReadRequest closure', () => withDb(({ reader, writer, groups, commit }) => {
  const roleCount = 20;
  const msgCount = 60;
  const roles = Array.from({ length: roleCount }, (_, i) => `r-${String(i).padStart(2, '0')}`);
  const rnd = (id: string) => ({
    role: role(id), attemptId: `att-${id}`, roundId: `rnd-${id}`, sessionId: `s-${id}`, occupancyGeneration: 1,
  });
  const convMembers = [ownerAuthor, roleAuthor(role('r-00')), roleAuthor(role('r-01'))];

  commit('seed-20-roles', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { office: workspace, roleIds: roles }),
        ...roles.map(id => change('organization.role', id, { displayName: id, scope: 'world', worldId: world.worldId })),
        change('conversations.membership', 'conv-0', {
          kind: 'group', members: convMembers,
        }),
        ...roles.flatMap((id, idx) => {
          const mids = Array.from({ length: 10 }, (_, j) => `msg-${(idx * 5 + j) % msgCount}`);
          return [
            change('occupancy.current', id, {
              role: role(id), sessionId: `s-${id}`, occupancyGeneration: 1, attemptId: `att-${id}`, execution: host,
              accountRef: 'acc-1',
            }),
            change('occupancy.attempt', `att-${id}`, { binding: { round: rnd(id), execution: host }, state: 'inRound' }),
            change('execution.vendorRound', `att-${id}`, {
              round: rnd(id), vendorSessionId: `vs-${id}`, vendorConnectionGeneration: 1, vendorRoundId: `vr-${id}`,
            }),
            change('execution.mailIntent', `att-${id}`, {
              round: rnd(id), intentId: `int-${id}`, commandId: `cmd-${id}`, conversationId: `owner/${id}`,
              causeId: 'msg-1', messageIds: mids,
            }),
            change('execution.openInput', `att-${id}`, {
              vendorRequestId: `vr/${id}`,
            }),
          ];
        }),
        change('occupancy.accountStatus', 'acc-1', { state: 'available' }),
        change('execution.finalEvidence', 'msg-1', {
          holder: host, sourceId: 'msg-1', round: rnd('r-00'), activity: { kind: 'intervention' },
        }),
      ],
    });
  });

  // Real conversation writes populate memory_message_map and memory_blind_originals via worldTransactions.
  expect(execute(writer, wire('conversation.open', 'open-b0', {
    conversationId: 'blind-0', collector: roleAuthor(role('r-01')),
    members: [roleAuthor(role('r-00')), roleAuthor(role('r-01')), roleAuthor(role('r-19'))],
  }), ownerCaller, groups['conversation.open']).status).toBe('applied');
  expect(execute(writer, wire('conversation.send', 'br-b0', {
    kind: 'blindReply', conversationId: 'blind-0', replyId: 'rep-0', body: 'revealed-body',
  }), roleCaller(role('r-00')), groups['conversation.send']).status).toBe('received');
  expect(execute(writer, wire('conversation.send', 'rv-b0', {
    kind: 'reveal', conversationId: 'blind-0', replyId: 'rep-0', memberVersion: 1,
    messageId: 'msg-0', recipients: [role('r-19')],
  }), roleCaller(role('r-01')), groups['conversation.send']).status).toBe('applied');

  const recipients = [role('r-01')];
  commit('seed-group-mails', tx => {
    const rows: { ref: { domain: string; id: string }; expectedVersion: number; next: { version: number; value: Record<string, unknown> } }[] = [];
    for (let i = 1; i < msgCount; i++) {
      const sent = sendMessage({
        protocolMajor: 1, method: 'conversation.send', commandId: `cmd-m-${i}`, target: world,
        params: { scope: 'world', worldId: world.worldId, workspace, conversationId: 'conv-0', messageId: `msg-${i}`, body: `msg body ${i}`, recipients },
      }, {
        workspace, roots: [workspace], sender: roleAuthor(role('r-00')), commitSequence: tx.commitSequence,
        hasRole: () => true, closed: () => false, membership: { version: 1, value: { kind: 'group', members: convMembers } },
      });
      rows.push(...sent.changes.rows);
      tx.noteMemoryContext?.(`msg-${i}`, { occurredAtMs: 20_000 });
    }
    tx.apply({ rows });
  });
  expect(execute(writer, wire('conversation.open', 'open-b1', {
    conversationId: 'blind-1', collector: roleAuthor(role('r-02')),
    members: [roleAuthor(role('r-00')), roleAuthor(role('r-01')), roleAuthor(role('r-02'))],
  }), ownerCaller, groups['conversation.open']).status).toBe('applied');
  expect(execute(writer, wire('conversation.send', 'br-b1', {
    kind: 'blindReply', conversationId: 'blind-1', replyId: 'rep-hidden', body: 'secret',
  }), roleCaller(role('r-00')), groups['conversation.send']).status).toBe('received');

  // Remove live envelopes for msg-1..msg-59 via a writer transaction so openRoleActivityRead queries mapped archive rows.
  // Production letterCompletion lives in apps/engine/src/runtime/final-collection.ts (forbidden for @rawdesk/sqlite-store to import)
  // and requires reconciled memory.original rows plus every recipient delivery marked consumed before completing each letter.
  commit('purge-envelopes', tx => {
    const deletes: { ref: { domain: string; id: string }; expectedVersion: number }[] = [];
    for (let i = 1; i < msgCount; i++) {
      deletes.push({ ref: { domain: 'conversations.message', id: `msg-${i}` }, expectedVersion: 1 });
      for (const recipient of recipients) {
        deletes.push({ ref: { domain: 'conversations.delivery', id: JSON.stringify([`msg-${i}`, recipient.roleId]) }, expectedVersion: 1 });
      }
    }
    tx.apply({ deletes });
  });

  const probe = instrumentReads(reader);
  try {
    const act = openRoleActivityRead(reader, { world }, ownerViewer, { staticSnapshot: true });
    const roleIds = act.roleIds();
    const res = act.readRoles(roleIds);
    const { execCalls, rowsReturned, bySql } = probe.snapshot();

    expect(res).toHaveLength(roleCount);
    // Constant SQL query count regardless of 60 mapped messages across 20 roles (no N+1 per-message/per-role queries).
    expect(execCalls).toBeLessThanOrEqual(45);
    // mapBatchForPrefetch returns 1 summary row instead of N full row objects.
    const mapBatchEntry = [...bySql.entries()].find(([sql]) => sql.includes('AS std_json'));
    expect(mapBatchEntry).toBeDefined();
    expect(mapBatchEntry![1].calls).toBe(1);
    expect(mapBatchEntry![1].rows).toBe(1);
    expect(rowsReturned).toBeLessThan(650);

    // Roles without provider requests share the top-level canReadRequest helper (no closure capture of caches).
    const firstFn = res[0]!.originalRequests?.canReadRequest;
    expect(firstFn).toBeTypeOf('function');
    expect(res[0]!.originalRequests?.open?.messageIds).toContain('msg-0');
    for (const entry of res) {
      expect(entry.originalRequests?.canReadRequest).toBe(firstFn);
      expect(entry.originalRequests?.open?.messageIds.length).toBeGreaterThan(0);
    }

    // Revealed msg-0 (in conversations.message for r-19) is visible to r-19, while msg-2 referenced by an unrevealed blindReply is hidden from r-19 and visible to collector r-02.
    expect(execute(writer, wire('conversation.send', 'br-b1-ref', {
      kind: 'blindReply', conversationId: 'blind-1', replyId: 'rep-hidden-ref', body: 'secret-ref',
      sourceRefs: [{ holder: host, sourceId: 'msg-2', recordId: originalId({ holder: host, sourceId: 'msg-2' }) }],
    }), roleCaller(role('r-00')), groups['conversation.send']).status).toBe('received');
    const outsider = { author: roleAuthor(role('r-19')), trustedOwner: false };
    const outsiderRes = openRoleActivityRead(reader, { world, roleId: 'r-00' }, outsider, { staticSnapshot: true }).readRole('r-00');
    expect(outsiderRes.originalRequests?.open?.messageIds).toContain('msg-0');
    expect(outsiderRes.originalRequests?.open?.messageIds).not.toContain('msg-2');
    const collector = { author: roleAuthor(role('r-02')), trustedOwner: false };
    const collectorRes = openRoleActivityRead(reader, { world, roleId: 'r-00' }, collector, { staticSnapshot: true }).readRole('r-00');
    expect(collectorRes.originalRequests?.open?.messageIds).toContain('msg-2');
  } finally {
    probe.restore();
  }
}));

it('matches unprefetched createSourceAccess across mixed holders, blind originals, reveals, >65 reveals fallback, and cross-holder queries', () => withDb(({ reader, writer, groups, commit }) => {
  const secretRole = role('secret');
  const collectorRole = role('collector');
  const otherRole = role('other');
  const remoteHost = { deviceId: 'remote-dev', instanceId: 'remote-inst' };
  const allMembers = [ownerAuthor, roleAuthor(secretRole), roleAuthor(collectorRole), roleAuthor(otherRole)];
  const allRoleTargets = [secretRole, collectorRole, otherRole];

  commit('seed-mixed', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { office: workspace, roleIds: ['secret', 'collector', 'other'] }),
        ...[secretRole, collectorRole, otherRole].map(r => change('organization.role', r.roleId, { displayName: r.roleId, scope: 'world', worldId: world.worldId })),
        change('conversations.membership', 'conv-all', { kind: 'group', members: allMembers }),
        change('approvals.action', 'act-visible', {
          binding: {
            actionId: 'act-visible',
            execution: host,
            originalAction: { holder: host, sourceId: 'm-live' },
            mailbox: { messageId: 'm-live' },
            request: { kind: 'session', connectionId: 'c1', requestId: 'req-1' },
          },
        }),
        change('approvals.action', 'act-hidden', {
          binding: {
            actionId: 'act-hidden',
            execution: host,
            originalAction: { holder: host, sourceId: 'm-blind-src' },
            mailbox: { messageId: 'm-blind-src' },
            request: { kind: 'session', connectionId: 'c1', requestId: 'req-2' },
          },
        }),
        change('execution.finalEvidence', 'm-ev-chain', {
          holder: host, sourceId: 'm-ev-chain', causeId: 'm-blind-src',
        }),
        change('execution.finalEvidence', 'm-ev-remote', {
          holder: remoteHost, sourceId: 'm-ev-remote',
          replyTo: { holder: host, sourceId: 'm-blind-src', recordId: originalId({ holder: host, sourceId: 'm-blind-src' }) },
        }),
      ],
    });
  });

  expect(execute(writer, wire('conversation.open', 'open-c1', {
    conversationId: 'conv-1', members: [roleAuthor(collectorRole), roleAuthor(otherRole)],
  }), ownerCaller, groups['conversation.open']).status).toBe('applied');
  expect(execute(writer, wire('conversation.send', 'send-live', {
    kind: 'post', conversationId: 'conv-1', messageId: 'm-live', body: 'hello live',
  }), roleCaller(collectorRole), groups['conversation.send']).status).toBe('received');

  commit('seed-mixed-mails', tx => {
    const specs = [
      { id: 'm-std' },
      { id: 'm-blind-src' },
      { id: 'm-caused-hide', causeKind: 'action' as const, causeId: 'act-hidden' },
      { id: 'm-caused-ok', causeKind: 'action' as const, causeId: 'act-visible' },
      { id: 'm-ev-chain' },
      { id: 'm-ev-remote' },
    ];
    const rows: { ref: { domain: string; id: string }; expectedVersion: number; next: { version: number; value: Record<string, unknown> } }[] = [];
    for (const spec of specs) {
      const sent = sendMessage({
        protocolMajor: 1, method: 'conversation.send', commandId: `c-${spec.id}`, target: world,
        params: {
          scope: 'world', worldId: world.worldId, workspace, conversationId: 'conv-all',
          messageId: spec.id, body: `body-${spec.id}`, recipients: allRoleTargets,
          ...(spec.causeKind && { causeKind: spec.causeKind, causeId: spec.causeId }),
        },
      }, {
        workspace, roots: [workspace], sender: roleAuthor(secretRole), commitSequence: tx.commitSequence,
        hasRole: () => true, closed: () => false, membership: { version: 1, value: { kind: 'group', members: allMembers } },
      });
      rows.push(...sent.changes.rows);
      tx.noteMemoryContext?.(spec.id, { occurredAtMs: 20_000 });
    }
    tx.apply({ rows });
  });

  expect(execute(writer, wire('conversation.open', 'open-b1', {
    conversationId: 'conv-b1', collector: roleAuthor(collectorRole),
    members: [roleAuthor(secretRole), roleAuthor(collectorRole), roleAuthor(otherRole)],
  }), ownerCaller, groups['conversation.open']).status).toBe('applied');
  expect(execute(writer, wire('conversation.send', 'br-b1', {
    kind: 'blindReply', conversationId: 'conv-b1', replyId: 'r-b1', body: 'blind-secret',
    sourceRefs: [{ holder: host, sourceId: 'm-blind-src', recordId: originalId({ holder: host, sourceId: 'm-blind-src' }) }],
  }), roleCaller(secretRole), groups['conversation.send']).status).toBe('received');
  expect(execute(writer, wire('conversation.send', 'rv-b1', {
    kind: 'reveal', conversationId: 'conv-b1', replyId: 'r-b1', memberVersion: 1,
    messageId: 'm-blind-reveal', recipients: [collectorRole],
  }), roleCaller(collectorRole), groups['conversation.send']).status).toBe('applied');

  const ids = [
    'm-live', 'm-std', 'm-blind-src', 'm-blind-reveal', 'm-caused-hide',
    'm-caused-ok', 'm-ev-chain', 'm-ev-remote', 'm-missing',
  ];
  const blindRef = { holder: host, sourceId: JSON.stringify(['conv-b1', 'r-b1']) };

  const verifyEquivalence = (viewer: { author: MessageAuthor; trustedOwner?: boolean }, checkIds = ids) => {
    const unprefetched = createSourceAccess(reader, world, viewer, { staticSnapshot: true });
    const prefetched = createSourceAccess(reader, world, viewer, { staticSnapshot: true });
    prefetched.withReadBatch(() => prefetched.prefetchMailVisibility(checkIds));

    for (const id of checkIds) {
      expect(prefetched.mailIsVisible(id), `mailIsVisible(${id})`).toBe(unprefetched.mailIsVisible(id));
      expect(prefetched.hasMessage(id), `hasMessage(${id})`).toBe(unprefetched.hasMessage(id));
      expect(prefetched.canReadId(id), `canReadId(${id})`).toBe(unprefetched.canReadId(id));
      expect(prefetched.messageLink(id), `messageLink(${id})`).toEqual(unprefetched.messageLink(id));
      expect(prefetched.canRead({ holder: remoteHost, sourceId: id }), `cross-holder ${id}`).toBe(
        unprefetched.canRead({ holder: remoteHost, sourceId: id }),
      );
    }
    expect(prefetched.canRead(blindRef)).toBe(unprefetched.canRead(blindRef));
  };

  verifyEquivalence(ownerViewer);
  verifyEquivalence({ author: roleAuthor(collectorRole) });
  verifyEquivalence({ author: roleAuthor(otherRole) });

  const otherAccess = createSourceAccess(reader, world, { author: roleAuthor(otherRole) }, { staticSnapshot: true });
  const collectorAccess = createSourceAccess(reader, world, { author: roleAuthor(collectorRole) }, { staticSnapshot: true });
  expect(otherAccess.mailIsVisible('m-caused-hide')).toBe(false);
  expect(otherAccess.mailIsVisible('m-blind-reveal')).toBe(false);
  expect(otherAccess.mailIsVisible('m-caused-ok')).toBe(true);
  expect(otherAccess.mailIsVisible('m-ev-chain')).toBe(false);
  expect(otherAccess.canRead({ holder: remoteHost, sourceId: 'm-ev-remote' })).toBe(false);
  expect(collectorAccess.mailIsVisible('m-caused-hide')).toBe(true);
  expect(collectorAccess.mailIsVisible('m-blind-reveal')).toBe(true);

  // Also test >65 reveals fallback path via batched real blind replies and reveals.
  const revMembers = [roleAuthor(secretRole), roleAuthor(collectorRole), roleAuthor(otherRole)];
  expect(execute(writer, wire('conversation.open', 'open-crev', {
    conversationId: 'conv-rev', collector: roleAuthor(collectorRole), members: revMembers,
  }), ownerCaller, groups['conversation.open']).status).toBe('applied');
  commit('seed-66-blind', tx => {
    const rows: { ref: { domain: string; id: string }; expectedVersion?: number; next: { version: number; value: Record<string, unknown> } }[] = [];
    for (let k = 0; k < 66; k++) {
      const res = fileBlindReply(tx, {
        kind: 'blindReply', conversationId: 'conv-rev', replyId: `rep-${k}`, body: `rev-body-${k}`,
      }, roleAuthor(secretRole), `cmd-br-${k}`, 20_000);
      expect(res.status).toBe('received');
      if ('changes' in res && res.changes.rows) rows.push(...res.changes.rows);
    }
    tx.apply({ rows });
  });
  commit('seed-66-reveals', tx => {
    const rows: { ref: { domain: string; id: string }; expectedVersion: number; next: { version: number; value: Record<string, unknown> } }[] = [];
    for (let k = 0; k < 66; k++) {
      const sent = sendMessage({
        protocolMajor: 1, method: 'conversation.send', commandId: `cmd-rev-${k}`, target: world,
        params: {
          scope: 'world', worldId: world.worldId, workspace, conversationId: 'conv-rev',
          messageId: `rev-${k}`, body: `rev-body-${k}`, recipients: [otherRole],
        },
      }, {
        workspace, roots: [workspace], sender: roleAuthor(secretRole), commitSequence: tx.commitSequence,
        hasRole: () => true, closed: () => false, membership: { version: 1, value: { kind: 'blind', collector: roleAuthor(collectorRole), members: revMembers } },
      });
      rows.push(...sent.changes.rows);
      tx.noteMemoryContext?.(`rev-${k}`, { occurredAtMs: 20_000 });
      const rv: RevealDelivery = {
        conversationId: 'conv-rev', replyId: `rep-${k}`, memberVersion: 1,
        receipt: { commandId: `cmd-rev-${k}`, commitSequence: tx.commitSequence },
        mail: { conversationId: 'conv-rev', messageId: `rev-${k}`, role: otherRole },
      };
      rows.push({ ref: revealDeliveryRef('conv-rev', `rep-${k}`, 1, otherRole), expectedVersion: 0, next: { version: 1, value: rv } });
    }
    tx.apply({ rows });
  });
  verifyEquivalence({ author: roleAuthor(otherRole) }, [...ids, 'rev-0', 'rev-65']);
}));

it('invalidates static=false source caches on write, handles duplicate roleIds, and drops mismatched mailIntent rounds', () => withDb(({ reader, commit }) => {
  const rndA = { role: role('a'), attemptId: 'att-a', roundId: 'rnd-1', sessionId: 's-a', occupancyGeneration: 1 };
  commit('init-a', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { roleIds: ['a', 'b'] }),
        change('organization.role', 'a', { displayName: 'A' }),
        change('organization.role', 'b', { displayName: 'B' }),
        change('occupancy.current', 'a', { role: role('a'), sessionId: 's-a', occupancyGeneration: 1, attemptId: 'att-a', execution: host }),
        change('occupancy.attempt', 'att-a', { binding: { round: rndA, execution: host }, state: 'inRound' }),
        change('execution.mailIntent', 'att-a', {
          round: { ...rndA, roundId: 'rnd-STALE' },
          intentId: 'int-a', commandId: 'cmd-a', conversationId: 'owner/a', causeId: 'msg-x', messageIds: ['msg-x'],
        }),
      ],
    });
  });

  const liveReader = openRoleActivityRead(reader, { world }, ownerViewer);
  expect(liveReader.mailIsVisible('msg-new')).toBe(false);
  const dupRoles = liveReader.readRoles(['a', 'a', 'b']);
  expect(dupRoles).toHaveLength(3);
  expect(dupRoles[0]).toBe(dupRoles[1]);
  expect(dupRoles[0]!.originalRequests?.open).toBeUndefined();

  commit('add-msg-new', tx => {
    tx.apply({
      rows: [
        change('conversations.message', 'msg-new', {
          messageId: 'msg-new', conversationId: 'owner/a', sender: ownerAuthor, recipients: [role('a')],
          memberVersion: 1, scope: 'world', worldId: world.worldId, body: 'after write',
          commandId: 'cmd-n', commitSequence: tx.commitSequence,
        } satisfies Message),
      ],
    });
  });
  expect(liveReader.mailIsVisible('msg-new')).toBe(true);
}));

it('falls back to evidence.holder as a whole when toolResult holder has only deviceId', () => withDb(({ db, reader, writer, groups, commit }) => {
  const secretRole = role('secret');
  const collectorRole = role('collector');
  const outsiderRole = role('outsider');

  commit('init-partial', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { office: workspace, roleIds: ['secret', 'collector', 'outsider'] }),
        ...[secretRole, collectorRole, outsiderRole].map(r => change('organization.role', r.roleId, { displayName: r.roleId, scope: 'world', worldId: world.worldId })),
        change('execution.finalEvidence', 'blind-src-1', {
          holder: host, sourceId: 'blind-src-1',
          round: { role: secretRole, attemptId: 'att-s', roundId: 'rnd-s', sessionId: 's-s', occupancyGeneration: 1 },
          activity: { kind: 'intervention' },
        }),
      ],
    });
  });
  expect(execute(writer, wire('conversation.open', 'open-partial', {
    conversationId: 'c-partial', collector: roleAuthor(collectorRole),
    members: [roleAuthor(secretRole), roleAuthor(collectorRole), roleAuthor(outsiderRole)],
  }), ownerCaller, groups['conversation.open']).status).toBe('applied');
  expect(execute(writer, wire('conversation.send', 'br-partial', {
    kind: 'blindReply', conversationId: 'c-partial', replyId: 'r-partial', body: 'secret',
    sourceRefs: [{ holder: host, sourceId: 'blind-src-1', recordId: originalId({ holder: host, sourceId: 'blind-src-1' }) }],
  }), roleCaller(secretRole), groups['conversation.send']).status).toBe('received');

  const partialHolderEvidence = {
    holder: host,
    sourceId: 'ev-tool-partial',
    activity: { kind: 'toolResult' as const, toolCallId: 'tc-partial' },
    body: JSON.stringify({ holder: { deviceId: 'other-dev' }, sourceId: 'blind-src-1' }),
  };
  const completeHolderEvidence = {
    ...partialHolderEvidence,
    sourceId: 'ev-tool-complete',
    body: JSON.stringify({ holder: { deviceId: 'other-dev', instanceId: 'other-inst' }, sourceId: 'blind-src-1' }),
  };

  expect(canReadMailSource(reader, { author: roleAuthor(outsiderRole) }, partialHolderEvidence)).toBe(false);
  expect(canReadMailSource(reader, { author: roleAuthor(collectorRole) }, partialHolderEvidence)).toBe(true);
  expect(canReadMailSource(reader, { author: roleAuthor(outsiderRole) }, completeHolderEvidence)).toBe(true);
}));
