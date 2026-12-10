import { getValidator } from '@rawdesk/contracts/devices/validate';
import { isDeepStrictEqual } from 'node:util';
import type { WorldAddress, ExecutionScope, FactPosition, Message, RecipientReceipt, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { checkInboundPeerMail, peerCommandKey, type AuthenticatedMailLink, type PeerAttachmentEvidence,
  type PeerMailAcknowledgement, type PeerMailContent, type PeerMailEnvelope, type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { Assignment, Delivery, RemoteAssignmentRef } from '@rawdesk/contracts/work';
import * as work from '@rawdesk/assignments/work';
import { closedRecipientHint, sameWorld } from '@rawdesk/conversations/members';
import { groupFields } from '@rawdesk/organization/relations';
import { canReceiveOffer, isClosedWorker } from '@rawdesk/organization/workers';
import { execute } from './execute.js';
import { checkPeerAudience, joinMailChanges, peerChange, peerFailure, peerLetter, type PeerMailIndex } from './peer-outbox.js';
import type { DomainChanges, TransactionPort, TransactionReader, WriteTransaction } from './ports.js';

type Content = PeerMailContent;
// The receiving world's device record of one letter. completedPosition is its whole-letter terminal state.
export type PeerFiledLetter = { messageId: string; sourceMessageId: string; workspace?: WorkspaceRef;
  attachments: PeerAttachmentEvidence[]; manifests: PeerMailContent['attachments']; completedPosition?: FactPosition };
type InboxDirectory = (tx: TransactionReader, recipient: RoleAddress | undefined, original?: Assignment) =>
  { owner: ExecutionScope; workspace: WorkspaceRef; roots: WorkspaceRef[] };

export function remoteAssignmentKey({ origin: { role }, assignmentId }: RemoteAssignmentRef) {
  return JSON.stringify([role.deviceId, role.instanceId, role.worldId, assignmentId]);
}

export type PeerAssignment = { original: RemoteAssignmentRef; assignment: Assignment; conversationId: string; memberVersion: number };

export function rememberPeerAssignment(value: PeerAssignment) {
  return { ref: { domain: 'assignments.peerOriginal', id: remoteAssignmentKey(value.original) }, expectedVersion: 0,
    next: { version: value.original.ownershipVersion, value } };
}

export function readPeerAssignment(tx: TransactionReader, original: RemoteAssignmentRef) {
  const row = tx.readRow({ domain: 'assignments.peerOriginal', id: remoteAssignmentKey(original) });
  const saved = row?.value as PeerAssignment | undefined;
  if (!saved || !isDeepStrictEqual(saved.original, original)) throw peerFailure('WRITE_CONFLICT', 'params.original');
  return saved;
}

function includesRole(roles: readonly RoleAddress[], role: RoleAddress) {
  return roles.some(r => isDeepStrictEqual(r, role));
}

function addressesParticipants(
  message: Content['message'],
  participants: RoleAddress[],
  sendingRole: RoleAddress,
  mayOmitWorld?: WorldAddress,
) {
  // A role already has its sent copy. When the owner acts, that role needs a recipient copy too.
  // On return delivery, the sender's world may also omit a bystander Worker it has since closed.
  return participants.every(role => includesRole(message.recipients, role) ||
      (message.sender.kind === 'role' && isDeepStrictEqual(role, sendingRole)) ||
      (mayOmitWorld !== undefined && sameWorld(role, mayOmitWorld) && !isDeepStrictEqual(role, sendingRole))) &&
    message.recipients.every(role => includesRole(participants, role));
}

function checkOriginal(content: Content) {
  const { original, message } = content;
  if (!original || message.causeKind !== 'assignment' || message.causeId !== original.assignmentId ||
      message.conversationId !== original.origin.conversationId || !includesRole(original.participants, original.assignee) ||
      !includesRole(original.participants, original.origin.role)) {
    throw peerFailure('INVALID_ARGUMENT', 'peer.original');
  }
  return original;
}

function incomingDispatch(tx: TransactionReader, mail: PeerMailRecord, content: Content) {
  const original = checkOriginal(content);
  const { origin, assignee, participants } = original;
  const { message } = content;
  if (!sameWorld(origin.role, mail.source) || !sameWorld(assignee, tx.world) ||
      !canReceiveOffer(tx, assignee) || message.sender.kind === 'system' ||
      (message.sender.kind === 'role' && message.sender.subjectId !== origin.role.roleId) ||
      message.messageId !== origin.messageId || !includesRole(message.recipients, assignee) ||
      !isDeepStrictEqual(message.mentions, [assignee]) || !message.workspace ||
      !addressesParticipants(message, participants, origin.role)) {
    throw peerFailure('INVALID_ARGUMENT', 'peer.dispatch');
  }
  const { deviceId, instanceId, worldId } = origin.role;
  const conversationId = JSON.stringify([deviceId, instanceId, worldId, origin.conversationId]);
  const { scope, scopeId, groupId, relationId } = message;
  const assignment: Assignment = {
    assignmentId: original.assignmentId, origin, offeredTo: assignee,
    dispatchCommandId: mail.commandId, workspace: message.workspace, scope, worldId,
    ...(scope === 'node' && scopeId !== undefined && { scopeId }),
    ...(groupId && { groupId }), ...(relationId && { relationId }),
  };
  return { assignment, original, conversationId };
}

function incomingDelivery(tx: TransactionReader, mail: PeerMailRecord, content: Content, messageId: string) {
  const original = checkOriginal(content);
  const { message, delivery } = content;
  const { origin, assignmentId } = original;
  const round = delivery?.sender.round;
  if (!delivery || !sameWorld(origin.role, tx.world) || !sameWorld(original.assignee, mail.source) ||
      !isDeepStrictEqual(delivery.sender.role, original.assignee) || !isDeepStrictEqual(delivery.initiator, message.sender) ||
      message.sender.kind === 'system' || (message.sender.kind === 'role' && message.sender.subjectId !== original.assignee.roleId) ||
      (round && (message.sender.kind !== 'role' || !isDeepStrictEqual(round.role, delivery.sender.role) ||
        round.occupancyGeneration !== delivery.sender.occupancyGeneration)) ||
      delivery.assignmentId !== assignmentId || delivery.commandId !== mail.commandId ||
      !isDeepStrictEqual(delivery.mail, { ...origin, messageId: message.messageId }) ||
      !includesRole(message.recipients, origin.role) || !isDeepStrictEqual(message.mentions, [origin.role]) ||
      !addressesParticipants(message, original.participants, original.assignee, mail.source)) {
    throw peerFailure('INVALID_ARGUMENT', 'peer.delivery');
  }
  const saved = readPeerAssignment(tx, original);
  const { assignment, version } = work.readAssignment(tx, assignmentId);
  const claim = work.readClaim(tx, assignmentId);
  const state = work.readState(tx, assignmentId);
  const assignee = state ? state.assignee : claim?.claimant.role ?? assignment.offeredTo;
  if (!isDeepStrictEqual(assignment.origin, origin) || state?.status === 'withdrawn' || !isDeepStrictEqual(assignee, original.assignee) ||
      (state?.version ?? claim?.claimVersion ?? 1) !== original.ownershipVersion ||
      (delivery.claimVersion !== undefined && delivery.claimVersion !== claim?.claimVersion) ||
      (delivery.stateVersion !== undefined && delivery.stateVersion !== state?.version)) {
    throw peerFailure('WRITE_CONFLICT', 'peer.ownershipVersion');
  }
  // Keep the announced versions with the letter. The work ledger only accepts
  // versions already registered on this world; attachment receipt has its own lifecycle.
  const artifacts = delivery.artifacts.filter(ref => {
    if (!content.attachments.some(m => isDeepStrictEqual(m.asset.version, ref))) throw peerFailure('INVALID_ARGUMENT', 'peer.artifacts');
    const id = JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.artifactId, ref.version]);
    const local = tx.readRow({ domain: 'artifacts.version', id })?.value;
    return local?.assignmentId === assignmentId && isDeepStrictEqual(local.ref, ref);
  });
  const filed: Delivery = { ...delivery, mail: { ...delivery.mail, messageId }, artifacts };
  const changes: DomainChanges = { rows: [
    peerChange(work.assignmentRef(assignmentId).domain, assignmentId, assignment, version),
    peerChange('assignments.delivery', delivery.deliveryId, filed),
  ], events: [{ kind: 'assignments.delivered', eventId: delivery.deliveryId, target: origin.role, commandId: mail.commandId,
    causeId: assignmentId, data: { deliveryId: delivery.deliveryId, assignmentId, messageId } }] };
  return { assignment, changes, memberVersion: saved.memberVersion };
}

