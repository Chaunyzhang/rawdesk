import { randomUUID } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthenticatedCaller, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import {
  type BlindReplyView,
  type ConversationEntry,
  type ConversationSnapshot,
  type ConversationUpdate,
  type ExclusivePosition,
  type Message,
  type MessageAuthor,
  type RoleAddress,
  type WireCommandEnvelope,
  type WorkspaceRef,
} from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { queuedDelivery } from '@rawdesk/conversations/delivery';
import { readGroupMailbox, subscribeGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { batchWorldTransactions, worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailboxReaders } from '../../../src/runtime/mail-routes.js';
import { worldReaders } from '../../../src/runtime/readers.js';
import { RoundUpdates } from '../../../src/runtime/round-updates.js';
import { conversationViewer, readWorldView } from '../../../src/runtime/world-views.js';

const world = { deviceId: 'mac-g11', instanceId: 'inst-g11', worldId: 'world-g11' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const workspace: WorkspaceRef = { ownerDeviceId: world.deviceId, rootId: 'studio', relativePath: '.' };
const rawRole: RoleAddress = { ...world, roleId: 'raw' };
const pmRole: RoleAddress = { ...world, roleId: 'pm' };
const leaderRole: RoleAddress = { ...world, roleId: 'leader' };
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const roleAuthor = (role: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: role.roleId });
const ownerCaller: AuthenticatedCaller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const roleCaller = (role: RoleAddress): AuthenticatedCaller => ({ source: host, principal: 'role', subjectId: role.roleId, sourceGeneration: 1 });
const ownerViewer = { author: ownerAuthor, trustedOwner: true };

const validateSnapshot = getValidator('#/definitions/ConversationSnapshot');
const validateUpdate = getValidator('#/definitions/ConversationUpdate');

const openDbs: DatabaseSync[] = [];

afterEach(() => {
  while (openDbs.length) {
    try { openDbs.pop()?.close(); } catch {}
  }
});

function createDb(): DatabaseSync {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  openDbs.push(db);
  return db;
}

function wire(method: string, target: RoleAddress | typeof world, commandId: string, params: Record<string, unknown> = {}, expectedVersion?: number): WireCommandEnvelope {
  return {
    protocolMajor: 1,
    commandId,
    method,
    target,
    params,
    ...(expectedVersion !== undefined && { expectedVersion }),
  };
}

function txReader(db: DatabaseSync): Pick<TransactionReader, 'world' | 'readRow'> {
  const stmt = db.prepare('SELECT version, value_json FROM current_rows WHERE domain = ? AND id = ?');
  return {
    world,
    readRow(ref) {
      const r = stmt.get(ref.domain, ref.id) as { version?: unknown; value_json?: unknown } | undefined;
      return r && { version: Number(r.version), value: JSON.parse(String(r.value_json)) };
    },
  };
}

function seedRoles(db: DatabaseSync, extraRoleIds: string[] = []) {
  const roleIds = ['raw', 'pm', 'leader', ...extraRoleIds];
  const writer = worldTransactions(db, world);
  writer.commit(wire('fixture.seed', world, 'seed-roles'), ownerCaller, tx => {
    tx.apply({
      rows: [
        {
          ref: { domain: 'organization.world', id: world.worldId },
          expectedVersion: 0,
          next: { version: 1, value: { office: workspace, roleIds } },
        },
        ...roleIds.map(roleId => ({
          ref: { domain: 'organization.role', id: roleId },
          expectedVersion: 0,
          next: { version: 1, value: { displayName: roleId, scope: 'world', worldId: world.worldId } },
        })),
        {
          ref: { domain: 'conversations.membership', id: 'jury' },
          expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, roleAuthor(rawRole), roleAuthor(pmRole), roleAuthor(leaderRole)], collector: roleAuthor(pmRole) } },
        },
        {
          ref: { domain: 'conversations.membership', id: 'chat-main' },
          expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, roleAuthor(rawRole), roleAuthor(pmRole), roleAuthor(leaderRole)] } },
        },
      ],
    });
    return { status: 'applied', commandId: 'seed-roles', result: {}, commitSequence: tx.commitSequence };
  });
  return writer;
}

function applyDirectMessage(
  tx: WriteTransaction,
  messageId: string,
  conversationId: string,
  sender: MessageAuthor,
  recipients: RoleAddress[],
  body: string,
  memberVersion = 1,
) {
  const decision = sendMessage(
    wire('conversation.send', world, `cmd-${messageId}`, {
      messageId,
      conversationId,
      body,
      recipients,
      scope: 'world',
      worldId: world.worldId,
      memberVersion,
    }) as never,
    {
      workspace,
      sender,
      hasRole: () => true,
      commitSequence: tx.commitSequence,
      membership: {
        version: memberVersion,
        value: {
          kind: 'group',
          members: [ownerAuthor, sender, ...recipients.map(roleAuthor)],
          ...(conversationId === 'jury' && { collector: roleAuthor(pmRole) }),
        },
      },
    },
  );
  tx.apply(decision.changes);
}

function assertValidSnapshot(snap: ConversationSnapshot) {
  expect(validateSnapshot(snap), JSON.stringify(validateSnapshot.errors)).toBe(true);
}

function assertValidUpdate(upd: ConversationUpdate) {
  expect(validateUpdate(upd), JSON.stringify(validateUpdate.errors)).toBe(true);
}

function makeOwnerItem(
  itemId: string,
  conversationId: string,
  sourceRole: RoleAddress,
  recipient: MessageAuthor,
  body: string,
  createdAtMs: number,
  kind: 'question' | 'system' = 'question',
  status: 'open' | 'resolved' = 'open',
) {
  return {
    itemId,
    kind,
    visibility: 'world' as const,
    scope: 'world' as const,
    worldId: world.worldId,
    sourceRole,
    recipient,
    conversationId,
    sourceId: `src-${itemId}`,
    body,
    createdAtMs,
    status,
    responses: [],
  };
}

