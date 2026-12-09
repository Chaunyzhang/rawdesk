import { validateGroupSelection } from '@rawdesk/organization/relations';
import { isDeepStrictEqual } from 'node:util';
import type { BlindReplyView, CommandError, FailedReceipt, Message, MessageAuthor, RecordSourceRef, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { MembershipSnapshot, RevealDelivery } from '@rawdesk/contracts/collaboration';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { OriginalSource, RoundAttempt } from '@rawdesk/contracts/round';
import { asMember, addressedMembers, closedRecipientHint, groupCreationRef, memberKey, sameWorld, type ConversationMembership } from '@rawdesk/conversations/members';
import { membershipRef, sendMessage } from '@rawdesk/conversations/mailbox';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { originalId } from '@rawdesk/memory/originals';
import { isClosedWorker } from '@rawdesk/organization/workers';
import { markMailPending, mailWakeupRef } from '@rawdesk/wakeups/mail';
import { fileBlindReply, membershipVersionRef, revealDeliveryRef, revealRecipients, type CollaborationRequest } from './collaboration-ports.js';
import type { CommandHandler } from './execute.js';
import type { AuthenticatedCaller, DomainChanges, TransactionReader } from './ports.js';
import { assertSelectableExecutionScope, workDirectory, workScope } from './assignment-commands.js';
import { enforceConstraints, subjectOrgId, type ConstraintPort } from './constraint-port.js';
import type { SessionToken } from '@rawdesk/contracts/work';

interface GroupServices {
  // Uses the active world connection. The caller's identity comes from the writer.
  readBlindReply(viewer: ConversationViewer, conversationId: string, replyId: string): BlindReplyView | undefined;
  trustedOwner(caller: AuthenticatedCaller): boolean;
  now?: () => number;
  constraints?: ConstraintPort;
}

function failed(commandId: string, code: 'INVALID_ARGUMENT' | 'ACCESS_DENIED', location: string): FailedReceipt {
  return { commandId, status: 'failed', error: { code, location, correlationId: commandId,
    retry: code === 'ACCESS_DENIED' ? 'none' : 'correctInput' } };
}

function closedMember(commandId: string, location: string): FailedReceipt {
  return { ...failed(commandId, 'INVALID_ARGUMENT', location), hint: closedRecipientHint };
}

function closed(tx: TransactionReader, member: MessageAuthor) {
  return member.kind === 'role' && isClosedWorker(tx, { ...tx.world, roleId: member.subjectId });
}

function hasRole(tx: TransactionReader, role: RoleAddress) {
  return sameWorld(tx.world, role) && !!tx.readRow({ domain: 'organization.role', id: role.roleId });
}

function currentMembership(tx: TransactionReader, conversationId: string) {
  const row = tx.readRow(membershipRef(conversationId));
  return row && { ...row.value as ConversationMembership, conversationId, memberVersion: row.version };
}

function hasMember(membership: ConversationMembership, author: MessageAuthor) {
  return membership.members.some(member => memberKey(member) === memberKey(author));
}

function setMembership(tx: TransactionReader, request: CollaborationRequest<'conversation.open' | 'conversation.setMembers'>, now: () => number) {
  const { members, conversationId } = request.params;
  if (conversationId.startsWith('owner/') || conversationId.startsWith('direct/['))
    return failed(request.commandId, 'INVALID_ARGUMENT', 'params.conversationId');
  const current = request.method === 'conversation.setMembers' ? currentMembership(tx, conversationId) : undefined;
  if (request.method === 'conversation.setMembers' && !current)
    return failed(request.commandId, 'INVALID_ARGUMENT', 'params.conversationId');
  const collector = request.method === 'conversation.open' ? request.params.collector : current?.collector;
  const validMember = (member: MessageAuthor) => sameWorld(tx.world, member) &&
    (member.kind !== 'role' || !!tx.readRow({ domain: 'organization.role', id: member.subjectId }));
  if (collector && !validMember(collector)) return failed(request.commandId, 'INVALID_ARGUMENT', 'params.collector');
  if (request.method === 'conversation.open' && collector && closed(tx, collector))
    return closedMember(request.commandId, 'params.collector');
  if (members.some(member => validMember(member) && closed(tx, member)))
    return closedMember(request.commandId, 'params.members');
  if (!members.every(validMember) || new Set(members.map(memberKey)).size !== members.length)
    return failed(request.commandId, 'INVALID_ARGUMENT', 'params.members');
  const previous = current?.memberVersion ?? 0;
  const value: ConversationMembership = { members, kind: collector ? 'blind' : 'group', ...(collector && { collector }) };
  const result: MembershipSnapshot = { ...value, conversationId, memberVersion: previous + 1 };
  const rows: NonNullable<DomainChanges['rows']>[number][] = [{ ref: membershipRef(conversationId), expectedVersion: previous,
    next: { version: result.memberVersion, value } }];
  if (request.method === 'conversation.open') rows.push({ ref: groupCreationRef(conversationId), expectedVersion: 0,
    next: { version: 1, value: { createdAtMs: now() } } });
  return { status: 'applied' as const, result, changes: { rows } };
}

function publicMail(tx: TransactionReader, caller: AuthenticatedCaller, commandId: string,
  membership: MembershipSnapshot, sender: MessageAuthor, params: Pick<Message,
    'groupId' | 'relationId' | 'messageId' | 'body' | 'recipients' | 'mentions' | 'causeKind' | 'causeId'>,
  now: () => number, causeRecordId?: string, checkSelectable = true) {
  const callerSession = (caller as AuthenticatedCaller & { session?: SessionToken }).session;
  const session = callerSession && memberKey(asMember(callerSession.role)) === memberKey(sender) ? callerSession : undefined;
  const role = sender.kind === 'role' ? { ...tx.world, roleId: sender.subjectId } : params.recipients[0];
  if (!role) throw Object.assign(new Error('No role can own this mail'), { code: 'INVALID_ARGUMENT', location: 'params.conversationId' });
  const rawScope = workScope(tx, session ?? {}, role);
  const scope = checkSelectable ? assertSelectableExecutionScope(tx, rawScope) : rawScope;
  const { workspace, roots } = workDirectory(tx, scope, role);
  const sent = sendMessage({ protocolMajor: 1, method: 'conversation.send', commandId, target: tx.world,
    params: { ...params, ...scope, workspace, conversationId: membership.conversationId } }, {
    workspace, roots, sender, commitSequence: tx.commitSequence, hasRole: recipient => hasRole(tx, recipient),
    closed: recipient => isClosedWorker(tx, recipient),
    membership: { version: membership.memberVersion, value: membership },
  });
  const attemptId = session && tx.readRow({ domain: 'occupancy.current', id: session.role.roleId })?.value.attemptId;
  const attempt = typeof attemptId === 'string' ? tx.readRow({ domain: 'occupancy.attempt', id: attemptId })?.value as
    RoundAttempt | undefined : undefined;
  const round = attempt && !attempt.terminalSourceId && isDeepStrictEqual(attempt.tree, session?.tree) &&
    isDeepStrictEqual(attempt.binding.round.role, role) ? attempt.binding.round : undefined;
  const origin = params.causeKind === 'message' && params.causeId
    ? tx.readRow({ domain: 'conversations.message', id: params.causeId })?.value as Message | undefined
    : undefined;
  const causeRecord = causeRecordId && origin
    ? tx.readRow({ domain: 'memory.original', id: causeRecordId })?.value as OriginalRecord | undefined
    : undefined;
  const replyTo = causeRecord && originalId(causeRecord) === causeRecordId
    ? { holder: causeRecord.holder, sourceId: causeRecord.sourceId, recordId: causeRecordId }
    : undefined;
  tx.noteMemoryContext?.(params.messageId, {
    occurredAtMs: now(),
    ...(round && attempt && { round, settingsVersion: attempt.binding.settingsVersion }),
    ...(replyTo && { replyTo }),
  });
  validateGroupSelection(tx, scope, params, sent.message.mentions ?? []);
  const wakes = sent.wakeRecipients.flatMap(recipient =>
    markMailPending(sent.message, recipient, tx.readRow(mailWakeupRef(recipient))?.version ?? 0).rows);
  const rows: NonNullable<DomainChanges['rows']>[number][] = [...sent.changes.rows, ...wakes];
  return { status: 'received' as const, result: sent.result, changes: { ...sent.changes, rows } };
}

function authoredEvidence(tx: TransactionReader, sender: MessageAuthor, ref: RecordSourceRef) {
  const id = originalId(ref);
  if (ref.recordId !== undefined && ref.recordId !== id) return false;
  const original = tx.readRow({ domain: 'memory.original', id })?.value as OriginalRecord | undefined;
  if (original) return originalId(original) === id && memberKey(original.author) === memberKey(sender);
  const live = (tx.readRow({ domain: 'memory.roundSource', id: ref.sourceId })?.value ??
    tx.readRow({ domain: 'execution.finalEvidence', id: ref.sourceId })?.value ?? tx.readRow({ domain: 'execution.mailSource', id: ref.sourceId })?.value) as OriginalSource | undefined;
  return !!live && originalId(live) === id && memberKey(asMember(live.round.role)) === memberKey(sender);
}

function sendGroup(tx: TransactionReader, request: CollaborationRequest<'conversation.send'>, caller: AuthenticatedCaller, services: GroupServices) {
  const { params, commandId } = request;
  if (!('kind' in params)) return failed(commandId, 'INVALID_ARGUMENT', 'params.kind');
  const sender: MessageAuthor = { ...tx.world, kind: caller.principal, subjectId: caller.subjectId };
  const now = services.now ?? Date.now;
  if (params.kind === 'reveal') {
    const reply = services.readBlindReply({ author: sender, trustedOwner: services.trustedOwner(caller) }, params.conversationId, params.replyId);
    if (!reply || memberKey(reply.collector) !== memberKey(sender)) return failed(commandId, 'ACCESS_DENIED', 'params.replyId');
    if (tx.pendingBlindReply?.(params.conversationId, params.replyId)) {
      const conflict: FailedReceipt = {
        commandId,
        status: 'failed',
        error: { code: 'WRITE_CONFLICT', location: 'params.replyId', correlationId: commandId, retry: 'reconcileFirst' },
      };
      return conflict;
    }
    const membership = tx.readRow(membershipVersionRef(params.conversationId, params.memberVersion))?.value as MembershipSnapshot | undefined;
    if (membership?.kind !== 'blind') return failed(commandId, 'INVALID_ARGUMENT', 'params.memberVersion');
    if (params.recipients.some(role => !hasMember(membership, asMember(role))) ||
        new Set(params.recipients.map(role => role.roleId)).size !== params.recipients.length)
      return failed(commandId, 'INVALID_ARGUMENT', 'params.recipients');
    const { recorded, pending } = revealRecipients(tx, params);
    const result = { conversationId: params.conversationId, replyId: params.replyId, deliveries: recorded };
    if (!pending.length) return { status: 'applied' as const, result, changes: {} };
    if (pending.some(role => isClosedWorker(tx, role))) return closedMember(commandId, 'params.recipients');
    const mail = publicMail(tx, caller, commandId, membership, reply.author,
      { messageId: params.messageId, body: reply.body, recipients: pending }, now, undefined, false);
    const localPending = pending.filter(role => sameWorld(tx.world, role));
    const blocked = enforceConstraints(services.constraints, tx, caller, commandId, {
      op: 'send',
      orgIds: [
        caller.principal === 'role' ? subjectOrgId(tx, { kind: 'role', id: caller.subjectId }) : undefined,
        ...localPending.map(role => subjectOrgId(tx, { kind: 'role', id: role.roleId })),
      ],
      targetIds: localPending.map(role => role.roleId),
    });
    if (blocked) return blocked;
    for (const role of pending) {
      const value: RevealDelivery = { conversationId: params.conversationId, replyId: params.replyId, memberVersion: params.memberVersion,
        receipt: { commandId, commitSequence: tx.commitSequence }, mail: { conversationId: params.conversationId, messageId: params.messageId, role } };
      recorded.push(value);
      mail.changes.rows.push({ ref: revealDeliveryRef(params.conversationId, params.replyId, params.memberVersion, role),
        expectedVersion: 0, next: { version: 1, value } });
    }
    return { status: 'applied' as const, result, changes: mail.changes };
  }
  const membership = currentMembership(tx, params.conversationId);
  if (!membership?.kind) return failed(commandId, 'INVALID_ARGUMENT', 'params.conversationId');
  if (params.kind === 'blindReply') {
    if (!hasMember(membership, sender)) return failed(commandId, 'ACCESS_DENIED', 'params.conversationId');
    if (params.sourceRefs?.some(ref => !authoredEvidence(tx, sender, ref)))
      return failed(commandId, 'INVALID_ARGUMENT', 'params.sourceRefs');
    return fileBlindReply(tx, params, sender, commandId, now());
  }
  if (sender.kind === 'role' && !hasMember(membership, sender)) return failed(commandId, 'ACCESS_DENIED', 'params.conversationId');
  const recipients = addressedMembers(membership, sender);
  if (params.mentions?.some(role => sameWorld(tx.world, role) && isClosedWorker(tx, role))) return closedMember(commandId, 'params.mentions');
  if (params.mentions?.some(role => !recipients.some(recipient => isDeepStrictEqual(role, recipient))))
    return failed(commandId, 'INVALID_ARGUMENT', 'params.mentions');
  const { kind: _kind, conversationId: _conversationId, recordId, ...post } = params;
  const mail = publicMail(tx, caller, commandId, membership, sender, { ...post, recipients }, now, recordId);
  const localTargets = (params.mentions?.length ? params.mentions : recipients).filter(role => sameWorld(tx.world, role));
  const blocked = enforceConstraints(services.constraints, tx, caller, commandId, {
    op: 'send',
    orgIds: [
      caller.principal === 'role' ? subjectOrgId(tx, { kind: 'role', id: caller.subjectId }) : undefined,
      ...localTargets.map(role => subjectOrgId(tx, { kind: 'role', id: role.roleId })),
    ],
    targetIds: localTargets.map(role => role.roleId),
  });
  return blocked ?? mail;
}

// The public writer dispatches only the collaboration send variants here. The
// existing ordinary send handler retains its original contract and caller binding.
export function groupHandlers(services: GroupServices) {
  const versionedRow = (request: WireCommandEnvelope) => membershipRef(String(request.params.conversationId));
  const membership: CommandHandler = {
    versionedRow,
    decide: (tx, wire) => setMembership(tx, wire as CollaborationRequest<'conversation.open' | 'conversation.setMembers'>, services.now ?? Date.now),
  };
  const send: CommandHandler = {
    versionedRow,
    decide(tx, wire: WireCommandEnvelope, caller) {
      try {
        return sendGroup(tx, wire as CollaborationRequest<'conversation.send'>, caller, services);
      } catch (error) {
        const issue = error as Partial<CommandError> & { hint?: unknown };
        if (issue.code === 'INVALID_ARGUMENT' && issue.location) {
          return { ...failed(wire.commandId, issue.code, issue.location), ...(typeof issue.hint === 'string' && { hint: issue.hint }) };
        }
        throw error;
      }
    },
  };
  return { 'conversation.open': membership, 'conversation.setMembers': membership, 'conversation.send': send };
}
