import { expect, it } from 'vitest';
import type { Message } from '@rawdesk/contracts/base';
import { markMailPending } from '../../src/mail.js';

it('marks the receiving role through the mail commit with the same workspace reference', () => {
  const company = { deviceId: 'installed-mac', instanceId: 'dev', companyId: 'company' };
  const recipient = { ...company, roleId: 'ceo' };
  const message: Message = {
    messageId: 'letter', conversationId: 'chat', commandId: 'post', body: '第一封信',
    sender: { ...company, kind: 'owner', subjectId: 'boss' }, recipients: [recipient],
    memberVersion: 1, commitSequence: 2,
    workspace: { ownerDeviceId: company.deviceId, rootId: 'selected-root', relativePath: '.' },
  };
  const [marker] = markMailPending(message, recipient, 0).rows;
  expect(marker).toEqual({
    ref: { domain: 'wakeups.mail', id: recipient.roleId }, expectedVersion: 0, next: {
      version: 1, value: { recipient, status: 'pending', throughSequence: 2, messageId: 'letter',
        conversationId: 'chat', workspace: message.workspace },
    },
  });
});
