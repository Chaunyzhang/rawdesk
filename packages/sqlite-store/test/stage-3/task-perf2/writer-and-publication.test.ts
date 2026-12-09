import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { MessageAuthor, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import { applyPendingMemoryReconciliation } from '../../../src/memory-publication-pending.js';
import { readBlindReply } from '../../../src/source-visibility.js';
import { openWorldDatabase } from '../../../src/world-db.js';
import { worldTransactions } from '../../../src/writer.js';

const world = { deviceId: 'mac', instanceId: 'p2-wr', worldId: 'world-p2-wr' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const workspace: WorkspaceRef = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
const roleA: RoleAddress = { ...world, roleId: 'editor' };
const roleB: RoleAddress = { ...world, roleId: 'reviewer' };
const roleAuthor = (r: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: r.roleId });
const ownerCaller: AuthenticatedCaller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const roleCaller = (r: RoleAddress): AuthenticatedCaller => ({ source: host, principal: 'role', subjectId: r.roleId, sourceGeneration: 1 });
const trustedOwner = (c: AuthenticatedCaller) => c.principal === 'owner' && c.sourceGeneration === 1;

const wire = (method: string, commandId: string, params: Record<string, unknown>, expectedVersion?: number): WireCommandEnvelope => ({
  protocolMajor: 1, target: world, method, commandId, params, ...(expectedVersion !== undefined && { expectedVersion }),
});

it('keeps per-transaction row caching fresh across external/trigger mutations, isolates rollbacks, and enforces appendOriginal validation on main and replay paths', () => {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  try {
    const writer = worldTransactions(db, world);
    writer.commit(wire('fixture.org', 'org-wr', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
            next: { version: 1, value: { office: workspace, roleIds: ['editor', 'reviewer'] } } },
          ...[roleA, roleB].map(r => ({
            ref: { domain: 'organization.role', id: r.roleId }, expectedVersion: 0,
            next: { version: 1, value: { displayName: r.roleId, scope: 'world', worldId: world.worldId } } })),
          { ref: { domain: 'conversations.membership', id: 'panel' }, expectedVersion: 0,
            next: { version: 1, value: { kind: 'group', members: [roleAuthor(roleA), roleAuthor(roleB)] } } },
          { ref: { domain: 'owner-inbox.item', id: 'inbox-1' }, expectedVersion: 0,
            next: { version: 1, value: { itemId: 'inbox-1', kind: 'budget.alert', status: 'open', occurredAtMs: 1 } } },
        ],
      });
      return { status: 'applied', commandId: 'org-wr', result: {}, commitSequence: tx.commitSequence };
    });

    // 1. Direct SQL mutation between transactions must be visible on the next transaction (per-transaction cache resets at tx start).
    const v1 = writer.commit(wire('fixture.r1', 'r1', {}), ownerCaller, (tx) => ({
      status: 'applied', commandId: 'r1', commitSequence: tx.commitSequence,
      result: { role: tx.readRow({ domain: 'organization.role', id: 'editor' }) },
    }));
    expect((v1 as { result: { role: { version: number } } }).result.role.version).toBe(1);

    db.prepare("UPDATE current_rows SET version=2, value_json=? WHERE domain='organization.role' AND id='editor'")
      .run(JSON.stringify({ displayName: 'edited-direct', scope: 'world', worldId: world.worldId }));
    const v2 = writer.commit(wire('fixture.r2', 'r2', {}), ownerCaller, (tx) => ({
      status: 'applied', commandId: 'r2', commitSequence: tx.commitSequence,
      result: { role: tx.readRow({ domain: 'organization.role', id: 'editor' }) },
    }));
    expect(v2).toMatchObject({ result: { role: { version: 2, value: { displayName: 'edited-direct' } } } });

    // 2. Trigger-target domain invalidation: writing owner-inbox.item / conversations.membership bumps owner-inbox.time & conversations.membershipVersion via triggers!
    const trgBefore = writer.commit(wire('fixture.mv1', 'mv1', {}), ownerCaller, (tx) => ({
      status: 'applied', commandId: 'mv1', commitSequence: tx.commitSequence,
      result: {
        mv1: tx.readRow({ domain: 'conversations.membershipVersion', id: JSON.stringify(['panel', 1]) }),
        inboxTime: tx.readRow({ domain: 'owner-inbox.time', id: 'inbox-1' }),
      },
    }));
    const inboxV1 = (trgBefore as { result: { inboxTime: { version: number }; mv1: { version: number } } }).result.inboxTime.version;
    expect((trgBefore as { result: { mv1: { version: number } } }).result.mv1.version).toBe(1);

    writer.commit(wire('fixture.memUpd', 'memUpd', {}), ownerCaller, (tx) => {
      const cur = tx.readRow({ domain: 'conversations.membership', id: 'panel' })!;
      const curInbox = tx.readRow({ domain: 'owner-inbox.item', id: 'inbox-1' })!;
      tx.apply({
        rows: [
          {
            ref: { domain: 'conversations.membership', id: 'panel' }, expectedVersion: cur.version,
            next: { version: cur.version + 1, value: cur.value },
          },
          {
            ref: { domain: 'owner-inbox.item', id: 'inbox-1' }, expectedVersion: curInbox.version,
            next: { version: curInbox.version + 1, value: { ...curInbox.value, summary: 'updated' } },
          },
        ],
      });
      return { status: 'applied', commandId: 'memUpd', result: {}, commitSequence: tx.commitSequence };
    });
    const trgAfter = writer.commit(wire('fixture.mv2', 'mv2', {}), ownerCaller, (tx) => ({
      status: 'applied', commandId: 'mv2', commitSequence: tx.commitSequence,
      result: {
        mv2: tx.readRow({ domain: 'conversations.membershipVersion', id: JSON.stringify(['panel', 2]) }),
        inboxTime: tx.readRow({ domain: 'owner-inbox.time', id: 'inbox-1' }),
      },
    }));
    expect((trgAfter as { result: { mv2?: { version: number } } }).result.mv2?.version).toBe(1);
    expect((trgAfter as { result: { inboxTime: { version: number } } }).result.inboxTime.version).toBeGreaterThan(inboxV1);

    // 3. Failed commit (RowVersionConflict) must rollback DB & never pollute committedCache.
    expect(() => writer.commit(wire('fixture.conflict', 'cfl', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          { ref: { domain: 'organization.role', id: 'temp-uncommitted' }, expectedVersion: 0, next: { version: 1, value: { bad: true } } },
          { ref: { domain: 'organization.role', id: 'editor' }, expectedVersion: 999, next: { version: 1000, value: { bad: true } } },
        ],
      });
      return { status: 'applied', commandId: 'cfl', result: {}, commitSequence: tx.commitSequence };
    })).toThrow();
    const afterConflict = writer.commit(wire('fixture.afterCfl', 'acfl', {}), ownerCaller, (tx) => ({
      status: 'applied', commandId: 'acfl', commitSequence: tx.commitSequence,
      result: { ghost: tx.readRow({ domain: 'organization.role', id: 'temp-uncommitted' }) ?? null },
    }));
    expect((afterConflict as { result: { ghost: unknown } }).result.ghost).toBeNull();

    // 4. Bulk LRU eviction (> 2048 keys) keeps cached reads accurate & bounded.
    writer.commit(wire('fixture.bulk', 'bulk-w', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: Array.from({ length: 2100 }, (_, i) => ({
          ref: { domain: 'test.kv', id: `k-${i}` },
          expectedVersion: 0,
          next: { version: 1, value: { i } },
        })),
      });
      return { status: 'applied', commandId: 'bulk-w', result: {}, commitSequence: tx.commitSequence };
    });
    const bulkRead = writer.commit(wire('fixture.bulkR', 'bulk-r', {}), ownerCaller, (tx) => ({
      status: 'applied', commandId: 'bulk-r', commitSequence: tx.commitSequence,
      result: {
        first: tx.readRow({ domain: 'test.kv', id: 'k-0' })?.value,
        last: tx.readRow({ domain: 'test.kv', id: 'k-2099' })?.value,
      },
    }));
    expect((bulkRead as { result: { first: unknown; last: unknown } }).result).toEqual({
      first: { i: 0 }, last: { i: 2099 },
    });

    // 5. Phase-1/2 insertNewRow parity when creating new conversation messages.
    const handlers = groupHandlers({ readBlindReply: (v, c, r) => readBlindReply(db, v, c, r), trustedOwner, now: () => 4000 });
    const sendRcpt = execute(writer, wire('conversation.send', 'cmd-pub-1', {
      kind: 'post', conversationId: 'panel', messageId: 'm-pub-1', workspace, body: 'hello publication',
    }), roleCaller(roleA), handlers['conversation.send']);
    expect(sendRcpt.status).toBe('received');
    expect(db.prepare("SELECT category, entry_key FROM memory_entries WHERE entry_key='m-pub-1'").get())
      .toEqual({ category: 'message', entry_key: 'm-pub-1' });

    // 6. Invalid original on main publication path must fail appendOriginal domain validation and land in memory_pending_sources, matching replay validation.
    const badSrcId = 'ev-bad-ts';
    const round = {
      role: roleA, sessionId: 's-bad', attemptId: 'att-bad', roundId: 'r-bad', occupancyGeneration: 1,
    };
    const badRcpt = writer.commit(wire('fixture.badOrig', 'cmd-bad-1', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'execution.finalEvidence', id: badSrcId },
            expectedVersion: 0,
            next: {
              version: 1,
              value: {
                scope: 'world', worldId: world.worldId,
                holder: host, sourceId: badSrcId, kind: 'action', round, settingsVersion: '1',
                commandId: 'cmd-bad-1', occurredAtMs: -5, body: 'invalid negative timestamp',
              },
            },
          },
          {
            ref: { domain: 'memory.roundSource', id: badSrcId },
            expectedVersion: 0,
            next: {
              version: 1,
              value: {
                holder: host, sourceId: badSrcId, round, settingsVersion: '1', commandId: 'cmd-bad-1',
              },
            },
          },
        ],
      });
      return { status: 'applied', commandId: 'cmd-bad-1', result: {}, commitSequence: tx.commitSequence };
    });
    expect(badRcpt.status).toBe('applied');
    const badRecordId = JSON.stringify([host.deviceId, host.instanceId, badSrcId]);
    expect(db.prepare("SELECT 1 FROM current_rows WHERE domain='memory.original' AND id=?").get(badRecordId)).toBeUndefined();
    const pendingBad = db.prepare('SELECT pending_id, error_message FROM memory_pending_sources WHERE source_id=?')
      .get(badSrcId) as { pending_id: string; error_message: string } | undefined;
    expect(pendingBad).toBeDefined();
    expect(pendingBad!.error_message).toContain('Missing final source text or occurrence time');

    // Replay path rejects the same invalid original identically.
    const replayRes = writer.commit(wire('fixture.replayBad', 'cmd-bad-replay', {}), ownerCaller, (tx) => {
      const outcome = applyPendingMemoryReconciliation(db, world, tx, [{
        pendingId: pendingBad!.pending_id,
        category: 'roundSource',
        createdCommitSequence: 1,
        createdOrdinal: 0,
        occurredAtMs: -5,
        record: {
          scope: 'world', worldId: world.worldId, holder: host, sourceId: badSrcId, recordId: badRecordId,
          kind: 'action', role: roleA, author: roleAuthor(roleA), commandId: 'cmd-bad-1',
          occurredAtMs: -5, body: 'invalid negative timestamp', round, settingsVersion: '1',
        },
        relations: [],
      }]);
      return { status: 'applied', commandId: 'cmd-bad-replay', result: outcome, commitSequence: tx.commitSequence };
    }) as { result: { publishedIds: string[]; failed: { pendingId: string; error: string }[] } };
    expect(replayRes.result.failed).toHaveLength(1);
    expect(replayRes.result.failed[0]!.error).toContain('Missing final source text or occurrence time');

    // 7. Colliding immutable original on insertNewRow (changes === 0) checks normalized equality and sends true conflicts to pending.
    const dupSrcId = 'ev-norm-1';
    const dupRecordId = JSON.stringify([host.deviceId, host.instanceId, dupSrcId]);
    const validRecord = {
      scope: 'world', worldId: world.worldId,
      holder: host, sourceId: dupSrcId, recordId: dupRecordId, kind: 'action',
      role: roleA, author: roleAuthor(roleA), commandId: 'cmd-dup-1',
      occurredAtMs: 1234, body: 'clean body', round, settingsVersion: '1',
    };
    writer.commit(wire('fixture.preOrig', 'cmd-dup-pre', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          { ref: { domain: 'memory.original', id: dupRecordId }, expectedVersion: 0, next: { version: 1, value: validRecord } },
        ],
      });
      return { status: 'applied', commandId: 'cmd-dup-pre', result: {}, commitSequence: tx.commitSequence };
    });
    const sameRes = writer.commit(wire('fixture.goodOrigDup', 'cmd-dup-1', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'execution.finalEvidence', id: dupSrcId }, expectedVersion: 0,
            next: {
              version: 1,
              value: {
                scope: 'world', worldId: world.worldId,
                holder: host, sourceId: dupSrcId, kind: 'action', round, settingsVersion: '1',
                commandId: 'cmd-dup-1', occurredAtMs: 1234, body: 'clean body',
              },
            },
          },
          {
            ref: { domain: 'memory.roundSource', id: dupSrcId }, expectedVersion: 0,
            next: { version: 1, value: { holder: host, sourceId: dupSrcId, round, settingsVersion: '1', commandId: 'cmd-dup-1' } },
          },
        ],
      });
      return { status: 'applied', commandId: 'cmd-dup-1', result: {}, commitSequence: tx.commitSequence };
    });
    expect(sameRes.status).toBe('applied');
    expect(db.prepare('SELECT 1 FROM memory_pending_sources WHERE source_id=?').get(dupSrcId)).toBeUndefined();

    // True immutable conflict (different body for same recordId) must fail equality check and land in memory_pending_sources.
    const cflSrcId = 'ev-cfl-1';
    const cflRecordId = JSON.stringify([host.deviceId, host.instanceId, cflSrcId]);
    writer.commit(wire('fixture.preCfl', 'cmd-cfl-pre', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          { ref: { domain: 'memory.original', id: cflRecordId }, expectedVersion: 0, next: { version: 1, value: { ...validRecord, sourceId: cflSrcId, recordId: cflRecordId, body: 'original body' } } },
        ],
      });
      return { status: 'applied', commandId: 'cmd-cfl-pre', result: {}, commitSequence: tx.commitSequence };
    });
    writer.commit(wire('fixture.badOrigCfl', 'cmd-cfl-1', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'execution.finalEvidence', id: cflSrcId }, expectedVersion: 0,
            next: {
              version: 1,
              value: {
                scope: 'world', worldId: world.worldId,
                holder: host, sourceId: cflSrcId, kind: 'action', round, settingsVersion: '1',
                commandId: 'cmd-cfl-1', occurredAtMs: 1234, body: 'mutated body',
              },
            },
          },
          {
            ref: { domain: 'memory.roundSource', id: cflSrcId }, expectedVersion: 0,
            next: { version: 1, value: { holder: host, sourceId: cflSrcId, round, settingsVersion: '1', commandId: 'cmd-cfl-1' } },
          },
          {
            ref: { domain: 'conversations.message', id: 'm-cfl-companion' }, expectedVersion: 0,
            next: {
              version: 1,
              value: {
                messageId: 'm-cfl-companion', commandId: 'cmd-cfl-1', conversationId: 'panel', memberVersion: 1,
                workspace, sender: roleAuthor(roleA), recipients: [roleB], mentions: [roleB],
                scope: 'world', worldId: world.worldId, body: 'alongside conflict',
              },
            },
          },
        ],
      });
      return { status: 'applied', commandId: 'cmd-cfl-1', result: {}, commitSequence: tx.commitSequence };
    });
    const pendingCfl = db.prepare('SELECT error_message FROM memory_pending_sources WHERE message_id=?')
      .get('m-cfl-companion') as { error_message: string } | undefined;
    expect(pendingCfl?.error_message).toContain('Conflicting immutable memory source');
  } finally {
    db.close();
  }
});
