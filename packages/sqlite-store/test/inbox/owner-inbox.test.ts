import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { MessageAuthor, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { NotificationIntent } from '@rawdesk/contracts/collaboration';
import { getValidator } from '@rawdesk/contracts/collaboration/validate';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { SessionToken } from '@rawdesk/contracts/work';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { inboxHandlers, inboxReadDomains, inboxViews } from '@rawdesk/command-runtime/inbox-commands';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, issueSessionToken, sessionCaller, sessionDigest, tokenRef } from '@rawdesk/command-runtime/session-caller';
import { originalId, relationId } from '@rawdesk/command-runtime/work-ports';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { canReadMailSource, readBlindReply, readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';

const world = { deviceId: 'mac', instanceId: 'test', worldId: 'studio' };
const editor = { ...world, roleId: 'editor' };
const lead = { ...world, roleId: 'lead' };
const reviewer = { ...world, roleId: 'reviewer' };
const by = (kind: 'owner' | 'role', subjectId: string): MessageAuthor => ({ ...world, kind, subjectId });
const editorAuthor = by('role', 'editor'), leadAuthor = by('role', 'lead'), reviewerAuthor = by('role', 'reviewer');
const boss = by('owner', 'owner');
const workspace = { ownerDeviceId: 'mac', rootId: 'office', relativePath: '.' };
const chat = 'owner/editor';
const validate = getValidator();
const validateItem = getValidator('owner.json#/definitions/InboxItem');
const validateIntent = getValidator('#/definitions/NotificationIntent');

function wire(method: string, commandId: string, params: Record<string, unknown>,
  target = world, expectedVersion?: number): WireCommandEnvelope {
  return { protocolMajor: 1, method, commandId, params, target, ...(expectedVersion !== undefined && { expectedVersion }) };
}

function result<T extends Record<string, unknown>>(receipt: Receipt<T>) {
  if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
  return receipt.result;
}

function change(domain: string, id: string, value: Record<string, unknown>) {
  return { ref: { domain, id }, expectedVersion: 0, next: { version: 1, value } };
}

interface InboxMemSlot {
  db: ReturnType<typeof openWorldDatabase>;
  rawClose: ReturnType<typeof openWorldDatabase>['close'];
  rawPrepare: ReturnType<typeof openWorldDatabase>['prepare'];
  rawExec: ReturnType<typeof openWorldDatabase>['exec'];
  resetSql: string;
}
const inboxMemPool: InboxMemSlot[] = [];

async function withInbox(run: (fixture: ReturnType<typeof setup>) => void | Promise<void>, { inMemory = true } = {}) {
  if (!inMemory) {
    const directory = mkdtempSync(join(tmpdir(), 'rawdesk-inbox-'));
    let db: ReturnType<typeof openWorldDatabase> | undefined;
    try {
      const path = join(directory, 'world.sqlite');
      db = openWorldDatabase({ path, world, testSkipSync: true });
      await run(setup(db, path));
    } finally {
      db?.close();
      rmSync(directory, { recursive: true, force: true });
    }
    return;
  }
  let slot: InboxMemSlot | undefined;
  while (inboxMemPool.length > 0 && !slot) {
    const c = inboxMemPool.pop()!;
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
    const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
    const rawClose = db.close, rawPrepare = db.prepare, rawExec = db.exec;
    const tables = (rawPrepare.call(db,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'world_state'")
      .all() as { name: string }[]).map(r => r.name);
    const resetSql = 'BEGIN IMMEDIATE;\n' + tables.map(t => `DELETE FROM "${t}";`).join('\n') +
      '\nUPDATE world_state SET commit_sequence=0 WHERE singleton=1;\nCOMMIT;';
    slot = { db, rawClose, rawPrepare, rawExec, resetSql };
  }
  try {
    await run(setup(slot.db, ':memory:'));
  } finally {
    if (slot.db.isOpen && slot.db.prepare === slot.rawPrepare && slot.db.exec === slot.rawExec) {
      inboxMemPool.push(slot);
    } else {
      try { if (slot.db.isOpen) slot.rawClose.call(slot.db); } catch {}
    }
  }
}

function setup(db: ReturnType<typeof openWorldDatabase>, path: string) {
  const writer = worldTransactions(db, world, checkSessionWrite);
  const caller = (actor: MessageAuthor, trustedOwner = false): AuthenticatedCaller => ({
    source: world, principal: actor.kind === 'owner' ? 'owner' : 'role', subjectId: actor.subjectId,
    sourceGeneration: trustedOwner ? 2 : 1,
  });
  const trustedOwner = (caller: AuthenticatedCaller) => caller.principal === 'owner' && caller.sourceGeneration === 2;
  const handlers = {
    ...inboxHandlers({ trustedOwner, canReadSource: (_tx, viewer, source) => canReadMailSource(db, viewer, source), now: () => 42 }),
    ...groupHandlers({ trustedOwner, readBlindReply: (viewer, conversationId, replyId) => readBlindReply(db, viewer, conversationId, replyId) }),
  };
  function command<M extends keyof typeof handlers>(method: M, cmd: WireCommandEnvelope, actor: MessageAuthor, trusted = false,
    auth?: AuthenticatedCaller) {
    expect(cmd.method).toBe(method);
    expect(validate(cmd), JSON.stringify(validate.errors)).toBe(true);
    return execute<Record<string, unknown>>(writer, cmd, auth ?? caller(actor, trusted), handlers[method]);
  }
  function tx<T>(run: (tx: WriteTransaction) => T): T {
    let value!: T;
    writer.commit(wire('fixture', 'fixture', {}), caller(boss), tx => {
      value = run(tx);
      return { commandId: 'fixture', commitSequence: tx.commitSequence, status: 'applied', result: {} };
    });
    return value;
  }
  tx(tx => tx.apply({ rows: [
    change('organization.world', world.worldId, {
      office: workspace,
      organization: { archived: false, values: { executionScope: { scope: 'world', worldId: world.worldId }, office: workspace } },
    }),
    change('organization.node', 'press', {
      workspace,
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'press' } } },
    }),
    change('organization.role', editor.roleId, {
      displayName: editor.roleId, scope: 'node', worldId: world.worldId, scopeId: 'press',
      organization: { archived: false, values: { displayName: editor.roleId, executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'press' } } },
    }),
    ...[lead, reviewer].map(role => change('organization.role', role.roleId, {
      displayName: role.roleId, scope: 'world',
      organization: { archived: false, values: { displayName: role.roleId, executionScope: { scope: 'world', worldId: world.worldId } } },
    })),
  ] }));
  function stored(domain: string) {
    return db.prepare('SELECT id, version, value_json, commit_sequence FROM current_rows WHERE domain=? ORDER BY id').all(domain)
      .map(row => ({ id: String(row.id), version: Number(row.version), commitSequence: Number(row.commit_sequence),
        value: JSON.parse(String(row.value_json)) as Record<string, unknown> }));
  }
  function views<T>(actor: MessageAuthor, read: (views: ReturnType<typeof inboxViews>) => T, trustedOwner = false,
    omitOriginals = false): T {
    return tx(tx => {
      const domains = new Map(inboxReadDomains.map(domain => [domain, stored(domain)]));
      if (omitOriginals) domains.delete('memory.original');
      return read(inboxViews({ world, readRow: ({ domain, id }) => {
        const row = domains.get(domain as typeof inboxReadDomains[number])?.find(row => row.id === id);
        return row && { value: row.value, version: row.version };
      } }, (domains.get('owner-inbox.item') ?? []).map(row => row.value as InboxItem),
      { author: actor, trustedOwner }, (viewer, source) => canReadMailSource(db, viewer, source)));
    });
  }
  const events = () => db.prepare('SELECT event_json FROM events ORDER BY commit_sequence, event_id').all()
    .map(row => JSON.parse(String(row.event_json)));
  return { command, tx, stored, views, events, db, path, writer, caller, handlers };
}

