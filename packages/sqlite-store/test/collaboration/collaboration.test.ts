import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { CommandEnvelope, MessageAuthor, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/collaboration/validate';
import type { BlindReplyParams, RevealParams, SourcePage, SourceRegistration } from '@rawdesk/contracts/collaboration';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { collaborationVariants, commitSourcePage, mailAudience, membershipVersionRef, type CollaborationRequest } from '@rawdesk/command-runtime/collaboration-ports';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { AuthenticatedCaller, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { membershipRef, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { readBlindReply, readGroupDeliveryStatus } from '@rawdesk/sqlite-store/group-read';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';

const world = { deviceId: 'mac', instanceId: 'dev', worldId: 'studio' };
const workspace = { ownerDeviceId: 'mac', rootId: 'books', relativePath: '.' };
const caller = { source: world, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 } as const;
const owner: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };

interface CollabPoolSlot {
  db: DatabaseSync;
  rawClose: DatabaseSync['close'];
  rawPrepare: DatabaseSync['prepare'];
  rawExec: DatabaseSync['exec'];
  resetSql: string;
}
const collabMemPool: CollabPoolSlot[] = [];

function openMemDb(): DatabaseSync {
  let slot: CollabPoolSlot | undefined;
  while (collabMemPool.length > 0 && !slot) {
    const c = collabMemPool.pop()!;
    if (!c.db.isOpen || c.db.prepare !== c.rawPrepare || c.db.exec !== c.rawExec) {
      try { if (c.db.isOpen) c.rawClose.call(c.db); } catch {}
      continue;
    }
    try {
      if (c.db.isTransaction) c.rawExec.call(c.db, 'ROLLBACK');
      c.rawExec.call(c.db, c.resetSql);
      slot = c;
    } catch {
      try { if (c.db.isOpen) c.rawClose.call(c.db); } catch {}
    }
  }
  if (!slot) {
    const db = openWorldDatabase({ world, path: ':memory:' });
    const rawClose = db.close, rawPrepare = db.prepare, rawExec = db.exec;
    const tables = (rawPrepare.call(db,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'world_state'")
      .all() as { name: string }[]).map(r => r.name);
    const resetSql = 'BEGIN IMMEDIATE;\n' + tables.map(t => `DELETE FROM "${t}";`).join('\n') +
      '\nUPDATE world_state SET commit_sequence=0 WHERE singleton=1;\nCOMMIT;';
    slot = { db, rawClose, rawPrepare, rawExec, resetSql };
  }
  const active = slot;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (!active.db.isOpen || active.db.prepare !== active.rawPrepare || active.db.exec !== active.rawExec) {
      try { if (active.db.isOpen) active.rawClose.call(active.db); } catch {}
      return;
    }
    collabMemPool.push(active);
  };
  Object.defineProperty(active.db, 'close', { configurable: true, writable: true, value: release });
  return active.db;
}
const editor = { ...world, roleId: 'editor' }, artist = { ...world, roleId: 'artist' }, reviewer = { ...world, roleId: 'reviewer' };
const member = (r: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: r.roleId });

function change(domain: string, id: string, value: Record<string, unknown>, version = 1) {
  return { ref: { domain, id }, expectedVersion: version - 1, next: { version, value } };
}
function wire(method: string, commandId: string, params: Record<string, unknown>): WireCommandEnvelope {
  return { protocolMajor: 1, target: world, method, commandId, params };
}
function row(db: DatabaseSync, domain: string, id: string) {
  const result = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
  return result && JSON.parse(String(result.value_json));
}
function transaction<T>(db: DatabaseSync, run: (tx: WriteTransaction) => T): T {
  let value!: T;
  worldTransactions(db, world).commit(wire('fixture', 'write', {}), caller, tx => {
    value = run(tx);
    return { status: 'applied', commandId: 'write', commitSequence: tx.commitSequence, result: {} };
  });
  return value;
}
function store(db: DatabaseSync, ...writes: ReturnType<typeof change>[]) {
  transaction(db, tx => tx.apply({ rows: writes }));
}

function mail(tx: TransactionReader, command: CommandEnvelope<'conversation.send'>, sender = owner) {
  const p = tx.readRow(membershipRef(command.params.conversationId));
  return sendMessage(command, {
    sender, workspace, hasRole: () => true, commitSequence: tx.commitSequence,
    ...(p && { membership: { version: p.version, value: p.value as ConversationMembership } })
  });
}

const assignment = {
  assignmentId: 'order', origin: { role: editor, conversationId: 'order-chat', messageId: 'offer' },
  scope: 'node', worldId: world.worldId, scopeId: 'books', dispatchCommandId: 'dispatch', workspace
};
const claim = { assignmentId: 'order', commandId: 'claim', claimVersion: 2, claimant: { role: artist, occupancyGeneration: 1 } };
function seedOrganization(db: DatabaseSync) {
  const nodeScope = { scope: 'node', worldId: world.worldId, scopeId: 'books' };
  const roleRow = (id: string) => change('organization.role', id, {
    displayName: id, scope: 'node', worldId: world.worldId, scopeId: 'books',
    organization: { archived: false, kind: 'role', values: { displayName: id, executionScope: nodeScope } },
  });
  store(db,
    change('organization.world', world.worldId, {
      world, office: workspace, roleIds: ['editor', 'artist', 'reviewer'],
      organization: { archived: false, kind: 'world', values: { office: workspace, executionScope: { scope: 'world', worldId: world.worldId }, relations: [] } },
    }),
    change('organization.node', 'books', {
      workspace, organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: nodeScope, relations: [
          { relationId: 'rel-ed-rev', kind: 'assignment', from: { kind: 'role', id: 'editor' }, to: { kind: 'role', id: 'reviewer' } },
        ] } },
    }),
    roleRow('editor'), roleRow('artist'), roleRow('reviewer'),
  );
}
function seedClaim(db: DatabaseSync) {
  seedOrganization(db);
  store(db, change('assignments.assignment', 'order', assignment));
  store(db, change('assignments.assignment', 'order', assignment, 2), change('assignments.claim', 'order', claim));
}
const unused = () => { throw new Error('unused'); };
const realAssignments = () => assignmentHandlers({ sessions: { revoke: unused }, artifacts: { registered: () => undefined }, settingsFor: unused });
const realGroups = (db: DatabaseSync) => groupHandlers({
  trustedOwner: c => c.principal === 'owner',
  readBlindReply: (v, c, r) => readBlindReply(db, v, c, r),
});

