import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import { issueSessionToken, sessionCaller, tokenRef, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { SessionToken } from '@rawdesk/contracts/work';
import { asMember } from '@rawdesk/conversations/members';
import { originalId } from '@rawdesk/memory/originals';
import { relationId } from '@rawdesk/memory/relations';
import { readRoundActivity } from '../../../src/execution/round-activity.js';
import { execute } from '@rawdesk/command-runtime/execute';
import type { ConversationSnapshot, RoleAddress } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { spawnWorker } from '@rawdesk/organization/workers';
import { canReadMailSource, readBlindReply, readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { ingestInterventionReport, interventionMailHandler } from '../../../src/execution/intervene.js';
import { RoundUpdates } from '../../../src/runtime/round-updates.js';
import { readWorldView } from '../../../src/runtime/world-views.js';
import { available, nextMailSelection, put } from '../../../src/execution/wake.js';
import { mailHandlers } from '../../../src/server.js';
import { business, ceo, editor, fixture, host, owner, studio, world } from '../../stage-2/task-4/fixture.js';

it('#18 keeps the Leader and temporary Worker reports with their owners and wakes only on explicit mail', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const leader = { ...world, roleId: 'leader' };
  const scope = business('a');
  const worker = f.write(tx => {
    f.configure(tx, leader, scope, 'Leader', 1);
    const worker = spawnWorker(tx, leader, { displayName: '临时 Worker', presetRoleKey: 'editor' }, scope);
    tx.apply(worker.changes);
    return worker.result.role;
  });
  const handler = interventionMailHandler(mailHandlers(fileURLToPath(new URL('../../../../../presets', import.meta.url)), world)('conversation.send'));
  const send = (from: RoleAddress, to: RoleAddress, messageId: string, body: string, conversationId?: string) =>
    execute(f.writer, { method: 'conversation.send', target: world, commandId: messageId, protocolMajor: 1,
      params: { messageId, recipients: [to], body, ...(conversationId && { conversationId }) } },
    { ...owner, principal: 'role', subjectId: from.roleId }, handler);
  const chat = (role: RoleAddress, conversationId: string) => readGroupMailbox(f.db,
    { author: { ...world, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, { role, conversationId });
  const open = (role: RoleAddress) => {
    const { frame } = f.open(role, scope, studio);
    f.accept(frame);
    return frame;
  };
  const finish = (frame: ReturnType<typeof open>, finalText: string) => {
    const { round } = frame.permit.binding;
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...frame.header }, frame.tree, {
      kind: 'driver.terminal', header: { ...frame.header, requestId: 'final/' + round.attemptId }, target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
      state: 'completed', sourceRef: 'final', finalText,
    }));
  };
  expect(f.post(scope, 'start', studio, leader).status).toBe('received');
  const first = open(leader);
  const direct = 'direct/' + JSON.stringify([leader.roleId, worker.roleId].sort());
  const dispatch = send(leader, worker, 'request', '请回复你好', 'owner/' + worker.roleId);
  expect.soft(dispatch).toMatchObject({ status: 'received', result: { conversationId: direct } });
  finish(first, '已请小伙伴回复。');
  const run = open(worker);
  expect.soft(run.inputs[0]).toMatchObject({ conversationId: direct });
  // i16: a role-to-role wake still streams the Worker's draft to the owner chat.
  const live = new RoundUpdates(() => {});
  onTestFinished(() => live.close());
  const link = { local: host, peer: host, ...run.header };
  const round = run.permit.binding.round;
  f.write(tx => {
    put(tx, { domain: 'execution.hostCommands', id: run.tree.launchId }, { link, tree: run.tree });
    live.receive(tx, { tree: run.tree, link, attemptId: round.attemptId, report: { kind: 'driver.speechDraft',
      header: run.header, target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
      sequence: 1, segmentId: 'greeting', delta: '你', observedAtMs: 1 } });
  });
  const read = (conversationId: string) => f.write(tx => readWorldView(f.db, tx, { caller: owner, trustedOwner: true,
    request: { method: 'conversation.read', protocolMajor: 1, commandId: 'read', target: worker,
      params: { includeRoundActivity: true, conversationId } } }, live)) as ConversationSnapshot;
  expect(read('owner/' + worker.roleId).speechDraft?.text).toBe('你');
  expect(read(direct).speechDraft).toBeUndefined();
  finish(run, '你好');
  expect(read('owner/' + worker.roleId)).toMatchObject({
    entries: expect.arrayContaining([expect.objectContaining({
      kind: 'roundReply',
      value: expect.objectContaining({ body: '你好', round }),
    })]),
  });
  expect(read('owner/' + worker.roleId).speechDraft).toBeUndefined();
  expect.soft(available(f.db, leader).map(m => m.body)).toEqual([]);
  expect(f.write(tx => nextMailSelection(f.db, tx, leader))).toBeUndefined();

  // A separate explicit send is needed to wake the Leader for a follow-up.
  expect(f.post(scope, 'share-result', studio, worker).status).toBe('received');
  const share = open(worker);
  expect(send(worker, leader, 'notify', '给 Leader 的结果：你好').status).toBe('received');
  finish(share, '已传话。');
  const follow = open(leader);
  expect.soft(follow.inputs.map(m => 'messageId' in m ? m.messageId : m.occurrenceId)).toEqual(['notify']);
  finish(follow, '小伙伴回复了：你好');
  expect.soft(available(f.db, worker).map(m => m.body)).toEqual([]);
  expect.soft(chat(leader, 'owner/leader')).toMatchObject({ entries: expect.arrayContaining([
    expect.objectContaining({ kind: 'roundReply', value: expect.objectContaining({ body: '小伙伴回复了：你好' }) }),
  ]) });
  expect.soft(chat(worker, direct).entries.filter(e => e.kind === 'message').map(e => e.value)).toMatchObject([
    { messageId: 'request', sender: asMember(leader), recipients: [worker], conversationId: direct, body: '请回复你好' },
    { messageId: 'notify', sender: asMember(worker), recipients: [leader], conversationId: direct, body: '给 Leader 的结果：你好' },
  ]);
  expect.soft(chat(worker, 'owner/' + worker.roleId).entries.filter(e => e.kind === 'message')).toEqual([]);
  expect(f.write(tx => readWorldView(f.db, tx, { caller: owner, trustedOwner: true,
    request: { method: 'inbox.list', protocolMajor: 1, commandId: 'items', target: world, params: {} } })))
    .toMatchObject({ items: [] });
  for (const role of [leader, worker]) expect(f.write(tx => nextMailSelection(f.db, tx, role))).toBeUndefined();
});

