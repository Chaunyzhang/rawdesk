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
  return membership !== undefined && !membership.kind && membership.members.length <= 2 &&
    memberKey(mail.sender) !== memberKey(asMember(recipient));
}
