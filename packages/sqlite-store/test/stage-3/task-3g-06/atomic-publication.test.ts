import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import { baselinePaths } from '@rawdesk/command-runtime/update-ports';
import { originalId, relationId } from '@rawdesk/command-runtime/work-ports';
import type { MessageAuthor, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import { getValidator as getOriginalValidator } from '@rawdesk/contracts/original/validate';
import { inspectBaseline } from '../../../src/backup/verify.js';
import { readGroupMailbox, subscribeGroupMailbox } from '../../../src/group-read.js';
import { openRoleActivityRead } from '../../../src/role-activity-read.js';
import { canReadMailSource, readBlindReply, readMailOriginal } from '../../../src/source-visibility.js';
import { openWorldDatabase, watermark } from '../../../src/world-db.js';
import { batchWorldTransactions, worldTransactions, type WriterTxSample } from '../../../src/writer.js';

const world = { deviceId: 'mac', instanceId: 'g06-unit', worldId: 'world-g06' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const workspace: WorkspaceRef = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
const roleA: RoleAddress = { ...world, roleId: 'editor' };
const roleB: RoleAddress = { ...world, roleId: 'reviewer' };
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const roleAuthor = (role: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: role.roleId });
const ownerCaller: AuthenticatedCaller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const trustedOwner = (c: AuthenticatedCaller) => c.principal === 'owner' && c.sourceGeneration === 1;
const ownerViewer = { author: ownerAuthor, trustedOwner: true };

function wire(method: string, commandId: string, params: Record<string, unknown>, expectedVersion?: number): WireCommandEnvelope {
  return { protocolMajor: 1, target: world, method, commandId, params, ...(expectedVersion !== undefined && { expectedVersion }) };
}

function seedWorldRoles(db: DatabaseSync, timings: WriterTxSample[] = [], nowMs = 5000) {
  const writer = worldTransactions(db, world, undefined, {
    now: () => nowMs,
    onTransactionTiming: sample => timings.push(sample),
  });
  const seed = (commandId: string, fn: (tx: WriteTransaction) => void) => {
    const rcpt = writer.commit(wire('fixture.seed', commandId, {}), ownerCaller, (tx) => {
      fn(tx);
      return { status: 'applied', commandId, result: {}, commitSequence: tx.commitSequence };
    });
    expect(rcpt.status).toBe('applied');
  };
  seed('org-init', (tx) => {
    tx.apply({
      rows: [
        { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
          next: { version: 1, value: { office: workspace, roleIds: [roleA.roleId, roleB.roleId] } } },
        ...[roleA, roleB].map(r => ({
          ref: { domain: 'organization.role', id: r.roleId }, expectedVersion: 0,
          next: { version: 1, value: { displayName: r.roleId, scope: 'world', worldId: world.worldId } },
        })),
        { ref: { domain: 'conversations.membership', id: 'panel' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, roleAuthor(roleA), roleAuthor(roleB)] } } },
      ],
    });
  });
  return writer;
}

