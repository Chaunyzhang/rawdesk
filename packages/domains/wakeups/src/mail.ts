import type { Message, RoleAddress } from '@rawdesk/contracts/base';

export function mailWakeupRef(recipient: RoleAddress) {
  // A company transaction addresses exactly one company DB.
  return { domain: 'wakeups.mail', id: recipient.roleId };
}

// The mailbox keeps every delivery. Advancing one marker for the role covers
// all pending mail through this commit, even across conversations.
export function markMailPending(message: Message<'wire'>, recipient: RoleAddress, currentVersion: number) {
  const value = {
    recipient, status: 'pending', throughSequence: message.commitSequence,
    messageId: message.messageId, conversationId: message.conversationId, workspace: message.workspace,
  };
  return { rows: [{
    ref: mailWakeupRef(recipient), expectedVersion: currentVersion,
    next: { version: currentVersion + 1, value },
  }] };
}
