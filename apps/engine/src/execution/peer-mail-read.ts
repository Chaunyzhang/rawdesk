import { assignmentAttachments } from './peer-artifacts.js';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { remoteAssignmentKey, type PeerAssignment } from '@rawdesk/command-runtime/peer-inbox';
import type { PeerSendEvidence } from '@rawdesk/command-runtime/peer-outbox';
import type { CompanyAddress, Message, RequestEnvelope, RoleAddress } from '@rawdesk/contracts/base';
import { checkPeerIdentity, peerCommandKey, sameCompany, type DeviceObservation, type PeerAttachmentEvidence, type PeerMailContent, type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { OperationTypes } from '@rawdesk/contracts/devices/operations';
import type { DeliveryLookup, DeliveryStatus, PeerDeliveryEvidence, PeerDeliveryLookup, PeerWaitingReason } from '@rawdesk/contracts/intervention';
import type { ArtifactVersion, Delivery, Worktree, Assignment, AssignmentView, RemoteAssignmentRef } from '@rawdesk/contracts/work';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { localFailure } from '@rawdesk/device-transport/local';
import { peerId } from '@rawdesk/devices/routes';
import { readCompanyTrust } from '@rawdesk/privacy/device-trust';
import type { PrivacyReader } from '@rawdesk/privacy/grant';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { readGroupDeliveryStatus, roleDelivery } from '@rawdesk/sqlite-store/group-read';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';

export type AssignmentRead = RequestEnvelope<'assignments.read', OperationTypes['assignments.read']['target'], OperationTypes['assignments.read']['params']>;

type FiledLetter = { messageId: string; sourceMessageId: string; attachments: PeerAttachmentEvidence[] };

function readRow<T>(db: DatabaseSync, domain: string, id: string): T | undefined {
  const row = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
  return row && JSON.parse(String(row.value_json));
}

export function sendWaitingReason(tx: PrivacyReader, mail: PeerMailRecord, status: PeerSendEvidence['status']): PeerWaitingReason | undefined {
  const trust = readCompanyTrust(tx, mail.target);
  if (!trust) return 'connectionNotObserved';
  if (!trust.paired || trust.peer.mode !== 'company' || checkPeerIdentity(trust.peer, trust.peer, mail.target)) return 'trustRevoked';
  const observed = tx.readRow({ domain: 'devices.observation', id: peerId(mail.target) })?.value as DeviceObservation | undefined;
  if (!observed || observed.trustVersion !== trust.version || observed.connectionGeneration !== trust.connectionGeneration ||
      checkPeerIdentity(trust.peer, observed.peer, mail.target)) return 'connectionNotObserved';
  if (observed.reason === 'PROTOCOL_UNSUPPORTED') return 'protocolUnsupported';
  if (observed.state === 'offline') return 'peerOffline';
  if (observed.state === 'unknown') return 'connectionNotObserved';
  if (status === 'possiblySent' || status === 'needsReconciliation') return 'receiptPending';
}

export function peerDeliveryStatus(db: DatabaseSync, viewer: ConversationViewer, role: RoleAddress,
  lookup: DeliveryLookup | PeerDeliveryLookup, mailIsVisible: (id: string) => boolean): DeliveryStatus<'wire'> {
  const qualified = 'source' in lookup;
  const base: DeliveryStatus<'wire'> = qualified ? { messages: [], corrections: [], position: { target: role,
    filter: lookup, watermark: watermark(db), connectionGeneration: 1, complete: true, snapshotId: peerCommandKey(lookup) } }
    : readGroupDeliveryStatus(db, viewer, role, lookup);
  if (!sameCompany(viewer.author, role)) return base;
  const commandId = lookup.commandId;
  const rows = db.prepare(`SELECT p.domain,p.stream_id,p.command_key, m.value_json AS mail, w.confirmed_through
    FROM peer_mail_positions p JOIN current_rows m ON m.domain=p.domain AND m.id=p.command_key
    LEFT JOIN peer_mail_watermarks w ON w.domain=p.domain AND w.stream_id=p.stream_id
    WHERE (? IS NULL OR p.command_id=?) ORDER BY p.recorded_at_commit,p.command_key`).iterate(commandId ?? null, commandId ?? null);
  const gaps = db.prepare('SELECT first_missing,last_missing FROM peer_mail_gaps WHERE domain=? AND stream_id=? ORDER BY first_missing');
  const outgoing = db.prepare("SELECT payload_json FROM outbox WHERE kind='devices.peerMail' AND action_id=?");
  const versioned = db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?');
  const tx: PrivacyReader = { company: role, readRow({ domain, id }) {
    const row = versioned.get(domain, id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
  } };
  const peerDeliveries: PeerDeliveryEvidence[] = [];
  for (const row of rows) {
    const mail = JSON.parse(String(row.mail)) as PeerMailRecord;
    if ('source' in lookup && (!sameCompany(lookup.source, mail.source) || lookup.sourceGeneration !== mail.sourceGeneration)) continue;
    const id = String(row.command_key);
    const sent = row.domain === 'devices.peerOutbox';
    const copy = sent ? undefined : readRow<FiledLetter>(db, 'devices.peerLetter', id);
    if (!sameCompany(sent ? mail.source : mail.target, role)) continue;
    const stored = sent ? outgoing.get(id) : undefined;
    const content = stored && (JSON.parse(String(stored.payload_json)) as { content: PeerMailContent<'wire'> }).content;
    const messageId = content?.message.messageId ?? copy?.messageId;
    if (!messageId) continue;
    const message = readRow<Message<'wire'>>(db, 'conversations.message', messageId);
    if (!message || ('conversationId' in lookup && lookup.conversationId !== message.conversationId) ||
        !mailIsVisible(messageId)) continue;
    const authored = sameCompany(role, message.sender) && (message.sender.kind === 'role' && message.sender.subjectId === role.roleId ||
      message.sender.kind === 'owner' && viewer.author.kind === 'owner' && viewer.author.subjectId === message.sender.subjectId &&
      !message.recipients.some(recipient => sameCompany(recipient, role)));
    if (!authored && !roleDelivery(db, role, message)) continue;
    const state = sent ? readRow<PeerSendEvidence>(db, 'devices.peerSendState', id) : undefined;
    const waitingForPeer = sent && mail.targetCommitSequence === undefined && !state?.permanentError && state?.status !== 'cancelled' && state?.status !== 'confirmed';
    const waitingReason = waitingForPeer && state ? sendWaitingReason(tx, mail, state.status) : undefined;
    const roles = sent ? state?.roles : message.recipients.flatMap(recipient => {
      if (!sameCompany(recipient, mail.target)) return [];
      const receipt = roleDelivery(db, recipient, message);
      return receipt && copy ? [{ ...receipt, messageId: copy.sourceMessageId }] : [];
    });
    const attachments = state?.attachments ?? copy?.attachments ?? content?.attachments.map(({ asset }) => ({ asset, state: 'pending' as const }));
    peerDeliveries.push({ mail, confirmedThrough: Number(row.confirmed_through ?? 0),
      gaps: gaps.all(String(row.domain), String(row.stream_id)).map(gap => ({ first: Number(gap.first_missing), last: Number(gap.last_missing) })),
      ...(sent && { waitingForPeer }), ...(state && { sendStatus: state.status }), ...(waitingReason && { waitingReason }),
      ...(roles && { roles }), ...(attachments && { attachments }) });
  }
  return peerDeliveries.length ? { ...base, peerDeliveries } : base;
}

export function peerAssignment(db: DatabaseSync, viewer: ConversationViewer, request: AssignmentRead,
  company: CompanyAddress, caller?: AuthenticatedCaller): { id: string; original?: RemoteAssignmentRef; received?: AssignmentView<'wire'> } {
  const { params, target, commandId } = request;
  if (!sameCompany(target, company) || !sameCompany(viewer.author, company)) throw localFailure('ACCESS_DENIED', commandId);
  const supplied = 'original' in params ? params.original : undefined;
  const id = 'assignmentId' in params ? params.assignmentId : remoteAssignmentKey(params.original);
  const own = readRow<Assignment<'wire'>>(db, 'assignments.assignment', supplied?.assignmentId ?? id);
  if (own && (!supplied || sameCompany(supplied.origin.role, company))) {
    const { deviceId, instanceId, companyId } = own.origin.role;
    const key = supplied ? remoteAssignmentKey(supplied) : JSON.stringify([deviceId, instanceId, companyId, own.assignmentId]);
    const row = readRow<PeerAssignment>(db, 'assignments.peerOriginal', key);
    if (supplied && !isDeepStrictEqual(row?.original, supplied)) throw localFailure('WRITE_CONFLICT', commandId);
    return { id: own.assignmentId, ...(row && { original: row.original }) };
  }
  const row = readRow<PeerAssignment>(db, 'assignments.peerOriginal', id);
  if (supplied && !isDeepStrictEqual(row?.original, supplied)) throw localFailure('WRITE_CONFLICT', commandId);
  if (!row || !sameCompany(row.original.assignee, company)) return { id };
  const source = row.original.origin.role;
  const linked = db.prepare(`SELECT l.value_json AS letter FROM current_rows l JOIN current_rows i
    ON i.domain='devices.peerInbox' AND i.id=l.id WHERE l.domain='devices.peerLetter'
      AND i.value_json ->> '$.commandId'=? AND i.value_json ->> '$.source.deviceId'=?
      AND i.value_json ->> '$.source.instanceId'=? AND i.value_json ->> '$.source.companyId'=?
      AND l.value_json ->> '$.sourceMessageId'=?`).all(row.assignment.dispatchCommandId, source.deviceId, source.instanceId,
    source.companyId, row.original.origin.messageId);
  const reader = openRoleActivityRead(db, { company, roleId: row.original.assignee.roleId }, viewer);
  for (const item of linked) {
    const letter = JSON.parse(String(item.letter)) as FiledLetter;
    const message = readRow<Message<'wire'>>(db, 'conversations.message', letter.messageId);
    if (message?.causeId !== id || !roleDelivery(db, row.original.assignee, message)) continue;
    const original = reader.messageLink(message);
    if (!original) continue;
    const deliveries: AssignmentView<'wire'>['deliveries'] = [];
    for (const filed of db.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.peerDelivery' AND value_json->>'$.original.assignmentId'=? ORDER BY commit_sequence,id").iterate(row.original.assignmentId)) {
      const entry = JSON.parse(String(filed.value_json)) as { original: RemoteAssignmentRef; delivery: Delivery; messageId: string };
      if (!isDeepStrictEqual(entry.original, row.original) || !reader.mailIsVisible(entry.messageId)) continue;
      const reply = readRow<Message<'wire'>>(db, 'conversations.message', entry.messageId);
      const artifacts = entry.delivery.artifacts.flatMap(ref => {
        const key = JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.artifactId, ref.version]);
        const item = readRow<ArtifactVersion>(db, 'artifacts.version', key);
        return item && isDeepStrictEqual(item.ref, ref) && item.assignmentId === entry.delivery.assignmentId ? [item] : [];
      });
      deliveries.push({ delivery: entry.delivery, artifacts, ...(reply && { message: reply }) });
    }
    const trees = new Set(deliveries.flatMap(d => d.artifacts.map(a => a.worktreeId)));
    const worktrees = db.prepare(`SELECT value_json FROM current_rows WHERE domain='workspaces.worktree'
      AND (value_json->>'$.assignmentId'=? OR id IN (SELECT value FROM json_each(?))) ORDER BY id`).all(id, JSON.stringify([...trees]))
      .map(item => JSON.parse(String(item.value_json)) as Worktree);
    return { id, received: { assignment: row.assignment, remoteOriginal: row.original, version: row.original.ownershipVersion,
      deliveries, worktrees, ...(caller && assignmentAttachments(db, company, caller, row.original, letter.attachments)), ...(original.recordId && { recordId: original.recordId }) } };
  }
  throw localFailure('NOT_FOUND', commandId);
}
