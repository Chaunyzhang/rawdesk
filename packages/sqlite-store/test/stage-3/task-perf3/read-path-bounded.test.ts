import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { Message, MessageAuthor, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import { openRoleActivityRead } from '../../../src/role-activity-read.js';
import { canReadMailSource, readBlindReply } from '../../../src/source-visibility.js';
import { openWorldDatabase, watermark } from '../../../src/world-db.js';
import { worldTransactions } from '../../../src/writer.js';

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

function withDb(run: (ctx: {
  db: DatabaseSync;
  reader: DatabaseSync;
  writer: ReturnType<typeof worldTransactions>;
  groups: ReturnType<typeof groupHandlers>;
  commit: (id: string, fn: (tx: Parameters<Parameters<ReturnType<typeof worldTransactions>['commit']>[2]>[0]) => void) => number;
}) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'rd-perf3-unit-'));
  try {
    const dbPath = join(dir, 'world.sqlite');
    const db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
    try {
      const reader = new DatabaseSync(dbPath, { readOnly: true });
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
      } finally { reader.close(); }
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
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

it('keeps SQLite calls and prefetched row allocations bounded for mapped mails and shares empty canReadRequest closure', () => withDb(({ db, reader, writer, groups, commit }) => {
  const roleCount = 60;
  const msgCount = 120;
  const roles = Array.from({ length: roleCount }, (_, i) => `r-${String(i).padStart(2, '0')}`);
  const rnd = (id: string) => ({
    role: role(id), attemptId: `att-${id}`, roundId: `rnd-${id}`, sessionId: `s-${id}`, occupancyGeneration: 1,
  });

  commit('seed-60-roles', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { office: workspace, roleIds: roles }),
        ...roles.map(id => change('organization.role', id, { displayName: id, scope: 'world', worldId: world.worldId })),
        change('conversations.membership', 'conv-0', {
          kind: 'group', members: [ownerAuthor, ...roles.map(r => roleAuthor(role(r)))],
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
    members: [roleAuthor(role('r-00')), roleAuthor(role('r-01')), roleAuthor(role('r-59'))],
  }), ownerCaller, groups['conversation.open']).status).toBe('applied');
  expect(execute(writer, wire('conversation.send', 'br-b0', {
    kind: 'blindReply', conversationId: 'blind-0', replyId: 'rep-0', body: 'revealed-body',
  }), roleCaller(role('r-00')), groups['conversation.send']).status).toBe('received');
  expect(execute(writer, wire('conversation.send', 'rv-b0', {
    kind: 'reveal', conversationId: 'blind-0', replyId: 'rep-0', memberVersion: 1,
    messageId: 'msg-0', recipients: [role('r-59')],
  }), roleCaller(role('r-01')), groups['conversation.send']).status).toBe('applied');

  for (let i = 1; i < msgCount; i++) {
    expect(execute(writer, wire('conversation.send', `cmd-m-${i}`, {
      kind: 'post', conversationId: 'conv-0', messageId: `msg-${i}`, body: `msg body ${i}`,
    }), roleCaller(role('r-00')), groups['conversation.send']).status).toBe('received');
  }
  expect(execute(writer, wire('conversation.open', 'open-b1', {
    conversationId: 'blind-1', collector: roleAuthor(role('r-02')),
    members: [roleAuthor(role('r-00')), roleAuthor(role('r-01')), roleAuthor(role('r-02'))],
  }), ownerCaller, groups['conversation.open']).status).toBe('applied');
  expect(execute(writer, wire('conversation.send', 'br-b1', {
    kind: 'blindReply', conversationId: 'blind-1', replyId: 'rep-hidden', body: 'secret',
  }), roleCaller(role('r-00')), groups['conversation.send']).status).toBe('received');

  // Remove live envelopes for msg-1..msg-119 so openRoleActivityRead queries mapped archive rows.
  db.exec("DELETE FROM current_rows WHERE domain IN ('conversations.message','conversations.delivery') AND id LIKE 'msg-%' AND id <> 'msg-0'");

  const probe = instrumentReads(reader);
  try {
    const act = openRoleActivityRead(reader, { world }, ownerViewer, { staticSnapshot: true });
    const roleIds = act.roleIds();
    const res = act.readRoles(roleIds);
    const { execCalls, rowsReturned, bySql } = probe.snapshot();

    expect(res).toHaveLength(roleCount);
    // Constant SQL query count regardless of 120 mapped messages (no N+1 per-message queries).
    expect(execCalls).toBeLessThanOrEqual(45);
    // mapBatchForPrefetch returns 1 summary row instead of 119 full row objects.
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

    // Revealed msg-0 (in conversations.message for r-59) is visible to r-59, while msg-2 referenced by an unrevealed blindReply is hidden from r-59 and visible to collector r-02.
    expect(execute(writer, wire('conversation.send', 'br-b1-ref', {
      kind: 'blindReply', conversationId: 'blind-1', replyId: 'rep-hidden-ref', body: 'secret-ref',
      sourceRefs: [{ holder: host, sourceId: 'msg-2', recordId: originalId({ holder: host, sourceId: 'msg-2' }) }],
    }), roleCaller(role('r-00')), groups['conversation.send']).status).toBe('received');
    const outsider = { author: roleAuthor(role('r-59')), trustedOwner: false };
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