it('resolves the public variant descriptors for owner-only mail, recipient receipts, reveals and optional delivery versions', () => {
  const send = collaborationVariants['conversation.send'];
  const params = getValidator(send.params), result = getValidator(send.result);
  expect(params({ conversationId: 'owner', messageId: 'm', workspace, recipients: [], body: 'Hello' })).toBe(true);
  const receipt = { commandId: 'r', commitSequence: 1 }, mail = { role: artist, messageId: 'm', conversationId: 'owner' };
  const published = { conversationId: 'owner', replyId: 'answer', memberVersion: 1, mail, receipt };
  const ordinary = { messageId: 'm', recipient: artist, status: 'received', memberVersion: 1, commitSequence: 1 };
  expect(result({ messageId: 'm', deliveries: [ordinary] })).toBe(true);
  expect(result({ conversationId: 'owner', replyId: 'answer', receipt })).toBe(true);
  expect(result({ conversationId: 'owner', replyId: 'answer', deliveries: [published] })).toBe(true);
  expect(result({ messageId: 'm', deliveries: [published] })).toBe(false);
  expect(result({ messageId: 'm', deliveries: [{ messageId: 'm' }] })).toBe(false);
  const deliver = getValidator(collaborationVariants['assignments.deliver'].params);
  const base = { assignmentId: 'a', messageId: 'm', body: 'Ready', artifacts: [] };
  expect(deliver(base)).toBe(true);
  expect(deliver({ ...base, stateVersion: 2 })).toBe(true);
});