function fileIncoming(tx: TransactionReader, index: PeerMailIndex, envelope: PeerMailEnvelope, directory: InboxDirectory) {
  const { mail, content } = envelope;
  const { message } = content;
  if (index.receivedCommand(mail) !== undefined || tx.readRow(cancelledSequence(mail))) throw peerFailure('WRITE_CONFLICT', 'peer.sourceSequence');
  if (message.scope !== undefined && message.worldId !== mail.source.worldId)
    throw peerFailure('INVALID_ARGUMENT', 'peer.message.worldId');
  checkPeerAudience(content, tx.world);
  const id = peerCommandKey(mail);
  // Keep the public ID when no in-flight letter, memory mapping or pending supplement holds it. The same
  // source and generation cannot reuse its ID under another command; independent issuers get a local ID.
  const used = tx.readMessageOrigin!(message.messageId);
  if (used && sameWorld(used.sender, mail.source)) {
    const previous = peerCommandKey({ ...mail, commandId: used.commandId });
    if (tx.readRow({ domain: 'devices.peerLetter', id: previous })?.value.messageId === message.messageId)
      throw peerFailure('WRITE_CONFLICT', 'peer.messageId');
  }
  const localId = used ? peerCommandKey({ ...mail, commandId: message.messageId }) : message.messageId;
  if (used && tx.readMessageOrigin!(localId)) throw peerFailure('WRITE_CONFLICT', 'peer.messageId');
  const dispatch = content.kind === 'dispatch' ? incomingDispatch(tx, mail, content) : undefined;
  const delivery = content.kind === 'delivery' ? incomingDelivery(tx, mail, content, localId) : undefined;
  const localRecipients = message.recipients.filter(role => sameWorld(role, tx.world));
  const closedLocal = localRecipients.filter(role => isClosedWorker(tx, role));
  if (closedLocal.length > 0) {
    const mentionedClosed = message.mentions?.some(role => sameWorld(role, tx.world) && isClosedWorker(tx, role)) ?? false;
    if (mentionedClosed || closedLocal.length === localRecipients.length) {
      throw Object.assign(peerFailure('INVALID_ARGUMENT', 'peer.recipients'), { hint: closedRecipientHint });
    }
  }
  const activeRecipients = closedLocal.length > 0
    ? message.recipients.filter(role => !(sameWorld(role, tx.world) && isClosedWorker(tx, role)))
    : message.recipients;
  const localRole = content.original
    ? (delivery ? content.original.origin.role : content.original.assignee)
    : activeRecipients.find(role => sameWorld(role, tx.world));
  const home = directory(tx, localRole, delivery?.assignment);
  const { workspace, causeId, causeKind, mentions, body } = message;
  // The original letter retains the issuer's group. Only a group owned by this
  // world can select a local round; a return gets it from the actual assignment.
  const letter = peerLetter(tx, mail.commandId, message.sender, {
    ...home.owner, conversationId: dispatch?.conversationId ?? message.conversationId, messageId: localId, body, recipients: activeRecipients,
    ...(workspace && { workspace }), ...(delivery && groupFields(delivery.assignment)),
    ...(mentions && { mentions }), ...(causeKind && { causeKind }),
    ...(causeId && { causeId: dispatch ? remoteAssignmentKey(content.original!) : causeId }),
  }, home, { address: mail.source, ...(workspace && { workspace }) }, delivery?.memberVersion);
  const attachments: PeerAttachmentEvidence[] = content.attachments.map(m => ({ asset: m.asset, state: 'pending' }));
  const received = { ...mail, targetCommitSequence: tx.commitSequence };
  const changes = joinMailChanges(delivery?.changes ?? {}, letter.changes, { rows: [
    ...(dispatch ? [rememberPeerAssignment({ ...dispatch, memberVersion: letter.message.memberVersion })] : []),
    peerChange('devices.peerInbox', id, received),
    peerChange('devices.peerLetter', id, { messageId: localId, sourceMessageId: message.messageId,
      ...(workspace && { workspace }), attachments, manifests: content.attachments }),
  ], events: [{ kind: 'devices.deliveryChanged', eventId: JSON.stringify(['devices.peerInbox', id]),
    commandId: mail.commandId, target: tx.world, data: { mail: received, state: 'inFlight', attachments } }] });
  return { status: 'received' as const, result: { localId }, changes };
}

