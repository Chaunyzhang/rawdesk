import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { Message, MessageAuthor, RoleAddress } from '@rawdesk/contracts/base';
import { openRoleActivityRead } from '../../../src/role-activity-read.js';
import { canReadMailSource, createSourceAccess } from '../../../src/source-visibility.js';
import { openWorldDatabase, watermark } from '../../../src/world-db.js';
import { worldTransactions } from '../../../src/writer.js';

const world = { worldId: 'w-perf3', deviceId: 'local', instanceId: 'perf3-inst' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const role = (roleId: string): RoleAddress => ({ ...world, roleId });
const roleAuthor = (r: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: r.roleId });
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const ownerViewer = { author: ownerAuthor, trustedOwner: true };

const change = (domain: string, id: string, value: Record<string, unknown>, version = 1) =>
  ({ ref: { domain, id }, expectedVersion: version - 1, next: { value, version } });

function withDb(run: (ctx: {
  db: DatabaseSync;
  reader: DatabaseSync;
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
        const caller = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
        const commit = (id: string, fn: (tx: Parameters<Parameters<typeof writer.commit>[2]>[0]) => void) => {
          const r = writer.commit({ protocolMajor: 1, target: world, method: 'fixture', commandId: id, params: {} }, caller, tx => {
            fn(tx);
            return { status: 'applied', commandId: id, result: {}, commitSequence: tx.commitSequence };
          });
          expect(r.status).toBe('applied');
          return watermark(db);
        };
        run({ db, reader, commit });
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

function seedBlind(
  db: DatabaseSync,
  convId: string,
  replyId: string,
  recordId: string,
  holder: typeof host,
  author: MessageAuthor,
  collector: MessageAuthor,
  body = 'secret',
) {
  db.prepare(`INSERT INTO memory_blind_originals(
    conversation_id, reply_id, record_id, holder_device_id, holder_instance_id, world_id, scope, scope_id,
    member_version, author_json, collector_json, body, source_refs_json, command_id, occurred_at_ms,
    created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal
  ) VALUES (?, ?, ?, ?, ?, ?, 'world', NULL, 1, ?, ?, ?, '[]', 'cmd-b', 20000, 1, 1, 1, 1)`).run(
    convId, replyId, recordId, holder.deviceId, holder.instanceId, world.worldId,
    JSON.stringify(author), JSON.stringify(collector), body,
  );
}

it('keeps SQLite calls and prefetched row allocations bounded for mapped mails and shares empty canReadRequest closure', () => withDb(({ db, reader, commit }) => {
  const roleCount = 60;
  const msgCount = 300;
  const roles = Array.from({ length: roleCount }, (_, i) => `r-${String(i).padStart(2, '0')}`);
  const rnd = (id: string) => ({
    role: role(id), attemptId: `att-${id}`, roundId: `rnd-${id}`, sessionId: `s-${id}`, occupancyGeneration: 1,
  });

  seedBlind(db, 'blind-0', 'rep-0', originalId({ holder: host, sourceId: JSON.stringify(['blind-0', 'rep-0']) }), host,
    roleAuthor(role('r-00')), roleAuthor(role('r-01')), 'revealed-body');

  commit('seed-60-roles', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { roleIds: roles }),
        ...roles.map(id => change('organization.role', id, { displayName: id })),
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
        // Seed 1 valid revealDelivery + 1 finalEvidence so all visibility flags stay active like production.
        change('conversations.membershipVersion', JSON.stringify(['blind-0', 1]), {
          conversationId: 'blind-0', memberVersion: 1,
          members: [roleAuthor(role('r-00')), roleAuthor(role('r-01')), roleAuthor(role('r-59'))],
        }),
        change('conversations.message', 'msg-0', {
          messageId: 'msg-0', conversationId: 'blind-0', sender: roleAuthor(role('r-00')),
          recipients: [role('r-59')], memberVersion: 1, scope: 'world', worldId: world.worldId,
          body: 'revealed-body', commandId: 'seed-60-roles', commitSequence: tx.commitSequence,
        } satisfies Message),
        change('conversations.delivery', JSON.stringify(['msg-0', 'r-59']), {
          messageId: 'msg-0', recipient: role('r-59'), memberVersion: 1,
          commitSequence: tx.commitSequence, status: 'pending',
        }),
        change('conversations.revealDelivery', JSON.stringify(['blind-0', 'rep-0', 1, 'r-59']), {
          mail: { role: role('r-59'), conversationId: 'blind-0', messageId: 'msg-0' },
          replyId: 'rep-0', conversationId: 'blind-0', memberVersion: 1,
          receipt: { commandId: 'seed-60-roles', commitSequence: tx.commitSequence },
        }),
        change('execution.finalEvidence', 'msg-1', {
          holder: host, sourceId: 'msg-1', round: rnd('r-00'), activity: { kind: 'intervention' },
        }),
      ],
    });
  });

  // Populate memory_message_map for msg-1..msg-299 and a hidden blind original at msg-2.
  const insertMap = db.prepare(`INSERT INTO memory_message_map(
    message_id, record_id, holder_device_id, holder_instance_id, source_id, conversation_id,
    sender_json, recipients_json, author_kind, author_subject_id, role_id, scope, scope_id,
    world_id, occurred_at_ms, command_id, member_version, cause_kind, cause_id, commit_sequence, ordinal
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'role', 'r-00', NULL, 'world', NULL, ?, 20000, 'cmd', 1, NULL, NULL, 1, ?)`);
  for (let i = 1; i < msgCount; i++) {
    const mid = `msg-${i}`;
    insertMap.run(
      mid, originalId({ holder: host, sourceId: mid }), host.deviceId, host.instanceId, mid, 'conv-0',
      JSON.stringify(roleAuthor(role('r-00'))), JSON.stringify([role('r-00')]), world.worldId, i,
    );
  }
  seedBlind(db, 'blind-1', 'rep-hidden', originalId({ holder: host, sourceId: 'msg-2' }), host,
    roleAuthor(role('r-01')), roleAuthor(role('r-02')));

  const probe = instrumentReads(reader);
  try {
    const act = openRoleActivityRead(reader, { world }, ownerViewer, { staticSnapshot: true });
    const roleIds = act.roleIds();
    const res = act.readRoles(roleIds);
    const { execCalls, rowsReturned, bySql } = probe.snapshot();

    expect(res).toHaveLength(roleCount);
    // Constant SQL query count regardless of 300 messages (no N+1 per-message queries).
    expect(execCalls).toBeLessThanOrEqual(45);
    // mapBatchForPrefetch returns 1 summary row instead of 299 full row objects.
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

    // Revealed msg-0 (in conversations.message for r-59) is visible to r-59, while unrevealed msg-2 is hidden from r-59 and visible to collector r-02.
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

it('matches unprefetched createSourceAccess across mixed holders, blind originals, reveals, >65 reveals fallback, and cross-holder queries', () => withDb(({ db, reader, commit }) => {
  const secretRole = role('secret');
  const collectorRole = role('collector');
  const otherRole = role('other');
  const remoteHost = { deviceId: 'remote-dev', instanceId: 'remote-inst' };

  commit('seed-mixed', tx => {
    tx.apply({
      rows: [
        change('organization.world', world.worldId, { roleIds: ['secret', 'collector', 'other'] }),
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
            originalAction: { holder: host, sourceId: 'm-blind-orig' },
            mailbox: { messageId: 'm-blind-orig' },
            request: { kind: 'session', connectionId: 'c1', requestId: 'req-2' },
          },
        }),
        change('conversations.message', 'm-live', {
          messageId: 'm-live', conversationId: 'conv-1', sender: roleAuthor(collectorRole),
          recipients: [collectorRole, otherRole], memberVersion: 1, scope: 'world', worldId: world.worldId,
          body: 'hello live', commandId: 'c-1', commitSequence: tx.commitSequence,
        } satisfies Message),
        change('execution.finalEvidence', 'm-ev-chain', {
          holder: host, sourceId: 'm-ev-chain',
          causeId: 'm-blind-orig',
        }),
      ],
    });
  });

  const insertMap = db.prepare(`INSERT INTO memory_message_map(
    message_id, record_id, holder_device_id, holder_instance_id, source_id, conversation_id,
    sender_json, recipients_json, author_kind, author_subject_id, role_id, scope, scope_id,
    world_id, occurred_at_ms, command_id, member_version, cause_kind, cause_id, commit_sequence, ordinal
  ) VALUES (?, ?, ?, ?, ?, 'conv-1', ?, '[]', 'role', 'secret', NULL, 'world', NULL, ?, 20000, 'cmd', 1, ?, ?, 1, ?)`);
  insertMap.run('m-std', originalId({ holder: host, sourceId: 'm-std' }), host.deviceId, host.instanceId, 'm-std', JSON.stringify(ownerAuthor), world.worldId, null, null, 1);
  insertMap.run('m-remote', originalId({ holder: remoteHost, sourceId: 'm-remote' }), remoteHost.deviceId, remoteHost.instanceId, 'm-remote', JSON.stringify(ownerAuthor), world.worldId, null, null, 2);
  insertMap.run('m-alias', originalId({ holder: host, sourceId: 'orig-alias' }), host.deviceId, host.instanceId, 'orig-alias', JSON.stringify(ownerAuthor), world.worldId, null, null, 3);
  insertMap.run('m-diff-sender', originalId({ holder: host, sourceId: 'm-diff-sender' }), host.deviceId, host.instanceId, 'm-diff-sender',
    JSON.stringify({ ...remoteHost, worldId: world.worldId, kind: 'role', subjectId: 'secret' }), world.worldId, null, null, 4);
  insertMap.run('m-caused-hide', originalId({ holder: host, sourceId: 'm-caused-hide' }), host.deviceId, host.instanceId, 'm-caused-hide', JSON.stringify(ownerAuthor), world.worldId, 'action', 'act-hidden', 5);
  insertMap.run('m-caused-ok', originalId({ holder: host, sourceId: 'm-caused-ok' }), host.deviceId, host.instanceId, 'm-caused-ok', JSON.stringify(ownerAuthor), world.worldId, 'action', 'act-visible', 6);
  insertMap.run('m-ev-chain', originalId({ holder: host, sourceId: 'm-ev-chain' }), host.deviceId, host.instanceId, 'm-ev-chain', JSON.stringify(ownerAuthor), world.worldId, null, null, 7);
  insertMap.run('m-blind-orig', originalId({ holder: host, sourceId: 'm-blind-orig' }), host.deviceId, host.instanceId, 'm-blind-orig', JSON.stringify(ownerAuthor), world.worldId, null, null, 8);
  insertMap.run('m-cross-holder', originalId({ holder: host, sourceId: 'm-cross-holder' }), host.deviceId, host.instanceId, 'm-cross-holder', JSON.stringify(ownerAuthor), world.worldId, null, null, 9);

  seedBlind(db, 'c-b1', 'r-b1', originalId({ holder: host, sourceId: 'm-blind-orig' }), host,
    roleAuthor(secretRole), roleAuthor(collectorRole));
  seedBlind(db, 'c-b2', 'r-b2', originalId({ holder: remoteHost, sourceId: 'm-alias' }), remoteHost,
    roleAuthor(secretRole), roleAuthor(collectorRole));
  seedBlind(db, 'c-b3', 'r-b3', originalId({ holder: remoteHost, sourceId: 'm-cross-holder' }), remoteHost,
    roleAuthor(secretRole), roleAuthor(collectorRole));

  const ids = ['m-live', 'm-std', 'm-remote', 'm-alias', 'm-diff-sender', 'm-caused-hide', 'm-caused-ok', 'm-ev-chain', 'm-blind-orig', 'm-cross-holder', 'm-missing'];

  const verifyEquivalence = (viewer: { author: MessageAuthor; trustedOwner?: boolean }) => {
    const unprefetched = createSourceAccess(reader, world, viewer, { staticSnapshot: true });
    const prefetched = createSourceAccess(reader, world, viewer, { staticSnapshot: true });
    prefetched.withReadBatch(() => prefetched.prefetchMailVisibility(ids));

    for (const id of ids) {
      expect(prefetched.mailIsVisible(id), `mailIsVisible(${id})`).toBe(unprefetched.mailIsVisible(id));
      expect(prefetched.hasMessage(id), `hasMessage(${id})`).toBe(unprefetched.hasMessage(id));
      expect(prefetched.canReadId(id), `canReadId(${id})`).toBe(unprefetched.canReadId(id));
      expect(prefetched.messageLink(id), `messageLink(${id})`).toEqual(unprefetched.messageLink(id));
      expect(prefetched.canRead({ holder: remoteHost, sourceId: id }), `cross-holder ${id}`).toBe(
        unprefetched.canRead({ holder: remoteHost, sourceId: id }),
      );
    }
    expect(prefetched.canRead({ holder: remoteHost, sourceId: 'm-alias' })).toBe(
      unprefetched.canRead({ holder: remoteHost, sourceId: 'm-alias' }),
    );
  };

  verifyEquivalence(ownerViewer);
  verifyEquivalence({ author: roleAuthor(collectorRole) });
  verifyEquivalence({ author: roleAuthor(otherRole) });

  // Also test >65 reveals fallback path.
  for (let k = 0; k < 70; k++) {
    seedBlind(db, 'conv-rev', `rep-${k}`, originalId({ holder: host, sourceId: JSON.stringify(['conv-rev', `rep-${k}`]) }), host,
      roleAuthor(secretRole), roleAuthor(collectorRole), `rev-body-${k}`);
  }
  commit('add-70-reveals', tx => {
    tx.apply({
      rows: [
        change('conversations.membershipVersion', JSON.stringify(['conv-rev', 1]), {
          conversationId: 'conv-rev', memberVersion: 1,
          members: [roleAuthor(secretRole), roleAuthor(collectorRole), roleAuthor(otherRole)],
        }),
        ...Array.from({ length: 70 }, (_, k) => [
          change('conversations.message', `rev-${k}`, {
            messageId: `rev-${k}`, conversationId: 'conv-rev', sender: roleAuthor(secretRole),
            recipients: [otherRole], memberVersion: 1, scope: 'world', worldId: world.worldId,
            body: `rev-body-${k}`, commandId: 'add-70-reveals', commitSequence: tx.commitSequence,
          } satisfies Message),
          change('conversations.delivery', JSON.stringify([`rev-${k}`, 'other']), {
            messageId: `rev-${k}`, recipient: otherRole, memberVersion: 1,
            commitSequence: tx.commitSequence, status: 'pending',
          }),
          change('conversations.revealDelivery', JSON.stringify(['conv-rev', `rep-${k}`, 1, 'other']), {
            mail: { role: otherRole, conversationId: 'conv-rev', messageId: `rev-${k}` },
            replyId: `rep-${k}`, conversationId: 'conv-rev', memberVersion: 1,
            receipt: { commandId: 'add-70-reveals', commitSequence: tx.commitSequence },
          }),
        ]).flat(),
      ],
    });
  });
  verifyEquivalence({ author: roleAuthor(otherRole) });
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

it('falls back to evidence.holder as a whole when toolResult holder has only deviceId', () => withDb(({ db, reader }) => {
  const secretRole = role('secret');
  const collectorRole = role('collector');
  const outsiderRole = role('outsider');

  seedBlind(db, 'c-partial', 'r-partial', originalId({ holder: host, sourceId: 'blind-src-1' }), host,
    roleAuthor(secretRole), roleAuthor(collectorRole));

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