it('publishes memory originals, relations, message map, and entries atomically on commit without background collection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g06-atomic-'));
  const dbPath = join(dir, 'world.sqlite');
  const writeDb = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    expect(writeDb.prepare("SELECT name FROM sqlite_schema WHERE name='conversations_blind_reply'").get()).toBeUndefined();
    expect(writeDb.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name IN ('collaboration_file_blind','collaboration_blind_receipt')").all()).toEqual([]);

    const timings: WriterTxSample[] = [];
    const writer = seedWorldRoles(writeDb, timings, 12345);
    const groups = groupHandlers({
      readBlindReply: (v, c, r) => readBlindReply(writeDb, v, c, r),
      trustedOwner,
      now: () => 12345,
    });

    const sendRcpt = execute(writer, wire('conversation.send', 'cmd-open', {
      kind: 'post', conversationId: 'panel', messageId: 'm-1', body: 'first group note',
    }), { ...ownerCaller, principal: 'role', subjectId: roleA.roleId }, groups['conversation.send']);
    expect(sendRcpt.status).toBe('received');

    const replyRcpt = execute(writer, wire('conversation.send', 'cmd-reply', {
      kind: 'post', conversationId: 'panel', messageId: 'm-2', body: 'reply note',
      causeKind: 'message', causeId: 'm-1',
    }), { ...ownerCaller, principal: 'role', subjectId: roleB.roleId }, groups['conversation.send']);
    expect(replyRcpt.status).toBe('received');

    // Immediately visible on a separate read-only connection without starting startCollection.
    const rec1Id = originalId({ holder: host, sourceId: 'm-1' });
    const rec2Id = originalId({ holder: host, sourceId: 'm-2' });
    const relKey = relationId({ fromRecordId: rec2Id, kind: 'reply', toRecordId: rec1Id });

    const orig1 = readMailOriginal(readDb, ownerViewer, rec1Id);
    const orig2 = readMailOriginal(readDb, ownerViewer, rec2Id);
    expect(orig1).toMatchObject({ recordId: rec1Id, sourceId: 'm-1', body: 'first group note', kind: 'message', occurredAtMs: 12345, role: roleA });
    expect(orig2).toMatchObject({ recordId: rec2Id, sourceId: 'm-2', body: 'reply note', kind: 'reply', occurredAtMs: 12345, role: roleB });
    expect(getOriginalValidator('#/definitions/OriginalRecord')(orig1)).toBe(true);
    expect(getOriginalValidator('#/definitions/OriginalRecord')(orig2)).toBe(true);

    const relRow = readDb.prepare("SELECT value_json FROM current_rows WHERE domain='memory.relation' AND id=?").get(relKey) as { value_json: string } | undefined;
    expect(relRow && JSON.parse(relRow.value_json)).toEqual({ edgeId: relKey, fromRecordId: rec2Id, kind: 'reply', toRecordId: rec1Id });

    // Terminal roundReply committed directly via writer is also immediately visible on readDb without background collection.
    const roundRef = { role: roleA, attemptId: 'att-term', sessionId: 's-term', occupancyGeneration: 1, roundId: 'r-term' };
    writer.commit(wire('fixture.terminalReply', 'cmd-term-reply', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'occupancy.attempt', id: roundRef.attemptId }, expectedVersion: 0,
            next: { version: 1, value: { binding: { scope: 'world', worldId: world.worldId, round: roundRef, settingsVersion: 'v1' }, tree: { treeId: 't-term', treeGeneration: 1, launchId: 'l-term' } } },
          },
          {
            ref: { domain: 'execution.finalEvidence', id: 'rep-term' }, expectedVersion: 0,
            next: {
              version: 1,
              value: {
                kind: 'reply', holder: host, sourceId: 'rep-term', commandId: 'cmd-term-reply',
                causeId: 'm-2', settingsVersion: 'v1', scope: 'world', worldId: world.worldId,
                round: roundRef, body: 'terminal speech ready', conversationId: 'owner/' + roleA.roleId, occurredAtMs: 12346,
              },
            },
          },
        ],
      });
      return { status: 'applied', commandId: 'cmd-term-reply', result: {}, commitSequence: tx.commitSequence };
    });
    const repTermRecId = originalId({ holder: host, sourceId: 'rep-term' });
    expect(readMailOriginal(readDb, ownerViewer, repTermRecId)).toMatchObject({
      recordId: repTermRecId, sourceId: 'rep-term', kind: 'reply', body: 'terminal speech ready',
    });
    const repEdgeKey = relationId({ fromRecordId: repTermRecId, kind: 'reply', toRecordId: rec2Id });
    expect(readDb.prepare("SELECT value_json FROM current_rows WHERE domain='memory.relation' AND id=?").get(repEdgeKey)).toBeDefined();
    expect(readGroupMailbox(readDb, ownerViewer, { role: roleA, conversationId: 'owner/' + roleA.roleId }).entries)
      .toContainEqual(expect.objectContaining({
        kind: 'roundReply',
        value: expect.objectContaining({ sourceId: 'rep-term', body: 'terminal speech ready' }),
      }));

    // Verify multi-recipient audience indexing in memory_entry_roles & zero TEMP B-TREE EXPLAIN plans.
    const multiRcpt = execute(writer, wire('conversation.send', 'cmd-multi', {
      kind: 'post', conversationId: 'panel', messageId: 'm-multi', body: 'group broadcast', mentions: [roleA, roleB],
    }), ownerCaller, groups['conversation.send']);
    expect(multiRcpt.status).toBe('received');
    const roleAudience = readDb.prepare("SELECT role_id FROM memory_entry_roles WHERE category='message' AND entry_key=? ORDER BY role_id")
      .all('m-multi') as { role_id: string }[];
    expect(roleAudience.map(r => r.role_id)).toEqual(['editor', 'reviewer']);

    const captureQueries = (fn: () => void) => {
      const captured: { sql: string; args: unknown[] }[] = [];
      const origPrepare = readDb.prepare.bind(readDb);
      readDb.prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        for (const method of ['get', 'all', 'iterate'] as const) {
          const orig = stmt[method].bind(stmt);
          (stmt as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
            captured.push({ sql, args });
            return (orig as (...a: unknown[]) => unknown)(...args);
          };
        }
        return stmt;
      }) as typeof readDb.prepare;
      try { fn(); }
      finally { readDb.prepare = origPrepare; }
      return captured;
    };
    const captured = captureQueries(() => {
      readGroupMailbox(readDb, ownerViewer, { role: roleA, conversationId: 'panel' });
      readGroupMailbox(readDb, ownerViewer, { role: roleA });
      subscribeGroupMailbox(readDb, ownerViewer, { role: roleA, after: { commitSequence: 0, atCommitEnd: true } });
    });
    const planText = (sql: string, args: unknown[]) => (readDb.prepare('EXPLAIN QUERY PLAN ' + sql).all(...(args as never[])) as { detail: string }[])
      .map(r => r.detail).join(' | ');
    const pageQueries = captured.filter(q => q.sql.includes('FROM memory_entry_roles'));
    expect(pageQueries.length).toBeGreaterThanOrEqual(3);
    for (const q of pageQueries) {
      const plan = planText(q.sql, q.args);
      expect(plan).toContain('SEARCH');
      expect(plan).not.toMatch(/TEMP B-TREE|SCAN memory_entry_roles/);
    }

    // Never writes removed legacy execution.mailContext / execution.mailCommand / memory.collection/final rows.
    const legacyRows = readDb.prepare(`SELECT count(*) AS n FROM current_rows
      WHERE domain IN ('execution.mailContext','execution.mailCommand','memory.collection')`).get() as { n: number };
    expect(legacyRows.n).toBe(0);

    const mailbox = readGroupMailbox(readDb, ownerViewer, { role: roleA, conversationId: 'panel' });
    expect(mailbox.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['m-1', 'm-2', 'm-multi']);

    const act = openRoleActivityRead(readDb, { world, roleId: roleA.roleId }, ownerViewer);
    expect(act.collection.throughSequence).toBe(watermark(readDb));
    expect(act.messageLink('m-2')).toEqual({ holder: host, sourceId: 'm-2', recordId: rec2Id });

    // G02 4 monotonic timestamps emitted natively by writer.ts.
    expect(timings.length).toBeGreaterThanOrEqual(3);
    for (const sample of timings) {
      expect(sample.timingSource).toBe('engine-writer-4ts');
      expect(sample.beginImmediateAtMs).toBeLessThanOrEqual(sample.lockAcquiredAtMs);
      expect(sample.lockAcquiredAtMs).toBeLessThanOrEqual(sample.commitCalledAtMs);
      expect(sample.commitCalledAtMs).toBeLessThanOrEqual(sample.commitReturnedAtMs);
      expect(sample.committed).toBe(true);
      expect(sample.commitSequence).toBeGreaterThan(0);
    }

    // No-op read-only command emits committed:false, commitSequence:null with monotonic timestamps.
    writer.commit(wire('fixture.noop', 'cmd-noop', {}), ownerCaller, () => ({
      status: 'applied', commandId: 'cmd-noop', result: {}, commitSequence: 0,
    }));
    const last = timings.at(-1)!;
    expect(last.committed).toBe(false);
    expect(last.commitSequence).toBeNull();
    expect(last.beginImmediateAtMs).toBeLessThanOrEqual(last.commitReturnedAtMs);
  } finally {
    readDb.close();
    writeDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('assigns deterministic ordinal across all 5 fact categories sorted by canonical tuple byte order', () => {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  try {
    const writer = seedWorldRoles(db);
    const attemptId = 'att-ord';
    const commitSeq = watermark(db) + 1;

    const rcpt = writer.commit(wire('fixture.mixed', 'cmd-mixed', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'occupancy.attempt', id: attemptId }, expectedVersion: 0,
            next: { version: 1, value: { binding: { scope: 'world', worldId: world.worldId, round: { role: roleA, attemptId, sessionId: 's', occupancyGeneration: 1, roundId: 'r' }, settingsVersion: 'v1' }, tree: { treeId: 't', treeGeneration: 1, launchId: 'l' } } },
          },
          // Intentional reverse insertion order to verify canonical byte-order sorting per category:
          { ref: { domain: 'owner-inbox.item', id: 'item-z' }, expectedVersion: 0,
            next: { version: 1, value: { kind: 'question', itemId: 'item-z', createdAtMs: 55, conversationId: 'c1', visibility: 'owner', sourceId: 'msg-z' } } },
          { ref: { domain: 'owner-inbox.item', id: 'item-a' }, expectedVersion: 0,
            next: { version: 1, value: { kind: 'question', itemId: 'item-a', createdAtMs: 55, conversationId: 'c1', visibility: 'owner', sourceId: 'msg-a' } } },
          { ref: { domain: 'conversations.blindReply', id: 'br-z' }, expectedVersion: 0,
            next: { version: 1, value: { conversationId: 'panel', replyId: 'r-z', memberVersion: 1, author: roleAuthor(roleA), collector: ownerAuthor, body: 'b2', sourceRefs: [], receipt: { commandId: 'c-br', commitSequence: tx.commitSequence } } } },
          { ref: { domain: 'conversations.blindReply', id: 'br-a' }, expectedVersion: 0,
            next: { version: 1, value: { conversationId: 'panel', replyId: 'r-a', memberVersion: 1, author: roleAuthor(roleA), collector: ownerAuthor, body: 'b1', sourceRefs: [], receipt: { commandId: 'c-br', commitSequence: tx.commitSequence } } } },
          { ref: { domain: 'execution.finalEvidence', id: 'rep-z' }, expectedVersion: 0,
            next: { version: 1, value: { kind: 'reply', holder: host, sourceId: 'rep-z', commandId: 'c-rep', causeId: 'c', settingsVersion: 'v1', scope: 'world', worldId: world.worldId, round: { role: roleA, attemptId, sessionId: 's', occupancyGeneration: 1, roundId: 'r' }, body: 'reply z', occurredAtMs: 50 } } },
          { ref: { domain: 'execution.finalEvidence', id: 'rep-a' }, expectedVersion: 0,
            next: { version: 1, value: { kind: 'reply', holder: host, sourceId: 'rep-a', commandId: 'c-rep', causeId: 'c', settingsVersion: 'v1', scope: 'world', worldId: world.worldId, round: { role: roleA, attemptId, sessionId: 's', occupancyGeneration: 1, roundId: 'r' }, body: 'reply a', occurredAtMs: 50 } } },
          { ref: { domain: 'conversations.message', id: 'msg-z' }, expectedVersion: 0,
            next: { version: 1, value: { conversationId: 'panel', messageId: 'msg-z', commandId: 'c-msg', body: 'mz', scope: 'world', worldId: world.worldId, workspace, sender: ownerAuthor, recipients: [roleA], memberVersion: 1, commitSequence: tx.commitSequence } } },
          { ref: { domain: 'conversations.message', id: 'msg-a' }, expectedVersion: 0,
            next: { version: 1, value: { conversationId: 'panel', messageId: 'msg-a', commandId: 'c-msg', body: 'ma', scope: 'world', worldId: world.worldId, workspace, sender: ownerAuthor, recipients: [roleA], memberVersion: 1, commitSequence: tx.commitSequence } } },
        ],
        events: [{ eventId: 'evt-1', kind: 'test.evt', target: roleA, commandId: 'cmd-mixed', data: {} }],
      });
      return { status: 'applied', commandId: 'cmd-mixed', result: {}, commitSequence: tx.commitSequence };
    });
    expect(rcpt.status).toBe('applied');

    const ordinals = db.prepare(`SELECT fact_domain, fact_key, ordinal FROM memory_fact_ordinals
      WHERE commit_sequence=? ORDER BY ordinal ASC`).all(commitSeq) as { fact_domain: string; fact_key: string; ordinal: number }[];
    // Expected category + byte order:
    // 1. messages (msg-a, msg-z)
    // 2. roundReplies (rep-a, rep-z)
    // 3. blindReplies (r-a, r-z)
    // 4. ownerItems (item-a, item-z)
    // 5. other state changes + events ('event' < 'occupancy.attempt')
    expect(ordinals.map(o => [o.fact_domain, o.fact_key])).toEqual([
      ['conversations.message', 'msg-a'],
      ['conversations.message', 'msg-z'],
      ['execution.finalEvidence', JSON.stringify([attemptId, 'rep-a'])],
      ['execution.finalEvidence', JSON.stringify([attemptId, 'rep-z'])],
      ['conversations.blindReply', JSON.stringify(['panel', 'r-a'])],
      ['conversations.blindReply', JSON.stringify(['panel', 'r-z'])],
      ['owner-inbox.item', 'item-a'],
      ['owner-inbox.item', 'item-z'],
      ['event', 'evt-1'],
      ['occupancy.attempt', attemptId],
    ]);
    expect(ordinals.map(o => o.ordinal)).toEqual(ordinals.map((_, i) => i));
  } finally {
    db.close();
  }
});

