import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { MessageAuthor, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import { readGroupMailbox } from '../../src/group-read.js';
import { openRoleActivityRead } from '../../src/role-activity-read.js';
import { blindReplies, createSourceAccess, readBlindReply } from '../../src/source-visibility.js';
import { openWorldDatabase } from '../../src/world-db.js';
import { worldTransactions } from '../../src/writer.js';

const world = { deviceId: 'mac', instanceId: 'p2-vis', worldId: 'world-p2-vis' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const workspace: WorkspaceRef = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
const roleA: RoleAddress = { ...world, roleId: 'editor' };
const roleB: RoleAddress = { ...world, roleId: 'collector' };
const roleC: RoleAddress = { ...world, roleId: 'outsider' };
const roleAuthor = (r: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: r.roleId });
const ownerCaller: AuthenticatedCaller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const roleCaller = (r: RoleAddress): AuthenticatedCaller => ({ source: host, principal: 'role', subjectId: r.roleId, sourceGeneration: 1 });
const trustedOwner = (c: AuthenticatedCaller) => c.principal === 'owner' && c.sourceGeneration === 1;

const wire = (method: string, commandId: string, params: Record<string, unknown>): WireCommandEnvelope => ({
  protocolMajor: 1, target: world, method, commandId, params,
});

function setupWorld() {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  const writer = worldTransactions(db, world);
  writer.commit(wire('fixture.org', 'org-init', {}), ownerCaller, (tx) => {
    tx.apply({
      rows: [
        { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
          next: { version: 1, value: { office: workspace, roleIds: ['editor', 'collector', 'outsider'] } } },
        ...[roleA, roleB, roleC].map(r => ({
          ref: { domain: 'organization.role', id: r.roleId }, expectedVersion: 0,
          next: { version: 1, value: { displayName: r.roleId, scope: 'world', worldId: world.worldId } } })),
        { ref: { domain: 'conversations.membership', id: 'panel' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [roleAuthor(roleA), roleAuthor(roleB)] } } },
      ],
    });
    return { status: 'applied', commandId: 'org-init', result: {}, commitSequence: tx.commitSequence };
  });
  return { db, writer };
}

function captureExecutedQueries(db: DatabaseSync, fn: () => void) {
  const captured: { sql: string; args: SQLInputValue[] }[] = [];
  const origPrepare = db.prepare.bind(db);
  (db as unknown as { prepare: DatabaseSync['prepare'] }).prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    for (const method of ['get', 'all', 'iterate'] as const) {
      const orig = stmt[method].bind(stmt);
      (stmt as unknown as Record<string, unknown>)[method] = (...args: SQLInputValue[]) => {
        captured.push({ sql, args });
        return orig(...args);
      };
    }
    return stmt;
  }) as DatabaseSync['prepare'];
  try {
    fn();
  } finally {
    (db as unknown as { prepare: DatabaseSync['prepare'] }).prepare = origPrepare;
  }
  return captured;
}

function explain(db: DatabaseSync, sql: string, args: SQLInputValue[] = []) {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[])
    .map(r => r.detail).join(' | ');
}

