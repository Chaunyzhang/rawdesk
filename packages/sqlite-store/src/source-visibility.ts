import type { DatabaseSync, StatementSync } from 'node:sqlite';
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

type Evidence = RecordSourceRef & { body?: string; causeId?: string; replyTo?: RecordSourceRef; activity?: ActivityDetail; round?: RoundRef };

const lazy = (db: DatabaseSync, sql: string): (() => StatementSync) => {
  let compiled: StatementSync | undefined;
  return () => (compiled ??= db.prepare(sql));
};

function buildStatements(db: DatabaseSync) {
  return {
    worldState: lazy(db, 'SELECT device_id, instance_id, world_id FROM world_state'),
    byKey: lazy(db, 'SELECT version, value_json, commit_sequence FROM current_rows WHERE domain=? AND id=?'),
    revealByMessage: lazy(db, `SELECT r.value_json AS delivery, b.author_json, b.collector_json
      FROM current_rows r
      LEFT JOIN memory_blind_originals b ON b.conversation_id=r.value_json ->> '$.conversationId'
        AND b.reply_id=r.value_json ->> '$.replyId'
      WHERE r.domain='conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId'=?`),
    blindCommittedByRecordOrSource: lazy(db, `SELECT author_json, collector_json FROM memory_blind_originals
      WHERE record_id=? OR (holder_device_id=? AND holder_instance_id=? AND json_array(conversation_id, reply_id)=?) LIMIT 1`),
    blindPendingByRecordOrSource: lazy(db, `SELECT author_json, collector_json FROM memory_pending_blind_replies
      WHERE record_id=? OR (holder_device_id=? AND holder_instance_id=? AND json_array(conversation_id, reply_id)=?) LIMIT 1`),
    blindByRecord: lazy(db, 'SELECT author_json, collector_json FROM memory_blind_originals WHERE record_id=? LIMIT 1'),
    blindPendingByRecord: lazy(db, 'SELECT author_json, collector_json FROM memory_pending_blind_replies WHERE record_id=? LIMIT 1'),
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
  };
}

const statementsCache = new WeakMap<DatabaseSync, ReturnType<typeof buildStatements>>();

