import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type { WorldAddress, BlindReplyView, Message, MessageAuthor, RecipientReceipt, RecordSourceRef, RoleAddress } from '@rawdesk/contracts/base';
import type { MembershipSnapshot, RevealDelivery } from '@rawdesk/contracts/collaboration';
import type { Correction } from '@rawdesk/contracts/intervention';
import type { RoundRef } from '@rawdesk/contracts/round';
import type { ActivityDetail, OriginalRecord } from '@rawdesk/contracts/original';
import type { Assignment, Delivery } from '@rawdesk/contracts/work';
import { asMember, memberKey, sameWorld } from '@rawdesk/conversations/members';
import { canReadBlindReply, isTrustedOwner, type ConversationViewer } from '@rawdesk/conversations/visibility';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import { watermark } from './world-db.js';

type Evidence = RecordSourceRef & { body?: string; causeId?: string; replyTo?: RecordSourceRef; activity?: ActivityDetail; round?: RoundRef };

const lazy = (db: DatabaseSync, sql: string): (() => StatementSync) => {
  let compiled: StatementSync | undefined;
  return () => (compiled ??= db.prepare(sql));
};

function buildStatements(db: DatabaseSync) {
  return {
    worldState: lazy(db, 'SELECT device_id, instance_id, world_id FROM world_state'),
    totalChanges: lazy(db, 'SELECT total_changes() AS n'),
    byKey: lazy(db, 'SELECT version, value_json, commit_sequence FROM current_rows WHERE domain=? AND id=?'),
    hasExactOriginal: lazy(db, `SELECT 1 FROM current_rows WHERE domain='memory.original' AND id=?
      AND json_type(value_json,'$.recordId')='text' AND value_json ->> '$.recordId'=?
      AND json_type(value_json,'$.sourceId')='text' AND value_json ->> '$.sourceId'=?
      AND json_type(value_json,'$.holder.deviceId')='text' AND value_json ->> '$.holder.deviceId'=?
      AND json_type(value_json,'$.holder.instanceId')='text' AND value_json ->> '$.holder.instanceId'=? LIMIT 1`),
    revealByMessage: lazy(db, `SELECT r.value_json AS delivery, b.author_json, b.collector_json
      FROM current_rows r
      LEFT JOIN memory_blind_originals b ON b.conversation_id=r.value_json ->> '$.conversationId'
        AND b.reply_id=r.value_json ->> '$.replyId'
      WHERE r.domain='conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId'=?`),
    blindByRecord: lazy(db, 'SELECT author_json, collector_json FROM memory_blind_originals WHERE record_id=? LIMIT 1'),
    blindCommittedByPk: lazy(db, `SELECT author_json, collector_json FROM memory_blind_originals
      WHERE conversation_id=? AND reply_id=? AND holder_device_id=? AND holder_instance_id=?
        AND json_array(conversation_id, reply_id)=? LIMIT 1`),
    blindPendingByRecord: lazy(db, 'SELECT author_json, collector_json FROM memory_pending_blind_replies WHERE record_id=? LIMIT 1'),
    blindPendingByPk: lazy(db, `SELECT author_json, collector_json FROM memory_pending_blind_replies
      WHERE conversation_id=? AND reply_id=? AND holder_device_id=? AND holder_instance_id=?
        AND json_array(conversation_id, reply_id)=? LIMIT 1`),
    hasBlindOriginals: lazy(db, 'SELECT 1 FROM memory_blind_originals LIMIT 1'),
    hasPendingBlind: lazy(db, 'SELECT 1 FROM memory_pending_blind_replies LIMIT 1'),
    hasBlindRefs: lazy(db, 'SELECT 1 FROM memory_blind_source_refs LIMIT 1'),
    hasPendingSources: lazy(db, 'SELECT 1 FROM memory_pending_sources LIMIT 1'),
    hasRevealDelivery: lazy(db, "SELECT 1 FROM current_rows WHERE domain='conversations.revealDelivery' LIMIT 1"),
    revealMessageIds: lazy(db, "SELECT value_json ->> '$.mail.messageId' AS mid FROM current_rows WHERE domain='conversations.revealDelivery' LIMIT 65"),
    mappedRecByMessage: lazy(db, 'SELECT DISTINCT record_id FROM memory_message_map WHERE message_id=?'),
    hasCorrections: lazy(db, "SELECT 1 FROM current_rows WHERE domain='conversations.correction' LIMIT 1"),
    hasEvidence: lazy(db, "SELECT 1 FROM current_rows WHERE domain='execution.finalEvidence' LIMIT 1"),
    blindCommittedOne: lazy(db, 'SELECT * FROM memory_blind_originals WHERE conversation_id=? AND reply_id=?'),
    blindPendingOne: lazy(db, 'SELECT * FROM memory_pending_blind_replies WHERE conversation_id=? AND reply_id=?'),
    blindRepliesAll: lazy(db, `SELECT * FROM memory_blind_originals WHERE published_commit_sequence > ?
      ORDER BY published_commit_sequence, conversation_id, reply_id`),
    blindRepliesAllReply: lazy(db, `SELECT * FROM memory_blind_originals WHERE published_commit_sequence > ?
      AND reply_id = ? ORDER BY published_commit_sequence, conversation_id, reply_id`),
    blindRepliesConv: lazy(db, `SELECT * FROM memory_blind_originals WHERE conversation_id = ? AND published_commit_sequence > ?
      ORDER BY published_commit_sequence, conversation_id, reply_id`),
    blindRepliesConvReply: lazy(db, `SELECT * FROM memory_blind_originals WHERE conversation_id = ? AND published_commit_sequence > ?
      AND reply_id = ? ORDER BY published_commit_sequence, conversation_id, reply_id`),
    refBySource: lazy(db, `SELECT author_json, collector_json FROM memory_blind_source_refs
      WHERE holder_device_id=? AND holder_instance_id=? AND source_id=?`),
    refByRecord: lazy(db, 'SELECT author_json, collector_json FROM memory_blind_source_refs WHERE record_id=?'),
    mappedByMsgHolder: lazy(db, `SELECT message_id, holder_device_id, holder_instance_id, source_id, record_id
      FROM memory_message_map WHERE message_id=? AND holder_device_id=? AND holder_instance_id=? LIMIT 1`),
    mappedByRec: lazy(db, 'SELECT message_id, holder_device_id, holder_instance_id FROM memory_message_map WHERE record_id=?'),
    pendingByMsgHolder: lazy(db, `SELECT holder_device_id, holder_instance_id, source_id, record_id
      FROM memory_pending_sources WHERE message_id=? AND holder_device_id=? AND holder_instance_id=?
      AND category IN ('message','assignment','delivery','correction') LIMIT 1`),
    pendingByRec: lazy(db, 'SELECT message_id, holder_device_id, holder_instance_id FROM memory_pending_sources WHERE record_id=?'),
    mapFullByMessage: lazy(db, `SELECT message_id, record_id, holder_device_id, holder_instance_id, source_id,
      sender_json, cause_kind, cause_id FROM memory_message_map WHERE message_id=?`),
    pendingByMessageAny: lazy(db, `SELECT holder_device_id, holder_instance_id, source_id, record_id, payload_json
      FROM memory_pending_sources WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`),
    pendingBySourceAny: lazy(db, `SELECT holder_device_id, holder_instance_id, source_id, record_id, category, conversation_id, payload_json
      FROM memory_pending_sources WHERE source_id=? OR record_id=? LIMIT 1`),
    pendingSourcesAll: lazy(db, `SELECT pending_id, category, holder_device_id, holder_instance_id, source_id, record_id,
      world_id, scope, scope_id, role_id, conversation_id, message_id, attempt_id,
      created_commit_sequence, created_ordinal, payload_json, error_message
      FROM memory_pending_sources ORDER BY created_commit_sequence ASC, created_ordinal ASC`),
    evidenceExact: lazy(db, `SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence' AND id=?
      AND value_json ->> '$.holder.deviceId'=? AND value_json ->> '$.holder.instanceId'=?`),
    callsByAttemptTool: lazy(db, `SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence'
      AND value_json ->> '$.round.attemptId'=? AND value_json ->> '$.activity.toolCallId'=?
      AND value_json ->> '$.activity.kind'='toolCall'`),
    evidenceByOriginalRef: lazy(db, `SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence'
      AND value_json ->> '$.round.attemptId'=? AND value_json ->> '$.originalRef'=?`),
    workByMessage: lazy(db, `SELECT id FROM current_rows WHERE
      (domain='assignments.assignment' AND id=? AND value_json ->> '$.origin.messageId'=?)
      OR (domain='assignments.delivery' AND value_json ->> '$.assignmentId'=? AND value_json ->> '$.mail.messageId'=?)`),
    mailsByIds: lazy(db, "SELECT id, version, value_json, commit_sequence FROM current_rows WHERE domain='conversations.message' AND id IN (SELECT value FROM json_each(?))"),
    mapFullByMessages: lazy(db, `SELECT message_id, record_id, holder_device_id, holder_instance_id, source_id,
      sender_json, cause_kind, cause_id FROM memory_message_map WHERE message_id IN (SELECT value FROM json_each(?))`),
    blindByRecords: lazy(db, 'SELECT record_id, author_json, collector_json FROM memory_blind_originals WHERE record_id IN (SELECT value FROM json_each(?))'),
    evidenceByIds: lazy(db, `SELECT id, value_json, value_json ->> '$.holder.deviceId' AS holder_device_id,
      value_json ->> '$.holder.instanceId' AS holder_instance_id
      FROM current_rows WHERE domain='execution.finalEvidence' AND id IN (SELECT value FROM json_each(?))`),
  };
}

