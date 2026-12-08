import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { originalId, relationId } from '@rawdesk/command-runtime/work-ports';
import type { Message, MessageAuthor, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import { queuedDelivery, recordDelivery } from '@rawdesk/conversations/delivery';
import { mailWakesRole, readGroupDeliveryStatus, readGroupMailbox, subscribeGroupMailbox } from '../../../src/group-read.js';
import { snapshotReader } from '../../../src/read-worker.js';
import { openRoleActivityRead } from '../../../src/role-activity-read.js';
import { canReadMailSource, derivedOriginalsWatermark, readMailOriginal } from '../../../src/source-visibility.js';
import { openWorldDatabase, watermark } from '../../../src/world-db.js';
import { applyPendingMemoryReconciliation, worldTransactions, type ReconcileMemoryEntry } from '../../../src/writer.js';

const world = { deviceId: 'mac', instanceId: 'g06-sp', worldId: 'world-sp' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const workspace: WorkspaceRef = { ownerDeviceId: world.deviceId, rootId: 'studio', relativePath: '.' };
const ceo: RoleAddress = { ...world, roleId: 'ceo' };
const editor: RoleAddress = { ...world, roleId: 'editor' };
const outsider: RoleAddress = { ...world, roleId: 'outsider' };
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const roleAuthor = (role: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: role.roleId });
const ownerCaller: AuthenticatedCaller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const trustedOwner = (c: AuthenticatedCaller) => c.principal === 'owner' && c.sourceGeneration === 1;
const ownerViewer = { author: ownerAuthor, trustedOwner: true };

function wire(method: string, commandId: string, params: Record<string, unknown>, expectedVersion?: number): WireCommandEnvelope {
  return { protocolMajor: 1, target: world, method, commandId, params, ...(expectedVersion !== undefined && { expectedVersion }) };
}

function setupWorld(db: DatabaseSync) {
  const writer = worldTransactions(db, world);
  writer.commit(wire('fixture.org', 'org-1', {}), ownerCaller, (tx) => {
    tx.apply({
      rows: [
        { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
          next: { version: 1, value: { office: workspace, roleIds: [ceo.roleId, editor.roleId, outsider.roleId] } } },
        ...[ceo, editor, outsider].map(r => ({
          ref: { domain: 'organization.role', id: r.roleId }, expectedVersion: 0,
          next: { version: 1, value: { displayName: r.roleId, scope: 'world', worldId: world.worldId } },
        })),
        { ref: { domain: 'conversations.membership', id: 'shared' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, roleAuthor(editor), roleAuthor(ceo)] } } },
      ],
    });
    return { status: 'applied', commandId: 'org-1', result: {}, commitSequence: tx.commitSequence };
  });
}