type Filed = { localId: string; acknowledgement?: PeerMailAcknowledgement };

// Reconcile a possibly sent cancellation without submitting the business command.
// A missing receipt is an observation on this connection, not proof that a prior send was cancelled.
export function lookupPeerAcknowledgement(tx: TransactionReader, index: PeerMailIndex,
  link: AuthenticatedMailLink, mail: PeerMailRecord): PeerMailAcknowledgement | undefined {
  if (!sameWorld(tx.world, link.target) || !sameWorld(mail.target, link.target) || !sameWorld(mail.source, link.source))
    throw peerFailure('PEER_IDENTITY_MISMATCH', 'peer.target');
  if (mail.sourceGeneration !== link.sourceGeneration) throw peerFailure('WRITE_CONFLICT', 'peer.sourceGeneration');
  const id = peerCommandKey(mail);
  const row = tx.readRow({ domain: 'devices.peerInbox', id });
  if (!row) return;
  const saved = row.value as PeerMailAcknowledgement['mail'];
  if (saved.paramsDigest !== mail.paramsDigest || saved.sourceSequence !== mail.sourceSequence ||
      saved.sourceCommitSequence !== mail.sourceCommitSequence) throw peerFailure('WRITE_CONFLICT', 'peer.occurrence');
  const file = tx.readRow({ domain: 'devices.peerLetter', id })!.value as PeerFiledLetter;
  const route = { protocolMajor: 1 as const, connectionGeneration: link.connectionGeneration, mail: saved, ...index.receivedPosition(mail) };
  // A completed letter is answered from the device record alone; its local letter rows may be gone.
  if (file.completedPosition) return { ...route, state: 'processed', completedPosition: file.completedPosition, attachments: file.attachments };
  const message = tx.readRow({ domain: 'conversations.message', id: file.messageId })!.value as Message;
  const roles = message.recipients.filter(role => sameWorld(role, tx.world)).map(role => {
    const key = JSON.stringify([file.messageId, role.roleId]);
    const receipt = tx.readRow({ domain: 'conversations.delivery', id: key })?.value as RecipientReceipt | undefined;
    if (!receipt || !isDeepStrictEqual(receipt.recipient, role)) throw peerFailure('WRITE_CONFLICT', 'peer.recipient');
    return { ...receipt, messageId: file.sourceMessageId };
  });
  return { ...route, state: 'inFlight', roles, attachments: file.attachments };
}