interface SourceAccessCaches {
  getBlindByRecord(recordId: string): { author_json: unknown; collector_json: unknown } | undefined;
  getEvidenceExact(sourceId: string, deviceId: string, instanceId: string): { value_json: unknown } | undefined;
  getMessageRow(messageId: string): { value: Message; version: number; commitSequence: number } | undefined;
}

const statementsCache = new WeakMap<DatabaseSync, ReturnType<typeof buildStatements> & { cachedWorldState?: { deviceId: string; instanceId: string; worldId: string } }>();

function statements(db: DatabaseSync) {
  let cached = statementsCache.get(db);
  if (!cached) {
    cached = buildStatements(db);
    statementsCache.set(db, cached);
  }
  return cached;
}

function readWorldStateCached(db: DatabaseSync) {
  const s = statements(db);
  if (s.cachedWorldState) return s.cachedWorldState;
  const row = s.worldState().get() as { device_id?: unknown; instance_id?: unknown; world_id?: unknown } | undefined;
  if (!row) return undefined;
  s.cachedWorldState = {
    deviceId: String(row.device_id),
    instanceId: String(row.instance_id),
    worldId: String(row.world_id),
  };
  return s.cachedWorldState;
}

function parsePairSourceId(sourceId: string): [string, string] | undefined {
  if (!sourceId.startsWith('[')) return undefined;
  try {
    const parsed = JSON.parse(sourceId) as unknown;
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return [parsed[0], parsed[1]];
    }
  } catch { /* Non-pair source IDs only use record_id lookup. */ }
  return undefined;
}

interface VisibilityFlags {
  hasBlindOriginals: boolean;
  hasPendingBlind: boolean;
  hasBlindRefs: boolean;
  hasPendingSources: boolean;
  hasRevealDelivery: boolean;
  revealedMessageIds?: Set<string> | null | undefined;
  revealedMappedRecordIds?: Set<string> | null | undefined;
  hasCorrections: boolean;
  hasEvidence: boolean;
}

/**
 * Reads and parses the current row for a `(domain, id)` pair, returning `undefined` when absent.
 */
export function stored<T>(db: DatabaseSync, domain: string, id: string): T | undefined {
  const row = statements(db).byKey().get(domain, id);
  return row && JSON.parse(String(row.value_json));
}

/**
 * Looks up a role's current delivery receipt when it matches both the message ID and member version.
 */
export function roleDelivery(db: DatabaseSync, role: RoleAddress, mail: Message) {
  const delivery = stored<RecipientReceipt>(db, 'conversations.delivery', JSON.stringify([mail.messageId, role.roleId]));
  if (delivery?.messageId === mail.messageId && delivery.memberVersion === mail.memberVersion && isDeepStrictEqual(delivery.recipient, role))
    return delivery;
}

function rowToBlindReply(row: Record<string, unknown>, after = 0, includePendingSeq = false): BlindReplyView | undefined {
  const seq = Number(includePendingSeq ? row.created_commit_sequence : row.published_commit_sequence);
  if (seq <= after) return undefined;
  return {
    author: JSON.parse(String(row.author_json)),
    collector: JSON.parse(String(row.collector_json)),
    conversationId: String(row.conversation_id),
    replyId: String(row.reply_id),
    memberVersion: Number(row.member_version),
    body: String(row.body),
    sourceRefs: JSON.parse(String(row.source_refs_json)),
    receipt: { commandId: String(row.command_id), commitSequence: Number(row.created_commit_sequence) },
  } satisfies BlindReplyView;
}

/**
 * Streams committed blind replies published after `after`, optionally filtered to one conversation, reply, or mailbox role.
 */
