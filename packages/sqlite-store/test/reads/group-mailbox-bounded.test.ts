import { DatabaseSync } from 'node:sqlite';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type {
  BlindReplyView, ExecutionScope, Message, MessageAuthor, RecipientReceipt, RoleAddress,
} from '@rawdesk/contracts/base';
import type { RoundRef } from '@rawdesk/contracts/round';
import { describe, expect, it } from 'vitest';
import { readGroupMailbox, subscribeGroupMailbox } from '../../src/group-read.js';
import { openWorldDatabase, watermark } from '../../src/world-db.js';
import { worldTransactions } from '../../src/writer.js';

const host = { deviceId: 'mac', instanceId: 'inst' };
const world = { ...host, worldId: 'studio' };
const owner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const ownerViewer = { author: ownerAuthor, trustedOwner: true };
const globalScope: ExecutionScope = { scope: 'world', worldId: world.worldId };

function createSqlCounter(db: DatabaseSync) {
  let queryCalls = 0;
  let rowsReturned = 0;
  const rawPrepare = db.prepare.bind(db);
  (db as { prepare: DatabaseSync['prepare'] }).prepare = ((sql: string) => {
    const stmt = rawPrepare(sql);
    const origGet = stmt.get.bind(stmt);
    const origAll = stmt.all.bind(stmt);
    const origIter = stmt.iterate.bind(stmt);
    stmt.get = (...args: unknown[]) => {
      queryCalls++;
      const row = origGet(...(args as []));
      if (row !== undefined) rowsReturned++;
      return row;
    };
    stmt.all = (...args: unknown[]) => {
      queryCalls++;
      const rows = origAll(...(args as []));
      rowsReturned += rows.length;
      return rows;
    };
    stmt.iterate = ((...args: unknown[]) => {
      queryCalls++;
      const iter = origIter(...(args as []));
      return {
        [Symbol.iterator]() { return this; },
        [Symbol.dispose]() { iter[Symbol.dispose]?.(); },
        next() {
          const step = iter.next();
          if (!step.done) rowsReturned++;
          return step;
        },
        return() {
          return iter.return ? iter.return() : { done: true as const, value: undefined };
        },
        throw(e?: unknown) {
          return iter.throw ? iter.throw(e) : { done: true as const, value: undefined };
        },
      };
    }) as typeof origIter;
    return stmt;
  }) as DatabaseSync['prepare'];

  return function measure<T>(fn: () => T) {
    queryCalls = 0;
    rowsReturned = 0;
    const result = fn();
    return { result, queryCalls, rowsReturned };
  };
}

