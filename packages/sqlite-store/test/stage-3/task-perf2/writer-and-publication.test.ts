import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { MessageAuthor, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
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

it('maintains committedCache LRU bounds, invalidates on external/trigger mutations, and isolates rollbacks', () => {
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

    // 1. Direct SQL mutation (changing total_changes) must invalidate committedCache + knownDomainNonEmpty.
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
  } finally {
    db.close();
  }
});
