import type { BlindReplyView, MessageAuthor } from '@rawdesk/contracts/base';
import type { MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import { memberKey, sameCompany } from './members.js';

export interface ConversationViewer {
  author: MessageAuthor;
  // Set by the authenticated connection, independently of the target chat or role.
  trustedOwner?: boolean;
}

export function isTrustedOwner(viewer: ConversationViewer) {
  return viewer.author.kind === 'owner' && viewer.trustedOwner === true;
}

export function canReadBlindReply(viewer: ConversationViewer, reply: Pick<BlindReplyView, 'author' | 'collector'>) {
  if (!sameCompany(viewer.author, reply.author)) return false;
  if (viewer.author.kind === 'owner') return isTrustedOwner(viewer);
  const key = memberKey(viewer.author);
  return key === memberKey(reply.author) || key === memberKey(reply.collector);
}

export function canReadGroup(viewer: ConversationViewer, membership: MembershipSnapshot) {
  if (viewer.author.kind === 'owner') return isTrustedOwner(viewer);
  if (membership.kind === 'group') return true;
  const key = memberKey(viewer.author);
  return (membership.collector && memberKey(membership.collector) === key) ||
    membership.members.some(member => memberKey(member) === key);
}
