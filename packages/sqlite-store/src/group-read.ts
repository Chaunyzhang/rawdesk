import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { WorldAddress, ConversationSnapshot, Message, RecipientReceipt, RoleAddress } from '@rawdesk/contracts/base';
import type { MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import type { Correction, DeliveryLookup, DeliveryStatus, MessageDelivery } from '@rawdesk/contracts/intervention';
import type { RoundRef } from '@rawdesk/contracts/round';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import { asMember, memberKey, requestsWake, sameWorld } from '@rawdesk/conversations/members';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { queuedDelivery } from '@rawdesk/conversations/delivery';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import { watermark } from './world-db.js';
import { blindReplies, canReadMailSource, roleDelivery, stored } from './source-visibility.js';

export { canReadMailSource, readBlindReply, readMailOriginal, roleDelivery } from './source-visibility.js';

export function mailWakesRole(db: DatabaseSync, role: RoleAddress, mail: Message) {
  if (!roleDelivery(db, role, mail) || stored(db, 'execution.mailSource', mail.messageId)) return false;
  const ref = membershipVersionRef(mail.conversationId, mail.memberVersion);
  const snapshot = stored<MembershipSnapshot>(db, ref.domain, ref.id);
  return requestsWake(mail, role, snapshot);
}

function position(db: DatabaseSync, target: WorldAddress, filter: Record<string, unknown>) {
  return { target, filter, connectionGeneration: 1, complete: true, watermark: watermark(db), snapshotId: randomUUID() };
}

type MailboxLookup = { conversationId?: string; afterSequence: number; role: RoleAddress };

// Queries and subscriptions use the same projection, each in its caller's read transaction.
export function readGroupMailbox(db: DatabaseSync, viewer: ConversationViewer, lookup: MailboxLookup): ConversationSnapshot {
  const { role, conversationId, afterSequence } = lookup;
  const messages: Message[] = [];
  const deliveries: RecipientReceipt[] = [];
  if (sameWorld(viewer.author, role)) {
    const letters = db.prepare(`SELECT m.value_json AS mail,
        max(m.commit_sequence, coalesce(me.published_commit_sequence, m.commit_sequence)) AS seq,
        d.value_json AS delivery
      FROM current_rows m
      LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
      LEFT JOIN memory_entries me ON me.category='message' AND me.world_id=? AND me.entry_key=m.id
      WHERE m.domain='conversations.message' ${conversationId === undefined ? '' : "AND m.value_json ->> '$.conversationId'=?"}
      AND NOT EXISTS (SELECT 1 FROM memory_pending_sources p
        WHERE p.message_id = m.id AND p.category IN ('message','assignment','delivery','correction'))
      AND (d.id IS NOT NULL OR (m.value_json ->> '$.sender.kind'='role' AND m.value_json ->> '$.sender.subjectId'=?))
      AND (m.commit_sequence>? OR me.published_commit_sequence>? OR EXISTS (SELECT 1 FROM json_each(m.value_json, '$.recipients') r
        JOIN current_rows changed ON changed.domain='conversations.delivery'
          AND changed.id=json_array(m.id, r.value ->> '$.roleId') AND changed.commit_sequence>?))
      ORDER BY seq, m.id`);
    const receipts = db.prepare(`SELECT d.value_json FROM json_each(?) r JOIN current_rows d
      ON d.domain='conversations.delivery' AND d.id=json_array(?, r.value ->> '$.roleId')
      AND (d.value_json ->> '$.recipient.deviceId', d.value_json ->> '$.recipient.instanceId', d.value_json ->> '$.recipient.worldId')
        = (r.value ->> '$.deviceId', r.value ->> '$.instanceId', r.value ->> '$.worldId')
      WHERE d.commit_sequence>? ORDER BY d.commit_sequence, d.id`);
    for (const row of letters.iterate(role.roleId, role.worldId, ...(conversationId === undefined ? [] : [conversationId]), role.roleId, afterSequence, afterSequence, afterSequence)) {
      const mail = JSON.parse(String(row.mail)) as Message;
      const delivery = row.delivery === null ? undefined : JSON.parse(String(row.delivery)) as RecipientReceipt;
      const own = delivery?.memberVersion === mail.memberVersion && isDeepStrictEqual(delivery.recipient, role);
      const authored = memberKey(mail.sender) === memberKey(asMember(role));
      if ((!own && !authored) || !canReadMailSource(db, viewer, { holder: mail.sender, sourceId: mail.messageId })) continue;
      if (Number(row.seq) > afterSequence) messages.push(mail);
      for (const receipt of receipts.iterate(JSON.stringify(mail.recipients), mail.messageId, afterSequence)) {
        deliveries.push(JSON.parse(String(receipt.value_json)));
      }
    }
  }
  const visible = sameWorld(viewer.author, role) ? [...blindReplies(db, viewer, afterSequence, conversationId, undefined, role)] : [];
  const replies: NonNullable<ConversationSnapshot['replies']> = [];
  const ownerChat = 'owner/' + role.roleId;
  if (sameWorld(viewer.author, role) && (conversationId === undefined || conversationId === ownerChat)) {
    const sources = db.prepare(`SELECT e.value_json,
        max(e.commit_sequence, coalesce(me.published_commit_sequence, e.commit_sequence)) AS commit_sequence
      FROM current_rows e
      LEFT JOIN memory_entries me ON me.category='roundReply' AND me.world_id=?
        AND me.entry_key=json_array(e.value_json ->> '$.round.attemptId', e.id)
      WHERE e.domain='execution.finalEvidence' AND e.value_json ->> '$.kind'='reply'
        AND e.value_json ->> '$.round.role.roleId'=? AND e.value_json ->> '$.conversationId'=?
        AND NOT EXISTS (SELECT 1 FROM memory_pending_sources p WHERE p.category='roundReply' AND p.source_id=e.id)
        AND (e.commit_sequence>? OR me.published_commit_sequence>?)
      ORDER BY 2, e.id`);
    for (const row of sources.iterate(role.worldId, role.roleId, ownerChat, afterSequence, afterSequence)) {
      const source = JSON.parse(String(row.value_json)) as OriginalRecord & { round: RoundRef };
      if (!canReadMailSource(db, viewer, source)) continue;
      replies.push({ round: source.round, sourceId: source.sourceId, conversationId: ownerChat,
        body: source.body, commitSequence: Number(row.commit_sequence) });
    }
  }
  return { messages, deliveries, ...(replies.length && { replies }), ...(visible.length && { blindReplies: visible }),
    position: position(db, role, { afterSequence, ...(conversationId !== undefined && { conversationId }) }) };
}

export function readGroupDeliveryStatus(db: DatabaseSync, viewer: ConversationViewer, role: RoleAddress, lookup: DeliveryLookup): DeliveryStatus {
  const messages: MessageDelivery[] = [];
  const corrections: Correction[] = [];
  if (sameWorld(viewer.author, role)) {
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
      const mail = JSON.parse(String(row.mail)) as Message;
      const delivery = JSON.parse(String(row.delivery)) as RecipientReceipt;
      if (!isDeepStrictEqual(delivery.recipient, role) || delivery.memberVersion !== mail.memberVersion || !canReadMailSource(db, viewer, { holder: mail.sender, sourceId: mail.messageId })) continue;
      if (row.evidence) messages.push(JSON.parse(String(row.evidence)));
      else if (delivery.status !== 'consumed' && (row.dispatch_id == null || row.offered_to === role.roleId)) {
        const evidence = queuedDelivery(mail, role);
        messages.push(mailWakesRole(db, role, mail) ? evidence : { ...evidence, state: 'nextRound' });
      }
      if (row.correction) {
        const correction = JSON.parse(String(row.correction)) as Correction;
        if (isDeepStrictEqual(correction.message.role, role)) corrections.push(correction);
      }
    }
  }
  return { messages, corrections, position: position(db, role, lookup) };
}
