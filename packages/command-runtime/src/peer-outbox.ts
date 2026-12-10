import { isDeepStrictEqual } from 'node:util';
import type { ExecutionScope, WorldAddress, ErrorCode, FactPosition, FailedReceipt, MessageAuthor, RecipientReceipt, RequestEnvelope, RoleAddress, SendMessageParams, WorkspaceRef } from '@rawdesk/contracts/base';
import { checkPeerAcknowledgement, peerOutboxKey, peerParamsDigest, type AuthenticatedMailLink,
  type CancelPeerMailParams, type CancelPeerMailResult, type PeerAttachmentEvidence, type PeerMailAcknowledgement, type PeerMailContent, type PeerMailEnvelope, type PeerMailRecord,
  type PeerSequenceGap } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import type { PeerSendStatus } from '@rawdesk/contracts/intervention';
import type { ChunkManifest, ScopedArtifactRef } from '@rawdesk/contracts/work';
import { membershipRef, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { sameWorld } from '@rawdesk/conversations/members';
import { queuedDelivery, recordDelivery } from '@rawdesk/conversations/delivery';
import { hasRole, isClosedWorker } from '@rawdesk/organization/workers';
import { mailWakeupRef, markMailPending } from '@rawdesk/wakeups/mail';
import { ensureFreshMailDelivery, membershipVersionRef } from './collaboration-ports.js';
import type { CommandHandler } from './execute.js';
import type { AuthenticatedCaller, DomainChanges, TransactionReader, VersionedRow, WriteTransaction } from './ports.js';

export type PeerRoute = Omit<AuthenticatedMailLink, 'connectionGeneration'>;
type MailContent = PeerMailContent;
export type PeerIntent = { mail: PeerMailRecord; content: MailContent };

// Bound to the world writer's connection. The position and gap reads use migration 013.
export interface PeerMailIndex {
  lastSent(stream: PeerRoute): number;
  receivedCommand(mail: PeerMailRecord): string | undefined;
  receivedPosition(stream: PeerRoute): { confirmedThrough: number; gaps: PeerSequenceGap[] };
  intent(id: string): PeerIntent | undefined;
}

export interface PeerMailServices {
  index: PeerMailIndex;
  // The retained pairing supplies a directed route even while the peer is offline.
  route(tx: TransactionReader, destination: WorldAddress): PeerRoute | undefined;
  // Resolve a locally authorized immutable reference to its already prepared manifest.
  manifest?(tx: TransactionReader, caller: AuthenticatedCaller, asset: ScopedArtifactRef): ChunkManifest | undefined;
}

function peerError(code: ErrorCode, location: string): Omit<FailedReceipt['error'], 'correlationId'> {
  const retry = code === 'WRITE_CONFLICT' ? 'reconcileFirst' : code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none';
  return { code, location, retry };
}

export function peerFailure(code: ErrorCode, location: string) {
  return Object.assign(new Error(location), peerError(code, location));
}

export function worldAddress({ deviceId, instanceId, worldId }: WorldAddress): WorldAddress {
  return { deviceId, instanceId, worldId };
}

export function pairedRoute(tx: TransactionReader, services: PeerMailServices | undefined, target: WorldAddress) {
  const route = services?.route(tx, worldAddress(target));
  if (!services || !route || sameWorld(tx.world, target) || !sameWorld(tx.world, route.source) || !sameWorld(target, route.target))
    throw peerFailure('PEER_IDENTITY_MISMATCH', 'peer.route');
  return { route, services };
}

export function peerManifests(tx: TransactionReader, caller: AuthenticatedCaller, services: PeerMailServices,
  assets: readonly ScopedArtifactRef[] = []) {
  return assets.map(asset => {
    const manifest = services.manifest?.(tx, caller, asset);
    if (!manifest || !isDeepStrictEqual(manifest.asset, asset)) throw peerFailure('ACCESS_DENIED', 'params.attachments');
    return manifest;
  });
}

export function peerLetter(tx: TransactionReader, commandId: string, sender: MessageAuthor, params: SendMessageParams,
  directory: { workspace: WorkspaceRef; roots?: readonly WorkspaceRef[] }, peer: { address: WorldAddress; workspace?: WorkspaceRef },
  frozenVersion?: number) {
  const ref = frozenVersion === undefined ? membershipRef(params.conversationId) : membershipVersionRef(params.conversationId, frozenVersion);
  const membership = tx.readRow(ref);
  if (frozenVersion !== undefined && !membership) throw peerFailure('WRITE_CONFLICT', 'peer.membership');
  const sent = sendMessage({ method: 'conversation.send', protocolMajor: 1, commandId, target: tx.world, params }, {
    ...directory, sender, peer: { ...peer, frozenMembership: frozenVersion !== undefined },
    commitSequence: tx.commitSequence, hasRole: role => hasRole(tx, role), closed: role => isClosedWorker(tx, role),
    ...(membership && { membership: { value: membership.value as ConversationMembership, version: frozenVersion ?? membership.version } }),
  });
  ensureFreshMailDelivery(tx, sent.message, commandId, sent.wakeRecipients);
  const wakes = sent.wakeRecipients.flatMap(role => {
    const queued = recordDelivery(tx, queuedDelivery(sent.message, role));
    return [markMailPending(sent.message, role, tx.readRow(mailWakeupRef(role))?.version ?? 0), queued];
  });
  return { message: sent.message, changes: joinMailChanges(sent.changes, ...wakes) };
}

export function joinMailChanges(...changes: DomainChanges[]): DomainChanges {
  return { rows: changes.flatMap(c => c.rows ?? []), events: changes.flatMap(c => c.events ?? []),
    outbox: changes.flatMap(c => c.outbox ?? []) };
}

export function peerChange(domain: string, id: string, value: Record<string, unknown>, version = 0) {
  return { ref: { domain, id }, expectedVersion: version, next: { version: version + 1, value } };
}

// completedPosition is the receiver world's whole-letter completion, recorded once from a processed acknowledgement.
export type PeerSendEvidence = {
  status: PeerSendStatus;
  permanentError?: ErrorCode;
  roles?: RecipientReceipt[];
  attachments?: PeerAttachmentEvidence[];
  completedPosition?: FactPosition;
};

export interface PeerSentLetter {
  mail: PeerMailRecord;
  scope: ExecutionScope['scope'];
  scopeId?: string;
  messageId: string;
  conversationId: string;
  sender: MessageAuthor;
  recipients: readonly RoleAddress[];
  attachments: readonly ChunkManifest[];
  original?: MailContent['original'];
  [key: string]: unknown;
}

export function checkPeerAudience(content: MailContent, target: WorldAddress) {
  const { recipients, mentions } = content.message;
  if (recipients.length && !recipients.some(r => sameWorld(target, r)))
    throw peerFailure('INVALID_ARGUMENT', 'peer.recipients');
  if (mentions?.some(role => !recipients.some(r => isDeepStrictEqual(r, role))))
    throw peerFailure('INVALID_ARGUMENT', 'peer.mentions');
}

export function enqueuePeerMail(tx: TransactionReader, index: PeerMailIndex, route: PeerRoute, content: MailContent) {
  checkPeerAudience(content, route.target);
  const { commandId } = content.message;
  const mail: PeerMailRecord = { source: route.source, target: route.target, sourceGeneration: route.sourceGeneration,
    sourceSequence: index.lastSent(route) + 1, commandId, sourceCommitSequence: tx.commitSequence, paramsDigest: peerParamsDigest(content) };
  const id = peerOutboxKey(mail);
  const letter: PeerSentLetter = {
    mail,
    scope: content.message.scope,
    ...(content.message.scopeId !== undefined && { scopeId: content.message.scopeId }),
    messageId: content.message.messageId,
    conversationId: content.message.conversationId,
    sender: content.message.sender,
    recipients: content.message.recipients,
    attachments: content.attachments,
    ...(content.original && { original: content.original }),
  };
  const changes: DomainChanges = {
    rows: [
      peerChange('devices.peerOutbox', id, mail),
      peerChange('devices.peerSendState', id, { status: 'queued' }),
      peerChange('devices.peerSentLetter', id, letter),
    ],
    outbox: [{ kind: 'devices.peerMail', actionId: id, commandId, payload: { mail, content } }],
    events: [deliveryChanged(tx, id, mail, { waitingForPeer: true })],
  };
  return { result: mail, changes };
}

function deliveryChanged(tx: TransactionReader, id: string, mail: PeerMailRecord, evidence: Record<string, unknown>) {
  return { kind: 'devices.deliveryChanged', eventId: JSON.stringify(['devices.deliveryChanged', id, tx.commitSequence]),
    target: tx.world, commandId: mail.commandId,
    data: { mail, state: evidence.completedPosition ? 'processed' : 'inFlight', ...evidence } };
}

function sendState(tx: TransactionReader, id: string) {
  const row = tx.readRow({ domain: 'devices.peerSendState', id });
  if (!row) throw peerFailure('INVALID_ARGUMENT', 'peer.outbox');
  return { version: row.version, value: row.value as PeerSendEvidence };
}

// Commit this transition before the transport writes bytes. Reconciliation presents
// precisely the original occurrence on the current connection.
export function preparePeerSend(tx: WriteTransaction, index: PeerMailIndex, link: AuthenticatedMailLink, id: string): PeerMailEnvelope | undefined {
  const intent = index.intent(id);
  if (!intent || !sameWorld(tx.world, link.source) || !sameWorld(intent.mail.source, link.source) ||
      !sameWorld(intent.mail.target, link.target)) throw peerFailure('PEER_IDENTITY_MISMATCH', 'peer.route');
  if (intent.mail.sourceGeneration !== link.sourceGeneration) throw peerFailure('WRITE_CONFLICT', 'peer.sourceGeneration');
  const { value, version } = sendState(tx, id);
  if (value.status !== 'queued' && value.status !== 'possiblySent') return;
  if (value.status === 'queued') {
    tx.apply({ rows: [peerChange('devices.peerSendState', id, { status: 'possiblySent' }, version)] });
  }
  return { ...intent, protocolMajor: 1, connectionGeneration: link.connectionGeneration };
}

function cancelDecision(tx: TransactionReader, id: string, row: VersionedRow): { status: PeerSendStatus; changes: DomainChanges } {
  const value = row.value as PeerSendEvidence;
  if (value.status !== 'queued' && value.status !== 'possiblySent') return { status: value.status, changes: {} };
  const status = value.status === 'queued' ? 'cancelled' : 'needsReconciliation';
  const mail = tx.readRow({ domain: 'devices.peerOutbox', id })!.value as PeerMailRecord;
  return { status, changes: { rows: [peerChange('devices.peerSendState', id, { status }, row.version)],
    events: [deliveryChanged(tx, id, mail, { sendStatus: status, waitingForPeer: status !== 'cancelled' })] } };
}

export function retainUnsentPeerMail(tx: WriteTransaction, mail: PeerMailRecord, expectedVersion: number) {
  const id = peerOutboxKey(mail), state = sendState(tx, id);
  if (state.value.status !== 'possiblySent' || state.version !== expectedVersion) return false;
  tx.apply({ rows: [peerChange('devices.peerSendState', id, { status: 'queued' }, state.version)],
    events: [deliveryChanged(tx, id, mail, { sendStatus: 'queued', waitingForPeer: true })] });
  return true;
}

export function confirmPeerCancel(tx: WriteTransaction, mail: PeerMailRecord) {
  const id = peerOutboxKey(mail);
  if (!isDeepStrictEqual(tx.readRow({ domain: 'devices.peerOutbox', id })?.value, mail)) throw peerFailure('WRITE_CONFLICT', 'peer.occurrence');
  const state = sendState(tx, id);
  if (state.value.status === 'cancelled') return;
  if (state.value.status !== 'needsReconciliation') throw peerFailure('WRITE_CONFLICT', 'peer.sendState');
  tx.apply({ rows: [peerChange('devices.peerSendState', id, { status: 'cancelled' }, state.version)],
    events: [deliveryChanged(tx, id, mail, { sendStatus: 'cancelled', waitingForPeer: false })] });
}

export function haltPeerSend(tx: WriteTransaction, mail: PeerMailRecord, code: ErrorCode) {
  const id = peerOutboxKey(mail), state = sendState(tx, id);
  if (state.value.status !== 'possiblySent' && state.value.status !== 'needsReconciliation') return;
  tx.apply({ rows: [peerChange('devices.peerSendState', id, { status: 'needsReconciliation', permanentError: code }, state.version)],
    events: [deliveryChanged(tx, id, mail, { sendStatus: 'needsReconciliation', waitingForPeer: false })] });
}

export function cancelPeerSend(tx: WriteTransaction, id: string) {
  const { status, changes } = cancelDecision(tx, id, sendState(tx, id));
  if (changes.rows) tx.apply(changes);
  return status;
}

export const cancelPeerMailHandler: CommandHandler<CancelPeerMailResult> = {
  decide(tx, wire, caller) {
    const failed = (code: ErrorCode, location: string): FailedReceipt => ({
      status: 'failed', commandId: wire.commandId, error: { ...peerError(code, location), correlationId: wire.commandId },
    });
    const { target, params } = wire as RequestEnvelope<'devices.cancelMail', RoleAddress, CancelPeerMailParams>;
    if (caller.principal === 'role' && caller.subjectId !== target.roleId) return failed('ACCESS_DENIED', 'target.roleId');
    if (!hasRole(tx, target)) return failed('INVALID_ARGUMENT', 'target.roleId');
    if (!sameWorld(tx.world, params.source)) return failed('PEER_IDENTITY_MISMATCH', 'params.source');
    const id = peerOutboxKey(params);
    const row = tx.readRow({ domain: 'devices.peerSendState', id });
    if (!row) return failed('INVALID_ARGUMENT', 'peer.outbox');
    const { status, changes } = cancelDecision(tx, id, row);
    return { status: 'applied', result: { status }, changes };
  },
};

// The sending world can release its letter once the receiver's processed acknowledgement is recorded and
// every attachment the letter carried is ready on the receiver.
export function peerSendReleased(state: PeerSendEvidence, letter: Pick<PeerSentLetter, 'attachments'>) {
  return state.completedPosition !== undefined && letter.attachments.every(({ asset }) =>
    state.attachments?.some(item => item.state === 'ready' && isDeepStrictEqual(item.asset, asset)));
}

function sameRole(left: RoleAddress, right: RoleAddress) {
  return sameWorld(left, right) && left.roleId === right.roleId;
}

// Role and attachment observations can arrive later than the mail receipt, or out of order.
function mergeEvidence(previous: PeerSendEvidence, ack: PeerMailAcknowledgement,
  letter: Pick<PeerSentLetter, 'messageId' | 'recipients' | 'attachments'>): PeerSendEvidence {
  const roles = [...previous.roles ?? []];
  const statuses = ['pending', 'received', 'consumed'];
  for (const role of ack.roles ?? []) {
    if (role.messageId !== letter.messageId || role.commitSequence < ack.mail.targetCommitSequence || !sameWorld(role.recipient, ack.mail.target) ||
        !letter.recipients.some(r => sameRole(r, role.recipient))) throw peerFailure('INVALID_ARGUMENT', 'peer.roles');
    const i = roles.findIndex(r => sameRole(r.recipient, role.recipient));
    if (i < 0) roles.push(role);
    else if (statuses.indexOf(role.status) > statuses.indexOf(roles[i]!.status)) roles[i] = role;
  }
  const attachments = [...previous.attachments ?? []];
  for (const evidence of ack.attachments ?? []) {
    const manifest = letter.attachments.find(m => isDeepStrictEqual(m.asset, evidence.asset));
    if (!manifest || (evidence.progress && (evidence.progress.uploadId !== manifest.uploadId ||
        !isDeepStrictEqual(evidence.progress.asset, evidence.asset)))) {
      throw peerFailure('INVALID_ARGUMENT', 'peer.attachments');
    }
    const i = attachments.findIndex(a => isDeepStrictEqual(a.asset, evidence.asset));
    if (i < 0) attachments.push(evidence);
    else {
      const prior = attachments[i]!;
      const progress = evidence.progress;
      const retainsProgress = progress && (prior.progress?.received ?? []).every(chunk =>
        progress.received.some(c => isDeepStrictEqual(c, chunk)));
      if (prior.state !== 'ready' && (evidence.state === 'ready' || retainsProgress)) {
        attachments[i] = evidence;
      }
    }
  }
  const reported = ack.attachments || previous.attachments ? { attachments } : {};
  // The whole-letter completion replaces the per-role receipts.
  if (ack.state === 'processed') return { status: 'confirmed', completedPosition: ack.completedPosition!, ...reported };
  return { status: 'confirmed', ...(ack.roles || previous.roles ? { roles } : {}), ...reported };
}

const validAck = getValidator('#/definitions/PeerMailAcknowledgement');

export function acknowledgePeerMail(tx: WriteTransaction, _index: PeerMailIndex, link: AuthenticatedMailLink, ack: PeerMailAcknowledgement) {
  if (typeof ack === 'object' && ack !== null && 'protocolMajor' in ack && ack.protocolMajor !== 1)
    throw peerFailure('PROTOCOL_UNSUPPORTED', 'peer.acknowledgement');
  if (!validAck(ack)) throw peerFailure('INVALID_ARGUMENT', 'peer.acknowledgement');
  const id = peerOutboxKey(ack.mail);
  const row = tx.readRow({ domain: 'devices.peerOutbox', id });
  if (!row || !sameWorld(tx.world, link.source)) throw peerFailure('PEER_IDENTITY_MISMATCH', 'peer.outbox');
  const original = row.value as PeerMailRecord;
  const error = checkPeerAcknowledgement(link, original, ack);
  if (error) throw peerFailure(error, 'peer.acknowledgement');
  const state = sendState(tx, id);
  if (state.value.status === 'queued' || state.value.status === 'cancelled') throw peerFailure('WRITE_CONFLICT', 'peer.sendState');
  const letter = tx.readRow({ domain: 'devices.peerSentLetter', id })?.value as PeerSentLetter | undefined;
  if (!letter) throw peerFailure('INVALID_ARGUMENT', 'peer.outbox');
  if (ack.state === 'processed' && ack.completedPosition!.commitSequence < ack.mail.targetCommitSequence)
    throw peerFailure('INVALID_ARGUMENT', 'peer.completedPosition');
  // The first legal completion is final. A late in-flight report cannot restore role receipts.
  const completed = state.value.completedPosition;
  if (completed && ack.state === 'inFlight') return;
  if (completed && !isDeepStrictEqual(completed, ack.completedPosition)) throw peerFailure('WRITE_CONFLICT', 'peer.completedPosition');
  const next = mergeEvidence(state.value, ack, letter);
  if (isDeepStrictEqual(state.value, next) && original.targetCommitSequence !== undefined) return;
  const { status: _status, ...evidence } = next;
  tx.apply({
    rows: [...(original.targetCommitSequence === undefined ? [peerChange('devices.peerOutbox', id, ack.mail, row.version)] : []),
      peerChange('devices.peerSendState', id, next, state.version)],
    events: [deliveryChanged(tx, id, ack.mail, { ...evidence, waitingForPeer: false })],
  });
}