// Called in the receiving world's transaction that finishes the letter, after local consumption, memory
// publication and attachment handover. The report loop then returns the processed acknowledgement from
// this record; a later unpairing or permanent report error leaves it unchanged.
export function completePeerLetter(tx: WriteTransaction, id: string, completedPosition: FactPosition) {
  const row = tx.readRow({ domain: 'devices.peerLetter', id });
  const received = tx.readRow({ domain: 'devices.peerInbox', id })?.value as PeerMailAcknowledgement['mail'] | undefined;
  if (!row || !received) throw peerFailure('INVALID_ARGUMENT', 'peer.letter');
  const letter = row.value as PeerFiledLetter;
  if (letter.completedPosition) {
    if (isDeepStrictEqual(letter.completedPosition, completedPosition)) return;
    throw peerFailure('WRITE_CONFLICT', 'peer.completedPosition');
  }
  if (completedPosition.commitSequence < received.targetCommitSequence || letter.attachments.some(item => item.state !== 'ready'))
    throw peerFailure('INVALID_ARGUMENT', 'peer.completedPosition');
  tx.apply({ rows: [peerChange('devices.peerLetter', id, { ...letter, completedPosition }, row.version)],
    events: [{ kind: 'devices.deliveryChanged', eventId: JSON.stringify(['devices.peerLetter', id, tx.commitSequence]),
      commandId: received.commandId, target: tx.world,
      data: { mail: received, state: 'processed', completedPosition, attachments: letter.attachments } }] });
}

function inboxCaller(link: AuthenticatedMailLink) {
  const { deviceId, instanceId, worldId } = link.source;
  return { source: { deviceId, instanceId }, principal: 'role' as const,
    subjectId: JSON.stringify(['devices.peerInbox', deviceId, instanceId, worldId]), sourceGeneration: link.sourceGeneration };
}

