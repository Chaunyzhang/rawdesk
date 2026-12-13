import { letterCompletion } from '../../src/runtime/final-collection.js';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { Message, MessageAuthor, RoleAddress } from '@rawdesk/contracts/base';
import { membershipRef, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { canReadMailSource, readBlindReply, readGroupDeliveryStatus, readGroupMailbox, readMailOriginal, subscribeGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import { originalId, originalRecord } from '@rawdesk/memory/originals';
import { relationId } from '@rawdesk/memory/relations';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { ingestInterventionReport, interventionMailHandler } from '../../src/execution/intervene.js';
import { available, deliveryRef, nextMailSelection, put } from '../../src/execution/wake.js';
import { mailEvidence } from '../../src/memory/mail-evidence.js';
import { mailHandlers } from '../../src/server.js';
import { messageSource } from '../../src/execution/message-source.js';
import { collectControlEvent } from '../../src/execution/round-activity.js';
import { business, ceo, world, editor, fixture, host, owner, repo, shop, studio } from '../support/world.js';

const reviewer = { ...world, roleId: 'reviewer' };
const artist = { ...world, roleId: 'artist' };
const author = (role: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: role.roleId });
const viewer = (role: RoleAddress) => ({ author: author(role) });
const asCaller = (role: RoleAddress): AuthenticatedCaller => ({ ...owner, principal: 'role', subjectId: role.roleId });
const boss = { author: { ...world, kind: 'owner', subjectId: 'owner' } as const, trustedOwner: true };
const phase = 'panel';
const blindAnswer = { conversationId: phase, kind: 'blindReply', replyId: 'answer', body: 'private answer' };

function groupFixture() {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.write(tx => f.configure(tx, reviewer, business('a'), '审稿', 1));
  const handlers = groupHandlers({ readBlindReply: (...args) => readBlindReply(f.db, ...args),
    trustedOwner: caller => caller === owner, now: () => 1234 });
  function command(method: keyof typeof handlers, id: string, params: Record<string, unknown>, caller: AuthenticatedCaller = owner,
    expectedVersion?: number) {
    return execute(f.writer, { method, commandId: id, protocolMajor: 1, target: world, params,
      ...(expectedVersion !== undefined && { expectedVersion }) }, caller, handlers[method]);
  }
  const postGroup = (id: string, mentions: RoleAddress[] = []) => command('conversation.send', id,
    { kind: 'post', body: id, conversationId: phase, messageId: id, mentions }, asCaller(reviewer));
  const read = (role: RoleAddress, who: ConversationViewer = viewer(role), conversationId = phase) =>
    readGroupMailbox(f.db, who, { role, conversationId });
  const sub = (role: RoleAddress, afterSequence: number, who: ConversationViewer = viewer(role), conversationId = phase) =>
    subscribeGroupMailbox(f.db, who, { role, conversationId, after: { commitSequence: afterSequence, atCommitEnd: true } });
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id }));
  return { ...f, command, postGroup, read, sub, row };
}

function openBlind(f: ReturnType<typeof groupFixture>, members = [editor, reviewer, ceo]) {
  expect(f.command('conversation.open', 'blind', { conversationId: phase, members: members.map(author), collector: author(reviewer) }))
    .toMatchObject({ status: 'applied' });
}

function sendLegacy(f: ReturnType<typeof groupFixture>, conversationId: string, id: string, caller: AuthenticatedCaller = owner) {
  const send = interventionMailHandler(mailHandlers(world)('conversation.send'));
  return execute(f.writer, { method: 'conversation.send', target: world, protocolMajor: 1, commandId: id,
    params: { conversationId, workspace: studio, body: id, messageId: id, recipients: [editor] } }, caller, send);
}

function terminal(f: ReturnType<typeof groupFixture>, frame: ReturnType<ReturnType<typeof fixture>['open']>['frame']) {
  const round = frame.permit.binding.round;
  const header = { ...frame.header, requestId: 'terminal/' + round.attemptId };
  const sourceRef = 'final/' + round.attemptId;
  f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...header }, frame.tree, {
    kind: 'driver.terminal', header, target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
    state: 'completed', sourceRef, finalText: '完成',
  }, 4567));
  return JSON.stringify([round.attemptId, 'reply', sourceRef, null]);
}