it('retains claim, chat and inbox evidence, and archives membership snapshots on open and change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-members-'));
  const path = join(dir, 'world.sqlite');
  let db: DatabaseSync | undefined;
  let reader: ReturnType<typeof startWorldReader> | undefined;
  try {
    db = openWorldDatabase({ path, world, testSkipFullfsync: true });
    seedClaim(db);
    const item = {
      itemId: 'question', kind: 'question', sourceId: 'ask', sourceRole: editor, visibility: 'node',
      scope: 'node', worldId: world.worldId, scopeId: 'books', conversationId: 'owner/editor', status: 'open', body: 'Which proof?'
    };
    store(db, change('owner-inbox.item', item.itemId, item));
    const send = (id: string, conversationId: string, recipients: RoleAddress[]) => {
      const cmd: CommandEnvelope<'conversation.send'> = {
        protocolMajor: 1, commandId: 'send-' + id, method: 'conversation.send', target: world,
        params: { messageId: id, conversationId, recipients, workspace, body: id, mentions: [recipients[0]!] }
      };
      return transaction(db!, tx => { const sent = mail(tx, cmd); tx.apply(sent.changes); return sent.message; });
    };
    const first = send('old', 'owner/editor', [editor]);
    send('second', 'owner/editor', [artist]);
    send('third', 'owner/editor', [reviewer]);
    const gap = send('gap', 'incomplete', [editor]);
    expect(row(db, 'assignments.claim', 'order')).toEqual(claim);
    expect(row(db, 'assignments.assignment', 'order')).toEqual(assignment);
    expect(row(db, 'owner-inbox.item', 'question')).toEqual(item);
    const snapshot = (version: number) => row(db!, 'conversations.membershipVersion', membershipVersionRef(first.conversationId, version).id);
    expect(snapshot(1).members).toEqual([owner, member(editor)]);
    expect(snapshot(2).members).toEqual([owner, member(editor), member(artist)]);
    expect(snapshot(3).members).toEqual([owner, member(editor), member(artist), member(reviewer)]);
    const later = { ...world, roleId: 'publisher' };
    send('fourth', 'owner/editor', [later]);
    store(db, change('conversations.membership', first.conversationId, { kind: 'group', members: [member(artist)] }, 5));
    expect(snapshot(4).members).toContainEqual(member(later));
    expect(snapshot(5).members).toEqual([member(artist)]);
    expect(snapshot(1).members).toEqual([owner, member(editor)]);
    expect(() => db!.prepare("UPDATE current_rows SET value_json='{}' WHERE domain='conversations.membershipVersion'").run()).toThrow(/evidence/);
    transaction(db, tx => {
      expect(mailAudience(tx, first, editor)).toEqual({ snapshot: snapshot(1), delivered: true, mentioned: true });
      expect(mailAudience(tx, first, artist)).toEqual({ snapshot: snapshot(1), delivered: false, mentioned: false });
      expect(mailAudience(tx, { ...gap, memberVersion: 99 }, editor)).toEqual({ snapshot: undefined, delivered: false, mentioned: false });
    });
    reader = startWorldReader({ world, path });
    const oldMailbox = await reader.request({ mailbox: { roleId: editor.roleId, conversationId: first.conversationId } });
    const oldEntry = oldMailbox.conversationSnapshot?.entries.find(e => e.kind === 'message');
    expect(oldEntry?.value).toMatchObject(first);
    expect(oldEntry?.deliveries?.map(d => d.messageId)).toEqual(['old']);
    const viewer = { author: owner, trustedOwner: true };
    const byCommand = readGroupDeliveryStatus(db!, viewer, editor, { commandId: first.commandId });
    const byConversation = readGroupDeliveryStatus(db!, viewer, editor, { conversationId: first.conversationId });
    expect(byCommand.messages.map(m => m.message)).toEqual([{ messageId: first.messageId, conversationId: first.conversationId, role: editor }]);
    expect(byConversation.messages).toEqual(byCommand.messages);
    const stored = await reader.request({ domains: ['assignments.claim', 'owner-inbox.item'] });
    expect(stored.rows.map(r => r.row.value)).toEqual([claim, item]);
  } finally {
    try { await reader?.close(); } finally { if (db?.isOpen) db.close(); rmSync(dir, { recursive: true, force: true }); }
  }
}, 15000);