function seedChatWorld(roleCount: number, ownerExtraItems: number) {
  const db = openWorldDatabase({ path: ':memory:', world });
  const writer = worldTransactions(db, world);
  const putRow = (tx: WriteTransaction, domain: string, id: string, value: Record<string, unknown>, version = 1) =>
    tx.apply({ rows: [{ ref: { domain, id }, expectedVersion: version - 1, next: { version, value } }] });

  const roles: RoleAddress[] = Array.from({ length: roleCount }, (_, i) => ({ ...world, roleId: i === 0 ? 'ceo' : `role-${i}` }));
  const ceo = roles[0]!;
  const peer = roles[1]!;
  const ceoAuthor: MessageAuthor = { ...world, kind: 'role', subjectId: ceo.roleId };
  const peerAuthor: MessageAuthor = { ...world, kind: 'role', subjectId: peer.roleId };
  const ownerConv = `owner/${ceo.roleId}`;
  const groupConv = 'group-0';

  writer.commit({ protocolMajor: 1, method: 'test.seedOrg', target: world, commandId: 'seed-org', params: {} }, owner, tx => {
    putRow(tx, 'organization.world', world.worldId, {
      organization: { archived: false, values: { executionScope: globalScope, relations: [] } },
    });
    for (const role of roles) {
      putRow(tx, 'organization.role', role.roleId, {
        address: role,
        ...globalScope,
        organization: { archived: false, values: { displayName: role.roleId, executionScope: globalScope, relations: [] } },
      });
    }
    const members = [ownerAuthor, ceoAuthor, peerAuthor];
    putRow(tx, 'conversations.membership', ownerConv, {
      conversationId: ownerConv, kind: 'owner', worldId: world.worldId, memberVersion: 1, members,
    });
    putRow(tx, 'conversations.membership', groupConv, {
      conversationId: groupConv, kind: 'group', worldId: world.worldId, memberVersion: 1,
      members: roles.slice(0, 3).map(r => ({ ...world, kind: 'role', subjectId: r.roleId })),
    });
    return { commandId: 'seed-org', commitSequence: tx.commitSequence, status: 'applied', result: {} };
  });

  // Seed owner conversation mixed entries (messages, roundReply, blindReply + reveal, ownerItem).
  const round: RoundRef = { role: ceo, sessionId: 'sess-1', occupancyGeneration: 1, attemptId: 'att-1', roundId: 'r-1' };
  const blindRecId = JSON.stringify([host.deviceId, host.instanceId, JSON.stringify([ownerConv, 'blind-1'])]);
  const rMixed = writer.commit({ protocolMajor: 1, method: 'test.seedMixed', target: world, commandId: 'seed-mixed', params: {} }, owner, tx => {
    const blind: BlindReplyView = {
      conversationId: ownerConv,
      replyId: 'blind-1',
      recordId: blindRecId,
      holder: host,
      scope: 'world',
      worldId: world.worldId,
      memberVersion: 1,
      author: ceoAuthor,
      collector: peerAuthor,
      body: 'blind update body',
      sourceRefs: [],
      receipt: { commandId: 'cmd-blind-1', commitSequence: tx.commitSequence },
    } as unknown as BlindReplyView;
    putRow(tx, 'conversations.blindReply', JSON.stringify([ownerConv, 'blind-1']), blind as unknown as Record<string, unknown>);
    return { commandId: 'seed-mixed', commitSequence: tx.commitSequence, status: 'applied', result: {} };
  });
  expect(rMixed.status).toBe('applied');

  // Revealed message consolidating into blind-1 (must be hidden in ceo's ownerConv view).
  const rReveal = writer.commit({ protocolMajor: 1, method: 'test.seedReveal', target: world, commandId: 'cmd-rev-1', params: {} }, owner, tx => {
    const msg: Message = {
      messageId: 'msg-reveal-1',
      conversationId: ownerConv,
      sender: peerAuthor,
      recipients: [ceo],
      body: 'blind update body',
      commandId: 'cmd-rev-1',
      commitSequence: tx.commitSequence,
      memberVersion: 1,
      scope: 'world',
      worldId: world.worldId,
    };
    const revDelivery: RecipientReceipt = {
      messageId: 'msg-reveal-1',
      recipient: ceo,
      memberVersion: 1,
      status: 'consumed',
      commitSequence: tx.commitSequence,
    };
    tx.noteMemoryContext?.('msg-reveal-1', { occurredAtMs: 1001 });
    putRow(tx, 'conversations.message', 'msg-reveal-1', msg as unknown as Record<string, unknown>);
    putRow(tx, 'conversations.delivery', JSON.stringify(['msg-reveal-1', ceo.roleId]), revDelivery as unknown as Record<string, unknown>);
    putRow(tx, 'conversations.revealDelivery', JSON.stringify([ownerConv, 'blind-1', 1, ceo.roleId]), {
      conversationId: ownerConv,
      replyId: 'blind-1',
      memberVersion: 1,
      mail: { conversationId: ownerConv, messageId: 'msg-reveal-1', role: ceo },
      receipt: { commandId: 'cmd-rev-1', commitSequence: tx.commitSequence },
    });
    return { commandId: 'cmd-rev-1', commitSequence: tx.commitSequence, status: 'applied', result: {} };
  });
  // Complete/retire live msg-reveal-1 row so blind-1 transitions to processed state.
  writer.commit({ protocolMajor: 1, method: 'test.retireReveal', target: world, commandId: 'cmd-rev-done', params: {} }, owner, tx => {
    tx.apply({ deletes: [{ ref: { domain: 'conversations.message', id: 'msg-reveal-1' }, expectedVersion: 1 }] });
    return { commandId: 'cmd-rev-done', commitSequence: tx.commitSequence, status: 'applied', result: {} };
  });

  // Round reply + ownerItem + processed & in-flight owner messages (enough to span 1+ pages).
  for (let i = 0; i < 65; i++) {
    const seqMsgId = `owner-m-${i}`;
    writer.commit({ protocolMajor: 1, method: 'test.seedOwnerM', target: world, commandId: `cmd-om-${i}`, params: {} }, owner, tx => {
      const msg: Message = {
        messageId: seqMsgId,
        conversationId: ownerConv,
        sender: i % 2 === 0 ? ownerAuthor : ceoAuthor,
        recipients: i % 2 === 0 ? [ceo] : [],
        body: `owner message ${i}`,
        commandId: `cmd-om-${i}`,
        commitSequence: tx.commitSequence,
        memberVersion: 1,
        scope: 'world',
        worldId: world.worldId,
      };
      putRow(tx, 'conversations.message', seqMsgId, msg as unknown as Record<string, unknown>);
      if (i % 2 === 0 && i < 60) {
        const deliv: RecipientReceipt = {
          messageId: seqMsgId,
          recipient: ceo,
          memberVersion: 1,
          status: 'consumed',
          commitSequence: tx.commitSequence,
        };
        putRow(tx, 'conversations.delivery', JSON.stringify([seqMsgId, ceo.roleId]), deliv as unknown as Record<string, unknown>);
      }
      return { commandId: `cmd-om-${i}`, commitSequence: tx.commitSequence, status: 'applied', result: {} };
    });
  }

  for (let i = 0; i < 12; i++) {
    const rrId = `rr-src-${i}`;
    const rrRec = JSON.stringify([host.deviceId, host.instanceId, rrId]);
    writer.commit({ protocolMajor: 1, method: 'test.seedRR', target: world, commandId: `cmd-rr-${i}`, params: {} }, owner, tx => {
      putRow(tx, 'memory.original', rrRec, {
        recordId: rrRec,
        holder: host,
        sourceId: rrId,
        round,
        conversationId: ownerConv,
        body: `round reply ${i}`,
      });
      putRow(tx, 'execution.finalEvidence', rrId, {
        kind: 'reply',
        holder: host,
        sourceId: rrId,
        round,
        conversationId: ownerConv,
        body: `round reply ${i}`,
      });
      return { commandId: `cmd-rr-${i}`, commitSequence: tx.commitSequence, status: 'applied', result: {} };
    });
  }

  for (let i = 0; i < 20 + ownerExtraItems; i++) {
    const qMsgId = `oi-msg-${i}`;
    const itemId = `oi-item-${i}`;
    writer.commit({ protocolMajor: 1, method: 'test.seedOI', target: world, commandId: `cmd-oi-${i}`, params: {} }, owner, tx => {
      putRow(tx, 'conversations.message', qMsgId, {
        messageId: qMsgId,
        conversationId: ownerConv,
        sender: ceoAuthor,
        recipients: [],
        body: `q ${i}`,
        commandId: `cmd-oi-${i}`,
        commitSequence: tx.commitSequence,
        memberVersion: 1,
        scope: 'world',
        worldId: world.worldId,
      });
      putRow(tx, 'owner-inbox.origin', itemId, {
        itemId,
        messageId: qMsgId,
        conversationId: ownerConv,
        holder: host,
        sender: ceoAuthor,
        commandId: `cmd-oi-${i}`,
        memberVersion: 1,
      });
      putRow(tx, 'owner-inbox.item', itemId, {
        itemId,
        kind: 'question',
        status: 'open',
        visibility: 'owner',
        sourceRole: ceo,
        recipient: ownerAuthor,
        conversationId: ownerConv,
        scope: 'world',
        worldId: world.worldId,
        sourceId: qMsgId,
        body: `owner question ${i}`,
      });
      return { commandId: `cmd-oi-${i}`, commitSequence: tx.commitSequence, status: 'applied', result: {} };
    });
  }

  const gapAfter = watermark(db);

  // Seed group conversation: processed + 5 in-flight messages with multiple recipients (deliveries).
  const groupRecipients = roles.slice(0, 3);
  for (let i = 0; i < 35; i++) {
    const msgId = `grp-m-${i}`;
    const isInFlight = i >= 30;
    writer.commit({ protocolMajor: 1, method: 'test.seedGrp', target: world, commandId: `cmd-grp-${i}`, params: {} }, owner, tx => {
      putRow(tx, 'conversations.message', msgId, {
        messageId: msgId,
        conversationId: groupConv,
        sender: ceoAuthor,
        recipients: groupRecipients,
        body: `group post ${i}`,
        commandId: `cmd-grp-${i}`,
        commitSequence: tx.commitSequence,
        memberVersion: 1,
        scope: 'world',
        worldId: world.worldId,
      });
      for (const rec of groupRecipients) {
        const deliv: RecipientReceipt = {
          messageId: msgId,
          recipient: rec,
          memberVersion: 1,
          status: isInFlight ? 'received' : 'consumed',
          commitSequence: tx.commitSequence,
        };
        putRow(tx, 'conversations.delivery', JSON.stringify([msgId, rec.roleId]), deliv as unknown as Record<string, unknown>);
      }
      return { commandId: `cmd-grp-${i}`, commitSequence: tx.commitSequence, status: 'applied', result: {} };
    });
  }

  return { db, ceo, ownerConv, groupConv, gapAfter };
}