it('freezes each post’s recipients and reads an unmentioned group post once on another conversation’s wake', () => {
  const f = groupFixture();
  const send = (messageId: string, mentions: RoleAddress[] = []) => {
    const receipt = f.postGroup(messageId, mentions);
    expect(receipt).toMatchObject({ status: 'received' });
    return receipt;
  };
  expect(f.command('conversation.open', 'open', { conversationId: phase, members: [reviewer, ceo].map(author) })).toMatchObject({ status: 'applied' });
  send('before-join');
  expect(f.command('conversation.setMembers', 'join', { conversationId: phase, members: [reviewer, editor, ceo].map(author) }, owner, 1))
    .toMatchObject({ result: { memberVersion: 2 } });
  const post = send('while-member', [ceo]);
  expect(f.postGroup('while-member', [ceo])).toEqual(post);
  expect(f.command('conversation.setMembers', 'leave', { conversationId: phase, members: [reviewer, ceo].map(author) }, owner, 2))
    .toMatchObject({ result: { memberVersion: 3 } });
  send('after-leave');
  expect(f.read(editor).entries.filter(e => e.kind === 'message').map(mail => mail.value.messageId)).toEqual(['while-member']);
  expect(f.row('conversations.membershipVersion', membershipVersionRef(phase, 2).id)?.value.members).toContainEqual(author(editor));
  expect(f.row('wakeups.mail', editor.roleId)).toBeUndefined();
  expect(f.row('wakeups.mail', ceo.roleId)?.value.messageId).toBe('while-member');
  expect(f.write(tx => nextMailSelection(f.db, tx, editor))).toBeUndefined();
  expect(f.post(business('a'), 'different-root', repo, editor).status).toBe('received');
  const separate = f.open(editor, business('a'), repo);
  expect(separate.intent.messageIds).toEqual(['different-root']);
  f.accept(separate.frame);
  f.finish(separate.frame);
  expect(f.post(business('a'), 'wake', studio, editor).status).toBe('received');
  const first = f.open(editor, business('a'), studio);
  expect(first.intent).toMatchObject({ conversationId: 'desk/editor', causeId: 'wake', messageIds: ['while-member', 'wake'] });
  expect(first.frame.inputs.map(input => 'messageId' in input ? { id: input.messageId, conversation: input.conversationId } : null)).toEqual([
    { id: 'while-member', conversation: phase }, { id: 'wake', conversation: 'desk/editor' },
  ]);
  f.accept(first.frame);
  const final = terminal(f, first.frame);
  // #18 keeps the origin cause while routing the report to the owner.
  expect(f.row('execution.finalEvidence', final)?.value).toMatchObject({ conversationId: 'owner/editor', causeId: 'wake' });
  expect(f.read(editor).entries.filter(e => e.kind === 'message').map(mail => mail.value.messageId)).toEqual(['while-member']);
  expect(f.post(business('a'), 'next', studio, editor).status).toBe('received');
  expect(f.open(editor, business('a'), studio).intent.messageIds).toEqual(['next']);
  expect(f.row('memory.original', originalId({ holder: host, sourceId: 'while-member' }))?.value)
    .toMatchObject({ role: reviewer, occurredAtMs: 1234, sourceId: 'while-member', body: 'while-member',
      scope: 'node', worldId: world.worldId, scopeId: 'a' });
});

it('lists delivery 5 only while it is pending and skips consumed deliveries 4 and 6', () => {
  const f = groupFixture();
  f.write(tx => put(tx, { domain: 'proof', id: 'start' }, {}));
  expect(f.db.prepare('SELECT commit_sequence FROM world_state').get()?.commit_sequence).toBe(3);
  // Seed the three delivery facts in three successive world transactions.
  for (const id of ['4', '5', '6']) {
    f.write(tx => {
      const prior = tx.readRow(membershipRef('owner/editor'));
      const sent = sendMessage({ method: 'conversation.send', protocolMajor: 1, target: world, commandId: id,
        params: { conversationId: 'owner/editor', body: id, messageId: id, recipients: [editor], workspace: studio } },
      { sender: boss.author, workspace: studio, commitSequence: tx.commitSequence, hasRole: () => true,
        ...(prior && { membership: { version: prior.version, value: prior.value as ConversationMembership } }) });
      tx.apply(id === '5' ? { ...sent.changes, rows: sent.changes.rows.filter(row => row.ref.domain !== 'conversations.delivery') } : sent.changes);
      if (id !== '5') put(tx, deliveryRef(id, editor.roleId), { ...sent.result.deliveries[0]!, status: 'consumed' });
    });
  }
  expect(available(f.db, editor)).toEqual([]);
  expect(available(f.db, ceo)).toEqual([]);
  f.write(tx => {
    const mail = tx.readRow({ domain: 'conversations.message', id: '5' })!.value as Message;
    put(tx, deliveryRef('5', editor.roleId), { messageId: '5', recipient: editor, status: 'pending',
      commitSequence: mail.commitSequence, memberVersion: mail.memberVersion });
  });
  expect(available(f.db, editor).map(m => m.messageId)).toEqual(['5']);
  f.write(tx => {
    const ref = deliveryRef('5', editor.roleId);
    put(tx, ref, { ...tx.readRow(ref)!.value, status: 'consumed' });
  });
  expect(available(f.db, editor)).toEqual([]);
});