it.each(['original', 'relation'] as const)('isolates %s SAVEPOINT failure without hiding pending work from authorized role or leaking to chat', (failStage) => {
  const dir = mkdtempSync(join(tmpdir(), `rd-g06-sp-${failStage}-`));
  const dbPath = join(dir, 'world.sqlite');
  const db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    setupWorld(db);
    const snap = snapshotReader(readDb);
    const groups = groupHandlers({ readBlindReply: () => undefined, trustedOwner, now: () => 2000 });
    const assignments = assignmentHandlers({
      settingsFor: () => { throw Error('none'); },
      sessions: { revoke: () => { throw Error('none'); } },
      artifacts: { registered: () => { throw Error('none'); } },
    });

    // Inject SAVEPOINT failure for target commit while business rows succeed.
    let inject = failStage;
    const faultyWriter = worldTransactions(db, world, undefined, {
      now: () => 2000,
      onMemoryStage(ev) {
        if (ev.stage === inject) {
          inject = undefined as never;
          throw new Error(`Injected ${ev.stage} fault`);
        }
      },
    });
    const safeWriter = worldTransactions(db, world, undefined, { now: () => 2500 });

    let msgId = '';
    let firstSeq = 0;
    let firstRcpt: unknown;
    const sendCmd = failStage === 'original'
      ? wire('conversation.send', 'cmd-fail-orig', {
          kind: 'post', conversationId: 'shared', messageId: 'pending-msg', body: 'dispatch with attachment',
        })
      : wire('conversation.send', 'cmd-seed', {
          kind: 'post', conversationId: 'shared', messageId: 'seed-msg', body: 'root mail',
        });

    if (failStage === 'original') {
      // Seed an assignment dispatch whose delivery also hits 'original' SAVEPOINT fault + wakeup/delivery row.
      const dispCmd: WireCommandEnvelope = {
        protocolMajor: 1, target: editor, method: 'assignments.dispatch', commandId: 'cmd-disp-fail',
        params: {
          scope: 'world', worldId: world.worldId, conversationId: 'shared',
          offeredTo: editor, messageId: 'pending-msg', body: 'job body', workspace,
        },
      };
      firstRcpt = execute(faultyWriter, dispCmd, ownerCaller, assignments['assignments.dispatch']);
      expect(firstRcpt).toMatchObject({ status: 'applied' });
      msgId = 'pending-msg';
      firstSeq = (firstRcpt as { commitSequence: number }).commitSequence;
      // Same commandId idempotently replays receipt; modified commandId + different body returns WRITE_CONFLICT.
      expect(execute(faultyWriter, dispCmd, ownerCaller, assignments['assignments.dispatch'])).toEqual(firstRcpt);
      expect(execute(faultyWriter, { ...dispCmd, params: { ...dispCmd.params, body: 'changed' } }, ownerCaller, assignments['assignments.dispatch']))
        .toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });
    } else {
      const seedRcpt = execute(safeWriter, sendCmd, ownerCaller, groups['conversation.send']);
      expect(seedRcpt.status).toBe('received');
      const replyCmd = wire('conversation.send', 'cmd-fail-rel', {
        kind: 'post', conversationId: 'shared', messageId: 'pending-msg', body: 'reply body',
        mentions: [editor], causeKind: 'message', causeId: 'seed-msg',
      });
      firstRcpt = execute(faultyWriter, replyCmd, ownerCaller, groups['conversation.send']);
      expect(firstRcpt).toMatchObject({ status: 'received' });
      msgId = 'pending-msg';
      firstSeq = (firstRcpt as { commitSequence: number }).commitSequence;
    }

    // Memory tables rolled back inside SAVEPOINT while business rows committed and pending row persisted.
    const expectedSourceId = failStage === 'original'
      ? String((readDb.prepare("SELECT id FROM current_rows WHERE domain='assignments.assignment'").get() as { id: string }).id)
      : 'pending-msg';
    const expectedRecId = originalId({ holder: host, sourceId: expectedSourceId });
    expect(readDb.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' AND id=?").get(msgId)).toBeDefined();
    expect(readMailOriginal(readDb, ownerViewer, expectedRecId)).toBeUndefined();
    const pendingRows = readDb.prepare('SELECT pending_id, message_id, created_commit_sequence, created_ordinal, payload_json FROM memory_pending_sources').all() as {
      pending_id: string; message_id: string; created_commit_sequence: number; created_ordinal: number; payload_json: string;
    }[];
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]).toMatchObject({ message_id: msgId, created_commit_sequence: firstSeq });

    // Chat must NOT leak pending message prematurely (initial nor incremental).
    const mailRow = JSON.parse(String((readDb.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' AND id=?")
      .get(msgId) as { value_json: string }).value_json)) as Message;
    const chatId = mailRow.conversationId;
    expect(readGroupMailbox(readDb, ownerViewer, { role: editor, conversationId: chatId })
      .entries.map(e => e.value.messageId)).not.toContain(msgId);
    expect(snap({ mailbox: { roleId: editor.roleId, conversationId: chatId } })
      .conversationSnapshot?.entries.map(e => e.value.messageId)).not.toContain(msgId);

    // Authorized role still wakes, reads delivery/status, acknowledges, and replies referencing pending message.
    safeWriter.commit(wire('fixture.deliver', 'cmd-queue', {}), ownerCaller, (tx) => {
      if (!tx.readRow({ domain: 'conversations.roundDelivery', id: JSON.stringify([msgId, editor.roleId]) })) {
        tx.apply(recordDelivery(tx, queuedDelivery(mailRow, editor)));
      }
      return { status: 'applied', commandId: 'cmd-queue', result: {}, commitSequence: tx.commitSequence };
    });
    expect(mailWakesRole(readDb, editor, mailRow)).toBe(true);
    expect(readGroupDeliveryStatus(readDb, { author: roleAuthor(editor) }, editor, { conversationId: chatId }).messages)
      .toContainEqual(expect.objectContaining({ message: expect.objectContaining({ messageId: msgId }) }));

    // Reply targeting the pending message records canonical sourceRef and reconciles cleanly after endpoint lands.
    const followRcpt = execute(safeWriter, wire('conversation.send', 'cmd-follow', {
      kind: 'post', conversationId: 'shared', messageId: 'follow-msg', body: 'follow up',
      causeKind: 'message', causeId: msgId,
    }), { ...ownerCaller, principal: 'role', subjectId: editor.roleId }, groups['conversation.send']);
    expect(followRcpt.status).toBe('received');

    // Note: if Phase 2 FK failed because pending-msg isn't in memory.original yet, follow-msg ALSO lands cleanly in pending OR succeeds after reconciliation!
    // Check relation in memory or pending before reconciliation:
    expect(openRoleActivityRead(readDb, { world, roleId: editor.roleId }, { author: roleAuthor(editor) }).collection.throughSequence)
      .toBe(firstSeq - 1);
    expect(openRoleActivityRead(readDb, { world, roleId: outsider.roleId }, { author: roleAuthor(outsider) }).collection.throughSequence)
      .toBe(watermark(readDb));

    // Before reconciliation, memory.original is unpublished (undefined) for outsiders while group visibility allows public mail provenance.
    expect(canReadMailSource(readDb, { author: roleAuthor(outsider) }, { holder: host, sourceId: msgId })).toBe(true);
    expect(readMailOriginal(readDb, { author: roleAuthor(outsider) }, expectedRecId)).toBeUndefined();

    // Direct openRoleActivityRead entries (mailIsVisible, canReadAction, workIsVisible) succeed for authorized role while SAVEPOINT is pending.
    if (failStage === 'original') {
      const assignRow = JSON.parse(String((readDb.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.assignment' AND id=?")
        .get(expectedSourceId) as { value_json: string }).value_json));
      safeWriter.commit(wire('fixture.pendingAct', 'cmd-act-sp', {}), ownerCaller, (tx) => {
        const round = { role: editor, attemptId: 'att-sp', sessionId: 'sess-sp', occupancyGeneration: 1, roundId: 'r-sp' };
        tx.apply({
          rows: [{
            ref: { domain: 'approvals.action', id: 'act-sp' }, expectedVersion: 0,
            next: { version: 1, value: { binding: { actionId: 'act-sp', scope: 'world', worldId: world.worldId,
              execution: host, operation: 'op', target: {}, parameterDigest: 'c'.repeat(64), expiresAtMs: 999999,
              originalAction: { holder: host, sourceId: expectedSourceId, round, settingsVersion: 'v1' },
              mailbox: { role: editor, conversationId: chatId, messageId: msgId },
              request: { kind: 'session', connectionId: 'c-sp', requestId: 'r-sp' } } } },
          }],
        });
        return { status: 'applied', commandId: 'cmd-act-sp', result: {}, commitSequence: tx.commitSequence };
      });
      const roleReader = openRoleActivityRead(readDb, { world, roleId: editor.roleId }, { author: roleAuthor(editor) });
      expect(roleReader.mailIsVisible(msgId)).toBe(true);
      expect(roleReader.workIsVisible(assignRow)).toBe(true);
      expect(roleReader.canReadAction('act-sp')).toBe(true);
      // Pending mail still stays out of ordinary chat while unreconciled.
      expect(readGroupMailbox(readDb, { author: roleAuthor(editor) }, { role: editor, conversationId: chatId })
        .entries.map(e => e.value.messageId)).not.toContain(msgId);
    }

    // Restart reconciliation: rebuild entries out of order (follow-up edge before root endpoint!) to prove Phase 1+2 ordering.
    const beforeReconcile = watermark(db);
    const toReconcile: ReconcileMemoryEntry[] = [];
    const currentPending = db.prepare('SELECT * FROM memory_pending_sources ORDER BY created_commit_sequence ASC, created_ordinal ASC').all() as {
      pending_id: string; category: ReconcileMemoryEntry['category']; created_commit_sequence: number; created_ordinal: number;
      conversation_id: string | null; role_id: string | null; message_id: string; payload_json: string;
    }[];
    const built = currentPending.map((p) => {
      const m = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' AND id=?")
        .get(p.message_id) as { value_json: string }).value_json)) as Message;
      const payload = JSON.parse(p.payload_json) as { replyTo?: { holder: { deviceId: string; instanceId: string }; sourceId: string } };
      const targetRef = m.causeKind === 'message' && m.causeId
        ? payload.replyTo ?? { holder: host, sourceId: m.causeId === msgId ? expectedSourceId : m.causeId }
        : undefined;
      const srcId = p.category === 'assignment' ? expectedSourceId : m.messageId;
      const rec = {
        holder: host, sourceId: srcId,
        recordId: originalId({ holder: host, sourceId: srcId }),
        kind: (targetRef ? 'reply' : (p.category === 'assignment' ? 'assignment' : 'message')) as 'assignment' | 'message' | 'reply',
        scope: 'world' as const, worldId: world.worldId,
        role: editor, author: m.sender, commandId: m.commandId, occurredAtMs: 2000,
        body: m.body, conversationId: m.conversationId,
      };
      return {
        pendingId: p.pending_id,
        category: p.category,
        createdCommitSequence: p.created_commit_sequence,
        createdOrdinal: p.created_ordinal,
        conversationId: p.conversation_id ?? undefined,
        roleId: p.role_id ?? undefined,
        occurredAtMs: 2000,
        record: rec,
        relations: targetRef ? [{ edgeId: relationId({ fromRecordId: rec.recordId, kind: 'reply', toRecordId: originalId(targetRef) }),
          fromRecordId: rec.recordId, kind: 'reply' as const, toRecordId: originalId(targetRef) }] : [],
        message: {
          messageId: m.messageId, authorKind: m.sender.kind, authorSubjectId: m.sender.subjectId,
          scope: 'world', worldId: world.worldId, commandId: m.commandId, memberVersion: m.memberVersion,
          ...(m.causeKind !== undefined && { causeKind: m.causeKind }),
          ...(m.causeId !== undefined && { causeId: m.causeId }),
        },
      } satisfies ReconcileMemoryEntry;
    });
    // Pass reverse order to confirm Phase 1 + sorted order publishes endpoints before dependent relations.
    toReconcile.push(...[...built].reverse());

    const reconcileRcpt = safeWriter.commit(wire('memory.reconcile', 'cmd-reconcile', {}), ownerCaller, (tx) => {
      const res = applyPendingMemoryReconciliation(db, world, tx, toReconcile);
      expect(res.failed).toEqual([]);
      expect(res.publishedIds).toHaveLength(built.length);
      return { status: 'applied', commandId: 'cmd-reconcile', result: {}, commitSequence: tx.commitSequence };
    });
    expect(reconcileRcpt.status).toBe('applied');
    const recSeq = 'error' in reconcileRcpt ? 0 : reconcileRcpt.commitSequence;

    // Preserves createdPosition while advancing publishedPosition; clears pending table.
    expect(db.prepare('SELECT count(*) AS n FROM memory_pending_sources').get()).toEqual({ n: 0 });
    const entry = db.prepare("SELECT created_commit_sequence, published_commit_sequence FROM memory_entries WHERE category='message' AND entry_key=?")
      .get(msgId) as { created_commit_sequence: number; published_commit_sequence: number };
    expect(entry.created_commit_sequence).toBe(firstSeq);
    expect(entry.published_commit_sequence).toBe(recSeq);

    // Chat (including incremental read after firstSeq / beforeReconcile) now surfaces reconciled message cleanly!
    expect(subscribeGroupMailbox(readDb, ownerViewer, { role: editor, conversationId: chatId, after: { commitSequence: beforeReconcile, atCommitEnd: true } })
      .entries.map(e => e.value.messageId)).toContain(msgId);
    expect(snap({ mailbox: { roleId: editor.roleId, conversationId: chatId, after: { commitSequence: beforeReconcile, atCommitEnd: true } } })
      .conversationUpdate?.entries.map(e => e.value.messageId)).toContain(msgId);
    expect(derivedOriginalsWatermark(readDb, watermark(readDb), { viewer: ownerViewer })).toBe(watermark(readDb));
    // Verify wakeup row persisted untouched.
    expect(readDb.prepare("SELECT value_json FROM current_rows WHERE domain='wakeups.mail' AND id=?").get(editor.roleId)).toBeDefined();
  } finally {
    readDb.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps valid pending siblings advancing when another pending item fails per-item reconciliation SAVEPOINT', () => {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  try {
    setupWorld(db);
    let fail = true;
    const faulty = worldTransactions(db, world, undefined, {
      now: () => 3000,
      onMemoryStage() {
        if (fail) {
          fail = false;
          throw new Error('fault batch');
        }
      },
    });
    faulty.commit(wire('fixture.batch', 'cmd-batch', {}), ownerCaller, (tx) => {
      for (const id of ['bad-rel', 'good-msg']) {
        tx.apply({
          rows: [
            {
              ref: { domain: 'conversations.message', id }, expectedVersion: 0,
              next: { version: 1, value: { conversationId: 'shared', messageId: id, commandId: 'cmd-batch', body: id,
                scope: 'world', worldId: world.worldId, workspace, sender: ownerAuthor, recipients: [editor], memberVersion: 1, commitSequence: tx.commitSequence } },
            },
            {
              ref: { domain: 'conversations.delivery', id: JSON.stringify([id, editor.roleId]) }, expectedVersion: 0,
              next: { version: 1, value: { messageId: id, memberVersion: 1, recipient: editor, commitSequence: tx.commitSequence, status: 'pending' } },
            },
          ],
        });
      }
      return { status: 'received', commandId: 'cmd-batch', result: {}, commitSequence: tx.commitSequence };
    });

    const writer = worldTransactions(db, world, undefined, { now: () => 3001 });
    const badId = originalId({ holder: host, sourceId: 'bad-rel' });
    const goodId = originalId({ holder: host, sourceId: 'good-msg' });
    const missingTarget = originalId({ holder: host, sourceId: 'does-not-exist' });
    const snapBatch = snapshotReader(db);
    let seqS1 = 0;
    const entriesBatch: ReconcileMemoryEntry[] = [
      {
        pendingId: JSON.stringify(['message', 'bad-rel']), category: 'message', createdCommitSequence: 2, createdOrdinal: 0,
        conversationId: 'shared', roleId: editor.roleId, occurredAtMs: 3000,
        record: { holder: host, sourceId: 'bad-rel', recordId: badId, kind: 'reply', scope: 'world', worldId: world.worldId,
          role: editor, author: ownerAuthor, commandId: 'cmd-batch', occurredAtMs: 3000, body: 'bad-rel', conversationId: 'shared' },
        relations: [{ edgeId: relationId({ fromRecordId: badId, kind: 'reply', toRecordId: missingTarget }),
          fromRecordId: badId, kind: 'reply', toRecordId: missingTarget }],
        message: {
          messageId: 'bad-rel', sender: ownerAuthor, recipients: [editor], authorKind: 'owner', authorSubjectId: 'owner',
          scope: 'world', worldId: world.worldId, commandId: 'cmd-batch', memberVersion: 1,
        },
      },
      {
        pendingId: JSON.stringify(['message', 'good-msg']), category: 'message', createdCommitSequence: 2, createdOrdinal: 1,
        conversationId: 'shared', roleId: editor.roleId, occurredAtMs: 3000,
        record: { holder: host, sourceId: 'good-msg', recordId: goodId, kind: 'message', scope: 'world', worldId: world.worldId,
          role: editor, author: ownerAuthor, commandId: 'cmd-batch', occurredAtMs: 3000, body: 'good-msg', conversationId: 'shared' },
        relations: [],
        message: {
          messageId: 'good-msg', sender: ownerAuthor, recipients: [editor], authorKind: 'owner', authorSubjectId: 'owner',
          scope: 'world', worldId: world.worldId, commandId: 'cmd-batch', memberVersion: 1,
        },
      },
    ];

    writer.commit(wire('memory.reconcile', 'cmd-rec', {}), ownerCaller, (tx) => {
      const outcome = applyPendingMemoryReconciliation(db, world, tx, entriesBatch);
      expect(outcome.publishedIds).toEqual([JSON.stringify(['message', 'good-msg'])]);
      expect(outcome.failed).toHaveLength(1);
      expect(outcome.failed[0]!.pendingId).toBe(JSON.stringify(['message', 'bad-rel']));
      seqS1 = tx.commitSequence;
      return { status: 'applied', commandId: 'cmd-rec', result: {}, commitSequence: tx.commitSequence };
    });

    // Phase 2 failure rolled back bad-rel COMPLETELY inside reconcile_batch (zero half-published original/entry/role/map rows!).
    expect(readMailOriginal(db, ownerViewer, badId)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM memory_message_map WHERE message_id=?').get('bad-rel')).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM memory_entries WHERE category='message' AND entry_key=?").get('bad-rel')).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM memory_entry_roles WHERE category='message' AND entry_key=?").get('bad-rel')).toBeUndefined();
    expect(readMailOriginal(db, ownerViewer, goodId)?.body).toBe('good-msg');
    expect(db.prepare("SELECT published_commit_sequence FROM memory_entries WHERE category='message' AND entry_key=?")
      .get('good-msg')).toEqual({ published_commit_sequence: seqS1 });
    expect(db.prepare('SELECT pending_id FROM memory_pending_sources').all()).toEqual([
      { pending_id: JSON.stringify(['message', 'bad-rel']) },
    ]);

    // Simulated restart duplicate replay of already-published good-msg publishes once & preserves original published_commit_sequence.
    writer.commit(wire('memory.reconcile', 'cmd-rec-dup', {}), ownerCaller, (tx) => {
      const dup = applyPendingMemoryReconciliation(db, world, tx, [entriesBatch[1]!]);
      expect(dup.failed).toEqual([]);
      return { status: 'applied', commandId: 'cmd-rec-dup', result: {}, commitSequence: tx.commitSequence };
    });
    expect(db.prepare("SELECT published_commit_sequence FROM memory_entries WHERE category='message' AND entry_key=?")
      .get('good-msg')).toEqual({ published_commit_sequence: seqS1 });

    // Once missingTarget arrives and bad-rel reconciles at S2 > S1, published_commit_sequence = S2 surfaces in after=S1 incremental reads!
    writer.commit(wire('fixture.target', 'cmd-seed-target', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [{
          ref: { domain: 'memory.original', id: missingTarget }, expectedVersion: 0,
          next: { version: 1, value: { recordId: missingTarget, holder: host, sourceId: 'does-not-exist', kind: 'message',
            scope: 'world', worldId: world.worldId, role: editor, author: ownerAuthor, commandId: 'cmd-t', occurredAtMs: 2999, body: 'target' } },
        }],
      });
      return { status: 'applied', commandId: 'cmd-seed-target', result: {}, commitSequence: tx.commitSequence };
    });
    let seqS2 = 0;
    writer.commit(wire('memory.reconcile', 'cmd-rec-2', {}), ownerCaller, (tx) => {
      const outcome2 = applyPendingMemoryReconciliation(db, world, tx, [entriesBatch[0]!]);
      expect(outcome2.publishedIds).toEqual([JSON.stringify(['message', 'bad-rel'])]);
      expect(outcome2.failed).toEqual([]);
      seqS2 = tx.commitSequence;
      return { status: 'applied', commandId: 'cmd-rec-2', result: {}, commitSequence: tx.commitSequence };
    });
    expect(seqS2).toBeGreaterThan(seqS1);
    expect(readMailOriginal(db, ownerViewer, badId)?.body).toBe('bad-rel');
    expect(db.prepare("SELECT created_commit_sequence, published_commit_sequence FROM memory_entries WHERE category='message' AND entry_key=?")
      .get('bad-rel')).toEqual({ created_commit_sequence: 2, published_commit_sequence: seqS2 });
    expect(subscribeGroupMailbox(db, ownerViewer, { role: editor, conversationId: 'shared', after: { commitSequence: seqS1, atCommitEnd: true } }).entries.map(e => e.value.messageId))
      .toContain('bad-rel');
    expect(snapBatch({ mailbox: { roleId: editor.roleId, conversationId: 'shared', after: { commitSequence: seqS1, atCommitEnd: true } } }).conversationUpdate?.entries.map(e => e.value.messageId))
      .toContain('bad-rel');
  } finally {
    db.close();
  }
});

