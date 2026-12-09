import type { WorldAddress, Message, MessageAuthor, RoleAddress } from '@rawdesk/contracts/base';
import type { MembershipSnapshot } from '@rawdesk/contracts/collaboration';

export type ConversationMembership = Pick<MembershipSnapshot, 'members' | 'kind' | 'collector'>;

export function membershipRef(conversationId: string) {
  return { domain: 'conversations.membership', id: conversationId };
}

export function groupCreationRef(conversationId: string) {
  return { domain: 'conversations.groupCreation', id: conversationId };
}

export function sameWorld(left: WorldAddress, right: WorldAddress) {
  return left.worldId === right.worldId && left.instanceId === right.instanceId && left.deviceId === right.deviceId;
}

export function memberKey(author: MessageAuthor) {
  return JSON.stringify([author.deviceId, author.instanceId, author.worldId, author.kind, author.subjectId]);
}

export function asMember({ deviceId, instanceId, worldId, roleId }: RoleAddress): MessageAuthor {
  return { deviceId, instanceId, worldId, kind: 'role', subjectId: roleId };
}

export const roleOwnerReplyHint = '给老板的话直接写在这一轮的回复里';

export function rejectRoleOwnerReply(location: string): never {
  throw Object.assign(new Error(roleOwnerReplyHint), {
    code: 'INVALID_ARGUMENT', location, retry: 'correctInput', hint: roleOwnerReplyHint,
  });
}

// The world database supplies the namespace. JSON preserves arbitrary role IDs
// (including slashes), and sorting gives both callers the same dialogue.
export function directConversation(sender: MessageAuthor, recipients: readonly RoleAddress[], requested: string | undefined,
  read: (ref: ReturnType<typeof membershipRef>) => { value: Record<string, unknown> } | undefined): string {
  if (sender.kind === 'role' && recipients.every(role => sameWorld(sender, role))) {
    if (!recipients.length) rejectRoleOwnerReply('params.recipients');
    const ids = [sender.subjectId, ...recipients.map(role => role.roleId)];
    const participants = (recipients.length === 1 ? ids : [...new Set(ids)]).sort();
    return 'direct/' + JSON.stringify(participants);
  }
  const other = recipients[0];
  const direct = sender.kind === 'owner' && recipients.length === 1 && other && sameWorld(sender, other)
    ? 'owner/' + other.roleId : undefined;
  if (!requested && !direct) throw Object.assign(new Error('请选择要发信的岗位或会话。'), {
    code: 'INVALID_ARGUMENT', location: 'params.conversationId', retry: 'correctInput',
  });
  if (!requested || requested === direct) return direct!;
  if (!direct || !other) return requested;
  // Older callers also address a role in its own owner thread. Keep that
  // explicit destination, including its membership history.
  if (requested.startsWith('owner/')) return requested === 'owner/' + other.roleId ? requested : direct;
  if (requested.startsWith('direct/["')) return direct;
  const membership = read(membershipRef(requested))?.value as ConversationMembership | undefined;
  if (membership?.kind && ![sender, asMember(other)].every(party =>
    membership.members.some(member => memberKey(member) === memberKey(party)))) return direct;
  return requested;
}

// Shown with a refused send so the sender knows why: the recipient was a temporary Worker that has been closed.
export const closedRecipientHint = '对方是已收回的临时 Worker，收不到信了。去掉它再发；要接着用，就重新派一个。';

export function addressedMembers(membership: ConversationMembership, sender: MessageAuthor): RoleAddress[] {
  return membership.members.filter(member => member.kind === 'role' && memberKey(member) !== memberKey(sender))
    .map(({ deviceId, instanceId, worldId, subjectId }) => ({ deviceId, instanceId, worldId, roleId: subjectId }));
}

// A receipt proves delivery even when an older implicit membership cannot be reconstructed.
// In that case only a recorded mention proves that the recipient should wake.
export function requestsWake(mail: Message, recipient: RoleAddress, membership?: ConversationMembership) {
  const addressed = (role: RoleAddress) => role.roleId === recipient.roleId && sameWorld(role, recipient);
  const mentioned = mail.mentions?.some(addressed);
  if (membership && !membership.kind && mail.conversationId.startsWith('direct/[') && mail.sender.kind === 'role' &&
      sameWorld(mail.sender, recipient) && mail.recipients.every(role => sameWorld(mail.sender, role))) {
    return mail.sender.subjectId !== recipient.roleId && mail.recipients.some(addressed) && (mentioned ?? true);
  }
  if (mentioned) return true;
  // Cross-world assignments copy their participants, even when an owner files on a role's behalf.
  if (mail.causeKind === 'assignment' && mail.mentions !== undefined && mail.recipients.some(role => !sameWorld(mail.sender, role)))
    return false;
  // A legacy dialogue may already have more than two members. A letter
  // addressed to one of them still wakes that recipient.
  if (!membership || membership.kind || memberKey(mail.sender) === memberKey(asMember(recipient))) return false;
  const [only] = mail.recipients;
  return membership.members.length <= 2 || (mail.sender.kind !== 'system' && sameWorld(mail.sender, recipient) &&
    mail.recipients.length === 1 && only?.roleId === recipient.roleId && sameWorld(only, recipient));
}