it('uses the actual viewer for blind text, evidence, counts and subscription windows, and publishes once per selected role', () => {
  const f = groupFixture();
  openBlind(f);
  const record = originalRecord({ holder: host, sourceId: 'private-action', author: author(editor), role: editor,
    ...business('a'), kind: 'action', body: 'private action', commandId: 'output', occurredAtMs: 42 });
  const { holder, sourceId, recordId } = record;
  const source = { holder, sourceId, recordId };
  f.write(tx => put(tx, { domain: 'memory.original', id: recordId }, record));
  const before = f.read(ceo).position.watermark;
  const blind = { ...blindAnswer, sourceRefs: [{ holder, sourceId }] };
  expect(f.command('conversation.send', 'file-as-other', blind, asCaller(ceo)))
    .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.sourceRefs' } });
  const filed = f.command('conversation.send', 'file', blind, asCaller(editor));
  expect(filed.status).toBe('received');
  expect(f.command('conversation.send', 'file', blind, asCaller(editor))).toEqual(filed);
  expect(f.command('conversation.send', 'file-again', blind, asCaller(editor))).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  for (const allowed of [viewer(editor), viewer(reviewer), boss]) {
    expect(readBlindReply(f.db, allowed, phase, blind.replyId)?.body).toBe(blind.body);
    expect(f.sub(editor, before, allowed).entries.filter(e => e.kind === 'blindReply')).toHaveLength(1);
    expect(canReadMailSource(f.db, allowed, source)).toBe(true);
    expect(readMailOriginal(f.db, allowed, source.recordId)?.body).toBe('private action');
  }
  for (const denied of [viewer(ceo), { ...boss, trustedOwner: false }]) {
    expect(readBlindReply(f.db, denied, phase, blind.replyId)).toBeUndefined();
    expect(readMailOriginal(f.db, denied, source.recordId)).toBeUndefined();
    expect(f.read(editor, denied).entries.filter(e => e.kind === 'blindReply')).toHaveLength(0);
    expect(f.sub(editor, before, denied).entries.filter(e => e.kind === 'blindReply')).toHaveLength(0);
    expect(canReadMailSource(f.db, denied, { ...source, sourceId: 'read-by-record' })).toBe(false);
    expect(canReadMailSource(f.db, denied, { holder: host, sourceId: source.sourceId })).toBe(false);
  }
  expect(f.db.prepare('SELECT event_json FROM events').all()).toEqual([]);
  expect(f.row('conversations.message', 'answer')).toBeUndefined();
  const reveal = { conversationId: phase, kind: 'reveal', replyId: blind.replyId, messageId: 'revealed', recipients: [ceo], memberVersion: 1 };
  expect(f.command('conversation.send', 'author-reveal', reveal, asCaller(editor))).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  const revealed = f.command('conversation.send', 'reveal', reveal, asCaller(reviewer));
  expect(revealed).toMatchObject({ status: 'applied', result: { deliveries: [{ mail: { role: ceo, messageId: 'revealed' } }] } });
  expect(f.command('conversation.send', 'reveal-again', { ...reveal, messageId: 'new' }, asCaller(reviewer)))
    .toMatchObject({ result: 'result' in revealed && revealed.result });
  expect(f.sub(ceo, before).entries.filter(e => e.kind === 'message').map(mail => mail.value.body)).toEqual([blind.body]);
  expect(f.sub(ceo, before).entries.filter(e => e.kind === 'blindReply')).toEqual([]);
  expect(f.sub(ceo, before, { ...boss, trustedOwner: false }).entries).toEqual([]);
  expect(f.row('conversations.message', 'new')).toBeUndefined();
  expect(f.row('wakeups.mail', ceo.roleId)).toBeUndefined();
});

// #18: two-role and group rounds publish their reports only in the author's owner chat.
it('keeps terminal reports out of both delivery lookups and subsequent wakes', () => {
  const f = groupFixture();
  const conversationId = 'two-roles';
  const receipt = sendLegacy(f, conversationId, 'start', asCaller(reviewer));
  expect(receipt.status).toBe('received');
  const first = f.open(editor, business('a'), studio);
  f.accept(first.frame);
  const id = terminal(f, first.frame);
  expect(f.row('wakeups.mail', reviewer.roleId)).toBeUndefined();
  expect(f.read(editor, boss, 'owner/editor').entries.filter(e => e.kind === 'roundReply').map(e => e.value))
    .toMatchObject([{ sourceId: id, body: '完成' }]);
  const byCommand = readGroupDeliveryStatus(f.db, viewer(reviewer), reviewer, { commandId: 'start' });
  const byConversation = readGroupDeliveryStatus(f.db, viewer(reviewer), reviewer, { conversationId: first.intent.conversationId });
  expect(byCommand.messages).toEqual(byConversation.messages);
  expect(byCommand.messages).toEqual([]);
  expect(f.post(business('a'), 'trigger', studio, reviewer).status).toBe('received');
  const next = f.open(reviewer, business('a'), studio);
  expect(next.intent).toMatchObject({ conversationId: 'desk/reviewer', causeId: 'trigger', messageIds: ['trigger'] });
  f.accept(next.frame);
  expect(available(f.db, reviewer)).toEqual([]);
});