it('uses indexed EXPLAIN plans for real production blind-reply, ASC backward pagination, and activity queries', () => {
  const { db, writer } = setupWorld();
  try {
    const handlers = groupHandlers({ readBlindReply: (v, c, r) => readBlindReply(db, v, c, r), trustedOwner, now: () => 5000 });
    execute(writer, wire('conversation.open', 'p-open', {
      conversationId: 'blind-plan', kind: 'blind', collector: roleAuthor(roleC),
      members: [roleAuthor(roleA), roleAuthor(roleB), roleAuthor(roleC)],
    }), ownerCaller, handlers['conversation.open']);
    execute(writer, wire('conversation.send', 'p-br', {
      kind: 'blindReply', conversationId: 'blind-plan', replyId: 'r-p1', body: 'blind plan test',
    }), roleCaller(roleA), handlers['conversation.send']);
    for (let i = 0; i < 105; i++) {
      execute(writer, wire('conversation.send', `p-m-${i}`, {
        kind: 'post', conversationId: 'panel', messageId: `m-plan-${i}`, workspace, body: `post ${i}`,
      }), roleCaller(roleA), handlers['conversation.send']);
    }

    const viewerA = { author: roleAuthor(roleA) };
    const captured = captureExecutedQueries(db, () => {
      readBlindReply(db, viewerA, 'blind-plan', 'r-p1');
      void [...blindReplies(db, viewerA, 0)];
      void [...blindReplies(db, viewerA, 0, 'blind-plan')];

      const whole1 = readGroupMailbox(db, viewerA, { role: roleA });
      if (whole1.position.nextCursor) {
        readGroupMailbox(db, viewerA, { role: roleA, cursor: whole1.position.nextCursor });
      }
      const conv1 = readGroupMailbox(db, viewerA, { role: roleA, conversationId: 'panel' });
      if (conv1.position.nextCursor) {
        readGroupMailbox(db, viewerA, { role: roleA, conversationId: 'panel', cursor: conv1.position.nextCursor });
      }
      const act = openRoleActivityRead(db, { world }, viewerA);
      void [...act.events(0, 200)];
      void [...act.eventChangesAfter({ commitSequence: 0, atCommitEnd: true }, 200)];
    });

    const blindQueries = captured.filter(q =>
      q.sql.includes('FROM memory_blind_originals') && q.sql.includes('WHERE'));
    expect(blindQueries.length).toBeGreaterThanOrEqual(3);
    for (const q of blindQueries) {
      const plan = explain(db, q.sql, q.args);
      expect(plan).toContain('SEARCH');
      expect(plan).not.toMatch(/\bSCAN memory_blind_originals\b|USE TEMP B-TREE/);
    }

    const rolePageQueries = captured.filter(q =>
      q.sql.includes('FROM memory_entry_roles') && q.sql.includes('ORDER BY created_commit_sequence DESC'));
    expect(rolePageQueries.length).toBe(4);
    for (const q of rolePageQueries) {
      const plan = explain(db, q.sql, q.args);
      expect(plan).toMatch(/memory_entry_roles_page|memory_entry_roles_conv_page/);
      expect(plan).not.toMatch(/\bSCAN memory_entry_roles\b|USE TEMP B-TREE/);
    }

    const actEventQueries = captured.filter(q => q.sql.includes('FROM activity_events ae'));
    expect(actEventQueries.length).toBeGreaterThanOrEqual(2);
    for (const q of actEventQueries) {
      const plan = explain(db, q.sql, q.args);
      expect(plan).not.toMatch(/\bSCAN (?:ae|activity_events)\b|USE TEMP B-TREE/);
    }
  } finally {
    db.close();
  }
});