it('answers a material request in the original chat with one mail, one wake and one receipt', () => withInbox(async ({ command, stored, views, db, path }) => {
  const configure = (actor: MessageAuthor) => command('notifications.configure',
    wire('notifications.configure', 'notify-' + actor.subjectId, { enabled: false, sound: true }), actor);
  const configured = result(configure(editorAuthor));
  expect(views(boss, read => read.notificationStatus())).toEqual(configured);
  expect(result(configure(boss))).toEqual(configured);
  expect(stored('notifications.settings')).toMatchObject([{ id: world.worldId, version: 1 }]);
  const materials = [{ content: '封面原图', reason: '需要核对裁切' }, { content: '印刷规格', reason: '需要算出血' }];
  const ask = wire('inbox.requestMaterial', 'ask', {
    itemId: 'materials', conversationId: chat, messageId: 'need', body: '还缺两样材料', materials, recipient: boss,
  }, editor);
  const before = Date.now();
  const opened = command('inbox.requestMaterial', ask, editorAuthor);
  const item = result(opened);
  expect(validateItem(item)).toBe(true);
  expect(item.createdAtMs).toBeGreaterThanOrEqual(before);
  expect(item.createdAtMs).toBeLessThanOrEqual(Date.now());
  expect(item.updatedAtMs).toBeUndefined();
  expect(item).toMatchObject({ version: 1, kind: 'material', materials, scope: 'node', worldId: world.worldId, scopeId: 'press', sourceRole: editor, sourceId: 'need',
    origin: { role: editor, conversationId: chat, messageId: 'need' } });
  expect(views(boss, read => read.list())).toEqual([item]);
  expect(views(boss, read => read.inConversation(chat))).toEqual([item]);
  expect(views(leadAuthor, read => read.read('materials'))).toEqual(item);
  expect(command('inbox.requestMaterial', ask, editorAuthor)).toEqual(opened);
  expect(stored('wakeups.mail')).toEqual([]);

  const answer = wire('inbox.reply', 'answer', {
    kind: 'answer', itemId: 'materials', messageId: 'supplied', causeKind: 'message', causeId: 'need', body: '发到工作目录了',
  }, world, 1);
  const colliding = { ...answer, commandId: 'collision', params: { ...answer.params, messageId: 'need' } };
  expect(command('inbox.reply', colliding, boss)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(views(boss, read => read.read('materials'))).toEqual(item);
  expect(stored('wakeups.mail')).toEqual([]);
  const answered = command('inbox.reply', answer, boss);
  const resolved = result(answered);
  expect(validateItem(resolved)).toBe(true);
  expect(resolved.createdAtMs).toBe(item.createdAtMs);
  expect(resolved.updatedAtMs).toBeGreaterThanOrEqual(item.createdAtMs as number);
  expect(command('inbox.requestMaterial', ask, editorAuthor)).toEqual(opened);
  expect(resolved).toMatchObject({ itemId: 'materials', status: 'resolved', resolution: 'answered', version: 2,
    responses: [{ kind: 'answer', author: boss, causeId: 'need', receipt: { commandId: 'answer' },
      mail: { role: editor, conversationId: chat, messageId: 'supplied' } }] });
  expect(command('inbox.reply', answer, boss)).toEqual(answered);
  expect(command('inbox.reply', { ...answer, commandId: 'second-answer' }, boss)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  if ('error' in answered) throw Error(JSON.stringify(answered.error));
  const commitSequence = answered.commitSequence;
  expect(stored('conversations.message')).toHaveLength(2);
  expect(stored('conversations.delivery')).toMatchObject([{ commitSequence, value: { recipient: editor, messageId: 'supplied' } }]);
  expect(stored('conversations.roundDelivery')).toMatchObject([{ commitSequence, value: { state: 'queued', commandId: 'answer' } }]);
  expect(stored('wakeups.mail')).toMatchObject([{ version: 1, commitSequence, value: { messageId: 'supplied' } }]);
  const { createdAtMs, updatedAtMs, ...savedItem } = resolved;
  expect(stored('owner-inbox.item')).toMatchObject([{ commitSequence, value: savedItem }]);
  expect(stored('owner-inbox.time')).toMatchObject([{ commitSequence, value: { createdAtMs, updatedAtMs } }]);
  expect(stored('notifications.intent')).toMatchObject([
    { value: { itemId: 'materials', itemVersion: 1, target: boss } },
    { commitSequence, value: { itemId: 'materials', itemVersion: 2, target: editorAuthor } },
  ]);
  const mailbox = readGroupMailbox(db, { author: editorAuthor }, { conversationId: chat, role: editor });
  expect(mailbox.entries.filter(e => e.kind === 'message').map(({ value }) => [value.messageId, value.conversationId]))
    .toEqual([['need', chat], ['supplied', chat]]);
  const worldReader = startWorldReader({ path, world });
  try {
    const snapshot = await worldReader.request({ mailbox: { roleId: editor.roleId, conversationId: chat } });
    expect(snapshot.conversationSnapshot?.entries.filter(e => e.kind === 'message').map(e => e.value.messageId))
      .toEqual(['need', 'supplied']);
  } finally {
    await worldReader.close();
  }
  expect(stored('owner.decision')).toEqual([]);
  expect(stored('owner.audit')).toEqual([]);
  expect(views(boss, read => read.notificationStatus())).toMatchObject({ version: 1,
    settings: { enabled: false, sound: true, events: { ownerAction: true, problems: true }, mutedRoles: [] } });
}, { inMemory: false }));

it.each(['decision', 'question', 'material'] as const)('keeps an invited opinion on the same %s and accepts the final decision from the trusted owner', kind =>
  withInbox(({ command, stored, events, views, tx }) => {
    const itemId = 'proof';
    const origin = { itemId, causeKind: 'message', causeId: 'report' };
    const method = kind === 'material' ? 'inbox.requestMaterial' : 'inbox.ask';
    const ask = wire(method, 'open', { itemId, conversationId: chat, messageId: 'report', recipient: boss,
      body: '样稿已校对', options: ['采用 A', '采用 B'], ...(kind === 'decision' && { requestKind: 'decision' }),
      ...(kind === 'material' && { materials: [{ content: '封面源文件', reason: '核对印刷稿' }] }) }, editor);
    expect(result(command(method, ask, editorAuthor))).toMatchObject({ kind });
    const forward = wire('inbox.reply', 'invite', { ...origin, kind: 'forward', messageId: 'invitation', invitee: reviewer,
      body: '请看看 B 的字距' }, world, 1);
    const invitation = command('inbox.reply', forward, boss, true);
    expect(command('inbox.reply', forward, boss, true)).toEqual(invitation);
    expect(result(invitation)).toMatchObject({ itemId, responses: [{ kind: 'forward', invitee: reviewer,
      mail: { role: reviewer, conversationId: 'owner/reviewer' } }] });
    const invitee = tx(tx => {
      const token = issueSessionToken({ role: reviewer, execution: world, scope: 'world', worldId: world.worldId,
        sessionId: 'consultation', occupancyGeneration: 1, tree: { treeId: 'reviewer', treeGeneration: 1, launchId: 'reviewer-1' } });
      tx.apply(token.changes);
      return sessionCaller(tx.readRow(tokenRef(sessionDigest(token.secret)))!.value as SessionToken);
    });
    const opinion = wire('inbox.reply', 'opinion', { ...origin, causeId: 'invitation', kind: 'opinion', messageId: 'opinion', body: 'B 更清楚' }, world, 2);
    expect(command('inbox.reply', opinion, leadAuthor)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    const opinionReceipt = command('inbox.reply', opinion, reviewerAuthor, false, invitee);
    expect(command('inbox.reply', opinion, reviewerAuthor, false, invitee)).toEqual(opinionReceipt);
    expect(result(opinionReceipt)).toMatchObject({ itemId, version: 3, status: 'open',
      responses: [{ kind: 'forward' }, { kind: 'opinion', causeId: 'invitation', body: 'B 更清楚', author: reviewerAuthor }] });
    expect(stored('conversations.message').find(row => row.id === 'opinion')?.value).toMatchObject({ causeId: 'invitation' });
    const opinionRecId = originalId({ holder: world, sourceId: 'opinion' });
    expect(stored('memory.original').find(row => row.id === opinionRecId)?.value).toMatchObject({ sourceId: 'opinion' });
    expect(stored('memory.relation').some(row => row.value.fromRecordId === opinionRecId && row.value.kind === 'reply')).toBe(true);
    expect(views(boss, read => read.inConversation(chat))).toEqual([result(opinionReceipt)]);
    expect(views(reviewerAuthor, read => read.inConversation('owner/reviewer'))).toEqual([result(opinionReceipt)]);
    const decide = wire('inbox.reply', 'decide', { ...origin, kind: 'decision', messageId: 'chosen', option: '采用 B', body: '可以印刷' }, world, 3);
    expect(command('inbox.reply', decide, reviewerAuthor, false, invitee)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(command('inbox.reply', decide, boss)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    if (kind === 'decision') {
      expect(command('inbox.reply', { ...decide, params: { ...decide.params, kind: 'answer' } }, boss, true))
        .toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    }
    const final = command('inbox.reply', decide, boss, true);
    expect(command('inbox.reply', decide, boss, true)).toEqual(final);
    expect(result(final)).toMatchObject({ itemId, version: 4, resolution: 'answered' });
    expect(stored('owner-inbox.item')).toHaveLength(1);
    expect(stored('conversations.message')).toHaveLength(kind === 'material' ? 4 : 3);
    expect(stored('conversations.message').find(row => row.id === 'chosen')?.value)
      .toMatchObject({ conversationId: chat, causeId: 'report', recipients: [editor], body: '采用 B\n可以印刷' });
    expect(stored('wakeups.mail')).toMatchObject([{ id: editor.roleId, version: 1 }, { id: reviewer.roleId, version: 1 }]);
    // Notifications are on by default: each version of the item notifies the member it is now with, once.
    expect(stored('notifications.intent').map(row => [row.value.itemVersion, (row.value as NotificationIntent).target.subjectId]))
      .toEqual([[1, 'owner'], [2, 'reviewer'], [3, 'owner'], [4, 'editor']]);
    expect(events().filter(event => event.kind.startsWith('inbox.')).map(event => event.kind))
      .toEqual(['inbox.opened', 'inbox.forward', 'inbox.opinion', 'inbox.decision']);
  }));

it('skips an owner question without sending a reply and records a withdrawal reason', () =>
  withInbox(({ command, stored, views }) => {
    for (const itemId of ['skip', 'withdraw']) {
      result(command('inbox.ask', wire('inbox.ask', 'open-' + itemId, {
        itemId, conversationId: chat, messageId: itemId, recipient: boss, body: '选哪个？',
      }, editor), editorAuthor));
    }
    const skip = wire('inbox.reply', 'skip', { itemId: 'skip', kind: 'skip', causeKind: 'message', causeId: 'skip' }, world, 1);
    expect(command('inbox.reply', skip, boss)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(result(command('inbox.reply', skip, boss, true))).toMatchObject({ status: 'resolved', questionState: 'skipped' });
    expect(stored('conversations.message')).toEqual([]);
    const withdraw = wire('inbox.withdraw', 'withdraw', { itemId: 'withdraw', messageId: 'withdrawal',
      causeKind: 'message', causeId: 'withdraw', reason: '已决定' }, world, 1);
    result(command('inbox.withdraw', withdraw, editorAuthor));
    expect(views(boss, read => read.read('withdraw'))).toMatchObject({ questionState: 'withdrawn', withdrawalReason: '已决定' });
    expect(stored('owner-inbox.pendingQuestion')).toEqual([]);
  }, { inMemory: true }));

it('withdraws a question addressed to a role once and keeps the original history', () =>
  withInbox(({ command, stored, views, tx }) => {
    const itemId = 'lead-question', conversationId = 'editor/lead';
    const ask = wire('inbox.ask', 'ask', { itemId, conversationId, messageId: 'question', recipient: leadAuthor, body: '今天用哪份样稿？' }, editor);
    const opened = command('inbox.ask', ask, editorAuthor);
    expect(result(opened)).toMatchObject({ itemId, status: 'open' });
    const withdraw = wire('inbox.withdraw', 'stop', { itemId, messageId: 'withdrawal',
      causeKind: 'message', causeId: 'question', reason: '样稿已确定' }, world, 1);
    expect(command('inbox.withdraw', withdraw, leadAuthor)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(command('inbox.withdraw', withdraw, boss, true)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    const stopped = command('inbox.withdraw', withdraw, editorAuthor);
    expect(result(stopped)).toMatchObject({ status: 'resolved', resolution: 'withdrawn', version: 2,
      responses: [{ kind: 'withdraw', body: '样稿已确定', mail: { role: lead, conversationId } }] });
    expect(command('inbox.withdraw', withdraw, editorAuthor)).toEqual(stopped);
    const answer = wire('inbox.reply', 'too-late', { itemId, kind: 'answer', causeKind: 'message', causeId: 'question',
      messageId: 'answer', body: '第二份' }, world, 2);
    expect(command('inbox.reply', answer, leadAuthor)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(stored('conversations.message')).toHaveLength(2);
    expect(stored('wakeups.mail')).toMatchObject([{ id: lead.roleId, version: 2, value: { messageId: 'withdrawal' } }]);
    expect(views(leadAuthor, read => read.list().filter(item => item.status === 'open'))).toEqual([]);

    const approval: InboxItem = { itemId: 'approval.item/action', kind: 'approval', sourceId: 'action',
      scope: 'node', worldId: world.worldId, scopeId: 'press',
      conversationId: chat, visibility: 'node', sourceRole: editor, body: '申请批准', status: 'open' };
    tx(tx => tx.apply({ rows: [change('owner-inbox.item', approval.itemId, approval)] }));
    const ordinary = { ...answer, params: { ...answer.params, itemId: approval.itemId }, expectedVersion: 1 };
    expect(command('inbox.reply', ordinary, boss, true)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(views(boss, read => read.read(approval.itemId), true))
      .toEqual({ ...approval, createdAtMs: expect.any(Number) });
  }));

it('delivers a content-free notification intent once and applies the live source read rules on resolution', () =>
  withInbox(({ command, stored, tx, views }) => {
    command('notifications.configure', wire('notifications.configure', 'turn-on', { enabled: true, sound: false }), boss);
    const ask = wire('inbox.ask', 'ask', { itemId: 'item', conversationId: chat, messageId: 'letter', recipient: boss, body: '原问题' }, editor);
    const receipt = command('inbox.ask', ask, editorAuthor);
    expect(result(receipt)).toMatchObject({ itemId: 'item' });
    expect(command('inbox.ask', ask, editorAuthor)).toEqual(receipt);
    expect(stored('notifications.intent')).toHaveLength(1);
    const intent = stored('notifications.intent')[0]!.value as NotificationIntent;
    expect(validateIntent(intent)).toBe(true);
    expect(intent).toEqual({ itemId: 'item', itemVersion: 1, target: boss, conversationId: chat, sourceRole: editor });
    expect(views(boss, read => read.notification(intent))).toMatchObject({ item: { body: '原问题' } });
    expect(views(reviewerAuthor, read => read.notification(intent))).toBeUndefined();

    // The genuine Task-13 reader recognizes the canonical source even when the
    // caller supplies only the source ID, before an original record is indexed.
    tx(tx => tx.apply({ rows: [change('conversations.blindReply', 'blind', {
      conversationId: 'blind', replyId: 'hidden', memberVersion: 1, author: editorAuthor,
      collector: leadAuthor, body: '盲评正文', sourceRefs: [{ holder: world, sourceId: 'letter' }],
      receipt: { commandId: 'blind', commitSequence: tx.commitSequence },
    })] }));
    expect(views(boss, read => read.notification(intent))).toBeUndefined();
    expect(views(boss, read => read.inConversation(chat))).toEqual([]);
    expect(views(boss, read => read.notification(intent), true)).toMatchObject({ item: { itemId: 'item' } });
    const publish = wire('inbox.ask', 'leak', { ...ask.params, itemId: 'other', messageId: 'other',
      causeKind: 'message', causeId: 'letter' }, editor);
    expect(command('inbox.ask', publish, editorAuthor)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(stored('owner-inbox.item')).toHaveLength(1);
    command('notifications.configure', wire('notifications.configure', 'turn-off', { enabled: false, sound: false }), boss);
    expect(views(boss, read => read.notification(intent), true)).toBeUndefined();
  }));

function original(sourceId: string, kind: OriginalRecord['kind'] = 'message') {
  const holder = { deviceId: world.deviceId, instanceId: world.instanceId };
  const recordId = JSON.stringify([holder.deviceId, holder.instanceId, sourceId]);
  const value: OriginalRecord = { holder, sourceId, recordId, kind, role: editor, author: editorAuthor,
    scope: 'node', worldId: world.worldId, scopeId: 'press', commandId: sourceId, occurredAtMs: 42, body: '原文', conversationId: chat };
  return change('memory.original', recordId, value);
}

it('checks causal mail and canonical original records before writing a question, reply or withdrawal', () =>
  withInbox(({ command, tx, stored, views }) => {
    const ask = (messageId: string, extra: Record<string, unknown> = {}) => command('inbox.ask', wire('inbox.ask', messageId, {
      itemId: messageId, messageId, recipient: boss, conversationId: chat, body: '请确认', ...extra,
    }, editor), editorAuthor);
    expect(ask('missing-cause', { causeKind: 'message', causeId: 'no-mail' }))
      .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.causeId' } });
    result(ask('opening'));
    const openingId = originalId({ holder: { deviceId: world.deviceId, instanceId: world.instanceId }, sourceId: 'opening' });
    const reference = { ref: { domain: 'memory.original', id: openingId } };
    const unrelated = original('unrelated');
    tx(tx => tx.apply({ rows: [unrelated] }));
    expect(ask('no-cause', { recordId: reference.ref.id })).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.recordId' } });
    const cause = { causeKind: 'message', causeId: 'opening' };
    for (const recordId of ['missing-record', unrelated.ref.id]) {
      expect(ask('bad-record', { ...cause, recordId })).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.recordId' } });
    }
    expect(stored('conversations.message')).toHaveLength(0);
    expect(stored('memory.original')).toHaveLength(2);
    expect(result(ask('follow-up', { ...cause, recordId: reference.ref.id }))).toMatchObject({ recordId: reference.ref.id });
    const followUpRecId = originalId({ holder: world, sourceId: 'follow-up' });
    expect(stored('memory.relation').find(row => row.id === relationId({
      fromRecordId: followUpRecId, kind: 'reply', toRecordId: reference.ref.id,
    }))?.value).toMatchObject({ fromRecordId: followUpRecId, kind: 'reply', toRecordId: reference.ref.id });

    const response = { ...cause, kind: 'answer', itemId: 'opening', messageId: 'answer', body: '收到' };
    const reply = (extra: Record<string, unknown>) => command('inbox.reply', wire('inbox.reply', 'answer', {
      ...response, ...extra,
    }, world, 1), boss);
    expect(reply({ causeKind: 'assignment' })).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.causeKind' } });
    expect(reply({ causeId: 'follow-up' })).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.causeId' } });
    expect(reply({ recordId: unrelated.ref.id })).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.recordId' } });
    const withdrawal = wire('inbox.withdraw', 'withdraw', { itemId: 'opening', messageId: 'withdraw',
      ...cause, recordId: unrelated.ref.id }, world, 1);
    expect(command('inbox.withdraw', withdrawal, editorAuthor)).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.recordId' } });
    expect(views(boss, read => read.read('opening'))).toMatchObject({ status: 'open', version: 1 });
    expect(stored('conversations.message')).toHaveLength(0);
    expect(stored('wakeups.mail')).toEqual([]);
    expect(result(reply({ recordId: reference.ref.id }))).toMatchObject({ status: 'resolved',
      responses: [{ causeKind: 'message', causeId: 'opening', recordId: reference.ref.id }] });
    expect(stored('conversations.message').find(row => row.id === 'answer')?.value).toMatchObject(cause);
    const answerRecId = originalId({ holder: world, sourceId: 'answer' });
    expect(stored('memory.relation').find(row => row.id === relationId({
      fromRecordId: answerRecId, kind: 'reply', toRecordId: reference.ref.id,
    }))?.value).toMatchObject({ fromRecordId: answerRecId, kind: 'reply', toRecordId: reference.ref.id });

    const assignmentId = 'assignment', deliveryId = 'delivery';
    result(ask('dispatch-mail', { causeKind: 'assignment', causeId: assignmentId }));
    result(ask('delivery-mail', { causeKind: 'assignment', causeId: assignmentId }));
    const dispatch = original(assignmentId, 'assignment'), delivery = original(deliveryId, 'delivery');
    tx(tx => tx.apply({ rows: [
      change('assignments.assignment', assignmentId, { assignmentId, scope: 'node', worldId: world.worldId, scopeId: 'press', dispatchCommandId: 'dispatch-mail',
        workspace, origin: { role: editor, conversationId: chat, messageId: 'dispatch-mail' } }),
      change('assignments.delivery', deliveryId, { assignmentId, deliveryId, commandId: 'delivery-mail',
        mail: { role: editor, conversationId: chat, messageId: 'delivery-mail' }, artifacts: [] }),
      dispatch, delivery,
    ] }));
    for (const [causeId, record] of [['dispatch-mail', dispatch], ['delivery-mail', delivery]] as const) {
      expect(result(ask('reply-to-' + causeId, { causeKind: 'message', causeId, recordId: record.ref.id })))
        .toMatchObject({ recordId: record.ref.id });
      const recId = originalId({ holder: world, sourceId: 'reply-to-' + causeId });
      expect(stored('memory.relation').find(row => row.id === relationId({
        fromRecordId: recId, kind: 'reply', toRecordId: record.ref.id,
      }))?.value).toMatchObject({ fromRecordId: recId, kind: 'reply', toRecordId: record.ref.id });
    }
  }, { inMemory: true }));

it('filters a blind response in each view and retains the reply when only the original record is missing', () =>
  withInbox(({ command, tx, stored, views }) => {
    result(command('notifications.configure', wire('notifications.configure', 'on', { enabled: true, sound: false }), leadAuthor));
    const itemId = 'shared';
    result(command('inbox.ask', wire('inbox.ask', 'question', {
      itemId, conversationId: chat, messageId: 'question', recipient: boss, body: '公开问题',
    }, editor), editorAuthor));
    const questionRecId = originalId({ holder: { deviceId: world.deviceId, instanceId: world.instanceId }, sourceId: 'question' });
    const cause = { ref: { domain: 'memory.original', id: questionRecId } };
    const answer = { itemId, messageId: 'reply', causeKind: 'message', causeId: 'question',
      recordId: cause.ref.id, kind: 'answer', body: '需要按来源读权过滤的回复' };
    result(command('inbox.reply', wire('inbox.reply', 'answer', answer, world, 1), boss));
    expect(views(reviewerAuthor, read => read.read(itemId))?.responses?.[0]).toMatchObject({ recordId: cause.ref.id });
    const incomplete = views(reviewerAuthor, read => read.read(itemId), false, true);
    expect(incomplete).toMatchObject({ status: 'resolved', responses: [{ body: answer.body, causeId: 'question' }] });
    expect(incomplete?.responses?.[0]).not.toHaveProperty('recordId');

    tx(tx => tx.apply({ rows: [change('conversations.blindReply', 'blind-response', {
      conversationId: 'blind', replyId: 'private-answer', memberVersion: 1, author: editorAuthor,
      collector: leadAuthor, body: '盲评正文', sourceRefs: [{ holder: world, sourceId: 'reply' }],
      receipt: { commandId: 'blind-response', commitSequence: tx.commitSequence },
    })] }));
    const intent = stored('notifications.intent').find(row => row.value.itemVersion === 1)!.value as NotificationIntent;
    const filtered = { itemId, status: 'resolved', responses: [] };
    expect(views(boss, read => read.read(itemId))).toMatchObject(filtered);
    expect(views(boss, read => read.list())).toMatchObject([filtered]);
    expect(views(boss, read => read.inConversation(chat))).toMatchObject([filtered]);
    expect(views(boss, read => read.notification(intent))?.item).toMatchObject(filtered);
    expect(views(boss, read => read.notification(intent), true)?.item.responses?.[0]).toMatchObject({ body: answer.body });
    expect(views(leadAuthor, read => read.read(itemId))?.responses?.[0]).toMatchObject({ body: answer.body });
  }));

it('sends a material checklist to the selected role and settles pending items after explicit group members are removed', () =>
  withInbox(({ command, stored, views }) => {
    const conversationId = 'press-group';
    result(command('conversation.open', wire('conversation.open', 'group', {
      conversationId, members: [editorAuthor, leadAuthor, reviewerAuthor, boss],
    }), boss, true));
    const materials = [{ content: '校样', reason: '核对版式' }];
    const send = (itemId: string) => command('inbox.requestMaterial', wire('inbox.requestMaterial', itemId, {
      itemId, conversationId, messageId: itemId, body: '请补材料', recipient: leadAuthor, materials,
    }, editor), editorAuthor);
    const opened = result(send('material-to-lead'));
    expect(opened).toMatchObject({ recipient: leadAuthor, materials, status: 'open' });
    expect(views(leadAuthor, read => read.read('material-to-lead'))).toEqual(opened);
    expect(stored('conversations.delivery')).toMatchObject([{ value: { recipient: lead, messageId: 'material-to-lead' } }]);
    result(send('material-to-withdraw'));
    result(command('conversation.setMembers', wire('conversation.setMembers', 'remove', {
      conversationId, members: [reviewerAuthor, boss],
    }, world, 1), boss, true));
    const answer = wire('inbox.reply', 'answer-removed', { itemId: 'material-to-lead', kind: 'answer', messageId: 'answer-removed',
      causeKind: 'message', causeId: 'material-to-lead', body: '校样已补好' }, world, 1);
    expect(result(command('inbox.reply', answer, leadAuthor))).toMatchObject({ resolution: 'answered',
      responses: [{ mail: { role: editor, conversationId, messageId: 'answer-removed' } }] });
    const withdraw = wire('inbox.withdraw', 'withdraw-removed', { itemId: 'material-to-withdraw', messageId: 'withdraw-removed',
      causeKind: 'message', causeId: 'material-to-withdraw', reason: '已有校样' }, world, 1);
    expect(result(command('inbox.withdraw', withdraw, editorAuthor))).toMatchObject({ resolution: 'withdrawn',
      responses: [{ mail: { role: lead, conversationId, messageId: 'withdraw-removed' } }] });
    expect(stored('conversations.membership')).toMatchObject([{ id: conversationId, version: 2,
      value: { members: [reviewerAuthor, boss] } }]);
    for (const [messageId, recipient] of [['answer-removed', editor], ['withdraw-removed', lead]] as const) {
      expect(stored('conversations.message').find(row => row.id === messageId)?.value)
        .toMatchObject({ conversationId, memberVersion: 1, recipients: [recipient] });
      expect(stored('wakeups.mail').find(row => row.id === recipient.roleId)?.value).toMatchObject({ messageId });
    }
  }));

const ask = (from: typeof editor, itemId: string) => wire('inbox.ask', itemId, { itemId, conversationId: 'owner/' + from.roleId,
  messageId: itemId, recipient: boss, body: '要你定一下' }, from);
const notified = (stored: (domain: string) => { value: Record<string, unknown> }[]) =>
  stored('notifications.intent').map(row => row.value.itemId);

it('notifies the owner of a question from the start, without sound', () =>
  withInbox(({ command, stored, views }) => {
    const status = views(boss, read => read.notificationStatus());
    expect(status).toMatchObject({ version: 0, settings: { enabled: true, sound: false,
      events: { ownerAction: true, done: false, problems: true, system: false }, mutedRoles: [] } });
    expect(validate({ ...wire('notifications.configure', 'check', status.settings) })).toBe(true);
    result(command('inbox.ask', ask(editor, 'first'), editorAuthor));
    expect(notified(stored)).toEqual(['first']);
  }));

it('keeps a muted role and a turned-off event out of notifications but not out of the inbox', () =>
  withInbox(({ command, stored, views }) => {
    result(command('notifications.configure', wire('notifications.configure', 'mute', { enabled: true, sound: false, mutedRoles: [editor.roleId] }), boss));
    result(command('inbox.ask', ask(editor, 'muted'), editorAuthor));
    result(command('inbox.ask', ask(lead, 'heard'), leadAuthor));
    expect(notified(stored)).toEqual(['heard']);
    expect(views(boss, read => read.list().map(item => item.itemId)).sort()).toEqual(['heard', 'muted']);
    const intent = stored('notifications.intent')[0]!.value as NotificationIntent;
    expect(views(boss, read => read.notification(intent))).toMatchObject({ item: { itemId: 'heard' } });
    // Leaving mutedRoles out keeps the muted role.
    const off = result(command('notifications.configure', wire('notifications.configure', 'quiet', { enabled: true, sound: false,
      events: { ownerAction: false, done: false, problems: true, system: false } }), boss));
    expect(off).toMatchObject({ version: 2, settings: { events: { ownerAction: false }, mutedRoles: [editor.roleId] } });
    expect(views(boss, read => read.notification(intent))).toBeUndefined();
    result(command('inbox.ask', ask(lead, 'later'), leadAuthor));
    expect(notified(stored)).toEqual(['heard']);
    expect(views(boss, read => read.list().map(item => item.itemId)).sort()).toEqual(['heard', 'later', 'muted']);
  }));

it('reads notification settings saved before events and muted roles existed with their defaults', () =>
  withInbox(({ tx, views, command }) => {
    tx(tx => tx.apply({ rows: [change('notifications.settings', world.worldId, { enabled: true, sound: true })] }));
    expect(views(boss, read => read.notificationStatus())).toMatchObject({ version: 1, settings: { enabled: true, sound: true,
      events: { ownerAction: true, done: false, problems: true, system: false }, mutedRoles: [] } });
    // The same values in the old shape change nothing.
    expect(result(command('notifications.configure', wire('notifications.configure', 'same', { enabled: true, sound: true }), boss)))
      .toMatchObject({ version: 1 });
  }));
