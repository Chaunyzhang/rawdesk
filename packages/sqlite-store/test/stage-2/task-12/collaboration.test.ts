import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { CommandEnvelope, MessageAuthor, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/collaboration/validate';
import type { BlindReplyParams, RevealParams, SourcePage, SourceRegistration } from '@rawdesk/contracts/collaboration';
import { collaborationVariants, commitSourcePage, fileBlindReply, mailAudience, membershipVersionRef, recordedAssignmentAction, revealDeliveryRef,
  revealRecipients, type CollaborationRequest } from '@rawdesk/command-runtime/collaboration-ports';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { membershipRef, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { startCompanyReader } from '@rawdesk/sqlite-store/read-worker';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';

const company = { deviceId: 'mac', instanceId: 'dev', companyId: 'studio' };
const workspace = { ownerDeviceId: 'mac', rootId: 'books', relativePath: '.' };
const caller = { source: company, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 } as const;
const owner: MessageAuthor = { ...company, kind: 'owner', subjectId: 'owner' };
const editor = { ...company, roleId: 'editor' }, artist = { ...company, roleId: 'artist' }, reviewer = { ...company, roleId: 'reviewer' };
const member = (r: RoleAddress): MessageAuthor => ({ ...company, kind: 'role', subjectId: r.roleId });
const migrations = new URL('../../../migrations/', import.meta.url);

function change(domain: string, id: string, value: Record<string, unknown>, version = 1) {
  return { ref: { domain, id }, expectedVersion: version - 1, next: { version, value } };
}
function wire(method: string, commandId: string, params: Record<string, unknown>): WireCommandEnvelope {
  return { protocolMajor: 1, target: company, method, commandId, params };
}
function row(db: DatabaseSync, domain: string, id: string) {
  const result = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
  return result && JSON.parse(String(result.value_json));
}
function transaction<T>(db: DatabaseSync, run: (tx: WriteTransaction) => T): T {
  let value!: T;
  companyTransactions(db, company).commit(wire('fixture', 'write', {}), caller, tx => {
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
  businessId: 'books', dispatchCommandId: 'dispatch', workspace
};
const claim = { assignmentId: 'order', commandId: 'claim', claimVersion: 2, claimant: { role: artist, occupancyGeneration: 1 } };
function seedClaim(db: DatabaseSync) {
  store(db, change('assignments.assignment', 'order', assignment));
  store(db, change('assignments.assignment', 'order', assignment, 2), change('assignments.claim', 'order', claim));
}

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

it('upgrades 009, retains old claim, chat and inbox evidence, and archives later membership changes from either writer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-members-'));
  const path = join(dir, 'company.sqlite');
  let db: DatabaseSync | undefined;
  let reader: ReturnType<typeof startCompanyReader> | undefined;
  try {
    db = new DatabaseSync(path);
    for (const file of readdirSync(migrations).filter(f => /^00\d-/.test(f)).sort())
      db.exec(readFileSync(new URL(file, migrations), 'utf8'));
    db.exec('PRAGMA user_version = 9');
    db.prepare('INSERT INTO company_state(singleton,device_id,instance_id,company_id) VALUES(1,?,?,?)')
      .run(company.deviceId, company.instanceId, company.companyId);
    seedClaim(db);
    const item = {
      itemId: 'question', kind: 'question', sourceId: 'ask', sourceRole: editor, visibility: 'business',
      businessId: 'books', conversationId: 'owner/editor', status: 'open', body: 'Which proof?'
    };
    store(db, change('owner-inbox.item', item.itemId, item));
    const send = (id: string, conversationId: string, recipients: RoleAddress[]) => {
      const cmd: CommandEnvelope<'conversation.send'> = {
        protocolMajor: 1, commandId: 'send-' + id, method: 'conversation.send', target: company,
        params: { messageId: id, conversationId, recipients, workspace, body: id, mentions: [recipients[0]!] }
      };
      return transaction(db!, tx => { const sent = mail(tx, cmd); tx.apply(sent.changes); return sent.message; });
    };
    const first = send('old', 'owner/editor', [editor]);
    send('second', 'owner/editor', [artist]);
    send('third', 'owner/editor', [reviewer]);
    const gap = send('gap', 'incomplete', [editor]);
    // A retained pointer with missing intermediate history cannot establish
    // whether another current member was already present when 'gap' was sent.
    db.prepare("UPDATE current_rows SET version=4,value_json=? WHERE domain='conversations.membership' AND id='incomplete'")
      .run(JSON.stringify({ members: [owner, member(editor), member(artist), member(reviewer), member({ ...company, roleId: 'extra' }), member({ ...company, roleId: 'last' })] }));
    db.close();
    db = openCompanyDatabase({ path, company });
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBeGreaterThanOrEqual(10);
    expect(db.prepare('SELECT minimum_engine_version FROM company_state').get()?.minimum_engine_version).toBe(1);
    expect(row(db, 'assignments.claim', 'order')).toEqual(claim);
    expect(row(db, 'assignments.assignment', 'order')).toEqual(assignment);
    expect(row(db, 'owner-inbox.item', 'question')).toEqual(item);
    const snapshot = (version: number) => row(db!, 'conversations.membershipVersion', membershipVersionRef(first.conversationId, version).id);
    expect(snapshot(1).members).toEqual([owner, member(editor)]);
    expect(snapshot(2).members).toEqual([owner, member(editor), member(artist)]);
    expect(snapshot(3).members).toEqual([owner, member(editor), member(artist), member(reviewer)]);
    const later = { ...company, roleId: 'publisher' };
    send('fourth', 'owner/editor', [later]); // the pre-010 writer still writes the same pointer
    store(db, change('conversations.membership', first.conversationId, { kind: 'group', members: [member(artist)] }, 5));
    expect(snapshot(4).members).toContainEqual(member(later));
    expect(snapshot(5).members).toEqual([member(artist)]);
    expect(snapshot(1).members).toEqual([owner, member(editor)]);
    expect(() => db!.prepare("UPDATE current_rows SET value_json='{}' WHERE domain='conversations.membershipVersion'").run()).toThrow(/evidence/);
    transaction(db, tx => {
      expect(mailAudience(tx, gap, editor)).toEqual({ snapshot: undefined, delivered: true, mentioned: true });
      expect(mailAudience(tx, gap, artist)).toEqual({ snapshot: undefined, delivered: false, mentioned: false });
    });
    reader = startCompanyReader({ company, path });
    const oldMailbox = await reader.request({ mailbox: { roleId: editor.roleId, conversationId: first.conversationId, after: 0 } });
    expect(oldMailbox.rows.map(r => r.row.value.messageId)).toEqual(['old', 'old']);
    expect(oldMailbox.rows.find(r => r.ref.domain === 'conversations.message')?.row.value).toEqual(first);
    const byCommand = await reader.request({ deliveryStatus: { role: editor, lookup: { commandId: first.commandId } } });
    const byConversation = await reader.request({ deliveryStatus: { role: editor, lookup: { conversationId: first.conversationId } } });
    expect(byCommand.rows.map(r => r.row.value)).toEqual([first]);
    expect(byConversation.rows).toEqual(byCommand.rows);
    const stored = await reader.request({ domains: ['assignments.claim', 'owner-inbox.item'] });
    expect(stored.rows.map(r => r.row.value)).toEqual([claim, item]);
  } finally {
    try { await reader?.close(); } finally { if (db?.isOpen) db.close(); rmSync(dir, { recursive: true, force: true }); }
  }
}, 15000);

it('archives the pointer once and rolls back a handler that also tries to insert its snapshot', () => {
  const db = openCompanyDatabase({ company, path: ':memory:' });
  try {
    const group = 'members', pointer = 'conversations.membership';
    const snapshot = membershipVersionRef(group, 2);
    store(db, change(pointer, group, { members: [owner] }));
    const changed = change(pointer, group, { members: [owner, member(artist)] }, 2);
    const writer = companyTransactions(db, company);
    const command = wire('conversation.setMembers', 'change', {});
    const apply = (twice: boolean): CommandHandler => ({ decide() {
      const rows = [changed];
      if (twice) rows.push(change(snapshot.domain, snapshot.id, { conversationId: group, memberVersion: 2 }));
      return { status: 'applied', result: {}, changes: { rows } };
    } });
    expect(execute(writer, command, caller, apply(true))).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(row(db, pointer, group)).toEqual({ members: [owner] });
    expect(row(db, snapshot.domain, snapshot.id)).toBeUndefined();
    expect(execute(writer, command, caller, apply(false))).toMatchObject({ status: 'applied' });
    expect(row(db, snapshot.domain, snapshot.id)).toEqual({ ...changed.next.value, memberVersion: 2, conversationId: group });
  } finally { db.close(); }
});

it('returns definite receipts for duplicate blind reply IDs and for blind replies to ordinary chats', () => {
  const db = openCompanyDatabase({ company, path: ':memory:' });
  try {
    const writer = companyTransactions(db, company);
    const members = [member(editor), member(artist), member(reviewer)];
    store(db, change('conversations.membership', 'panel', { kind: 'blind', collector: member(editor), members }),
      change('conversations.membership', 'plain', { members }));
    const handler: CommandHandler = { decide(tx, req, authenticated) {
      return fileBlindReply(tx, req.params as BlindReplyParams,
        { ...company, kind: authenticated.principal, subjectId: authenticated.subjectId }, req.commandId);
    } };
    const submit = (commandId: string, role: RoleAddress, conversationId: string, body: string) => execute(writer,
      wire('conversation.send', commandId, { conversationId, kind: 'blindReply', replyId: 'one', body }),
      { ...caller, principal: 'role', subjectId: role.roleId }, handler);
    expect(submit('ordinary', artist, 'plain', 'private')).toMatchObject({ commandId: 'ordinary', status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.conversationId', retry: 'correctInput' } });
    const first = submit('first', artist, 'panel', 'original');
    expect(first.status).toBe('received');
    expect(submit('first', artist, 'panel', 'original')).toEqual(first);
    for (const role of [artist, reviewer]) {
      expect(submit('retry-' + role.roleId, role, 'panel', 'replacement')).toMatchObject({ status: 'failed',
        error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst' } });
    }
    const ref = row(db, 'conversations.blindReplyRef', JSON.stringify(['panel', 'one']));
    expect(ref).toEqual({ conversationId: 'panel', replyId: 'one', memberVersion: 1, receipt: { commandId: 'first', commitSequence: 2 } });
    expect(db.prepare('SELECT body, author_json FROM conversations_blind_reply').all()).toEqual([
      { body: 'original', author_json: JSON.stringify(member(artist)) }]);
    expect(db.prepare('SELECT command_id FROM command_receipts').all()).toEqual([{ command_id: 'first' }]);
  } finally { db.close(); }
});

it('keeps a blind reply off all legacy reads and gives a repeated reveal the original published delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-blind-'));
  const path = join(dir, 'company.sqlite');
  let db: DatabaseSync | undefined;
  let reader: ReturnType<typeof startCompanyReader> | undefined;
  try {
    db = openCompanyDatabase({ company, path });
    const writer = companyTransactions(db, company);
    const conversationId = 'panel', replyId = 'reply-1';
    store(db, change('conversations.membership', conversationId, { kind: 'blind', collector: member(editor), members: [member(editor), member(artist), member(reviewer)] }));
    const params: BlindReplyParams = {
      kind: 'blindReply', conversationId, replyId, body: 'UNPUBLISHED-TEXT',
      sourceRefs: [{ holder: { deviceId: 'mac', instanceId: 'dev' }, sourceId: 'UNPUBLISHED-SOURCE', recordId: 'UNPUBLISHED-RECORD' }]
    };
    const command = wire('conversation.send', 'submit-private', params);
    const authorCaller = { ...caller, principal: 'role', subjectId: artist.roleId } as const;
    const handler: CommandHandler = {
      decide(tx, req) {
        return fileBlindReply(tx, req.params as BlindReplyParams, member(artist), req.commandId);
      }
    };
    const first = execute(writer, command, authorCaller, handler);
    expect(execute(writer, command, authorCaller, handler)).toEqual(first);
    expect(execute(writer, { ...command, params: { ...params, body: 'changed' } }, authorCaller, handler)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(db.prepare('SELECT body,source_refs_json,author_json,collector_json FROM conversations_blind_reply').get()).toEqual({
      body: params.body, source_refs_json: JSON.stringify(params.sourceRefs), author_json: JSON.stringify(member(artist)), collector_json: JSON.stringify(member(editor)),
    });
    reader = startCompanyReader({ path, company });
    for (const query of [{ mailbox: { roleId: reviewer.roleId, conversationId, after: 0 } }, { deliveryStatus: { role: reviewer, lookup: { commandId: command.commandId } } },
    { domains: ['conversations.blindReply', 'conversations.message', 'conversations.delivery', 'memory.original', 'owner-inbox.item'], eventsAfter: 0 }]) {
      const read = await reader.request(query);
      expect(read.rows).toEqual([]);
      expect(read.events).toEqual([]);
    }
    for (const table of ['current_rows', 'command_receipts', 'outbox', 'events']) {
      expect(JSON.stringify(db.prepare('SELECT * FROM ' + table).all())).not.toContain('UNPUBLISHED-');
    }
    const reveal: RevealParams = { kind: 'reveal', conversationId, replyId, memberVersion: 1, messageId: 'published', recipients: [reviewer] };
    const ref = { role: reviewer, conversationId, messageId: reveal.messageId };
    const roundDelivery = { message: ref, commandId: 'publish', state: 'queued' };
    const queued = change('conversations.roundDelivery', JSON.stringify([ref.messageId, reviewer.roleId]), roundDelivery);
    expect(() => store(db!, queued)).toThrow(/does not match a role mailbox delivery/);

    // A fixture writer supplies the public message and role receipt exactly as
    // the group handler will. All identity and ordering checks run in SQLite.
    const publish: CommandHandler = {
      decide(tx, req) {
        const { recorded, pending } = revealRecipients(tx, reveal);
        if (!pending.length) return { status: 'applied', result: { deliveries: recorded }, changes: {} };
        const sent = mail(tx, {
          protocolMajor: 1, method: 'conversation.send', commandId: req.commandId, target: company,
          params: { conversationId, messageId: reveal.messageId, workspace, body: params.body, recipients: pending }
        }, member(editor));
        const delivery = { conversationId, replyId, memberVersion: 1, mail: ref, receipt: { commandId: req.commandId, commitSequence: tx.commitSequence } };
        const key = revealDeliveryRef(conversationId, replyId, 1, reviewer);
        return {
          status: 'applied', result: { deliveries: [delivery] }, changes: {
            ...sent.changes,
            rows: [...sent.changes.rows, change(key.domain, key.id, delivery), queued]
          }
        };
      }
    };
    const publishCommand = wire('conversation.send', 'publish', reveal);
    const published = execute(writer, publishCommand, caller, publish);
    expect(execute(writer, publishCommand, caller, publish)).toEqual(published);
    const duplicate = execute(writer, { ...publishCommand, commandId: 'publish-again' }, caller, publish);
    expect(duplicate).toMatchObject({ result: { deliveries: [{ receipt: { commandId: 'publish' }, mail: ref }] } });
    const publicMailbox = await reader.request({ mailbox: { roleId: reviewer.roleId, conversationId, after: 0 } });
    expect(publicMailbox.rows.map(r => r.ref.domain)).toEqual(['conversations.delivery', 'conversations.message']);
    expect(JSON.stringify(publicMailbox)).toContain(params.body);
    expect(JSON.stringify(publicMailbox)).not.toContain('UNPUBLISHED-SOURCE');
    for (const domain of ['conversations.revealDelivery', 'conversations.roundDelivery'])
      expect(db.prepare('SELECT count(*) AS n FROM current_rows WHERE domain=?').get(domain)?.n).toBe(1);
  } finally {
    try { await reader?.close(); } finally { if (db?.isOpen) db.close(); rmSync(dir, { recursive: true, force: true }); }
  }
}, 15000);

it('replays transfers by action ID through execute and accepts both legacy and versioned delivery after transfer', () => {
  const db = openCompanyDatabase({ company, path: ':memory:' });
  try {
    seedClaim(db);
    const state = { assignmentId: 'order', status: 'claimed', assignee: artist, version: 2 };
    // New state can start at the version of an existing winning claim.
    transaction(db, tx => tx.apply({ rows: [{ ref: { domain: 'assignments.state', id: 'order' }, expectedVersion: 0, next: { version: 2, value: state } }] }));
    const writer = companyTransactions(db, company);
    const cmd: CollaborationRequest<'assignments.transfer'> = { protocolMajor: 1, method: 'assignments.transfer', target: editor,
      commandId: 'transfer-cmd', params: { stateVersion: 2, assignmentId: 'order', actionId: 'transfer-1', reason: 'Design pass', toRole: reviewer } };
    const transfer: CommandHandler = {
      decide(tx, wire, authenticated) {
        const req = wire as CollaborationRequest<'assignments.transfer'>;
        const actor = { ...company, kind: authenticated.principal, subjectId: authenticated.subjectId };
        const recorded = recordedAssignmentAction(tx, req, actor);
        if (recorded) return recorded;
        const { actionId, assignmentId, reason, stateVersion, toRole } = req.params;
        const next = stateVersion + 1;
        const action = { kind: 'transfer', actionId, assignmentId, reason, actor, fromRole: artist, toRole,
          stateVersion: next, receipt: { commandId: req.commandId, commitSequence: tx.commitSequence } };
        return { status: 'applied', result: action, changes: { rows: [
          change('assignments.state', assignmentId, { ...state, version: next, assignee: toRole }, next),
          change('assignments.action', actionId, action)
        ] } };
      }
    };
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
    expect(retry(cmd.params, { ...caller, principal: 'role', subjectId: artist.roleId })).toMatchObject({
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
    deliver('legacy', { stateVersion: undefined });
    deliver('third-party', { sender: { role: editor, occupancyGeneration: 1 } });
    expect(row(db, 'assignments.delivery', 'legacy')).not.toHaveProperty('stateVersion');
    expect(row(db, 'assignments.delivery', 'third-party')).toMatchObject({ stateVersion: 3, claimVersion: 2, sender: { role: editor } });
    const rework = wire('assignments.returnForRework', 'redo', { assignmentId: 'order', messageId: 'redo-message', body: 'Revise' });
    const reworkTo = (role: RoleAddress) => execute(writer, rework, caller, { decide(tx) {
      const params = { conversationId: assignment.origin.conversationId, messageId: 'redo-message', body: 'Revise', workspace, recipients: [role] };
      const sent = mail(tx, { protocolMajor: 1, method: 'conversation.send', target: company, commandId: rework.commandId, params });
      return { status: 'applied', result: { role, messageId: params.messageId, conversationId: params.conversationId }, changes: sent.changes };
    } });
    const watermark = () => db.prepare('SELECT commit_sequence FROM company_state').get()?.commit_sequence;
    const before = watermark();
    // Model the old writer's first-claim address and the new writer's current address separately.
    expect(() => reworkTo(claim.claimant.role)).toThrow(/current assignee/);
    expect(watermark()).toBe(before);
    expect(row(db, 'conversations.message', 'redo-message')).toBeUndefined();
    expect(db.prepare('SELECT count(*) AS n FROM command_receipts WHERE command_id=?').get(rework.commandId)?.n).toBe(0);
    expect(reworkTo(reviewer)).toMatchObject({ result: { role: reviewer } });
  } finally { db.close(); }
});

it('withdraws a legacy assignment at its original version and reconciles the stable action after the state advances', () => {
  const db = openCompanyDatabase({ company, path: ':memory:' });
  try {
    seedClaim(db);
    const writer = companyTransactions(db, company);
    const request: CollaborationRequest<'assignments.withdraw'> = { commandId: 'stop',
      protocolMajor: 1, method: 'assignments.withdraw', target: editor,
      params: { actionId: 'withdraw-1', assignmentId: 'order', reason: 'Closed', stateVersion: 2 } };
    const handler: CommandHandler = { decide(tx, wire) {
      const req = wire as typeof request;
      const previous = recordedAssignmentAction(tx, req, owner);
      if (previous) return previous;
      const { stateVersion, assignmentId, actionId, reason } = req.params;
      const version = stateVersion + 1;
      const action = { kind: 'withdraw', actionId, assignmentId, reason, stateVersion: version, actor: owner, fromRole: artist,
        receipt: { commandId: req.commandId, commitSequence: tx.commitSequence } };
      return { status: 'applied', result: action, changes: { rows: [
        { ref: { domain: 'assignments.state', id: assignmentId }, expectedVersion: 0,
          next: { version, value: { assignmentId, version, status: 'withdrawn' } } },
        change('assignments.action', actionId, action)
      ] } };
    } };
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
  const db = openCompanyDatabase({ company, path: ':memory:' });
  try {
    const registration: SourceRegistration = {
      source: {
        sourceId: 'orders', scope: { scope: 'business', companyId: 'studio', businessId: 'books' },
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