// #18: changing group members cannot redirect the reporting role's reply.
it('keeps only explicit posts in the group after membership changes', () => {
  const f = groupFixture();
  f.command('conversation.open', 'open', { conversationId: phase, members: [editor, reviewer, ceo].map(author) });
  f.write(tx => f.configure(tx, artist, business('a'), '美术', 1));
  expect(f.command('conversation.send', 'outsider', { kind: 'post', conversationId: phase,
    messageId: 'outsider', body: 'hello' }, asCaller(artist))).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  f.postGroup('group-wake', [editor]);
  const { frame } = f.open(editor, business('a'), studio);
  f.accept(frame);
  f.command('conversation.setMembers', 'leave', { conversationId: phase, members: [editor, reviewer].map(author) }, owner, 1);
  const id = terminal(f, frame);
  expect(f.read(editor, boss, 'owner/editor').entries.filter(e => e.kind === 'roundReply').map(e => e.value))
    .toMatchObject([{ sourceId: id, body: '完成' }]);
  for (const recipient of [reviewer, ceo]) {
    expect(f.read(recipient).entries.filter(e => e.kind === 'message').map(mail => mail.value.messageId)).toEqual(['group-wake']);
    expect(f.row('wakeups.mail', recipient.roleId)).toBeUndefined();
    expect(available(f.db, recipient).some(mail => mail.messageId === id)).toBe(false);
  }
});

it('keeps the collector’s read, delivery status and original access after revealing only to another role', () => {
  const f = groupFixture();
  f.write(tx => f.configure(tx, artist, business('a'), '美术', 1));
  openBlind(f, [editor, reviewer, ceo, artist]);
  expect(f.command('conversation.send', 'file', blindAnswer, asCaller(editor)).status).toBe('received');
  const after = f.read(ceo).position.watermark;
  const reveal = { conversationId: phase, kind: 'reveal', replyId: 'answer', messageId: 'shown', recipients: [ceo], memberVersion: 1 };
  expect(f.command('conversation.send', 'publish', reveal, asCaller(reviewer)).status).toBe('applied');

  const shownEntry = f.read(ceo).entries.find(e => e.kind === 'message')!;
  const shown = shownEntry.value as unknown as Message;
  const record = f.row('memory.original', originalId({ holder: host, sourceId: shown.messageId }))!.value as OriginalRecord;
  expect(record).toMatchObject({ sourceId: shown.messageId, body: shown.body, conversationId: phase });
  expect(f.read(ceo, viewer(ceo)).entries.filter(e => e.kind === 'message').map(e => e.value)).toEqual([shown]);
  expect(f.sub(ceo, after, viewer(ceo)).entries.filter(e => e.kind === 'message').map(e => e.value)).toEqual([shown]);
  for (const who of [viewer(reviewer), viewer(editor), boss]) {
    expect(f.read(ceo, who).entries).toEqual([expect.objectContaining({
      kind: 'blindReply',
      mailState: 'inFlight',
      value: expect.objectContaining({ replyId: 'answer', body: blindAnswer.body }),
      deliveries: [expect.objectContaining({ messageId: 'shown', recipient: ceo, status: 'pending' })],
    })]);
    expect(f.sub(ceo, after, who).entries).toEqual([expect.objectContaining({
      kind: 'blindReply',
      mailState: 'inFlight',
      value: expect.objectContaining({ replyId: 'answer', body: blindAnswer.body }),
    })]);
  }
  for (const who of [viewer(reviewer), viewer(editor), viewer(ceo), boss]) {
    const byCommand = readGroupDeliveryStatus(f.db, who, ceo, { commandId: 'publish' });
    expect(byCommand.messages).toMatchObject([{ state: 'nextRound', message: { messageId: 'shown', role: ceo } }]);
    expect(readGroupDeliveryStatus(f.db, who, ceo, { conversationId: phase }).messages).toEqual(byCommand.messages);
    expect(canReadMailSource(f.db, who, record)).toBe(true);
    expect(readMailOriginal(f.db, who, record.recordId)?.body).toBe(blindAnswer.body);
  }
  for (const who of [viewer(artist), { ...boss, trustedOwner: false }]) {
    expect(f.sub(ceo, after, who).entries).toEqual([]);
    expect(readGroupDeliveryStatus(f.db, who, ceo, { commandId: 'publish' }).messages).toEqual([]);
    expect(readMailOriginal(f.db, who, record.recordId)).toBeUndefined();
  }
});

it('keeps the cause’s record ID in the reply reference and leaves the new message’s record ID unset', () => {
  const f = groupFixture();
  expect(f.command('conversation.open', 'open', { conversationId: phase, members: [editor, reviewer].map(author) }).status).toBe('applied');
  expect(f.postGroup('cause').status).toBe('received');
  const origin = f.row('memory.original', originalId({ holder: host, sourceId: 'cause' }))!.value as OriginalRecord;
  const params = { kind: 'post', conversationId: phase, messageId: 'response', body: 'reply',
    causeKind: 'message', causeId: origin.sourceId, recordId: origin.recordId };
  expect(f.command('conversation.send', 'reply', params, asCaller(editor)).status).toBe('received');
  const message = f.row('conversations.message', 'response')!.value as Message;
  expect(message).toMatchObject({ causeKind: 'message', causeId: 'cause' });
  expect(message).not.toHaveProperty('recordId');
  const replyTo = { holder: host, sourceId: origin.sourceId, recordId: origin.recordId };
  const replyRecordId = originalId({ holder: host, sourceId: 'response' });
  expect(f.row('memory.relation', relationId({ fromRecordId: replyRecordId, kind: 'reply', toRecordId: origin.recordId }))?.value)
    .toMatchObject({ fromRecordId: replyRecordId, kind: 'reply', toRecordId: origin.recordId });
  expect(mailEvidence(f.db, world.worldId)('response', message.commitSequence).replyTo).toEqual(replyTo);
});

