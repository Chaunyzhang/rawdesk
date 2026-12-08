import { assignmentAttachments } from './peer-artifacts.js';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { remoteAssignmentKey, type PeerAssignment } from '@rawdesk/command-runtime/peer-inbox';
import type { PeerSendEvidence, PeerSentLetter } from '@rawdesk/command-runtime/peer-outbox';
import type { WorldAddress, ExecutionScope, Message, MessageAuthor, MessageCauseKind, RequestEnvelope, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import { checkPeerIdentity, peerCommandKey, sameWorld, type DeviceObservation, type PeerAttachmentEvidence, type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { OperationTypes } from '@rawdesk/contracts/devices/operations';
import type { DeliveryLookup, DeliveryStatus, PeerDeliveryEvidence, PeerDeliveryLookup, PeerWaitingReason } from '@rawdesk/contracts/intervention';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { ArtifactVersion, Delivery, Worktree, Assignment, AssignmentView, RemoteAssignmentRef } from '@rawdesk/contracts/work';
import { asMember, memberKey } from '@rawdesk/conversations/members';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { localFailure } from '@rawdesk/device-transport/local';
import { peerId } from '@rawdesk/devices/routes';
import { readWorldTrust } from '@rawdesk/privacy/device-trust';
import type { PrivacyReader } from '@rawdesk/privacy/grant';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { readGroupDeliveryStatus, roleDelivery } from '@rawdesk/sqlite-store/group-read';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';

export type AssignmentRead = RequestEnvelope<'assignments.read', OperationTypes['assignments.read']['target'], OperationTypes['assignments.read']['params']>;

type FiledLetter = { messageId: string; sourceMessageId: string; attachments: PeerAttachmentEvidence[] };

function readRow<T>(db: DatabaseSync, domain: string, id: string): T | undefined {
  const row = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
  return row && JSON.parse(String(row.value_json));
}

function recipientInAudience(db: DatabaseSync, conversationId: string, memberVersion: number,
  sender: MessageAuthor, recipients: readonly RoleAddress[], role: RoleAddress): boolean {
  if (recipients.some(r => isDeepStrictEqual(r, role))) return true;
  const snapshot = readRow<MembershipSnapshot>(db, 'conversations.membershipVersion', JSON.stringify([conversationId, memberVersion]));
  const target = memberKey(asMember(role));
  return memberKey(sender) !== target && (snapshot?.members.some(m => memberKey(m) === target) ?? false);
}

interface MessageMeta {
  conversationId: string;
  sender: MessageAuthor;
  recipients: readonly RoleAddress[];
  causeId?: string;
  live?: Message;
  isDeliveredTo(role: RoleAddress): boolean;
}

function readMessageMeta(db: DatabaseSync, messageId: string): MessageMeta | undefined {
  const live = readRow<Message>(db, 'conversations.message', messageId);
  if (live) {
    return {
      conversationId: live.conversationId,
      sender: live.sender,
      recipients: live.recipients,
      ...(live.causeId !== undefined && { causeId: live.causeId }),
      live,
      isDeliveredTo: role => !!roleDelivery(db, role, live),
    };
  }
  const mapped = db.prepare(`SELECT conversation_id, sender_json, recipients_json, member_version, cause_id
    FROM memory_message_map WHERE message_id=?`).get(messageId) as Record<string, unknown> | undefined;
  if (mapped) {
    const conversationId = String(mapped.conversation_id);
    const sender = JSON.parse(String(mapped.sender_json)) as MessageAuthor;
    const recipients = JSON.parse(String(mapped.recipients_json)) as RoleAddress[];
    const memberVersion = Number(mapped.member_version);
    return {
      conversationId,
      sender,
      recipients,
      ...(typeof mapped.cause_id === 'string' && { causeId: mapped.cause_id }),
      isDeliveredTo: role => recipientInAudience(db, conversationId, memberVersion, sender, recipients, role),
    };
  }
  const pending = db.prepare(`SELECT conversation_id, role_id, world_id, holder_device_id, holder_instance_id, payload_json
    FROM memory_pending_sources WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`).get(messageId) as
    Record<string, unknown> | undefined;
  if (pending && typeof pending.conversation_id === 'string') {
    const payload = typeof pending.payload_json === 'string'
      ? (JSON.parse(pending.payload_json) as { sender?: MessageAuthor; causeId?: string })
      : {};
    if (!payload.sender) return undefined;
    const conversationId = pending.conversation_id;
    const sender = payload.sender;
    const recipients: RoleAddress[] = typeof pending.role_id === 'string'
      ? [{
          deviceId: String(pending.holder_device_id),
          instanceId: String(pending.holder_instance_id),
          worldId: String(pending.world_id),
          roleId: pending.role_id,
        }]
      : [];
    return {
      conversationId,
      sender,
      recipients,
      ...(payload.causeId !== undefined && { causeId: payload.causeId }),
      isDeliveredTo: role => recipients.some(r => isDeepStrictEqual(r, role)),
    };
  }
}

function reconstructMessage(db: DatabaseSync, messageId: string, workspace?: WorkspaceRef): Message | undefined {
  const live = readRow<Message>(db, 'conversations.message', messageId);
  if (live) return live;
  const mapped = db.prepare(`SELECT message_id, record_id, conversation_id, sender_json, recipients_json, scope, scope_id,
    world_id, command_id, member_version, cause_kind, cause_id, commit_sequence
    FROM memory_message_map WHERE message_id=?`).get(messageId) as Record<string, unknown> | undefined;
  if (!mapped) return undefined;
  const recordId = String(mapped.record_id);
  const original = readRow<OriginalRecord>(db, 'memory.original', recordId);
  if (!original || original.body === undefined) return undefined;
  return {
    scope: String(mapped.scope) as ExecutionScope['scope'],
    worldId: String(mapped.world_id),
    ...(typeof mapped.scope_id === 'string' && { scopeId: mapped.scope_id }),
    messageId: String(mapped.message_id),
    conversationId: String(mapped.conversation_id),
    body: original.body,
    ...(workspace && { workspace }),
    recipients: JSON.parse(String(mapped.recipients_json)) as RoleAddress[],
    ...(typeof mapped.cause_kind === 'string' && { causeKind: mapped.cause_kind as MessageCauseKind }),
    ...(typeof mapped.cause_id === 'string' && { causeId: mapped.cause_id }),
    sender: JSON.parse(String(mapped.sender_json)) as MessageAuthor,
    memberVersion: Number(mapped.member_version),
    commandId: String(mapped.command_id),
    commitSequence: Number(mapped.commit_sequence),
    recordId,
  };
}

export function sendWaitingReason(tx: PrivacyReader, mail: PeerMailRecord, status: PeerSendEvidence['status']): PeerWaitingReason | undefined {
  const trust = readWorldTrust(tx, mail.target);
  if (!trust) return 'connectionNotObserved';
  if (!trust.paired || trust.peer.mode !== 'world' || checkPeerIdentity(trust.peer, trust.peer, mail.target)) return 'trustRevoked';
  const observed = tx.readRow({ domain: 'devices.observation', id: peerId(mail.target) })?.value as DeviceObservation | undefined;
  if (!observed || observed.trustVersion !== trust.version || observed.connectionGeneration !== trust.connectionGeneration ||
      checkPeerIdentity(trust.peer, observed.peer, mail.target)) return 'connectionNotObserved';
  if (observed.reason === 'PROTOCOL_UNSUPPORTED') return 'protocolUnsupported';
  if (observed.state === 'offline') return 'peerOffline';
  if (observed.state === 'unknown') return 'connectionNotObserved';
  if (status === 'possiblySent' || status === 'needsReconciliation') return 'receiptPending';
}

export function peerDeliveryStatus(db: DatabaseSync, viewer: ConversationViewer, role: RoleAddress,
  lookup: DeliveryLookup | PeerDeliveryLookup, mailIsVisible: (id: string) => boolean): DeliveryStatus {
  const qualified = 'source' in lookup;
  const base: DeliveryStatus = qualified ? { messages: [], corrections: [], position: { target: role,
    filter: lookup, watermark: watermark(db), connectionGeneration: 1, complete: true, snapshotId: peerCommandKey(lookup) } }
    : readGroupDeliveryStatus(db, viewer, role, lookup);
  if (!sameWorld(viewer.author, role)) return base;
  const commandId = lookup.commandId;
  const rows = db.prepare(`SELECT p.domain,p.stream_id,p.command_key, m.value_json AS mail, w.confirmed_through
    FROM peer_mail_positions p JOIN current_rows m ON m.domain=p.domain AND m.id=p.command_key
    LEFT JOIN peer_mail_watermarks w ON w.domain=p.domain AND w.stream_id=p.stream_id
    WHERE (? IS NULL OR p.command_id=?) ORDER BY p.recorded_at_commit,p.command_key`).iterate(commandId ?? null, commandId ?? null);
  const gaps = db.prepare('SELECT first_missing,last_missing FROM peer_mail_gaps WHERE domain=? AND stream_id=? ORDER BY first_missing');
  const versioned = db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?');
  const tx: PrivacyReader = { world: role, readRow({ domain, id }) {
    const row = versioned.get(domain, id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
  } };
  const peerDeliveries: PeerDeliveryEvidence[] = [];
  for (const row of rows) {
    const mail = JSON.parse(String(row.mail)) as PeerMailRecord;
    if ('source' in lookup && (!sameWorld(lookup.source, mail.source) || lookup.sourceGeneration !== mail.sourceGeneration)) continue;
    const id = String(row.command_key);
    const sent = row.domain === 'devices.peerOutbox';
    const copy = sent ? undefined : readRow<FiledLetter>(db, 'devices.peerLetter', id);
    if (!sameWorld(sent ? mail.source : mail.target, role)) continue;
    const sentLetter = sent ? readRow<PeerSentLetter>(db, 'devices.peerSentLetter', id) : undefined;
    const messageId = sentLetter?.messageId ?? copy?.messageId;
    if (!messageId) continue;
    const meta = readMessageMeta(db, messageId);
    if (!meta || ('conversationId' in lookup && lookup.conversationId !== meta.conversationId) ||
        !mailIsVisible(messageId)) continue;
    const authored = sameWorld(role, meta.sender) && (meta.sender.kind === 'role' && meta.sender.subjectId === role.roleId ||
      meta.sender.kind === 'owner' && viewer.author.kind === 'owner' && viewer.author.subjectId === meta.sender.subjectId &&
      !meta.recipients.some(recipient => sameWorld(recipient, role)));
    if (!authored && !meta.isDeliveredTo(role)) continue;
    const state = sent ? readRow<PeerSendEvidence>(db, 'devices.peerSendState', id) : undefined;
    const waitingForPeer = sent && mail.targetCommitSequence === undefined && !state?.permanentError && state?.status !== 'cancelled' && state?.status !== 'confirmed';
    const waitingReason = waitingForPeer && state ? sendWaitingReason(tx, mail, state.status) : undefined;
    const liveMessage = meta.live;
    const roles = sent ? state?.roles : liveMessage && meta.recipients.flatMap(recipient => {
      if (!sameWorld(recipient, mail.target)) return [];
      const receipt = roleDelivery(db, recipient, liveMessage);
      return receipt && copy ? [{ ...receipt, messageId: copy.sourceMessageId }] : [];
    });
    const attachments = state?.attachments ?? copy?.attachments ?? sentLetter?.attachments.map(({ asset }) => ({ asset, state: 'pending' as const }));
    peerDeliveries.push({ mail, confirmedThrough: Number(row.confirmed_through ?? 0),
      gaps: gaps.all(String(row.domain), String(row.stream_id)).map(gap => ({ first: Number(gap.first_missing), last: Number(gap.last_missing) })),
      ...(sent && { waitingForPeer }), ...(state && { sendStatus: state.status }), ...(waitingReason && { waitingReason }),
      ...(roles && { roles }), ...(attachments && { attachments }) });
  }
  return peerDeliveries.length ? { ...base, peerDeliveries } : base;
}

export function peerAssignment(db: DatabaseSync, viewer: ConversationViewer, request: AssignmentRead,
  world: WorldAddress, caller?: AuthenticatedCaller): { id: string; original?: RemoteAssignmentRef; received?: AssignmentView } {
  const { params, target, commandId } = request;
  if (!sameWorld(target, world) || !sameWorld(viewer.author, world)) throw localFailure('ACCESS_DENIED', commandId);
  const supplied = 'original' in params ? params.original : undefined;
  const id = 'assignmentId' in params ? params.assignmentId : remoteAssignmentKey(params.original);
  const own = readRow<Assignment>(db, 'assignments.assignment', supplied?.assignmentId ?? id);
  if (own && (!supplied || sameWorld(supplied.origin.role, world))) {
    const { deviceId, instanceId, worldId } = own.origin.role;
    const key = supplied ? remoteAssignmentKey(supplied) : JSON.stringify([deviceId, instanceId, worldId, own.assignmentId]);
    const row = readRow<PeerAssignment>(db, 'assignments.peerOriginal', key);
    if (supplied && !isDeepStrictEqual(row?.original, supplied)) throw localFailure('WRITE_CONFLICT', commandId);
    return { id: own.assignmentId, ...(row && { original: row.original }) };
  }
  const row = readRow<PeerAssignment>(db, 'assignments.peerOriginal', id);
  if (supplied && !isDeepStrictEqual(row?.original, supplied)) throw localFailure('WRITE_CONFLICT', commandId);
  if (!row || !sameWorld(row.original.assignee, world)) return { id };
  const source = row.original.origin.role;
  const linked = db.prepare(`SELECT l.value_json AS letter FROM current_rows l JOIN current_rows i
    ON i.domain='devices.peerInbox' AND i.id=l.id WHERE l.domain='devices.peerLetter'
      AND i.value_json ->> '$.commandId'=? AND i.value_json ->> '$.source.deviceId'=?
      AND i.value_json ->> '$.source.instanceId'=? AND i.value_json ->> '$.source.worldId'=?
      AND l.value_json ->> '$.sourceMessageId'=?`).all(row.assignment.dispatchCommandId, source.deviceId, source.instanceId,
    source.worldId, row.original.origin.messageId);
  const reader = openRoleActivityRead(db, { world, roleId: row.original.assignee.roleId }, viewer);
  for (const item of linked) {
    const letter = JSON.parse(String(item.letter)) as FiledLetter;
    const meta = readMessageMeta(db, letter.messageId);
    if (meta?.causeId !== id || !meta.isDeliveredTo(row.original.assignee)) continue;
    const original = reader.messageLink(letter.messageId);
    if (!original) continue;
    const deliveries: AssignmentView['deliveries'] = [];
    for (const filed of db.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.peerDelivery' AND value_json->>'$.original.assignmentId'=? ORDER BY commit_sequence,id").iterate(row.original.assignmentId)) {
      const entry = JSON.parse(String(filed.value_json)) as { original: RemoteAssignmentRef; delivery: Delivery; messageId: string };
      if (!isDeepStrictEqual(entry.original, row.original) || !reader.mailIsVisible(entry.messageId)) continue;
      const reply = reconstructMessage(db, entry.messageId, row.assignment.workspace);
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
      deliveries, worktrees, ...(caller && assignmentAttachments(db, world, caller, row.original, letter.attachments)), ...(original.recordId && { recordId: original.recordId }) } };
  }
  throw localFailure('NOT_FOUND', commandId);
}