it('#18 routes explicit local mail by its participants even with no conversation ID or an obsolete hint', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const pm = { ...world, roleId: 'pm' };
  f.write(tx => f.configure(tx, pm, business('a'), 'PM', 1));
  const handler = interventionMailHandler(mailHandlers(fileURLToPath(new URL('../../../../../presets', import.meta.url)), world)('conversation.send'));
  const validate = getValidator('#/definitions/SendMailParams');
  function send(sender: RoleAddress, recipients: RoleAddress[], messageId: string, conversationId?: string) {
    const params = { body: messageId, messageId, recipients, ...(conversationId && { conversationId }) };
    expect(validate(params)).toBe(true);
    return execute(f.writer, { method: 'conversation.send', target: world, commandId: messageId, protocolMajor: 1, params },
      { ...owner, principal: 'role', subjectId: sender.roleId }, handler);
  }
  const conversationId = 'direct/["ceo","editor","pm"]';
  expect(send(ceo, [pm, editor], 'brief')).toMatchObject({ status: 'received', result: { conversationId,
    deliveries: [{ recipient: pm }, { recipient: editor }] } });
  expect(send(editor, [ceo, pm], 'follow-up', 'made-up')).toMatchObject({ status: 'received', result: { conversationId } });
  expect(send(editor, [], 'for-owner', 'owner/pm')).toMatchObject({ status: 'failed',
    error: { code: 'INVALID_ARGUMENT', location: 'params.recipients' }, hint: '给老板的话直接写在这一轮的回复里' });
  expect(send(editor, [pm], 'own-conv', 'owner/' + editor.roleId)).toMatchObject({ status: 'failed',
    error: { code: 'INVALID_ARGUMENT', location: 'params.conversationId' }, hint: '给老板的话直接写在这一轮的回复里' });
});

