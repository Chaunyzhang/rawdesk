import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import { fileBlindReply, mailAudience } from '@rawdesk/command-runtime/collaboration-ports';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { inboxHandlers, inboxReadDomains, inboxViews } from '@rawdesk/command-runtime/inbox-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { recheckWait, waitHandlers, type WaitServices } from '@rawdesk/command-runtime/wait-commands';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { Message, MessageAuthor, RoleAddress } from '@rawdesk/contracts/base';
import type { InboxItem, ScopeGrant } from '@rawdesk/contracts/owner';
import { asMember } from '@rawdesk/conversations/members';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { requestGrantItem } from '@rawdesk/owner-inbox/item';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { canReadMailSource, readBlindReply } from '@rawdesk/sqlite-store/group-read';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { applyPendingMemoryReconciliation, worldTransactions, type ReconcileMemoryEntry } from '@rawdesk/sqlite-store/writer';
import { business, ceo, editor, fixture, global as globalScope, host, office, owner, studio, world } from '../../stage-2/task-4/fixture.js';

const reviewer: RoleAddress = { ...world, roleId: 'reviewer' };
const outsider: RoleAddress = { ...world, roleId: 'outsider' };
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const roleAuthor = (role: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: role.roleId });
const roleCaller = (role: RoleAddress): AuthenticatedCaller => ({ ...owner, principal: 'role', subjectId: role.roleId });

function waitServices(db: DatabaseSync, now = () => 500): WaitServices {
  const rows = db.prepare('SELECT value_json, commit_sequence FROM current_rows WHERE domain=? ORDER BY commit_sequence, id');
  return {
    now,
    readMailbox: () => { throw new Error('wait-commands must use tx.readRoleMailFacts instead of readMailbox'); },
    canReadMailSource: (viewer, source) => canReadMailSource(db, viewer, source),
    *readRows(domain) {
      for (const row of rows.iterate(domain)) yield { value: JSON.parse(String(row.value_json)), commitSequence: Number(row.commit_sequence) };
    },
  };
}

function inboxServices(db: DatabaseSync) {
  return inboxHandlers({
    trustedOwner: c => c === owner,
    canReadSource: (_tx, viewer, source) => canReadMailSource(db, viewer, source),
    now: () => 2000,
  });
}

function clearMailRows(db: DatabaseSync) {
  db.prepare("DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery')").run();
}

function explain(db: DatabaseSync, sql: string, ...args: (string | number | null)[]) {
  return (db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args) as Array<{ detail: string }>)
    .map(r => r.detail)
    .join('\n');
}

