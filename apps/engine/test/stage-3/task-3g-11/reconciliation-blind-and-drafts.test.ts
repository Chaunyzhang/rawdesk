import { randomUUID } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import type { AuthenticatedCaller, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type {
  ConversationUpdate,
  Message,
  MessageAuthor,
  RoleAddress,
  WireCommandEnvelope,
  WorkspaceRef,
} from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { canReadBlindReply, canReadGroup } from '@rawdesk/conversations/visibility';
import { conversationGroups } from '@rawdesk/search-views/conversation-groups';
import { readGroupMailbox, subscribeGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';
import { canReadMailSource, readBlindReply } from '@rawdesk/sqlite-store/source-visibility';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { applyPendingMemoryReconciliation, worldTransactions, type ReconcileMemoryEntry } from '@rawdesk/sqlite-store/writer';
import { RoundUpdates, type DraftInput } from '../../../src/runtime/round-updates.js';
import { worldReaders } from '../../../src/runtime/readers.js';
import { conversationViewer, readWorldView } from '../../../src/runtime/world-views.js';
import { ceo as task11Ceo, editor as task11Editor, owner as task11Owner, world as task11World } from '../../stage-2/task-4/fixture.js';
import { header as task11Header, link as task11Link, running as startTask11Running } from '../../stage-2/task-11/fixture.js';

const world = { deviceId: 'mac-g11b', instanceId: 'inst-g11b', worldId: 'world-g11b' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const workspace: WorkspaceRef = { ownerDeviceId: world.deviceId, rootId: 'studio', relativePath: '.' };
const rawRole: RoleAddress = { ...world, roleId: 'raw' };
const pmRole: RoleAddress = { ...world, roleId: 'pm' };
const leader1Role: RoleAddress = { ...world, roleId: 'leader1' };
const leader2Role: RoleAddress = { ...world, roleId: 'leader2' };
const outsiderRole: RoleAddress = { ...world, roleId: 'outsider' };
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const roleAuthor = (role: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: role.roleId });
const ownerCaller: AuthenticatedCaller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const roleCaller = (role: RoleAddress): AuthenticatedCaller => ({ source: host, principal: 'role', subjectId: role.roleId, sourceGeneration: 1 });
const viewerOf = (role?: RoleAddress) =>
  role ? { author: roleAuthor(role), trustedOwner: false } : { author: ownerAuthor, trustedOwner: true };

const validateSnapshot = getValidator('#/definitions/ConversationSnapshot');
const validateUpdate = getValidator('#/definitions/ConversationUpdate');

const openDbs: DatabaseSync[] = [];

afterEach(() => {
  vi.useRealTimers();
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

function setupWorld(db: DatabaseSync) {
  const roles = [rawRole, pmRole, leader1Role, leader2Role, outsiderRole];
  const writer = worldTransactions(db, world);
  writer.commit(wire('fixture.org', world, 'org-1'), ownerCaller, tx => {
    tx.apply({
      rows: [
        {
          ref: { domain: 'organization.world', id: world.worldId },
          expectedVersion: 0,
          next: { version: 1, value: { office: workspace, roleIds: roles.map(r => r.roleId) } },
        },
        ...roles.map(r => ({
          ref: { domain: 'organization.role', id: r.roleId },
          expectedVersion: 0,
          next: { version: 1, value: { displayName: r.roleId, scope: 'world', worldId: world.worldId } },
        })),
        {
          ref: { domain: 'conversations.membership', id: 'chat-a' },
          expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', memberVersion: 1, members: [ownerAuthor, roleAuthor(rawRole), roleAuthor(pmRole)] } },
        },
        {
          ref: { domain: 'conversations.membership', id: 'chat-b' },
          expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', memberVersion: 1, members: [ownerAuthor, roleAuthor(rawRole), roleAuthor(pmRole)] } },
        },
        {
          ref: { domain: 'conversations.membership', id: 'jury' },
          expectedVersion: 0,
          next: {
            version: 1,
            value: {
              kind: 'blind',
              memberVersion: 1,
              members: [ownerAuthor, roleAuthor(rawRole), roleAuthor(pmRole), roleAuthor(leader1Role), roleAuthor(leader2Role)],
              collector: roleAuthor(pmRole),
            },
          },
        },
      ],
    });
    return { status: 'applied', commandId: 'org-1', result: {}, commitSequence: tx.commitSequence };
  });
  return writer;
}

function applyMsg(
  tx: WriteTransaction,
  messageId: string,
  conversationId: string,
  sender: MessageAuthor,
  recipients: RoleAddress[],
  body: string,
  options: { occurredAtMs?: number; causeKind?: 'message'; causeId?: string } = {},
) {
  if (options.occurredAtMs !== undefined) {
    tx.noteMemoryContext?.(messageId, { occurredAtMs: options.occurredAtMs });
  }
  const decision = sendMessage(
    wire('conversation.send', world, `cmd-${messageId}`, {
      messageId,
      conversationId,
      body,
      recipients,
      scope: 'world',
      worldId: world.worldId,
      memberVersion: 1,
      ...(options.causeKind && { causeKind: options.causeKind }),
      ...(options.causeId && { causeId: options.causeId }),
    }) as never,
    {
      workspace,
      sender,
      hasRole: () => true,
      commitSequence: tx.commitSequence,
      membership: {
        version: 1,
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

describe('Task-G11 unit proofs: SAVEPOINT reconciliation, completions, visibility, blind reveals & draft closure', () => {
  it('omits pending SAVEPOINT entries with scoped collectionThrough and restores chronological createdPosition vs reconciliation publishedPosition', () => {
    const db = createDb();
    let nowMs = 1000;
    const safeWriter = setupWorld(db);
    const faultyWriter = worldTransactions(db, world, () => {}, {
      now: () => nowMs,
      onMemoryStage(stage) {
        if (stage.stage === 'original' && stage.sourceId === 'm-pending') {
          throw new Error('injected SAVEPOINT original failure');
        }
      },
    });

    // Commit A: m-1 on chat-a
    nowMs = 2000;
    safeWriter.commit(wire('conversation.send', world, 'c-1'), ownerCaller, tx => {
      applyMsg(tx, 'm-1', 'chat-a', roleAuthor(rawRole), [pmRole], '第一条', { occurredAtMs: 2000 });
      return { status: 'applied', commandId: 'c-1', result: {}, commitSequence: tx.commitSequence };
    });

    // Commit B: m-pending fails SAVEPOINT inside chat-a
    nowMs = 3000;
    let pendingSeq = 0;
    faultyWriter.commit(wire('conversation.send', world, 'c-p'), ownerCaller, tx => {
      pendingSeq = tx.commitSequence;
      applyMsg(tx, 'm-pending', 'chat-a', roleAuthor(rawRole), [pmRole], '待补记消息', { occurredAtMs: 3000 });
      return { status: 'applied', commandId: 'c-p', result: {}, commitSequence: tx.commitSequence };
    });

    // Commit C: m-2 on chat-a & m-other on chat-b
    nowMs = 4000;
    safeWriter.commit(wire('conversation.send', world, 'c-2'), ownerCaller, tx => {
      applyMsg(tx, 'm-2', 'chat-a', roleAuthor(rawRole), [pmRole], '第二条', { occurredAtMs: 4000 });
      return { status: 'applied', commandId: 'c-2', result: {}, commitSequence: tx.commitSequence };
    });
    safeWriter.commit(wire('conversation.send', world, 'c-b'), ownerCaller, tx => {
      applyMsg(tx, 'm-other', 'chat-b', roleAuthor(rawRole), [pmRole], 'B会谈消息', { occurredAtMs: 4100 });
      return { status: 'applied', commandId: 'c-b', result: {}, commitSequence: tx.commitSequence };
    });

    // Scoped read on chat-b MUST NOT carry collectionThrough (pending gap is in chat-a only).
    const chatB = readGroupMailbox(db, viewerOf(), { role: pmRole, conversationId: 'chat-b' });
    expect(validateSnapshot(chatB)).toBe(true);
    expect(chatB.collectionThrough).toBeUndefined();
    expect(chatB.entries.map(e => e.kind === 'message' && e.value.messageId)).toEqual(['m-other']);

    // Scoped read on chat-a and unscoped read both omit m-pending AND report collectionThrough = pendingSeq - 1!
    const chatA = readGroupMailbox(db, viewerOf(), { role: pmRole, conversationId: 'chat-a' });
    expect(validateSnapshot(chatA)).toBe(true);
    expect(chatA.collectionThrough).toBe(pendingSeq - 1);
    expect(chatA.entries.map(e => e.kind === 'message' && e.value.messageId)).toEqual(['m-1', 'm-2']);

    const fullBefore = readGroupMailbox(db, viewerOf(), { role: pmRole });
    expect(fullBefore.collectionThrough).toBe(pendingSeq - 1);

    // Subscription starting at chatA.resumeAfter while still unreconciled continues reporting collectionThrough
    const subWhilePending = subscribeGroupMailbox(db, viewerOf(), { role: pmRole, conversationId: 'chat-a', after: chatA.resumeAfter });
    expect(validateUpdate(subWhilePending)).toBe(true);
    expect(subWhilePending.entries).toEqual([]);
    expect(subWhilePending.collectionThrough).toBe(pendingSeq - 1);

    // Reconcile m-pending at commit D
    const pendingRow = db.prepare("SELECT * FROM memory_pending_sources WHERE source_id = 'm-pending'").get() as {
      pending_id: string; created_commit_sequence: number; created_ordinal: number; conversation_id: string; role_id: string;
    };
    const msgRow = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain = 'conversations.message' AND id = 'm-pending'").get() as {
      value_json: string;
    }).value_json)) as Message;
    const entryToReconcile: ReconcileMemoryEntry = {
      pendingId: pendingRow.pending_id,
      category: 'message',
      createdCommitSequence: pendingRow.created_commit_sequence,
      createdOrdinal: pendingRow.created_ordinal,
      conversationId: pendingRow.conversation_id,
      roleId: pendingRow.role_id,
      occurredAtMs: 3000,
      record: {
        holder: host,
        sourceId: 'm-pending',
        recordId: originalId({ holder: host, sourceId: 'm-pending' }),
        kind: 'message',
        scope: 'world',
        worldId: world.worldId,
        role: pmRole,
        author: msgRow.sender,
        commandId: msgRow.commandId,
        occurredAtMs: 3000,
        body: msgRow.body,
        conversationId: msgRow.conversationId,
      },
      relations: [],
      message: {
        messageId: msgRow.messageId,
        authorKind: msgRow.sender.kind,
        authorSubjectId: msgRow.sender.subjectId,
        scope: 'world',
        worldId: world.worldId,
        commandId: msgRow.commandId,
        memberVersion: msgRow.memberVersion,
      },
    };

    const recRcpt = safeWriter.commit(wire('memory.reconcile', world, 'rec-1'), ownerCaller, tx => {
      const outcome = applyPendingMemoryReconciliation(db, world, tx, [entryToReconcile]);
      expect(outcome.failed).toEqual([]);
      expect(outcome.publishedIds).toHaveLength(1);
      return { status: 'applied', commandId: 'rec-1', result: {}, commitSequence: tx.commitSequence };
    });
    const recSeq = 'commitSequence' in recRcpt ? recRcpt.commitSequence : 0;

    // Subscribe pushes reconciled entry at publishedPosition = recSeq, with original createdPosition = pendingSeq, and clears collectionThrough!
    const subAfter = subscribeGroupMailbox(db, viewerOf(), { role: pmRole, conversationId: 'chat-a', after: chatA.resumeAfter });
    expect(validateUpdate(subAfter)).toBe(true);
    expect(subAfter.collectionThrough).toBeUndefined();
    expect(subAfter.entries).toHaveLength(1);
    expect(subAfter.entries[0]!).toMatchObject({
      kind: 'message',
      createdPosition: { commitSequence: pendingSeq, ordinal: 0 },
      publishedPosition: { commitSequence: recSeq, ordinal: 0 },
      position: { commitSequence: recSeq, ordinal: 0 },
      value: { messageId: 'm-pending', body: '待补记消息' },
    });

    // Read places m-pending cleanly back at its chronological createdPosition between m-1 and m-2!
    const chatAReconciled = readGroupMailbox(db, viewerOf(), { role: pmRole, conversationId: 'chat-a' });
    expect(chatAReconciled.collectionThrough).toBeUndefined();
    expect(chatAReconciled.entries.map(e => e.kind === 'message' && e.value.messageId)).toEqual(['m-1', 'm-pending', 'm-2']);
  });

  it('delivers pre-breakpoint completions, coalesces same-batch create+complete without skipping, preserves replies to deleted mail & computes lastMessageAtMs', () => {
    const db = createDb();
    const writer = setupWorld(db);

    // 1. m-pre published before breakpoint
    let seqPre = 0;
    writer.commit(wire('conversation.send', world, 's-pre'), ownerCaller, tx => {
      seqPre = tx.commitSequence;
      applyMsg(tx, 'm-pre', 'chat-a', roleAuthor(rawRole), [pmRole], '断点前已发布', { occurredAtMs: 5000 });
      return { status: 'applied', commandId: 's-pre', result: {}, commitSequence: tx.commitSequence };
    });

    // Advance an unrelated item/commit so `after` is past seqPre!
    const afterPre: { commitSequence: number; atCommitEnd: true } = { commitSequence: seqPre, atCommitEnd: true };

    // 2. Post-breakpoint: m-reply referencing m-pre, m-both (created then completed in this post-breakpoint range), AND delete+complete m-pre & m-both!
    let seqReply = 0;
    writer.commit(wire('conversation.send', world, 's-rep'), ownerCaller, tx => {
      seqReply = tx.commitSequence;
      applyMsg(tx, 'm-reply', 'chat-a', roleAuthor(pmRole), [rawRole], '回复已删信', {
        occurredAtMs: 5500,
        causeKind: 'message',
        causeId: 'm-pre',
      });
      return { status: 'applied', commandId: 's-rep', result: {}, commitSequence: tx.commitSequence };
    });

    let seqBothCreate = 0;
    writer.commit(wire('conversation.send', world, 's-both'), ownerCaller, tx => {
      seqBothCreate = tx.commitSequence;
      applyMsg(tx, 'm-both', 'chat-a', roleAuthor(rawRole), [pmRole], '同范围发布并删', { occurredAtMs: 6000 });
      return { status: 'applied', commandId: 's-both', result: {}, commitSequence: tx.commitSequence };
    });

    // Simulate G15 deletions/completions for both m-pre and m-both
    const compSeqPre = seqBothCreate + 1;
    const compSeqBoth = seqBothCreate + 2;
    db.exec('BEGIN');
    for (const id of ['m-pre', 'm-both']) {
      db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.delivery' AND id = ?").run(JSON.stringify([id, pmRole.roleId]));
      db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.message' AND id = ?").run(id);
    }
    db.prepare('INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal) VALUES (?, ?, ?, ?, ?)')
      .run(world.worldId, 'm-pre', 'chat-a', compSeqPre, 0);
    db.prepare('INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal) VALUES (?, ?, ?, ?, ?)')
      .run(world.worldId, 'm-both', 'chat-a', compSeqBoth, 0);
    db.prepare('UPDATE world_state SET commit_sequence = ?').run(compSeqBoth);
    db.exec('COMMIT');

    // Subscribe after seqPre:
    // - m-reply appears at seqReply (referencing deleted m-pre cleanly)
    // - m-pre (published <= after, completed > after) delivers full body + mailState='processed', deliveries=[] at compSeqPre
    // - m-both (created AND completed > after) is coalesced ONCE into a single processed entry at compSeqBoth!
    const upd = subscribeGroupMailbox(db, viewerOf(), { role: pmRole, conversationId: 'chat-a', after: afterPre });
    expect(validateUpdate(upd)).toBe(true);
    expect(upd.caughtUp).toBe(true);
    expect(upd.entries.map(e => e.kind === 'message' && [e.value.messageId, e.mailState, e.deliveries?.length, e.position.commitSequence])).toEqual([
      ['m-reply', 'inFlight', 1, seqReply],
      ['m-pre', 'processed', 0, compSeqPre],
      ['m-both', 'processed', 0, compSeqBoth],
    ]);

    // Subscribe from 0 sees ALL 3 entries cleanly coalesced (m-pre once, m-reply once, m-both once) -> total 3, zero duplicates
    const fromZero = subscribeGroupMailbox(db, viewerOf(), { role: pmRole, conversationId: 'chat-a', after: { commitSequence: 0, atCommitEnd: true } });
    expect(fromZero.entries.map(e => e.kind === 'message' && e.value.messageId)).toEqual(['m-reply', 'm-pre', 'm-both']);

    // Read full chat-a preserves reply targeting deleted m-pre
    const snap = readGroupMailbox(db, viewerOf(), { role: pmRole, conversationId: 'chat-a' });
    expect(snap.entries.map(e => e.kind === 'message' && [e.value.messageId, e.mailState])).toEqual([
      ['m-pre', 'processed'],
      ['m-reply', 'inFlight'],
      ['m-both', 'processed'],
    ]);

    // Verify conversation.list lastMessageAtMs retains m-both's visible occurredAtMs (6000) after deletion,
    // while ignoring an unauthorized blindReply on 'jury' (occurredAtMs 99999) for leader1Role!
    writer.commit(wire('fixture.blind', world, 'b-time'), roleCaller(rawRole), tx => {
      tx.noteMemoryContext?.(JSON.stringify(['jury', 'br-time']), { occurredAtMs: 99999 });
      tx.apply({
        rows: [{
          ref: { domain: 'conversations.blindReply', id: JSON.stringify(['jury', 'br-time']) },
          expectedVersion: 0,
          next: {
            version: 1,
            value: {
              conversationId: 'jury',
              replyId: 'br-time',
              memberVersion: 1,
              author: roleAuthor(rawRole),
              collector: roleAuthor(pmRole),
              body: '晚盲评',
              sourceRefs: [],
              receipt: { commandId: 'b-time', commitSequence: tx.commitSequence },
            },
          },
        }],
      });
      return { status: 'applied', commandId: 'b-time', result: {}, commitSequence: tx.commitSequence };
    });

    const listFor = (role?: RoleAddress) => {
      const v = viewerOf(role);
      const act = openRoleActivityRead(db, { world }, v);
      return conversationGroups(db, world, {
        group: m => canReadGroup(v, m),
        mail: act.mailIsVisible,
        blindReply: br => canReadBlindReply(v, br),
      }).list({}, 'list-cmd')!;
    };
    const pmGroups = listFor(pmRole);
    const l1Groups = listFor(leader1Role);
    expect(pmGroups.items.find(g => g.conversationId === 'chat-a')?.lastMessageAtMs).toBe(6000);
    expect(pmGroups.items.find(g => g.conversationId === 'jury')?.lastMessageAtMs).toBe(99999);
    expect(l1Groups.items.find(g => g.conversationId === 'jury')?.lastMessageAtMs).toBeNull();

    // Non-skipping boundary: when a page fills at PAGE_SIZE=100 between a message's publish & later completion (or interleaved entry),
    // through stops at item #100 and never skips past undelivered items at later positions!
    const preSkipCutoff = watermark(db);
    writer.commit(wire('conversation.send', world, 'skip-pre'), ownerCaller, tx => {
      applyMsg(tx, 'm-skip-tail', 'chat-a', roleAuthor(rawRole), [pmRole], '跨批尾完成项', { occurredAtMs: 7000 });
      return { status: 'applied', commandId: 'skip-pre', result: {}, commitSequence: tx.commitSequence };
    });
    const skipAfter: { commitSequence: number; ordinal: number } = { commitSequence: watermark(db), ordinal: 0 };
    expect(preSkipCutoff).toBeLessThan(skipAfter.commitSequence);
    for (let i = 0; i < 100; i++) {
      writer.commit(wire('conversation.send', world, `fill-${i}`), ownerCaller, tx => {
        applyMsg(tx, `m-fill-${String(i).padStart(3, '0')}`, 'chat-a', roleAuthor(rawRole), [pmRole], `占位-${i}`);
        return { status: 'applied', commandId: `fill-${i}`, result: {}, commitSequence: tx.commitSequence };
      });
    }
    const after100Fill = watermark(db);
    const tailCompSeq = after100Fill + 1;
    db.exec('BEGIN');
    db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.delivery' AND id = ?").run(JSON.stringify(['m-skip-tail', pmRole.roleId]));
    db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.message' AND id = 'm-skip-tail'").run();
    db.prepare('INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal) VALUES (?, ?, ?, ?, ?)')
      .run(world.worldId, 'm-skip-tail', 'chat-a', tailCompSeq, 0);
    db.prepare('UPDATE world_state SET commit_sequence = ?').run(tailCompSeq);
    db.exec('COMMIT');

    const skipPage1 = subscribeGroupMailbox(db, viewerOf(), { role: pmRole, conversationId: 'chat-a', after: skipAfter });
    expect(skipPage1.entries).toHaveLength(100);
    expect(skipPage1.caughtUp).toBe(false);
    expect(skipPage1.through.commitSequence).toBe(after100Fill);
    const skipPage2 = subscribeGroupMailbox(db, viewerOf(), { role: pmRole, conversationId: 'chat-a', after: skipPage1.through });
    expect(skipPage2.caughtUp).toBe(true);
    expect(skipPage2.entries.map(e => e.kind === 'message' && [e.value.messageId, e.mailState])).toEqual([['m-skip-tail', 'processed']]);
  });

  it('projects recipient/forward ownerItems, rechecks live visibility across pages, consolidates blind reveals & guards conversation_read toolResult', () => {
    const db = createDb();
    const writer = setupWorld(db);
    const execGroup = groupHandlers({
      trustedOwner: c => c.principal === 'owner' && c.sourceGeneration === 1,
      readBlindReply: (viewer, convId, replyId) => readBlindReply(db, viewer, convId, replyId),
    });

    // 1. Seed ownerItem with `recipient: roleAuthor(leader1Role)` + forward to `leader2Role` on `owner/leader2`, PLUS 101 messages so we can test 2-page permission loss!
    // Put a private blindReply/card earlier on page 2 (`owner/leader2`) and verify recipient & forward work on both {} and scoped conversationId!
    writer.commit(wire('fixture.cards', world, 'cards-1'), ownerCaller, tx => {
      tx.apply({
        rows: [{
          ref: { domain: 'owner-inbox.item', id: 'card-fwd' },
          expectedVersion: 0,
          next: {
            version: 1,
            value: {
              itemId: 'card-fwd',
              kind: 'question',
              visibility: 'owner',
              scope: 'world',
              worldId: world.worldId,
              sourceRole: rawRole,
              recipient: roleAuthor(leader1Role),
              conversationId: 'owner/raw',
              sourceId: 'src-fwd',
              body: '请Leader1看并通过Leader2转发',
              createdAtMs: 1000,
              status: 'open',
              responses: [{
                kind: 'forward',
                invitee: leader2Role,
                causeId: 'src-fwd',
                body: '转发给Leader2处理',
                mail: { role: leader2Role, conversationId: 'owner/' + leader2Role.roleId, messageId: 'msg-fwd-1' },
                receipt: { commandId: 'fwd-cmd', commitSequence: tx.commitSequence },
              }],
            },
          },
        }],
      });
      return { status: 'applied', commandId: 'cards-1', result: {}, commitSequence: tx.commitSequence };
    });

    // Both leader1 (recipient) and leader2 (forward target) find 'card-fwd' when viewer IS trustedOwner or permitted
    // Note: visibility='owner' hides card from non-owner callers; verify owner reads BOTH {} and scoped conversations cleanly!
    expect(readGroupMailbox(db, viewerOf(), { role: leader1Role }).entries.some(e => e.kind === 'ownerItem' && e.value.itemId === 'card-fwd')).toBe(true);
    expect(readGroupMailbox(db, viewerOf(), { role: leader1Role, conversationId: 'owner/raw' }).entries.some(e => e.kind === 'ownerItem' && e.value.itemId === 'card-fwd')).toBe(true);
    expect(readGroupMailbox(db, viewerOf(), { role: leader2Role, conversationId: 'owner/leader2' }).entries.some(e => e.kind === 'ownerItem' && e.value.itemId === 'card-fwd')).toBe(true);

    // Non-owner (`leader2Role`) loses visibility when owner-only card updates before page 2 is fetched!
    // Create an earlier world-visible card at page 2 position + 100 newer msgs on leader2Role:
    writer.commit(wire('fixture.page2-card', world, 'p2c'), ownerCaller, tx => {
      tx.apply({
        rows: [{
          ref: { domain: 'owner-inbox.item', id: 'card-vis-p2' },
          expectedVersion: 0,
          next: {
            version: 1,
            value: {
              itemId: 'card-vis-p2',
              kind: 'question',
              visibility: 'world',
              scope: 'world',
              worldId: world.worldId,
              sourceRole: leader2Role,
              recipient: roleAuthor(leader2Role),
              conversationId: 'chat-a',
              sourceId: 'src-p2',
              body: '动态降权测试卡',
              createdAtMs: 1100,
              status: 'open',
              responses: [],
            },
          },
        }],
      });
      return { status: 'applied', commandId: 'p2c', result: {}, commitSequence: tx.commitSequence };
    });
    for (let i = 0; i < 100; i++) {
      writer.commit(wire('conversation.send', world, `pad-${i}`), ownerCaller, tx => {
        applyMsg(tx, `pad-m-${i}`, 'chat-a', roleAuthor(rawRole), [leader2Role], `垫高-${i}`);
        return { status: 'applied', commandId: `pad-${i}`, result: {}, commitSequence: tx.commitSequence };
      });
    }

    const l2P1 = readGroupMailbox(db, viewerOf(leader2Role), { role: leader2Role });
    expect(l2P1.entries).toHaveLength(100);
    expect(l2P1.position.complete).toBe(false);

    // Restrict `card-vis-p2` to `visibility: 'owner'` AFTER page 1 fixed W, BEFORE page 2!
    writer.commit(wire('fixture.restrict', world, 'rest-1'), ownerCaller, tx => {
      const cur = txReader(db).readRow({ domain: 'owner-inbox.item', id: 'card-vis-p2' })!;
      tx.apply({
        rows: [{
          ref: { domain: 'owner-inbox.item', id: 'card-vis-p2' },
          expectedVersion: cur.version,
          next: { version: cur.version + 1, value: { ...cur.value, visibility: 'owner' } },
        }],
      });
      return { status: 'applied', commandId: 'rest-1', result: {}, commitSequence: tx.commitSequence };
    });
    // Rechecks current permission dynamically on page 2 -> leader2Role can no longer see card-vis-p2!
    const l2P2 = readGroupMailbox(db, viewerOf(leader2Role), { role: leader2Role, cursor: l2P1.position.nextCursor! });
    expect(l2P2.entries.some(e => e.kind === 'ownerItem' && e.value.itemId === 'card-vis-p2')).toBe(false);
    // Owner still sees it on page 2 (different cursor with ownerViewer)
    const ownerP1 = readGroupMailbox(db, viewerOf(), { role: leader2Role });
    const ownerP2 = readGroupMailbox(db, viewerOf(), { role: leader2Role, cursor: ownerP1.position.nextCursor! });
    expect(ownerP2.entries.some(e => e.kind === 'ownerItem' && e.value.itemId === 'card-vis-p2')).toBe(true);

    // 2. Blind reply 3-viewer parity + M1/M2 two independent reveals + incremental completion
    const brCmd = wire('conversation.send', world, 'br-1-cmd', {
      kind: 'blindReply',
      conversationId: 'jury',
      replyId: 'br-jury-1',
      body: '两路揭示盲评正文',
    });
    expect(execute(writer, brCmd, roleCaller(rawRole), execGroup['conversation.send']).status).toBe('received');

    // Pre-reveal: pm sees consolidated blindReply WITHOUT mailState / deliveries
    const pmPre = readGroupMailbox(db, viewerOf(pmRole), { role: pmRole, conversationId: 'jury' });
    const preBr = pmPre.entries.find(e => e.kind === 'blindReply' && e.value.replyId === 'br-jury-1');
    expect(preBr).toBeDefined();
    expect(preBr).not.toHaveProperty('mailState');
    expect(preBr).not.toHaveProperty('deliveries');

    // M1 reveal to leader1Role; M2 reveal to leader2Role
    expect(execute(writer, wire('conversation.send', world, 'rev-1', {
      kind: 'reveal', conversationId: 'jury', replyId: 'br-jury-1', memberVersion: 1,
      messageId: 'm-rev-1', recipients: [leader1Role],
    }), roleCaller(pmRole), execGroup['conversation.send']).status).toBe('applied');
    expect(execute(writer, wire('conversation.send', world, 'rev-2', {
      kind: 'reveal', conversationId: 'jury', replyId: 'br-jury-1', memberVersion: 1,
      messageId: 'm-rev-2', recipients: [leader2Role],
    }), roleCaller(pmRole), execGroup['conversation.send']).status).toBe('applied');

    // 3-viewer check: pm/raw/owner see 1 consolidated blindReply (inFlight, both deliveries ordered); leader1 sees ONLY m-rev-1 message; outsider sees []!
    const pmInFlight = readGroupMailbox(db, viewerOf(pmRole), { role: pmRole, conversationId: 'jury' });
    const brInFlight = pmInFlight.entries.find(e => e.kind === 'blindReply' && e.value.replyId === 'br-jury-1')!;
    expect(brInFlight.kind === 'blindReply' && brInFlight.mailState).toBe('inFlight');
    expect(brInFlight.kind === 'blindReply' && brInFlight.deliveries?.map(d => d.messageId)).toEqual(['m-rev-1', 'm-rev-2']);
    expect(pmInFlight.entries.some(e => e.kind === 'message' && (e.value.messageId === 'm-rev-1' || e.value.messageId === 'm-rev-2'))).toBe(false);

    const l1Jury = readGroupMailbox(db, viewerOf(leader1Role), { role: leader1Role, conversationId: 'jury' });
    expect(l1Jury.entries.map(e => e.kind === 'message' && e.value.messageId)).toEqual(['m-rev-1']);
    expect(readGroupMailbox(db, viewerOf(outsiderRole), { role: outsiderRole, conversationId: 'jury' }).entries).toEqual([]);

    // Complete ONLY m-rev-1: m-rev-1 deliveries cleared while m-rev-2 remains inFlight!
    const seqM1Done = watermark(db) + 1;
    db.exec('BEGIN');
    db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.delivery' AND id = ?").run(JSON.stringify(['m-rev-1', leader1Role.roleId]));
    db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.message' AND id = 'm-rev-1'").run();
    db.prepare('INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal) VALUES (?, ?, ?, ?, ?)')
      .run(world.worldId, 'm-rev-1', 'jury', seqM1Done, 0);
    db.prepare('UPDATE world_state SET commit_sequence = ?').run(seqM1Done);
    db.exec('COMMIT');

    const pmPartial = readGroupMailbox(db, viewerOf(pmRole), { role: pmRole, conversationId: 'jury' });
    const brPartial = pmPartial.entries.find(e => e.kind === 'blindReply' && e.value.replyId === 'br-jury-1')!;
    expect(brPartial.kind === 'blindReply' && brPartial.mailState).toBe('inFlight');
    expect(brPartial.kind === 'blindReply' && brPartial.deliveries?.map(d => d.messageId)).toEqual(['m-rev-2']);

    // Complete m-rev-2 as well -> mailState flips to 'processed' with empty deliveries!
    const seqM2Done = seqM1Done + 1;
    db.exec('BEGIN');
    db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.delivery' AND id = ?").run(JSON.stringify(['m-rev-2', leader2Role.roleId]));
    db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.message' AND id = 'm-rev-2'").run();
    db.prepare('INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal) VALUES (?, ?, ?, ?, ?)')
      .run(world.worldId, 'm-rev-2', 'jury', seqM2Done, 0);
    db.prepare('UPDATE world_state SET commit_sequence = ?').run(seqM2Done);
    db.exec('COMMIT');

    const pmDone = readGroupMailbox(db, viewerOf(pmRole), { role: pmRole, conversationId: 'jury' });
    const brDone = pmDone.entries.find(e => e.kind === 'blindReply' && e.value.replyId === 'br-jury-1')!;
    expect(brDone.kind === 'blindReply' && brDone.mailState).toBe('processed');
    expect(brDone.kind === 'blindReply' && brDone.deliveries).toEqual([]);

    // 2b. Page 2 historical read keeps frozen pageW membership while reading live (> pageW) reveal & completion state!
    expect(execute(writer, wire('conversation.send', world, 'br-p2-cmd', {
      kind: 'blindReply', conversationId: 'jury', replyId: 'br-page2', body: '跨页盲评初始密文',
    }), roleCaller(rawRole), execGroup['conversation.send']).status).toBe('received');
    for (let i = 0; i < 100; i++) {
      writer.commit(wire('conversation.send', world, `p2-pad-${i}`), ownerCaller, tx => {
        applyMsg(tx, `p2-pad-m-${String(i).padStart(3, '0')}`, 'chat-a', roleAuthor(rawRole), [pmRole], `跨页垫高-${i}`);
        return { status: 'applied', commandId: `p2-pad-${i}`, result: {}, commitSequence: tx.commitSequence };
      });
    }
    const pmPage1 = readGroupMailbox(db, viewerOf(pmRole), { role: pmRole });
    expect(pmPage1.entries).toHaveLength(100);
    expect(pmPage1.position.complete).toBe(false);
    const pageW = pmPage1.position.watermark;

    // Post-pageW commit: reveal br-page2 to leader1 AND also send a new post-pageW chat-a message (must NOT appear on Page 2)
    let seqRevP2 = 0;
    writer.commit(wire('fixture.post-pagew', world, 'post-pagew-msg'), ownerCaller, tx => {
      applyMsg(tx, 'm-post-pagew-only', 'chat-a', roleAuthor(rawRole), [pmRole], '页界后新增');
      return { status: 'applied', commandId: 'post-pagew-msg', result: {}, commitSequence: tx.commitSequence };
    });
    expect(execute(writer, wire('conversation.send', world, 'rev-p2', {
      kind: 'reveal', conversationId: 'jury', replyId: 'br-page2', memberVersion: 1,
      messageId: 'm-rev-p2', recipients: [leader1Role],
    }), roleCaller(pmRole), execGroup['conversation.send']).status).toBe('applied');
    seqRevP2 = watermark(db);
    expect(seqRevP2).toBeGreaterThan(pageW);

    const pmPage2Live = readGroupMailbox(db, viewerOf(pmRole), { role: pmRole, cursor: pmPage1.position.nextCursor! });
    expect(pmPage2Live.position.watermark).toBe(pageW);
    expect(pmPage2Live.entries.some(e => e.kind === 'message' && e.value.messageId === 'm-post-pagew-only')).toBe(false);
    const brP2Live = pmPage2Live.entries.find(e => e.kind === 'blindReply' && e.value.replyId === 'br-page2');
    expect(brP2Live).toBeDefined();
    expect(brP2Live!.kind === 'blindReply' && brP2Live!.mailState).toBe('inFlight');
    expect(brP2Live!.kind === 'blindReply' && brP2Live!.deliveries?.map(d => d.messageId)).toEqual(['m-rev-p2']);
    expect(brP2Live!.position.commitSequence).toBe(seqRevP2);

    // Complete m-rev-p2 after pageW -> Page 2 sees updated 'processed' state & completion position
    const seqCompP2 = seqRevP2 + 1;
    db.exec('BEGIN');
    db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.delivery' AND id = ?").run(JSON.stringify(['m-rev-p2', leader1Role.roleId]));
    db.prepare("DELETE FROM current_rows WHERE domain = 'conversations.message' AND id = 'm-rev-p2'").run();
    db.prepare('INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal) VALUES (?, ?, ?, ?, ?)')
      .run(world.worldId, 'm-rev-p2', 'jury', seqCompP2, 0);
    db.prepare('UPDATE world_state SET commit_sequence = ?').run(seqCompP2);
    db.exec('COMMIT');

    const pmPage2Done = readGroupMailbox(db, viewerOf(pmRole), { role: pmRole, cursor: pmPage1.position.nextCursor! });
    const brP2Done = pmPage2Done.entries.find(e => e.kind === 'blindReply' && e.value.replyId === 'br-page2');
    expect(brP2Done!.kind === 'blindReply' && brP2Done!.mailState).toBe('processed');
    expect(brP2Done!.kind === 'blindReply' && brP2Done!.deliveries).toEqual([]);
    expect(brP2Done!.position.commitSequence).toBe(seqCompP2);

    // 3. New-shape conversation_read MCP toolResult guard in source-visibility.ts:visibleInput!
    writer.commit(wire('fixture.tool-leak', world, 'tl-1'), ownerCaller, tx => {
      const round = { role: pmRole, attemptId: 'att-leak', sessionId: 'sess-leak', occupancyGeneration: 1, roundId: 'r-leak' };
      tx.apply({
        rows: [
          {
            ref: { domain: 'occupancy.attempt', id: 'att-leak' },
            expectedVersion: 0,
            next: {
              version: 1,
              value: {
                binding: { scope: 'world', worldId: world.worldId, round, settingsVersion: 'v1' },
                state: 'inRound',
                tree: { treeId: 't-leak', treeGeneration: 1, launchId: 'l-leak' },
              },
            },
          },
          {
            ref: { domain: 'execution.finalEvidence', id: 'tr-conv-read-new' },
            expectedVersion: 0,
            next: {
              version: 1,
              value: {
                holder: host,
                sourceId: 'tr-conv-read-new',
                round,
                originalRef: 'ref-conv-read',
                commandId: 'cmd-tr-new',
                settingsVersion: 'v1',
                scope: 'world',
                worldId: world.worldId,
                occurredAtMs: 7000,
                kind: 'result',
                activity: { kind: 'toolResult', toolCallId: 'call-conv-read', toolName: 'conversation_read' },
                body: JSON.stringify({
                  entries: [{
                    kind: 'blindReply',
                    key: { world, conversationId: 'jury', replyId: 'br-jury-1' },
                    value: { conversationId: 'jury', replyId: 'br-jury-1', body: '两路揭示盲评正文' },
                  }],
                  position: { snapshotId: 's', target: pmRole, filter: {}, watermark: 1, connectionGeneration: 1, complete: true },
                  resumeAfter: { commitSequence: 1, atCommitEnd: true },
                }),
              },
            },
          },
        ],
      });
      return { status: 'applied', commandId: 'tl-1', result: {}, commitSequence: tx.commitSequence };
    });

    // Unauthorized role (leader1Role, outsiderRole) MUST NOT read new-shape conversation_read toolResult containing a blindReply!
    expect(canReadMailSource(db, viewerOf(leader1Role), { holder: host, sourceId: 'tr-conv-read-new' })).toBe(false);
    expect(canReadMailSource(db, viewerOf(outsiderRole), { holder: host, sourceId: 'tr-conv-read-new' })).toBe(false);
    // Collector (pmRole) and trustedOwner CAN read it!
    expect(canReadMailSource(db, viewerOf(pmRole), { holder: host, sourceId: 'tr-conv-read-new' })).toBe(true);
    expect(canReadMailSource(db, viewerOf(), { holder: host, sourceId: 'tr-conv-read-new' })).toBe(true);

    // 3b. Flat { kind: 'blindReply', conversationId, replyId } inside toolResult is visible to authorized viewers & fail-closed to outsiders
    writer.commit(wire('fixture.tool-flat-blind', world, 'tl-flat-1'), ownerCaller, tx => {
      const round = { role: pmRole, attemptId: 'att-leak', sessionId: 'sess-leak', occupancyGeneration: 1, roundId: 'r-leak' };
      tx.apply({
        rows: [{
          ref: { domain: 'execution.finalEvidence', id: 'tr-conv-read-flat' },
          expectedVersion: 0,
          next: {
            version: 1,
            value: {
              holder: host, sourceId: 'tr-conv-read-flat', round, originalRef: 'ref-conv-flat',
              commandId: 'cmd-tr-flat', settingsVersion: 'v1', scope: 'world', worldId: world.worldId,
              occurredAtMs: 7100, kind: 'result',
              activity: { kind: 'toolResult', toolCallId: 'call-flat', toolName: 'conversation_read' },
              body: JSON.stringify({ kind: 'blindReply', conversationId: 'jury', replyId: 'br-jury-1', body: '扁平盲评正文' }),
            },
          },
        }],
      });
      return { status: 'applied', commandId: 'tl-flat-1', result: {}, commitSequence: tx.commitSequence };
    });
    expect(canReadMailSource(db, viewerOf(pmRole), { holder: host, sourceId: 'tr-conv-read-flat' })).toBe(true);
    expect(canReadMailSource(db, viewerOf(), { holder: host, sourceId: 'tr-conv-read-flat' })).toBe(true);
    expect(canReadMailSource(db, viewerOf(leader1Role), { holder: host, sourceId: 'tr-conv-read-flat' })).toBe(false);
    expect(canReadMailSource(db, viewerOf(outsiderRole), { holder: host, sourceId: 'tr-conv-read-flat' })).toBe(false);
  });

  it('closes speechDraft across all 3 RoundUpdates handoff modes: published reply, failed roundReply pending reconciliation, and terminal without reply', () => {
    vi.useFakeTimers();

    // Helper to feed one speech delta and flush 0ms timer
    const startDraft = (f: ReturnType<typeof startTask11Running>, updates: RoundUpdates, text: string) => {
      const input: DraftInput = {
        attemptId: f.round.attemptId,
        tree: f.frame.tree,
        link: task11Link,
        report: {
          kind: 'driver.speechDraft',
          target: f.target,
          header: task11Header('raw'),
          sequence: 1,
          segmentId: 'seg-1',
          delta: text,
          observedAtMs: Date.now(),
        },
      };
      f.write(tx => updates.receive(tx, input));
      vi.advanceTimersByTime(0);
    };

    // Mode 1: Normal published roundReply clears speechDraft and surfaces roundReply
    {
      const f = startTask11Running();
      f.write(tx => {
        tx.apply({
          rows: [{
            ref: { domain: 'execution.hostCommands', id: f.frame.tree.launchId },
            expectedVersion: tx.readRow({ domain: 'execution.hostCommands', id: f.frame.tree.launchId })?.version ?? 0,
            next: { version: (tx.readRow({ domain: 'execution.hostCommands', id: f.frame.tree.launchId })?.version ?? 0) + 1, value: { link: task11Link, tree: f.frame.tree } },
          }],
        });
      });
      const updates = new RoundUpdates(() => {});
      const viewer = conversationViewer(task11World, task11Owner, true);
      startDraft(f, updates, '正常草稿');
      expect(updates.read(f.db, task11Editor, viewer, true, false).speechDraft?.text).toBe('正常草稿');

      const seqBefore = watermark(f.db);
      const rcpt = f.write(tx => {
        const curAtt = tx.readRow({ domain: 'occupancy.attempt', id: f.round.attemptId })!;
        tx.apply({
          rows: [
            {
              ref: { domain: 'occupancy.attempt', id: f.round.attemptId },
              expectedVersion: curAtt.version,
              next: { version: curAtt.version + 1, value: { ...curAtt.value, state: 'idle', reason: 'completed', terminalSourceId: 'rep-norm' } },
            },
            {
              ref: { domain: 'execution.finalEvidence', id: 'rep-norm' },
              expectedVersion: 0,
              next: {
                version: 1,
                value: {
                  kind: 'reply',
                  holder: { deviceId: task11World.deviceId, instanceId: task11World.instanceId },
                  sourceId: 'rep-norm',
                  round: f.round,
                  scope: f.frame.permit.binding.scope,
                  worldId: task11World.worldId,
                  ...(f.frame.permit.binding.scope === 'node' && { scopeId: f.frame.permit.binding.scopeId }),
                  settingsVersion: f.frame.permit.binding.settingsVersion,
                  conversationId: `owner/${task11Editor.roleId}`,
                  commandId: 'cmd-rep-norm',
                  occurredAtMs: 8000,
                  body: '正式回复替代草稿',
                },
              },
            },
          ],
        });
        return { status: 'applied' as const, commandId: 'cmd-rep-norm', result: {}, commitSequence: tx.commitSequence };
      });
      const seqAfter = 'commitSequence' in rcpt ? rcpt.commitSequence : watermark(f.db);
      updates.committed({ changes: [{ round: f.round, clear: true, terminal: true }], commitSequence: seqAfter, committedAtMs: Date.now() });

      // Draft is closed cleanly and roundReply is emitted at subscribe
      expect(updates.read(f.db, task11Editor, viewer, true, false).speechDraft).toBeUndefined();
      const rowStmt = f.db.prepare('SELECT version, value_json FROM current_rows WHERE domain = ? AND id = ?');
      const view = readWorldView(f.db, {
        world: task11World,
        readRow(ref) {
          const r = rowStmt.get(ref.domain, ref.id) as { version?: unknown; value_json?: unknown } | undefined;
          return r && { version: Number(r.version), value: JSON.parse(String(r.value_json)) };
        },
      }, {
        request: {
          protocolMajor: 1, commandId: 'sub-m1', method: 'conversation.subscribe', target: task11Editor,
          params: { conversationId: `owner/${task11Editor.roleId}`, after: { commitSequence: seqBefore, atCommitEnd: true }, includeRoundActivity: true },
        },
        caller: task11Owner,
        trustedOwner: true,
      }, updates) as ConversationUpdate;
      expect(view.speechDraft).toBeUndefined();
      expect(view.entries.some(e => e.kind === 'roundReply' && e.value.body === '正式回复替代草稿')).toBe(true);
      updates.close();
    }

    // Mode 2: Failed roundReply (memory_pending_sources) RETAINS draft even after occupancy.attempt is terminal,
    // until background reconciliation clears pending and publishes roundReply!
    {
      const f = startTask11Running();
      f.write(tx => {
        tx.apply({
          rows: [{
            ref: { domain: 'execution.hostCommands', id: f.frame.tree.launchId },
            expectedVersion: tx.readRow({ domain: 'execution.hostCommands', id: f.frame.tree.launchId })?.version ?? 0,
            next: { version: (tx.readRow({ domain: 'execution.hostCommands', id: f.frame.tree.launchId })?.version ?? 0) + 1, value: { link: task11Link, tree: f.frame.tree } },
          }],
        });
      });
      const updates = new RoundUpdates(() => {});
      const viewer = conversationViewer(task11World, task11Owner, true);
      startDraft(f, updates, '待补记期间保留此草稿');
      expect(updates.read(f.db, task11Editor, viewer, true, false).speechDraft?.text).toBe('待补记期间保留此草稿');

      // Inject SAVEPOINT failure specifically on roundReply original creation!
      const faultyWriter = worldTransactions(f.db, task11World, () => {}, {
        onMemoryStage(stage) {
          if (stage.stage === 'original' && stage.category === 'roundReply') {
            throw new Error('injected SAVEPOINT failure for roundReply');
          }
        },
      });
      const failRcpt = faultyWriter.commit({
        protocolMajor: 1, commandId: 'cmd-rep-fail', method: 'fixture.roundEnd', target: task11World, params: {},
      }, task11Owner, tx => {
        const curAtt = tx.readRow({ domain: 'occupancy.attempt', id: f.round.attemptId })!;
        tx.apply({
          rows: [
            {
              ref: { domain: 'occupancy.attempt', id: f.round.attemptId },
              expectedVersion: curAtt.version,
              next: { version: curAtt.version + 1, value: { ...curAtt.value, state: 'idle', reason: 'completed', terminalSourceId: 'rep-pending' } },
            },
            {
              ref: { domain: 'execution.finalEvidence', id: 'rep-pending' },
              expectedVersion: 0,
              next: {
                version: 1,
                value: {
                  kind: 'reply',
                  holder: { deviceId: task11World.deviceId, instanceId: task11World.instanceId },
                  sourceId: 'rep-pending',
                  round: f.round,
                  scope: f.frame.permit.binding.scope,
                  worldId: task11World.worldId,
                  ...(f.frame.permit.binding.scope === 'node' && { scopeId: f.frame.permit.binding.scopeId }),
                  settingsVersion: f.frame.permit.binding.settingsVersion,
                  conversationId: `owner/${task11Editor.roleId}`,
                  commandId: 'cmd-rep-fail',
                  occurredAtMs: 8500,
                  body: '补记成功后替换草稿的正文',
                },
              },
            },
          ],
        });
        return { status: 'applied', commandId: 'cmd-rep-fail', result: {}, commitSequence: tx.commitSequence };
      });
      updates.committed({
        changes: [{ round: f.round, clear: true, terminal: true }],
        commitSequence: 'commitSequence' in failRcpt ? failRcpt.commitSequence : watermark(f.db),
        committedAtMs: Date.now(),
      });

      // Even though occupancy.attempt is now terminal ('idle'), speechDraft MUST remain visible while roundReply is pending!
      expect(updates.read(f.db, task11Editor, viewer, true, false).speechDraft?.text).toBe('待补记期间保留此草稿');

      // Reconcile the pending roundReply now
      const pRow = f.db.prepare("SELECT * FROM memory_pending_sources WHERE category = 'roundReply'").get() as {
        pending_id: string; created_commit_sequence: number; created_ordinal: number;
      };
      const evRow = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain = 'execution.finalEvidence' AND id = 'rep-pending'").get() as {
        value_json: string;
      }).value_json)) as Record<string, unknown>;
      const recRcpt = f.write(tx => {
        const res = applyPendingMemoryReconciliation(f.db, task11World, tx, [{
          pendingId: pRow.pending_id,
          category: 'roundReply',
          createdCommitSequence: pRow.created_commit_sequence,
          createdOrdinal: pRow.created_ordinal,
          conversationId: String(evRow.conversationId),
          roleId: task11Editor.roleId,
          attemptId: f.round.attemptId,
          occurredAtMs: Number(evRow.occurredAtMs),
          record: {
            holder: { deviceId: task11World.deviceId, instanceId: task11World.instanceId },
            sourceId: 'rep-pending',
            recordId: originalId({ holder: { deviceId: task11World.deviceId, instanceId: task11World.instanceId }, sourceId: 'rep-pending' }),
            kind: 'reply',
            scope: f.frame.permit.binding.scope,
            worldId: task11World.worldId,
            ...(f.frame.permit.binding.scope === 'node' && { scopeId: String(f.frame.permit.binding.scopeId) }),
            role: f.round.role,
            author: { ...task11World, kind: 'role', subjectId: task11Editor.roleId },
            commandId: 'cmd-rep-fail',
            occurredAtMs: Number(evRow.occurredAtMs),
            body: String(evRow.body),
            conversationId: String(evRow.conversationId),
            round: f.round,
            settingsVersion: String(evRow.settingsVersion),
          },
          relations: [],
        }]);
        expect(res.publishedIds).toHaveLength(1);
        return { status: 'applied' as const, commandId: 'rec-round-reply', result: {}, commitSequence: tx.commitSequence };
      });
      updates.committed({
        changes: [{ round: f.round, clear: true, terminal: true }],
        commitSequence: 'commitSequence' in recRcpt ? recRcpt.commitSequence : watermark(f.db),
        committedAtMs: Date.now(),
      });

      // Now draft clears cleanly!
      expect(updates.read(f.db, task11Editor, viewer, true, false).speechDraft).toBeUndefined();
      updates.close();
    }

    // Mode 3: Explicit terminal without any speech reply clears draft directly without touching unrelated role!
    {
      const f = startTask11Running();
      f.write(tx => {
        tx.apply({
          rows: [{
            ref: { domain: 'execution.hostCommands', id: f.frame.tree.launchId },
            expectedVersion: tx.readRow({ domain: 'execution.hostCommands', id: f.frame.tree.launchId })?.version ?? 0,
            next: { version: (tx.readRow({ domain: 'execution.hostCommands', id: f.frame.tree.launchId })?.version ?? 0) + 1, value: { link: task11Link, tree: f.frame.tree } },
          }],
        });
      });
      const updates = new RoundUpdates(() => {});
      const viewer = conversationViewer(task11World, task11Owner, true);
      startDraft(f, updates, '无正式回复终结的草稿');
      expect(updates.read(f.db, task11Editor, viewer, true, false).speechDraft?.text).toBe('无正式回复终结的草稿');

      const termRcpt = f.write(tx => {
        const curAtt = tx.readRow({ domain: 'occupancy.attempt', id: f.round.attemptId })!;
        tx.apply({
          rows: [{
            ref: { domain: 'occupancy.attempt', id: f.round.attemptId },
            expectedVersion: curAtt.version,
            next: { version: curAtt.version + 1, value: { ...curAtt.value, state: 'idle', reason: 'completed', terminalSourceId: 'term-no-reply' } },
          }],
        });
        return { status: 'applied' as const, commandId: 'cmd-term-empty', result: {}, commitSequence: tx.commitSequence };
      });
      updates.committed({
        changes: [{ round: f.round, clear: true, terminal: true }],
        commitSequence: 'commitSequence' in termRcpt ? termRcpt.commitSequence : watermark(f.db),
        committedAtMs: Date.now(),
      });
      expect(updates.read(f.db, task11Editor, viewer, true, false).speechDraft).toBeUndefined();
      // Unrelated role never receives a draft
      expect(updates.read(f.db, task11Ceo, viewer, true, false).speechDraft).toBeUndefined();
      updates.close();
    }
  });

  it('delays draftCleared until the caught-up roundReply batch arrives across >100 backlog items', async () => {
    vi.useFakeTimers();
    const f = startTask11Running();
    f.write(tx => {
      tx.apply({
        rows: [{
          ref: { domain: 'execution.hostCommands', id: f.frame.tree.launchId },
          expectedVersion: tx.readRow({ domain: 'execution.hostCommands', id: f.frame.tree.launchId })?.version ?? 0,
          next: { version: (tx.readRow({ domain: 'execution.hostCommands', id: f.frame.tree.launchId })?.version ?? 0) + 1, value: { link: task11Link, tree: f.frame.tree } },
        }],
      });
    });

    const launch = `launch-backlog-${randomUUID()}`;
    const updates = new RoundUpdates(() => {});
    const draftInput: DraftInput = {
      attemptId: f.round.attemptId,
      tree: f.frame.tree,
      link: task11Link,
      report: {
        kind: 'driver.speechDraft',
        target: f.target,
        header: task11Header('raw'),
        sequence: 1,
        segmentId: 'seg-backlog',
        delta: '待积压冲刷的草稿',
        observedAtMs: 5000,
      },
    };
    f.write(tx => updates.receive(tx, draftInput));
    vi.advanceTimersByTime(0);

    const startAfter = { commitSequence: watermark(f.db), atCommitEnd: true as const };
    const worldChanged = new AbortController();
    const readerInst = { ...txReader(f.db), world: task11World };
    const readers = worldReaders(
      { instance: { deviceId: task11World.deviceId, instanceId: task11World.instanceId }, launch } as never,
      { localOwner: (c: AuthenticatedCaller) => c.principal === 'owner' && c.sourceGeneration === 1 } as never,
      {
        finalReader: () => ({
          request: async (q: { request: WireCommandEnvelope; caller: AuthenticatedCaller; trustedOwner: boolean }) =>
            readWorldView(f.db, readerInst, q, updates),
        }),
      } as never,
    );
    const subAc = new AbortController();
    const ownerCall: AuthenticatedCaller = {
      source: { deviceId: task11World.deviceId, instanceId: task11World.instanceId },
      principal: 'owner',
      subjectId: 'owner',
      sourceGeneration: 1,
    };
    const subIter = readers['conversation.subscribe']!(
      {
        protocolMajor: 1,
        commandId: 'sub-backlog-draft',
        method: 'conversation.subscribe',
        target: task11Editor,
        params: { after: startAfter, includeRoundActivity: true },
      },
      { caller: ownerCall, signal: subAc.signal, world: () => ({ changed: worldChanged.signal }) } as never,
    )[Symbol.asyncIterator]();

    const channel = new BroadcastChannel(launch + '/' + task11World.worldId);
    try {
      const init = await subIter.next();
      expect(init.done).toBe(false);
      expect((init.value as ConversationUpdate).speechDraft?.text).toBe('待积压冲刷的草稿');

      // Queue 105 messages + terminal roundReply BEFORE next pull so batch 1 has caughtUp=false!
      const ownerSender: MessageAuthor = { ...task11World, kind: 'owner', subjectId: 'owner' };
      const edAuthor: MessageAuthor = { ...task11World, kind: 'role', subjectId: task11Editor.roleId };
      f.write(tx => {
        for (let i = 0; i < 105; i++) {
          const msgId = `backlog-m-${String(i).padStart(3, '0')}`;
          const dec = sendMessage(
            {
              protocolMajor: 1,
              commandId: `cmd-${msgId}`,
              method: 'conversation.send',
              target: task11World,
              params: {
                messageId: msgId,
                conversationId: `owner/${task11Editor.roleId}`,
                body: `积压消息-${i}`,
                recipients: [task11Editor],
                scope: 'world',
                worldId: task11World.worldId,
                memberVersion: 1,
              },
            } as never,
            {
              workspace: { ownerDeviceId: task11World.deviceId, rootId: 'studio', relativePath: '.' },
              sender: ownerSender,
              hasRole: () => true,
              commitSequence: tx.commitSequence,
              membership: {
                version: 1,
                value: { kind: 'direct', members: [ownerSender, edAuthor] },
              },
            } as never,
          );
          if ('error' in dec) throw dec.error;
          tx.apply(dec.changes);
        }
        return { status: 'applied' as const, commandId: 'cmd-backlog-msgs', result: {}, commitSequence: tx.commitSequence };
      });
      const repRcpt = f.write(tx => {
        const curAtt = tx.readRow({ domain: 'occupancy.attempt', id: f.round.attemptId })!;
        tx.apply({
          rows: [
            {
              ref: { domain: 'occupancy.attempt', id: f.round.attemptId },
              expectedVersion: curAtt.version,
              next: { version: curAtt.version + 1, value: { ...curAtt.value, state: 'idle', reason: 'completed', terminalSourceId: 'rep-backlog' } },
            },
            {
              ref: { domain: 'execution.finalEvidence', id: 'rep-backlog' },
              expectedVersion: 0,
              next: {
                version: 1,
                value: {
                  kind: 'reply',
                  holder: { deviceId: task11World.deviceId, instanceId: task11World.instanceId },
                  sourceId: 'rep-backlog',
                  round: f.round,
                  scope: f.frame.permit.binding.scope,
                  worldId: task11World.worldId,
                  ...(f.frame.permit.binding.scope === 'node' && { scopeId: f.frame.permit.binding.scopeId }),
                  settingsVersion: f.frame.permit.binding.settingsVersion,
                  conversationId: `owner/${task11Editor.roleId}`,
                  commandId: 'cmd-rep-backlog',
                  occurredAtMs: 9000,
                  body: '积压追平终稿',
                },
              },
            },
          ],
        });
        return { status: 'applied' as const, commandId: 'cmd-rep-backlog', result: {}, commitSequence: tx.commitSequence };
      });
      updates.committed({
        changes: [{ round: f.round, clear: true, terminal: true }],
        commitSequence: 'commitSequence' in repRcpt ? repRcpt.commitSequence : watermark(f.db),
        committedAtMs: Date.now(),
      });
      channel.postMessage({ kind: 'committed' });

      const batch1 = (await subIter.next()).value as ConversationUpdate;
      expect(batch1.caughtUp).toBe(false);
      expect(batch1.entries).toHaveLength(100);
      expect(batch1.draftCleared).toBeUndefined();
      expect(batch1.speechDraft).toBeUndefined();

      const batch2 = (await subIter.next()).value as ConversationUpdate;
      expect(batch2.caughtUp).toBe(true);
      expect(batch2.entries.some(e => e.kind === 'roundReply' && e.value.body === '积压追平终稿')).toBe(true);
      expect(batch2.draftCleared).toBe(true);
    } finally {
      subAc.abort();
      channel.close();
      await subIter.next().catch(() => {});
      updates.close();
      vi.useRealTimers();
    }
  });
});