it('archives the pointer once and rolls back a handler that also tries to insert its snapshot', () => {
  const db = openMemDb();
  try {
    seedOrganization(db);
    const group = 'members', pointer = 'conversations.membership';
    const snapshot = membershipVersionRef(group, 2);
    store(db, change(pointer, group, { kind: 'group', members: [owner] }));
    const changed = change(pointer, group, { kind: 'group', members: [owner, member(artist)] }, 2);
    const writer = worldTransactions(db, world);
    const command = { ...wire('conversation.setMembers', 'change', { conversationId: group, members: [owner, member(artist)] }), expectedVersion: 1 };
    const insertSnapshotTwice: CommandHandler = { decide() {
      return { status: 'applied', result: {}, changes: { rows: [changed, change(snapshot.domain, snapshot.id, { conversationId: group, memberVersion: 2 })] } };
    } };
    expect(execute(writer, command, caller, insertSnapshotTwice)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(row(db, pointer, group)).toEqual({ kind: 'group', members: [owner] });
    expect(row(db, snapshot.domain, snapshot.id)).toBeUndefined();
    expect(execute(writer, command, caller, realGroups(db)['conversation.setMembers'])).toMatchObject({ status: 'applied' });
    expect(row(db, snapshot.domain, snapshot.id)).toEqual({ ...changed.next.value, memberVersion: 2, conversationId: group });
  } finally { db.close(); }
});

it('returns definite receipts for duplicate blind reply IDs and for blind replies to ordinary chats', () => {
  const db = openMemDb();
  try {
    seedOrganization(db);
    const writer = worldTransactions(db, world);
    const members = [member(editor), member(artist), member(reviewer)];
    store(db, change('conversations.membership', 'panel', { kind: 'blind', collector: member(editor), members }),
      change('conversations.membership', 'plain', { kind: 'group', members }));
    const sendHandler = realGroups(db)['conversation.send'];
    const submit = (commandId: string, role: RoleAddress, conversationId: string, body: string) => execute(writer,
      wire('conversation.send', commandId, { conversationId, kind: 'blindReply', replyId: 'one', body }),
      { ...caller, principal: 'role', subjectId: role.roleId }, sendHandler);
    expect(submit('ordinary', artist, 'plain', 'private')).toMatchObject({ commandId: 'ordinary', status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.conversationId', retry: 'correctInput' } });
    const first = submit('first', artist, 'panel', 'original');
    expect(first.status).toBe('received');
    expect(submit('first', artist, 'panel', 'original')).toEqual(first);
    for (const role of [artist, reviewer]) {
      expect(submit('retry-' + role.roleId, role, 'panel', 'replacement')).toMatchObject({ status: 'failed',
        error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst' } });
    }
    expect(row(db, 'conversations.blindReplyRef', JSON.stringify(['panel', 'one']))).toBeUndefined();
    expect(db.prepare('SELECT body, author_json FROM memory_blind_originals').all()).toEqual([
      { body: 'original', author_json: JSON.stringify(member(artist)) }]);
    expect(db.prepare('SELECT command_id FROM command_receipts').all()).toEqual([{ command_id: 'first' }]);
  } finally { db.close(); }
});

it('keeps an unpublished blind reply hidden until revealed and returns the original delivery on repeated reveals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-blind-'));
  const path = join(dir, 'world.sqlite');
  let db: DatabaseSync | undefined;
  let reader: ReturnType<typeof startWorldReader> | undefined;
  try {
    db = openWorldDatabase({ world, path, testSkipFullfsync: true });
    seedOrganization(db);
    const writer = worldTransactions(db, world);
    const conversationId = 'panel', replyId = 'reply-1';
    const groups = realGroups(db);
    expect(execute(writer, wire('conversation.open', 'open-panel', {
      conversationId, collector: member(editor), members: [member(editor), member(artist), member(reviewer)],
    }), caller, groups['conversation.open']).status).toBe('applied');
    const refHolder = { deviceId: 'mac', instanceId: 'dev' };
    store(db, change('execution.finalEvidence', 'PRIVATE-SOURCE', {
      holder: refHolder, sourceId: 'PRIVATE-SOURCE',
      round: { role: artist, attemptId: 'att-a', roundId: 'rnd-a', sessionId: 's-a', occupancyGeneration: 1 },
      activity: { kind: 'intervention' },
    }));
    const params: BlindReplyParams = {
      kind: 'blindReply', conversationId, replyId, body: 'UNPUBLISHED-TEXT',
      sourceRefs: [{ holder: refHolder, sourceId: 'PRIVATE-SOURCE', recordId: originalId({ holder: refHolder, sourceId: 'PRIVATE-SOURCE' }) }],
    };
    const command = wire('conversation.send', 'submit-private', params);
    const authorCaller = { ...caller, principal: 'role', subjectId: artist.roleId } as const;
    const first = execute(writer, command, authorCaller, groups['conversation.send']);
    expect(first.status).toBe('received');
    expect(execute(writer, command, authorCaller, groups['conversation.send'])).toEqual(first);
    expect(execute(writer, { ...command, commandId: 'submit-private-changed', params: { ...params, body: 'changed' } }, authorCaller, groups['conversation.send'])).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(db.prepare('SELECT body,source_refs_json,author_json,collector_json FROM memory_blind_originals').get()).toEqual({
      body: params.body, source_refs_json: JSON.stringify(params.sourceRefs), author_json: JSON.stringify(member(artist)), collector_json: JSON.stringify(member(editor)),
    });
    reader = startWorldReader({ path, world });
    const blindSnap = await reader.request({ mailbox: { roleId: reviewer.roleId, conversationId } });
    expect(blindSnap.conversationSnapshot?.entries).toEqual([]);
    expect(readGroupDeliveryStatus(db!, { author: owner, trustedOwner: true }, reviewer, { commandId: command.commandId }))
      .toMatchObject({ messages: [], processed: [], corrections: [] });
    const read = await reader.request({ domains: ['conversations.blindReply', 'conversations.message', 'conversations.delivery',
      'memory.original', 'owner-inbox.item'], eventsAfter: 0 });
    expect(read.rows).toEqual([]);
    expect(read.events).toEqual([]);
    for (const table of ['current_rows', 'command_receipts', 'outbox', 'events']) {
      expect(JSON.stringify(db.prepare('SELECT * FROM ' + table).all())).not.toContain('UNPUBLISHED-');
    }
    const reveal: RevealParams = { kind: 'reveal', conversationId, replyId, memberVersion: 1, messageId: 'published', recipients: [reviewer] };
    const ref = { role: reviewer, conversationId, messageId: reveal.messageId };
    const roundDelivery = { message: ref, commandId: 'publish', state: 'queued' };
    const queued = change('conversations.roundDelivery', JSON.stringify([ref.messageId, reviewer.roleId]), roundDelivery);
    expect(() => store(db!, queued)).toThrow(/does not match a role mailbox delivery/);

    const collectorCaller = { ...caller, principal: 'role', subjectId: editor.roleId } as const;
    const publishCommand = wire('conversation.send', 'publish', reveal);
    const published = execute(writer, publishCommand, collectorCaller, groups['conversation.send']);
    expect(execute(writer, publishCommand, collectorCaller, groups['conversation.send'])).toEqual(published);
    const duplicate = execute(writer, { ...publishCommand, commandId: 'publish-again' }, collectorCaller, groups['conversation.send']);
    expect(duplicate).toMatchObject({ result: { deliveries: [{ receipt: { commandId: 'publish' }, mail: ref }] } });
    const publicMailbox = await reader.request({ mailbox: { roleId: reviewer.roleId, conversationId } });
    const revealedMsg = publicMailbox.conversationSnapshot?.entries.find(e => e.kind === 'message');
    expect(revealedMsg).toBeDefined();
    expect(revealedMsg?.deliveries).toHaveLength(1);
    expect(JSON.stringify(publicMailbox)).toContain(params.body);
    expect(JSON.stringify(publicMailbox)).not.toContain('PRIVATE-SOURCE');
    store(db!, queued);
    for (const domain of ['conversations.revealDelivery', 'conversations.roundDelivery'])
      expect(db.prepare('SELECT count(*) AS n FROM current_rows WHERE domain=?').get(domain)?.n).toBe(1);
  } finally {
    try { await reader?.close(); } finally { if (db?.isOpen) db.close(); rmSync(dir, { recursive: true, force: true }); }
  }
}, 15000);

it('replays transfers by action ID through execute and accepts versioned delivery after transfer', () => {
  const db = openMemDb();
  try {
    seedClaim(db);
    const state = { assignmentId: 'order', status: 'claimed', assignee: artist, version: 2 };
    // New state can start at the version of an existing winning claim.
    transaction(db, tx => tx.apply({ rows: [{ ref: { domain: 'assignments.state', id: 'order' }, expectedVersion: 0, next: { version: 2, value: state } }] }));
    const writer = worldTransactions(db, world);
    const assignments = realAssignments();
    const cmd: CollaborationRequest<'assignments.transfer'> = { protocolMajor: 1, method: 'assignments.transfer', target: editor,
      commandId: 'transfer-cmd', params: { stateVersion: 2, assignmentId: 'order', actionId: 'transfer-1', reason: 'Design pass', toRole: reviewer } };
    const transfer = assignments['assignments.transfer'];
    const receipt = execute(writer, cmd, caller, transfer);
    expect(execute(writer, cmd, caller, transfer)).toEqual(receipt);
    const replay = { ...cmd, commandId: 'reconcile' };
    expect(execute(writer, replay, caller, transfer)).toMatchObject({
      commandId: 'reconcile', status: 'applied', result: { receipt: { commandId: cmd.commandId } }
    });
    expect(row(db, 'assignments.state', 'order').version).toBe(3);
    const retry = (params: typeof cmd.params, actor: AuthenticatedCaller = caller) =>
      execute(writer, { ...cmd, commandId: 'different-intent', params }, actor, transfer);
    for (const params of [{ ...cmd.params, toRole: artist }, { ...cmd.params, stateVersion: 3 }]) {
      expect(retry(params)).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'params.actionId' } });
    }
    expect(retry(cmd.params, { ...caller, principal: 'role', subjectId: editor.roleId })).toMatchObject({
      error: { code: 'WRITE_CONFLICT', location: 'params.actionId' } });
    expect(retry({ ...cmd.params, actionId: 'new-action' })).toMatchObject({
      error: { code: 'WRITE_CONFLICT', location: 'params.stateVersion' } });
    expect(row(db, 'assignments.action', 'transfer-1')).toMatchObject({ fromRole: artist, toRole: reviewer, receipt: { commandId: 'transfer-cmd' } });
    expect(() => db.prepare("UPDATE current_rows SET version=2 WHERE domain='assignments.action'").run()).toThrow(/evidence/);
    expect(row(db, 'assignments.claim', 'order')).toEqual(claim);
    expect(() => db.prepare("UPDATE current_rows SET version=2 WHERE domain='assignments.claim'").run()).toThrow(/evidence/);
    expect(() => db.prepare("UPDATE current_rows SET value_json=json_set(value_json,'$.origin.messageId','other') WHERE domain='assignments.assignment'").run()).toThrow(/original work reference/);
    const delivery = {
      assignmentId: 'order', deliveryId: 'delivery', initiator: member(reviewer), sender: { role: reviewer, occupancyGeneration: 2 },
      mail: { ...assignment.origin, messageId: 'delivered' }, commandId: 'deliver', artifacts: [], stateVersion: 3, claimVersion: 2
    };
    const deliver = (id: string, value: object) => store(db, change('assignments.delivery', id, {
      ...delivery, deliveryId: id, mail: { ...delivery.mail, messageId: id }, ...value
    }));
    expect(() => deliver('wrong-claim', { claimVersion: 3 })).toThrow(/missing claim version/);
    expect(() => deliver('stale-version', { stateVersion: 2 })).toThrow(/current assignment state version/);
    deliver('third-party', { sender: { role: editor, occupancyGeneration: 1 } });
    expect(row(db, 'assignments.delivery', 'third-party')).toMatchObject({ stateVersion: 3, claimVersion: 2, sender: { role: editor } });
    const rework = wire('assignments.returnForRework', 'redo', { assignmentId: 'order', messageId: 'redo-message', body: 'Revise' });
    const staleRework = () => execute(writer, rework, caller, { decide(tx) {
      const sent = mail(tx, {
        protocolMajor: 1, method: 'conversation.send', target: world, commandId: rework.commandId,
        params: { conversationId: assignment.origin.conversationId, messageId: 'redo-message', body: 'Revise', workspace, recipients: [claim.claimant.role] },
      });
      return { status: 'applied', result: { role: claim.claimant.role, messageId: 'redo-message', conversationId: assignment.origin.conversationId }, changes: sent.changes };
    } });
    const watermark = () => db.prepare('SELECT commit_sequence FROM world_state').get()?.commit_sequence;
    const before = watermark();
    expect(staleRework).toThrow(/current assignee/);
    expect(watermark()).toBe(before);
    expect(row(db, 'conversations.message', 'redo-message')).toBeUndefined();
    expect(db.prepare('SELECT count(*) AS n FROM command_receipts WHERE command_id=?').get(rework.commandId)?.n).toBe(0);
    expect(execute(writer, { ...rework, target: editor }, caller, assignments['assignments.returnForRework']))
      .toMatchObject({ status: 'applied', result: { role: reviewer } });
  } finally { db.close(); }
});