function countChatOutputs(entries: readonly { mailState?: string; deliveries?: readonly unknown[] }[]) {
  return entries.length + entries.reduce((sum, entry) => sum + (entry.deliveries?.length ?? 0), 0);
}

describe('group mailbox read and subscribe bounded work', () => {
  it('bounds rowsReturned and keeps queryCalls invariant across role scales for scoped, group, and whole reads', () => {
    const small = seedChatWorld(3, 5);
    const large = seedChatWorld(20, 15);
    try {
      const mSmall = createSqlCounter(small.db);
      const mLarge = createSqlCounter(large.db);

      const ownerSmall = mSmall(() => readGroupMailbox(small.db, ownerViewer, { role: small.ceo, conversationId: small.ownerConv, snapshotId: 'r1' }));
      const ownerLarge = mLarge(() => readGroupMailbox(large.db, ownerViewer, { role: large.ceo, conversationId: large.ownerConv, snapshotId: 'r2' }));
      expect(ownerSmall.result.entries).toHaveLength(100);
      expect(ownerSmall.result.position.complete).toBe(false);
      expect(ownerSmall.rowsReturned).toBeLessThanOrEqual(countChatOutputs(ownerSmall.result.entries) + 40);
      expect(ownerLarge.rowsReturned).toBeLessThanOrEqual(countChatOutputs(ownerLarge.result.entries) + 40);
      expect(ownerSmall.queryCalls).toBe(ownerLarge.queryCalls);

      // Consolidated reveal message must remain suppressed when blindReply is visible.
      expect(ownerSmall.result.entries.some(e => e.kind === 'message' && e.value.messageId === 'msg-reveal-1')).toBe(false);

      const groupSmall = mSmall(() => readGroupMailbox(small.db, ownerViewer, { role: small.ceo, conversationId: small.groupConv, snapshotId: 'g1' }));
      const groupLarge = mLarge(() => readGroupMailbox(large.db, ownerViewer, { role: large.ceo, conversationId: large.groupConv, snapshotId: 'g2' }));
      expect(groupSmall.result.entries).toHaveLength(35);
      expect(countChatOutputs(groupSmall.result.entries)).toBe(35 + 35 * 3);
      expect(groupSmall.rowsReturned).toBeLessThanOrEqual(countChatOutputs(groupSmall.result.entries) + 40);
      expect(groupSmall.queryCalls).toBe(groupLarge.queryCalls);

      const wholeSmall = mSmall(() => readGroupMailbox(small.db, ownerViewer, { role: small.ceo, snapshotId: 'w1' }));
      const wholeLarge = mLarge(() => readGroupMailbox(large.db, ownerViewer, { role: large.ceo, snapshotId: 'w2' }));
      expect(wholeSmall.result.entries).toHaveLength(100);
      expect(wholeSmall.rowsReturned).toBeLessThanOrEqual(countChatOutputs(wholeSmall.result.entries) + 40);
      expect(wholeLarge.rowsReturned).toBeLessThanOrEqual(countChatOutputs(wholeLarge.result.entries) + 40);
      expect(wholeSmall.queryCalls).toBe(wholeLarge.queryCalls);

      // Subscribe cold + gap catchup.
      const subColdSmall = mSmall(() => subscribeGroupMailbox(small.db, ownerViewer, {
        role: small.ceo, conversationId: small.ownerConv, after: { commitSequence: 0, atCommitEnd: true },
      }));
      const subColdLarge = mLarge(() => subscribeGroupMailbox(large.db, ownerViewer, {
        role: large.ceo, conversationId: large.ownerConv, after: { commitSequence: 0, atCommitEnd: true },
      }));
      expect(subColdSmall.result.entries).toHaveLength(100);
      expect(subColdSmall.result.caughtUp).toBe(false);
      expect(subColdSmall.rowsReturned).toBeLessThanOrEqual(countChatOutputs(subColdSmall.result.entries) + 12);
      expect(subColdLarge.rowsReturned).toBeLessThanOrEqual(countChatOutputs(subColdLarge.result.entries) + 12);
      expect(subColdSmall.queryCalls).toBe(subColdLarge.queryCalls);

      // Blind reply entry must carry consolidated reveal delivery status & position order.
      const blindEntry = subColdSmall.result.entries.find(e => e.kind === 'blindReply');
      expect(blindEntry).toBeDefined();
      expect(blindEntry?.kind === 'blindReply' && blindEntry.mailState).toBe('processed');

      const gapWholeSmall = mSmall(() => subscribeGroupMailbox(small.db, ownerViewer, {
        role: small.ceo, after: { commitSequence: small.gapAfter, atCommitEnd: true },
      }));
      const gapWholeLarge = mLarge(() => subscribeGroupMailbox(large.db, ownerViewer, {
        role: large.ceo, after: { commitSequence: large.gapAfter, atCommitEnd: true },
      }));
      expect(gapWholeSmall.result.entries).toHaveLength(35);
      expect(gapWholeSmall.result.caughtUp).toBe(true);
      expect(gapWholeSmall.rowsReturned).toBeLessThanOrEqual(countChatOutputs(gapWholeSmall.result.entries) + 12);
      expect(gapWholeSmall.queryCalls).toBe(gapWholeLarge.queryCalls);

      // Pagination completeness on owner mailbox.
      const nextCursor = ownerSmall.result.position.nextCursor;
      expect(nextCursor).toBeTypeOf('string');
      const ownerPage2 = readGroupMailbox(small.db, ownerViewer, {
        role: small.ceo, conversationId: small.ownerConv, ...(nextCursor !== undefined && { cursor: nextCursor }), snapshotId: 'r1-p2',
      });
      expect(ownerPage2.position.complete).toBe(true);
      expect(ownerPage2.entries.length + ownerSmall.result.entries.length).toBeGreaterThan(100);
    } finally {
      small.db.close();
      large.db.close();
    }
  });
});