it('uses indexed role wait plans and triggers waits across cleared mail, delivery, todo source, and revealed blind replies', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.write(tx => {
    f.configure(tx, reviewer, business('a'), 'Review', 1);
    f.configure(tx, outsider, business('a'), 'Outsider', 1);
  });
  const start = (role: RoleAddress, scope = business('a'), ws = studio) => {
    const postRcpt = f.post(scope, 'start/' + role.roleId, ws, role);
    expect(postRcpt.status).toBe('received');
    const opened = f.open(role, scope, ws);
    f.accept(opened.frame);
  };

  // 1. Verify SQLite query plans use indexes and never scan current_rows or memory tables.
  const planMapped = explain(
    f.db,
    `SELECT m.message_id FROM memory_entry_roles r JOIN memory_message_map m ON m.message_id=r.entry_key
     WHERE r.world_id=? AND r.role_id=? AND r.conversation_id=? AND r.category='message'`,
    world.worldId, ceo.roleId, 'panel',
  );
  expect(planMapped).toContain('SEARCH r USING');
  expect(planMapped).toContain('SEARCH m USING');
  expect(planMapped).not.toContain('SCAN ');

  const planDelivery = explain(
    f.db,
    `SELECT m.value_json FROM current_rows d JOIN current_rows m ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
     WHERE d.domain='conversations.delivery' AND d.value_json ->> '$.recipient.roleId'=?`,
    ceo.roleId,
  );
  expect(planDelivery).toContain('mail_recipient_sequence');
  expect(planDelivery).not.toContain('SCAN d');
  expect(planDelivery).not.toContain('SCAN m');

  const planBlind = explain(
    f.db,
    `SELECT * FROM memory_pending_blind_replies WHERE conversation_id=? AND world_id=?`,
    'panel', world.worldId,
  );
  expect(planBlind).not.toContain('SCAN ');

  const groups = groupHandlers({
    readBlindReply: (...args) => readBlindReply(f.db, ...args),
    trustedOwner: c => c === owner,
  });
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'conversation.open', target: world, commandId: 'open-panel',
    params: { conversationId: 'panel', members: [ceo, editor, reviewer].map(roleAuthor), collector: roleAuthor(ceo) },
  }, owner, groups['conversation.open']).status).toBe('applied');

  // 2. Post direct mail, assignment + delivery, todo with source, and blind reply + reveal.
  expect(f.post(business('a'), 'msg-cleared', studio, ceo).status).toBe('received');
  start(editor, business('a'), studio);
  const offer = f.offer(business('a'), 'job-msg', studio, editor, ceo);
  expect(offer.status).toBe('applied');
  const assignmentId = (offer as unknown as { result: { assignment: { assignmentId: string } } }).result.assignment.assignmentId;
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'assignments.claim', target: editor, commandId: 'claim-cmd', expectedVersion: 1,
    params: { assignmentId },
  }, roleCaller(editor), f.assignments['assignments.claim']).status).toBe('applied');
  const delRcpt = execute(f.writer, {
    protocolMajor: 1, method: 'assignments.deliver', target: editor, commandId: 'del-cmd',
    params: { assignmentId, messageId: 'del-msg', body: 'done', artifacts: [] },
  }, roleCaller(editor), f.assignments['assignments.deliver']);
  expect(delRcpt.status).toBe('applied');
  const { deliveryId, mail: { conversationId: deliveryConversationId } } =
    (delRcpt as unknown as { result: { deliveryId: string; mail: { conversationId: string } } }).result;
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'assignments.putTodo', target: editor, commandId: 'todo-cmd', expectedVersion: 0,
    params: { assignmentId, todoId: 'todo-1', title: 'task', status: 'blocked',
      source: { role: ceo, conversationId: 'desk/' + ceo.roleId, messageId: 'msg-cleared' } },
  }, roleCaller(editor), f.assignments['assignments.putTodo']).status).toBe('applied');

  expect(execute(f.writer, {
    protocolMajor: 1, method: 'conversation.send', target: world, commandId: 'blind-cmd',
    params: { kind: 'blindReply', conversationId: 'panel', replyId: 'br-1', body: 'secret verdict' },
  }, roleCaller(editor), groups['conversation.send']).status).toBe('received');

  // Clear live mailbox and delivery rows before registering waits!
  clearMailRows(f.db);

  const waits = waitHandlers(waitServices(f.db));
  start(ceo, globalScope, office);
  const mailWait = execute(f.writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: ceo, commandId: 'w-mail',
    params: { waitId: 'w-mail', scope: globalScope, condition: { kind: 'quorum', sources: ['owner'], count: 1, dedupeKey: 'sourceId' },
      conversationId: 'desk/' + ceo.roleId },
  }, roleCaller(ceo), waits['wakeups.wait']);
  expect(mailWait).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });

  const deliveryWait = execute(f.writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: ceo, commandId: 'w-del',
    params: { waitId: 'w-del', scope: globalScope, condition: { kind: 'quorum', sources: [deliveryId], count: 1, dedupeKey: 'sourceId' },
      conversationId: deliveryConversationId },
  }, roleCaller(ceo), waits['wakeups.wait']);
  expect(deliveryWait).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });

  const todoWait = execute(f.writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: ceo, commandId: 'w-todo',
    params: { waitId: 'w-todo', scope: globalScope, condition: { kind: 'quorum', sources: ['todo-1'], count: 1, dedupeKey: 'sourceId' },
      conversationId: 'desk/' + ceo.roleId },
  }, roleCaller(ceo), waits['wakeups.wait']);
  expect(todoWait).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });

  // Unrevealed blind reply must NOT satisfy outsider's quorum wait.
  start(outsider, business('a'), studio);
  const outsiderWait = execute(f.writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: outsider, commandId: 'w-outsider',
    params: { waitId: 'w-outsider', scope: business('a'), condition: { kind: 'quorum', sources: [editor.roleId], count: 1, dedupeKey: 'authorId' },
      conversationId: 'panel' },
  }, roleCaller(outsider), waits['wakeups.wait']);
  expect(outsiderWait).toMatchObject({ status: 'applied', result: { status: 'pending' } });

  // Revealed blind reply satisfies reviewer's wait even after mailbox clear!
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'conversation.send', target: world, commandId: 'rev-cmd',
    params: { kind: 'reveal', conversationId: 'panel', replyId: 'br-1', memberVersion: 1, recipients: [reviewer], messageId: 'rev-msg' },
  }, roleCaller(ceo), groups['conversation.send']).status).toBe('applied');
  // Attach a delivery & todo whose source is the selectively revealed 'rev-msg' (readable by reviewer, hidden from outsider).
  f.write(tx => {
    const baseJob = tx.readRow({ domain: 'assignments.assignment', id: assignmentId })!.value;
    tx.apply({
      rows: [
        {
          ref: { domain: 'assignments.assignment', id: 'job-secret' }, expectedVersion: 0,
          next: { version: 1, value: { ...baseJob, assignmentId: 'job-secret', origin: { role: ceo, conversationId: 'panel', messageId: 'rev-msg' } } },
        },
        {
          ref: { domain: 'assignments.delivery', id: 'del-secret' }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              assignmentId: 'job-secret', deliveryId: 'del-secret', commandId: 'del-secret-cmd', commitSequence: tx.commitSequence,
              initiator: roleAuthor(editor), sender: { role: editor }, artifacts: [],
              mail: { role: ceo, conversationId: 'panel', messageId: 'rev-msg' },
            },
          },
        },
        {
          ref: { domain: 'assignments.todo', id: JSON.stringify([assignmentId, 'todo-secret']) }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              assignmentId, todoId: 'todo-secret', title: 'secret task', status: 'blocked',
              source: { role: ceo, conversationId: 'panel', messageId: 'rev-msg' },
            },
          },
        },
      ],
    });
  });
  clearMailRows(f.db);

  start(reviewer, business('a'), studio);
  const reviewerWait = execute(f.writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: reviewer, commandId: 'w-rev',
    params: { waitId: 'w-rev', scope: business('a'), condition: { kind: 'quorum', sources: [editor.roleId], count: 1, dedupeKey: 'authorId' },
      conversationId: 'panel' },
  }, roleCaller(reviewer), waits['wakeups.wait']);
  expect(reviewerWait).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });
  const restrictedDeliveryWait = execute(f.writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: outsider, commandId: 'w-out-del',
    params: { waitId: 'w-out-del', scope: business('a'), condition: { kind: 'quorum', sources: ['del-secret'], count: 1, dedupeKey: 'sourceId' },
      conversationId: 'panel' },
  }, roleCaller(outsider), waits['wakeups.wait']);
  expect(restrictedDeliveryWait).toMatchObject({ status: 'applied', result: { status: 'pending' } });
  const restrictedTodoWait = execute(f.writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: outsider, commandId: 'w-out-todo',
    params: { waitId: 'w-out-todo', scope: business('a'), condition: { kind: 'quorum', sources: ['todo-secret'], count: 1, dedupeKey: 'sourceId' },
      conversationId: 'panel' },
  }, roleCaller(outsider), waits['wakeups.wait']);
  expect(restrictedTodoWait).toMatchObject({ status: 'applied', result: { status: 'pending' } });
  const reviewerDeliveryWait = execute(f.writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: reviewer, commandId: 'w-rev-del',
    params: { waitId: 'w-rev-del', scope: business('a'), condition: { kind: 'quorum', sources: ['del-secret'], count: 1, dedupeKey: 'sourceId' },
      conversationId: 'panel' },
  }, roleCaller(reviewer), waits['wakeups.wait']);
  expect(reviewerDeliveryWait).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });
  const reviewerTodoWait = execute(f.writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: reviewer, commandId: 'w-rev-todo',
    params: { waitId: 'w-rev-todo', scope: business('a'), condition: { kind: 'quorum', sources: ['todo-secret'], count: 1, dedupeKey: 'sourceId' },
      conversationId: 'panel' },
  }, roleCaller(reviewer), waits['wakeups.wait']);
  expect(reviewerTodoWait).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });
});