it.each(['all', 'mentioned'] as const)('#18 writes pending wakes for %s direct recipients', mode => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const pm = { ...world, roleId: 'pm' };
  f.write(tx => f.configure(tx, pm, business('a'), 'PM', 1));
  const handler = interventionMailHandler(mailHandlers(fileURLToPath(new URL('../../../../../presets', import.meta.url)), world)('conversation.send'));
  const messageId = 'brief';
  const sent = execute(f.writer, { method: 'conversation.send', target: world, commandId: messageId, protocolMajor: 1,
    params: { body: '核对结果', messageId, recipients: [pm, editor, ceo], ...(mode === 'mentioned' && { mentions: [pm] }) } },
  { ...owner, principal: 'role', subjectId: ceo.roleId }, handler);
  expect(sent).toMatchObject({ status: 'received', result: { deliveries: [{ recipient: pm }, { recipient: editor }, { recipient: ceo }] } });
  f.write(tx => {
    for (const role of [pm, editor, ceo]) {
      const wake = tx.readRow({ domain: 'wakeups.mail', id: role.roleId })?.value;
      const selection = nextMailSelection(f.db, tx, role);
      if (role === pm || (role === editor && mode === 'all')) {
        expect(wake).toMatchObject({ status: 'pending', messageId });
        expect(selection).toBeDefined();
      } else {
        expect(wake).toBeUndefined();
        expect(selection).toBeUndefined();
      }
    }
  });
});

it('#18 validates a direct letter’s group for each role it wakes', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const pm = { ...world, roleId: 'pm' };
  f.write(tx => f.configure(tx, pm, business('a'), 'PM', 1, [{ kind: 'collaborates', relationId: 'review',
    from: { kind: 'role', id: pm.roleId }, to: { kind: 'node', id: 'a' }, responsibility: '核对' }]));
  const send = mailHandlers(fileURLToPath(new URL('../../../../../presets', import.meta.url)), world)('conversation.send');
  const letter = (id: string, mentions?: RoleAddress[]) => execute(f.writer, {
    method: 'conversation.send', target: world, commandId: id, protocolMajor: 1,
    params: { messageId: id, body: '请核对', recipients: [pm, editor], groupId: 'a', ...(mentions && { mentions }) },
  }, { ...owner, principal: 'role', subjectId: ceo.roleId }, send);
  expect(letter('both')).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.groupId' } });
  expect(letter('only-pm', [pm])).toMatchObject({ status: 'received' });
});