export function* blindReplies(db: DatabaseSync, viewer: ConversationViewer, after: number, conversationId?: string, replyId?: string,
  role?: RoleAddress): Iterable<BlindReplyView> {
  const s = statements(db);
  const select = conversationId === undefined
    ? (replyId === undefined ? s.blindRepliesAll() : s.blindRepliesAllReply())
    : (replyId === undefined ? s.blindRepliesConv() : s.blindRepliesConvReply());
  const args = conversationId === undefined
    ? [after, ...(replyId === undefined ? [] : [replyId])]
    : [conversationId, after, ...(replyId === undefined ? [] : [replyId])];
  const mailboxMember = role && memberKey(asMember(role));
  for (const row of select.all(...args)) {
    const view = rowToBlindReply(row as Record<string, unknown>, after, false);
    if (!view || !canReadBlindReply(viewer, { author: view.author, collector: view.collector })) continue;
    if (mailboxMember && mailboxMember !== memberKey(view.author) && mailboxMember !== memberKey(view.collector)) {
      const ref = membershipVersionRef(view.conversationId, view.memberVersion);
      const snapshot = stored<MembershipSnapshot>(db, ref.domain, ref.id);
      if (!snapshot?.members.some(member => memberKey(member) === mailboxMember)) continue;
    }
    yield view;
  }
}

/**
 * Reads a single blind reply (committed or pending reconciliation) if `viewer` is permitted to see it.
 */
export function readBlindReply(db: DatabaseSync, viewer: ConversationViewer, conversationId: string, replyId: string): BlindReplyView | undefined {
  const s = statements(db);
  const committed = s.blindCommittedOne().get(conversationId, replyId);
  if (committed) {
    const view = rowToBlindReply(committed as Record<string, unknown>, -1, false);
    if (view && canReadBlindReply(viewer, { author: view.author, collector: view.collector })) return view;
    return undefined;
  }
  const pending = s.blindPendingOne().get(conversationId, replyId);
  if (pending) {
    const view = rowToBlindReply(pending as Record<string, unknown>, -1, true);
    if (view && canReadBlindReply(viewer, { author: view.author, collector: view.collector })) return view;
  }
  return undefined;
}

function canReadRevealedMail(db: DatabaseSync, viewer: ConversationViewer, messageId: string, senderHint?: MessageAuthor) {
  const revealRows = statements(db).revealByMessage().all(messageId);
  if (!revealRows.length) return true;
  const first = revealRows[0]!;
  const firstDelivery = JSON.parse(String(first.delivery)) as RevealDelivery;
  if (senderHint) {
    if (!sameWorld(viewer.author, senderHint)) return false;
  } else if (!sameWorld(viewer.author, firstDelivery.mail.role)) {
    return false;
  }
  if (first.author_json !== null && canReadBlindReply(viewer, {
    author: JSON.parse(String(first.author_json)),
    collector: JSON.parse(String(first.collector_json)),
  })) return true;
  if (viewer.author.kind !== 'role') return false;
  const { subjectId, worldId, instanceId, deviceId } = viewer.author;
  const viewerRole: RoleAddress = { roleId: subjectId, worldId, instanceId, deviceId };
  const liveMail = stored<Message>(db, 'conversations.message', messageId);
  if (liveMail) return !!roleDelivery(db, viewerRole, liveMail);
  // After mailbox rows are deleted, conversations.revealDelivery holds the authoritative role-address grants.
  return revealRows.some(r => isDeepStrictEqual((JSON.parse(String(r.delivery)) as RevealDelivery).mail.role, viewerRole));
}

function directMailSource(
  db: DatabaseSync,
  viewer: ConversationViewer,
  source: RecordSourceRef,
  flags?: VisibilityFlags,
  caches?: SourceAccessCaches,
): boolean {
  const s = statements(db);
  const computedRecordId = source.recordId ?? originalId(source);
  const pair = parsePairSourceId(source.sourceId);

  if (!flags || flags.hasBlindOriginals) {
    const privateCommitted = (caches ? caches.getBlindByRecord(computedRecordId) : s.blindByRecord().get(computedRecordId))
      ?? (pair ? s.blindCommittedByPk().get(pair[0], pair[1], source.holder.deviceId, source.holder.instanceId, source.sourceId) : undefined);
    if (privateCommitted && !canReadBlindReply(viewer, {
      author: JSON.parse(String(privateCommitted.author_json)),
      collector: JSON.parse(String(privateCommitted.collector_json)),
    })) return false;
  }

  if (!flags || flags.hasPendingBlind) {
    const privatePending = s.blindPendingByRecord().get(computedRecordId)
      ?? (pair ? s.blindPendingByPk().get(pair[0], pair[1], source.holder.deviceId, source.holder.instanceId, source.sourceId) : undefined);
    if (privatePending && !canReadBlindReply(viewer, {
      author: JSON.parse(String(privatePending.author_json)),
      collector: JSON.parse(String(privatePending.collector_json)),
    })) return false;
  }

  let seenRefs: Set<string> | undefined;
  const checkRefs = (holderDev: string, holderInst: string, srcId: string, recId: string): boolean => {
    if (flags && !flags.hasBlindRefs) return true;
    const refKey = `${holderDev}\0${holderInst}\0${srcId}\0${recId}`;
    seenRefs ??= new Set<string>();
    if (seenRefs.has(refKey)) return true;
    seenRefs.add(refKey);
    for (const row of s.refBySource().all(holderDev, holderInst, srcId)) {
      if (!canReadBlindReply(viewer, { author: JSON.parse(String(row.author_json)), collector: JSON.parse(String(row.collector_json)) }))
        return false;
    }
    for (const row of s.refByRecord().all(recId)) {
      if (!canReadBlindReply(viewer, { author: JSON.parse(String(row.author_json)), collector: JSON.parse(String(row.collector_json)) }))
        return false;
    }
    return true;
  };

  if (!checkRefs(source.holder.deviceId, source.holder.instanceId, source.sourceId, computedRecordId)) return false;

  let seenRevealed: Set<string> | undefined;
  const checkRevealed = (messageId: string, senderHint?: MessageAuthor): boolean => {
    if (flags && (!flags.hasRevealDelivery || (flags.revealedMessageIds && !flags.revealedMessageIds.has(messageId)))) {
      return true;
    }
    const hintKey = senderHint ? `${messageId}\0${senderHint.deviceId}\0${senderHint.instanceId}\0${senderHint.worldId}` : messageId;
    seenRevealed ??= new Set<string>();
    if (seenRevealed.has(hintKey)) return true;
    if (!canReadRevealedMail(db, viewer, messageId, senderHint)) return false;
    seenRevealed.add(hintKey);
    // Also mark unhinted check covered when revealByMessage returned 0 rows? Only if senderHint matches, so track exact hintKey.
    return true;
  };

  const needMappedChecks = !flags || flags.hasBlindRefs || (
    flags.hasRevealDelivery && (
      !flags.revealedMessageIds || !flags.revealedMappedRecordIds ||
      flags.revealedMessageIds.has(source.sourceId) || flags.revealedMappedRecordIds.has(computedRecordId)
    )
  );
  if (needMappedChecks) {
    const mappedByMsg = s.mappedByMsgHolder().get(source.sourceId, source.holder.deviceId, source.holder.instanceId);
    if (mappedByMsg) {
      const mHolderDev = String(mappedByMsg.holder_device_id);
      const mHolderInst = String(mappedByMsg.holder_instance_id);
      const mSrcId = String(mappedByMsg.source_id);
      const mRecId = String(mappedByMsg.record_id);
      if ((mSrcId !== source.sourceId || mRecId !== computedRecordId) &&
          !checkRefs(mHolderDev, mHolderInst, mSrcId, mRecId)) return false;
      if (!checkRevealed(String(mappedByMsg.message_id))) return false;
    }

    for (const m of s.mappedByRec().all(computedRecordId)) {
      if (String(m.holder_device_id) !== source.holder.deviceId || String(m.holder_instance_id) !== source.holder.instanceId) {
        continue;
      }
      const msgId = String(m.message_id);
      if (msgId !== source.sourceId && !checkRefs(source.holder.deviceId, source.holder.instanceId, msgId, computedRecordId)) return false;
      if (!checkRevealed(msgId)) return false;
    }
  }

  if (!flags || flags.hasPendingSources) {
    const pendingByMsg = s.pendingByMsgHolder().get(source.sourceId, source.holder.deviceId, source.holder.instanceId);
    if (pendingByMsg) {
      const pHolderDev = String(pendingByMsg.holder_device_id);
      const pHolderInst = String(pendingByMsg.holder_instance_id);
      const pSrcId = String(pendingByMsg.source_id);
      const pRecId = String(pendingByMsg.record_id);
      if ((pSrcId !== source.sourceId || pRecId !== computedRecordId) &&
          !checkRefs(pHolderDev, pHolderInst, pSrcId, pRecId)) return false;
      if (!checkRevealed(source.sourceId)) return false;
    }

    for (const p of s.pendingByRec().all(computedRecordId)) {
      if (String(p.holder_device_id) !== source.holder.deviceId || String(p.holder_instance_id) !== source.holder.instanceId) {
        continue;
      }
      const msgId = p.message_id === null ? undefined : String(p.message_id);
      if (msgId && msgId !== source.sourceId && !checkRefs(source.holder.deviceId, source.holder.instanceId, msgId, computedRecordId)) {
        return false;
      }
      if (msgId && !checkRevealed(msgId)) return false;
    }
  }

  if ((!flags || flags.hasRevealDelivery) && (!flags?.revealedMessageIds || flags.revealedMessageIds.has(source.sourceId))) {
    const mail = caches ? caches.getMessageRow(source.sourceId)?.value : stored<Message>(db, 'conversations.message', source.sourceId);
    if (mail && mail.sender.deviceId === source.holder.deviceId && mail.sender.instanceId === source.holder.instanceId) {
      return checkRevealed(mail.messageId, mail.sender);
    }
    const worldState = readWorldStateCached(db);
    const sameLocalHolder = worldState !== undefined
      && worldState.deviceId === source.holder.deviceId
      && worldState.instanceId === source.holder.instanceId;
    if (sameLocalHolder) {
      return checkRevealed(source.sourceId);
    }
  }
  return true;
}

