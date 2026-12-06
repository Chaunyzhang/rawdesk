import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { CommandEnvelope, MessageAuthor } from '@rawdesk/contracts/base';
import { applyPreset, type CompanyPreset, type PresetRole } from '@rawdesk/organization/preset';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { markMailPending } from '@rawdesk/wakeups/mail';
import type { AuthenticatedCaller, WriteTransaction } from '../../src/ports.js';

it('passes the default company and its first mail through the synchronous domain interfaces', () => {
  const directory = new URL('../../../../presets/default/', import.meta.url);
  const read = (path: string) => JSON.parse(readFileSync(new URL(path, directory), 'utf8'));
  const preset: CompanyPreset = read('company.json');
  const definitions: PresetRole[] = preset.roles.map(key => read('roles/' + key + '.json'));
  const source = { deviceId: 'mac-installation', instanceId: 'dev' };
  const caller: AuthenticatedCaller = { source, principal: 'owner', subjectId: 'boss', sourceGeneration: 1 };
  const create: CommandEnvelope<'organization.create'> = {
    target: source, protocolMajor: 1, commandId: 'new-company', method: 'organization.create',
    params: { presetId: preset.id, workspace: { ownerDeviceId: source.deviceId, rootId: 'work', relativePath: '.' } },
  };
  const organization = applyPreset(create, caller, preset, definitions);
  const { company, workspace, roles } = organization.result;
  const ceo = roles.find(role => role.displayName === 'RAW')!.address;
  expect(ceo).toEqual({ ...source, companyId: company.companyId, roleId: 'ceo' });
  const conversationId = `owner/${ceo.roleId}`;
  const sender: MessageAuthor = { ...company, kind: caller.principal, subjectId: caller.subjectId };
  const send: CommandEnvelope<'conversation.send'> = {
    target: company, protocolMajor: 1, commandId: 'post-letter', method: 'conversation.send',
    params: { recipients: [ceo], workspace, conversationId, messageId: 'letter', body: '请读业务目录的材料。' },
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
  expect(mail.wakeRecipients).toEqual([ceo]);
  for (const recipient of mail.wakeRecipients) transaction.apply(markMailPending(mail.message, recipient, 0));
  const values = Array.from(persisted.values());
  expect(values).toContainEqual({ company, workspace });
  expect(values).toContainEqual({ ...send.params, sender, commandId: send.commandId, memberVersion: 1, commitSequence: 2 });
  expect(values).toContainEqual({ recipient: ceo, status: 'pending', commitSequence: 2, memberVersion: 1, messageId: 'letter' });
  expect(values).toContainEqual({ recipient: ceo, status: 'pending', throughSequence: 2, messageId: 'letter', conversationId, workspace });
});