it('#18 distinguishes explicit letters with reply edges from the final report in one round', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const scope = business('a');
  const trustedOwner = (caller: { principal: string }) => caller.principal === 'owner';
  const groups = groupHandlers({ trustedOwner, readBlindReply: (...args) => readBlindReply(f.db, ...args) });
  const inbox = inboxHandlers({ trustedOwner, canReadSource: (_tx, viewer, ref) => canReadMailSource(f.db, viewer, ref) });
  const conversationId = 'review';
  const base = { protocolMajor: 1, target: world };
  expect(execute(f.writer, { ...base, method: 'conversation.open', commandId: 'group',
    params: { conversationId, members: [asMember(editor), asMember(ceo)] } }, owner, groups['conversation.open']).status).toBe('applied');
  f.write(tx => f.configure(tx, ceo, scope, 'CEO', 2));
  const question = execute(f.writer, { ...base, target: ceo, method: 'inbox.ask', commandId: 'ask',
    params: { itemId: 'check', conversationId, recipient: asMember(editor), messageId: 'question', body: '进度如何？' } },
  { ...owner, principal: 'role', subjectId: ceo.roleId }, inbox['inbox.ask']);
  expect(question.status).toBe('applied');
  const { round, frame } = f.open(editor, scope, studio);
  f.accept(frame);
  const caller = f.write(tx => {
    const token = issueSessionToken({ role: editor, execution: host, ...scope, tree: frame.tree,
      sessionId: round.sessionId, occupancyGeneration: round.occupancyGeneration });
    tx.apply(token.changes);
    return sessionCaller(tx.readRow(tokenRef(sessionDigest(token.secret)))!.value as SessionToken);
  });
  const body = '已完成核对';
  const cause = { causeKind: 'message', causeId: 'question', body };
  const post = execute(f.writer, { ...base, method: 'conversation.send', commandId: 'post',
    params: { kind: 'post', conversationId, messageId: 'progress', ...cause } }, caller, groups['conversation.send']);
  const answer = execute(f.writer, { ...base, method: 'inbox.reply', commandId: 'answer', expectedVersion: 1,
    params: { kind: 'answer', itemId: 'check', messageId: 'answer', ...cause } }, caller, inbox['inbox.reply']);
  const material = execute(f.writer, { ...base, target: editor, method: 'inbox.requestMaterial', commandId: 'material',
    params: { itemId: 'sample', messageId: 'material', conversationId, recipient: asMember(ceo), body,
      materials: [{ content: '原稿', reason: '核对' }] } }, caller, inbox['inbox.requestMaterial']);
  expect(post.status).toBe('received');
  expect(answer.status).toBe('applied');
  expect(material.status).toBe('applied');
  const readOriginal = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='memory.original' AND id=?");
  const hasRelation = f.db.prepare("SELECT 1 FROM current_rows WHERE domain='memory.relation' AND id=?");
  const qRecId = originalId({ holder: host, sourceId: 'question' });
  for (const id of ['question', 'progress', 'answer', 'material'] as const) {
    const recId = originalId({ holder: host, sourceId: id });
    const row = readOriginal.get(recId) as { value_json: string } | undefined;
    expect(row).toBeDefined();
    const record = JSON.parse(row!.value_json);
    if (id === 'material') expect(record).toMatchObject({ kind: 'message', round });
    if (id === 'progress' || id === 'answer') {
      expect(record).toMatchObject({ kind: 'reply', round });
      expect(hasRelation.get(relationId({ fromRecordId: recId, kind: 'reply', toRecordId: qRecId }))).toBeDefined();
    }
  }
  const header = { ...frame.header, requestId: 'final' };
  f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...header }, frame.tree, {
    kind: 'driver.terminal', header, target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
    state: 'completed', sourceRef: 'final', finalText: body,
  }));
  const { rounds } = readRoundActivity(f.db, { ...base, method: 'conversation.readRounds', commandId: 'round',
    target: editor, params: { attemptId: round.attemptId } }, owner);
  const speech = rounds[0]!.items.filter(item => item.activity.kind === 'speech');
  expect(speech).toHaveLength(4);
  for (const id of ['progress', 'answer', 'material']) expect.soft(speech.find(item => item.sourceId === id)).toMatchObject({
    activity: { speechSource: 'message' }, messageId: id, recipients: [ceo], conversationId, body,
  });
  const report = speech.find(item => item.sourceId === JSON.stringify([round.attemptId, 'reply', 'final', null]));
  expect(report).toMatchObject({ activity: { speechSource: 'reply' }, conversationId: 'owner/editor', body });
  expect(report).not.toHaveProperty('messageId');
  expect(report).not.toHaveProperty('recipients');
});