/**
 * Checks whether `viewer` can read a piece of mail, blind-reply source, original record, or round evidence graph node.
 */
export function canReadMailSource(
  db: DatabaseSync,
  viewer: ConversationViewer,
  source: Evidence,
  visiting = new Set<string>(),
  flags?: VisibilityFlags,
  caches?: SourceAccessCaches,
): boolean {
  const s = statements(db);
  const canSeeReply = (reply: { conversationId?: unknown; replyId?: unknown }) =>
    typeof reply?.conversationId === 'string' && typeof reply.replyId === 'string' &&
    !!readBlindReply(db, viewer, reply.conversationId, reply.replyId);
  function visibleInput(evidence: Evidence, pairedTool?: string) {
    if (!evidence.body) return true;
    let tool = evidence.activity?.toolName ?? pairedTool;
    const send = (name: unknown) => typeof name === 'string' &&
      (name === 'conversation_send' || name === 'mcp__rawdesk__conversation_send');
    const toolResult = evidence.activity?.kind === 'toolResult';
    if (!send(tool) && !toolResult && !evidence.body.includes('driver.toolRequest')) return true;
    let input;
    try { input = JSON.parse(evidence.body); } catch { return true; }
    if (toolResult) {
      const stack: unknown[] = [input];
      while (stack.length) {
        const next = stack.pop();
        if (!next || typeof next !== 'object') continue;
        if (Array.isArray(next)) { for (const entry of next) stack.push(entry); continue; }
        const record = next as Record<string, any>;
        if (record.type === 'text' && typeof record.text === 'string') {
          try { stack.push(JSON.parse(record.text)); } catch { /* Plain text has no structured provenance. */ }
        }
        if (record.kind === 'blindReply') {
          const reply = record.value && typeof record.value === 'object'
            ? record.value
            : record.key && typeof record.key === 'object'
              ? record.key
              : record;
          if (!reply || typeof reply !== 'object' || !canSeeReply(reply as { conversationId?: unknown; replyId?: unknown })) return false;
        }
        if (typeof record.messageId === 'string' &&
            !directMailSource(db, viewer, { holder: evidence.holder, sourceId: record.messageId }, flags, caches)) return false;
        if (typeof record.sourceId === 'string' && !canReadMailSource(db, viewer, { holder:
          typeof record.holder?.deviceId === 'string' && typeof record.holder?.instanceId === 'string' ? record.holder : evidence.holder,
          sourceId: record.sourceId, ...(typeof record.recordId === 'string' && { recordId: record.recordId }) }, visiting, flags, caches)) return false;
        for (const entry of Object.values(record)) stack.push(entry);
      }
    }
    if (input?.kind === 'driver.toolRequest') { tool = input.toolName; input = input.input; }
    const params = input?.params;
    if (!send(tool) || params?.kind !== 'blindReply') return true;
    const role = evidence.round?.role;
    if (role && sameWorld(viewer.author, role) &&
        (isTrustedOwner(viewer) || memberKey(viewer.author) === memberKey(asMember(role)))) return true;
    if (typeof params.conversationId !== 'string' || typeof params.replyId !== 'string') return false;
    const reply = readBlindReply(db, viewer, params.conversationId, params.replyId);
    return !!reply && (!role || memberKey(reply.author) === memberKey(asMember(role)));
  }
  if (!directMailSource(db, viewer, source, flags, caches)) return false;
  const key = JSON.stringify([source.holder.deviceId, source.holder.instanceId, source.sourceId]);
  if (visiting.has(key)) return true;
  visiting.add(key);
  const row = !flags || flags.hasEvidence
    ? (caches
        ? caches.getEvidenceExact(source.sourceId, source.holder.deviceId, source.holder.instanceId)
        : s.evidenceExact().get(source.sourceId, source.holder.deviceId, source.holder.instanceId))
    : undefined;
  const evidence: Evidence = row ? JSON.parse(String(row.value_json)) : source;
  if (evidence.replyTo && !canReadMailSource(db, viewer, evidence.replyTo, visiting, flags, caches)) return false;
  if (evidence.causeId &&
      !canReadMailSource(db, viewer, { holder: evidence.holder, sourceId: evidence.causeId }, visiting, flags, caches)) return false;
  if (!visibleInput(evidence)) return false;
  const id = evidence.activity?.toolCallId, attempt = evidence.round?.attemptId;
  if (!id || !attempt || evidence.activity?.kind === 'toolCall') return true;
  for (const callRow of s.callsByAttemptTool().all(attempt, id)) {
    const call: Evidence = JSON.parse(String(callRow.value_json));
    if (!directMailSource(db, viewer, call, flags) || !visibleInput(call) || !visibleInput(evidence, call.activity?.toolName)) return false;
  }
  return true;
}