it('freezes owner-inbox.origin without legacy fallback, supports cleared grant items & mailAudience', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.write(tx => {
    f.configure(tx, reviewer, business('a'), 'Review', 1);
    f.configure(tx, outsider, business('a'), 'Outsider', 1);
    tx.apply({
      rows: [
        {
          ref: { domain: 'conversations.membership', id: 'group-1' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, asMember(ceo)] } },
        },
        {
          ref: { domain: 'conversations.membership', id: 'group-aud' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, asMember(ceo), asMember(reviewer), asMember(outsider)] } },
        },
      ],
    });
  });
  const inbox = inboxServices(f.db);
  const groups = groupHandlers({
    readBlindReply: (...args) => readBlindReply(f.db, ...args),
    trustedOwner: c => c === owner,
  });

  // Selective message & selective blind reveal audience checks BEFORE and AFTER clearing mail rows (no membership fallback!).
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'conversation.open', target: world, commandId: 'open-aud-panel',
    params: { conversationId: 'panel-aud', members: [ceo, editor, reviewer, outsider].map(roleAuthor), collector: roleAuthor(ceo) },
  }, owner, groups['conversation.open']).status).toBe('applied');
  f.write(tx => {
    const sent = sendMessage({
      protocolMajor: 1, method: 'conversation.send', commandId: 'send-targ-1', target: world,
      params: {
        messageId: 'msg-targeted', conversationId: 'group-aud', recipients: [reviewer],
        mentions: [reviewer], workspace: studio, body: 'for reviewer only',
      },
    }, {
      workspace: studio, roots: [studio], sender: roleAuthor(ceo), commitSequence: tx.commitSequence,
      hasRole: () => true, membership: tx.readRow({ domain: 'conversations.membership', id: 'group-aud' }) as never,
    });
    tx.apply(sent.changes);
  });
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'conversation.send', target: world, commandId: 'blind-aud-1',
    params: { kind: 'blindReply', conversationId: 'panel-aud', replyId: 'br-aud', body: 'secret verdict' },
  }, roleCaller(editor), groups['conversation.send']).status).toBe('received');
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'conversation.send', target: world, commandId: 'rev-aud-1',
    params: { kind: 'reveal', conversationId: 'panel-aud', replyId: 'br-aud', memberVersion: 1, recipients: [reviewer], messageId: 'rev-aud' },
  }, roleCaller(ceo), groups['conversation.send']).status).toBe('applied');

  const targetedLive = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' AND id='msg-targeted'").get() as { value_json: string }).value_json)) as Message;
  const revealLive = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' AND id='rev-aud'").get() as { value_json: string }).value_json)) as Message;
  const crossWorldReviewer: RoleAddress = { deviceId: 'peer-dev', instanceId: 'peer-inst', worldId: world.worldId, roleId: reviewer.roleId };

  f.write(tx => {
    expect(mailAudience(tx, targetedLive, reviewer)).toMatchObject({ delivered: true, mentioned: true });
    expect(mailAudience(tx, targetedLive, outsider)).toMatchObject({ delivered: false, mentioned: false });
    expect(mailAudience(tx, targetedLive, crossWorldReviewer).delivered).toBe(false);
    expect(mailAudience(tx, revealLive, reviewer)).toMatchObject({ delivered: true });
    expect(mailAudience(tx, revealLive, outsider).delivered).toBe(false);
  });

  // 1. Open question, mutate membership + world office, and clear live mailbox/delivery rows.
  const opened = execute(f.writer, {
    protocolMajor: 1, method: 'inbox.ask', target: ceo, commandId: 'ask-1',
    params: { itemId: 'item-1', conversationId: 'group-1', messageId: 'ask-msg-1', body: 'Need decision?',
      recipient: ownerAuthor, kind: 'question', options: ['A', 'B'] },
  }, roleCaller(ceo), inbox['inbox.ask']);
  expect(opened.status).toBe('applied');

  f.write(tx => {
    const m = tx.readRow({ domain: 'conversations.membership', id: 'group-1' })!;
    tx.apply({
      rows: [{
        ref: { domain: 'conversations.membership', id: 'group-1' }, expectedVersion: m.version,
        next: { version: m.version + 1, value: { kind: 'group', members: [ownerAuthor, asMember(editor)] } },
      }],
    });
  });
  clearMailRows(f.db);

  // mailAudience resolves cleared delivery via memory_message_map & memberVersion, rejecting un-delivered members & cross-world targets.
  f.write(tx => {
    expect(mailAudience(tx, targetedLive, reviewer)).toMatchObject({ delivered: true, mentioned: true });
    expect(mailAudience(tx, targetedLive, outsider)).toMatchObject({ delivered: false, mentioned: false });
    expect(mailAudience(tx, targetedLive, crossWorldReviewer).delivered).toBe(false);
    expect(mailAudience(tx, revealLive, reviewer)).toMatchObject({ delivered: true });
    expect(mailAudience(tx, revealLive, outsider).delivered).toBe(false);
    const mapped = f.db.prepare('SELECT commit_sequence FROM memory_message_map WHERE message_id=?').get('ask-msg-1') as Record<string, unknown>;
    const msg: Message = {
      scope: 'world', worldId: world.worldId, messageId: 'ask-msg-1', conversationId: 'group-1', body: '',
      recipients: [], sender: roleAuthor(ceo), memberVersion: 1, commandId: 'ask-1', commitSequence: Number(mapped.commit_sequence),
    };
    expect(mailAudience(tx, msg, ceo)).toMatchObject({ delivered: false });
    expect(mailAudience(tx, { ...msg, memberVersion: 99 }, ceo).delivered).toBe(false);
  });

  // Reply succeeds after clearing conversations.message/delivery using frozen owner-inbox.origin!
  const replied = execute(f.writer, {
    protocolMajor: 1, method: 'inbox.reply', target: world, commandId: 'reply-1', expectedVersion: 1,
    params: { itemId: 'item-1', messageId: 'reply-msg-1', causeKind: 'message', causeId: 'ask-msg-1', kind: 'answer', option: 'A', body: 'Use A' },
  }, owner, inbox['inbox.reply']);
  expect(replied).toMatchObject({ status: 'applied', result: { status: 'resolved', resolution: 'answered' } });

  // Negative boundary: deleting owner-inbox.origin while conversations.message stays LIVE must reject reply/withdraw (zero fallback!).
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'inbox.ask', target: ceo, commandId: 'ask-neg',
    params: { itemId: 'item-neg', conversationId: 'group-2', messageId: 'ask-msg-neg', body: 'Will delete origin',
      recipient: ownerAuthor, kind: 'question' },
  }, roleCaller(ceo), inbox['inbox.ask']).status).toBe('applied');
  f.db.prepare("DELETE FROM current_rows WHERE domain='owner-inbox.origin' AND id='item-neg'").run();
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'inbox.reply', target: world, commandId: 'reply-neg', expectedVersion: 1,
    params: { itemId: 'item-neg', messageId: 'reply-msg-neg', causeKind: 'message', causeId: 'ask-msg-neg', kind: 'answer', body: 'Fail' },
  }, owner, inbox['inbox.reply'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.itemId' } });
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'inbox.withdraw', target: ceo, commandId: 'withdraw-neg', expectedVersion: 1,
    params: { itemId: 'item-neg', messageId: 'withdraw-msg-neg', causeKind: 'message', causeId: 'ask-msg-neg', kind: 'withdraw' },
  }, roleCaller(ceo), inbox['inbox.withdraw'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.itemId' } });

  // Withdraw + views via inboxReadDomains (does NOT contain conversations.message!).
  expect(inboxReadDomains).not.toContain('conversations.message');
  expect(inboxReadDomains).toContain('owner-inbox.origin');
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'inbox.ask', target: ceo, commandId: 'ask-w',
    params: { itemId: 'item-w', conversationId: 'group-2', messageId: 'ask-msg-w', body: 'Withdraw me',
      recipient: ownerAuthor, kind: 'question' },
  }, roleCaller(ceo), inbox['inbox.ask']).status).toBe('applied');
  clearMailRows(f.db);
  const snap = snapshotReader(f.db)({ domains: [...inboxReadDomains] });
  const items = snap.rows.filter(r => r.ref.domain === 'owner-inbox.item').map(r => r.row.value as InboxItem);
  const readTx = { world, readRow: (ref: { domain: string; id: string }) => snap.rows.find(r => r.ref.domain === ref.domain && r.ref.id === ref.id)?.row };
  const views = inboxViews(readTx, items, { author: ownerAuthor, trustedOwner: true }, () => true);
  expect(views.read('item-w')?.itemId).toBe('item-w');
  const itemW = items.find(i => i.itemId === 'item-w')!;
  expect(views.card(itemW)?.itemId).toBe('item-w');
  expect(views.agent(itemW)?.itemId).toBe('item-w');
  expect(views.list().map(i => i.itemId)).toContain('item-w');
  const { origin: _o, recipient: _r, ...baseItemW } = itemW;
  const sysItem: InboxItem = { ...baseItemW, itemId: 'sys-w', kind: 'organization.changed' };
  const viewsWithSys = inboxViews(readTx, [...items, sysItem], { author: ownerAuthor, trustedOwner: true }, () => true);
  expect(viewsWithSys.card(sysItem)).toBeUndefined();
  expect(viewsWithSys.list().map(i => i.itemId)).not.toContain('sys-w');
  expect(viewsWithSys.system(sysItem)).toMatchObject({ itemId: 'sys-w', kind: 'organization.changed', category: 'notification' });
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'inbox.withdraw', target: ceo, commandId: 'withdraw-w', expectedVersion: 1,
    params: { itemId: 'item-w', messageId: 'w-reply', causeKind: 'message', causeId: 'ask-msg-w', kind: 'withdraw', reason: 'done' },
  }, roleCaller(ceo), inbox['inbox.withdraw'])).toMatchObject({ status: 'applied', result: { status: 'resolved', resolution: 'withdrawn' } });

  // Grant item origin freezing, dedupe without overwriting, and multiple cards per cleared message!
  expect(f.post(business('a'), 'grant-start', studio, editor).status).toBe('received');
  clearMailRows(f.db);
  const gScope: Omit<ScopeGrant, 'granted'> = { scope: 'node', worldId: world.worldId, scopeId: 'a', execution: host, credentialRef: 'api-key' };
  const grant1 = f.write(tx => {
    const res = requestGrantItem(tx, gScope, 1, { role: editor, conversationId: 'desk/editor', messageId: 'grant-start' }, false);
    tx.apply({ rows: res.rows });
    const dedupe = requestGrantItem(tx, gScope, 2, { role: editor, conversationId: 'desk/editor', messageId: 'grant-start' }, false);
    const otherScope: Omit<ScopeGrant, 'granted'> = { ...gScope, credentialRef: 'api-key-2' };
    const res2 = requestGrantItem(tx, otherScope, 1, { role: editor, conversationId: 'desk/editor', messageId: 'grant-start' }, false);
    tx.apply({ rows: [...dedupe.rows, ...res2.rows] });
    return { item1: res.itemId, item2: res2.itemId };
  });
  expect(grant1.item1).not.toBe(grant1.item2);
  const origin1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.origin' AND id=?").get(grant1.item1) as { value_json: string }).value_json));
  const origin2 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.origin' AND id=?").get(grant1.item2) as { value_json: string }).value_json));
  expect(origin1.messageId).toBe('grant-start');
  expect(origin2.messageId).toBe('grant-start');
});