it('withdraws an assignment at its original version and reconciles the stable action after the state advances', () => {
  const db = openMemDb();
  try {
    seedClaim(db);
    const writer = worldTransactions(db, world);
    const assignments = realAssignments();
    const request: CollaborationRequest<'assignments.withdraw'> = { commandId: 'stop',
      protocolMajor: 1, method: 'assignments.withdraw', target: editor,
      params: { actionId: 'withdraw-1', assignmentId: 'order', reason: 'Closed', stateVersion: 2 } };
    const handler = assignments['assignments.withdraw'];
    expect(execute(writer, { ...request, params: { ...request.params, stateVersion: 1 } }, caller, handler)).toMatchObject({
      error: { code: 'WRITE_CONFLICT', location: 'params.stateVersion' } });
    const first = execute(writer, request, caller, handler);
    const again = execute(writer, { ...request, commandId: 'again' }, caller, handler);
    expect(first).toMatchObject({ result: { receipt: { commandId: 'stop' } } });
    if (!('result' in first)) throw new Error(first.error.code);
    expect(again).toMatchObject({ status: 'applied', result: first.result });
    expect(execute(writer, { ...request, commandId: 'changed', params: { ...request.params, reason: 'Later' } }, caller, handler)).toMatchObject({
      error: { code: 'WRITE_CONFLICT', location: 'params.actionId' } });
    expect(row(db, 'assignments.claim', 'order')).toEqual(claim);
  } finally { db.close(); }
});