/**
 * Reads a `memory.original` record if `viewer` belongs to the same world (role- or world-owned)
 * and passes mail source visibility.
 */
export function readMailOriginal(db: DatabaseSync, viewer: ConversationViewer, recordId: string) {
  const record = stored<OriginalRecord>(db, 'memory.original', recordId);
  if (!record) return undefined;
  const inWorld = record.role
    ? sameWorld(viewer.author, record.role)
    : record.worldId === viewer.author.worldId
      && record.holder.deviceId === viewer.author.deviceId
      && record.holder.instanceId === viewer.author.instanceId;
  if (inWorld && canReadMailSource(db, viewer, record)) return record;
}

export interface PendingSourceRow {
  pending_id: string;
  category: string;
  holder_device_id: string;
  holder_instance_id: string;
  source_id: string;
  record_id: string;
  world_id: string;
  scope: string;
  scope_id: string | null;
  role_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  attempt_id: string | null;
  created_commit_sequence: number;
  created_ordinal: number;
  payload_json: string;
  error_message: string;
}

function pendingAffectsRole(db: DatabaseSync, row: PendingSourceRow, roleId: string): boolean {
  if (row.role_id === roleId || row.conversation_id === 'owner/' + roleId) return true;
  if (row.category === 'blindReply' && row.conversation_id) {
    try {
      const payload = JSON.parse(row.payload_json) as { replyId?: string };
      if (payload.replyId) {
        const b = statements(db).blindPendingOne().get(row.conversation_id, payload.replyId);
        if (b) {
          const author = JSON.parse(String(b.author_json)) as MessageAuthor;
          const collector = JSON.parse(String(b.collector_json)) as MessageAuthor;
          if ((author.kind === 'role' && author.subjectId === roleId) ||
              (collector.kind === 'role' && collector.subjectId === roleId)) return true;
        }
      }
    } catch { /* ignore */ }
  }
  if (row.message_id) {
    const msg = stored<Message>(db, 'conversations.message', row.message_id);
    if (msg) {
      if (msg.sender.kind === 'role' && msg.sender.subjectId === roleId) return true;
      if (Array.isArray(msg.recipients) && msg.recipients.some(r => r.roleId === roleId)) return true;
    }
  }
  if (row.category === 'assignment' || row.category === 'delivery') {
    const aId = row.category === 'assignment'
      ? row.source_id
      : stored<Delivery>(db, 'assignments.delivery', row.source_id)?.assignmentId;
    if (aId) {
      const assignment = stored<Assignment>(db, 'assignments.assignment', aId);
      if (assignment && (assignment.origin.role.roleId === roleId || assignment.offeredTo?.roleId === roleId)) return true;
      const state = stored<{ assignee?: RoleAddress }>(db, 'assignments.state', aId);
      if (state?.assignee?.roleId === roleId) return true;
    }
  }
  return false;
}

function canViewerReadPending(db: DatabaseSync, viewer: ConversationViewer, row: PendingSourceRow): boolean {
  if (row.category === 'blindReply' && row.conversation_id) {
    try {
      const payload = JSON.parse(row.payload_json) as { replyId?: string };
      if (payload.replyId) return !!readBlindReply(db, viewer, row.conversation_id, payload.replyId);
    } catch { return false; }
    return false;
  }
  const source: RecordSourceRef = {
    holder: { deviceId: row.holder_device_id, instanceId: row.holder_instance_id },
    sourceId: row.source_id,
    recordId: row.record_id,
  };
  if (!canReadMailSource(db, viewer, source)) return false;
  if (row.message_id && row.message_id !== row.source_id) {
    return canReadMailSource(db, viewer, {
      holder: { deviceId: row.holder_device_id, instanceId: row.holder_instance_id },
      sourceId: row.message_id,
    });
  }
  return true;
}

/**
 * Derives the memory publication watermark on the active read snapshot: `W` if no visible pending gaps
 * exist for the reader/scope, otherwise `earliestVisiblePendingCreatedCommit - 1`.
 */
export function derivedOriginalsWatermark(
  db: DatabaseSync,
  committedThrough: number,
  options?: { viewer?: ConversationViewer; roleId?: string; filterPending?: (row: PendingSourceRow) => boolean },
): number {
  const rows = statements(db).pendingSourcesAll().all() as unknown as PendingSourceRow[];
  for (const row of rows) {
    if (options?.roleId && !pendingAffectsRole(db, row, options.roleId)) continue;
    if (options?.viewer && !canViewerReadPending(db, options.viewer, row)) continue;
    if (options?.filterPending && !options.filterPending(row)) continue;
    return Math.max(0, Number(row.created_commit_sequence) - 1);
  }
  return committedThrough;
}

/**
 * Unified non-chat provenance and work/action visibility checks bound to one SQLite read snapshot.
 * Resolves committed memory mappings, live mailbox rows, and in-flight/pending-reconciliation sources.
 */