it('shows the origin copy of an open assignment without inventing a next-round delivery', () => {
  const f = groupFixture();
  const conversationId = 'offers';
  const result = execute(f.writer, { method: 'assignments.dispatch', target: ceo, protocolMajor: 1, commandId: 'open-offer',
    params: { ...business('a'), conversationId, messageId: 'open-offer', body: 'Available work', workspace: studio } },
  owner, f.assignments['assignments.dispatch']);
  expect(result.status).toBe('applied');
  expect(f.read(ceo, boss, conversationId).entries.filter(e => e.kind === 'message').map(e => e.value)).toMatchObject([{ messageId: 'open-offer' }]);
  expect(f.row('conversations.delivery', deliveryRef('open-offer', ceo.roleId).id)?.value.status).toBe('pending');
  for (const lookup of [{ commandId: 'open-offer' }, { conversationId }]) {
    expect(readGroupDeliveryStatus(f.db, boss, ceo, lookup).messages).toEqual([]);
  }
  expect(available(f.db, ceo)).toEqual([]);
});

it('uses the author’s scope for a reveal executed from a collector’s different business session', () => {
  const f = groupFixture();
  f.write(tx => {
    f.configure(tx, reviewer, business('b'), '审稿', 1);
    f.configure(tx, artist, business('a'), '美术', 1);
  });
  openBlind(f, [editor, reviewer, artist]);
  const caller = sessionCaller({ ...business('b'), role: reviewer, tokenDigest: 'a'.repeat(64), revoked: false,
    sessionId: 'review-session', occupancyGeneration: 1, execution: host, tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 } });
  expect(f.command('conversation.open', 'control-group', { conversationId: 'session-group', members: [ceo, reviewer].map(author) }).status).toBe('applied');
  expect(f.command('conversation.send', 'from-session', { kind: 'post', conversationId: 'session-group',
    messageId: 'from-session', body: 'Collector’s own post' }, caller).status).toBe('received');
  expect(f.row('conversations.message', 'from-session')?.value).toMatchObject({ scope: 'node', worldId: world.worldId, scopeId: 'b', workspace: shop });

  expect(f.command('conversation.send', 'file', blindAnswer, asCaller(editor)).status).toBe('received');
  const reveal = { conversationId: phase, kind: 'reveal', replyId: 'answer', messageId: 'shown', recipients: [artist], memberVersion: 1 };
  expect(f.command('conversation.send', 'publish', reveal, caller).status).toBe('applied');
  expect(f.row('conversations.message', 'shown')?.value).toMatchObject({ sender: author(editor), scope: 'node', worldId: world.worldId, scopeId: 'a', workspace: studio });
  expect(f.row('memory.original', originalId({ holder: host, sourceId: 'shown' }))?.value)
    .toMatchObject({ role: editor, scope: 'node', worldId: world.worldId, scopeId: 'a' });
  expect(f.post(business('a'), 'wake', studio, artist).status).toBe('received');
  const wake = f.open(artist, business('a'), studio);
  expect(wake.intent.messageIds).toEqual(['shown', 'wake']);
  f.accept(wake.frame);
  expect(['shown', 'wake'].map(id => f.row('conversations.delivery', JSON.stringify([id, artist.roleId]))?.value.status))
    .toEqual(['consumed', 'consumed']);
});

it('keeps private replies out of unrelated and later-added role mailboxes, including incremental reads by the trusted owner', () => {
  const f = groupFixture();
  f.write(tx => f.configure(tx, artist, business('a'), '美术', 1));
  openBlind(f);
  const before = f.read(editor).position.watermark;
  expect(f.command('conversation.send', 'file', blindAnswer, asCaller(editor)).status).toBe('received');
  expect(f.command('conversation.setMembers', 'change', { conversationId: phase, members: [artist, editor, reviewer].map(author) }, owner, 1))
    .toMatchObject({ result: { memberVersion: 2 } });
  for (const afterSequence of [0, before]) {
    const readFor = (who: ConversationViewer, role: RoleAddress) => afterSequence > 0
      ? subscribeGroupMailbox(f.db, who, { role, after: { commitSequence: afterSequence, atCommitEnd: true } })
      : readGroupMailbox(f.db, who, { role });
    for (const who of [boss, viewer(editor), viewer(reviewer)]) {
      expect(readFor(who, artist).entries.filter(e => e.kind === 'blindReply')).toEqual([]);
    }
    for (const role of [editor, reviewer, ceo]) {
      expect(readFor(boss, role).entries.filter(e => e.kind === 'blindReply').map(e => e.value))
        .toMatchObject([{ replyId: 'answer', body: blindAnswer.body, memberVersion: 1 }]);
    }
    expect(readFor({ ...boss, trustedOwner: false }, editor).entries.filter(e => e.kind === 'blindReply')).toEqual([]);
  }
});