it('advances one source cursor with its uniquely receipted events and outbox, including overlap, stale polls and rollback', () => {
  const db = openMemDb();
  try {
    const registration: SourceRegistration = {
      source: {
        sourceId: 'orders', scope: { scope: 'node', worldId: 'studio', scopeId: 'books' },
        workspace, executable: '/read-orders', argv: [], credentialRefs: []
      }, role: editor, active: true, version: 1, cursor: null
    };
    store(db, change('wakeups.source', 'orders', registration));
    const observed = { sourceId: 'orders', version: 1, cursor: null };
    const e1 = { eventId: '1', occurredAt: 7, payload: { title: 'order A' } }, e2 = { eventId: '2', occurredAt: 8, payload: null };
    const page: SourcePage = { events: [e1, e1], nextCursor: { shard: 1, through: 7 } };
    const poll = (cursor: Parameters<typeof commitSourcePage>[1], page: SourcePage, cmd: string) =>
      transaction(db, tx => commitSourcePage(tx, cursor, page, cmd));
    expect(() => transaction(db, tx => {
      commitSourcePage(tx, observed, page, 'aborted');
      throw new Error('before COMMIT');
    })).toThrow('before COMMIT');
    expect(row(db, 'wakeups.source', 'orders')).toEqual(registration);
    expect(db.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n).toBe(0);
    const original = poll(observed, page, 'page-1');
    expect(original).toHaveLength(1);
    expect(poll(observed, page, 'retired poll')).toEqual(original);
    const next = { sourceId: 'orders', version: 2, cursor: page.nextCursor };
    expect(() => poll({ ...next, cursor: 'stale' }, { events: [e1, e2], nextCursor: 'lost' }, 'stale')).toThrow(/wakeups.source/);
    expect(row(db, 'wakeups.source', 'orders').cursor).toEqual(page.nextCursor);
    const overlap = poll(next, { events: [e1, e2], nextCursor: 'last' }, 'page-2');
    expect(overlap[0]).toEqual(original[0]);
    expect(overlap[1]?.receipt.commandId).toBe('page-2');
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='wakeups.occurrence'").get()?.n).toBe(2);
    expect(db.prepare('SELECT action_id FROM outbox ORDER BY action_id').all().map(r => r.action_id)).toEqual(overlap.map(r => r.actionId));
    expect(row(db, 'wakeups.source', 'orders')).toMatchObject({ version: 3, cursor: 'last' });
    expect(row(db, 'wakeups.occurrence', overlap[0]!.occurrenceId)).toMatchObject({ payload: e1.payload, status: 'pending', receipt: original[0]!.receipt });
    store(db, change('wakeups.source', 'orders', { ...registration, cursor: 'last', version: 4, active: false }, 4));
    expect(() => poll({ ...next, version: 4, cursor: 'last' }, { events: [e2], nextCursor: 'after removal' }, 'removed')).toThrow(/wakeups.source/);
  } finally { db.close(); }
});