it('publishes zero-local-role mail as world-owned original without fabricating raw role and verifies backup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g06-world-own-'));
  const updateId = 'upd-world-own';
  const paths = baselinePaths(updateId);
  const baseDbPath = join(dir, paths.database);
  mkdirSync(dirname(baseDbPath), { recursive: true });
  const db = openWorldDatabase({ path: baseDbPath, world, testSkipFullfsync: true });
  try {
    const writer = seedWorldRoles(db);
    const roundRef = { role: roleA, attemptId: 'att-appr', sessionId: 's-appr', occupancyGeneration: 1, roundId: 'r-appr' };
    const toolSrc = { holder: host, sourceId: 'tool-act-1', round: roundRef, settingsVersion: 'v1' };
    const foreignRole: RoleAddress = { deviceId: 'other', instanceId: 'remote', worldId: 'foreign-world', roleId: 'foreigner' };
    const rcpt = writer.commit(wire('conversation.send', 'cmd-foreign', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'runtime.updateTicket', id: updateId }, expectedVersion: 0,
            next: { version: 1, value: { updateId, world, consumption: { consumptionId: updateId } } },
          },
          {
            ref: { domain: 'occupancy.attempt', id: roundRef.attemptId }, expectedVersion: 0,
            next: { version: 1, value: {
              binding: { scope: 'world', worldId: world.worldId, execution: host, round: roundRef, settingsVersion: 'v1', accountRef: 'acc-1', accountConfigVersion: 'v1' },
              tree: { treeId: 't-ap', treeGeneration: 1, launchId: 'l-ap' },
            } },
          },
          {
            ref: { domain: 'memory.original', id: originalId(toolSrc) }, expectedVersion: 0,
            next: { version: 1, value: { recordId: originalId(toolSrc), holder: host, sourceId: 'tool-act-1', kind: 'action',
              scope: 'world', worldId: world.worldId, role: roleA, author: roleAuthor(roleA), commandId: 'cmd-t1',
              occurredAtMs: 4999, body: 'bash cmd', round: roundRef, settingsVersion: 'v1' } },
          },
          {
            ref: { domain: 'conversations.message', id: 'foreign-out' }, expectedVersion: 0,
            next: {
              version: 1,
              value: {
                conversationId: 'foreign-chat', messageId: 'foreign-out', commandId: 'cmd-foreign',
                body: 'to foreign world', scope: 'world', worldId: world.worldId, workspace,
                sender: ownerAuthor, recipients: [foreignRole], memberVersion: 1, commitSequence: tx.commitSequence,
              },
            },
          },
          {
            ref: { domain: 'conversations.message', id: 'appr-mail' }, expectedVersion: 0,
            next: {
              version: 1,
              value: {
                conversationId: 'panel', messageId: 'appr-mail', commandId: 'cmd-appr-mail',
                body: 'approval report text', scope: 'world', worldId: world.worldId, workspace,
                sender: roleAuthor(roleA), recipients: [], memberVersion: 1, commitSequence: tx.commitSequence,
              },
            },
          },
          {
            ref: { domain: 'approvals.action', id: 'act-app-1' }, expectedVersion: 0,
            next: { version: 1, value: { binding: {
              actionId: 'act-app-1', scope: 'world', worldId: world.worldId, execution: host, operation: 'git.push', target: {},
              parameterDigest: 'a'.repeat(64), expiresAtMs: 999999, originalAction: toolSrc,
              mailbox: { role: roleA, conversationId: 'panel', messageId: 'appr-mail' },
              request: { kind: 'session', connectionId: 'c1', requestId: 'r1' },
            } } },
          },
          {
            ref: { domain: 'owner-inbox.item', id: 'item-app-1' }, expectedVersion: 0,
            next: { version: 1, value: {
              kind: 'approval', itemId: 'item-app-1', status: 'open', visibility: 'world', sourceId: 'act-app-1',
              sourceRole: roleA, conversationId: 'panel', scope: 'world', worldId: world.worldId, createdAtMs: 5000, body: 'approve?',
            } },
          },
          {
            ref: { domain: 'approvals.approval', id: 'app-1' }, expectedVersion: 0,
            next: { version: 1, value: { approvalId: 'app-1', actionId: 'act-app-1', itemId: 'item-app-1', state: 'pending' } },
          },
          {
            ref: { domain: 'owner.challenge', id: 'chg-rej-1' }, expectedVersion: 0,
            next: { version: 1, value: {
              challengeId: 'chg-rej-1', controlId: 'owner', expiresAtMs: 999999,
              request: { operation: 'approvals.reject', targetId: 'app-1', targetVersion: 1, operationDigest: 'd-rej' },
            } },
          },
          {
            ref: { domain: 'owner.decision', id: 'dec-rej-1' }, expectedVersion: 0,
            next: { version: 1, value: {
              decisionId: 'dec-rej-1', challengeId: 'chg-rej-1', controlId: 'owner',
              operation: 'approvals.reject', targetId: 'app-1', targetVersion: 1, operationDigest: 'd-rej',
              decidedAtMs: 5005, commandId: 'cmd-rej-1',
            } },
          },
          {
            ref: { domain: 'approvals.decision', id: 'dec-rej-1' }, expectedVersion: 0,
            next: { version: 1, value: { decisionId: 'dec-rej-1', approvalId: 'app-1', actionId: 'act-app-1', outcome: 'rejected', reason: 'do not push' } },
          },
        ],
      });
      return { status: 'received', commandId: 'cmd-foreign', result: {}, commitSequence: tx.commitSequence };
    });
    expect(rcpt.status).toBe('received');

    // Clear all message and delivery rows -> cleared-mail sample DB retains world-owned, approval, and rejection originals + backup!
    db.exec("DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery')");
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery')").get()).toEqual({ n: 0 });

    const recId = originalId({ holder: host, sourceId: 'foreign-out' });
    const stored = readMailOriginal(db, ownerViewer, recId);
    expect(stored).toMatchObject({ recordId: recId, worldId: world.worldId, body: 'to foreign world', sourceId: 'foreign-out' });
    expect(stored).not.toHaveProperty('role');
    expect(getOriginalValidator('#/definitions/OriginalRecord')(stored)).toBe(true);
    expect(JSON.stringify(stored)).not.toContain('"raw"');

    const appOrig = readMailOriginal(db, ownerViewer, originalId({ holder: host, sourceId: 'app-1' }));
    const rejOrig = readMailOriginal(db, ownerViewer, originalId({ holder: host, sourceId: 'dec-rej-1' }));
    expect(appOrig).toMatchObject({ kind: 'approval', sourceId: 'app-1', body: 'approval report text' });
    expect(rejOrig).toMatchObject({ kind: 'rejection', sourceId: 'dec-rej-1', body: 'do not push' });

    // backup/verify must verify cleared-mail DB with world-owned and approval/rejection originals cleanly.
    db.close();
    const { createHash } = await import('node:crypto');
    const { writeFileSync } = await import('node:fs');
    const cfgDir = join(dir, paths.directory, 'files', 'configuration');
    mkdirSync(cfgDir, { recursive: true });
    for (const id of [
      [host.deviceId, host.instanceId, 'settings', roleA.roleId, 'v1'],
      [host.deviceId, host.instanceId, 'account', 'acc-1', 'v1'],
    ]) {
      writeFileSync(join(cfgDir, createHash('sha256').update(JSON.stringify(id)).digest('hex')), '{}');
    }
    const manifest = await inspectBaseline(dir, world, updateId);
    expect(manifest.updateId).toBe(updateId);
  } finally {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('redacts mail/blind/reply bodies in command_receipts after hashing full digest while keeping idempotency and conflict checks', () => {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  try {
    const batch = batchWorldTransactions(db, world);
    seedWorldRoles(db);
    const groups = groupHandlers({ readBlindReply: (v, c, r) => readBlindReply(db, v, c, r), trustedOwner, now: () => 100 });
    const inbox = inboxHandlers({ trustedOwner, canReadSource: (_tx, v, s) => canReadMailSource(db, v, s), now: () => 100 });

    // 1. Public mail post
    const postCmd = wire('conversation.send', 'cmd-redact-post', {
      kind: 'post', conversationId: 'panel', messageId: 'msg-sec', body: 'TOP_SECRET_MAIL_BODY',
    });
    const firstPost = execute(batch, postCmd, ownerCaller, groups['conversation.send']);
    expect(firstPost.status).toBe('received');
    // Same commandId + same body replays cached receipt using full pre-redaction SHA-256 digest:
    expect(execute(batch, postCmd, ownerCaller, groups['conversation.send'])).toEqual(firstPost);
    // Same commandId + modified body MUST return WRITE_CONFLICT (digest differs despite stripped request_json):
    expect(execute(batch, { ...postCmd, params: { ...postCmd.params, body: 'TAMPERED' } }, ownerCaller, groups['conversation.send']))
      .toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });

    // 2. Blind reply (open a blind conversation first)
    expect(execute(batch, wire('conversation.open', 'cmd-open-bl', {
      conversationId: 'blind-panel', members: [ownerAuthor, roleAuthor(roleA), roleAuthor(roleB)], collector: roleAuthor(roleB),
    }), ownerCaller, groups['conversation.open']).status).toBe('applied');
    const blindCmd = wire('conversation.send', 'cmd-redact-blind', {
      conversationId: 'blind-panel', kind: 'blindReply', replyId: 'br-sec', body: 'TOP_SECRET_BLIND_BODY',
    });
    expect(execute(batch, blindCmd, { ...ownerCaller, principal: 'role', subjectId: roleA.roleId }, groups['conversation.send']).status)
      .toBe('received');

    // 3. inbox.requestMaterial with materials content
    const matCmd: WireCommandEnvelope = {
      protocolMajor: 1, target: roleA, method: 'inbox.requestMaterial', commandId: 'cmd-redact-mat',
      params: {
        itemId: 'item-mat', messageId: 'msg-mat', conversationId: 'panel',
        recipient: ownerAuthor, body: 'TOP_SECRET_MAT_BODY',
        materials: [{ content: 'TOP_SECRET_MATERIAL_CONTENT', reason: 'secret reason' }],
      },
    };
    expect(execute(batch, matCmd, { ...ownerCaller, principal: 'role', subjectId: roleA.roleId }, inbox['inbox.requestMaterial']).status)
      .toBe('applied');
    batch.flush();

    const receipts = db.prepare('SELECT command_id, request_digest, request_json FROM command_receipts').all() as {
      command_id: string; request_digest: string; request_json: string;
    }[];
    const allReceiptsJson = JSON.stringify(receipts);
    expect(allReceiptsJson).not.toContain('TOP_SECRET_');

    const postReceipt = receipts.find(r => r.command_id === 'cmd-redact-post')!;
    expect(postReceipt.request_digest).toMatch(/^[0-9a-f]{64}$/);
    const canonical = JSON.stringify({ method: postCmd.method, target: postCmd.target, params: postCmd.params }, (_k, v) =>
      v !== null && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
        : v);
    const expectedDigest = createHash('sha256').update(canonical).digest('hex');
    expect(postReceipt.request_digest).toBe(expectedDigest);
    expect(JSON.parse(postReceipt.request_json)).toMatchObject({
      method: 'conversation.send',
      params: { kind: 'post', conversationId: 'panel', messageId: 'msg-sec' },
    });
    expect(JSON.parse(postReceipt.request_json).params).not.toHaveProperty('body');

    const matReceipt = JSON.parse(receipts.find(r => r.command_id === 'cmd-redact-mat')!.request_json);
    expect(matReceipt.params).not.toHaveProperty('body');
    expect(matReceipt.params.materials[0]).toEqual({ reason: 'secret reason' });
  } finally {
    db.close();
  }
});
