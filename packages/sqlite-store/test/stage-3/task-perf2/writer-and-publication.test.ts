import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { MessageAuthor, RoleAddress, RoundRef, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import { originalId } from '@rawdesk/command-runtime/work-ports';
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

function openSeededWorld() {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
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
      ],
    });
    return { status: 'applied', commandId: 'org-wr', result: {}, commitSequence: tx.commitSequence };
  });
  return { db, writer };
}

it('updates tx.readRow within the same transaction after tx.apply', () => {
  const { db, writer } = openSeededWorld();
  try {
    const res = writer.commit(wire('fixture.sameTx', 'cmd-same-tx', {}), ownerCaller, (tx) => {
      const before = tx.readRow({ domain: 'test.kv', id: 'k-same' });
      tx.apply({
        rows: [
          { ref: { domain: 'test.kv', id: 'k-same' }, expectedVersion: 0, next: { version: 1, value: { step: 1 } } },
        ],
      });
      const afterInsert = tx.readRow({ domain: 'test.kv', id: 'k-same' });
      tx.apply({
        rows: [
          { ref: { domain: 'test.kv', id: 'k-same' }, expectedVersion: 1, next: { version: 2, value: { step: 2 } } },
        ],
      });
      const afterUpdate = tx.readRow({ domain: 'test.kv', id: 'k-same' });
      // Chained updates to the same key within a single tx.apply() must observe the earlier write despite a populated txRowCache.
      tx.apply({
        rows: [
          { ref: { domain: 'test.kv', id: 'k-same' }, expectedVersion: 2, next: { version: 3, value: { step: 3 } } },
          { ref: { domain: 'test.kv', id: 'k-same' }, expectedVersion: 3, next: { version: 4, value: { step: 4 } } },
        ],
      });
      const afterChained = tx.readRow({ domain: 'test.kv', id: 'k-same' });

      // Trigger-mutated row after an earlier tx.apply staged it: expectedVersion check must read the live DB version bumped by inbox_time_update.
      const inboxId = JSON.stringify(['k', 'x']);
      tx.apply({
        rows: [{
          ref: { domain: 'owner-inbox.item', id: inboxId }, expectedVersion: 0,
          next: { version: 1, value: { itemId: inboxId, kind: 'k', status: 'open', a: 1 } },
        }],
      });
      tx.apply({
        rows: [{
          ref: { domain: 'owner-inbox.time', id: inboxId }, expectedVersion: 1,
          next: { version: 2, value: { createdAtMs: 1 } },
        }],
      });
      tx.apply({
        rows: [{
          ref: { domain: 'owner-inbox.item', id: inboxId }, expectedVersion: 1,
          next: { version: 2, value: { itemId: inboxId, kind: 'k', status: 'open', a: 2 } },
        }],
      });
      const seenTime = tx.readRow({ domain: 'owner-inbox.time', id: inboxId })!;
      tx.apply({
        rows: [{
          ref: { domain: 'owner-inbox.time', id: inboxId }, expectedVersion: seenTime.version,
          next: { version: seenTime.version + 1, value: { createdAtMs: 2 } },
        }],
      });
      const afterTriggerWrite = tx.readRow({ domain: 'owner-inbox.time', id: inboxId });

      return {
        status: 'applied',
        commandId: 'cmd-same-tx',
        result: {
          before: before ?? null,
          afterInsert,
          afterUpdate,
          afterChained,
          seenTriggerVersion: seenTime.version,
          afterTriggerWrite,
        },
        commitSequence: tx.commitSequence,
      };
    }) as { result: { before: unknown; afterInsert: unknown; afterUpdate: unknown; afterChained: unknown; seenTriggerVersion: number; afterTriggerWrite: { version: number; value: unknown } } };

    expect(res.result.before).toBeNull();
    expect(res.result.afterInsert).toEqual({ version: 1, value: { step: 1 } });
    expect(res.result.afterUpdate).toEqual({ version: 2, value: { step: 2 } });
    expect(res.result.afterChained).toEqual({ version: 4, value: { step: 4 } });
    expect(res.result.seenTriggerVersion).toBe(3);
    expect(res.result.afterTriggerWrite).toEqual({ version: 4, value: { createdAtMs: 2 } });
  } finally {
    db.close();
  }
});

