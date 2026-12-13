import type { MessageDelivery } from '@rawdesk/contracts/intervention';
import type { HarnessSelection } from '@rawdesk/contracts/harness';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type WorldAddress, type ExecutionScope, type CommandError, type FailedReceipt, type Message, type MessageAuthor, type RequestEnvelope,
  type RoleAddress, type WireCommandEnvelope, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { ArtifactVersion, ArtifactVersionRef, Assignment, AssignmentAction, AssignmentParticipant, AssignmentState, AssignmentView, Delivery, LastDelivery, LastRework,
  PeerDeliverParams, PeerDispatchParams, RemoteAssignmentRef, RoleNotReadyReason, SessionToken, Todo, TodoGraph, Worker, WorkerList, WorkerView, Worktree } from '@rawdesk/contracts/work';
import { sameInstance, type DirectDispatchParams, type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { RemoteDeliveryLink, PeerSendParams } from '@rawdesk/contracts/collaboration';
import { asMember, closedRecipientHint, directConversation, memberKey, sameWorld } from '@rawdesk/conversations/members';
import * as work from '@rawdesk/assignments/work';
import { followUpDispatches, graphOriginRef, graphRef, todoDispatchRef, todoRef, updateTodo } from '@rawdesk/assignments/todos';
import { queuedDelivery, recordDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { membershipRef, replyRoute, sendMessage, withinWorkspace, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { assignOccupant, type OccupantSettings } from '@rawdesk/occupancy/attempt';
import { closeOccupant, dispatchRef, dispatchStatus, occupancyOf, setDispatch } from '@rawdesk/occupancy/close-worker';
import { archiveWorker, canReceiveOffer, hasRole, isClosedWorker, spawnWorker } from '@rawdesk/organization/workers';
import { mailWakeupRef, markMailPending } from '@rawdesk/wakeups/mail';
import { groupFields, organizationObject, roleAssignmentRelations, validateGroupSelection } from '@rawdesk/organization/relations';
import { readNodeScopeCapabilities } from '@rawdesk/organization/world';
import { appointCreatedRole, organizationReadPort } from './organization-commands.js';
import { enforceConstraints, subjectOrgId, type ConstraintPort } from './constraint-port.js';
import { admitRound } from './admit-round.js';
import { ensureFreshMailDelivery, recordedAssignmentAction, type CollaborationRequest } from './collaboration-ports.js';
import type { CommandHandler } from './execute.js';
import type { AuthenticatedCaller, DomainChanges, RowRef, TransactionReader, VersionedRow, WriteTransaction } from './ports.js';
import type { ArtifactPort, SessionCallPort, WorkerPort, WorkRequest } from './work-ports.js';
import { enqueuePeerMail, joinMailChanges as combine, pairedRoute, peerChange, peerFailure, peerLetter, peerManifests,
  type PeerMailServices, type PeerRoute } from './peer-outbox.js';
import { readPeerAssignment, rememberPeerAssignment, remoteAssignmentKey } from './peer-inbox.js';

export { acknowledgePeerMail, cancelPeerSend, preparePeerSend, type PeerIntent, type PeerMailIndex, type PeerMailServices,
  type PeerRoute } from './peer-outbox.js';
export { receivePeerMail, lookupPeerAcknowledgement, readPeerAssignment } from './peer-inbox.js';

export type RoleReadinessResult =
  | { ready: true }
  | { ready: false; reasonCode: RoleNotReadyReason; reason: string; retryAtMs?: number };

interface AssignmentServices {
  // Resolve the installed settings for the selected role and execution device inside the writer.
  settingsFor(tx: TransactionReader, worker: Worker, deviceId: string, request?: WorkRequest<'organization.spawnWorker'>,
    creator?: SessionToken): FailedReceipt | Omit<OccupantSettings, 'sessionId' | 'scope' | 'worldId' | 'scopeId'> & { selection?: HarnessSelection; changes?: DomainChanges };
  sessions: Pick<SessionCallPort, 'revoke'>;
  artifacts: Pick<ArtifactPort, 'registered'>;
  peerMail?: PeerMailServices;
  executionDelivery?(tx: TransactionReader, wire: WireCommandEnvelope, caller: AuthenticatedCaller, delivery: Delivery): DomainChanges;
  roleReadiness?(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope): RoleReadinessResult;
  constraints?: ConstraintPort;
}

function invalid(location: string, message = location) {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENT', retry: 'correctInput', location });
}

type OwnerFields = { scope?: 'world' | 'node'; worldId?: string; scopeId?: string };

export function workScope(tx: TransactionReader, fields: OwnerFields, role?: RoleAddress): ExecutionScope {
  const worldId = tx.world.worldId;
  if (fields.scope === undefined && fields.worldId === undefined && fields.scopeId === undefined) {
    return role ? seatExecutionScope(tx, role) : { scope: 'world', worldId };
  }
  try { return readExecutionScope(worldId, fields); }
  catch { throw invalid('params.scope'); }
}

export function assertSelectableExecutionScope(tx: TransactionReader, owner: ExecutionScope, location = 'params.scope.scopeId') {
  if (owner.scope !== 'node') return owner;
  const caps = readNodeScopeCapabilities(tx, owner.scopeId);
  if (!caps || caps.archived || !caps.canCarryExecutionScope) throw invalid(location);
  return owner;
}

export function validateGroupForTargets(tx: TransactionReader, fallbackScope: ExecutionScope,
  selection: Parameters<typeof validateGroupSelection>[2], targets: RoleAddress[]) {
  if (!targets.length) {
    validateGroupSelection(tx, fallbackScope, selection, []);
    return;
  }
  for (const target of targets) {
    validateGroupSelection(tx, seatExecutionScope(tx, target), selection, [target]);
  }
}

export function workDirectory(tx: TransactionReader, owner: ExecutionScope, role?: RoleAddress, selected?: WorkspaceRef,
  extraRoots?: readonly WorkspaceRef[]) {
  const office = organizationReadPort.office(tx)?.value;
  const node = owner.scope === 'node' ? organizationReadPort.roots(tx, owner)?.value : undefined;
  if (owner.scope === 'node' && !node?.preferredRoot &&
      !tx.readRow({ domain: 'organization.node', id: owner.scopeId })) throw invalid('params.scopeId');
  const roots = [...(node?.roots.map(entry => entry.workspace) ?? []), ...(office ? [office] : [])];
  const accepted = extraRoots?.length ? [...roots, ...extraRoots] : roots;
  const registered = (ref: WorkspaceRef) => accepted.some(root => withinWorkspace(root, ref));
  const seat = role && organizationObject(tx, { kind: 'role', id: role.roleId });
  const preferred = seat?.values.executionScope &&
    isDeepStrictEqual(readExecutionScope(tx.world.worldId, seat.values.executionScope), owner)
    ? seat.values.defaultRoot : undefined;
  const workspace = selected ?? (preferred && roots.some(root => withinWorkspace(root, preferred)) ? preferred : node?.preferredRoot ?? office);
  if (!workspace || !registered(workspace)) throw invalid('params.workspace');
  return { workspace, roots: accepted };
}

function requireRole(tx: TransactionReader, caller: AuthenticatedCaller, role: RoleAddress) {
  ownRole(caller, role);
  if (!hasRole(tx, role)) throw invalid('target.roleId');
}

function ownRole(caller: AuthenticatedCaller, role: RoleAddress) {
  if (caller.principal === 'role' && caller.subjectId !== role.roleId) {
    throw Object.assign(new Error('target.roleId'), { code: 'ACCESS_DENIED', location: 'target.roleId', retry: 'none' });
  }
}

function author(tx: TransactionReader, caller: AuthenticatedCaller): MessageAuthor {
  return { ...tx.world, kind: caller.principal, subjectId: caller.subjectId };
}

function participant(tx: TransactionReader, role: RoleAddress, caller: AuthenticatedCaller): AssignmentParticipant {
  if (!hasRole(tx, role)) throw invalid('target.roleId');
  const self = caller.principal === 'role' && caller.subjectId === role.roleId;
  const token = self && 'session' in caller ? caller.session as SessionToken : undefined;
  const { current, attempt } = occupancyOf(tx, role, token !== undefined);
  if (typeof current?.occupancyGeneration !== 'number' || typeof current.sessionId !== 'string') {
    throw invalid('target.roleId');
  }
  if (self && (current.occupancyGeneration !== caller.sourceGeneration || (token && token.sessionId !== current.sessionId))) {
    throw Object.assign(new Error('session'), { code: 'ACCESS_DENIED', location: 'session', retry: 'none' });
  }
  const seat = { role, occupancyGeneration: current.occupancyGeneration };
  if (token && attempt && !attempt.terminalSourceId && isDeepStrictEqual(attempt.tree, token.tree) &&
      (attempt.state === 'starting' || attempt.state === 'inRound' || attempt.state === 'waitingOwner')) {
    return { ...seat, round: attempt.binding.round };
  }
  return seat;
}

// Mail remains pending during a pause. The wake executor calls this at redemption
// in the same transaction as the budget permit and send intent, including after resume.
export function admitWorkRound(...args: Parameters<typeof admitRound>) {
  const [tx, , round] = args;
  if (dispatchStatus(tx, round.role).paused) return { paused: true } as const;
  return admitRound(...args);
}

function workerPort(services: AssignmentServices) {
  return {
    spawn(tx, request, caller?: AuthenticatedCaller & { session?: SessionToken }) {
      if (caller?.principal === 'role' && 'selection' in request.params && request.params.selection?.permissionMode !== undefined)
        throw Object.assign(new Error('params.selection.permissionMode'), { code: 'ACCESS_DENIED', location: 'params.selection.permissionMode', retry: 'none' });
      const initiatorRole = request.target;
      const scope = seatExecutionScope(tx, initiatorRole);
      const spawnAuthor = caller ? author(tx, caller) : undefined;
      const worker = spawnWorker(tx, initiatorRole, request.params, scope, {
        commandId: request.commandId,
        ...(spawnAuthor && { author: spawnAuthor }),
      });
      const deviceId = request.params.deviceId ?? tx.world.deviceId;
      const profile = services.settingsFor(tx, worker.result, deviceId, request, caller?.session);
      if ('error' in profile) return profile;
      const { selection, changes, ...settings } = profile;
      if ('instanceId' in request.params && settings.execution.instanceId !== request.params.instanceId) throw peerFailure('PEER_IDENTITY_MISMATCH', 'params.instanceId');
      if (settings.execution.deviceId !== deviceId) throw invalid('params.deviceId');
      const workerScope = readExecutionScope(tx.world.worldId, worker.result);
      const placement = assignOccupant(tx, worker.result.role, { ...settings, sessionId: randomUUID(), ...workerScope }, 0);
      // settingsFor has already resolved the worker's launch selection against the creator or the requested placement.
      const appointment = selection ? appointCreatedRole(tx, request.commandId, worker.result.role, workerScope, selection, 1, selection) : { rows: [] };
      if ('error' in appointment) return appointment;
      return { result: worker.result, changes: combine(worker.changes, placement, changes ?? {}, appointment) };
    },
    close(tx, request) {
      const generation = request.params.occupancyGeneration ?? occupancyOf(tx, request.target, false).current?.occupancyGeneration;
      const workerVersion = request.expectedVersion ?? tx.readRow({ domain: 'organization.worker', id: request.target.roleId })?.version;
      if (typeof generation !== 'number' || typeof workerVersion !== 'number') {
        throw Object.assign(new Error('organization.worker'), {
          code: 'WRITE_CONFLICT', location: 'organization.worker', retry: 'reconcileFirst',
        });
      }
      const archived = archiveWorker(tx, request.target, workerVersion);
      const event = { kind: 'occupancy.closed', eventId: JSON.stringify(['occupancy.closed', request.target.roleId, generation]),
        commandId: request.commandId, target: request.target, data: { occupancyGeneration: generation } };
      return { result: archived.result, changes: combine({ events: [event] }, archived.changes, closeOccupant(tx, request.target, generation),
        services.sessions.revoke(tx, request.target, generation), leaveGroups(tx, request.target)) };
    },
    setDispatch(tx, request) {
      if (!hasRole(tx, request.target)) throw invalid('target.roleId');
      return setDispatch(tx, request.target, request.method === 'occupancy.pause', request.expectedVersion);
    },
  } satisfies WorkerPort;
}

// A closed Worker leaves every group it sat in, so the group no longer posts to it or shows it as a member.
// Its earlier messages stay; the membership history keeps who was there when.
function leaveGroups(tx: Pick<WriteTransaction, 'roleGroups' | 'readRow'>, role: RoleAddress): DomainChanges {
  const self = memberKey(asMember(role));
  return { rows: tx.roleGroups(role.roleId).flatMap(conversationId => {
    const row = tx.readRow(membershipRef(conversationId));
    const value = row?.value as ConversationMembership | undefined;
    if (!row || !value?.kind || !value.members.some(member => memberKey(member) === self)) return [];
    const members = value.members.filter(member => memberKey(member) !== self);
    return [{ ref: membershipRef(conversationId), expectedVersion: row.version, next: { version: row.version + 1, value: { ...value, members } } }];
  }) };
}

function mail(tx: TransactionReader, request: WireCommandEnvelope, sender: MessageAuthor, assignment: Assignment,
  message: { messageId: string; conversationId: string; body: string }, recipients: RoleAddress[], mentions: RoleAddress[]) {
  const membership = tx.readRow(membershipRef(message.conversationId));
  const owner = readExecutionScope(tx.world.worldId, assignment);
  const reply = request.method === 'assignments.deliver' && typeof request.params.replyToMessageId === 'string'
    ? replyRoute(tx, sender, request.params.replyToMessageId, { recipient: assignment.origin.role, assignmentId: assignment.assignmentId }).reply
    : undefined;
  const sent = sendMessage({
    protocolMajor: request.protocolMajor, commandId: request.commandId, method: 'conversation.send', target: tx.world,
    params: { ...message, ...owner, ...(request.method !== 'assignments.deliver' && groupFields(assignment)), recipients, mentions,
      ...(request.method !== 'assignments.deliver' && { workspace: assignment.workspace }), causeKind: 'assignment', causeId: assignment.assignmentId },
  }, {
    sender, ...(reply && { reply }),
    workspace: assignment.workspace, hasRole: role => hasRole(tx, role), closed: role => isClosedWorker(tx, role), commitSequence: tx.commitSequence,
    ...(membership && { membership: { version: membership.version, value: membership.value as ConversationMembership } }),
  });
  // Filing the origin copy of an open offer does not address a worker.
  const addressed = sent.wakeRecipients.filter(to => mentions.some(role => isDeepStrictEqual(role, to)));
  ensureFreshMailDelivery(tx, sent.message, request.commandId, addressed);
  return combine(sent.changes, ...addressed.flatMap(to => [
    markMailPending(sent.message, to, tx.readRow(mailWakeupRef(to))?.version ?? 0),
    recordDelivery(tx, queuedDelivery(sent.message, to)),
  ]));
}

type DispatchOrigin = { target: RoleAddress; sender: MessageAuthor; ownerFields: OwnerFields };

function hasOwnership(fields: OwnerFields) {
  return fields.scope !== undefined || fields.scopeId !== undefined || fields.worldId !== undefined;
}

function dispatchOwnership(tx: TransactionReader, target: RoleAddress, fields: OwnerFields) {
  const owner = assertSelectableExecutionScope(tx, workScope(tx, fields, target));
  return { owner, ownership: owner };
}

// An author already has the sent copy. Only the other addressed roles need a mailbox delivery.
function addressedParticipants(roles: RoleAddress[], sender: MessageAuthor) {
  return roles.filter(role => sender.kind !== 'role' || !sameWorld(role, sender) || role.roleId !== sender.subjectId);
}

type LocalDispatch = RequestEnvelope<'assignments.dispatch', RoleAddress,
  WorkRequest<'assignments.dispatch'>['params'] | (DirectDispatchParams & { conversationId?: never })>;

function dispatchAssignment(tx: TransactionReader, request: Omit<LocalDispatch, 'target'>,
  source: DispatchOrigin, peer?: { route: PeerRoute; services: PeerMailServices; attachments: ReturnType<typeof peerManifests> }) {
  if (!hasRole(tx, source.target)) throw invalid('target.roleId');
  const { offeredTo, body } = request.params;
  if (offeredTo && !peer && !canReceiveOffer(tx, offeredTo)) {
    throw Object.assign(invalid('params.offeredTo'), ...(isClosedWorker(tx, offeredTo) ? [{ hint: closedRecipientHint }] : []));
  }
  const fields = hasOwnership(request.params) ? request.params : source.ownerFields;
  const { owner, ownership } = dispatchOwnership(tx, source.target, fields);
  const directory = workDirectory(tx, owner, source.target, request.params.workspace);
  const selected = offeredTo && !peer && roleAssignmentRelations(tx, offeredTo, seatExecutionScope(tx, offeredTo), request.params);
  if (!offeredTo || peer) validateGroupSelection(tx, owner, request.params, []);
  const conversationId = offeredTo && !peer
    ? directConversation(asMember(source.target), [offeredTo], request.params.conversationId, tx.readRow)
    : request.params.conversationId;
  if (!conversationId) throw invalid('params.conversationId');
  const dispatch = work.dispatchOwned(source.target, ownership, request.commandId, { ...request.params, conversationId, ...(selected && groupFields(selected)) });
  const { origin } = dispatch.result;
  if (peer && offeredTo) {
    const participants: RemoteAssignmentRef['participants'] = [origin.role, offeredTo];
    const members = tx.readRow(membershipRef(origin.conversationId))?.value as ConversationMembership | undefined;
    for (const member of members?.members ?? []) {
      if (member.kind !== 'role' || (!sameWorld(member, tx.world) && !sameWorld(member, peer.route.target))) continue;
      const { deviceId, instanceId, worldId, subjectId: roleId } = member;
      const role = { deviceId, instanceId, worldId, roleId };
      if (!isClosedWorker(tx, role) && !participants.some(p => isDeepStrictEqual(p, role))) participants.push(role);
    }
    const original: RemoteAssignmentRef = { assignmentId: dispatch.result.assignmentId, origin, assignee: offeredTo,
      ownershipVersion: 1, participants };
    const letter = peerLetter(tx, request.commandId, source.sender, { ...owner, ...groupFields(dispatch.result), body,
      conversationId: origin.conversationId, messageId: origin.messageId, workspace: directory.workspace,
      recipients: addressedParticipants(participants, source.sender), mentions: [offeredTo], causeKind: 'assignment', causeId: original.assignmentId },
    directory, { address: peer.route.target });
    const out = enqueuePeerMail(tx, peer.services.index, peer.route,
      { kind: 'dispatch', original, message: letter.message, attachments: peer.attachments });
    const reference = rememberPeerAssignment({ original, assignment: dispatch.result, conversationId: origin.conversationId,
      memberVersion: letter.message.memberVersion });
    return { result: dispatch.result, remoteOriginal: original, changes: combine(dispatch.changes, letter.changes, { rows: [reference] }, out.changes) };
  }
  const recipients = offeredTo ? [offeredTo] : [origin.role];
  if (source.sender.kind === 'owner' && offeredTo && !isDeepStrictEqual(origin.role, offeredTo)) recipients.push(origin.role);
  const letter = mail(tx, { ...request, target: source.target }, source.sender, dispatch.result, { conversationId: origin.conversationId,
    messageId: origin.messageId, body }, recipients, offeredTo ? [offeredTo] : []);
  return { result: dispatch.result, changes: combine(dispatch.changes, letter) };
}

function assignmentAction(tx: TransactionReader, request: CollaborationRequest<'assignments.transfer' | 'assignments.withdraw'>,
  caller: AuthenticatedCaller) {
  requireRole(tx, caller, request.target);
  const actor = author(tx, caller);
  const recorded = recordedAssignmentAction(tx, request, actor);
  if (recorded) return recorded;
  const { actionId, assignmentId, reason } = request.params;
  const toRole = request.method === 'assignments.transfer' ? request.params.toRole : undefined;
  if (toRole && !canReceiveOffer(tx, toRole)) {
    throw Object.assign(invalid('params.toRole'), ...(isClosedWorker(tx, toRole) ? [{ hint: closedRecipientHint }] : []));
  }
  if (toRole) {
    const { assignment } = work.readAssignment(tx, assignmentId);
    roleAssignmentRelations(tx, toRole, seatExecutionScope(tx, toRole), assignment);
  }
  // recordedAssignmentAction has checked the expected ownership version in this transaction.
  return work.recordAction(tx, { actionId, assignmentId, actor, reason,
    receipt: { commandId: request.commandId, commitSequence: tx.commitSequence } }, toRole);
}

export function needsExecutionDelivery(tx: Pick<TransactionReader, 'world'>, wire: WireCommandEnvelope,
  caller: AuthenticatedCaller, assignment: Assignment) {
  if (wire.method !== 'assignments.deliver' || 'original' in wire.params) return false;
  const p = wire.params as import('@rawdesk/contracts/work').DeliverParams;
  return !!p.attachments?.length || !!(p.reported?.commit || p.reported?.pullRequest || p.artifacts?.length) &&
    (!sameInstance(caller.source, tx.world) || assignment.workspace.ownerDeviceId !== tx.world.deviceId);
}

function registeredArtifacts(tx: TransactionReader, services: AssignmentServices, assignmentId: string, refs: readonly ArtifactVersionRef[]) {
  return refs.map(ref => {
    const item = services.artifacts.registered(tx, ref);
    if (!item || item.assignmentId !== assignmentId) throw invalid('params.artifacts');
    const tree = tx.readRow({ domain: 'workspaces.worktree', id: item.worktreeId })?.value as Worktree | undefined;
    if (!tree || !isDeepStrictEqual(tree.holder, ref.holder) || (tree.assignmentId && tree.assignmentId !== assignmentId))
      throw invalid('params.artifacts');
    return item;
  });
}

function returnPeerDelivery(tx: TransactionReader, services: AssignmentServices, commandId: string, params: PeerDeliverParams,
  sender: AssignmentParticipant, caller: AuthenticatedCaller) {
  ownRole(caller, sender.role);
  const { original, delivery } = params;
  const saved = readPeerAssignment(tx, original);
  if (delivery.assignmentId !== original.assignmentId || !isDeepStrictEqual(sender.role, original.assignee))
    throw peerFailure('ACCESS_DENIED', 'params.original.assignee');
  const { route, services: peer } = pairedRoute(tx, services.peerMail, original.origin.role);
  const initiator = author(tx, caller);
  const artifacts = registeredArtifacts(tx, services, original.assignmentId, delivery.artifacts);
  const filed = work.deliver(saved.assignment, undefined, sender, initiator, commandId, original.ownershipVersion, delivery, artifacts).result;
  const owner = seatExecutionScope(tx, sender.role);
  const assets = [...params.attachments ?? []];
  for (const { ref } of artifacts) {
    if (!assets.some(asset => isDeepStrictEqual(asset.version, ref))) assets.push({ version: ref, scope: owner });
  }
  const attachments = peerManifests(tx, caller, peer, assets);
  const recipients = [...original.participants];
  if (!recipients.some(r => isDeepStrictEqual(r, original.origin.role))) recipients.push(original.origin.role);
  const addressed = addressedParticipants(recipients, initiator).filter(role => !isClosedWorker(tx, role));
  const letter = peerLetter(tx, commandId, initiator, { ...owner, conversationId: saved.conversationId,
    messageId: delivery.messageId, body: delivery.body, recipients: addressed, mentions: [original.origin.role],
    causeKind: 'assignment', causeId: remoteAssignmentKey(original) }, workDirectory(tx, owner, sender.role), { address: route.target }, saved.memberVersion);
  const out = enqueuePeerMail(tx, peer.index, route, { kind: 'delivery', original, delivery: filed, attachments,
    message: { ...letter.message, causeId: original.assignmentId, conversationId: original.origin.conversationId } });
  return { status: 'received' as const, result: out.result, changes: combine(letter.changes, out.changes, {
    rows: [peerChange('assignments.peerDelivery', filed.deliveryId, { original, delivery: filed, messageId: delivery.messageId })],
  }) };
}

// Ownership and review are separate. A review is tied to one delivery and can only
// be recorded by the dispatching role, never by completing a worker turn.
const lastDelivery = (id: string) => ({ domain: 'assignments.lastDelivery', id });
const lastRework = (id: string) => ({ domain: 'assignments.lastRework', id });

function currentDelivery(last: LastDelivery, version: number, state?: AssignmentState) {
  return state?.status !== 'withdrawn' && last.stateVersion === (state?.version ?? 0) && last.assignmentVersion === version;
}

function reviewState(last: LastDelivery, version: number, state: AssignmentState | undefined, returned: LastRework | undefined,
  todos: Todo[]): NonNullable<LastDelivery['review']> {
  if (!currentDelivery(last, version, state)) {
    return state?.status !== 'withdrawn' && last.stateVersion === (state?.version ?? 0) &&
      returned?.deliveryId === last.deliveryId && returned.assignmentVersion > last.assignmentVersion ? 'returned' : 'superseded';
  }
  return todos.some(t => t.todoId === 'accept:' + last.deliveryId && t.status === 'accepted') ? 'accepted' : 'pending';
}

// Only the latest delivery can acquire a new acceptance. The assignment and
// ownership rows advance independently, including on rework and transfer.
export function assignmentRevision(tx: Pick<TransactionReader, 'readRow'>, assignmentId: string) {
  const assignment = tx.readRow(work.assignmentRef(assignmentId));
  if (!assignment) return;
  const state = work.readState(tx, assignmentId);
  const last = tx.readRow(lastDelivery(assignmentId))?.value as LastDelivery | undefined;
  const accepted = last && currentDelivery(last, assignment.version, state) &&
    tx.readRow(todoRef({ assignmentId, todoId: 'accept:' + last.deliveryId }))?.value.status === 'accepted';
  return { assignmentId, version: assignment.version, stateVersion: state?.version ?? 0,
    ...(accepted && { acceptedDeliveryId: last.deliveryId }) };
}

function putTodo(tx: TransactionReader, request: CollaborationRequest<'assignments.putTodo'>, caller: AuthenticatedCaller,
  services: AssignmentServices) {
  requireRole(tx, caller, request.target);
  const todo = request.params;
  const { assignmentId } = todo;
  const { assignment, version } = work.readAssignment(tx, assignmentId);
  if (todo.todoId.startsWith('accept:')) {
    if (!isDeepStrictEqual(assignment.origin.role, request.target)) {
      throw Object.assign(new Error('target.roleId'), { code: 'ACCESS_DENIED', location: 'target.roleId', retry: 'none' });
    }
    const last = tx.readRow(lastDelivery(assignmentId))?.value as LastDelivery | undefined;
    const state = work.readState(tx, assignmentId);
    if (!last || !currentDelivery(last, version, state) ||
        todo.todoId !== 'accept:' + last.deliveryId) throw invalid('params.todoId');
    if (request.expectedVersion !== 0 || todo.status !== 'accepted' || !todo.acceptance?.trim()) throw invalid('params.acceptance');
    // Acceptance can cite only files actually attached to this delivery, never
    // evidence from a sibling assignment or an earlier (returned) version.
    if (todo.artifacts?.length) {
      const delivery = tx.readRow({ domain: 'assignments.delivery', id: last.deliveryId })?.value as Delivery | undefined;
      const receipt = tx.readRow({ domain: 'artifacts.deliveryReceipt', id: last.deliveryId })?.value;
      const attached = receipt?.assignmentId === assignmentId && receipt.deliveryId === last.deliveryId &&
        Array.isArray(receipt.attachments) ? receipt.attachments.map(item => item.version) : [];
      if (!delivery || delivery.assignmentId !== assignmentId ||
          !todo.artifacts.every(ref => delivery.artifacts.some(item => isDeepStrictEqual(item, ref)) ||
            attached.some(item => isDeepStrictEqual(item, ref)))) throw invalid('params.artifacts');
    }
    return updateTodo(todoRef(todo), { ...todo, source: assignment.origin }, 0);
  }
  if (todo.artifacts) registeredArtifacts(tx, services, assignmentId, todo.artifacts);
  const ref = todoRef(todo);
  const saved = updateTodo(ref, todo, request.expectedVersion);
  const previous = tx.readRow(ref)?.value as Todo | undefined;
  const graph = tx.readRow(graphRef(assignmentId));
  const dispatches = followUpDispatches(todo, previous, graph?.value as TodoGraph | undefined);
  if (!dispatches.length) return saved;
  const origin = tx.readRow(graphOriginRef(assignmentId));
  if (!origin || origin.version !== graph?.version)
    throw invalid('params.status', '请重新保存依赖图，登记后续派单的来源岗位和作者');
  const source = origin.value as DispatchOrigin;

  // Several edges can send to the same chat or role in one commit. Resolve their
  // membership and wake versions against earlier writes in this same decision.
  const pending = new Map<string, VersionedRow>();
  const key = ({ domain, id }: RowRef) => JSON.stringify([domain, id]);
  const staged: TransactionReader = { ...tx, readRow(row) { return pending.get(key(row)) ?? tx.readRow(row); } };
  const changes: DomainChanges[] = [saved.changes];
  for (const dispatch of dispatches) {
    const intent = todoDispatchRef(assignmentId, dispatch.messageId);
    const prior = staged.readRow(intent);
    if (prior) {
      if (!isDeepStrictEqual(prior.value.dispatch, dispatch))
        throw invalid('params.status', '这个消息号已经派过另一份内容，请在依赖图里换新消息号');
      continue;
    }
    const next = dispatchAssignment(staged, { ...request, method: 'assignments.dispatch',
      params: { ...dispatch, causeId: dispatch.causeId ?? assignmentId } }, source);
    const value = { dispatch, assignmentId: next.result.assignmentId, commandId: request.commandId };
    const receipt = { ref: intent, expectedVersion: 0, next: { version: 1, value } };
    changes.push(next.changes, { rows: [receipt] });
    pending.set(key(intent), receipt.next);
    for (const row of next.changes.rows ?? []) pending.set(key(row.ref), row.next);
  }
  return { result: saved.result, changes: combine(...changes) };
}

function setGraph(tx: TransactionReader, request: CollaborationRequest<'assignments.setGraph'>, caller: AuthenticatedCaller) {
  const { target, params, expectedVersion } = request;
  requireRole(tx, caller, target);
  work.readAssignment(tx, params.assignmentId);
  const saved = updateTodo(graphRef(params.assignmentId), params, expectedVersion);
  const dispatches = params.edges.flatMap(edge => edge.dispatch ? [edge.dispatch] : []);
  if (!dispatches.length) return saved;

  // Implicit dispatch ownership belongs to the dispatching role's seat execution scope.
  const ownerFields = dispatches.some(dispatch => !hasOwnership(dispatch))
    ? dispatchOwnership(tx, target, {}).ownership : {};
  const origin: DispatchOrigin = { target, sender: author(tx, caller), ownerFields };
  const ref = graphOriginRef(params.assignmentId);
  return { result: saved.result, changes: combine(saved.changes, { rows: [{
    ref, expectedVersion: tx.readRow(ref)?.version ?? 0, next: { version: expectedVersion + 1, value: origin },
  }] }) };
}

type CollaborationMutation = 'assignments.transfer' | 'assignments.withdraw' | 'assignments.deliver' |
  'assignments.putTodo' | 'assignments.setGraph';
type LegacyMutation = 'organization.spawnWorker' | 'occupancy.close' | 'occupancy.pause' | 'occupancy.resume' |
  'assignments.dispatch' | 'assignments.delegate' | 'assignments.claim' | 'assignments.returnForRework';
type Mutation = LegacyMutation | CollaborationMutation;
type LocalMutationRequest<M extends Mutation> = ({
  [K in CollaborationMutation]: CollaborationRequest<K>;
} & {
  [K in LegacyMutation]: WorkRequest<K>;
})[M];
type PeerDispatch = RequestEnvelope<'assignments.dispatch', RoleAddress, PeerDispatchParams>;
type PeerDeliver = RequestEnvelope<'assignments.deliver', RoleAddress, PeerDeliverParams>;
type PeerSend = RequestEnvelope<'conversation.send', WorldAddress, PeerSendParams>;
type MutationRequest<M extends Mutation | 'conversation.send'> = M extends Mutation ? LocalMutationRequest<M> |
  (M extends 'assignments.dispatch' ? LocalDispatch | PeerDispatch : M extends 'assignments.deliver' ? PeerDeliver : never) : PeerSend;

function handler<M extends Mutation | 'conversation.send', Result extends Record<string, unknown>>(
  method: M, decide: (tx: WriteTransaction, request: MutationRequest<M>, caller: AuthenticatedCaller) =>
    { result: Result; changes: DomainChanges; status?: 'received' | 'applied' } | FailedReceipt, versionedRow?: (request: MutationRequest<M>) => RowRef,
): CommandHandler {
  return {
    ...(versionedRow && { versionedRow: wire => versionedRow(wire as MutationRequest<M>) }),
    decide(tx: WriteTransaction, wire, caller) {
      if (wire.method !== method) throw new Error('Wrong command handler');
      try {
        const decision = decide(tx, wire as MutationRequest<M>, caller);
        return 'error' in decision ? decision : { status: 'applied', ...decision };
      } catch (reason) {
        const err = reason as (Partial<CommandError> & { hint?: unknown }) | null;
        if (!err?.location || !err.retry ||
            (err.code !== 'WRITE_CONFLICT' && err.code !== 'INVALID_ARGUMENT' && err.code !== 'ACCESS_DENIED' &&
             err.code !== 'PEER_IDENTITY_MISMATCH')) throw reason;
        return { status: 'failed', commandId: wire.commandId, error: { code: err.code, location: err.location, retry: err.retry,
          correlationId: wire.commandId }, ...(typeof err.hint === 'string' && { hint: err.hint }) } satisfies FailedReceipt;
      }
    },
  };
}

// Register for the paired variant of conversation.send on the world writer.
export function peerSendHandler(services: PeerMailServices, constraints?: ConstraintPort): CommandHandler {
  return handler('conversation.send', (tx, wire, caller) => {
    const { message, destination, attachments } = wire.params;
    if (message.attachments !== undefined) {
      return { commandId: wire.commandId, status: 'failed',
        error: { code: 'INVALID_ARGUMENT', location: 'params.message.attachments', correlationId: wire.commandId, retry: 'correctInput' } };
    }
    const { route } = pairedRoute(tx, services, destination);
    const role = caller.principal === 'role' ? { ...tx.world, roleId: caller.subjectId } : undefined;
    if (role) requireRole(tx, caller, role);
    const owner = assertSelectableExecutionScope(tx, role
      ? seatExecutionScope(tx, role)
      : workScope(tx, hasOwnership(message) ? message : {}));
    const directory = workDirectory(tx, owner, role, message.workspace);
    const localMentions = (message.mentions ?? []).filter(r => sameWorld(tx.world, r));
    validateGroupForTargets(tx, owner, message, localMentions);
    const blocked = enforceConstraints(constraints, tx, caller, wire.commandId, {
      op: 'send',
      orgIds: [
        caller.principal === 'role' ? subjectOrgId(tx, { kind: 'role', id: caller.subjectId }) : undefined,
        ...localMentions.map(r => subjectOrgId(tx, { kind: 'role', id: r.roleId })),
      ],
      targetIds: localMentions.map(r => r.roleId),
    });
    if (blocked) return blocked;
    const letter = peerLetter(tx, wire.commandId, author(tx, caller), { ...message, ...owner }, directory, { address: route.target });
    const out = enqueuePeerMail(tx, services.index, route, { kind: 'message', message: letter.message,
      attachments: peerManifests(tx, caller, services, attachments) });
    return { status: 'received', result: out.result, changes: combine(letter.changes, out.changes) };
  }, wire => membershipRef(wire.params.message.conversationId));
}

function noteDispatchRound(tx: TransactionReader, caller: AuthenticatedCaller, origin: Assignment['origin']) {
  if (caller.principal !== 'role' || caller.subjectId !== origin.role.roleId) return;
  const session = (caller as AuthenticatedCaller & { session?: SessionToken }).session;
  const { attempt } = session && isDeepStrictEqual(session.role, origin.role) ? occupancyOf(tx, origin.role) : {};
  const round = attempt && !attempt.terminalSourceId && isDeepStrictEqual(attempt.tree, session?.tree) &&
    isDeepStrictEqual(attempt.binding.round.role, origin.role) ? attempt.binding.round : undefined;
  if (!round || !attempt) return;
  tx.noteMemoryContext?.(origin.messageId, { round, settingsVersion: attempt.binding.settingsVersion });
}

// params.to is a roleId of this world.
function delegateTarget(tx: TransactionReader, to: string): RoleAddress {
  const direct = { ...tx.world, roleId: to };
  if (!hasRole(tx, direct)) throw invalid('params.to');
  if (!canReceiveOffer(tx, direct)) {
    throw Object.assign(invalid('params.to'), ...(isClosedWorker(tx, direct) ? [{ hint: closedRecipientHint }] : []));
  }
  return direct;
}

// One commit for what a role otherwise does in three calls: spawn a temporary role, dispatch to it, and its claim.
// A temporary role created here exists for this task alone, so its claim is recorded with the dispatch and it can deliver
// as soon as it wakes. An existing role still claims for itself.
function delegate(tx: TransactionReader, request: WorkRequest<'assignments.delegate'>, caller: AuthenticatedCaller,
  workers: ReturnType<typeof workerPort>, services: AssignmentServices) {
  ownRole(caller, request.target);
  const { task, prompt, to, baseRoleId: requestedBaseRoleId, workspace } = request.params;
  if (to !== undefined && requestedBaseRoleId !== undefined) throw invalid('params.baseRoleId');
  const pending = new Map<string, VersionedRow>();
  const key = ({ domain, id }: RowRef) => JSON.stringify([domain, id]);
  const staged: TransactionReader = { ...tx, readRow(row) { return pending.get(key(row)) ?? tx.readRow(row); } };
  const stage = (changes: DomainChanges) => {
    for (const row of changes.rows ?? []) pending.set(key(row.ref), row.next);
    return changes;
  };
  const changes: DomainChanges[] = [];
  let worker: RoleAddress;
  if (to === undefined) {
    const initiatorRole = organizationObject(tx, { kind: 'role', id: caller.subjectId });
    const baseRoleId = requestedBaseRoleId ?? initiatorRole?.settings?.defaultHelperRoleId;
    if (!baseRoleId) throw invalid('params.baseRoleId');
    const spawned = workers.spawn(tx, { ...request, method: 'organization.spawnWorker',
      params: { baseRoleId, displayName: task } } as WorkRequest<'organization.spawnWorker'>, caller);
    if ('error' in spawned) return spawned;
    const blocked = enforceConstraints(services.constraints, tx, caller, request.commandId, {
      op: 'spawnWorker',
      orgIds: [initiatorRole?.orgId, subjectOrgId(tx, { kind: 'role', id: baseRoleId })],
      targetIds: [baseRoleId],
    });
    if (blocked) return blocked;
    changes.push(stage(spawned.changes));
    worker = spawned.result.role;
  } else {
    worker = delegateTarget(tx, to);
    if (isDeepStrictEqual(worker, request.target)) throw invalid('params.to');
    const blocked = enforceConstraints(services.constraints, tx, caller, request.commandId, {
      op: 'delegate',
      orgIds: [
        subjectOrgId(tx, { kind: 'role', id: caller.subjectId }),
        subjectOrgId(tx, { kind: 'role', id: worker.roleId }),
      ],
      targetIds: [worker.roleId],
    });
    if (blocked) return blocked;
  }
  const source = { target: request.target, sender: author(tx, caller), ownerFields: {} };
  // Same directory the dispatch would choose: the caller's selected root, else its node default, else the office.
  const owner = assertSelectableExecutionScope(staged, seatExecutionScope(staged, request.target));
  const directory = workDirectory(staged, owner, request.target, workspace);
  const sent = dispatchAssignment(staged, { ...request, method: 'assignments.dispatch',
    params: { offeredTo: worker, messageId: randomUUID(), body: task + '\n\n' + prompt, workspace: directory.workspace } }, source);
  changes.push(stage(sent.changes));
  noteDispatchRound(tx, caller, sent.result.origin);
  const { assignmentId, origin } = sent.result;
  if (to === undefined) changes.push(work.claim(staged, assignmentId, 1, request.commandId, participant(staged, worker, caller)).changes);
  const readiness = services.roleReadiness?.(staged, worker, seatExecutionScope(staged, worker));
  const seat = organizationObject(staged, { kind: 'role', id: worker.roleId });
  const rawName = seat?.values.displayName;
  const displayName = typeof rawName === 'string' && rawName.length > 0 ? rawName : (to === undefined ? task : worker.roleId);
  return {
    result: {
      worker,
      displayName,
      created: to === undefined,
      assignmentId,
      conversationId: origin.conversationId,
      claimed: to === undefined,
      ...(readiness && !readiness.ready && {
        reasonCode: readiness.reasonCode,
        reason: readiness.reason,
        ...(readiness.retryAtMs !== undefined && { retryAtMs: readiness.retryAtMs }),
      }),
    },
    changes: combine(...changes),
  };
}

// Install with execute() on the world writer. The shared command runtime owns CAS,
// replay and the receipt. A lost claim is reconciled by assignments.read on the original ID.
export function assignmentHandlers(services: AssignmentServices) {
  const workers = workerPort(services);
  const key = (request: { params: { assignmentId: string } }) => work.assignmentRef(request.params.assignmentId);
  return {
    'organization.spawnWorker': handler('organization.spawnWorker', (tx, request, caller) => {
      const spawned = workers.spawn(tx, request, caller);
      if ('error' in spawned) return spawned;
      const blocked = enforceConstraints(services.constraints, tx, caller, request.commandId, {
        op: 'spawnWorker',
        orgIds: [
          caller.principal === 'role' ? subjectOrgId(tx, { kind: 'role', id: caller.subjectId }) : undefined,
          subjectOrgId(tx, { kind: 'role', id: request.params.baseRoleId }),
        ],
        targetIds: [request.params.baseRoleId],
      });
      return blocked ?? spawned;
    }),
    'occupancy.close': handler('occupancy.close', workers.close, r => ({ domain: 'organization.worker', id: r.target.roleId })),
    'occupancy.pause': handler('occupancy.pause', workers.setDispatch, r => dispatchRef(r.target)),
    'occupancy.resume': handler('occupancy.resume', workers.setDispatch, r => dispatchRef(r.target)),
    'assignments.dispatch': handler<'assignments.dispatch', AssignmentView>('assignments.dispatch', (tx, request, caller) => {
      ownRole(caller, request.target);
      const source = { target: request.target, sender: author(tx, caller), ownerFields: {} };
      if ('dispatch' in request.params) {
        const { dispatch, attachments } = request.params;
        const peer = pairedRoute(tx, services.peerMail, dispatch.offeredTo);
        const sent = dispatchAssignment(tx, { ...request, params: dispatch }, source,
          { ...peer, attachments: peerManifests(tx, caller, peer.services, attachments) });
        const blocked = enforceConstraints(services.constraints, tx, caller, request.commandId, {
          op: 'delegate',
          orgIds: [caller.principal === 'role' ? subjectOrgId(tx, { kind: 'role', id: caller.subjectId }) : undefined],
          targetIds: [dispatch.offeredTo.roleId],
        });
        if (blocked) return blocked;
        noteDispatchRound(tx, caller, sent.result.origin);
        return { status: 'received', changes: sent.changes,
          result: { assignment: sent.result, remoteOriginal: sent.remoteOriginal!, version: 1, deliveries: [], worktrees: [],
            ...(attachments?.length && { attachments }) } };
      }
      const { result, changes } = dispatchAssignment(tx, { ...request, params: request.params }, source);
      const targetOrgId = result.offeredTo && sameWorld(result.offeredTo, tx.world)
        ? subjectOrgId(tx, { kind: 'role', id: result.offeredTo.roleId })
        : undefined;
      const blocked = enforceConstraints(services.constraints, tx, caller, request.commandId, {
        op: 'delegate',
        orgIds: [
          caller.principal === 'role' ? subjectOrgId(tx, { kind: 'role', id: caller.subjectId }) : undefined,
          targetOrgId,
        ],
        targetIds: result.offeredTo ? [result.offeredTo.roleId] : [],
      });
      if (blocked) return blocked;
      noteDispatchRound(tx, caller, result.origin);
      const readiness = result.offeredTo ? services.roleReadiness?.(tx, result.offeredTo, seatExecutionScope(tx, result.offeredTo)) : undefined;
      return {
        changes,
        result: {
          assignment: result,
          version: 1,
          deliveries: [],
          worktrees: [],
          ...(readiness && !readiness.ready && {
            reasonCode: readiness.reasonCode,
            reason: readiness.reason,
            ...(readiness.retryAtMs !== undefined && { retryAtMs: readiness.retryAtMs }),
          }),
        },
      };
    }),
    'assignments.delegate': handler('assignments.delegate', (tx, request, caller) => delegate(tx, request, caller, workers, services)),
    'assignments.claim': handler('assignments.claim', (tx, request, caller) => {
      ownRole(caller, request.target);
      const { assignment } = work.readAssignment(tx, request.params.assignmentId);
      roleAssignmentRelations(tx, request.target, seatExecutionScope(tx, request.target), assignment);
      return work.claim(tx, request.params.assignmentId, request.expectedVersion, request.commandId, participant(tx, request.target, caller));
    }, key),
    'assignments.transfer': handler('assignments.transfer', assignmentAction),
    'assignments.withdraw': handler('assignments.withdraw', assignmentAction),
    'assignments.deliver': handler<'assignments.deliver', Delivery | PeerMailRecord>('assignments.deliver', (tx, request, caller) => {
      const sender = participant(tx, request.target, caller);
      if ('original' in request.params) {
        if (request.params.delivery.attachments?.length) throw invalid('params.delivery.attachments');
        return returnPeerDelivery(tx, services, request.commandId, request.params, sender, caller);
      }
      const { assignmentId } = request.params;
      const { assignment, version } = work.readAssignment(tx, assignmentId);
      const claim = work.readClaim(tx, assignmentId);
      const state = work.readState(tx, assignmentId);
      const artifacts = registeredArtifacts(tx, services, assignmentId, request.params.artifacts);
      const initiator = author(tx, caller);
      const delivery = work.deliver(assignment, claim, sender, initiator, request.commandId, request.expectedVersion ?? version,
        request.params, artifacts, state);
      const ref = lastDelivery(assignmentId);
      const prior = tx.readRow(ref)?.version ?? 0;
      const latest = { rows: [{ ref, expectedVersion: prior, next: { version: prior + 1, value: {
        deliveryId: delivery.result.deliveryId, sender: sender.role, assignmentVersion: version + 1, stateVersion: state?.version ?? 0,
      } } }] };
      const { messageId, conversationId, role } = delivery.result.mail;
      const letter = mail(tx, request, initiator, assignment, { messageId, conversationId, body: request.params.body }, [role], [role]);
      if (needsExecutionDelivery(tx, request, caller, assignment)) {
        if (!services.executionDelivery) throw invalid('delivery.hostReceipt');
        const received = services.executionDelivery(tx, request, caller, delivery.result);
        return { result: delivery.result, changes: combine(delivery.changes, latest, letter, received) };
      }
      return { result: delivery.result, changes: combine(delivery.changes, latest, letter) };
    }, request => 'original' in request.params
      ? { domain: 'assignments.peerOriginal', id: remoteAssignmentKey(request.params.original) } : key({ params: request.params })),
    'assignments.returnForRework': handler('assignments.returnForRework', (tx, request, caller) => {
      requireRole(tx, caller, request.target);
      const { assignmentId, body } = request.params;
      const { assignment, version } = work.readAssignment(tx, assignmentId);
      const state = work.readState(tx, assignmentId);
      const last = tx.readRow(lastDelivery(assignmentId))?.value;
      // A directed delivery can precede a claim. Never infer a winner for an open offer,
      // override a transfer or resurrect a withdrawn assignment.
      const recipient = work.assignee(state, work.readClaim(tx, assignmentId)) ??
        (!state && last && isDeepStrictEqual(last.sender, assignment.offeredTo) ? assignment.offeredTo : undefined);
      if (!recipient) throw invalid('params.assignmentId');
      const reply = work.returnForRework(assignment, recipient, request.target, request.expectedVersion ?? version, request.params.messageId);
      const { messageId, conversationId, role } = reply.result;
      const letter = mail(tx, request, author(tx, caller), assignment, { messageId, conversationId, body }, [role], [role]);
      // A requested change may precede any delivery. Only bind an actual
      // delivery, and commit that link with the return letter and task version.
      const ref = lastRework(assignmentId);
      const prior = tx.readRow(ref)?.version ?? 0;
      const returned = typeof last?.deliveryId === 'string' ? { rows: [{ ref, expectedVersion: prior,
        next: { version: prior + 1, value: { deliveryId: last.deliveryId, assignmentVersion: version + 1, messageId } } }] } : {};
      return { result: reply.result, changes: combine(reply.changes, letter, returned) };
    }, key),
    'assignments.putTodo': handler('assignments.putTodo', (tx, request, caller) => putTodo(tx, request, caller, services),
      request => todoRef(request.params)),
    'assignments.setGraph': handler('assignments.setGraph', setGraph, request => graphRef(request.params.assignmentId)),
  } satisfies Record<Mutation, CommandHandler>;
}

type WorkRead = 'organization.listWorkers' | 'occupancy.dispatchStatus' | 'assignments.read';
export const workReadDomains = {
  'organization.listWorkers': ['organization.role', 'organization.worker', 'occupancy.current', 'occupancy.attempt', 'occupancy.dispatch'],
  'occupancy.dispatchStatus': ['organization.role', 'occupancy.dispatch'],
  'assignments.read': ['assignments.assignment', 'assignments.claim', 'assignments.state', 'assignments.action', 'assignments.todo',
    'assignments.graph', 'assignments.lastDelivery', 'assignments.lastRework', 'assignments.delivery', 'assignments.remoteDelivery', 'artifacts.version', 'workspaces.worktree', 'conversations.message', 'conversations.roundDelivery'],
} satisfies Record<WorkRead, string[]>;

type Snapshot = { watermark: number; rows: readonly { ref: RowRef; row: VersionedRow }[] };

// All joins use one committed world snapshot. The reader supplies Task-19's
// visibility-checked original-record lookup from the same snapshot.
export function workViews(snapshot: Snapshot, recordId: (source: Assignment | Delivery) => string | undefined) {
  const domains = new Map<string, Map<string, VersionedRow>>();
  for (const { ref, row } of snapshot.rows) {
    const rows = domains.get(ref.domain) ?? new Map<string, VersionedRow>();
    rows.set(ref.id, row);
    domains.set(ref.domain, rows);
  }
  const reader = { readRow: (ref: RowRef) => domains.get(ref.domain)?.get(ref.id) };
  function values<T>(domain: string) {
    return Array.from(domains.get(domain)?.values() ?? [], row => row.value as T);
  }

  return {
    'organization.listWorkers'(request: WorkRequest<'organization.listWorkers'>, connectionGeneration: number): WorkerList {
      if (request.params.cursor !== undefined) throw invalid('params.cursor');
      const workers = values<Worker>('organization.worker').map((worker): WorkerView => {
        const { role } = worker;
        const seat = reader.readRow({ domain: 'organization.role', id: role.roleId });
        const { current, attempt } = occupancyOf(reader, role);
        const generation = current?.occupancyGeneration;
        if (typeof seat?.value.displayName !== 'string' || (!worker.archived && typeof generation !== 'number')) {
          throw new Error('Missing placement for worker ' + role.roleId);
        }
        return { worker, displayName: seat.value.displayName, conversationId: 'owner/' + role.roleId,
          ...(!worker.archived && typeof generation === 'number' && { occupancyGeneration: generation }),
          occupancy: { role, paused: dispatchStatus(reader, role).paused, commitSequence: snapshot.watermark, ...(attempt && { attempt }) } };
      });
      return { workers, position: { snapshotId: request.commandId, target: request.target,
        filter: request.params, watermark: snapshot.watermark, complete: true, connectionGeneration } };
    },
    'occupancy.dispatchStatus'(request: WorkRequest<'occupancy.dispatchStatus'>) {
      if (!reader.readRow({ domain: 'organization.role', id: request.target.roleId })) throw invalid('target.roleId');
      return dispatchStatus(reader, request.target);
    },
    'assignments.read'(request: WorkRequest<'assignments.read'>): AssignmentView {
      const id = request.params.assignmentId;
      const { assignment, version } = work.readAssignment(reader, id);
      const claim = work.readClaim(reader, id);
      const state = work.readState(reader, id);
      const actions = values<AssignmentAction>('assignments.action').filter(action => action.assignmentId === id)
        .sort((a, b) => a.stateVersion - b.stateVersion);
      const todos = values<Todo>('assignments.todo').filter(todo => todo.assignmentId === id);
      const graph = reader.readRow(graphRef(id))?.value as TodoGraph | undefined;
      const deliveries = values<Delivery>('assignments.delivery').filter(d => d.assignmentId === id).map(delivery => {
        const artifacts = delivery.artifacts.map(ref => {
          const key = JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.artifactId, ref.version]);
          const item = reader.readRow({ domain: 'artifacts.version', id: key })?.value as ArtifactVersion | undefined;
          if (!item || item.assignmentId !== id || !isDeepStrictEqual(item.ref, ref)) throw new Error('Missing delivery artifact ' + key);
          return item;
        });
        const original = recordId(delivery);
        const message = reader.readRow({ domain: 'conversations.message', id: delivery.mail.messageId })?.value as Message | undefined;
        const link = reader.readRow({ domain: 'assignments.remoteDelivery', id: delivery.deliveryId })?.value as RemoteDeliveryLink | undefined;
        return { delivery, artifacts, ...(link?.assignmentId === id && { remoteSource: link.remoteSource }), ...(message && { message }), ...(original && { recordId: original }) };
      });
      const workers = [assignment.offeredTo, claim?.claimant.role, state?.assignee,
        ...actions.flatMap(action => [action.fromRole, action.toRole]), ...deliveries.map(d => d.delivery.sender.role)];
      const deliveredTrees = new Set(deliveries.flatMap(d => d.artifacts.map(a => a.worktreeId)));
      const worktrees = values<Worktree>('workspaces.worktree').filter(tree => tree.assignmentId === id ||
        deliveredTrees.has(tree.worktreeId) || (!tree.assignmentId && isDeepStrictEqual(tree.checkout.workspace, assignment.workspace) &&
          workers.some(worker => isDeepStrictEqual(tree.worker, worker))));
      const original = recordId(assignment);
      const queued = assignment.offeredTo && reader.readRow(roundDeliveryRef(assignment.origin.messageId, assignment.offeredTo))?.value as MessageDelivery | undefined;
      const issue = queued?.state === 'queued' && queued.reasonCode && queued.reason
        ? { reasonCode: queued.reasonCode, reason: queued.reason, ...(queued.retryAtMs !== undefined && { retryAtMs: queued.retryAtMs }) }
        : undefined;
      const last = reader.readRow(lastDelivery(id))?.value as AssignmentView['lastDelivery'];
      const returned = reader.readRow(lastRework(id))?.value as AssignmentView['lastRework'];
      return { assignment, version, worktrees, deliveries,
        ...(last && { lastDelivery: { deliveryId: last.deliveryId, assignmentVersion: last.assignmentVersion, stateVersion: last.stateVersion,
          review: reviewState(last, version, state, returned, todos) } }),
        ...(returned && { lastRework: returned }), ...issue, ...(claim && { claim }), ...(original && { recordId: original }),
        ...(state && { state }), ...(actions.length && { actions }), ...(todos.length && { todos }), ...(graph && { graph }) };
    },
  };
}
