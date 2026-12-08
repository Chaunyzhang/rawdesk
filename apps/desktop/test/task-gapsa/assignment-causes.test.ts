import { expect, it } from 'vitest';
import type { Message } from '@rawdesk/contracts/base';
import { addAssignmentCauses } from '../../src/renderer/Chat.js';

it('keeps only typed assignment links, even across replayed pages and colliding message IDs', () => {
  const company = { deviceId: 'mac', instanceId: 'dev', worldId: 'studio' };
  const plain: Message = { messageId: 'shared-id', conversationId: 'chat', commandId: 'send', body: 'hello',
    workspace: { ownerDeviceId: 'mac', rootId: 'repo', relativePath: '.' }, recipients: [], commitSequence: 1,
    memberVersion: 1, sender: { ...company, kind: 'owner', subjectId: 'owner' }, scope: 'world', worldId: company.worldId };
  const page: Message[] = [plain, { ...plain, messageId: 'old', causeId: 'untyped' },
    ...(['message', 'correction', 'action'] as const).map(kind => ({
      ...plain, messageId: kind, causeKind: kind, causeId: 'unseen-' + kind,
    })),
    { ...plain, messageId: 'offer', causeKind: 'assignment', causeId: plain.messageId }];
  const links = addAssignmentCauses([], page);
  expect(links).toEqual(['shared-id']);
  expect(addAssignmentCauses(links, [...page, { ...plain, messageId: 'next', causeKind: 'assignment', causeId: 'second' }]))
    .toEqual(['shared-id', 'second']);
});