it('enforces appendOriginal validation identically on main publication and pending replay paths', () => {
  const { db, writer } = openSeededWorld();
  try {
    const handlers = groupHandlers({ readBlindReply: (v, c, r) => readBlindReply(db, v, c, r), trustedOwner, now: () => 4000 });
    const sendRcpt = execute(writer, wire('conversation.send', 'cmd-pub-1', {
      kind: 'post', conversationId: 'panel', messageId: 'm-pub-1', workspace, body: 'hello publication',
    }), roleCaller(roleA), handlers['conversation.send']);
    expect(sendRcpt.status).toBe('received');
    expect(db.prepare("SELECT category, entry_key FROM memory_entries WHERE entry_key='m-pub-1'").get())
      .toEqual({ category: 'message', entry_key: 'm-pub-1' });

    const badSrcId = 'ev-bad-ts';
    const round = { role: roleA, sessionId: 's-bad', attemptId: 'att-bad', roundId: 'r-bad', occupancyGeneration: 1 };
    const badRcpt = writer.commit(wire('fixture.badOrig', 'cmd-bad-1', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'execution.finalEvidence', id: badSrcId }, expectedVersion: 0,
            next: {
              version: 1,
              value: {
                scope: 'world', worldId: world.worldId, holder: host, sourceId: badSrcId, kind: 'action',
                round, settingsVersion: '1', commandId: 'cmd-bad-1', occurredAtMs: -5, body: 'invalid negative timestamp',
              },
            },
          },
          {
            ref: { domain: 'memory.roundSource', id: badSrcId }, expectedVersion: 0,
            next: { version: 1, value: { holder: host, sourceId: badSrcId, round, settingsVersion: '1', commandId: 'cmd-bad-1' } },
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

    // Direct SQLite writes during replay must not leave stale negatives in txRowCache if a valid record is read back in the same tx.
    const goodSrcId = 'ev-good-replay';
    const goodRecordId = originalId({ holder: host, sourceId: goodSrcId });
    const validReplay = writer.commit(wire('fixture.replayGood', 'cmd-good-replay', {}), ownerCaller, (tx) => {
      const outcome = applyPendingMemoryReconciliation(db, world, tx, [{
        pendingId: 'pend-good-1',
        category: 'roundSource',
        createdCommitSequence: 1,
        createdOrdinal: 1,
        occurredAtMs: 5000,
        record: {
          scope: 'world', worldId: world.worldId, holder: host, sourceId: goodSrcId, recordId: goodRecordId,
          kind: 'action', role: roleA, author: roleAuthor(roleA), commandId: 'cmd-good-1',
          occurredAtMs: 5000, body: 'replayed clean body', round, settingsVersion: '1',
        },
        relations: [],
      }]);
      return {
        status: 'applied',
        commandId: 'cmd-good-replay',
        result: { outcome, cachedRead: tx.readRow({ domain: 'memory.original', id: goodRecordId }) },
        commitSequence: tx.commitSequence,
      };
    }) as { result: { outcome: { publishedIds: string[]; failed: unknown[] }; cachedRead?: { version: number; value: Record<string, unknown> } } };
    expect(validReplay.result.outcome.publishedIds).toEqual(['pend-good-1']);
    expect(validReplay.result.cachedRead?.value.body).toBe('replayed clean body');
  } finally {
    db.close();
  }
});

it('treats colliding immutable originals with undefined fields as equal after normalization', () => {
  const { db, writer } = openSeededWorld();
  try {
    const msgId = 'm-undef-1';
    const round = { role: roleA, sessionId: 's-norm', attemptId: 'att-norm', roundId: 'r-norm', occupancyGeneration: 1 };
    const recordId = originalId({ holder: host, sourceId: msgId });
    const preRecord = {
      scope: 'world', worldId: world.worldId, holder: host, sourceId: msgId, recordId,
      kind: 'message', role: roleA, author: roleAuthor(roleA), commandId: 'cmd-undef-1',
      occurredAtMs: 1234, body: 'clean body', conversationId: 'panel', round, settingsVersion: '1',
    };
    writer.commit(wire('fixture.preUndef', 'cmd-undef-pre', {}), ownerCaller, (tx) => {
      tx.apply({ rows: [{ ref: { domain: 'memory.original', id: recordId }, expectedVersion: 0, next: { version: 1, value: preRecord } }] });
      return { status: 'applied', commandId: 'cmd-undef-pre', result: {}, commitSequence: tx.commitSequence };
    });

    const roundWithUndefined = { ...round, parentRoundId: undefined } as unknown as RoundRef;
    const sameRes = writer.commit(wire('fixture.dupWithUndef', 'cmd-undef-1', {}), ownerCaller, (tx) => {
      tx.noteMemoryContext?.(msgId, { occurredAtMs: 1234, round: roundWithUndefined, settingsVersion: '1' });
      tx.apply({
        rows: [
          {
            ref: { domain: 'conversations.message', id: msgId }, expectedVersion: 0,
            next: {
              version: 1,
              value: {
                messageId: msgId, commandId: 'cmd-undef-1', conversationId: 'panel', memberVersion: 1,
                workspace, sender: roleAuthor(roleA), recipients: [roleB], mentions: [roleB],
                scope: 'world', worldId: world.worldId, body: 'clean body',
              },
            },
          },
        ],
      });
      return { status: 'applied', commandId: 'cmd-undef-1', result: {}, commitSequence: tx.commitSequence };
    });
    expect(sameRes.status).toBe('applied');
    expect(db.prepare('SELECT 1 FROM memory_pending_sources WHERE message_id=?').get(msgId)).toBeUndefined();
  } finally {
    db.close();
  }
});

it('routes colliding immutable originals with differing contents to memory_pending_sources', () => {
  const { db, writer } = openSeededWorld();
  try {
    const cflSrcId = 'ev-cfl-1';
    const round = { role: roleA, sessionId: 's-cfl', attemptId: 'att-cfl', roundId: 'r-cfl', occupancyGeneration: 1 };
    const cflRecordId = JSON.stringify([host.deviceId, host.instanceId, cflSrcId]);
    writer.commit(wire('fixture.preCfl', 'cmd-cfl-pre', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [{
          ref: { domain: 'memory.original', id: cflRecordId }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              scope: 'world', worldId: world.worldId, holder: host, sourceId: cflSrcId, recordId: cflRecordId,
              kind: 'action', role: roleA, author: roleAuthor(roleA), commandId: 'cmd-cfl-1',
              occurredAtMs: 1234, body: 'original body', round, settingsVersion: '1',
            },
          },
        }],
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
                scope: 'world', worldId: world.worldId, holder: host, sourceId: cflSrcId, kind: 'action',
                round, settingsVersion: '1', commandId: 'cmd-cfl-1', occurredAtMs: 1234, body: 'mutated body',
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
