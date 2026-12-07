import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { CommandEnvelope, MessageAuthor } from '@rawdesk/contracts/base';
import { applyWorldPreset, loadWorldPresetDirectory } from '@rawdesk/organization/preset';
import { BUILTIN_RAW_ROLE_ID } from '@rawdesk/organization/world-preset';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { markMailPending } from '@rawdesk/wakeups/mail';
import type { AuthenticatedCaller, WriteTransaction } from '../../src/ports.js';

it('passes the default world and its first mail through the synchronous domain interfaces', () => {
  const presetsRoot = fileURLToPath(new URL('../../../../presets/', import.meta.url));
  const preset = loadWorldPresetDirectory(presetsRoot, 'default');
  const source = { deviceId: 'mac-installation', instanceId: 'dev' };
  const caller: AuthenticatedCaller = { source, principal: 'owner', subjectId: 'boss', sourceGeneration: 1 };
  const create: CommandEnvelope<'organization.create'> = {
    target: source, protocolMajor: 1, commandId: 'new-world', method: 'organization.create',
    params: { presetId: preset.id, workspace: { ownerDeviceId: source.deviceId, rootId: 'work', relativePath: '.' } },
  };
  const organization = applyWorldPreset(create, caller, preset);
  const { world, workspace, roles } = organization.result;
  const raw = roles.find(role => role.displayName === 'RAW')!.address;
  expect(raw).toEqual({ ...source, worldId: world.worldId, roleId: BUILTIN_RAW_ROLE_ID });
  const conversationId = `owner/${raw.roleId}`;
  const sender: MessageAuthor = { ...world, kind: caller.principal, subjectId: caller.subjectId };
  const send: CommandEnvelope<'conversation.send'> = {
    target: world, protocolMajor: 1, commandId: 'post-letter', method: 'conversation.send',
    params: { scope: 'world', worldId: world.worldId, recipients: [raw], workspace, conversationId, messageId: 'letter', body: '请读业务目录的材料。' },
  };
  const mail = sendMessage(send, { sender, workspace, commitSequence: 2, hasRole: address =>
    roles.some(role => role.address.roleId === address.roleId) });
  const persisted = new Map<string, Record<string, unknown>>();
  const transaction: Pick<WriteTransaction, 'apply'> = {
    apply(changes) {
      for (const { ref, next } of changes.rows ?? []) persisted.set(JSON.stringify(ref), next.value);
    },
  };
  transaction.apply(organization.changes);
  transaction.apply(mail.changes);
  expect(mail.wakeRecipients).toEqual([raw]);
  for (const recipient of mail.wakeRecipients) transaction.apply(markMailPending(mail.message, recipient, 0));
  const values = Array.from(persisted.values());
  expect(values).toContainEqual(expect.objectContaining({ world, workspace }));
  expect(values).toContainEqual({ ...send.params, sender, commandId: send.commandId, memberVersion: 1, commitSequence: 2 });
  expect(values).toContainEqual({ recipient: raw, status: 'pending', commitSequence: 2, memberVersion: 1, messageId: 'letter' });
  expect(values).toContainEqual({ recipient: raw, status: 'pending', throughSequence: 2, messageId: 'letter', conversationId, workspace });
});
