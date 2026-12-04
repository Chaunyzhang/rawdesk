import type { CommandEnvelope } from '@rawdesk/contracts/base';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';

export const company = { deviceId: 'mac', instanceId: 'dev', companyId: 'company' };
export const caller: AuthenticatedCaller = {
  source: { deviceId: 'sender', instanceId: 'dev' }, principal: 'owner', subjectId: 'owner', sourceGeneration: 1,
};
export const workspace = { ownerDeviceId: 'mac', rootId: 'root', relativePath: '.' };
const recipient = { ...company, roleId: 'ceo' };

export function letter(i: number): CommandEnvelope<'conversation.send'> {
  return {
    commandId: `send-${i}`, method: 'conversation.send', protocolMajor: 1, target: company,
    params: {
      conversationId: 'chat', messageId: `letter-${i}`, body: `原文 ${i}`,
      recipients: [recipient], causeId: 'assignment', workspace,
    },
  };
}

// Synchronous domain fixture. Slice-1 connects the real conversation and wakeup handlers.
export const letterHandler: CommandHandler = {
  versionedRow: () => ({ domain: 'wakeups', id: 'ceo' }),
  decide(tx, command, from) {
    const { messageId, body, causeId, workspace: binding } = command.params;
    const id = String(messageId);
    const original = { body, workspace: binding, causeId, holder: recipient, from, settingsRef: 'preset-v1' };
    const delivery = { id, recipient, status: 'received', commitSequence: tx.commitSequence };
    const wake = { domain: 'wakeups', id: 'ceo' };
    const version = tx.readRow(wake)?.version ?? 0;
    return {
      status: 'received', result: delivery, changes: {
        rows: [
          { ref: { domain: 'messages', id }, expectedVersion: 0, next: { version: 1, value: original } },
          { ref: { domain: 'mailbox', id }, next: { version: 1, value: delivery } },
          { ref: wake, expectedVersion: version, next: { version: version + 1, value: { id, workspace: binding } } },
        ],
        events: [{ eventId: id, commandId: command.commandId, kind: 'conversation.message.received',
          target: recipient, causeId: String(causeId), data: original }],
        outbox: [{ actionId: id, commandId: command.commandId, kind: 'deliver', payload: delivery }],
      },
    };
  },
};
