import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { BlindReplyView, CompanyAddress, ConversationSnapshot, Message, RecipientReceipt, RecordSourceRef, RoleAddress } from '@rawdesk/contracts/base';
import type { MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import type { Correction, DeliveryLookup, DeliveryStatus, MessageDelivery } from '@rawdesk/contracts/intervention';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import { asMember, memberKey, requestsWake, sameCompany } from '@rawdesk/conversations/members';
import { canReadBlindReply, type ConversationViewer } from '@rawdesk/conversations/visibility';
import { queuedDelivery } from '@rawdesk/conversations/delivery';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import { watermark } from './company-db.js';

function stored<T>(db: DatabaseSync, domain: string, id: string): T | undefined {
  const row = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
  return row && JSON.parse(String(row.value_json));
}

export function roleDelivery(db: DatabaseSync, role: RoleAddress, mail: Message<'wire'>) {
  const delivery = stored<RecipientReceipt>(db, 'conversations.delivery', JSON.stringify([mail.messageId, role.roleId]));
  if (delivery?.messageId === mail.messageId && delivery.memberVersion === mail.memberVersion && isDeepStrictEqual(delivery.recipient, role))
    return delivery;
}

export function mailWakesRole(db: DatabaseSync, role: RoleAddress, mail: Message<'wire'>) {
  if (!roleDelivery(db, role, mail) || stored(db, 'execution.mailSource', mail.messageId)) return false;
  const ref = membershipVersionRef(mail.conversationId, mail.memberVersion);
  const snapshot = stored<MembershipSnapshot>(db, ref.domain, ref.id);
  return requestsWake(mail, role, snapshot);
}

function* blindReplies(db: DatabaseSync, viewer: ConversationViewer, after: number, conversationId?: string, replyId?: string,
  role?: RoleAddress): Iterable<BlindReplyView> {
  const select = db.prepare(`SELECT * FROM conversations_blind_reply WHERE commit_sequence > ?
    ${conversationId === undefined ? '' : ' AND conversation_id = ?'}
    ${replyId === undefined ? '' : ' AND reply_id = ?'} ORDER BY commit_sequence, conversation_id, reply_id`);
  const mailboxMember = role && memberKey(asMember(role));
  for (const row of select.iterate(after, ...(conversationId === undefined ? [] : [conversationId]), ...(replyId === undefined ? [] : [replyId]))) {
    const parties = { author: JSON.parse(String(row.author_json)), collector: JSON.parse(String(row.collector_json)) };
    if (!canReadBlindReply(viewer, parties)) continue;
    const conversationId = String(row.conversation_id);
    const memberVersion = Number(row.member_version);
    if (mailboxMember && mailboxMember !== memberKey(parties.author) && mailboxMember !== memberKey(parties.collector)) {
      const ref = membershipVersionRef(conversationId, memberVersion);
      const snapshot = stored<MembershipSnapshot>(db, ref.domain, ref.id);
      if (!snapshot?.members.some(member => memberKey(member) === mailboxMember)) continue;
    }
    yield { ...parties, conversationId, replyId: String(row.reply_id), memberVersion,
      body: String(row.body), sourceRefs: JSON.parse(String(row.source_refs_json)),
      receipt: { commandId: String(row.command_id), commitSequence: Number(row.commit_sequence) } } satisfies BlindReplyView;
  }
}

export function readBlindReply(db: DatabaseSync, viewer: ConversationViewer, conversationId: string, replyId: string) {
  for (const reply of blindReplies(db, viewer, 0, conversationId, replyId)) return reply;
}

// Resolve the canonical holder/source and record ID before applying this predicate to
// originals, round evidence, material references, and candidate sets used for counts.
export function canReadMailSource(db: DatabaseSync, viewer: ConversationViewer, source: RecordSourceRef) {
  const matching = db.prepare(`SELECT b.author_json, b.collector_json FROM conversations_blind_reply b
    WHERE EXISTS (SELECT 1 FROM json_each(b.source_refs_json) r
      WHERE r.value ->> '$.holder.deviceId'=? AND r.value ->> '$.holder.instanceId'=?
      AND (r.value ->> '$.sourceId'=? OR coalesce(r.value ->> '$.recordId',
        json_array(r.value ->> '$.holder.deviceId', r.value ->> '$.holder.instanceId', r.value ->> '$.sourceId'))=?))`);
  for (const row of matching.iterate(source.holder.deviceId, source.holder.instanceId, source.sourceId, source.recordId ?? null)) {
    if (!canReadBlindReply(viewer, { author: JSON.parse(String(row.author_json)), collector: JSON.parse(String(row.collector_json)) })) return false;
  }
  const mail = stored<Message<'wire'>>(db, 'conversations.message', source.sourceId);
  if (mail && mail.sender.deviceId === source.holder.deviceId && mail.sender.instanceId === source.holder.instanceId)
    return canReadRevealedMail(db, viewer, mail);
  return true;
}

export function readMailOriginal(db: DatabaseSync, viewer: ConversationViewer, recordId: string) {
  const record = stored<OriginalRecord<'wire'>>(db, 'memory.original', recordId);
  if (record && record.role && sameCompany(viewer.author, record.role) && canReadMailSource(db, viewer, record)) return record;
}

function canReadRevealedMail(db: DatabaseSync, viewer: ConversationViewer, mail: Message<'wire'>) {
  const published = db.prepare(`SELECT b.author_json, b.collector_json FROM current_rows r
    LEFT JOIN conversations_blind_reply b ON b.conversation_id=r.value_json ->> '$.conversationId'
      AND b.reply_id=r.value_json ->> '$.replyId'
    WHERE r.domain='conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId'=? LIMIT 1`).get(mail.messageId);
  if (!published) return true;
  if (!sameCompany(viewer.author, mail.sender)) return false;
  if (published.author_json !== null && canReadBlindReply(viewer, { author: JSON.parse(String(published.author_json)),
    collector: JSON.parse(String(published.collector_json)) })) return true;
  if (viewer.author.kind !== 'role') return false;
  const { subjectId, companyId, instanceId, deviceId } = viewer.author;
  return !!roleDelivery(db, { roleId: subjectId, companyId, instanceId, deviceId }, mail);
}

function position(db: DatabaseSync, target: CompanyAddress, filter: Record<string, unknown>) {
  return { target, filter, connectionGeneration: 1, complete: true, watermark: watermark(db), snapshotId: randomUUID() };
}

type MailboxLookup = { conversationId?: string; afterSequence: number; role: RoleAddress };

// Queries and subscriptions use the same projection, each in its caller's read transaction.
export function readGroupMailbox(db: DatabaseSync, viewer: ConversationViewer, lookup: MailboxLookup): ConversationSnapshot<'wire'> {
  const { role, conversationId, afterSequence } = lookup;
  const messages: Message<'wire'>[] = [];
  const deliveries: RecipientReceipt[] = [];
  if (sameCompany(viewer.author, role)) {
    const letters = db.prepare(`SELECT m.value_json AS mail, m.commit_sequence AS seq, d.value_json AS delivery
      FROM current_rows m LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
      WHERE m.domain='conversations.message' ${conversationId === undefined ? '' : "AND m.value_json ->> '$.conversationId'=?"}
      AND (d.id IS NOT NULL OR (m.value_json ->> '$.sender.kind'='role' AND m.value_json ->> '$.sender.subjectId'=?))
      AND (m.commit_sequence>? OR EXISTS (SELECT 1 FROM json_each(m.value_json, '$.recipients') r
        JOIN current_rows changed ON changed.domain='conversations.delivery'
          AND changed.id=json_array(m.id, r.value ->> '$.roleId') AND changed.commit_sequence>?))
      ORDER BY m.commit_sequence, m.id`);
    const receipts = db.prepare(`SELECT d.value_json FROM json_each(?) r JOIN current_rows d
      ON d.domain='conversations.delivery' AND d.id=json_array(?, r.value ->> '$.roleId')
      WHERE d.commit_sequence>? ORDER BY d.commit_sequence, d.id`);
    for (const row of letters.iterate(role.roleId, ...(conversationId === undefined ? [] : [conversationId]), role.roleId, afterSequence, afterSequence)) {
      const mail = JSON.parse(String(row.mail)) as Message<'wire'>;
      const delivery = row.delivery === null ? undefined : JSON.parse(String(row.delivery)) as RecipientReceipt;
      const own = delivery?.memberVersion === mail.memberVersion && isDeepStrictEqual(delivery.recipient, role);
      const authored = memberKey(mail.sender) === memberKey(asMember(role));
      if ((!own && !authored) || !canReadRevealedMail(db, viewer, mail)) continue;
      if (Number(row.seq) > afterSequence) messages.push(mail);
      for (const receipt of receipts.iterate(JSON.stringify(mail.recipients), mail.messageId, afterSequence)) {
        deliveries.push(JSON.parse(String(receipt.value_json)));
      }
    }
  }
  const visible = sameCompany(viewer.author, role) ? [...blindReplies(db, viewer, afterSequence, conversationId, undefined, role)] : [];
  return { messages, deliveries, ...(visible.length && { blindReplies: visible }),
    position: position(db, role, { afterSequence, ...(conversationId !== undefined && { conversationId }) }) };
}

export function readGroupDeliveryStatus(db: DatabaseSync, viewer: ConversationViewer, role: RoleAddress, lookup: DeliveryLookup): DeliveryStatus<'wire'> {
  const messages: MessageDelivery[] = [];
  const corrections: Correction<'wire'>[] = [];
  if (sameCompany(viewer.author, role)) {
    const key = lookup.commandId === undefined ? 'conversationId' : 'commandId';
    const letters = db.prepare(`SELECT m.value_json AS mail, d.value_json AS delivery,
        e.value_json AS evidence, c.value_json AS correction, a.id AS dispatch_id, a.value_json ->> '$.offeredTo.roleId' AS offered_to
      FROM current_rows m JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
      LEFT JOIN current_rows e ON e.domain='conversations.roundDelivery' AND e.id=d.id
      LEFT JOIN current_rows c ON c.domain='conversations.correction' AND c.id=m.id
      LEFT JOIN current_rows a ON a.domain='assignments.assignment' AND a.id=m.value_json ->> '$.causeId'
        AND a.value_json ->> '$.origin.messageId'=m.id
      WHERE m.domain='conversations.message' AND m.value_json ->> '$.${key}'=? ORDER BY m.commit_sequence, m.id`);
    for (const row of letters.iterate(role.roleId, lookup.commandId ?? lookup.conversationId!)) {
      const mail = JSON.parse(String(row.mail)) as Message<'wire'>;
      const delivery = JSON.parse(String(row.delivery)) as RecipientReceipt;
      if (!isDeepStrictEqual(delivery.recipient, role) || delivery.memberVersion !== mail.memberVersion || !canReadRevealedMail(db, viewer, mail)) continue;
      if (row.evidence) messages.push(JSON.parse(String(row.evidence)));
      else if (delivery.status !== 'consumed' && (row.dispatch_id == null || row.offered_to === role.roleId)) {
        const evidence = queuedDelivery(mail, role);
        messages.push(mailWakesRole(db, role, mail) ? evidence : { ...evidence, state: 'nextRound' });
      }
      if (row.correction) {
        const correction = JSON.parse(String(row.correction)) as Correction<'wire'>;
        if (isDeepStrictEqual(correction.message.role, role)) corrections.push(correction);
      }
    }
  }
  return { messages, corrections, position: position(db, role, lookup) };
}