it('preserves split activity_index_* and chat_delivery_fact_* trigger semantics across live, archived, special, and blindReply events', () => {
  const { db, writer } = setupWorld();
  try {
    // 1. Live message + delivery + conversation.sent + conversations.roundDelivery events
    writer.commit(wire('fixture.liveMail', 'm-live-cmd', {}), ownerCaller, (tx) => {
      const msg = {
        messageId: 'm-live', commandId: 'm-live-cmd', conversationId: 'panel', memberVersion: 1, workspace,
        sender: roleAuthor(roleA), recipients: [roleB], mentions: [roleB],
        scope: 'world', worldId: world.worldId, causeKind: 'assignment', causeId: 'assn-1', body: 'hi',
      };
      const del = { messageId: 'm-live', memberVersion: 1, recipient: roleB, status: 'pending' };
      tx.apply({
        rows: [
          { ref: { domain: 'conversations.message', id: 'm-live' }, expectedVersion: 0, next: { version: 1, value: msg } },
          { ref: { domain: 'conversations.delivery', id: JSON.stringify(['m-live', roleB.roleId]) }, expectedVersion: 0, next: { version: 1, value: del } },
        ],
        events: [
          { eventId: JSON.stringify(['conversation.sent', 'm-live']), commandId: 'm-live-cmd', kind: 'conversation.sent', target: world, data: { messageId: 'm-live', assignmentId: 'assn-d' } },
          { eventId: JSON.stringify(['conversations.roundDelivery', JSON.stringify(['m-live', roleB.roleId]), 1]), commandId: 'm-live-cmd', kind: 'conversations.roundDelivery', target: roleB, causeId: 'm-live', data: {} },
        ],
      });
      return { status: 'applied', commandId: 'm-live-cmd', result: {}, commitSequence: tx.commitSequence };
    });

    expect(db.prepare('SELECT cause_kind, cause_id FROM memory_message_map WHERE message_id=?').get('m-live'))
      .toEqual({ cause_kind: 'assignment', cause_id: 'assn-1' });

    const sentRoles = db.prepare('SELECT role_id FROM activity_role_events WHERE event_id=? ORDER BY role_id')
      .all(JSON.stringify(['conversation.sent', 'm-live'])).map(r => r.role_id);
    expect(sentRoles).toEqual(['collector', 'editor']);

    const rdEvent = db.prepare('SELECT data_assignment_id, cause_assignment_id FROM activity_events WHERE event_id=?')
      .get(JSON.stringify(['conversations.roundDelivery', JSON.stringify(['m-live', roleB.roleId]), 1]));
    expect(rdEvent).toEqual({ data_assignment_id: null, cause_assignment_id: 'assn-1' });
    const rdRoles = db.prepare('SELECT role_id FROM activity_role_events WHERE event_id=?')
      .all(JSON.stringify(['conversations.roundDelivery', JSON.stringify(['m-live', roleB.roleId]), 1])).map(r => r.role_id);
    expect(rdRoles).toEqual(['collector']);

    // 2. Archive live message & emit a follow-up event referencing it -> memory_message_map fallback must resolve cause_assignment_id and roles!
    db.prepare("DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery')").run();
    writer.commit(wire('fixture.archivedFollowup', 'ev-arch', {}), ownerCaller, (tx) => {
      tx.apply({
        events: [{ eventId: 'ev-after-archive', commandId: 'ev-arch', kind: 'conversation.sent', target: world, data: { messageId: 'm-live' } }],
      });
      return { status: 'applied', commandId: 'ev-arch', result: {}, commitSequence: tx.commitSequence };
    });
    expect(db.prepare('SELECT cause_assignment_id FROM activity_events WHERE event_id=?').get('ev-after-archive'))
      .toEqual({ cause_assignment_id: 'assn-1' });
    expect(db.prepare('SELECT role_id FROM activity_role_events WHERE event_id=? ORDER BY role_id').all('ev-after-archive').map(r => r.role_id))
      .toEqual(['collector', 'editor']);

    // 3. organization.changed and non-array devices.deliveryChanged ('peer-mail-marker') via activity_index_special_event
    writer.commit(wire('fixture.specialEvents', 'ev-spec', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          { ref: { domain: 'devices.peerLetter', id: JSON.stringify(['d1', 'i1', 'w1', 1, 'cmd-peer']) }, expectedVersion: 0,
            next: { version: 1, value: { messageId: 'm-live' } } },
        ],
        events: [
          { eventId: 'org-rev-1', commandId: 'ev-spec', kind: 'organization.changed', target: world, data: { revisions: [{ subject: { kind: 'role', id: 'outsider' }, version: 1 }] } },
          { eventId: 'peer-mail-marker', commandId: 'ev-spec', kind: 'devices.deliveryChanged', target: roleB,
            data: { mail: { source: { deviceId: 'd1', instanceId: 'i1', worldId: 'w1' }, sourceGeneration: 1, commandId: 'cmd-peer' } } },
        ],
      });
      return { status: 'applied', commandId: 'ev-spec', result: {}, commitSequence: tx.commitSequence };
    });
    expect(db.prepare('SELECT role_id FROM activity_role_events WHERE event_id=?').all('org-rev-1').map(r => r.role_id))
      .toEqual(['outsider']);
    expect(db.prepare('SELECT role_id FROM activity_role_events WHERE event_id=? ORDER BY role_id').all('peer-mail-marker').map(r => r.role_id))
      .toEqual(['collector', 'editor']);

    // 4. blindReply updated_commit_sequence bump via chat_delivery_fact_insert when cross-commit delivery arrives for revealed blind reply
    const handlers = groupHandlers({ readBlindReply: (v, c, r) => readBlindReply(db, v, c, r), trustedOwner, now: () => 5000 });
    execute(writer, wire('conversation.open', 'blind-open-1', {
      conversationId: 'blind-panel',
      kind: 'blind',
      collector: roleAuthor(roleC),
      members: [roleAuthor(roleA), roleAuthor(roleB), roleAuthor(roleC)],
    }), ownerCaller, handlers['conversation.open']);
    execute(writer, wire('conversation.send', 'br-send-1', {
      kind: 'blindReply', conversationId: 'blind-panel', replyId: 'r-blind-1', body: 'secret',
    }), roleCaller(roleA), handlers['conversation.send']);
    execute(writer, wire('conversation.send', 'br-rev-1', {
      kind: 'reveal', conversationId: 'blind-panel', replyId: 'r-blind-1', memberVersion: 1,
      messageId: 'm-rev', recipients: [roleA],
    }), roleCaller(roleC), handlers['conversation.send']);
    const beforeBlindUpd = db.prepare("SELECT updated_commit_sequence FROM memory_entries WHERE category='blindReply' AND entry_key=?")
      .get(JSON.stringify(['blind-panel', 'r-blind-1']))!.updated_commit_sequence as number;

    const delRcpt = writer.commit(wire('fixture.crossDelivery', 'deliv-2', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [{
          ref: { domain: 'conversations.delivery', id: JSON.stringify(['m-rev', roleB.roleId]) },
          expectedVersion: 0,
          next: { version: 1, value: { messageId: 'm-rev', memberVersion: 1, recipient: roleB, status: 'pending' } },
        }],
      });
      return { status: 'applied', commandId: 'deliv-2', result: {}, commitSequence: tx.commitSequence };
    });
    const delSeq = 'commitSequence' in delRcpt ? delRcpt.commitSequence : -1;
    expect(delSeq).toBeGreaterThan(beforeBlindUpd);
    const afterBlindUpd = db.prepare("SELECT updated_commit_sequence FROM memory_entries WHERE category='blindReply' AND entry_key=?")
      .get(JSON.stringify(['blind-panel', 'r-blind-1']))!.updated_commit_sequence as number;
    expect(afterBlindUpd).toBe(delSeq);
  } finally {
    db.close();
  }
});

