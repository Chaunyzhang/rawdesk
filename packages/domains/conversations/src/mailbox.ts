import { posix } from 'node:path';
import { readExecutionScope } from '@rawdesk/contracts/base';
import type {
  CommandEnvelope, CommandError, WorldAddress, Message, MessageAuthor, RecipientReceipt, RoleAddress, SentMessage, WorkspaceRef,
} from '@rawdesk/contracts/base';

import { asMember, closedRecipientHint, memberKey, membershipRef, requestsWake, sameWorld, type ConversationMembership } from './members.js';

export { membershipRef, type ConversationMembership } from './members.js';
type MailContext = {
  sender: MessageAuthor;
  workspace: WorkspaceRef;
  roots?: readonly WorkspaceRef[];
  hasRole: (address: RoleAddress) => boolean;
  // A closed temporary Worker: mail to it is refused instead of waiting in a mailbox nobody reads.
  closed?: (address: RoleAddress) => boolean;
  commitSequence: number;
  membership?: { version: number; value: ConversationMembership };
  // Supplied by the writer from the pairing (and, on receive, the authenticated letter).
  peer?: { address: WorldAddress; workspace?: WorkspaceRef; frozenMembership?: boolean };
  // Only mail-routes populates pre-verified, bound owner attachments here; params.attachments is always rejected.
  attachments?: Message['attachments'];
  reply?: { replyToMessageId: string; threadId: string };
};

export function replyRoute(reader: {
  world: WorldAddress;
  readMessageOrigin?(id: string): Pick<Message, 'sender' | 'causeKind' | 'causeId'> & { recipients: readonly RoleAddress[] } | undefined;
  readRow(ref: { domain: string; id: string }): { value: Record<string, unknown> } | undefined;
}, sender: MessageAuthor, replyToMessageId: string, delivery?: { recipient: RoleAddress; assignmentId: string }) {
  const origin = reader.readMessageOrigin?.(replyToMessageId);
  if (!origin || sender.kind !== 'role' || origin.sender.kind !== 'role' || !sameWorld(origin.sender, reader.world) ||
      !origin.recipients.some(role => memberKey(asMember(role)) === memberKey(sender)) ||
      (delivery && (memberKey(asMember(delivery.recipient)) !== memberKey(origin.sender) ||
        (origin.causeKind === 'assignment' && origin.causeId !== delivery.assignmentId)))) {
    throw Object.assign(new Error('Invalid reply target'), { code: 'INVALID_ARGUMENT', location: 'params.replyToMessageId', retry: 'correctInput' });
  }
  const link = reader.readRow({ domain: 'conversations.thread', id: replyToMessageId });
  return { recipient: { ...reader.world, roleId: origin.sender.subjectId },
    reply: { replyToMessageId, threadId: String(link?.value.threadId ?? replyToMessageId) } };
}

// A root can itself be a subdirectory of the registered device root.
export function withinWorkspace(root: WorkspaceRef, selected: WorkspaceRef): boolean {
  if (root.ownerDeviceId !== selected.ownerDeviceId || root.rootId !== selected.rootId ||
      posix.isAbsolute(selected.relativePath) || selected.relativePath.split('/').includes('..')) return false;
  const path = posix.relative(posix.resolve('/', root.relativePath), posix.resolve('/', selected.relativePath));
  return path !== '..' && !path.startsWith('../');
}