it('uses the original terminal source time and retains the recorded reply target', () => {
  const f = groupFixture();
  expect(sendLegacy(f, 'two-roles', 'start', asCaller(reviewer)).status).toBe('received');
  const first = f.open(editor, business('a'), studio);
  f.accept(first.frame);
  const id = terminal(f, first.frame);
  // #18: the immutable reply records the driver time and triggering source directly.
  expect(f.row('execution.finalEvidence', id)?.value).toMatchObject({ occurredAtMs: 4567, round: first.round,
    settingsVersion: first.frame.permit.binding.settingsVersion, causeId: 'start', conversationId: 'owner/editor',
    replyTo: { holder: host, sourceId: 'start' } });
});

it('compares expectedVersion with current group membership for both posts and blind replies', () => {
  const f = groupFixture();
  openBlind(f);
  const post = { kind: 'post', conversationId: phase, messageId: 'note', body: 'note' };
  for (const [params, success] of [[post, 'received'], [blindAnswer, 'received']] as const) {
    const commandId = 'versioned/' + params.kind;
    expect(f.command('conversation.send', commandId + '/stale', params, asCaller(editor), 0))
      .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'expectedVersion' } });
    expect(f.command('conversation.send', commandId, params, asCaller(editor), 1)).toMatchObject({ status: success });
  }
});

// #18: no historical or current membership is needed to address the report.
it('keeps the reply with the author when the trigger membership snapshot is absent', () => {
  const f = groupFixture();
  expect(sendLegacy(f, phase, 'before-migration').status).toBe('received');
  const { frame, intent } = f.open(editor, business('a'), studio);
  f.accept(frame);
  expect(f.command('conversation.setMembers', 'change', { conversationId: phase, members: [editor, reviewer].map(author) }, owner, 1))
    .toMatchObject({ result: { memberVersion: 2 } });
  const old = membershipVersionRef(intent.conversationId, 1);
  f.db.prepare('DELETE FROM current_rows WHERE domain=? AND id=?').run(old.domain, old.id);
  const id = terminal(f, frame);
  expect(f.row('execution.finalEvidence', id)?.value).toMatchObject({ conversationId: 'owner/editor', causeId: 'before-migration' });
  expect(f.row('conversations.delivery', deliveryRef(id, reviewer.roleId).id)).toBeUndefined();
});

it('reuses the existing reveal delivery and publishes only to the new recipient on an overlapping reveal', () => {
  const f = groupFixture();
  f.write(tx => f.configure(tx, artist, business('a'), '美术', 1));
  openBlind(f, [editor, reviewer, ceo, artist]);
  expect(f.command('conversation.send', 'file', blindAnswer, asCaller(editor)).status).toBe('received');
  const reveal = { conversationId: phase, kind: 'reveal', replyId: 'answer', messageId: 'first', recipients: [ceo], memberVersion: 1 };
  expect(f.command('conversation.send', 'publish', reveal, asCaller(reviewer)).status).toBe('applied');
  const overlap = { ...reveal, messageId: 'second', recipients: [ceo, artist] };
  const receipt = f.command('conversation.send', 'overlap', overlap, asCaller(reviewer));
  expect(receipt).toMatchObject({ status: 'applied', result: { deliveries: [
    { mail: { messageId: 'first', role: ceo }, receipt: { commandId: 'publish' } },
    { mail: { messageId: 'second', role: artist }, receipt: { commandId: 'overlap' } },
  ] } });
  expect(f.command('conversation.send', 'overlap', overlap, asCaller(reviewer))).toEqual(receipt);
  expect(f.read(ceo).entries.filter(e => e.kind === 'message').map(mail => mail.value.messageId)).toEqual(['first']);
  const artistSnap = f.read(artist);
  expect(artistSnap.entries.filter(e => e.kind === 'message').map(mail => mail.value.messageId)).toEqual(['second']);
  expect(artistSnap.entries.find(e => e.kind === 'message' && e.value.messageId === 'second')?.deliveries)
    .toMatchObject([{ messageId: 'second', recipient: artist }]);
});

// #18: role-to-role sends cannot expand an owner conversation.
it('keeps owner and direct memberships and receipts independent', () => {
  const f = groupFixture();
  const conversationId = 'owner/editor';
  const direct = sendLegacy(f, conversationId, 'first');
  expect(direct).toMatchObject({ status: 'received', result: { deliveries: [{ messageId: 'first', recipient: editor, memberVersion: 1 }] } });
  const second = sendLegacy(f, conversationId, 'second', asCaller(reviewer));
  expect(second).toMatchObject({ status: 'received', result: { deliveries: [{ messageId: 'second', recipient: editor, memberVersion: 1 }] } });
  // Group creation or conversion cannot reuse these engine-owned addresses.
  expect(f.command('conversation.open', 'collision', { conversationId: 'owner/reviewer', members: [editor, reviewer].map(author) }))
    .toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  expect(f.command('conversation.setMembers', 'convert', { conversationId: 'direct/["editor","reviewer"]', members: [editor, reviewer].map(author) }, owner, 1))
    .toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  const read = f.read(editor, boss, conversationId);
  const firstEntry = read.entries.find(e => e.kind === 'message');
  expect(firstEntry?.value.memberVersion).toBe(1);
  expect(firstEntry?.deliveries?.map(delivery => delivery.messageId)).toEqual(['first']);
  const membership = f.row('conversations.membership', conversationId);
  expect(membership?.value).toEqual({ members: [boss.author, author(editor)] });
});

