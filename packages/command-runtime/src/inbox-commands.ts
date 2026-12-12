import { isDeepStrictEqual } from 'node:util';
import type {
  CommandError, WorldAddress, ExecutionScope, FailedReceipt, InstanceAddress, Message, MessageAuthor, RecordSourceRef, RoleAddress, WireCommandEnvelope, WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { MembershipSnapshot, NotificationIntent } from '@rawdesk/contracts/collaboration';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { InboxItem, ItemResponse, ListInboxParams } from '@rawdesk/contracts/owner';
import type { Assignment, Delivery, SessionToken } from '@rawdesk/contracts/work';
import { membershipRef, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { queuedDelivery, recordDelivery } from '@rawdesk/conversations/delivery';
import { asMember, closedRecipientHint, memberKey, sameWorld } from '@rawdesk/conversations/members';
import { isTrustedOwner, type ConversationViewer } from '@rawdesk/conversations/visibility';
import { originalId, originalRecord } from '@rawdesk/memory/originals';
import { explicitRelation } from '@rawdesk/memory/relations';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { hasRole, isClosedWorker } from '@rawdesk/organization/workers';
import { agentItem, systemMessage } from '@rawdesk/owner-inbox/system-messages';
import { record } from '@rawdesk/owner-inbox/item';
import { configureNotifications, notificationSettingsRef, notificationStatus, notifies, registerNotification } from '@rawdesk/owner-inbox/notifications';
import { appendResponse, inboxItemRef, isQuestion, openQuestion } from '@rawdesk/owner-inbox/questions';
import { seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { mailWakeupRef, markMailPending } from '@rawdesk/wakeups/mail';
import { assertSelectableExecutionScope, workDirectory } from './assignment-commands.js';
import { ensureFreshMailDelivery, membershipVersionRef, type CollaborationRequest } from './collaboration-ports.js';
import type { CommandDecision, CommandHandler } from './execute.js';
import type { AuthenticatedCaller, DomainChanges, MessageOriginFact, TransactionPort, TransactionReader } from './ports.js';

type CanReadSource = (viewer: ConversationViewer, source: RecordSourceRef) => boolean;

interface InboxServices {
  trustedOwner(caller: AuthenticatedCaller): boolean;
  // Bind Task-13's canReadMailSource to the database for this transaction.
  canReadSource(tx: TransactionReader, ...args: Parameters<CanReadSource>): boolean;
  now?: () => number;
}

type Open = CollaborationRequest<'inbox.ask' | 'inbox.requestMaterial'>;
type Reply = CollaborationRequest<'inbox.reply' | 'inbox.withdraw'>;
type Reference = Pick<Open['params'], 'causeKind' | 'causeId' | 'recordId'>;
type ReadRows = Pick<TransactionReader, 'world' | 'readRow' | 'readOriginalSource'>;
type SessionCaller = AuthenticatedCaller & { session?: SessionToken };

interface InboxOrigin {
  messageId: string;
  conversationId: string;
  scope: ExecutionScope['scope'];
  worldId: string;
  scopeId?: string;
  workspace?: WorkspaceRef;
  memberVersion: number;
  sender: MessageAuthor;
  commandId: string;
  holder?: InstanceAddress;
  sourceId?: string;
  recordId?: string;
  [key: string]: unknown;
}

const inboxOriginRef = (itemId: string) => ({ domain: 'owner-inbox.origin', id: itemId });

function inboxMetadata(tx: ReadRows, itemId: string) {
  return tx.readRow({ domain: 'owner-inbox.time', id: itemId })?.value as
    Pick<InboxItem, 'createdAtMs' | 'updatedAtMs'> | undefined;
}

function projectInboxItem(tx: ReadRows, item: InboxItem): InboxItem {
  const { createdAtMs, updatedAtMs } = inboxMetadata(tx, item.itemId) ?? {};
  const formVersion = item.kind === 'execution.formPending' ? tx.readRow({ domain: 'owner-inbox.item', id: item.itemId })?.version : undefined;
  return {
    ...item,
    ...(formVersion !== undefined && { version: formVersion }),
    // Zero represents an unknown time and cannot replace a recorded one.
    createdAtMs: createdAtMs || item.createdAtMs || 0,
    ...(updatedAtMs !== undefined && { updatedAtMs }),
  };
}

const projectItemResult: NonNullable<CommandHandler<InboxItem>['projectResult']> = (tx, item, sequence) => {
  if (sequence === tx.commitSequence) return projectInboxItem(tx, item);
  if (item.createdAtMs !== undefined) return item;
  // A previous engine can omit the timestamp from its receipt even though the
  // installed migration recorded creation. Later updates belong to other receipts.
  return { ...item, createdAtMs: inboxMetadata(tx, item.itemId)?.createdAtMs ?? 0 };
};

function fail(code: 'ACCESS_DENIED' | 'INVALID_ARGUMENT' | 'WRITE_CONFLICT', location: string, hint?: string): never {
  throw Object.assign(new Error(location), { code, location,
    retry: code === 'ACCESS_DENIED' ? 'none' : code === 'INVALID_ARGUMENT' ? 'correctInput' : 'reconcileFirst',
    ...(hint !== undefined && { hint }) });
}

function asRole(author: MessageAuthor): RoleAddress | undefined {
  const { deviceId, instanceId, worldId, kind, subjectId } = author;
  if (kind === 'role') return { deviceId, instanceId, worldId, roleId: subjectId };
}

function sourceRef(tx: ReadRows, sourceId: string): RecordSourceRef {
  const { deviceId, instanceId } = tx.world;
  return { holder: { deviceId, instanceId }, sourceId };
}

function originalRef(tx: ReadRows, recordId: string): RecordSourceRef | undefined {
  const original = tx.readRow({ domain: 'memory.original', id: recordId })?.value as OriginalRecord | undefined;
  const source = original ?? tx.readOriginalSource?.(recordId);
  if (!source || originalId(source) !== recordId) return;
  const matches = source.role
    ? sameWorld(tx.world, source.role)
    : source.worldId === tx.world.worldId &&
      source.holder.deviceId === tx.world.deviceId &&
      source.holder.instanceId === tx.world.instanceId;
  if (matches) {
    const { holder, sourceId } = source;
    return { holder, sourceId, recordId };
  }
}

function messageOrigin(tx: TransactionReader, id: string): MessageOriginFact | undefined {
  const source = tx.readRow({ domain: 'owner-inbox.source', id })?.value;
  if (source) return source as unknown as MessageOriginFact;
  if (tx.readMessageOrigin) return tx.readMessageOrigin(id);
  const live = tx.readRow({ domain: 'conversations.message', id })?.value as Message | undefined;
  if (!live) return undefined;
  return {
    messageId: live.messageId,
    conversationId: live.conversationId,
    sender: live.sender,
    recipients: live.recipients,
    commandId: live.commandId,
    memberVersion: live.memberVersion,
    scope: live.scope,
    worldId: live.worldId,
    ...(live.scopeId !== undefined && { scopeId: live.scopeId }),
    holder: { deviceId: tx.world.deviceId, instanceId: tx.world.instanceId },
    sourceId: live.messageId,
    ...(live.causeKind !== undefined && { causeKind: live.causeKind }),
    ...(live.causeId !== undefined && { causeId: live.causeId }),
    ...(live.workspace && { workspace: live.workspace }),
    commitSequence: live.commitSequence,
  };
}

function checkPublication(tx: TransactionReader, { causeKind, causeId, recordId }: Reference, services: InboxServices) {
  const cause = causeId === undefined ? undefined : sourceRef(tx, causeId);
  const origin = causeKind === 'message' && cause ? messageOrigin(tx, cause.sourceId) : undefined;
  if (causeKind === 'message' && !origin) fail('INVALID_ARGUMENT', 'params.causeId');
  const assignment = origin?.causeKind === 'assignment' && origin.causeId
    ? tx.readRow({ domain: 'assignments.assignment', id: origin.causeId })?.value as Assignment | undefined : undefined;
  const dispatch = origin && assignment?.origin.messageId === origin.messageId ? assignment : undefined;
  const canonical = dispatch ? sourceRef(tx, dispatch.assignmentId) : cause;
  const original = recordId === undefined ? undefined : originalRef(tx, recordId);
  if (recordId !== undefined) {
    if (!canonical || !original) fail('INVALID_ARGUMENT', 'params.recordId');
    const delivery = origin?.causeKind === 'assignment' && !dispatch && original.sourceId !== canonical.sourceId
      ? tx.readRow({ domain: 'assignments.delivery', id: original.sourceId })?.value as Delivery | undefined : undefined;
    const matchesDelivery = delivery && origin && delivery.assignmentId === origin.causeId && delivery.mail.messageId === origin.messageId;
    if (matchesDelivery ? !isDeepStrictEqual(original.holder, canonical.holder)
      : original.sourceId !== canonical.sourceId || (origin && originalId(canonical) !== recordId)) {
      fail('INVALID_ARGUMENT', 'params.recordId');
    }
  }
  // The prior engine reads these same rows. Only put public links in ordinary
  // mailbox, inbox, activity and command receipts, including on rollback.
  const publicReader: ConversationViewer = { author: { ...tx.world, kind: 'system', subjectId: 'owner-inbox' } };
  if ([cause, canonical, original].some(ref => ref && !services.canReadSource(tx, publicReader, ref))) {
    fail('ACCESS_DENIED', 'params.source');
  }
  return origin ? original ?? { holder: origin.holder, sourceId: origin.sourceId } : undefined;
}

function postingMembership(tx: TransactionReader, conversationId: string, to?: RoleAddress, origin?: Pick<InboxOrigin, 'memberVersion'>) {
  const stored = tx.readRow(membershipRef(conversationId));
  const current = stored && { version: stored.version, value: stored.value as ConversationMembership };
  if (origin && current?.value.kind && to && !current.value.members.some(member => memberKey(member) === memberKey(asMember(to)))) {
    const historical = tx.readRow(membershipVersionRef(conversationId, origin.memberVersion))?.value as MembershipSnapshot | undefined;
    if (historical?.kind) return { version: historical.memberVersion, value: historical };
  }
  return current;
}

function activeAttempt(tx: TransactionReader, caller: SessionCaller, sender: MessageAuthor, role: RoleAddress) {
  const session = caller.session;
  const attempt = session && memberKey(sender) === memberKey(asMember(role)) && isDeepStrictEqual(session.role, role)
    ? occupancyOf(tx, role).attempt : undefined;
  if (attempt && !attempt.terminalSourceId && attempt.state !== 'terminated' && attempt.state !== 'released' &&
      isDeepStrictEqual(attempt.tree, session?.tree) && isDeepStrictEqual(attempt.binding.round.role, role)) return attempt;
}

function post(tx: TransactionReader, commandId: string, caller: SessionCaller, sender: MessageAuthor, role: RoleAddress, recipient: MessageAuthor,
  params: Pick<Message, 'messageId' | 'conversationId' | 'body' | 'causeKind' | 'causeId'>,
  scope: ExecutionScope, directory: ReturnType<typeof workDirectory>, occurredAtMs: number,
  replyTo?: RecordSourceRef, origin?: Pick<InboxOrigin, 'memberVersion'>) {
  const to = asRole(recipient);
  const membership = postingMembership(tx, params.conversationId, to, origin);
  const recipients = to ? [to] : [];
  const replyId = origin && params.causeKind === 'message' ? params.causeId : undefined;
  const reply = replyId && { replyToMessageId: replyId,
    threadId: String(tx.readRow({ domain: 'conversations.thread', id: replyId })?.value.threadId ?? replyId) };
  const { workspace, roots } = directory;
  const sent = sendMessage({ protocolMajor: 1, method: 'conversation.send', commandId, target: tx.world,
    params: { ...params, ...scope, workspace, recipients, mentions: recipients } },
  { sender, workspace, roots, ...(reply && { reply }), ...(membership && { membership }), commitSequence: tx.commitSequence,
    hasRole: address => hasRole(tx, address), closed: address => isClosedWorker(tx, address) });
  const attempt = activeAttempt(tx, caller, sender, role);
  const round = attempt?.binding.round;
  tx.noteMemoryContext?.(params.messageId, {
    occurredAtMs,
    ...(round && attempt && { round, settingsVersion: attempt.binding.settingsVersion }),
    ...(replyTo && { replyTo }),
  });
  ensureFreshMailDelivery(tx, sent.message, commandId, sent.wakeRecipients);
  const wakes = sent.wakeRecipients.flatMap(address => markMailPending(sent.message, address, tx.readRow(mailWakeupRef(address))?.version ?? 0).rows);
  const queued = sent.wakeRecipients.map(address => recordDelivery(tx, queuedDelivery(sent.message, address)));
  const rows: NonNullable<DomainChanges['rows']> = [...sent.changes.rows, ...wakes, ...queued.flatMap(change => change.rows)];
  return { message: sent.message, rows, events: [...sent.changes.events, ...queued.flatMap(change => change.events)] };
}

const pendingQuestion = (id: string) => ({ domain: 'owner-inbox.pendingQuestion', id });

function itemDecision(tx: TransactionReader, request: Open | Reply, item: InboxItem, version: number,
  kind: string, recipient: MessageAuthor, mail: Pick<ReturnType<typeof post>, 'rows' | 'events'>, itemRows: NonNullable<DomainChanges['rows']>): CommandDecision<InboxItem> {
  const held = item.questionState === 'held';
  return { status: 'applied', result: item, changes: {
    rows: [...itemRows, ...mail.rows, ...(held || kind === 'skipped' ? [] : registerNotification(tx, item, version, recipient))],
    ...(item.status === 'resolved' && item.questionState && { deletes: [{ ref: pendingQuestion(item.itemId), expectedVersion: 1 }] }),
    events: [...mail.events, { eventId: JSON.stringify(['owner-inbox.item', item.itemId, version]),
      kind: held ? 'inbox.held' : 'inbox.' + kind, target: item.sourceRole, commandId: request.commandId, causeId: item.sourceId,
      data: { itemId: item.itemId, version, messageId: 'messageId' in request.params ? request.params.messageId : item.sourceId } }],
  } };
}

function open(tx: TransactionReader, request: Open, caller: SessionCaller, actor: MessageAuthor, services: InboxServices) {
  const { target, params, commandId } = request;
  const { recipient, conversationId, messageId, body, causeKind, causeId } = params;
  if (!hasRole(tx, target)) fail('INVALID_ARGUMENT', 'target.roleId');
  if (actor.kind === 'role' && memberKey(actor) !== memberKey(asMember(target))) fail('ACCESS_DENIED', 'target.roleId');
  const to = asRole(recipient);
  if (!sameWorld(tx.world, recipient) || (to ? !hasRole(tx, to) : recipient.kind !== 'owner') ||
      ('requestKind' in params && params.requestKind === 'decision' && to)) {
    fail('INVALID_ARGUMENT', 'params.recipient');
  }
  if (to && isClosedWorker(tx, to)) fail('INVALID_ARGUMENT', 'params.recipient', closedRecipientHint);
  const chat = tx.readRow(membershipRef(conversationId))?.value as ConversationMembership | undefined;
  if (chat?.kind && !chat.members.some(member => memberKey(member) === memberKey(actor))) fail('ACCESS_DENIED', 'params.conversationId');
  const replyTo = checkPublication(tx, params, services);
  const scope = assertSelectableExecutionScope(tx, seatExecutionScope(tx, target));
  const directory = workDirectory(tx, scope, target);
  const item = openQuestion(params, { role: target, conversationId, messageId }, scope, { commandId, commitSequence: tx.commitSequence });
  if (tx.readRow(inboxItemRef(item.itemId))) fail('WRITE_CONFLICT', 'params.itemId');
  const attempt = activeAttempt(tx, caller, actor, target);
  const card = request.method === 'inbox.ask' && !to;
  const occurredAtMs = (services.now ?? Date.now)();
  if (card && (messageOrigin(tx, messageId) || tx.readRow({ domain: 'memory.original', id: originalId(sourceRef(tx, messageId)) })))
    fail('WRITE_CONFLICT', 'conversations.message/' + messageId);
  if (attempt) item.round = attempt.binding.round;
  const mail = card ? undefined : post(tx, commandId, caller, actor, target, recipient, {
    conversationId, messageId, body, ...(causeKind !== undefined && { causeKind }), ...(causeId !== undefined && { causeId }),
  }, scope, directory, occurredAtMs, replyTo);
  const originValue: InboxOrigin = {
    messageId,
    conversationId,
    scope: scope.scope,
    worldId: scope.worldId,
    ...(scope.scope === 'node' && { scopeId: scope.scopeId }),
    workspace: mail?.message.workspace ?? directory.workspace,
    memberVersion: mail?.message.memberVersion ?? postingMembership(tx, conversationId)?.version ?? 0,
    sender: actor,
    commandId,
    holder: { deviceId: tx.world.deviceId, instanceId: tx.world.instanceId },
    sourceId: messageId,
  };
  const extra: NonNullable<DomainChanges['rows']>[number][] = [];
  if (card) {
    item.questionState = attempt ? 'held' : 'pending';
    const source = { ...originValue, recipients: [], commitSequence: tx.commitSequence, occurredAtMs,
      ...(causeId && { causeId }), ...(causeKind && { causeKind }), ...(replyTo && { replyTo }) };
    extra.push({ ref: { domain: 'owner-inbox.source', id: messageId }, expectedVersion: 0, next: { version: 1, value: source } },
      { ref: pendingQuestion(item.itemId), expectedVersion: 0, next: { version: 1, value: {
        roleId: target.roleId, ...(item.round && { attemptId: item.round.attemptId }),
      } } });
  }
  return itemDecision(tx, request, item, item.version, 'opened', recipient, mail ?? { rows: [], events: [] }, [
    ...extra,
    ...record(tx, item).rows,
    { ref: inboxOriginRef(item.itemId), expectedVersion: 0, next: { version: 1, value: originValue } },
  ]);
}

export function cardOriginal(item: InboxItem, source: Record<string, unknown>) {
  const replyTo = source.replyTo as RecordSourceRef | undefined;
  const record = originalRecord({ holder: source.holder as InstanceAddress, sourceId: item.sourceId,
    kind: replyTo ? 'reply' : 'message', body: item.body,
    role: item.sourceRole, author: source.sender as MessageAuthor, commandId: String(source.commandId),
    occurredAtMs: Number(source.occurredAtMs), conversationId: item.conversationId, scope: item.scope, worldId: item.worldId,
    ...(item.scopeId && { scopeId: item.scopeId }), ...(item.round && { round: item.round }),
    ...(typeof source.causeId === 'string' && { causeId: source.causeId }) });
  return { record, relations: replyTo ? [explicitRelation(record.recordId, 'reply', originalId(replyTo))] : [] };
}

export function finishQuestion(tx: TransactionReader, itemId: string, stopped: boolean): DomainChanges {
  const ref = inboxItemRef(itemId);
  const current = tx.readRow(ref)!;
  const item = current.value as InboxItem;
  if (!isQuestion(item) || item.status !== 'open' || (!stopped && item.questionState !== 'held')) return {};
  const version = current.version + 1;
  const next: InboxItem = { ...item, version, questionState: stopped ? 'stopped' : 'pending',
    ...(stopped && { status: 'resolved' }), ...(item.questionState === 'held' && { releasedSequence: tx.commitSequence }) };
  const source = tx.readRow({ domain: 'owner-inbox.source', id: item.sourceId })!.value;
  return {
    rows: [{ ref, expectedVersion: current.version, next: { version, value: next } },
      ...(stopped ? [] : registerNotification(tx, next, version, item.recipient))],
    ...(stopped && { deletes: [{ ref: pendingQuestion(itemId), expectedVersion: 1 }] }),
    events: [{ eventId: JSON.stringify(['owner-inbox.item', itemId, version]), kind: stopped ? 'inbox.stopped' : 'inbox.opened',
      target: item.sourceRole, commandId: String(source.commandId), causeId: item.sourceId, data: { itemId, version, messageId: item.sourceId } }],
  };
}

function reply(tx: TransactionReader, request: Reply, caller: SessionCaller, viewer: ConversationViewer, services: InboxServices) {
  const { commandId, params } = request;
  const ref = inboxItemRef(params.itemId);
  const current = tx.readRow(ref);
  const item = current?.value as InboxItem | undefined;
  const originRow = item ? (tx.readRow(inboxOriginRef(item.itemId))?.value as InboxOrigin | undefined) : undefined;
  if (!current || !item || !sameWorld(tx.world, item.sourceRole) ||
      (item.visibility === 'owner' && !isTrustedOwner(viewer)) ||
      !services.canReadSource(tx, viewer, { holder: originRow?.holder ?? tx.world, sourceId: item.sourceId })) {
    fail('ACCESS_DENIED', 'params.itemId');
  }
  if (!isQuestion(item)) fail('INVALID_ARGUMENT', 'params.itemId');
  if (item.status !== 'open' || item.questionState === 'held') fail('WRITE_CONFLICT', 'params.itemId');
  if (!originRow || !item.origin || originRow.messageId !== item.origin.messageId || originRow.conversationId !== item.conversationId) {
    fail('INVALID_ARGUMENT', 'params.itemId');
  }
  const original = originRow;
  if (params.causeKind !== 'message') fail('INVALID_ARGUMENT', 'params.causeKind');

  const actor = viewer.author;
  const from = asMember(item.sourceRole);
  let to: MessageAuthor;
  let conversationId = item.conversationId;
  let authorRole = asRole(actor) ?? item.sourceRole;
  let causeId = original.messageId;
  let response: Pick<ItemResponse, 'kind' | 'body' | 'invitee' | 'option'>;
  if (request.method === 'inbox.withdraw') {
    if (memberKey(actor) !== memberKey(original.sender)) fail('ACCESS_DENIED', 'params.itemId');
    to = item.recipient;
    response = { kind: 'withdraw', ...(request.params.reason !== undefined && { body: request.params.reason }) };
  } else {
    const reply = request.params;
    const ownerRecipient = item.recipient.kind === 'owner' && memberKey(item.recipient) === memberKey(actor);
    switch (reply.kind) {
      case 'skip': {
        if (!ownerRecipient || !isTrustedOwner(viewer)) fail('ACCESS_DENIED', 'params.kind');
        if (item.questionState !== 'pending' || item.sourceId !== reply.causeId) fail('WRITE_CONFLICT', 'params.itemId');
        const next: InboxItem = { ...item, version: item.version + 1, status: 'resolved', questionState: 'skipped' };
        return itemDecision(tx, request, next, item.version + 1, 'skipped', item.recipient, { rows: [], events: [] },
          [{ ref, expectedVersion: item.version, next: { version: item.version + 1, value: next } }]);
      }
      case 'forward':
        if (!ownerRecipient) fail('ACCESS_DENIED', 'params.kind');
        if (!hasRole(tx, reply.invitee)) fail('INVALID_ARGUMENT', 'params.invitee');
        if (isClosedWorker(tx, reply.invitee)) fail('INVALID_ARGUMENT', 'params.invitee', closedRecipientHint);
        to = asMember(reply.invitee);
        authorRole = reply.invitee;
        conversationId = 'owner/' + reply.invitee.roleId;
        response = { kind: 'forward', invitee: reply.invitee, ...(reply.body !== undefined && { body: reply.body }) };
        break;
      case 'opinion': {
        const invitations = (item.responses ?? []).filter(response => response.kind === 'forward' && response.invitee &&
          memberKey(asMember(response.invitee)) === memberKey(actor));
        if (!invitations.length) fail('ACCESS_DENIED', 'params.kind');
        const invitation = reply.causeId === original.messageId ? invitations[0] :
          invitations.find(response => response.mail.messageId === reply.causeId);
        if (!invitation) fail('INVALID_ARGUMENT', 'params.causeId');
        causeId = reply.causeId;
        to = invitation.author;
        conversationId = invitation.mail.conversationId;
        response = { kind: 'opinion', body: reply.body };
        break;
      }
      case 'answer':
      case 'decision':
        if (reply.kind === 'decision' ? !isTrustedOwner(viewer) || !ownerRecipient
          : item.kind === 'decision' || memberKey(item.recipient) !== memberKey(actor)) fail('ACCESS_DENIED', 'params.kind');
        if (reply.option !== undefined && !item.options?.includes(reply.option)) fail('INVALID_ARGUMENT', 'params.option');
        to = from;
        response = { kind: reply.kind, ...(reply.body !== undefined && { body: reply.body }),
          ...(reply.option !== undefined && { option: reply.option }) };
        break;
    }
  }

  if (!('messageId' in params) || params.causeId !== causeId) fail('INVALID_ARGUMENT', 'params.causeId');
  const replyTo = checkPublication(tx, params, services);
  if (request.method === 'inbox.withdraw' && item.questionState && !request.params.reason?.trim()) fail('INVALID_ARGUMENT', 'params.reason');
  const consult = response.kind === 'forward' || response.kind === 'opinion';
  const scope = consult
    ? (authorRole ? seatExecutionScope(tx, authorRole) : { scope: 'world' as const, worldId: tx.world.worldId })
    : seatExecutionScope(tx, item.sourceRole);
  // The original chat's committed directory still belongs to this reply if
  // the world later moves its preferred root.
  const directory = consult || !original.workspace ? workDirectory(tx, scope, authorRole)
    : { workspace: original.workspace, roots: [original.workspace] };
  const { messageId, causeKind, recordId } = params;
  const notice = response.kind === 'forward' ? `请就事项 ${item.itemId} 提供意见。`
    : response.kind === 'withdraw' ? `已撤回事项 ${item.itemId}。` : undefined;
  const body = [notice, response.option, response.body].filter(part => part !== undefined).join('\n');
  const mail = post(tx, commandId, caller, actor, authorRole, to, {
    conversationId, messageId, body, causeKind, causeId,
  }, scope, directory, (services.now ?? Date.now)(), replyTo, consult ? undefined : original);
  const next = appendResponse(item, {
    ...response, author: actor, mail: { role: asRole(to) ?? authorRole, conversationId, messageId },
    receipt: { commandId, commitSequence: tx.commitSequence }, causeKind, causeId, ...(recordId !== undefined && { recordId }),
  });
  return itemDecision(tx, request, next, next.version, response.kind, to, mail,
    [{ ref, expectedVersion: current.version, next: { version: next.version, value: next } }]);
}

export function inboxHandlers(services: InboxServices) {
  function handler<Result extends Record<string, unknown>>(
    decide: (tx: TransactionReader, wire: WireCommandEnvelope, caller: SessionCaller, viewer: ConversationViewer) => CommandDecision<Result>,
    versionedRow?: CommandHandler<Result>['versionedRow'],
  ): CommandHandler<Result> {
    return { ...(versionedRow && { versionedRow }), decide(tx, wire, caller): CommandDecision<Result> | FailedReceipt {
      try {
        if (!sameWorld(tx.world, wire.target as WorldAddress)) fail('INVALID_ARGUMENT', 'target');
        const viewer: ConversationViewer = { author: { ...tx.world, kind: caller.principal, subjectId: caller.subjectId },
          trustedOwner: services.trustedOwner(caller) };
        return decide(tx, wire, caller, viewer);
      } catch (error) {
        const issue = error as Partial<CommandError> & { hint?: unknown };
        if ((issue.code === 'INVALID_ARGUMENT' || issue.code === 'ACCESS_DENIED' || issue.code === 'WRITE_CONFLICT') && issue.location) {
          return { status: 'failed', commandId: wire.commandId, error: {
            code: issue.code, location: issue.location, retry: issue.retry ?? 'none', correlationId: wire.commandId,
          }, ...(typeof issue.hint === 'string' && { hint: issue.hint }) };
        }
        throw error;
      }
    } };
  }

  const ask = {
    ...handler((tx, wire, caller, viewer) => open(tx, wire as Open, caller, viewer.author, services)),
    projectResult: projectItemResult,
  };
  const respond = {
    ...handler((tx, wire, caller, viewer) => reply(tx, wire as Reply, caller, viewer, services),
      wire => inboxItemRef(String(wire.params.itemId))),
    projectResult: projectItemResult,
  };
  return {
    'inbox.ask': ask,
    'inbox.requestMaterial': ask,
    'inbox.reply': respond,
    'inbox.withdraw': respond,
    'notifications.configure': handler((tx, wire) => {
      const { params } = wire as CollaborationRequest<'notifications.configure'>;
      const { result, rows } = configureNotifications(tx, params);
      return { status: 'applied', result, changes: { rows } };
    }, wire => notificationSettingsRef(wire.target.worldId!)),
  };
}

// Internal wakes can commit a reminder without returning a public command
// receipt. Inspect the committed sequence, including rows changed by SQL triggers.
export function publishInboxChanges(writer: TransactionPort, changedAt: (sequence: number) => boolean,
  publish: (sequence: number) => void): TransactionPort {
  return { commit(command, caller, run) {
    let sequence: number | undefined;
    const receipt = writer.commit(command, caller, tx => run({ ...tx, apply(changes) {
      tx.apply(changes);
      if (changes.rows?.length) sequence = tx.commitSequence;
    } }));
    if (sequence !== undefined && changedAt(sequence)) publish(sequence);
    return receipt;
  } };
}

export const inboxReadDomains = ['owner-inbox.item', 'owner-inbox.time', 'owner-inbox.origin', 'memory.original', 'notifications.settings'] as const;

// The chat and inbox use the same projection over the same committed item rows.
export function inboxViews(tx: ReadRows, items: readonly InboxItem[], viewer: ConversationViewer, canRead: CanReadSource) {
  if (!sameWorld(tx.world, viewer.author)) fail('ACCESS_DENIED', 'target');
  function readableRecordId(recordId: string | undefined) {
    const source = recordId === undefined ? undefined : originalRef(tx, recordId);
    return source && canRead(viewer, source) ? source.recordId : undefined;
  }
  function visible(item: InboxItem): InboxItem | undefined {
    if (item.questionState === 'held') return;
    const savedOrigin = tx.readRow(inboxOriginRef(item.itemId))?.value as InboxOrigin | undefined;
    if (!sameWorld(tx.world, item.sourceRole) ||
        (item.visibility === 'owner' && !isTrustedOwner(viewer)) ||
        !canRead(viewer, { holder: savedOrigin?.holder ?? tx.world, sourceId: item.sourceId })) return;
    const { recordId, responses, ...rest } = item;
    const itemRecord = readableRecordId(recordId);
    return {
      ...projectInboxItem(tx, rest), ...(itemRecord !== undefined && { recordId: itemRecord }),
      ...(responses && { responses: responses.flatMap(({ recordId, ...response }) => {
        if (!canRead(viewer, sourceRef(tx, response.mail.messageId)) || !canRead(viewer, sourceRef(tx, response.causeId))) return [];
        const visibleRecord = readableRecordId(recordId);
        return { ...response, ...(visibleRecord !== undefined && { recordId: visibleRecord }) };
      }) }),
    };
  }
  const read = (itemId: string) => {
    const item = items.find(item => item.itemId === itemId);
    return item && visible(item);
  };
  function agentCard(item: InboxItem) {
    if (!agentItem(item)) return false;
    // A grant decision links to the mail that started the round. Its sender
    // authored the card only when the same command created both records.
    if (!item.recipient || !item.origin || !item.receipt) return true;
    const savedOrigin = tx.readRow(inboxOriginRef(item.itemId))?.value as InboxOrigin | undefined;
    return savedOrigin?.commandId !== item.receipt.commandId || savedOrigin.sender.kind === 'role';
  }
  function belongsInInbox(item: InboxItem) {
    return agentCard(item) && !(viewer.author.kind === 'owner' && item.recipient?.kind === 'role');
  }
  function card(item: InboxItem) {
    return agentCard(item) ? visible(item) : undefined;
  }
  function list(params: ListInboxParams = {}) {
    if (params.worldId !== undefined && params.worldId !== tx.world.worldId) fail('INVALID_ARGUMENT', 'params.worldId');
    if (params.cursor !== undefined) fail('INVALID_ARGUMENT', 'params.cursor');
    return items.filter(item => belongsInInbox(item) &&
      (params.scope === undefined || params.scope === item.scope) &&
      (params.scope !== 'node' || params.scopeId === undefined || params.scopeId === item.scopeId)).flatMap(item => visible(item) ?? []);
  }
  return {
    read, list, card,
    agent(item: InboxItem) { return belongsInInbox(item) ? visible(item) : undefined; },
    system(item: InboxItem, eventData?: Record<string, unknown>) {
      if (agentItem(item)) return;
      const projected = visible(item);
      return projected && systemMessage(tx, projected, eventData);
    },
    inConversation(conversationId: string) {
      return items.flatMap(item => card(item) ?? []).filter(item => item.conversationId === conversationId ||
        item.responses?.some(response => response.mail.conversationId === conversationId));
    },
    notificationStatus: () => notificationStatus(tx),
    notification(intent: NotificationIntent) {
      if (memberKey(intent.target) !== memberKey(viewer.author)) return;
      const item = read(intent.itemId);
      const { settings } = notificationStatus(tx);
      if (item && belongsInInbox(item) && notifies(settings, item.kind, item.sourceRole.roleId)) return { intent, item, settings };
    },
  };
}