export function createSourceAccess(
  db: DatabaseSync,
  world: WorldAddress,
  viewer: ConversationViewer,
  options?: { staticSnapshot?: boolean },
) {
  const s = statements(db);
  const byKey = s.byKey();
  const hasExactOriginal = s.hasExactOriginal();
  const mapByMessage = s.mapFullByMessage();
  const pendingByMessage = s.pendingByMessageAny();
  const pendingBySource = s.pendingBySourceAny();
  const evidenceByOriginalRef = s.evidenceByOriginalRef();
  const workByMessage = s.workByMessage();
  const blindByRecord = s.blindByRecord();
  const blindPendingByRecord = s.blindPendingByRecord();
  const staticSnapshot = options?.staticSnapshot === true;

  const canReadCache = new Map<string, boolean>();
  const mailVisibleCache = new Map<string, boolean>();
  const canReadIdCache = new Map<string, boolean>();
  const hasMessageCache = new Map<string, boolean>();
  const rowCache = new Map<string, { value: unknown; version: number; commitSequence: number } | null>();
  const mappedCache = new Map<string, Record<string, SQLOutputValue> | null>();
  const blindByRecordCache = new Map<string, { author_json: unknown; collector_json: unknown } | null>();
  const evidenceByIdCache = new Map<string, { value_json: unknown; holder_device_id: unknown; holder_instance_id: unknown } | null>();
  const cloneRef = (ref: RecordSourceRef | undefined): RecordSourceRef | undefined =>
    ref && {
      holder: { deviceId: ref.holder.deviceId, instanceId: ref.holder.instanceId },
      sourceId: ref.sourceId,
      ...(ref.recordId !== undefined && { recordId: ref.recordId }),
    };

  let cachedWatermark = -1;
  let cachedChanges = -1;
  let cachedFlags: VisibilityFlags | undefined;
  let snapshotFreezeDepth = 0;
  const ensureFlags = (): VisibilityFlags => {
    if ((staticSnapshot || snapshotFreezeDepth > 0) && cachedFlags) return cachedFlags;
    const wm = staticSnapshot ? 0 : watermark(db);
    const changes = !staticSnapshot && db.isTransaction ? Number(s.totalChanges().get()!.n) : 0;
    if (!cachedFlags || (!staticSnapshot && (wm !== cachedWatermark || changes !== cachedChanges))) {
      if (cachedFlags) {
        canReadCache.clear();
        mailVisibleCache.clear();
        canReadIdCache.clear();
        hasMessageCache.clear();
        rowCache.clear();
        mappedCache.clear();
        blindByRecordCache.clear();
        evidenceByIdCache.clear();
      }
      const hasRevealDelivery = s.hasRevealDelivery().get() !== undefined;
      let revealedMessageIds: Set<string> | null | undefined;
      let revealedMappedRecordIds: Set<string> | null | undefined;
      if (hasRevealDelivery) {
        const rows = s.revealMessageIds().all();
        if (rows.length <= 64 && rows.every(r => typeof r.mid === 'string')) {
          revealedMessageIds = new Set(rows.map(r => String(r.mid)));
          revealedMappedRecordIds = new Set<string>();
          for (const mid of revealedMessageIds) {
            for (const mr of s.mappedRecByMessage().all(mid)) {
              revealedMappedRecordIds.add(String(mr.record_id));
            }
          }
        } else {
          revealedMessageIds = null;
          revealedMappedRecordIds = null;
        }
      }
      cachedWatermark = wm;
      cachedChanges = changes;
      cachedFlags = {
        hasBlindOriginals: s.hasBlindOriginals().get() !== undefined,
        hasPendingBlind: s.hasPendingBlind().get() !== undefined,
        hasBlindRefs: s.hasBlindRefs().get() !== undefined,
        hasPendingSources: s.hasPendingSources().get() !== undefined,
        hasRevealDelivery,
        revealedMessageIds,
        revealedMappedRecordIds,
        hasCorrections: s.hasCorrections().get() !== undefined,
        hasEvidence: s.hasEvidence().get() !== undefined,
      };
    }
    return cachedFlags!;
  };

  const row = <T>(domain: string, id: string): { value: T; version: number; commitSequence: number } | undefined => {
    ensureFlags();
    const key = domain + '\0' + id;
    const hit = rowCache.get(key);
    if (hit !== undefined) return hit ? hit as { value: T; version: number; commitSequence: number } : undefined;
    const r = byKey.get(domain, id);
    const parsed = r ? { value: JSON.parse(String(r.value_json)) as T, version: Number(r.version), commitSequence: Number(r.commit_sequence) } : null;
    rowCache.set(key, parsed);
    return parsed ?? undefined;
  };
  const getMappedRow = (id: string) => {
    ensureFlags();
    const hit = mappedCache.get(id);
    if (hit !== undefined) return hit ?? undefined;
    const r = mapByMessage.get(id) as Record<string, SQLOutputValue> | undefined;
    mappedCache.set(id, r ?? null);
    return r;
  };
  const accessCaches: SourceAccessCaches = {
    getBlindByRecord(recordId) {
      const hit = blindByRecordCache.get(recordId);
      if (hit !== undefined) return hit ?? undefined;
      const r = s.blindByRecord().get(recordId) as { author_json: unknown; collector_json: unknown } | undefined;
      blindByRecordCache.set(recordId, r ?? null);
      return r;
    },
    getEvidenceExact(sourceId, deviceId, instanceId) {
      const hit = evidenceByIdCache.get(sourceId);
      if (hit !== undefined) {
        if (!hit) return undefined;
        return hit.holder_device_id === deviceId && hit.holder_instance_id === instanceId
          ? { value_json: hit.value_json }
          : undefined;
      }
      const r = s.evidenceByIds().get(JSON.stringify([sourceId])) as
        { value_json: unknown; holder_device_id: unknown; holder_instance_id: unknown } | undefined;
      evidenceByIdCache.set(sourceId, r ?? null);
      if (!r) return undefined;
      return r.holder_device_id === deviceId && r.holder_instance_id === instanceId
        ? { value_json: r.value_json }
        : undefined;
    },
    getMessageRow: id => row<Message>('conversations.message', id),
  };
  const canRead = (source: RecordSourceRef): boolean => {
    const flags = ensureFlags();
    const ev = source as Evidence;
    if ('body' in ev || 'causeId' in ev || 'replyTo' in ev || 'activity' in ev) {
      return canReadMailSource(db, viewer, ev, new Set<string>(), flags, accessCaches);
    }
    const recId = source.recordId ?? originalId(source);
    const cacheKey = `${source.holder.deviceId}\0${source.holder.instanceId}\0${source.sourceId}\0${recId}`;
    const hit = canReadCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const ok = canReadMailSource(db, viewer, source, new Set<string>(), flags, accessCaches);
    canReadCache.set(cacheKey, ok);
    return ok;
  };

  const hasMessage = (id: string) => {
    ensureFlags();
    const hit = hasMessageCache.get(id);
    if (hit !== undefined) return hit;
    const present = row<Message>('conversations.message', id) !== undefined
      || getMappedRow(id) !== undefined
      || (cachedFlags!.hasPendingSources && pendingByMessage.get(id) !== undefined);
    hasMessageCache.set(id, present);
    return present;
  };

  function originalLink(holder: RecordSourceRef['holder'], sourceId: string): RecordSourceRef | undefined {
    const { deviceId, instanceId } = holder;
    const key = JSON.stringify([deviceId, instanceId, sourceId]);
    const hasExact = hasExactOriginal.get(key, key, sourceId, deviceId, instanceId) !== undefined;
    const source: RecordSourceRef = {
      holder: { deviceId, instanceId },
      sourceId,
      ...(hasExact && { recordId: key }),
    };
    if (canRead(source)) return source;
  }

  function resolveMessageLink(mailOrId: Message | string, visitedIds = new Set<string>(), needRef = true): RecordSourceRef | undefined {
    const flags = ensureFlags();
    const id = typeof mailOrId === 'string' ? mailOrId : mailOrId.messageId;
    if (visitedIds.has(id)) return undefined;
    visitedIds.add(id);

    const mail = typeof mailOrId === 'string' ? row<Message>('conversations.message', id)?.value : mailOrId;
    const mapped = getMappedRow(id);
    const pending = !mail && !mapped && flags.hasPendingSources ? pendingByMessage.get(id) : undefined;
    if (!mail && !mapped && !pending) return undefined;

    const mappedHolder: RecordSourceRef['holder'] | undefined = mapped
      ? { deviceId: String(mapped.holder_device_id), instanceId: String(mapped.holder_instance_id) }
      : undefined;
    const mappedSender = mapped && typeof mapped.sender_json === 'string'
      ? JSON.parse(String(mapped.sender_json)) as MessageAuthor
      : undefined;
    const pendingPayload = pending && typeof pending.payload_json === 'string'
      ? (() => {
          try {
            return JSON.parse(String(pending.payload_json)) as {
              sender?: MessageAuthor; causeKind?: string; causeId?: string;
            };
          } catch { return undefined; }
        })()
      : undefined;

    // Enforce provenance visibility on BOTH the local/original holder key AND the sender's holder key.
    if (mail) {
      if (!canRead({ holder: mail.sender, sourceId: id })) return undefined;
      if ((mail.sender.deviceId !== world.deviceId || mail.sender.instanceId !== world.instanceId) &&
          !canRead({ holder: world, sourceId: id })) return undefined;
    } else if (mappedHolder) {
      if (!canRead({ holder: mappedHolder, sourceId: id })) return undefined;
      if (mappedSender && (mappedSender.deviceId !== mappedHolder.deviceId || mappedSender.instanceId !== mappedHolder.instanceId) &&
          !canRead({ holder: { deviceId: mappedSender.deviceId, instanceId: mappedSender.instanceId }, sourceId: id })) {
        return undefined;
      }
    } else if (pending) {
      const pHolder = { deviceId: String(pending.holder_device_id), instanceId: String(pending.holder_instance_id) };
      if (!canRead({ holder: pHolder, sourceId: id })) return undefined;
      const pSender = pendingPayload?.sender;
      if (pSender && pSender.deviceId && pSender.instanceId &&
          (pSender.deviceId !== pHolder.deviceId || pSender.instanceId !== pHolder.instanceId) &&
          !canRead({ holder: { deviceId: pSender.deviceId, instanceId: pSender.instanceId }, sourceId: id })) {
        return undefined;
      }
    }

    const correction = flags.hasCorrections ? row<Correction>('conversations.correction', id)?.value : undefined;
    if (correction && !canRead(correction.originalAction)) return undefined;

    const causeKind = mail
      ? mail.causeKind
      : mapped?.cause_kind ? String(mapped.cause_kind) : pendingPayload?.causeKind;
    const causeId = mail
      ? mail.causeId
      : mapped?.cause_id ? String(mapped.cause_id) : pendingPayload?.causeId;
    if ((causeKind === 'correction' || causeKind === 'action') && causeId) {
      const action = actionBinding(causeId)?.originalAction;
      if (action ? !canRead(action) : !canReadId(causeId, visitedIds)) return undefined;
    }

    if (mapped && mappedHolder) {
      const sid = String(mapped.source_id);
      if (!needRef) {
        return (sid === id || canRead({ holder: mappedHolder, sourceId: sid }))
          ? { holder: mappedHolder, sourceId: sid }
          : undefined;
      }
      return cloneRef(originalLink(mappedHolder, sid));
    }
    if (pending) {
      const pHolder = { deviceId: String(pending.holder_device_id), instanceId: String(pending.holder_instance_id) };
      const sid = String(pending.source_id);
      if (!needRef) {
        return (sid === id || canRead({ holder: pHolder, sourceId: sid }))
          ? { holder: pHolder, sourceId: sid }
          : undefined;
      }
      return cloneRef(originalLink(pHolder, sid));
    }
    const sourceId = mail!.causeKind === 'assignment' && mail!.causeId
      ? workByMessage.get(mail!.causeId, mail!.messageId, mail!.causeId, mail!.messageId)?.id
      : undefined;
    const resolvedSourceId = String(sourceId ?? mail!.messageId);
    if (!needRef) {
      return (resolvedSourceId === id || canRead({ holder: world, sourceId: resolvedSourceId }))
        ? { holder: world, sourceId: resolvedSourceId }
        : undefined;
    }
    return cloneRef(originalLink(world, resolvedSourceId));
  }

  function canReadId(id: string, visitedIds = new Set<string>()): boolean {
    const flags = ensureFlags();
    const topLevel = visitedIds.size === 0;
    if (topLevel) {
      const hit = canReadIdCache.get(id);
      if (hit !== undefined) return hit;
    }
    const compute = (): boolean => {
      const correction = flags.hasCorrections ? row<Correction>('conversations.correction', id)?.value : undefined;
      if (correction && !canRead(correction.originalAction)) return false;
      const blindRec = (flags.hasBlindOriginals ? blindByRecord.get(id) : undefined)
        ?? (flags.hasPendingBlind ? blindPendingByRecord.get(id) : undefined);
      if (blindRec) {
        return canReadBlindReply(viewer, {
          author: JSON.parse(String(blindRec.author_json)),
          collector: JSON.parse(String(blindRec.collector_json)),
        });
      }
      if (hasMessage(id)) {
        return !!resolveMessageLink(id, visitedIds, false);
      }
      const source = row<RecordSourceRef>('memory.original', id)?.value ?? row<RecordSourceRef>('memory.roundSource', id)?.value ??
        row<RecordSourceRef>('execution.finalEvidence', id)?.value ?? row<RecordSourceRef>('execution.mailSource', id)?.value;
      if (source) return canRead(source);
      const pendSrc = flags.hasPendingSources ? pendingBySource.get(id, id) : undefined;
      if (pendSrc) {
        if (String(pendSrc.category) === 'blindReply' && typeof pendSrc.conversation_id === 'string') {
          try {
            const p = JSON.parse(String(pendSrc.payload_json)) as { replyId?: string };
            return !!(p.replyId && readBlindReply(db, viewer, pendSrc.conversation_id, p.replyId));
          } catch { return false; }
        }
        return canRead({
          holder: { deviceId: String(pendSrc.holder_device_id), instanceId: String(pendSrc.holder_instance_id) },
          sourceId: String(pendSrc.source_id),
          recordId: String(pendSrc.record_id),
        });
      }
      return canRead({ holder: world, sourceId: id });
    };
    const ok = compute();
    if (topLevel) canReadIdCache.set(id, ok);
    return ok;
  }

  function canReadSourceRef(attemptId: string, sourceRef: string): boolean {
    const flags = ensureFlags();
    if (!canReadId(sourceRef)) return false;
    if (!flags.hasEvidence) return true;
    for (const item of evidenceByOriginalRef.all(attemptId, sourceRef)) {
      if (!canRead(JSON.parse(String(item.value_json)) as RecordSourceRef)) return false;
    }
    return true;
  }

  const mailSource = (mail: Message): RecordSourceRef => ({
    holder: { deviceId: mail.sender.deviceId, instanceId: mail.sender.instanceId },
    sourceId: mail.messageId,
  });

  const actionBinding = (id: string) => row<ManagedAction>('approvals.action', id)?.value.binding;

  const mailIsVisible = (id: string) => {
    ensureFlags();
    const hit = mailVisibleCache.get(id);
    if (hit !== undefined) return hit;
    const ok = !!resolveMessageLink(id, new Set<string>(), false);
    mailVisibleCache.set(id, ok);
    return ok;
  };

  const canReadAction = (id: string) => {
    const binding = actionBinding(id);
    return binding ? canRead(binding.originalAction) && mailIsVisible(binding.mailbox.messageId) : canReadId(id);
  };

  const workIsVisible = (source: Assignment | Delivery) => {
    const delivery = 'deliveryId' in source;
    const mail = delivery ? source.mail : source.origin;
    const key = { holder: world, sourceId: delivery ? source.deliveryId : source.assignmentId };
    return canRead(key) && mailIsVisible(mail.messageId);
  };

  // Data-only batch preloading into lookup caches; visibility judgment still flows solely through resolveMessageLink -> canRead -> directMailSource.
  function prefetchMailVisibility(ids: readonly string[]): void {
    const flags = ensureFlags();
    const missingSet = new Set<string>();
    for (const id of ids) {
      if (typeof id === 'string' && !id.startsWith('[') && !mailVisibleCache.has(id) &&
          (!rowCache.has('conversations.message\0' + id) || !mappedCache.has(id))) {
        missingSet.add(id);
      }
    }
    if (!missingSet.size) return;
    const missing = [...missingSet];
    const missingJson = JSON.stringify(missing);
    const recIdsForBlind = new Set<string>();
    const evidenceIdsToPrefetch = new Set<string>();

    const seenLiveIds = new Set<string>();
    for (const r of s.mailsByIds().all(missingJson)) {
      const id = String(r.id);
      seenLiveIds.add(id);
      const parsedMsg = JSON.parse(String(r.value_json)) as Message;
      rowCache.set('conversations.message\0' + id, {
        value: parsedMsg,
        version: Number(r.version),
        commitSequence: Number(r.commit_sequence),
      });
      recIdsForBlind.add(originalId({ holder: parsedMsg.sender, sourceId: id }));
      evidenceIdsToPrefetch.add(id);
      if (parsedMsg.sender.deviceId !== world.deviceId || parsedMsg.sender.instanceId !== world.instanceId) {
        recIdsForBlind.add(originalId({ holder: world, sourceId: id }));
      }
    }
    for (const id of missing) {
      if (!seenLiveIds.has(id)) rowCache.set('conversations.message\0' + id, null);
    }

    const seenMapIds = new Set<string>();
    for (const r of s.mapFullByMessages().all(missingJson) as Record<string, SQLOutputValue>[]) {
      const id = String(r.message_id);
      seenMapIds.add(id);
      mappedCache.set(id, r);
      const holder = { deviceId: String(r.holder_device_id), instanceId: String(r.holder_instance_id) };
      const sid = String(r.source_id);
      recIdsForBlind.add(originalId({ holder, sourceId: id }));
      evidenceIdsToPrefetch.add(id);
      if (sid !== id) {
        recIdsForBlind.add(originalId({ holder, sourceId: sid }));
        evidenceIdsToPrefetch.add(sid);
      }
      if (typeof r.sender_json === 'string') {
        const sender = JSON.parse(r.sender_json) as MessageAuthor;
        if (sender.deviceId !== holder.deviceId || sender.instanceId !== holder.instanceId) {
          recIdsForBlind.add(originalId({ holder: { deviceId: sender.deviceId, instanceId: sender.instanceId }, sourceId: id }));
        }
      }
    }
    for (const id of missing) {
      if (!seenMapIds.has(id)) mappedCache.set(id, null);
    }

    if (flags.hasBlindOriginals && recIdsForBlind.size) {
      const uncachedRecIds = [...recIdsForBlind].filter(recId => !blindByRecordCache.has(recId));
      if (uncachedRecIds.length) {
        const found = new Set<string>();
        for (const r of s.blindByRecords().all(JSON.stringify(uncachedRecIds))) {
          const recId = String(r.record_id);
          found.add(recId);
          blindByRecordCache.set(recId, { author_json: r.author_json, collector_json: r.collector_json });
        }
        for (const recId of uncachedRecIds) {
          if (!found.has(recId)) blindByRecordCache.set(recId, null);
        }
      }
    }

    if (flags.hasEvidence && evidenceIdsToPrefetch.size) {
      const uncachedEvIds = [...evidenceIdsToPrefetch].filter(evId => !evidenceByIdCache.has(evId));
      if (uncachedEvIds.length) {
        const found = new Set<string>();
        for (const r of s.evidenceByIds().all(JSON.stringify(uncachedEvIds)) as
          { id: unknown; value_json: unknown; holder_device_id: unknown; holder_instance_id: unknown }[]) {
          const evId = String(r.id);
          found.add(evId);
          evidenceByIdCache.set(evId, {
            value_json: r.value_json,
            holder_device_id: r.holder_device_id,
            holder_instance_id: r.holder_instance_id,
          });
        }
        for (const evId of uncachedEvIds) {
          if (!found.has(evId)) evidenceByIdCache.set(evId, null);
        }
      }
    }
  }

  const withReadBatch = <T>(fn: () => T): T => {
    ensureFlags();
    snapshotFreezeDepth++;
    try {
      return fn();
    } finally {
      snapshotFreezeDepth--;
    }
  };

  return {
    canRead,
    canReadId,
    canReadAction,
    canReadSourceRef,
    hasMessage,
    prefetchMailVisibility,
    withReadBatch,
    mailSource,
    originalLink,
    messageLink: resolveMessageLink,
    mailIsVisible,
    workIsVisible,
    actionBinding,
    row,
  };
}
