import { expect, it } from 'vitest';
import type { Message } from '@rawdesk/contracts/base';
import { mailWakeupRef, markMailPending } from '../../src/mail.js';

it('advances the receiving role pending marker with the message workspace reference', () => {
  const world = { deviceId: 'installed-mac', instanceId: 'dev', worldId: 'world' };
  const recipient = { ...world, roleId: 'ceo' };
  const workspace = { ownerDeviceId: world.deviceId, rootId: 'selected-root', relativePath: '.' };
  const first: Message = {
    scope: 'world', worldId: world.worldId,
    messageId: 'letter-1', conversationId: 'chat', commandId: 'post-1', body: '第一封信',
    sender: { ...world, kind: 'owner', subjectId: 'boss' }, recipients: [recipient],
    memberVersion: 1, commitSequence: 2, workspace,
  };
  const second: Message = { ...first, messageId: 'letter-2', commandId: 'post-2', commitSequence: 5 };

  const ref = mailWakeupRef(recipient);
  const firstWrite = markMailPending(first, recipient, 0);
  expect(firstWrite.rows).toEqual([
    expect.objectContaining({
      ref,
      expectedVersion: 0,
      next: {
        version: 1,
        value: expect.objectContaining({ recipient, status: 'pending', throughSequence: 2, messageId: 'letter-1', workspace }),
      },
    }),
  ]);

  const secondWrite = markMailPending(second, recipient, 1);
  expect(secondWrite.rows).toEqual([
    expect.objectContaining({
      ref,
      expectedVersion: 1,
      next: {
        version: 2,
        value: expect.objectContaining({ recipient, status: 'pending', throughSequence: 5, messageId: 'letter-2', workspace }),
      },
    }),
  ]);
});