function seedRoundEndWithReply(
  tx: WriteTransaction,
  role: RoleAddress,
  attemptId: string,
  sourceId: string,
  roundSeq: number,
  body: string,
  conversationId = 'chat-main',
) {
  const round = {
    role,
    attemptId,
    roundId: `round-${attemptId}`,
    sessionId: 'sess-1',
    occupancyGeneration: 1,
  };
  tx.apply({
    rows: [
      {
        ref: { domain: 'occupancy.attempt', id: attemptId },
        expectedVersion: 0,
        next: {
          version: 1,
          value: {
            binding: {
              round,
              scope: 'world',
              worldId: world.worldId,
              settingsVersion: 'v1',
            },
            state: 'idle',
            reason: 'completed',
            terminalSourceId: sourceId,
          },
        },
      },
      {
        ref: { domain: 'execution.finalEvidence', id: sourceId },
        expectedVersion: 0,
        next: {
          version: 1,
          value: {
            kind: 'reply',
            holder: host,
            sourceId,
            round,
            scope: 'world',
            worldId: world.worldId,
            settingsVersion: 'v1',
            conversationId,
            commandId: `cmd-${sourceId}`,
            occurredAtMs: 1000 + roundSeq,
            body,
          },
        },
      },
    ],
  });
}

describe('Task-G11 unit proofs: pagination, subscribe split, cursor validation & isolation', () => {
  it('pages 250 mixed entries into 100/100/50 DESC across pages & ASC within page, matching world-views and read-worker/mail-routes', async () => {
    const db = createDb();
    const writer = seedRoles(db);
    const reader = txReader(db);
    let seqIdx = 0;

    // Seed 250 entries across mixed commits & categories (messages, roundReplies, blindReplies, ownerItems)
    const expectedIdsAsc: string[] = [];
    const batched = batchWorldTransactions(db, world);
    // Do 200 messages + 20 roundReplies + 15 blindReplies + 15 ownerItems in 50 batches (5 entries each) -> total 250 entries.
    for (let batch = 0; batch < 50; batch++) {
      // 4 messages per batch = 200 messages
      for (let j = 0; j < 4; j++) {
        const idx = ++seqIdx;
        const messageId = `msg-${String(idx).padStart(4, '0')}`;
        expectedIdsAsc.push(`message:${messageId}`);
        batched.commit(wire('conversation.send', world, `send-${idx}`), ownerCaller, tx => {
          applyDirectMessage(tx, messageId, 'chat-main', roleAuthor(rawRole), [pmRole], `正文-${idx}`);
          return { status: 'applied', commandId: `send-${idx}`, result: {}, commitSequence: tx.commitSequence };
        });
      }
      // 5th entry rotates across roundReply (20), blindReply (15), ownerItem (15)
      const idx = ++seqIdx;
      if (batch < 20) {
        const attemptId = `att-${batch}`;
        const sourceId = `src-${batch}`;
        expectedIdsAsc.push(`roundReply:${sourceId}`);
        batched.commit(wire('fixture.reply', world, `rep-${batch}`), ownerCaller, tx => {
          seedRoundEndWithReply(tx, pmRole, attemptId, sourceId, batch + 1, `回复-${idx}`, 'chat-main');
          return { status: 'applied', commandId: `rep-${batch}`, result: {}, commitSequence: tx.commitSequence };
        });
      } else if (batch < 35) {
        const replyId = `br-${String(batch).padStart(2, '0')}`;
        expectedIdsAsc.push(`blindReply:${replyId}`);
        batched.commit(wire('conversation.send', world, `br-cmd-${batch}`), roleCaller(rawRole), tx => {
          const blind: BlindReplyView = {
            conversationId: 'jury',
            replyId,
            memberVersion: 1,
            author: roleAuthor(rawRole),
            collector: roleAuthor(pmRole),
            body: `盲评-${idx}`,
            sourceRefs: [],
            receipt: { commandId: `br-cmd-${batch}`, commitSequence: tx.commitSequence },
          };
          tx.apply({
            rows: [{
              ref: { domain: 'conversations.blindReply', id: JSON.stringify(['jury', replyId]) },
              expectedVersion: 0,
              next: { version: 1, value: blind as unknown as Record<string, unknown> },
            }],
          });
          return { status: 'applied', commandId: `br-cmd-${batch}`, result: {}, commitSequence: tx.commitSequence };
        });
      } else {
        const itemId = `item-${String(batch).padStart(2, '0')}`;
        expectedIdsAsc.push(`ownerItem:${itemId}`);
        batched.commit(wire('inbox.create', world, `item-cmd-${batch}`), roleCaller(rawRole), tx => {
          tx.apply({
            rows: [{
              ref: { domain: 'owner-inbox.item', id: itemId },
              expectedVersion: 0,
              next: {
                version: 1,
                value: makeOwnerItem(itemId, 'chat-main', rawRole, roleAuthor(pmRole), `待办-${idx}`, 2000 + batch),
              },
            }],
          });
          return { status: 'applied', commandId: `item-cmd-${batch}`, result: {}, commitSequence: tx.commitSequence };
        });
      }
    }
    batched.flush();

    const snapWorker = snapshotReader(db);
    const idOf = (e: ConversationEntry) =>
      e.kind === 'message' ? `message:${e.value.messageId}`
        : e.kind === 'roundReply' ? `roundReply:${e.value.sourceId}`
          : e.kind === 'blindReply' ? `blindReply:${e.value.replyId}`
            : `ownerItem:${e.value.itemId}`;

    // Page 1 via world-views AND via read-worker/mail-routes
    const page1 = readWorldView(db, reader, {
      request: wire('conversation.read', pmRole, 'read-p1', {}),
      caller: ownerCaller,
      trustedOwner: true,
    }) as ConversationSnapshot;
    const workerP1 = snapWorker({ mailbox: { roleId: pmRole.roleId, viewer: ownerViewer, snapshotId: 'read-p1', filter: {} } }).conversationSnapshot!;
    expect(page1.entries).toEqual(workerP1.entries);
    expect(page1.position.watermark).toBe(watermark(db));
    assertValidSnapshot(page1);
    expect(page1.entries).toHaveLength(100);
    expect(page1.position.complete).toBe(false);
    expect(page1.position.nextCursor).toBeTypeOf('string');
    expect(page1.resumeAfter).toEqual({ commitSequence: watermark(db), atCommitEnd: true });
    expect(page1.entries.map(idOf)).toEqual(expectedIdsAsc.slice(150, 250));

    // While paging page 2 & page 3, append a new post-W entry AND complete one pre-W entry AND update an ownerItem.
    // Page 2 & 3 MUST keep watermark = W, include the 150 older items only, yet reflect live completion & card state!
    const W = page1.position.watermark;
    const oldMsgId = 'msg-0004';
    const oldItemId = 'item-36';
    writer.commit(wire('fixture.live-during-page', world, 'live-1'), ownerCaller, tx => {
      applyDirectMessage(tx, 'msg-after-w', 'chat-main', roleAuthor(rawRole), [pmRole], '分页期间新信');
      tx.apply({
        rows: [
          {
            ref: { domain: 'owner-inbox.item', id: oldItemId },
            expectedVersion: 1,
            next: {
              version: 2,
              value: {
                ...reader.readRow({ domain: 'owner-inbox.item', id: oldItemId })!.value,
                status: 'resolved',
                resolution: 'answered',
              },
            },
          },
        ],
      });
      return { status: 'applied', commandId: 'live-1', result: {}, commitSequence: tx.commitSequence };
    });
    // Simulate G15 physical deletion/completion of oldMsgId while keeping memory & completion position
    db.exec('BEGIN');
    db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.delivery' AND id = ?").run(JSON.stringify([oldMsgId, pmRole.roleId]));
    db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.message' AND id = ?").run(oldMsgId);
    db.prepare('INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal) VALUES (?, ?, ?, ?, ?)')
      .run(world.worldId, oldMsgId, 'chat-main', W + 2, 0);
    db.prepare('UPDATE world_state SET commit_sequence = ?').run(W + 2);
    db.exec('COMMIT');

    // Also prove mailHandlers / mailboxReaders route matches
    const p2Route = await (async () => {
      for await (const x of mailboxReaders['conversation.read']!(
        wire('conversation.read', pmRole, 'read-p2', { cursor: page1.position.nextCursor! }),
        { world: () => ({ read: async (q: Parameters<typeof snapWorker>[0]) => snapWorker(q) }), caller: ownerCaller, signal: new AbortController().signal } as never,
      )) return x as ConversationSnapshot;
      throw new Error('missing p2');
    })();
    assertValidSnapshot(p2Route);
    expect(p2Route.entries).toHaveLength(100);
    expect(p2Route.position.watermark).toBe(W);
    expect(p2Route.position.complete).toBe(false);
    expect(p2Route.entries.map(idOf)).toEqual(expectedIdsAsc.slice(50, 150));

    const page3 = readGroupMailbox(db, ownerViewer, { role: pmRole, cursor: p2Route.position.nextCursor! });
    assertValidSnapshot(page3);
    expect(page3.entries).toHaveLength(50);
    expect(page3.position.watermark).toBe(W);
    expect(page3.position.complete).toBe(true);
    expect(page3.position.nextCursor).toBeUndefined();
    expect(page3.entries.map(idOf)).toEqual(expectedIdsAsc.slice(0, 50));

    // Deleted pre-W message on page 3 reflects processed + empty deliveries at live state
    const completedEntry = page3.entries.find(e => e.kind === 'message' && e.value.messageId === oldMsgId)!;
    expect(completedEntry.kind === 'message' && completedEntry.mailState).toBe('processed');
    expect(completedEntry.kind === 'message' && completedEntry.deliveries).toEqual([]);

    // Resume live subscribe from page1.resumeAfter sees new post-W message, updated card, AND completion of oldMsgId!
    const delta = subscribeGroupMailbox(db, ownerViewer, { role: pmRole, after: page1.resumeAfter });
    assertValidUpdate(delta);
    expect(delta.caughtUp).toBe(true);
    expect(delta.entries.some(e => e.kind === 'message' && e.value.messageId === 'msg-after-w')).toBe(true);
    expect(delta.entries.some(e => e.kind === 'ownerItem' && e.value.itemId === oldItemId && e.value.status === 'resolved')).toBe(true);
    expect(delta.entries.some(e => e.kind === 'message' && e.value.messageId === oldMsgId && e.mailState === 'processed' && e.deliveries?.length === 0)).toBe(true);

    // Late delivery receipt cannot flip processed back to inFlight
    writer.commit(wire('fixture.late-delivery', world, 'late-rcpt'), ownerCaller, tx => {
      const receipt = queuedDelivery({
        messageId: oldMsgId, conversationId: 'chat-main', memberVersion: 1, body: '迟到',
        sender: roleAuthor(rawRole), recipients: [pmRole], commandId: 'send-4', commitSequence: 2, scope: 'world', worldId: world.worldId,
      } as Message, pmRole);
      tx.apply({
        rows: [{
          ref: { domain: 'conversations.delivery', id: JSON.stringify([oldMsgId, pmRole.roleId]) },
          expectedVersion: 0,
          next: { version: 1, value: { ...receipt, status: 'received', commitSequence: tx.commitSequence } },
        }],
      });
      return { status: 'applied', commandId: 'late-rcpt', result: {}, commitSequence: tx.commitSequence };
    });
    const recheck = readGroupMailbox(db, ownerViewer, { role: pmRole, cursor: p2Route.position.nextCursor! });
    const reEntry = recheck.entries.find(e => e.kind === 'message' && e.value.messageId === oldMsgId)!;
    expect(reEntry.kind === 'message' && reEntry.mailState).toBe('processed');
    expect(reEntry.kind === 'message' && reEntry.deliveries).toEqual([]);
    expect(reEntry.position).toEqual(completedEntry.position);
    const afterCompletionSub = subscribeGroupMailbox(db, ownerViewer, { role: pmRole, after: reEntry.position });
    expect(afterCompletionSub.entries).toEqual([]);
    expect(afterCompletionSub.caughtUp).toBe(true);
  });

  it('projects message and roundReply bodies exclusively from memory.original and omits entries missing originals', () => {
    const db = createDb();
    const writer = seedRoles(db);

    writer.commit(wire('conversation.send', world, 'orig-only-1'), ownerCaller, tx => {
      applyDirectMessage(tx, 'm-orig-body', 'chat-main', roleAuthor(rawRole), [pmRole], '权威记忆正文');
      applyDirectMessage(tx, 'm-missing-orig', 'chat-main', roleAuthor(rawRole), [pmRole], '待删记忆正文');
      seedRoundEndWithReply(tx, pmRole, 'att-orig', 'src-orig', 1, '权威轮回复记忆');
      return { status: 'applied', commandId: 'orig-only-1', result: {}, commitSequence: tx.commitSequence };
    });

    // Mutate live conversations.message & execution.finalEvidence bodies, and delete memory.original for m-missing-orig
    const missingMap = db.prepare('SELECT record_id FROM memory_message_map WHERE message_id = ?').get('m-missing-orig') as { record_id: string };
    db.exec('BEGIN');
    const liveMsg = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain = 'conversations.message' AND id = ?").get('m-orig-body') as { value_json: string }).value_json));
    db.prepare("UPDATE current_rows SET value_json = ? WHERE domain = 'conversations.message' AND id = ?")
      .run(JSON.stringify({ ...liveMsg, body: '篡改信件正文' }), 'm-orig-body');
    const liveEv = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain = 'execution.finalEvidence' AND id = ?").get('src-orig') as { value_json: string }).value_json));
    db.prepare("UPDATE current_rows SET value_json = ? WHERE domain = 'execution.finalEvidence' AND id = ?")
      .run(JSON.stringify({ ...liveEv, body: '篡改证据正文' }), 'src-orig');
    db.prepare("DELETE FROM current_rows WHERE domain = 'memory.original' AND id = ?").run(missingMap.record_id);
    db.exec('COMMIT');

    const snap = readGroupMailbox(db, ownerViewer, { role: pmRole });
    const msgEntry = snap.entries.find(e => e.kind === 'message' && e.value.messageId === 'm-orig-body');
    expect(msgEntry && msgEntry.kind === 'message' && msgEntry.value.body).toBe('权威记忆正文');
    expect(msgEntry && msgEntry.kind === 'message' && msgEntry.mailState).toBe('inFlight');
    expect(snap.entries.some(e => e.kind === 'message' && e.value.messageId === 'm-missing-orig')).toBe(false);

    const rrEntry = snap.entries.find(e => e.kind === 'roundReply' && e.key.sourceId === 'src-orig');
    expect(rrEntry && rrEntry.kind === 'roundReply' && rrEntry.value.body).toBe('权威轮回复记忆');
  });

  it('orders all 4 entry kinds in one commit, pages pure non-message entries (no message rows), and returns clean empty page', () => {
    const db = createDb();
    const writer = seedRoles(db);

    // 1. Empty mailbox page
    const empty = readGroupMailbox(db, ownerViewer, { role: pmRole });
    assertValidSnapshot(empty);
    expect(empty.entries).toEqual([]);
    expect(empty.position.complete).toBe(true);
    expect(empty.position.nextCursor).toBeUndefined();
    expect(empty.resumeAfter).toEqual({ commitSequence: empty.position.watermark, atCommitEnd: true });

    // 2. Single commit producing all 4 kinds: message, roundReply, blindReply, ownerItem
    writer.commit(wire('fixture.four-kinds', world, 'four-1'), roleCaller(rawRole), tx => {
      applyDirectMessage(tx, 'm-same-commit', 'jury', roleAuthor(rawRole), [pmRole], '同笔普通信');
      seedRoundEndWithReply(tx, pmRole, 'att-same', 'src-same', 1, '同笔轮终回复', 'jury');
      tx.apply({
        rows: [
          {
            ref: { domain: 'owner-inbox.item', id: 'item-same' },
            expectedVersion: 0,
            next: {
              version: 1,
              value: makeOwnerItem('item-same', 'jury', rawRole, roleAuthor(pmRole), '同笔事项', 5000),
            },
          },
          {
            ref: { domain: 'conversations.blindReply', id: JSON.stringify(['jury', 'br-same']) },
            expectedVersion: 0,
            next: {
              version: 1,
              value: {
                conversationId: 'jury',
                replyId: 'br-same',
                memberVersion: 1,
                author: roleAuthor(rawRole),
                collector: roleAuthor(pmRole),
                body: '同笔盲评',
                sourceRefs: [],
                receipt: { commandId: 'four-1', commitSequence: tx.commitSequence },
              },
            },
          },
        ],
      });
      return { status: 'applied', commandId: 'four-1', result: {}, commitSequence: tx.commitSequence };
    });

    const sameSnap = readGroupMailbox(db, ownerViewer, { role: pmRole, conversationId: 'jury' });
    assertValidSnapshot(sameSnap);
    expect(sameSnap.entries.map(e => e.kind)).toEqual(['message', 'roundReply', 'blindReply', 'ownerItem']);
    expect(sameSnap.entries.map(e => e.createdPosition.ordinal)).toEqual([0, 1, 2, 3]);

    // 3. Dedicated role (`leaderRole`) receives 105 pure non-message entries (roundReply + ownerItem + blindReply), 0 messages
    const batched = batchWorldTransactions(db, world);
    for (let i = 0; i < 105; i++) {
      batched.commit(wire('fixture.non-msg', world, `nm-${i}`), ownerCaller, tx => {
        if (i % 3 === 0) {
          seedRoundEndWithReply(tx, leaderRole, `nm-att-${i}`, `nm-src-${i}`, i + 1, `非消息回复-${i}`, 'jury');
        } else if (i % 3 === 1) {
          tx.apply({
            rows: [{
              ref: { domain: 'owner-inbox.item', id: `nm-item-${i}` },
              expectedVersion: 0,
              next: {
                version: 1,
                value: makeOwnerItem(`nm-item-${i}`, 'jury', rawRole, roleAuthor(leaderRole), `非消息事项-${i}`, 6000 + i),
              },
            }],
          });
        } else {
          tx.apply({
            rows: [{
              ref: { domain: 'conversations.blindReply', id: JSON.stringify(['jury', `nm-br-${String(i).padStart(3, '0')}`]) },
              expectedVersion: 0,
              next: {
                version: 1,
                value: {
                  conversationId: 'jury',
                  replyId: `nm-br-${String(i).padStart(3, '0')}`,
                  memberVersion: 1,
                  author: roleAuthor(leaderRole),
                  collector: roleAuthor(pmRole),
                  body: `非消息盲评-${i}`,
                  sourceRefs: [],
                  receipt: { commandId: `nm-${i}`, commitSequence: tx.commitSequence },
                },
              },
            }],
          });
        }
        return { status: 'applied', commandId: `nm-${i}`, result: {}, commitSequence: tx.commitSequence };
      });
    }
    batched.flush();

    const nonMsgP1 = readGroupMailbox(db, ownerViewer, { role: leaderRole, conversationId: 'jury' });
    assertValidSnapshot(nonMsgP1);
    expect(nonMsgP1.entries).toHaveLength(100);
    expect(nonMsgP1.entries.some(e => e.kind === 'message')).toBe(false);
    expect(nonMsgP1.position.complete).toBe(false);

    const nonMsgP2 = readGroupMailbox(db, ownerViewer, {
      role: leaderRole,
      conversationId: 'jury',
      cursor: nonMsgP1.position.nextCursor!,
    });
    assertValidSnapshot(nonMsgP2);
    // 1 earlier blindReply (`br-same`) on `jury` + 105 pure non-message entries = 106 total (0 messages).
    expect(nonMsgP2.entries).toHaveLength(6);
    expect(nonMsgP2.entries.some(e => e.kind === 'message')).toBe(false);
    expect(nonMsgP2.position.complete).toBe(true);
  });

  it('splits a 101-item single commit cleanly without dividing a co-ordinal roundReply+roundChange pair or duplicating on reconnect', async () => {
    const db = createDb();
    const writer = seedRoles(db);
    const reader = txReader(db);
    const startW = watermark(db);

    // Build ONE commit with 99 messages + 1 roundReply + 1 message (= 101 entries, with a roundReply+roundChange sharing ordinal 99).
    let commitSeq = 0;
    writer.commit(wire('fixture.mega-commit', world, 'mega-1'), ownerCaller, tx => {
      commitSeq = tx.commitSequence;
      for (let i = 0; i < 100; i++) {
        applyDirectMessage(tx, `mega-m-${String(i).padStart(3, '0')}`, 'chat-main', roleAuthor(rawRole), [pmRole], `批消息-${i}`);
      }
      seedRoundEndWithReply(tx, pmRole, 'mega-att', 'mega-src', 1, '同序号轮回复', 'chat-main');
      return { status: 'applied', commandId: 'mega-1', result: {}, commitSequence: tx.commitSequence };
    });

    // Put 99 items first by placing roundReply at index 99 in a 101-item commit check:
    // Actually above created 100 msgs (ordinals 0..99) + 1 roundReply (ordinal 100) + roundChange at ordinal >= 100.
    // Verify BOTH: 100-item split AND co-ordinal boundary when roundReply + roundChange happen at item slot 99 -> total 99 taken instead of splitting!
    const upd1 = readWorldView(db, reader, {
      request: wire('conversation.subscribe', pmRole, 'sub-1', {
        after: { commitSequence: startW, atCommitEnd: true },
        includeRoundActivity: true,
      }),
      caller: ownerCaller,
      trustedOwner: true,
    }) as ConversationUpdate;
    assertValidUpdate(upd1);
    expect(upd1.caughtUp).toBe(false);
    expect(upd1.entries).toHaveLength(100);
    expect(upd1.from).toEqual({ commitSequence: startW, atCommitEnd: true });
    expect(upd1.through).toEqual({ commitSequence: commitSeq, ordinal: 99 });

    // Reconnect from upd1.through gets item #100 (roundReply) + co-ordinal roundChange cleanly and catches up!
    const upd2 = readWorldView(db, reader, {
      request: wire('conversation.subscribe', pmRole, 'sub-2', {
        after: upd1.through,
        includeRoundActivity: true,
      }),
      caller: ownerCaller,
      trustedOwner: true,
    }) as ConversationUpdate;
    assertValidUpdate(upd2);
    expect(upd2.caughtUp).toBe(true);
    expect(upd2.entries.map(e => e.kind)).toEqual(['roundReply']);
    expect(upd2.roundChanges?.some(rc => rc.attemptId === 'mega-att' && rc.state === 'idle')).toBe(true);
    expect(upd2.through).toEqual({ commitSequence: commitSeq, atCommitEnd: true });

    // Also prove co-ordinal boundary at slot 100: insert 1 message (ord=0), 99? Wait: 98 messages (0..97) + 1 roundReply + attempt (shared or >=)
    // Simulate co-ordinal collision directly via chat_round_changes sharing ordinal with roundReply at slot 99:
    const startW2 = watermark(db);
    let seq2 = 0;
    writer.commit(wire('fixture.co-ord', world, 'co-ord-1'), ownerCaller, tx => {
      seq2 = tx.commitSequence;
      for (let i = 0; i < 99; i++) {
        applyDirectMessage(tx, `co-m-${String(i).padStart(3, '0')}`, 'chat-main', roleAuthor(rawRole), [pmRole], `共序-${i}`);
      }
      seedRoundEndWithReply(tx, pmRole, 'co-att', 'co-src', 2, '共序轮回复', 'chat-main');
      return { status: 'applied', commandId: 'co-ord-1', result: {}, commitSequence: tx.commitSequence };
    });
    // Align chat_round_changes row's ordinal to match roundReply ordinal (99) to test atomic co-ordinal boundary handling.
    const rrRow = db.prepare("SELECT published_ordinal FROM memory_entry_roles WHERE role_id = ? AND entry_key = ?")
      .get(pmRole.roleId, JSON.stringify(['co-att', 'co-src'])) as { published_ordinal: number };
    db.prepare('UPDATE chat_round_changes SET ordinal = ? WHERE attempt_id = ?').run(rrRow.published_ordinal, 'co-att');

    const co1 = readWorldView(db, reader, {
      request: wire('conversation.subscribe', pmRole, 'co-1', {
        after: { commitSequence: startW2, atCommitEnd: true },
        includeRoundActivity: true,
      }),
      caller: ownerCaller,
      trustedOwner: true,
    }) as ConversationUpdate;
    expect(co1.caughtUp).toBe(false);
    // Slot 99 (roundReply) + Slot 100 (co-ordinal roundChange) = 2 items would exceed 100 (99 + 2 = 101 > 100), so it stops at 99 entries without splitting the pair!
    expect(co1.entries).toHaveLength(99);
    expect(co1.roundChanges).toBeUndefined();
    expect(co1.through).toEqual({ commitSequence: seq2, ordinal: 98 });

    const co2 = readWorldView(db, reader, {
      request: wire('conversation.subscribe', pmRole, 'co-2', {
        after: co1.through,
        includeRoundActivity: true,
      }),
      caller: ownerCaller,
      trustedOwner: true,
    }) as ConversationUpdate;
    expect(co2.caughtUp).toBe(true);
    expect(co2.entries).toHaveLength(1);
    expect(co2.entries[0]!.kind).toBe('roundReply');
    expect(co2.roundChanges).toMatchObject([{ attemptId: 'co-att', position: { commitSequence: seq2, ordinal: rrRow.published_ordinal } }]);

    // 4+ items sharing the SAME (commitSequence, ordinal) at the 100 boundary are held together as one atomic group;
    // AND A@(c1) -> B@(c2) -> A@(c3) roundChanges deduplicate to strictly ascending [B@(c2), A@(c3)].
    const startW3 = watermark(db);
    let seqGroup = 0;
    let seqA1 = 0;
    let seqB = 0;
    let seqA2 = 0;
    writer.commit(wire('fixture.multi-co-ord', world, 'multi-co-1'), ownerCaller, tx => {
      seqGroup = tx.commitSequence;
      for (let i = 0; i < 98; i++) {
        applyDirectMessage(tx, `mc-m-${String(i).padStart(3, '0')}`, 'chat-main', roleAuthor(rawRole), [pmRole], `多共序-${i}`);
      }
      applyDirectMessage(tx, 'mc-tail-a', 'chat-main', roleAuthor(rawRole), [pmRole], '共序尾A');
      applyDirectMessage(tx, 'mc-tail-b', 'chat-main', roleAuthor(rawRole), [pmRole], '共序尾B');
      seedRoundEndWithReply(tx, pmRole, 'mc-att-1', 'mc-src-1', 3, '共序轮1', 'chat-main');
      seedRoundEndWithReply(tx, pmRole, 'mc-att-2', 'mc-src-2', 4, '共序轮2', 'chat-main');
      return { status: 'applied', commandId: 'multi-co-1', result: {}, commitSequence: tx.commitSequence };
    });
    // Put mc-tail-a, mc-tail-b, and both mc-att-1 & mc-att-2 roundChanges at the same ordinal 98 (right after 0..97)
    db.exec('BEGIN');
    const sharedOrd = 98;
    for (const msgKey of ['mc-tail-a', 'mc-tail-b']) {
      db.prepare("UPDATE memory_entry_roles SET updated_commit_sequence = ?, updated_ordinal = ? WHERE role_id = ? AND category = 'message' AND entry_key = ?")
        .run(seqGroup, sharedOrd, pmRole.roleId, msgKey);
    }
    db.prepare("UPDATE chat_round_changes SET ordinal = ? WHERE attempt_id IN ('mc-att-1', 'mc-att-2') AND commit_sequence = ?")
      .run(sharedOrd, seqGroup);
    db.exec('COMMIT');

    const mco1 = readWorldView(db, reader, {
      request: wire('conversation.subscribe', pmRole, 'mco-1', { after: { commitSequence: startW3, atCommitEnd: true }, includeRoundActivity: true }),
      caller: ownerCaller,
      trustedOwner: true,
    }) as ConversationUpdate;
    expect(mco1.caughtUp).toBe(false);
    expect(mco1.entries).toHaveLength(98);
    expect(mco1.through).toEqual({ commitSequence: seqGroup, ordinal: 97 });

    const mco2 = readWorldView(db, reader, {
      request: wire('conversation.subscribe', pmRole, 'mco-2', { after: mco1.through, includeRoundActivity: true }),
      caller: ownerCaller,
      trustedOwner: true,
    }) as ConversationUpdate;
    expect(mco2.caughtUp).toBe(true);
    expect(mco2.entries.map(e => e.kind === 'message' ? e.value.messageId : e.kind)).toContain('mc-tail-a');
    expect(mco2.entries.map(e => e.kind === 'message' ? e.value.messageId : e.kind)).toContain('mc-tail-b');
    expect(mco2.roundChanges?.filter(rc => rc.attemptId.startsWith('mc-att-')).map(rc => rc.attemptId)).toEqual(['mc-att-1', 'mc-att-2']);

    // Monotonic roundChanges deduplication across A -> B -> A in a single subscribe window
    const beforeMono = watermark(db);
    const roundA = { role: pmRole, attemptId: 'att-mono-a', roundId: 'r-mono-a', sessionId: 's', occupancyGeneration: 1 };
    const roundB = { role: pmRole, attemptId: 'att-mono-b', roundId: 'r-mono-b', sessionId: 's', occupancyGeneration: 1 };
    writer.commit(wire('fixture.mono-a1', world, 'mono-a1'), ownerCaller, tx => {
      seqA1 = tx.commitSequence;
      tx.apply({
        rows: [{
          ref: { domain: 'occupancy.attempt', id: 'att-mono-a' }, expectedVersion: 0,
          next: { version: 1, value: { binding: { round: roundA, scope: 'world', worldId: world.worldId, settingsVersion: 'v1' }, state: 'idle', reason: 'completed', terminalSourceId: 'term-a0' } },
        }],
      });
      return { status: 'applied', commandId: 'mono-a1', result: {}, commitSequence: tx.commitSequence };
    });
    writer.commit(wire('fixture.mono-b', world, 'mono-b'), ownerCaller, tx => {
      seqB = tx.commitSequence;
      tx.apply({
        rows: [{
          ref: { domain: 'occupancy.attempt', id: 'att-mono-b' }, expectedVersion: 0,
          next: { version: 1, value: { binding: { round: roundB, scope: 'world', worldId: world.worldId, settingsVersion: 'v1' }, state: 'idle', reason: 'completed', terminalSourceId: 'term-b0' } },
        }],
      });
      return { status: 'applied', commandId: 'mono-b', result: {}, commitSequence: tx.commitSequence };
    });
    writer.commit(wire('fixture.mono-a2', world, 'mono-a2'), ownerCaller, tx => {
      seqA2 = tx.commitSequence;
      tx.apply({
        rows: [{
          ref: { domain: 'execution.finalEvidence', id: 'ev-mono-a2' }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              kind: 'result', holder: host, sourceId: 'ev-mono-a2', round: roundA, scope: 'world',
              worldId: world.worldId, settingsVersion: 'v1', commandId: 'mono-a2', occurredAtMs: 5000,
              activity: { kind: 'thought' }, body: '补充证据A',
            },
          },
        }],
      });
      return { status: 'applied', commandId: 'mono-a2', result: {}, commitSequence: tx.commitSequence };
    });
    expect(seqA1).toBeLessThan(seqB);
    expect(seqB).toBeLessThan(seqA2);
    const monoUpd = readWorldView(db, reader, {
      request: wire('conversation.subscribe', pmRole, 'mono-sub', { after: { commitSequence: beforeMono, atCommitEnd: true }, includeRoundActivity: true }),
      caller: ownerCaller,
      trustedOwner: true,
    }) as ConversationUpdate;
    expect(monoUpd.roundChanges?.map(rc => [rc.attemptId, rc.position.commitSequence])).toEqual([
      ['att-mono-b', seqB],
      ['att-mono-a', seqA2],
    ]);
  });

  it('rejects invalid or mismatched cursors & after positions, isolates 500 roles cleanly with zero empty steady-state packets, and never mutates state on read', async () => {
    const extraRoles = Array.from({ length: 497 }, (_, i) => `r-${String(i).padStart(3, '0')}`);
    const db = createDb();
    const writer = seedRoles(db, extraRoles);
    const reader = txReader(db);

    // Seed 102 entries in pmRole so nextCursor exists, PLUS 5 'system' owner-inbox items filtered out from pmRole chat card projection
    const batched = batchWorldTransactions(db, world);
    for (let i = 0; i < 102; i++) {
      batched.commit(wire('conversation.send', world, `p-${i}`), ownerCaller, tx => {
        applyDirectMessage(tx, `iso-m-${String(i).padStart(3, '0')}`, 'chat-main', roleAuthor(rawRole), [pmRole], `消息-${i}`);
        if (i < 5) {
          tx.apply({
            rows: [{
              ref: { domain: 'owner-inbox.item', id: `sys-${i}` },
              expectedVersion: 0,
              next: {
                version: 1,
                value: makeOwnerItem(`sys-${i}`, 'chat-main', pmRole, ownerAuthor, `系统卡-${i}`, 9000 + i, 'system'),
              },
            }],
          });
        }
        return { status: 'applied', commandId: `p-${i}`, result: {}, commitSequence: tx.commitSequence };
      });
    }
    batched.flush();

    // Filtered 'system' owner-inbox cards do NOT shrink the 100-item page
    const page = readGroupMailbox(db, ownerViewer, { role: pmRole });
    expect(page.entries).toHaveLength(100);
    expect(page.entries.every(e => e.kind === 'message')).toBe(true);
    expect(page.position.complete).toBe(false);
    const cursor = page.position.nextCursor!;

    // Cursor validation errors (INVALID_ARGUMENT at params.cursor)
    expect(() => readGroupMailbox(db, ownerViewer, { role: pmRole, cursor: 'not-valid-b64!' }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.cursor' }));
    expect(() => readGroupMailbox(db, ownerViewer, { role: pmRole, cursor: cursor + '=' }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.cursor' }));
    expect(() => readGroupMailbox(db, ownerViewer, { role: rawRole, cursor }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.cursor' }));
    expect(() => readGroupMailbox(db, ownerViewer, { role: pmRole, conversationId: 'chat-main', cursor }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.cursor' }));
    expect(() => readGroupMailbox(db, ownerViewer, { role: pmRole, includeRoundActivity: true, cursor }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.cursor' }));
    expect(() => readGroupMailbox(db, { author: roleAuthor(pmRole), trustedOwner: false }, { role: pmRole, cursor }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.cursor' }));

    // Tampered future watermark cursor rejected
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { watermark: number };
    const futureCursor = Buffer.from(JSON.stringify({ ...decoded, watermark: watermark(db) + 50 }), 'utf8').toString('base64url');
    expect(() => readGroupMailbox(db, ownerViewer, { role: pmRole, cursor: futureCursor }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.cursor' }));

    // ExclusivePosition validation errors (INVALID_ARGUMENT at params.after)
    for (const badAfter of [
      undefined,
      { afterSequence: 1 },
      { commitSequence: 1 },
      { commitSequence: 1, ordinal: 0, atCommitEnd: true },
      { commitSequence: -1, atCommitEnd: true },
      { commitSequence: 1, ordinal: -1 },
    ]) {
      expect(() => subscribeGroupMailbox(db, ownerViewer, { role: pmRole, after: badAfter as ExclusivePosition }))
        .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.after' }));
    }

    // Live worldReaders stream: unrelated commit among 500 roles yields ZERO steady-state empty packets!
    const launch = `launch-${randomUUID()}`;
    const worldChangeAc = new AbortController();
    const roundUpdates = new RoundUpdates(() => {});
    const readers = worldReaders(
      { instance: host, launch } as never,
      { localOwner: (c: AuthenticatedCaller) => c.principal === 'owner' && c.sourceGeneration === 1 } as never,
      {
        finalReader: () => ({
          request: async (q: { request: WireCommandEnvelope; caller: AuthenticatedCaller; trustedOwner: boolean }) =>
            readWorldView(db, reader, q, roundUpdates),
        }),
      } as never,
    );
    const subController = new AbortController();
    const iter = readers['conversation.subscribe']!(
      wire('conversation.subscribe', pmRole, 'sub-500', { after: page.resumeAfter, includeRoundActivity: false }),
      {
        caller: ownerCaller,
        signal: subController.signal,
        world: () => ({ changed: worldChangeAc.signal }),
      } as never,
    )[Symbol.asyncIterator]();

    const channel = new BroadcastChannel(launch + '/' + world.worldId);
    try {
      // Initial caught-up empty confirmation emitted once
      const first = await iter.next();
      expect(first.done).toBe(false);
      expect(first.value).toEqual({
        entries: [],
        from: page.resumeAfter,
        through: page.resumeAfter,
        caughtUp: true,
      });

      // Pull next update in background; unrelated commits must NOT resolve it!
      const nextPromise = iter.next();

      // Write 5 unrelated commits touching role `r-499`, then immediately write one relevant commit to pmRole;
      // subscriber MUST NOT emit any steady-state empty packet on the 5 unrelated wakes, so nextPromise resolves directly to rel-m-1!
      for (let u = 0; u < 5; u++) {
        writer.commit(wire('conversation.send', world, `unrel-${u}`), ownerCaller, tx => {
          applyDirectMessage(tx, `unrel-m-${u}`, 'unrelated-conv', roleAuthor({ ...world, roleId: 'r-498' }), [{ ...world, roleId: 'r-499' }], '无关消息');
          return { status: 'applied', commandId: `unrel-${u}`, result: {}, commitSequence: tx.commitSequence };
        });
        channel.postMessage({ kind: 'committed' });
      }

      // Now send ONE relevant message to pmRole -> wakes and delivers the single entry without prior empty packets
      writer.commit(wire('conversation.send', world, 'rel-1'), ownerCaller, tx => {
        applyDirectMessage(tx, 'rel-m-1', 'chat-main', roleAuthor(rawRole), [pmRole], '相关消息');
        return { status: 'applied', commandId: 'rel-1', result: {}, commitSequence: tx.commitSequence };
      });
      channel.postMessage({ kind: 'committed' });

      const relevant = await nextPromise;
      expect(relevant.done).toBe(false);
      const upd = relevant.value as ConversationUpdate;
      expect(upd.entries).toHaveLength(1);
      expect(upd.entries[0]!.kind === 'message' && upd.entries[0]!.value.messageId).toBe('rel-m-1');
    } finally {
      subController.abort();
      channel.close();
      await iter.next().catch(() => {});
    }

    // Verify reading never altered deliveries, wakeups, or budget rows
    const delivCount = db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain = 'conversations.delivery'").get() as { n: number };
    const wakeCount = db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain = 'wakeups.mail'").get() as { n: number };
    const postingCount = db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain = 'budget.posting'").get() as { n: number };
    expect(delivCount.n).toBeGreaterThan(100);
    expect(wakeCount.n).toBe(0);
    expect(postingCount.n).toBe(0);
  });
});