// The writer supplies the authenticated sender, business binding, allocated
// commit sequence and current membership from the same transaction.
export function sendMessage(command: CommandEnvelope<'conversation.send'>, context: MailContext) {
  const { sender, workspace, commitSequence, membership } = context;
  const params = command.params;
  const invalidArgument = (location: string, message: string) => Object.assign(new Error(message), {
    code: 'INVALID_ARGUMENT', location, retry: 'correctInput', correlationId: command.commandId,
  } satisfies CommandError);
  const { workspace: _requestedWorkspace, attachments: rawAttachments, ask, ...fields } = params as typeof params & { attachments?: Message['attachments'] };
  if (ask && (sender.kind !== 'role' || context.peer || params.recipients.length !== 1 ||
      params.recipients[0]!.roleId === sender.subjectId || membership?.value.kind)) {
    throw invalidArgument('params.ask', 'An ask needs one other local role');
  }
  if (rawAttachments !== undefined) {
    throw invalidArgument('params.attachments', 'Message attachments must be bound by the mail route');
  }
  const selected = params.workspace ?? workspace;
  const peer = context.peer;
  const peerWorkspace = peer?.workspace && withinWorkspace(peer.workspace, selected);
  if (!peerWorkspace && !(context.roots ?? [workspace]).some(root => withinWorkspace(root, selected))) {
    throw invalidArgument('params.workspace', 'Message workspace is outside the registered roots');
  }
  if (params.recipients.some(role => !sameWorld(command.target, role) && !(peer && sameWorld(peer.address, role)))) {
    throw invalidArgument('params.recipients', 'Recipient address is outside the target world');
  }
  const localRecipients = params.recipients.filter(role => sameWorld(command.target, role));
  if (localRecipients.some(role => !context.hasRole(role))) {
    throw invalidArgument('params.recipients', 'Unknown recipient role');
  }
  if (context.closed && localRecipients.some(context.closed)) {
    throw Object.assign(invalidArgument('params.recipients', 'Recipient is a closed worker'), { hint: closedRecipientHint });
  }

  const members = new Map(membership?.value.members.map(author => [memberKey(author), author]));
  const previousSize = members.size;
  if (membership?.value.kind || peer?.frozenMembership) {
    if (peer && !peer.frozenMembership && !members.has(memberKey(sender))) {
      throw invalidArgument('params.conversationId', 'Sender is outside the selected membership');
    }
    if (params.recipients.some(role => !members.has(memberKey(asMember(role))))) {
      throw invalidArgument('params.recipients', 'Recipient is outside the selected membership');
    }
  } else {
    for (const author of [...(sender.kind === 'system' ? [] : [sender]), ...params.recipients.map(asMember)]) {
      members.set(memberKey(author), author);
    }
  }
  const previousVersion = membership?.version ?? 0;
  const expanded = members.size > previousSize;
  const memberVersion = expanded ? previousVersion + 1 : previousVersion;
  let owner: ReturnType<typeof readExecutionScope>;
  try {
    owner = params.scope !== undefined || params.worldId !== undefined || params.scopeId !== undefined
      ? readExecutionScope(command.target.worldId, params)
      : { scope: 'world', worldId: command.target.worldId };
  } catch {
    throw invalidArgument('params.scope', 'Message ownership differs from the addressed world');
  }
  const localWorkspace = peerWorkspace ? undefined : params.workspace;
  const message = {
    ...fields, ...owner, ...(localWorkspace && { workspace: localWorkspace }),
    ...(context.attachments?.length ? { attachments: context.attachments.map(item => ({ ...item })) } : {}),
    sender, commandId: command.commandId, commitSequence, memberVersion,
    threadId: params.messageId, ...context.reply, ...(ask && { askStatus: 'pending' as const }),
  } satisfies Message;
  const deliveries: RecipientReceipt[] = localRecipients.map(recipient => ({
    messageId: message.messageId, memberVersion, recipient, commitSequence, status: 'pending',
  }));
  const result: SentMessage = { conversationId: message.conversationId, messageId: message.messageId, deliveries };
  const rows = [
    ...(expanded ? [{
      ref: membershipRef(message.conversationId), expectedVersion: previousVersion,
      next: { version: memberVersion, value: { members: [...members.values()] } },
    }] : []),
    {
      ref: { domain: 'conversations.message', id: message.messageId }, expectedVersion: 0,
      next: { version: 1, value: message },
    },
    ...(context.reply ? [{ ref: { domain: 'conversations.thread', id: message.messageId }, expectedVersion: 0,
      next: { version: 1, value: context.reply } }] : []),
    ...(ask ? [{ ref: { domain: 'conversations.pendingAsk', id: message.messageId }, expectedVersion: 0,
      next: { version: 1, value: { roleId: localRecipients[0]!.roleId,
        ...(message.causeKind === 'assignment' && { assignmentId: message.causeId }) } } }] : []),
    ...deliveries.map(delivery => ({
      ref: { domain: 'conversations.delivery', id: JSON.stringify([delivery.messageId, delivery.recipient.roleId]) },
      expectedVersion: 0, next: { version: 1, value: delivery },
    })),
  ];
  const events = [{
    eventId: JSON.stringify(['conversation.sent', message.messageId]), kind: 'conversation.sent',
    target: command.target, commandId: command.commandId,
    ...(message.causeId === undefined ? {} : { causeId: message.causeId }),
    data: { messageId: message.messageId, conversationId: message.conversationId, memberVersion },
  }];
  const selectedMembership = membership?.value.kind ? membership.value : { members: [...members.values()] };
  const wakeRecipients = localRecipients.filter(recipient => requestsWake(message, recipient, selectedMembership));
  return { message, result, changes: { rows, events }, wakeRecipients };
}