function statements(db: DatabaseSync) {
  let cached = statementsCache.get(db);
  if (!cached) {
    cached = buildStatements(db);
    statementsCache.set(db, cached);
  }
  return cached;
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

function directMailSource(db: DatabaseSync, viewer: ConversationViewer, source: RecordSourceRef): boolean {
  const s = statements(db);
  const computedRecordId = source.recordId ?? originalId(source);

  const privateCommitted = s.blindCommittedByRecordOrSource().get(
    computedRecordId, source.holder.deviceId, source.holder.instanceId, source.sourceId,
  );
  if (privateCommitted && !canReadBlindReply(viewer, {
    author: JSON.parse(String(privateCommitted.author_json)),
    collector: JSON.parse(String(privateCommitted.collector_json)),
  })) return false;

  const privatePending = s.blindPendingByRecordOrSource().get(
    computedRecordId, source.holder.deviceId, source.holder.instanceId, source.sourceId,
  );
  if (privatePending && !canReadBlindReply(viewer, {
    author: JSON.parse(String(privatePending.author_json)),
    collector: JSON.parse(String(privatePending.collector_json)),
  })) return false;

  const checkRefs = (holderDev: string, holderInst: string, srcId: string, recId: string): boolean => {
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

  const mappedByMsg = s.mappedByMsgHolder().get(source.sourceId, source.holder.deviceId, source.holder.instanceId);
  if (mappedByMsg) {
    const mHolderDev = String(mappedByMsg.holder_device_id);
    const mHolderInst = String(mappedByMsg.holder_instance_id);
    const mSrcId = String(mappedByMsg.source_id);
    const mRecId = String(mappedByMsg.record_id);
    if ((mSrcId !== source.sourceId || mRecId !== computedRecordId) &&
        !checkRefs(mHolderDev, mHolderInst, mSrcId, mRecId)) return false;
    if (!canReadRevealedMail(db, viewer, String(mappedByMsg.message_id))) return false;
  }

  for (const m of s.mappedByRec().all(computedRecordId)) {
    if (String(m.holder_device_id) !== source.holder.deviceId || String(m.holder_instance_id) !== source.holder.instanceId) {
      continue;
    }
    const msgId = String(m.message_id);
    if (msgId !== source.sourceId && !checkRefs(source.holder.deviceId, source.holder.instanceId, msgId, computedRecordId)) return false;
    if (!canReadRevealedMail(db, viewer, msgId)) return false;
  }

  const pendingByMsg = s.pendingByMsgHolder().get(source.sourceId, source.holder.deviceId, source.holder.instanceId);
  if (pendingByMsg) {
    const pHolderDev = String(pendingByMsg.holder_device_id);
    const pHolderInst = String(pendingByMsg.holder_instance_id);
    const pSrcId = String(pendingByMsg.source_id);
    const pRecId = String(pendingByMsg.record_id);
    if ((pSrcId !== source.sourceId || pRecId !== computedRecordId) &&
        !checkRefs(pHolderDev, pHolderInst, pSrcId, pRecId)) return false;
    if (!canReadRevealedMail(db, viewer, source.sourceId)) return false;
  }

  for (const p of s.pendingByRec().all(computedRecordId)) {
    if (String(p.holder_device_id) !== source.holder.deviceId || String(p.holder_instance_id) !== source.holder.instanceId) {
      continue;
    }
    const msgId = p.message_id === null ? undefined : String(p.message_id);
    if (msgId && msgId !== source.sourceId && !checkRefs(source.holder.deviceId, source.holder.instanceId, msgId, computedRecordId)) {
      return false;
    }
    if (msgId && !canReadRevealedMail(db, viewer, msgId)) return false;
  }

  const mail = stored<Message>(db, 'conversations.message', source.sourceId);
  if (mail && mail.sender.deviceId === source.holder.deviceId && mail.sender.instanceId === source.holder.instanceId) {
    return canReadRevealedMail(db, viewer, mail.messageId, mail.sender);
  }
  const worldState = s.worldState().get() as { device_id?: unknown; instance_id?: unknown } | undefined;
  const sameLocalHolder = worldState !== undefined
    && String(worldState.device_id) === source.holder.deviceId
    && String(worldState.instance_id) === source.holder.instanceId;
  if (sameLocalHolder) {
    return canReadRevealedMail(db, viewer, source.sourceId);
  }
  return true;
}

/**
 * Checks whether `viewer` can read a piece of mail, blind-reply source, original record, or round evidence graph node.
 */
export function canReadMailSource(db: DatabaseSync, viewer: ConversationViewer, source: Evidence, visiting = new Set<string>()): boolean {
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
            !directMailSource(db, viewer, { holder: evidence.holder, sourceId: record.messageId })) return false;
        if (typeof record.sourceId === 'string' && !canReadMailSource(db, viewer, { holder:
          typeof record.holder?.deviceId === 'string' && typeof record.holder?.instanceId === 'string' ? record.holder : evidence.holder,
          sourceId: record.sourceId, ...(typeof record.recordId === 'string' && { recordId: record.recordId }) }, visiting)) return false;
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
  if (!directMailSource(db, viewer, source)) return false;
  const key = JSON.stringify([source.holder.deviceId, source.holder.instanceId, source.sourceId]);
  if (visiting.has(key)) return true;
  visiting.add(key);
  const row = s.evidenceExact().get(source.sourceId, source.holder.deviceId, source.holder.instanceId);
  const evidence: Evidence = row ? JSON.parse(String(row.value_json)) : source;
  if (evidence.replyTo && !canReadMailSource(db, viewer, evidence.replyTo, visiting)) return false;
  if (evidence.causeId &&
      !canReadMailSource(db, viewer, { holder: evidence.holder, sourceId: evidence.causeId }, visiting)) return false;
  if (!visibleInput(evidence)) return false;
  const id = evidence.activity?.toolCallId, attempt = evidence.round?.attemptId;
  if (!id || !attempt || evidence.activity?.kind === 'toolCall') return true;
  for (const callRow of s.callsByAttemptTool().all(attempt, id)) {
    const call: Evidence = JSON.parse(String(callRow.value_json));
    if (!directMailSource(db, viewer, call) || !visibleInput(call) || !visibleInput(evidence, call.activity?.toolName)) return false;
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
export function createSourceAccess(db: DatabaseSync, world: WorldAddress, viewer: ConversationViewer) {
  const s = statements(db);
  const byKey = s.byKey();
  const mapByMessage = s.mapFullByMessage();
  const pendingByMessage = s.pendingByMessageAny();
  const pendingBySource = s.pendingBySourceAny();
  const evidenceByOriginalRef = s.evidenceByOriginalRef();
  const workByMessage = s.workByMessage();
  const blindByRecord = s.blindByRecord();
  const blindPendingByRecord = s.blindPendingByRecord();

  const row = <T>(domain: string, id: string): { value: T; version: number; commitSequence: number } | undefined => {
    const r = byKey.get(domain, id);
    return r && { value: JSON.parse(String(r.value_json)), version: Number(r.version), commitSequence: Number(r.commit_sequence) };
  };
  const canRead = (source: RecordSourceRef) => canReadMailSource(db, viewer, source);

  const hasMessage = (id: string) =>
    byKey.get('conversations.message', id) !== undefined
    || mapByMessage.get(id) !== undefined
    || pendingByMessage.get(id) !== undefined;

  function originalLink(holder: RecordSourceRef['holder'], sourceId: string): RecordSourceRef | undefined {
    const { deviceId, instanceId } = holder;
    const key = JSON.stringify([deviceId, instanceId, sourceId]);
    const original = row<RecordSourceRef>('memory.original', key)?.value;
    const source: RecordSourceRef = {
      holder: { deviceId, instanceId },
      sourceId,
      ...(original?.recordId === key && original.sourceId === sourceId &&
        original.holder.deviceId === deviceId && original.holder.instanceId === instanceId && { recordId: key }),
    };
    if (canRead(source)) return source;
  }

  function resolveMessageLink(mailOrId: Message | string, visitedIds = new Set<string>()): RecordSourceRef | undefined {
    const id = typeof mailOrId === 'string' ? mailOrId : mailOrId.messageId;
    if (visitedIds.has(id)) return undefined;
    visitedIds.add(id);

    const mail = typeof mailOrId === 'string' ? row<Message>('conversations.message', id)?.value : mailOrId;
    const mapped = mapByMessage.get(id);
    const pending = !mail && !mapped ? pendingByMessage.get(id) : undefined;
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

    const correction = row<Correction>('conversations.correction', id)?.value;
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
      return originalLink(mappedHolder, String(mapped.source_id));
    }
    if (pending) {
      return originalLink(
        { deviceId: String(pending.holder_device_id), instanceId: String(pending.holder_instance_id) },
        String(pending.source_id),
      );
    }
    const sourceId = mail!.causeKind === 'assignment' && mail!.causeId
      ? workByMessage.get(mail!.causeId, mail!.messageId, mail!.causeId, mail!.messageId)?.id
      : undefined;
    return originalLink(world, String(sourceId ?? mail!.messageId));
  }

  function canReadId(id: string, visitedIds = new Set<string>()): boolean {
    const correction = row<Correction>('conversations.correction', id)?.value;
    if (correction && !canRead(correction.originalAction)) return false;
    const blindRec = blindByRecord.get(id) ?? blindPendingByRecord.get(id);
    if (blindRec) {
      return canReadBlindReply(viewer, {
        author: JSON.parse(String(blindRec.author_json)),
        collector: JSON.parse(String(blindRec.collector_json)),
      });
    }
    if (hasMessage(id)) {
      return !!resolveMessageLink(id, visitedIds);
    }
    const source = row<RecordSourceRef>('memory.original', id)?.value ?? row<RecordSourceRef>('memory.roundSource', id)?.value ??
      row<RecordSourceRef>('execution.finalEvidence', id)?.value ?? row<RecordSourceRef>('execution.mailSource', id)?.value;
    if (source) return canRead(source);
    const pendSrc = pendingBySource.get(id, id);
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
  }

  function canReadSourceRef(attemptId: string, sourceRef: string): boolean {
    if (!canReadId(sourceRef)) return false;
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

  const mailIsVisible = (id: string) => !!resolveMessageLink(id);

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

  return {
    canRead,
    canReadId,
    canReadAction,
    canReadSourceRef,
    hasMessage,
    mailSource,
    originalLink,
    messageLink: resolveMessageLink,
    mailIsVisible,
    workIsVisible,
    actionBinding,
    row,
  };
}