function cancelledSequence(mail: PeerMailRecord) {
  return { domain: 'devices.peerCancelledSequence', id: peerCommandKey({ ...mail, commandId: String(mail.sourceSequence) }) };
}

export function inspectPeerMail(tx: TransactionReader, index: PeerMailIndex, link: AuthenticatedMailLink, mail: PeerMailRecord) {
  const received = lookupPeerAcknowledgement(tx, index, link, mail);
  if (!received && (tx.readRow({ domain: 'devices.peerCancelled', id: peerCommandKey(mail) }) ||
      tx.readRow(cancelledSequence(mail)) || index.receivedCommand(mail) !== undefined))
    throw peerFailure('WRITE_CONFLICT', 'peer.occurrence');
  return received;
}

const validRecord = getValidator('#/definitions/PeerMailRecord');

export function reconcilePeerMail(writer: TransactionPort, world: WorldAddress, index: PeerMailIndex,
  link: AuthenticatedMailLink, mail: PeerMailRecord) {
  if (!validRecord(mail) || mail.targetCommitSequence !== undefined) throw peerFailure('INVALID_ARGUMENT', 'peer.occurrence');
  if (!sameWorld(world, link.target) || sameWorld(world, link.source)) throw peerFailure('PEER_IDENTITY_MISMATCH', 'peer.target');
  const wire = { protocolMajor: 1 as const, method: 'devices.reconcileMail', commandId: mail.commandId, target: world, params: { mail } };
  const caller = inboxCaller(link);
  type Result = PeerMailAcknowledgement | { cancelled: PeerMailRecord; connectionGeneration: number };
  const result = writer.commit<Result>(wire, caller, tx => {
    const received = lookupPeerAcknowledgement(tx, index, link, mail);
    if (received) return { status: 'received', commandId: mail.commandId, commitSequence: tx.commitSequence, result: received };
    const id = peerCommandKey(mail);
    const prior = tx.readRow({ domain: 'devices.peerCancelled', id });
    if (prior && !isDeepStrictEqual(prior.value, mail)) throw peerFailure('WRITE_CONFLICT', 'peer.occurrence');
    // Reserve the original command key even for readers predating cancellation.
    return execute<Result>({ commit: (_wire, _caller, run) => run(tx) }, wire, caller, {
      decide() {
        const slot = cancelledSequence(mail);
        if (index.receivedCommand(mail) !== undefined || tx.readRow(slot)) throw peerFailure('WRITE_CONFLICT', 'peer.sourceSequence');
        return { status: 'applied', result: { cancelled: mail, connectionGeneration: link.connectionGeneration }, changes: {
          rows: [peerChange('devices.peerCancelled', id, mail), peerChange(slot.domain, slot.id, { commandId: mail.commandId })] } };
      },
      projectResult: () => ({ cancelled: mail, connectionGeneration: link.connectionGeneration }),
    });
  });
  if ('error' in result) throw peerFailure(result.error.code, 'peer.occurrence');
  return result.result;
}

export function receivePeerMail(writer: TransactionPort, world: WorldAddress, index: PeerMailIndex,
  directory: InboxDirectory, link: AuthenticatedMailLink, envelope: PeerMailEnvelope): PeerMailAcknowledgement {
  const error = checkInboundPeerMail(link, envelope);
  if (error) throw peerFailure(error, 'peer.envelope');
  if (!sameWorld(world, link.target) || sameWorld(world, link.source)) throw peerFailure('PEER_IDENTITY_MISMATCH', 'peer.target');
  const { mail, content } = envelope;
  // The connection generation was authenticated above. Only stable fields enter the receipt digest.
  const caller = inboxCaller(link);
  const receipt = execute<Filed>(writer, { protocolMajor: 1, method: 'devices.receiveMail', target: world,
    commandId: mail.commandId, params: { mail, content } }, caller, {
    decide: tx => fileIncoming(tx, index, envelope, directory),
    projectResult(tx, { localId }) {
      return { localId, acknowledgement: lookupPeerAcknowledgement(tx, index, link, mail)! };
    },
  });
  if ('error' in receipt) throw peerFailure(receipt.error.code, receipt.error.location ?? 'peer.receive');
  if (!receipt.result.acknowledgement) throw peerFailure('WRITE_CONFLICT', 'peer.receipt');
  return receipt.result.acknowledgement;
}