it('keeps approval pending message_id NULL so published mail stays visible, and preserves blind replay published_ordinal order', () => {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  try {
    setupWorld(db);
    const writer = worldTransactions(db, world, undefined, { now: () => 4000 });
    const snap = snapshotReader(db);
    const round = { role: editor, attemptId: 'att-a2', sessionId: 's-a2', occupancyGeneration: 1, roundId: 'r-a2' };

    // Publish message 'm-pub-ok' cleanly BEFORE an approval failure for that same mailbox messageId.
    writer.commit(wire('fixture.pubMail', 'cmd-pub-ok', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'conversations.message', id: 'm-pub-ok' }, expectedVersion: 0,
            next: { version: 1, value: {
              conversationId: 'shared', messageId: 'm-pub-ok', commandId: 'cmd-pub-ok', body: 'published body',
              scope: 'world', worldId: world.worldId, workspace, sender: ownerAuthor, recipients: [editor], memberVersion: 1, commitSequence: tx.commitSequence,
            } },
          },
          {
            ref: { domain: 'conversations.delivery', id: JSON.stringify(['m-pub-ok', editor.roleId]) }, expectedVersion: 0,
            next: { version: 1, value: { messageId: 'm-pub-ok', memberVersion: 1, recipient: editor, commitSequence: tx.commitSequence, status: 'pending' } },
          },
        ],
      });
      return { status: 'received', commandId: 'cmd-pub-ok', result: {}, commitSequence: tx.commitSequence };
    });

    // Trigger SAVEPOINT failure on approvals.approval pointing to already-published 'm-pub-ok'.
    let inject = true;
    const faulty = worldTransactions(db, world, undefined, {
      now: () => 4100,
      onMemoryStage() {
        if (inject) {
          inject = false;
          throw new Error('fault approval');
        }
      },
    });
    faulty.commit(wire('fixture.appPend', 'cmd-app-pend', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'owner-inbox.item', id: 'item-a2' }, expectedVersion: 0,
            next: { version: 1, value: {
              itemId: 'item-a2', kind: 'approval', sourceId: 'act-a2', scope: 'world', worldId: world.worldId,
              sourceRole: editor, conversationId: 'shared', status: 'open', visibility: 'world',
            } },
          },
          {
            ref: { domain: 'approvals.action', id: 'act-a2' }, expectedVersion: 0,
            next: { version: 1, value: { binding: {
              actionId: 'act-a2', scope: 'world', worldId: world.worldId, execution: host, operation: 'op', target: {},
              parameterDigest: 'd'.repeat(64), expiresAtMs: 999999,
              originalAction: { holder: host, sourceId: 'src-a2', round, settingsVersion: 'v1' },
              mailbox: { role: editor, conversationId: 'shared', messageId: 'm-pub-ok' },
              request: { kind: 'session', connectionId: 'c2', requestId: 'r2' },
            } } },
          },
          {
            ref: { domain: 'approvals.approval', id: 'approval/act-a2' }, expectedVersion: 0,
            next: { version: 1, value: { approvalId: 'approval/act-a2', actionId: 'act-a2', itemId: 'item-a2', state: 'pending' } },
          },
        ],
      });
      return { status: 'applied', commandId: 'cmd-app-pend', result: {}, commitSequence: tx.commitSequence };
    });

    const appPending = db.prepare("SELECT category, message_id, payload_json FROM memory_pending_sources WHERE category='approval'")
      .get() as { category: string; message_id: string | null; payload_json: string };
    expect(appPending.message_id).toBeNull();
    expect(JSON.parse(appPending.payload_json)).toMatchObject({ kind: 'approval', mailboxMessageId: 'm-pub-ok' });

    // Published mail stays completely visible in both readGroupMailbox and snapshotReader!
    expect(readGroupMailbox(db, ownerViewer, { role: editor, conversationId: 'shared' }).entries.map(e => e.value.messageId))
      .toContain('m-pub-ok');
    expect(snap({ mailbox: { roleId: editor.roleId, conversationId: 'shared' } }).conversationSnapshot?.entries
      .filter(e => e.kind === 'message').map(e => e.value.messageId)).toContain('m-pub-ok');

    // Blind reply duplicate replay in changed batch order preserves initial published_commit_sequence & published_ordinal!
    const brEntries: ReconcileMemoryEntry[] = ['br-dup-1', 'br-dup-2'].map((replyId, idx) => ({
      pendingId: JSON.stringify(['blindReply', 'shared', replyId]),
      category: 'blindReply',
      createdCommitSequence: 5,
      createdOrdinal: idx,
      conversationId: 'shared',
      roleId: editor.roleId,
      occurredAtMs: 4200 + idx,
      blindReply: {
        conversationId: 'shared', replyId, holder: host, worldId: world.worldId, scope: 'world',
        memberVersion: 1, author: roleAuthor(editor), collector: ownerAuthor, body: 'b-' + replyId,
        sourceRefs: [], commandId: 'cmd-' + replyId, occurredAtMs: 4200 + idx,
      },
    }));
    let seqFirst = 0;
    writer.commit(wire('memory.reconcile', 'cmd-br-1', {}), ownerCaller, (tx) => {
      seqFirst = tx.commitSequence;
      expect(applyPendingMemoryReconciliation(db, world, tx, brEntries).publishedIds).toHaveLength(2);
      return { status: 'applied', commandId: 'cmd-br-1', result: {}, commitSequence: tx.commitSequence };
    });
    writer.commit(wire('memory.reconcile', 'cmd-br-replay', {}), ownerCaller, (tx) => {
      applyPendingMemoryReconciliation(db, world, tx, [brEntries[1]!, brEntries[0]!]);
      return { status: 'applied', commandId: 'cmd-br-replay', result: {}, commitSequence: tx.commitSequence };
    });
    const blindRows = db.prepare(`SELECT reply_id, published_commit_sequence, published_ordinal
      FROM memory_blind_originals WHERE conversation_id='shared' ORDER BY reply_id`).all();
    expect(blindRows).toEqual([
      { reply_id: 'br-dup-1', published_commit_sequence: seqFirst, published_ordinal: 0 },
      { reply_id: 'br-dup-2', published_commit_sequence: seqFirst, published_ordinal: 1 },
    ]);
  } finally {
    db.close();
  }
});