it('serves pending mail, pending blind replies, and pending original refs before and after SAVEPOINT reconciliation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g08-pend-'));
  const db = openWorldDatabase({ path: join(dir, 'world.db'), world, testSkipFullfsync: true });
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  let failOrigin = true;
  const writer = worldTransactions(db, world, undefined, {
    onMemoryStage(ev) { if (failOrigin && ev.stage === 'original') throw new Error('simulated disk failure'); },
  });
  const seed = (fn: (tx: Parameters<Parameters<typeof writer.commit>[2]>[0]) => void, cmd = 'seed') => {
    writer.commit({ protocolMajor: 1, target: world, method: 'fixture.seed', commandId: cmd, params: {} }, owner, tx => {
      fn(tx);
      return { commandId: cmd, status: 'applied', result: {}, commitSequence: tx.commitSequence };
    });
  };
  seed(tx => {
    tx.apply({
      rows: [
        { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
          next: { version: 1, value: { office, roleIds: [ceo.roleId, editor.roleId, outsider.roleId] } } },
        { ref: { domain: 'organization.role', id: 'ceo' }, expectedVersion: 0,
          next: { version: 1, value: { displayName: 'ceo', scope: 'world', worldId: world.worldId, organization: { archived: false, settingsVersion: 1,
            values: { executionScope: { scope: 'world', worldId: world.worldId }, displayName: 'ceo', relations: [] } } } } },
        { ref: { domain: 'organization.role', id: 'editor' }, expectedVersion: 0,
          next: { version: 1, value: { displayName: 'editor', scope: 'world', worldId: world.worldId, organization: { archived: false, settingsVersion: 1,
            values: { executionScope: { scope: 'world', worldId: world.worldId }, displayName: 'editor', relations: [] } } } } },
        { ref: { domain: 'organization.role', id: 'outsider' }, expectedVersion: 0,
          next: { version: 1, value: { displayName: 'outsider', scope: 'world', worldId: world.worldId, organization: { archived: false, settingsVersion: 1,
            values: { executionScope: { scope: 'world', worldId: world.worldId }, displayName: 'outsider', relations: [] } } } } },
        { ref: { domain: 'occupancy.current', id: ceo.roleId }, expectedVersion: 0,
          next: { version: 1, value: { role: ceo, sessionId: 's-ceo', occupancyGeneration: 1, attemptId: 'att-ceo' } } },
        { ref: { domain: 'occupancy.attempt', id: 'att-ceo' }, expectedVersion: 0,
          next: { version: 1, value: { state: 'inRound', tree: { launchId: 'l1', treeId: 't1', treeGeneration: 1 },
            binding: { scope: 'world', worldId: world.worldId, execution: host, round: { role: ceo, sessionId: 's-ceo', occupancyGeneration: 1, attemptId: 'att-ceo', roundId: 'r1' }, settingsVersion: '1' } } } },
        { ref: { domain: 'occupancy.current', id: outsider.roleId }, expectedVersion: 0,
          next: { version: 1, value: { role: outsider, sessionId: 's-out', occupancyGeneration: 1, attemptId: 'att-out' } } },
        { ref: { domain: 'occupancy.attempt', id: 'att-out' }, expectedVersion: 0,
          next: { version: 1, value: { state: 'inRound', tree: { launchId: 'l2', treeId: 't2', treeGeneration: 1 },
            binding: { scope: 'world', worldId: world.worldId, execution: host, round: { role: outsider, sessionId: 's-out', occupancyGeneration: 1, attemptId: 'att-out', roundId: 'r2' }, settingsVersion: '1' } } } },
        { ref: { domain: 'conversations.membership', id: 'chat-p' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, asMember(ceo), asMember(editor), asMember(outsider)] } } },
        { ref: { domain: 'conversations.membership', id: 'blind-p' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'blind', collector: roleAuthor(ceo), members: [asMember(editor), asMember(ceo), asMember(outsider)] } } },
      ],
    });
  });

  // Trigger SAVEPOINT rollbacks into memory_pending_sources & memory_pending_blind_replies.
  seed(tx => {
    const mail: Message = {
      scope: 'world', worldId: world.worldId, messageId: 'pend-msg', conversationId: 'chat-p', body: 'pending ask target',
      recipients: [ceo], sender: ownerAuthor, memberVersion: 1, commandId: 'cmd-pend-msg', commitSequence: tx.commitSequence,
    };
    const blind = fileBlindReply(tx, { kind: 'blindReply', conversationId: 'blind-p', replyId: 'br-pend', body: 'pending secret' }, asMember(editor), 'cmd-pend-br');
    tx.apply({
      rows: [
        { ref: { domain: 'conversations.message', id: 'pend-msg' }, expectedVersion: 0, next: { version: 1, value: mail } },
        { ref: { domain: 'conversations.delivery', id: JSON.stringify(['pend-msg', ceo.roleId]) }, expectedVersion: 0,
          next: { version: 1, value: { messageId: 'pend-msg', recipient: ceo, memberVersion: 1, status: 'pending', commitSequence: tx.commitSequence } } },
        ...('changes' in blind ? blind.changes.rows ?? [] : []),
      ],
    });
  }, 'pend-1');

  expect(db.prepare('SELECT count(*) AS n FROM memory_pending_sources').get()).toEqual({ n: 2 });
  expect(db.prepare('SELECT count(*) AS n FROM memory_pending_blind_replies').get()).toEqual({ n: 1 });

  // Before reconciliation: readMessageOrigin, readOriginalSource, waitHandlers (mail + blind), and inbox.ask checkPublication all work!
  const pendRecId = originalId({ holder: host, sourceId: 'pend-msg' });
  writer.commit({ protocolMajor: 1, target: world, method: 'fixture.check', commandId: 'chk-pend', params: {} }, owner, tx => {
    expect(tx.readMessageOrigin?.('pend-msg')).toMatchObject({ messageId: 'pend-msg', pending: true, recordId: pendRecId });
    expect(tx.readOriginalSource?.(pendRecId)).toMatchObject({ sourceId: 'pend-msg', recordId: pendRecId });
    return { commandId: 'chk-pend', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });

  const waits = waitHandlers(waitServices(db));
  const wScope = { scope: 'world' as const, worldId: world.worldId };
  expect(execute(writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: ceo, commandId: 'w-p-mail',
    params: { waitId: 'w-p-mail', scope: wScope, condition: { kind: 'quorum', sources: ['owner'], count: 1, dedupeKey: 'sourceId' }, conversationId: 'chat-p' },
  }, roleCaller(ceo), waits['wakeups.wait'])).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });
  expect(execute(writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: outsider, commandId: 'w-p-blind-out',
    params: { waitId: 'w-p-blind-out', scope: wScope, condition: { kind: 'quorum', sources: [editor.roleId], count: 1, dedupeKey: 'authorId' },
      conversationId: 'blind-p' },
  }, roleCaller(outsider), waits['wakeups.wait'])).toMatchObject({ status: 'applied', result: { status: 'pending' } });
  expect(execute(writer, {
    protocolMajor: 1, method: 'wakeups.wait', target: ceo, commandId: 'w-p-blind-col',
    params: { waitId: 'w-p-blind-col', scope: wScope, condition: { kind: 'quorum', sources: [editor.roleId], count: 1, dedupeKey: 'authorId' },
      conversationId: 'blind-p' },
  }, roleCaller(ceo), waits['wakeups.wait'])).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });

  const safeWriter = worldTransactions(db, world);
  const inbox = inboxServices(db);
  expect(execute(safeWriter, {
    protocolMajor: 1, method: 'inbox.ask', target: ceo, commandId: 'ask-pend-ref',
    params: { itemId: 'item-pend', conversationId: 'chat-p', messageId: 'ask-from-pend', body: 'follow up',
      causeKind: 'message', causeId: 'pend-msg', recordId: pendRecId, recipient: ownerAuthor, kind: 'question' },
  }, roleCaller(ceo), inbox['inbox.ask']).status).toBe('applied');
  // Causal SAVEPOINT protection defers ask-from-pend until pend-msg's original exists.
  expect(db.prepare('SELECT count(*) AS n FROM memory_pending_sources').get()).toEqual({ n: 3 });

  // Reconcile pending entries in causal order, delete conversations.message/delivery, and verify recheck still resolves!
  failOrigin = false;
  const pMsg = db.prepare("SELECT pending_id, category, created_commit_sequence, created_ordinal, conversation_id, role_id FROM memory_pending_sources WHERE message_id='pend-msg'").get() as Record<string, unknown>;
  const pAsk = db.prepare("SELECT pending_id, category, created_commit_sequence, created_ordinal, conversation_id, role_id FROM memory_pending_sources WHERE message_id='ask-from-pend'").get() as Record<string, unknown>;
  const pBlind = db.prepare('SELECT * FROM memory_pending_blind_replies').get() as Record<string, unknown>;
  const entryMsg: ReconcileMemoryEntry = {
    pendingId: String(pMsg.pending_id), category: 'message',
    createdCommitSequence: Number(pMsg.created_commit_sequence), createdOrdinal: Number(pMsg.created_ordinal),
    conversationId: 'chat-p', roleId: String(pMsg.role_id), occurredAtMs: 500,
    record: { holder: host, sourceId: 'pend-msg', recordId: pendRecId, kind: 'message', scope: 'world', worldId: world.worldId,
      role: ceo, author: ownerAuthor, commandId: 'cmd-pend-msg', occurredAtMs: 500, body: 'pending ask target', conversationId: 'chat-p' },
    message: { messageId: 'pend-msg', sender: ownerAuthor, recipients: [ceo], authorKind: 'owner', authorSubjectId: 'owner',
      scope: 'world', worldId: world.worldId, commandId: 'cmd-pend-msg', memberVersion: 1, occurredAtMs: 500 },
  };
  const entryBlind: ReconcileMemoryEntry = {
    pendingId: JSON.stringify(['blindReply', 'blind-p', 'br-pend']), category: 'blindReply',
    createdCommitSequence: Number(pBlind.created_commit_sequence), createdOrdinal: Number(pBlind.created_ordinal),
    conversationId: 'blind-p', occurredAtMs: 500,
    blindReply: {
      conversationId: 'blind-p', replyId: 'br-pend', holder: host, worldId: world.worldId, scope: 'world', memberVersion: 1,
      author: asMember(editor), collector: roleAuthor(ceo), body: 'pending secret', sourceRefs: [], commandId: 'cmd-pend-br', occurredAtMs: 500,
    },
  };
  const askRecId = originalId({ holder: host, sourceId: 'ask-from-pend' });
  const entryAsk: ReconcileMemoryEntry = {
    pendingId: String(pAsk.pending_id), category: 'message',
    createdCommitSequence: Number(pAsk.created_commit_sequence), createdOrdinal: Number(pAsk.created_ordinal),
    conversationId: 'chat-p', roleId: ceo.roleId, occurredAtMs: 2000,
    record: { holder: host, sourceId: 'ask-from-pend', recordId: askRecId, kind: 'reply', scope: 'world', worldId: world.worldId,
      role: ceo, author: roleAuthor(ceo), commandId: 'ask-pend-ref', occurredAtMs: 2000, body: 'follow up', conversationId: 'chat-p', causeId: 'pend-msg' },
    message: { messageId: 'ask-from-pend', sender: roleAuthor(ceo), recipients: [], causeKind: 'message', causeId: 'pend-msg',
      authorKind: 'role', authorSubjectId: ceo.roleId, scope: 'world', worldId: world.worldId, commandId: 'ask-pend-ref', memberVersion: 1, occurredAtMs: 2000 },
  };
  seed(tx => {
    const res = applyPendingMemoryReconciliation(db, world, tx, [entryMsg, entryBlind, entryAsk]);
    expect(res.failed).toEqual([]);
  }, 'reconcile');
  clearMailRows(db);
  expect(db.prepare('SELECT count(*) AS n FROM memory_pending_sources').get()).toEqual({ n: 0 });
  expect(execute(safeWriter, {
    protocolMajor: 1, method: 'wakeups.wait', target: ceo, commandId: 'w-post-rec',
    params: { waitId: 'w-post-rec', scope: wScope, condition: { kind: 'quorum', sources: ['owner'], count: 1, dedupeKey: 'sourceId' }, conversationId: 'chat-p' },
  }, roleCaller(ceo), waitHandlers(waitServices(db))['wakeups.wait'])).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });
  // Also exercise recheckWait on pending -> matched after reconciliation!
  const rechecked = safeWriter.commit({ protocolMajor: 1, method: 'fixture.recheck', target: ceo, commandId: 'rec-wait', params: {} }, owner, tx => ({
    status: 'applied', commandId: 'rec-wait', commitSequence: tx.commitSequence,
    result: { rechecked: recheckWait(tx, waitServices(db), 'w-p-blind-out', 'rec-wait') },
  }));
  expect(rechecked.status).toBe('applied');
});
