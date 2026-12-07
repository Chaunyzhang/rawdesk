import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { ConversationSnapshot, RoleAddress } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { spawnWorker } from '@rawdesk/organization/workers';
import { readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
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
    const worker = spawnWorker(tx, leader, { displayName: '临时 Worker', presetRoleKey: 'editor' }, 'a');
    tx.apply(worker.changes);
    return worker.result.role;
  });
  const handler = interventionMailHandler(mailHandlers(fileURLToPath(new URL('../../../../../presets', import.meta.url)), world)('conversation.send'));
  const send = (from: RoleAddress, to: RoleAddress, messageId: string, body: string, conversationId?: string) =>
    execute(f.writer, { method: 'conversation.send', target: world, commandId: messageId, protocolMajor: 1,
      params: { messageId, recipients: [to], body, ...(conversationId && { conversationId }) } },
    { ...owner, principal: 'role', subjectId: from.roleId }, handler);
  const chat = (role: RoleAddress, conversationId: string) => readGroupMailbox(f.db,
    { author: { ...world, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, { role, conversationId, afterSequence: 0 });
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
  expect.soft(run.inputs[0].conversationId).toBe(direct);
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
  expect(read('owner/' + worker.roleId)).toMatchObject({ replies: [{ body: '你好', round }] });
  expect(read('owner/' + worker.roleId).speechDraft).toBeUndefined();
  expect.soft(available(f.db, leader).map(m => m.body)).toEqual([]);
  expect(f.write(tx => nextMailSelection(f.db, tx, leader))).toBeUndefined();

  // A separate explicit send is needed to wake the Leader for a follow-up.
  expect(f.post(scope, 'share-result', studio, worker).status).toBe('received');
  const share = open(worker);
  expect(send(worker, leader, 'notify', '给 Leader 的结果：你好').status).toBe('received');
  finish(share, '已传话。');
  const follow = open(leader);
  expect.soft(follow.inputs.map(m => m.messageId)).toEqual(['notify']);
  finish(follow, '小伙伴回复了：你好');
  expect.soft(available(f.db, worker).map(m => m.body)).toEqual([]);
  expect.soft(chat(leader, 'owner/leader')).toMatchObject({ replies: expect.arrayContaining([
    expect.objectContaining({ body: '小伙伴回复了：你好' }),
  ]) });
  expect.soft(chat(worker, direct).messages.map(m => m.messageId)).toEqual(['request', 'notify']);
  expect.soft(chat(worker, 'owner/' + worker.roleId).messages).toEqual([]);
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
  expect(send(editor, [], 'for-owner', 'owner/pm')).toMatchObject({ status: 'received',
    result: { conversationId: 'owner/editor', deliveries: [] } });
});