it('records messageId and recordId without copying mail body in collectControlEvent, surviving message deletion', () => {
  const f = groupFixture();
  expect(f.command('conversation.open', 'open-ctrl', { conversationId: phase, members: [editor, reviewer].map(author) }).status).toBe('applied');
  expect(f.command('conversation.send', 'post-ctrl', {
    kind: 'post', conversationId: phase, messageId: 'ctrl-mail-1', body: 'SECRET_MAIL_BODY_DO_NOT_COPY', mentions: [editor],
  }, asCaller(reviewer)).status).toBe('received');
  const { round, frame } = f.open(editor, business('a'), studio);
  f.accept(frame);
  f.write(tx => {
    collectControlEvent(f.db, tx, {
      eventId: 'ctrl-evt-live', kind: 'conversations.roundDelivery', target: editor,
      commandId: 'cmd-ctrl-1', causeId: 'ctrl-mail-1',
      data: { round, messageId: 'ctrl-mail-1' },
    }, owner, 7777);
  });
  const liveEv = f.row('execution.finalEvidence', 'ctrl-evt-live')?.value as { body: string };
  expect(JSON.stringify(liveEv)).not.toContain('SECRET_MAIL_BODY_DO_NOT_COPY');
  expect(JSON.parse(liveEv.body)).toMatchObject({
    messageId: 'ctrl-mail-1',
    recordId: originalId({ holder: host, sourceId: 'ctrl-mail-1' }),
  });

  // Deleting conversations.message still resolves via memory_message_map!
  f.db.exec("DELETE FROM current_rows WHERE domain='conversations.message' AND id='ctrl-mail-1'");
  f.write(tx => {
    collectControlEvent(f.db, tx, {
      eventId: 'ctrl-evt-del', kind: 'conversations.roundDelivery', target: editor,
      commandId: 'cmd-ctrl-2', causeId: 'ctrl-mail-1',
      data: { round, messageId: 'ctrl-mail-1' },
    }, owner, 7778);
  });
  const delEv = JSON.parse(String((f.row('execution.finalEvidence', 'ctrl-evt-del')?.value as { body: string }).body));
  expect(delEv).toMatchObject({
    messageId: 'ctrl-mail-1',
    recordId: originalId({ holder: host, sourceId: 'ctrl-mail-1' }),
  });

  // Same-transaction dispatch/delivery collectControlEvent (before publishStagedMemory) resolves canonical assignment/delivery IDs,
  // and deleted foreign mail preserves authentic remote sender address rather than forging tx.world.
  const dispMsgId = 'ctrl-disp-msg';
  const dispAssignId = 'ctrl-assign-1';
  const delivMsgId = 'ctrl-deliv-msg';
  const delivId = 'ctrl-deliv-1';
  f.write(tx => {
    tx.apply({
      rows: [
        {
          ref: { domain: 'assignments.assignment', id: dispAssignId }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              assignmentId: dispAssignId, scope: 'world', worldId: world.worldId, workspace: studio,
              dispatchCommandId: 'cmd-cdisp', offeredTo: editor, origin: { role: ceo, conversationId: 'offers', messageId: dispMsgId },
            },
          },
        },
        {
          ref: { domain: 'conversations.message', id: dispMsgId }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              conversationId: 'offers', messageId: dispMsgId, commandId: 'cmd-cdisp', body: 'dispatch work',
              scope: 'world', worldId: world.worldId, workspace: studio, sender: author(ceo), recipients: [editor],
              memberVersion: 1, causeKind: 'assignment', causeId: dispAssignId, commitSequence: tx.commitSequence,
            },
          },
        },
      ],
    });
    collectControlEvent(f.db, tx, {
      eventId: 'ctrl-evt-disp', kind: 'conversations.roundDelivery', target: editor,
      commandId: 'cmd-ctrl-d1', causeId: dispMsgId, data: { round, messageId: dispMsgId },
    }, owner, 7779);

    tx.apply({
      rows: [
        {
          ref: { domain: 'assignments.delivery', id: delivId }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              deliveryId: delivId, assignmentId: dispAssignId, commandId: 'cmd-cdeliv',
              sender: { role: editor }, initiator: author(editor),
              mail: { role: ceo, conversationId: 'offers', messageId: delivMsgId }, artifacts: [],
            },
          },
        },
        {
          ref: { domain: 'conversations.message', id: delivMsgId }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              conversationId: 'offers', messageId: delivMsgId, commandId: 'cmd-cdeliv', body: 'delivery work',
              scope: 'world', worldId: world.worldId, workspace: studio, sender: author(editor), recipients: [ceo],
              memberVersion: 1, causeKind: 'assignment', causeId: dispAssignId, commitSequence: tx.commitSequence,
            },
          },
        },
      ],
    });
    collectControlEvent(f.db, tx, {
      eventId: 'ctrl-evt-deliv', kind: 'conversations.roundDelivery', target: editor,
      commandId: 'cmd-ctrl-d2', causeId: delivMsgId, data: { round, messageId: delivMsgId },
    }, owner, 7780);
  });
  expect(JSON.parse(String((f.row('execution.finalEvidence', 'ctrl-evt-disp')?.value as { body: string }).body))).toMatchObject({
    messageId: dispMsgId,
    recordId: originalId({ holder: host, sourceId: dispAssignId }),
  });
  expect(JSON.parse(String((f.row('execution.finalEvidence', 'ctrl-evt-deliv')?.value as { body: string }).body))).toMatchObject({
    messageId: delivMsgId,
    recordId: originalId({ holder: host, sourceId: delivId }),
  });

  // Deleted foreign incoming mail retains original foreign sender in control evidence.
  const foreignSender: MessageAuthor = { deviceId: 'remote-dev', instanceId: 'remote-inst', worldId: 'remote-world', kind: 'role', subjectId: 'remote-role' };
  f.write(tx => {
    tx.apply({
      rows: [{
        ref: { domain: 'conversations.message', id: 'ctrl-foreign-msg' }, expectedVersion: 0,
        next: {
          version: 1,
          value: {
            conversationId: phase, messageId: 'ctrl-foreign-msg', commandId: 'cmd-f-in', body: 'remote body',
            scope: 'world', worldId: world.worldId, workspace: studio, sender: foreignSender, recipients: [editor],
            memberVersion: 1, commitSequence: tx.commitSequence,
          },
        },
      }],
    });
  });
  f.db.exec("DELETE FROM current_rows WHERE domain='conversations.message' AND id='ctrl-foreign-msg'");
  f.write(tx => {
    collectControlEvent(f.db, tx, {
      eventId: 'ctrl-evt-foreign', kind: 'conversations.roundDelivery', target: editor,
      commandId: 'cmd-ctrl-f', causeId: 'ctrl-foreign-msg', data: { round, messageId: 'ctrl-foreign-msg' },
    }, owner, 7781);
  });
  const foreignControlEv = f.row('execution.finalEvidence', 'ctrl-evt-foreign')?.value as { author: MessageAuthor; body: string };
  expect(foreignControlEv.author).toEqual(foreignSender);
  expect(JSON.parse(foreignControlEv.body)).toMatchObject({
    messageId: 'ctrl-foreign-msg',
    recordId: originalId({ holder: host, sourceId: 'ctrl-foreign-msg' }),
  });

  // Approval pending rows (even with synthetic category='approval' referencing messageId) never pollute messageSource.
  f.write(tx => {
    tx.apply({
      rows: [{
        ref: { domain: 'conversations.message', id: 'ctrl-msg-src' }, expectedVersion: 0,
        next: {
          version: 1,
          value: {
            conversationId: phase, messageId: 'ctrl-msg-src', commandId: 'cmd-msg-src', body: 'ok source',
            scope: 'world', worldId: world.worldId, workspace: studio, sender: boss.author,
            recipients: [editor], memberVersion: 1, commitSequence: tx.commitSequence,
          },
        },
      }],
    });
  });
  f.db.exec(`INSERT INTO memory_pending_sources (
      pending_id, category, holder_device_id, holder_instance_id, source_id, record_id,
      world_id, scope, conversation_id, message_id, created_commit_sequence, created_ordinal, payload_json, error_message
    ) VALUES (
      '["approval","approval/act-x"]', 'approval', '${host.deviceId}', '${host.instanceId}', 'approval/act-x',
      'rec-act-x', '${world.worldId}', 'world', '${phase}', 'ctrl-msg-src', 99, 0, '{}', 'test'
    )`);
  expect(messageSource(f.db, world, 'ctrl-msg-src')).toEqual({
    holder: { deviceId: host.deviceId, instanceId: host.instanceId },
    sourceId: 'ctrl-msg-src',
  });
});

it('retains the sender’s completion by command and conversation without showing it to unrelated roles', () => {
  const f = groupFixture();
  expect(sendLegacy(f, 'pair', 'sent', asCaller(reviewer)).status).toBe('received');
  const { frame, intent } = f.open(editor, business('a'), studio);
  f.accept(frame);
  f.finish(frame);
  const letters = letterCompletion(f.db, world);
  while (letters.queued()) letters.complete(f.writer, owner);
  for (const lookup of [{ commandId: 'sent' }, { conversationId: intent.conversationId }]) {
    expect(readGroupDeliveryStatus(f.db, viewer(reviewer), reviewer, lookup).processed).toMatchObject([{ messageId: 'sent' }]);
    expect(readGroupDeliveryStatus(f.db, viewer(artist), artist, lookup).processed).toEqual([]);
  }
});
