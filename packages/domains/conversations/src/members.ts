import type { CompanyAddress, Message, MessageAuthor, RoleAddress } from '@rawdesk/contracts/base';
import type { MembershipSnapshot } from '@rawdesk/contracts/collaboration';

export type ConversationMembership = Pick<MembershipSnapshot, 'members' | 'kind' | 'collector'>;

export function membershipRef(conversationId: string) {
  return { domain: 'conversations.membership', id: conversationId };
}

export function groupCreationRef(conversationId: string) {
  return { domain: 'conversations.groupCreation', id: conversationId };
}

export function sameCompany(left: CompanyAddress, right: CompanyAddress) {
  return left.companyId === right.companyId && left.instanceId === right.instanceId && left.deviceId === right.deviceId;
}

export function memberKey(author: MessageAuthor) {
  return JSON.stringify([author.deviceId, author.instanceId, author.companyId, author.kind, author.subjectId]);
}

export function asMember({ deviceId, instanceId, companyId, roleId }: RoleAddress): MessageAuthor {
  return { deviceId, instanceId, companyId, kind: 'role', subjectId: roleId };
}

// The company database supplies the namespace. JSON preserves arbitrary role IDs
// (including slashes), and sorting gives both callers the same dialogue.
export function directConversation(sender: MessageAuthor, recipients: readonly RoleAddress[], requested: string | undefined,
  read: (ref: ReturnType<typeof membershipRef>) => { value: Record<string, unknown> } | undefined): string {
  const other = recipients[0];
  let direct: string | undefined;
  if (recipients.length === 1 && other && sameCompany(sender, other)) {
    if (sender.kind === 'role') direct = 'direct/' + JSON.stringify([sender.subjectId, other.roleId].sort());
    else if (sender.kind === 'owner') direct = 'owner/' + other.roleId;
  } else if (!recipients.length && sender.kind === 'role') direct = 'owner/' + sender.subjectId;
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

export function addressedMembers(membership: ConversationMembership, sender: MessageAuthor): RoleAddress[] {
  return membership.members.filter(member => member.kind === 'role' && memberKey(member) !== memberKey(sender))
    .map(({ deviceId, instanceId, companyId, subjectId }) => ({ deviceId, instanceId, companyId, roleId: subjectId }));
}

// A receipt proves delivery even when an older implicit membership cannot be reconstructed.
// In that case only a recorded mention proves that the recipient should wake.
export function requestsWake(mail: Message<'wire'>, recipient: RoleAddress, membership?: ConversationMembership) {
  if (mail.mentions?.some(role => role.roleId === recipient.roleId && sameCompany(role, recipient))) return true;
  // Cross-company assignments copy their participants, even when an owner files on a role's behalf.
  if (mail.causeKind === 'assignment' && mail.mentions !== undefined && mail.recipients.some(role => !sameCompany(mail.sender, role)))
    return false;
  // A legacy dialogue may already have more than two members. A letter
  // addressed to one of them still wakes that recipient.
  if (!membership || membership.kind || memberKey(mail.sender) === memberKey(asMember(recipient))) return false;
  const [only] = mail.recipients;
  return membership.members.length <= 2 || (mail.sender.kind !== 'system' && sameCompany(mail.sender, recipient) &&
    mail.recipients.length === 1 && only?.roleId === recipient.roleId && sameCompany(only, recipient));
}