it('matches mailIsVisible and hasMessage after prefetchMailVisibility (small and >65 reveal sets) and invalidates rowCache on writes', () => {
  const { db, writer } = setupWorld();
  try {
    const handlers = groupHandlers({ readBlindReply: (v, c, r) => readBlindReply(db, v, c, r), trustedOwner, now: () => 4000 });
    const send = (id: string, body: string) => execute(writer, wire('conversation.send', `cmd-${id}`, {
      kind: 'post', conversationId: 'panel', messageId: id, workspace, body,
    }), roleCaller(roleA), handlers['conversation.send']);

    send('m-vis-1', 'visible one');
    send('m-vis-2', 'visible two');
    // Archive m-vis-2 to exercise memory_message_map path during prefetchMailVisibility.
    db.prepare("DELETE FROM current_rows WHERE domain='conversations.message' AND id='m-vis-2'").run();

    const viewer = { author: roleAuthor(roleC) };
    const uncached = createSourceAccess(db, world, viewer);
    const prefetched = createSourceAccess(db, world, viewer);
    const queryIds = ['m-vis-1', 'm-vis-2', 'm-missing'];
    prefetched.prefetchMailVisibility(queryIds);

    for (const id of queryIds) {
      expect(prefetched.hasMessage(id)).toBe(uncached.hasMessage(id));
      expect(prefetched.mailIsVisible(id)).toBe(uncached.mailIsVisible(id));
    }

    // rowCache must reflect subsequent SQL updates on watermark advance & inside transactions via total_changes().
    expect(uncached.row('organization.role', 'editor')?.version).toBe(1);
    db.prepare('UPDATE world_state SET commit_sequence = commit_sequence + 1 WHERE singleton = 1').run();
    db.prepare("UPDATE current_rows SET version=2 WHERE domain='organization.role' AND id='editor'").run();
    expect(uncached.row('organization.role', 'editor')?.version).toBe(2);

    // Inside an explicit transaction, total_changes() invalidates rowCache even before COMMIT.
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE current_rows SET version=3 WHERE domain='organization.role' AND id='editor'").run();
    expect(uncached.row('organization.role', 'editor')?.version).toBe(3);
    db.exec('COMMIT');

    // >65 revealDelivery rows triggers revealedMessageIds=null fallback in createSourceAccess.
    execute(writer, wire('conversation.open', 'blind-bulk-open', {
      conversationId: 'blind-bulk', kind: 'blind', collector: roleAuthor(roleC),
      members: [roleAuthor(roleA), roleAuthor(roleB), roleAuthor(roleC)],
    }), ownerCaller, handlers['conversation.open']);
    for (let i = 0; i < 34; i++) {
      execute(writer, wire('conversation.send', `br-b-${i}`, {
        kind: 'blindReply', conversationId: 'blind-bulk', replyId: `rb-${i}`, body: `secret-${i}`,
      }), roleCaller(roleA), handlers['conversation.send']);
      execute(writer, wire('conversation.send', `rv-b-${i}`, {
        kind: 'reveal', conversationId: 'blind-bulk', replyId: `rb-${i}`, memberVersion: 1,
        messageId: `m-bulk-${i}`, recipients: [roleA, roleB],
      }), roleCaller(roleC), handlers['conversation.send']);
    }
    expect(Number(db.prepare("SELECT COUNT(*) AS c FROM current_rows WHERE domain='conversations.revealDelivery'").get()!.c))
      .toBeGreaterThan(65);

    const freshFallback = createSourceAccess(db, world, viewer);
    freshFallback.prefetchMailVisibility(['m-vis-1', 'm-missing']);
    expect(freshFallback.mailIsVisible('m-vis-1')).toBe(true);
    expect(freshFallback.mailIsVisible('m-missing')).toBe(false);
  } finally {
    db.close();
  }
});

it('batches tool lookups per attempt within a static read only', () => {
  const { db } = setupWorld();
  try {
    const viewer = { author: roleAuthor(roleA) };
    const access = createSourceAccess(db, world, viewer, { staticSnapshot: true });
    const source = (attemptId: string, toolCallId: string) => ({
      holder: host, sourceId: attemptId + toolCallId, recordId: attemptId + toolCallId,
      round: { attemptId }, activity: { kind: 'toolResult', toolCallId },
    });
    for (const id of ['a', 'b', 'c']) {
      const result = source('round1', id);
      expect(access.canRead(result)).toEqual(createSourceAccess(db, world, viewer).canRead(result));
    }
  } finally { db.close(); }
});
