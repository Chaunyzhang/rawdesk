import { expect, it } from 'vitest';
import type { CommandEnvelope, MessageAuthor } from '@rawdesk/contracts/base';
import { sendMessage } from '../../src/mailbox.js';

it('keeps the complete first letter, sender and frozen delivery for its role', () => {
  const world = { deviceId: 'installed-mac', instanceId: 'dev', worldId: 'world' };
  const recipient = { ...world, roleId: 'ceo' };
  const workspace = { ownerDeviceId: world.deviceId, rootId: 'selected-root', relativePath: '.' };
  const sender: MessageAuthor = { ...world, kind: 'owner', subjectId: 'boss' };
  const command: CommandEnvelope<'conversation.send'> = {
    protocolMajor: 1, commandId: 'post', method: 'conversation.send', target: world,
    params: {
      scope: 'world', worldId: world.worldId,
      messageId: 'letter', conversationId: 'chat', body: '第一封信\n请读原文。', causeId: 'instruction',
      recipients: [recipient], workspace,
    },
  };
  const mail = sendMessage(command, { sender, workspace, commitSequence: 2, hasRole: role => role.roleId === recipient.roleId });
  expect(mail.changes.rows.find(row => row.ref.domain === 'conversations.message')?.next.value).toEqual({
    ...command.params, threadId: 'letter', sender, memberVersion: 1, commandId: 'post', commitSequence: 2,
  });
  expect(mail.result.deliveries).toEqual([{
    messageId: 'letter', recipient, memberVersion: 1, status: 'pending', commitSequence: 2,
  }]);
  expect(mail.changes.rows.find(row => row.ref.domain === 'conversations.delivery')?.next.value).toEqual(mail.result.deliveries[0]);
  expect(mail.wakeRecipients).toEqual([recipient]);
});

it('adds a new recipient once and freezes the new version and workspace on that letter', () => {
  const world = { deviceId: 'installed-mac', instanceId: 'dev', worldId: 'world' };
  const ceo = { ...world, roleId: 'ceo' };
  const leader = { ...world, roleId: 'leader' };
  const sender: MessageAuthor = { ...world, kind: 'owner', subjectId: 'boss' };
  const ceoMember: MessageAuthor = { ...world, kind: 'role', subjectId: ceo.roleId };
  const leaderMember: MessageAuthor = { ...world, kind: 'role', subjectId: leader.roleId };
  const workspace = { ownerDeviceId: world.deviceId, rootId: 'selected-root', relativePath: '.' };
  const membership = { version: 1, value: { members: [sender, ceoMember] } };
  const context = { sender, workspace, commitSequence: 3, membership, hasRole: () => true };
  const command: CommandEnvelope<'conversation.send'> = {
    protocolMajor: 1, commandId: 'post-2', method: 'conversation.send', target: world,
    params: {
      messageId: 'letter-2', conversationId: 'owner/ceo', body: '请一起读。', recipients: [ceo, leader],
      workspace: { ...workspace, relativePath: 'worktrees/w1' },
    },
  };
  const mail = sendMessage(command, context);
  const expanded = { version: 2, value: { members: [sender, ceoMember, leaderMember] } };
  expect(mail.changes.rows.find(row => row.ref.domain === 'conversations.membership')).toEqual({
    ref: { domain: 'conversations.membership', id: 'owner/ceo' }, expectedVersion: 1, next: expanded,
  });
  expect(membership.value.members).toEqual([sender, ceoMember]);
  expect(mail.message.workspace).toEqual(command.params.workspace);
  expect(mail.message.memberVersion).toBe(2);
  expect(mail.result.deliveries.map(delivery => delivery.memberVersion)).toEqual([2, 2]);

  const next = sendMessage({
    ...command, commandId: 'post-3', params: { ...command.params, messageId: 'letter-3' },
  }, { ...context, membership: expanded, commitSequence: 4 });
  expect(next.message.memberVersion).toBe(2);
  expect(next.changes.rows.some(row => row.ref.domain === 'conversations.membership')).toBe(false);

  expect(() => sendMessage(command, { ...context, hasRole: () => false })).toThrowError(
    expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.recipients',
      correlationId: command.commandId, retry: 'correctInput' }),
  );
});
