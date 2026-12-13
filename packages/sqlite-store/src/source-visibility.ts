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

const sourceDomains = "('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress')";

export function roundActivitySourcesSql(bySourceId = false) {
  return `SELECT s.id,s.value_json,s.commit_sequence,s.domain FROM json_each(?) a CROSS JOIN current_rows s
    WHERE s.domain IN ${sourceDomains} AND s.value_json ->> '$.round.attemptId'=a.value
    ${bySourceId ? "AND (s.value_json ->> '$.sourceId'=? OR (s.domain='execution.toolProgress' AND s.id=?))" : ''}
    ORDER BY s.commit_sequence,s.domain='memory.original',s.id`;
}

function buildStatements(db: DatabaseSync) {
  return {
    roundSources: lazy(db, roundActivitySourcesSql()),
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
    domainFlags: lazy(db, `WITH
      rev_limit AS (SELECT value_json FROM current_rows WHERE domain='conversations.revealDelivery' LIMIT 65),
      rev_mids AS (SELECT DISTINCT value_json ->> '$.mail.messageId' AS mid FROM rev_limit)
      SELECT
        EXISTS(SELECT 1 FROM current_rows WHERE domain='conversations.correction' LIMIT 1) AS has_corr,
        EXISTS(SELECT 1 FROM current_rows WHERE domain='execution.finalEvidence' LIMIT 1) AS has_ev,
        (SELECT json_object('d', device_id, 'i', instance_id, 'w', world_id) FROM world_state WHERE singleton = 1) AS ws_json,
        (SELECT json_group_array(json_object(
           'mid', r.value_json ->> '$.mail.messageId',
           'd', r.value_json,
           'a', b.author_json,
           'c', b.collector_json
         ))
         FROM rev_limit r
         LEFT JOIN memory_blind_originals b
           ON b.conversation_id = r.value_json ->> '$.conversationId'
          AND b.reply_id = r.value_json ->> '$.replyId'
        ) AS reveal_rows_json,
        (SELECT json_group_array(DISTINCT m.record_id)
         FROM rev_mids rm
         CROSS JOIN memory_message_map m ON m.message_id = rm.mid
        ) AS rev_recs_json`),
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
    mapFullByMessage: lazy(db, `SELECT message_id, holder_device_id, holder_instance_id, source_id,
      sender_json ->> '$.deviceId' AS sender_device_id,
      sender_json ->> '$.instanceId' AS sender_instance_id,
      cause_kind, cause_id FROM memory_message_map WHERE message_id=?`),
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
    // Match round_activity_attempt's partial predicate, then narrow to calls only.
    callsByAttempt: lazy(db, `SELECT value_json, value_json ->> '$.activity.toolCallId' AS tool_id
      FROM current_rows INDEXED BY round_activity_attempt
      WHERE domain IN ('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress')
      AND domain='execution.finalEvidence' AND value_json ->> '$.round.attemptId'=?
      AND value_json ->> '$.activity.kind'='toolCall'`),
    callsByAttemptTool: lazy(db, `SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence'
      AND value_json ->> '$.round.attemptId'=? AND value_json ->> '$.activity.toolCallId'=?
      AND value_json ->> '$.activity.kind'='toolCall'`),
    evidenceByOriginalRef: lazy(db, `SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence'
      AND value_json ->> '$.round.attemptId'=? AND value_json ->> '$.originalRef'=?`),
    workByMessage: lazy(db, `SELECT id FROM current_rows WHERE
      (domain='assignments.assignment' AND id=? AND value_json ->> '$.origin.messageId'=?)
      OR (domain='assignments.delivery' AND value_json ->> '$.assignmentId'=? AND value_json ->> '$.mail.messageId'=?)`),
    mapBatchForPrefetch: lazy(db, `SELECT
        json_group_array(j.key) FILTER (
          WHERE m.holder_device_id = ? AND m.holder_instance_id = ? AND m.source_id = m.message_id
            AND m.cause_kind IS NULL AND m.cause_id IS NULL
            AND (m.sender_json ->> '$.deviceId') IS ?
            AND (m.sender_json ->> '$.instanceId') IS ?
        ) AS std_json,
        json_group_array(json_object(
          'message_id', m.message_id, 'holder_device_id', m.holder_device_id,
          'holder_instance_id', m.holder_instance_id, 'source_id', m.source_id,
          'sender_device_id', m.sender_json ->> '$.deviceId',
          'sender_instance_id', m.sender_json ->> '$.instanceId',
          'cause_kind', m.cause_kind, 'cause_id', m.cause_id
        )) FILTER (
          WHERE NOT (m.holder_device_id = ? AND m.holder_instance_id = ? AND m.source_id = m.message_id
            AND m.cause_kind IS NULL AND m.cause_id IS NULL
            AND (m.sender_json ->> '$.deviceId') IS ?
            AND (m.sender_json ->> '$.instanceId') IS ?)
        ) AS nonstd_json
      FROM json_each(?) j
      JOIN memory_message_map m ON m.message_id = j.value`),
    mailsByIds: lazy(db, "SELECT id, version, value_json, commit_sequence FROM current_rows WHERE domain='conversations.message' AND id IN (SELECT value FROM json_each(?))"),
    blindByRecords: lazy(db, 'SELECT record_id, author_json, collector_json FROM memory_blind_originals WHERE record_id IN (SELECT value FROM json_each(?))'),
    blindByWorld: lazy(db, `SELECT b.record_id, b.author_json, b.collector_json
      FROM json_each(?) j
      JOIN memory_blind_originals b ON b.record_id = json_array(?, ?, j.value)`),
    evidenceAndMailBatch: lazy(db, `WITH RECURSIVE
      seed(id) AS (SELECT DISTINCT value FROM json_each(?)),
      ev_chain(id, hd, hi, val, cause_id, reply_id, depth) AS (
        SELECT cr.id, cr.value_json ->> '$.holder.deviceId', cr.value_json ->> '$.holder.instanceId',
               cr.value_json, cr.value_json ->> '$.causeId', cr.value_json ->> '$.replyTo.sourceId', 0
        FROM seed s
        CROSS JOIN current_rows cr ON cr.domain = 'execution.finalEvidence' AND cr.id = s.id
        UNION
        SELECT cr.id, cr.value_json ->> '$.holder.deviceId', cr.value_json ->> '$.holder.instanceId',
               cr.value_json, cr.value_json ->> '$.causeId', cr.value_json ->> '$.replyTo.sourceId', ec.depth + 1
        FROM ev_chain ec
        CROSS JOIN json_each(json_array(ec.cause_id, ec.reply_id)) nxt
        CROSS JOIN current_rows cr ON cr.domain = 'execution.finalEvidence' AND cr.id = nxt.value
        WHERE ec.depth < 16 AND nxt.value IS NOT NULL
      ),
      row_items AS (
        SELECT j.value ->> '$.d' AS d, j.value ->> '$.id' AS id,
               cr.version AS v, cr.commit_sequence AS c, cr.value_json AS val
        FROM json_each(?) j
        CROSS JOIN current_rows cr ON cr.domain = (j.value ->> '$.d') AND cr.id = (j.value ->> '$.id')
      ),
      all_mail_ids(id) AS (
        SELECT value FROM json_each(?)
        UNION SELECT id FROM ev_chain
        UNION SELECT cause_id FROM ev_chain WHERE cause_id IS NOT NULL
        UNION SELECT reply_id FROM ev_chain WHERE reply_id IS NOT NULL
        UNION SELECT val ->> '$.binding.mailbox.messageId' FROM row_items
        WHERE d = 'approvals.action' AND (val ->> '$.binding.mailbox.messageId') IS NOT NULL
      )
      SELECT
        (SELECT json_group_array(json_object('id', id, 'hd', hd, 'hi', hi, 'val', val)) FROM ev_chain) AS ev_json,
        (SELECT json_group_array(json_object('id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'val', cr.value_json))
         FROM all_mail_ids j CROSS JOIN current_rows cr ON cr.domain = 'conversations.message' AND cr.id = j.id) AS msgs_json,
        (SELECT json_group_array(json_object(
           'mid', m.message_id, 'rid', m.record_id, 'cid', m.conversation_id, 'hd', m.holder_device_id,
           'hi', m.holder_instance_id, 'sid', m.source_id, 'ck', m.cause_kind, 'ci', m.cause_id,
           'sd', m.sender_json ->> '$.deviceId', 'si', m.sender_json ->> '$.instanceId',
           'recipients_json', m.recipients_json, 'sender_json', m.sender_json,
           'mentions_json', m.mentions_json, 'group_id', m.group_id, 'relation_id', m.relation_id,
           'workspace_json', m.workspace_json, 'attachments_json', m.attachments_json,
           'scope', m.scope, 'scope_id', m.scope_id, 'world_id', m.world_id,
           'command_id', m.command_id, 'member_version', m.member_version,
           'reply_conversation_id', m.reply_conversation_id, 'reply_id', m.reply_id,
           'commit_sequence', m.commit_sequence, 'ordinal', m.ordinal
         ))
         FROM all_mail_ids j CROSS JOIN memory_message_map m ON m.message_id = j.id) AS map_json,
        (SELECT json_group_array(json_object('d', d, 'id', id, 'v', v, 'c', c, 'val', val)) FROM row_items) AS rows_json`),
    evidenceAndCompactMailBatch: lazy(db, `WITH RECURSIVE
      seed(id) AS (SELECT DISTINCT value FROM json_each($seedEv)),
      ev_chain(id, hd, hi, val, cause_id, reply_id, depth) AS (
        SELECT cr.id, cr.value_json ->> '$.holder.deviceId', cr.value_json ->> '$.holder.instanceId',
               cr.value_json, cr.value_json ->> '$.causeId', cr.value_json ->> '$.replyTo.sourceId', 0
        FROM seed s
        CROSS JOIN current_rows cr ON cr.domain = 'execution.finalEvidence' AND cr.id = s.id
        UNION
        SELECT cr.id, cr.value_json ->> '$.holder.deviceId', cr.value_json ->> '$.holder.instanceId',
               cr.value_json, cr.value_json ->> '$.causeId', cr.value_json ->> '$.replyTo.sourceId', ec.depth + 1
        FROM ev_chain ec
        CROSS JOIN json_each(json_array(ec.cause_id, ec.reply_id)) nxt
        CROSS JOIN current_rows cr ON cr.domain = 'execution.finalEvidence' AND cr.id = nxt.value
        WHERE ec.depth < 16 AND nxt.value IS NOT NULL
      ),
      row_items AS (
        SELECT j.value ->> '$.d' AS d, j.value ->> '$.id' AS id,
               cr.version AS v, cr.commit_sequence AS c, cr.value_json AS val
        FROM json_each($rowReqs) j
        CROSS JOIN current_rows cr ON cr.domain = (j.value ->> '$.d') AND cr.id = (j.value ->> '$.id')
      ),
      all_mail_ids(id) AS (
        SELECT value FROM json_each($mailSeed)
        UNION SELECT id FROM ev_chain
        UNION SELECT cause_id FROM ev_chain WHERE cause_id IS NOT NULL
        UNION SELECT reply_id FROM ev_chain WHERE reply_id IS NOT NULL
        UNION SELECT val ->> '$.binding.mailbox.messageId' FROM row_items
        WHERE d = 'approvals.action' AND (val ->> '$.binding.mailbox.messageId') IS NOT NULL
      ),
      compact_map AS (
        SELECT
          json_group_array(m.message_id) FILTER (
            WHERE m.holder_device_id = $wd AND m.holder_instance_id = $wi AND m.source_id = m.message_id
              AND m.cause_kind IS NULL AND m.cause_id IS NULL
              AND (m.sender_json ->> '$.deviceId') IS $wd
              AND (m.sender_json ->> '$.instanceId') IS $wi
          ) AS std_json,
          json_group_array(json_object(
            'mid', m.message_id, 'rid', m.record_id, 'hd', m.holder_device_id,
            'hi', m.holder_instance_id, 'sid', m.source_id, 'ck', m.cause_kind, 'ci', m.cause_id,
            'sd', m.sender_json ->> '$.deviceId', 'si', m.sender_json ->> '$.instanceId'
          )) FILTER (
            WHERE NOT (m.holder_device_id = $wd AND m.holder_instance_id = $wi AND m.source_id = m.message_id
              AND m.cause_kind IS NULL AND m.cause_id IS NULL
              AND (m.sender_json ->> '$.deviceId') IS $wd
              AND (m.sender_json ->> '$.instanceId') IS $wi)
          ) AS nonstd_json
        FROM all_mail_ids j CROSS JOIN memory_message_map m ON m.message_id = j.id
      )
      SELECT
        (SELECT json_group_array(json_object('id', id, 'hd', hd, 'hi', hi, 'val', val)) FROM ev_chain) AS ev_json,
        (SELECT json_group_array(json_object('id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'val', cr.value_json))
         FROM all_mail_ids j CROSS JOIN current_rows cr ON cr.domain = 'conversations.message' AND cr.id = j.id) AS msgs_json,
        (SELECT std_json FROM compact_map) AS std_json,
        (SELECT nonstd_json FROM compact_map) AS nonstd_json,
        (SELECT json_group_array(json_object('d', d, 'id', id, 'v', v, 'c', c, 'val', val)) FROM row_items) AS rows_json`),
    blindAndExactBatch: lazy(db, `SELECT
      (SELECT json_group_array(json_object('rec', b.record_id, 'a', b.author_json, 'c', b.collector_json))
       FROM json_each(?) j CROSS JOIN memory_blind_originals b ON b.record_id = j.value) AS blind_json,
      (SELECT json_group_array(j.value ->> '$[0]')
       FROM json_each(?) j CROSS JOIN current_rows cr ON cr.domain = 'memory.original' AND cr.id = (j.value ->> '$[0]')
       WHERE json_type(cr.value_json, '$.recordId') = 'text' AND (cr.value_json ->> '$.recordId') = (j.value ->> '$[0]')
         AND json_type(cr.value_json, '$.sourceId') = 'text' AND (cr.value_json ->> '$.sourceId') = (j.value ->> '$[3]')
         AND json_type(cr.value_json, '$.holder.deviceId') = 'text' AND (cr.value_json ->> '$.holder.deviceId') = (j.value ->> '$[1]')
         AND json_type(cr.value_json, '$.holder.instanceId') = 'text' AND (cr.value_json ->> '$.holder.instanceId') = (j.value ->> '$[2]')) AS exact_json,
      (SELECT json_group_array(json_object(
         'rec', m.record_id, 'mid', m.message_id, 'hd', m.holder_device_id, 'hi', m.holder_instance_id
       ))
       FROM json_each(?) j CROSS JOIN memory_message_map m ON m.record_id = j.value) AS rev_map_json,
      (SELECT json_group_array(json_object(
         'mid', p.message_id, 'hd', p.holder_device_id, 'hi', p.holder_instance_id,
         'sid', p.source_id, 'rec', p.record_id, 'p', p.payload_json
       ))
       FROM json_each(?) j CROSS JOIN memory_pending_sources p
       ON p.message_id = j.value AND p.category IN ('message','assignment','delivery','correction')) AS pend_msg_json,
      (SELECT json_group_array(json_object(
         'rec', p.record_id, 'mid', p.message_id, 'hd', p.holder_device_id, 'hi', p.holder_instance_id
       ))
       FROM json_each(?) j CROSS JOIN memory_pending_sources p ON p.record_id = j.value) AS pend_rec_json`),
    evidenceByIds: lazy(db, `SELECT id, value_json, value_json ->> '$.holder.deviceId' AS holder_device_id,
      value_json ->> '$.holder.instanceId' AS holder_instance_id
      FROM current_rows WHERE domain='execution.finalEvidence' AND id IN (SELECT value FROM json_each(?))`),
  };
}

type EvidenceRow = { value_json: unknown; parsed?: Evidence };
function decodeEvidence(row: EvidenceRow | Record<string, SQLOutputValue>): Evidence {
  return (row as EvidenceRow).parsed ?? JSON.parse(String(row.value_json));
}

interface SourceAccessCaches {
  callsForTool?(attempt: string, id: string): readonly EvidenceRow[];
  readonly hasBlindHits?: boolean;
  getBlindByRecord(recordId: string, blindKnown?: boolean): { author_json: unknown; collector_json: unknown } | undefined;
  getEvidenceExact(sourceId: string, deviceId: string, instanceId: string): EvidenceRow | undefined;
  getMessageRow(messageId: string): { value: Message; version: number; commitSequence: number } | undefined;
  getRevealRows(messageId: string): { delivery: unknown; author_json: unknown; collector_json: unknown }[] | undefined;
  getMappedByMsgHolder(messageId: string, deviceId: string, instanceId: string): Record<string, SQLOutputValue> | null | undefined;
  getMappedByRecord(recordId: string): { message_id: unknown; holder_device_id: unknown; holder_instance_id: unknown }[] | undefined;
  getPendingByMsgHolder(messageId: string, deviceId: string, instanceId: string):
    { holder_device_id: unknown; holder_instance_id: unknown; source_id: unknown; record_id: unknown; payload_json?: unknown } | null | undefined;
  getPendingByRecord(recordId: string): { message_id: unknown; holder_device_id: unknown; holder_instance_id: unknown }[] | undefined;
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
  revealedMappedSourceIds?: Set<string> | null | undefined;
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

export function rowToBlindReply(row: Record<string, unknown>, after = 0, includePendingSeq = false): BlindReplyView | undefined {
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

function canReadRevealedMail(
  db: DatabaseSync,
  viewer: ConversationViewer,
  messageId: string,
  senderHint?: MessageAuthor,
  caches?: SourceAccessCaches,
) {
  const revealRows = caches?.getRevealRows(messageId) ?? statements(db).revealByMessage().all(messageId);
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
  const liveMail = caches ? caches.getMessageRow(messageId)?.value : stored<Message>(db, 'conversations.message', messageId);
  if (liveMail) return !!roleDelivery(db, viewerRole, liveMail);
  // After mailbox rows are deleted, conversations.revealDelivery holds the authoritative role-address grants.
  return revealRows.some(r => isDeepStrictEqual((JSON.parse(String(r.delivery)) as RevealDelivery).mail.role, viewerRole));
}

function checkBlindRefsForSource(
  s: ReturnType<typeof buildStatements>,
  viewer: ConversationViewer,
  seenRefs: Set<string> | undefined,
  holderDev: string,
  holderInst: string,
  srcId: string,
  recId: string,
): Set<string> | false {
  const refKey = `${holderDev}\0${holderInst}\0${srcId}\0${recId}`;
  if (seenRefs?.has(refKey)) return seenRefs;
  const nextSeen = seenRefs ?? new Set<string>();
  nextSeen.add(refKey);
  for (const row of s.refBySource().all(holderDev, holderInst, srcId)) {
    if (!canReadBlindReply(viewer, { author: JSON.parse(String(row.author_json)), collector: JSON.parse(String(row.collector_json)) })) {
      return false;
    }
  }
  for (const row of s.refByRecord().all(recId)) {
    if (!canReadBlindReply(viewer, { author: JSON.parse(String(row.author_json)), collector: JSON.parse(String(row.collector_json)) })) {
      return false;
    }
  }
  return nextSeen;
}

function checkRevealedForMessage(
  db: DatabaseSync,
  viewer: ConversationViewer,
  seenRevealed: Set<string> | undefined,
  flags: VisibilityFlags | undefined,
  messageId: string,
  senderHint?: MessageAuthor,
  caches?: SourceAccessCaches,
): Set<string> | false | undefined {
  if (flags && (!flags.hasRevealDelivery || (flags.revealedMessageIds && !flags.revealedMessageIds.has(messageId)))) {
    return seenRevealed;
  }
  const hintKey = senderHint ? `${messageId}\0${senderHint.deviceId}\0${senderHint.instanceId}\0${senderHint.worldId}` : messageId;
  if (seenRevealed?.has(hintKey)) return seenRevealed;
  if (!canReadRevealedMail(db, viewer, messageId, senderHint, caches)) return false;
  const nextSeen = seenRevealed ?? new Set<string>();
  nextSeen.add(hintKey);
  return nextSeen;
}

function directMailSourceParts(
  db: DatabaseSync,
  viewer: ConversationViewer,
  holderDeviceId: string,
  holderInstanceId: string,
  sourceId: string,
  explicitRecordId: string | undefined,
  flags?: VisibilityFlags,
  caches?: SourceAccessCaches,
  blindKnown = false,
): boolean {
  const s = statements(db);
  let computedRecordId = explicitRecordId;
  const pair = sourceId.startsWith('[') ? parsePairSourceId(sourceId) : undefined;

  if (!flags || flags.hasBlindOriginals) {
    const skipBlindLookup = blindKnown && caches?.hasBlindHits === false;
    let privateCommitted: { author_json: unknown; collector_json: unknown } | undefined;
    if (!skipBlindLookup) {
      computedRecordId ??= JSON.stringify([holderDeviceId, holderInstanceId, sourceId]);
      privateCommitted = caches
        ? caches.getBlindByRecord(computedRecordId, blindKnown)
        : (s.blindByRecord().get(computedRecordId) as { author_json: unknown; collector_json: unknown } | undefined);
    }
    if (!privateCommitted && pair) {
      privateCommitted = s.blindCommittedByPk().get(pair[0], pair[1], holderDeviceId, holderInstanceId, sourceId) as
        { author_json: unknown; collector_json: unknown } | undefined;
    }
    if (privateCommitted && !canReadBlindReply(viewer, {
      author: JSON.parse(String(privateCommitted.author_json)),
      collector: JSON.parse(String(privateCommitted.collector_json)),
    })) return false;
  }

  if (!flags || flags.hasPendingBlind) {
    computedRecordId ??= JSON.stringify([holderDeviceId, holderInstanceId, sourceId]);
    const privatePending = s.blindPendingByRecord().get(computedRecordId)
      ?? (pair ? s.blindPendingByPk().get(pair[0], pair[1], holderDeviceId, holderInstanceId, sourceId) : undefined);
    if (privatePending && !canReadBlindReply(viewer, {
      author: JSON.parse(String(privatePending.author_json)),
      collector: JSON.parse(String(privatePending.collector_json)),
    })) return false;
  }

  let seenRefs: Set<string> | undefined;
  const needBlindRefs = !flags || flags.hasBlindRefs;
  if (needBlindRefs) {
    computedRecordId ??= JSON.stringify([holderDeviceId, holderInstanceId, sourceId]);
    const refs = checkBlindRefsForSource(s, viewer, seenRefs, holderDeviceId, holderInstanceId, sourceId, computedRecordId);
    if (refs === false) return false;
    seenRefs = refs;
  }

  let seenRevealed: Set<string> | undefined;
  const hasRevealMappedCandidate = flags?.hasRevealDelivery && (
    !flags.revealedMessageIds || !flags.revealedMappedRecordIds ||
    flags.revealedMessageIds.has(sourceId) ||
    (flags.revealedMappedRecordIds.size > 0 && (
      explicitRecordId !== undefined || !flags.revealedMappedSourceIds || flags.revealedMappedSourceIds.has(sourceId)
    ) && flags.revealedMappedRecordIds.has(computedRecordId ??= JSON.stringify([holderDeviceId, holderInstanceId, sourceId])))
  );
  if (needBlindRefs || hasRevealMappedCandidate) {
    const recId = (computedRecordId ??= JSON.stringify([holderDeviceId, holderInstanceId, sourceId]));
    const cachedMsgHolder = caches?.getMappedByMsgHolder(sourceId, holderDeviceId, holderInstanceId);
    const mappedByMsg = cachedMsgHolder !== undefined
      ? (cachedMsgHolder ?? undefined)
      : (s.mappedByMsgHolder().get(sourceId, holderDeviceId, holderInstanceId) as Record<string, SQLOutputValue> | undefined);
    if (mappedByMsg) {
      const mHolderDev = String(mappedByMsg.holder_device_id);
      const mHolderInst = String(mappedByMsg.holder_instance_id);
      const mSrcId = String(mappedByMsg.source_id);
      const mRecId = String(mappedByMsg.record_id);
      if (needBlindRefs && (mSrcId !== sourceId || mRecId !== recId)) {
        const refs = checkBlindRefsForSource(s, viewer, seenRefs, mHolderDev, mHolderInst, mSrcId, mRecId);
        if (refs === false) return false;
        seenRefs = refs;
      }
      const nextRev = checkRevealedForMessage(db, viewer, seenRevealed, flags, String(mappedByMsg.message_id), undefined, caches);
      if (nextRev === false) return false;
      seenRevealed = nextRev;
    }

    const mappedByRecRows = caches?.getMappedByRecord(recId) ?? (s.mappedByRec().all(recId) as
      { message_id: unknown; holder_device_id: unknown; holder_instance_id: unknown }[]);
    for (const m of mappedByRecRows) {
      if (String(m.holder_device_id) !== holderDeviceId || String(m.holder_instance_id) !== holderInstanceId) {
        continue;
      }
      const msgId = String(m.message_id);
      if (needBlindRefs && msgId !== sourceId) {
        const refs = checkBlindRefsForSource(s, viewer, seenRefs, holderDeviceId, holderInstanceId, msgId, recId);
        if (refs === false) return false;
        seenRefs = refs;
      }
      const nextRev = checkRevealedForMessage(db, viewer, seenRevealed, flags, msgId, undefined, caches);
      if (nextRev === false) return false;
      seenRevealed = nextRev;
    }
  }

  if (!flags || flags.hasPendingSources) {
    const recId = (computedRecordId ??= JSON.stringify([holderDeviceId, holderInstanceId, sourceId]));
    const cachedPendMsg = caches?.getPendingByMsgHolder(sourceId, holderDeviceId, holderInstanceId);
    const pendingByMsg = cachedPendMsg !== undefined
      ? (cachedPendMsg ?? undefined)
      : (s.pendingByMsgHolder().get(sourceId, holderDeviceId, holderInstanceId) as
        { holder_device_id: unknown; holder_instance_id: unknown; source_id: unknown; record_id: unknown } | undefined);
    if (pendingByMsg) {
      const pHolderDev = String(pendingByMsg.holder_device_id);
      const pHolderInst = String(pendingByMsg.holder_instance_id);
      const pSrcId = String(pendingByMsg.source_id);
      const pRecId = String(pendingByMsg.record_id);
      if (needBlindRefs && (pSrcId !== sourceId || pRecId !== recId)) {
        const refs = checkBlindRefsForSource(s, viewer, seenRefs, pHolderDev, pHolderInst, pSrcId, pRecId);
        if (refs === false) return false;
        seenRefs = refs;
      }
      const nextRev = checkRevealedForMessage(db, viewer, seenRevealed, flags, sourceId, undefined, caches);
      if (nextRev === false) return false;
      seenRevealed = nextRev;
    }

    const pendingByRecRows = caches?.getPendingByRecord(recId) ?? (s.pendingByRec().all(recId) as
      { message_id: unknown; holder_device_id: unknown; holder_instance_id: unknown }[]);
    for (const p of pendingByRecRows) {
      if (String(p.holder_device_id) !== holderDeviceId || String(p.holder_instance_id) !== holderInstanceId) {
        continue;
      }
      const msgId = p.message_id === null ? undefined : String(p.message_id);
      if (needBlindRefs && msgId && msgId !== sourceId) {
        const refs = checkBlindRefsForSource(s, viewer, seenRefs, holderDeviceId, holderInstanceId, msgId, recId);
        if (refs === false) return false;
        seenRefs = refs;
      }
      if (msgId) {
        const nextRev = checkRevealedForMessage(db, viewer, seenRevealed, flags, msgId, undefined, caches);
        if (nextRev === false) return false;
        seenRevealed = nextRev;
      }
    }
  }

  if ((!flags || flags.hasRevealDelivery) && (!flags?.revealedMessageIds || flags.revealedMessageIds.has(sourceId))) {
    const mail = caches ? caches.getMessageRow(sourceId)?.value : stored<Message>(db, 'conversations.message', sourceId);
    if (mail && mail.sender.deviceId === holderDeviceId && mail.sender.instanceId === holderInstanceId) {
      return checkRevealedForMessage(db, viewer, seenRevealed, flags, mail.messageId, mail.sender, caches) !== false;
    }
    const worldState = readWorldStateCached(db);
    const sameLocalHolder = worldState !== undefined
      && worldState.deviceId === holderDeviceId
      && worldState.instanceId === holderInstanceId;
    if (sameLocalHolder) {
      return checkRevealedForMessage(db, viewer, seenRevealed, flags, sourceId, undefined, caches) !== false;
    }
  }
  return true;
}

function directMailSource(
  db: DatabaseSync,
  viewer: ConversationViewer,
  source: RecordSourceRef,
  flags?: VisibilityFlags,
  caches?: SourceAccessCaches,
): boolean {
  return directMailSourceParts(db, viewer, source.holder.deviceId, source.holder.instanceId, source.sourceId, source.recordId, flags, caches);
}

function canSeeBlindReplyEntry(db: DatabaseSync, viewer: ConversationViewer, reply: { conversationId?: unknown; replyId?: unknown }): boolean {
  return typeof reply?.conversationId === 'string' && typeof reply.replyId === 'string' &&
    !!readBlindReply(db, viewer, reply.conversationId, reply.replyId);
}

function visibleEvidenceInput(
  db: DatabaseSync,
  viewer: ConversationViewer,
  evidence: Evidence,
  activeVisiting: Set<string>,
  flags: VisibilityFlags | undefined,
  caches: SourceAccessCaches | undefined,
  pairedTool?: string,
): boolean {
  if (!evidence.body) return true;
  let tool = evidence.activity?.toolName ?? pairedTool;
  const isSend = typeof tool === 'string' && (tool === 'conversation_send' || tool === 'mcp__rawdesk__conversation_send');
  const toolResult = evidence.activity?.kind === 'toolResult';
  if (!isSend && !toolResult && !evidence.body.includes('driver.toolRequest')) return true;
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
        if (!reply || typeof reply !== 'object' || !canSeeBlindReplyEntry(db, viewer, reply as { conversationId?: unknown; replyId?: unknown })) {
          return false;
        }
      }
      if (typeof record.messageId === 'string' &&
          !directMailSourceParts(db, viewer, evidence.holder.deviceId, evidence.holder.instanceId, record.messageId, undefined, flags, caches)) {
        return false;
      }
      if (typeof record.sourceId === 'string') {
        const useRecordHolder = typeof record.holder?.deviceId === 'string' && typeof record.holder?.instanceId === 'string';
        const rHolderDev = useRecordHolder ? record.holder.deviceId : evidence.holder.deviceId;
        const rHolderInst = useRecordHolder ? record.holder.instanceId : evidence.holder.instanceId;
        const rRecId = typeof record.recordId === 'string' ? record.recordId : undefined;
        if (!canReadMailSourceParts(db, viewer, rHolderDev, rHolderInst, record.sourceId, rRecId, undefined, activeVisiting, flags, caches)) {
          return false;
        }
      }
      for (const entry of Object.values(record)) stack.push(entry);
    }
  }
  if (input?.kind === 'driver.toolRequest') { tool = input.toolName; input = input.input; }
  const params = input?.params;
  if (!(typeof tool === 'string' && (tool === 'conversation_send' || tool === 'mcp__rawdesk__conversation_send')) ||
      params?.kind !== 'blindReply') return true;
  const role = evidence.round?.role;
  if (role && sameWorld(viewer.author, role) &&
      (isTrustedOwner(viewer) || memberKey(viewer.author) === memberKey(asMember(role)))) return true;
  if (typeof params.conversationId !== 'string' || typeof params.replyId !== 'string') return false;
  const reply = readBlindReply(db, viewer, params.conversationId, params.replyId);
  return !!reply && (!role || memberKey(reply.author) === memberKey(asMember(role)));
}

function canReadMailSourceParts(
  db: DatabaseSync,
  viewer: ConversationViewer,
  holderDeviceId: string,
  holderInstanceId: string,
  sourceId: string,
  explicitRecordId: string | undefined,
  evSource: Evidence | undefined,
  visiting: Set<string> | undefined,
  flags?: VisibilityFlags,
  caches?: SourceAccessCaches,
  blindKnown = false,
): boolean {
  if (!directMailSourceParts(db, viewer, holderDeviceId, holderInstanceId, sourceId, explicitRecordId, flags, caches, blindKnown)) return false;
  const s = statements(db);
  const row = !flags || flags.hasEvidence
    ? (caches
        ? caches.getEvidenceExact(sourceId, holderDeviceId, holderInstanceId)
        : s.evidenceExact().get(sourceId, holderDeviceId, holderInstanceId))
    : undefined;
  if (!row && !evSource?.replyTo && !evSource?.causeId && !evSource?.body && !evSource?.activity) {
    return true;
  }
  const activeVisiting = visiting ?? new Set<string>();
  const key = JSON.stringify([holderDeviceId, holderInstanceId, sourceId]);
  if (activeVisiting.has(key)) return true;
  activeVisiting.add(key);
  const evidence: Evidence = row
    ? decodeEvidence(row)
    : (evSource ?? { holder: { deviceId: holderDeviceId, instanceId: holderInstanceId }, sourceId });
  if (evidence.replyTo && !canReadMailSourceParts(db, viewer, evidence.replyTo.holder.deviceId, evidence.replyTo.holder.instanceId,
      evidence.replyTo.sourceId, evidence.replyTo.recordId, evidence.replyTo as Evidence, activeVisiting, flags, caches)) return false;
  if (evidence.causeId &&
      !canReadMailSourceParts(db, viewer, evidence.holder.deviceId, evidence.holder.instanceId, evidence.causeId, undefined, undefined, activeVisiting, flags, caches)) return false;
  if (!visibleEvidenceInput(db, viewer, evidence, activeVisiting, flags, caches)) return false;
  const id = evidence.activity?.toolCallId, attempt = evidence.round?.attemptId;
  if (!id || !attempt || evidence.activity?.kind === 'toolCall') return true;
  for (const callRow of caches?.callsForTool?.(attempt, id) ?? s.callsByAttemptTool().all(attempt, id)) {
    const call = decodeEvidence(callRow);
    if (!directMailSource(db, viewer, call, flags) ||
        !visibleEvidenceInput(db, viewer, call, activeVisiting, flags, caches) ||
        !visibleEvidenceInput(db, viewer, evidence, activeVisiting, flags, caches, call.activity?.toolName)) return false;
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
  visiting?: Set<string>,
  flags?: VisibilityFlags,
  caches?: SourceAccessCaches,
): boolean {
  return canReadMailSourceParts(
    db, viewer, source.holder.deviceId, source.holder.instanceId, source.sourceId, source.recordId,
    source, visiting, flags, caches,
  );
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

  const worldHolderKey = `${world.deviceId}\0${world.instanceId}`;
  const canReadByHolder = new Map<string, Map<string, boolean>>();
  let worldCanReadMap = new Map<string, boolean>();
  canReadByHolder.set(worldHolderKey, worldCanReadMap);
  const canReadExplicitCache = new Map<string, boolean>();
  const mailVisibleCache = new Map<string, boolean>();
  const canReadIdCache = new Map<string, boolean>();
  const hasMessageCache = new Map<string, boolean>();
  const rowCache = new Map<string, { value: unknown; version: number; commitSequence: number } | null>();
  const messageRowCache = new Map<string, { value: Message; version: number; commitSequence: number }>();
  const messageMissSet = new Set<string>();
  const mappedCache = new Map<string, Record<string, SQLOutputValue>>();
  const localMappedIds = new Set<string>();
  const mappedMissSet = new Set<string>();
  const prefetchedMailIds = new Set<string>();
  const extraEvidencePrefetched = new Set<string>();
  const exactOriginalCache = new Map<string, boolean>();
  const mappedByRecCache = new Map<string, { message_id: unknown; holder_device_id: unknown; holder_instance_id: unknown }[]>();
  const pendingByMsgCache = new Map<string, { holder_device_id: unknown; holder_instance_id: unknown; source_id: unknown; record_id: unknown; payload_json?: unknown }[]>();
  const pendingByRecCache = new Map<string, { message_id: unknown; holder_device_id: unknown; holder_instance_id: unknown }[]>();
  const revealRowsCache = new Map<string, { delivery: unknown; author_json: unknown; collector_json: unknown }[]>();
  let revealRowsLoaded = false;
  const blindByRecordCache = new Map<string, { author_json: unknown; collector_json: unknown } | null>();
  let blindHitCount = 0;
  const setBlindHit = (recId: string, value: { author_json: unknown; collector_json: unknown }) => {
    if (!blindByRecordCache.get(recId)) blindHitCount++;
    blindByRecordCache.set(recId, value);
  };
  const evidenceByIdCache = new Map<string, EvidenceRow & { holder_device_id: unknown; holder_instance_id: unknown } | null>();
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
        canReadByHolder.clear();
        worldCanReadMap = new Map<string, boolean>();
        canReadByHolder.set(worldHolderKey, worldCanReadMap);
        canReadExplicitCache.clear();
        mailVisibleCache.clear();
        canReadIdCache.clear();
        hasMessageCache.clear();
        rowCache.clear();
        messageRowCache.clear();
        messageMissSet.clear();
        mappedCache.clear();
        localMappedIds.clear();
        mappedMissSet.clear();
        prefetchedMailIds.clear();
        extraEvidencePrefetched.clear();
        exactOriginalCache.clear();
        mappedByRecCache.clear();
        pendingByMsgCache.clear();
        pendingByRecCache.clear();
        revealRowsCache.clear();
        revealRowsLoaded = false;
        blindByRecordCache.clear();
        blindHitCount = 0;
        evidenceByIdCache.clear();
      }
      const dFlags = s.domainFlags().get() as {
        has_corr?: unknown; has_ev?: unknown; ws_json?: unknown; reveal_rows_json?: unknown; rev_recs_json?: unknown;
      } | undefined;
      if (typeof dFlags?.ws_json === 'string' && !s.cachedWorldState) {
        const ws = JSON.parse(dFlags.ws_json) as { d?: unknown; i?: unknown; w?: unknown };
        if (typeof ws.d === 'string' && typeof ws.i === 'string' && typeof ws.w === 'string') {
          s.cachedWorldState = { deviceId: ws.d, instanceId: ws.i, worldId: ws.w };
        }
      }
      const revRows = typeof dFlags?.reveal_rows_json === 'string'
        ? (JSON.parse(dFlags.reveal_rows_json) as { mid: unknown; d: unknown; a: unknown; c: unknown }[])
        : [];
      const hasRevealDelivery = revRows.length > 0;
      let revealedMessageIds: Set<string> | null | undefined;
      let revealedMappedRecordIds: Set<string> | null | undefined;
      let revealedMappedSourceIds: Set<string> | null | undefined;
      if (hasRevealDelivery) {
        if (revRows.length <= 64 && revRows.every(rr => typeof rr.mid === 'string')) {
          revealedMessageIds = new Set(revRows.map(rr => String(rr.mid)));
          revealedMappedRecordIds = new Set<string>();
          revealedMappedSourceIds = new Set<string>();
          let allParsedTuples = true;
          const recs = typeof dFlags?.rev_recs_json === 'string' ? (JSON.parse(dFlags.rev_recs_json) as unknown[]) : [];
          for (const recVal of recs) {
            if (typeof recVal !== 'string') continue;
            revealedMappedRecordIds.add(recVal);
            if (allParsedTuples) {
              try {
                const arr = JSON.parse(recVal) as unknown;
                if (Array.isArray(arr) && arr.length === 3 && typeof arr[2] === 'string') {
                  revealedMappedSourceIds.add(arr[2]);
                } else {
                  allParsedTuples = false;
                }
              } catch { allParsedTuples = false; }
            }
          }
          if (!allParsedTuples) revealedMappedSourceIds = null;
          for (const rr of revRows) {
            if (typeof rr.mid !== 'string') continue;
            let list = revealRowsCache.get(rr.mid);
            if (!list) {
              list = [];
              revealRowsCache.set(rr.mid, list);
            }
            list.push({ delivery: rr.d, author_json: rr.a, collector_json: rr.c });
          }
          revealRowsLoaded = true;
        } else {
          revealedMessageIds = null;
          revealedMappedRecordIds = null;
          revealedMappedSourceIds = null;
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
        revealedMappedSourceIds,
        hasCorrections: Boolean(dFlags?.has_corr),
        hasEvidence: Boolean(dFlags?.has_ev),
      };
    }
    return cachedFlags!;
  };

  const row = <T>(domain: string, id: string): { value: T; version: number; commitSequence: number } | undefined => {
    ensureFlags();
    if (domain === 'conversations.message') {
      const hit = messageRowCache.get(id);
      if (hit !== undefined) return hit as unknown as { value: T; version: number; commitSequence: number };
      if (prefetchedMailIds.has(id) || messageMissSet.has(id)) return undefined;
      const r = byKey.get(domain, id);
      if (!r) {
        messageMissSet.add(id);
        return undefined;
      }
      const parsed = { value: JSON.parse(String(r.value_json)) as Message, version: Number(r.version), commitSequence: Number(r.commit_sequence) };
      messageRowCache.set(id, parsed);
      return parsed as unknown as { value: T; version: number; commitSequence: number };
    }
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
    if (hit !== undefined) return hit;
    if (prefetchedMailIds.has(id) || mappedMissSet.has(id)) return undefined;
    const r = mapByMessage.get(id) as Record<string, SQLOutputValue> | undefined;
    if (r) mappedCache.set(id, r);
    else mappedMissSet.add(id);
    return r;
  };
  // Cache raw rows only within one immutable read. Keep duplicate calls and check each edge.
  const calls = new Map<string, Map<string, EvidenceRow[]>>();
  // Only a complete round read in a fixed transaction can populate the
  // tool-call lists. Keep every matching call. Never cache an access decision
  // from the bulk query or accept externally supplied evidence.
  function roundSources(attempts: string[]) {
    type SourceRow = { id: SQLOutputValue; domain: SQLOutputValue; commit_sequence: SQLOutputValue;
      value_json: SQLOutputValue; parsed?: Evidence };
    const rows: SourceRow[] = [];
    for (const attempt of attempts) calls.set(attempt, new Map());
    for (const result of s.roundSources().iterate(JSON.stringify(attempts))) {
      const row: SourceRow = { id: result.id!, domain: result.domain!,
        commit_sequence: result.commit_sequence!, value_json: result.value_json! };
      rows.push(row);
      if (row.domain !== 'execution.finalEvidence') continue;
      const ev = decodeEvidence(row);
      // Drop the serialized copy as we stream. Projection and access checks
      // share this parsed record for the lifetime of this single transaction.
      row.parsed = ev;
      row.value_json = null;
      evidenceByIdCache.set(String(row.id), {
        parsed: ev, value_json: null, holder_device_id: ev.holder?.deviceId, holder_instance_id: ev.holder?.instanceId,
      });
      const id = ev.activity?.toolCallId;
      const byId = ev.round && calls.get(ev.round.attemptId);
      if (byId && ev.activity?.kind === 'toolCall' && typeof id === 'string') {
        const sameId = byId.get(id) ?? [];
        sameId.push({ parsed: ev, value_json: null });
        byId.set(id, sameId);
      }
    }
    return rows;
  }
  const accessCaches: SourceAccessCaches = {
    ...(staticSnapshot && {
      callsForTool(attempt: string, id: string) {
        let byId = calls.get(attempt);
        if (!byId) {
          byId = new Map();
          for (const row of s.callsByAttempt().all(attempt)) {
            if (typeof row.tool_id !== 'string') continue;
            const rows = byId.get(row.tool_id) ?? [];
            rows.push({ value_json: row.value_json });
            byId.set(row.tool_id, rows);
          }
          calls.set(attempt, byId);
        }
        return byId.get(id) ?? [];
      },
    }),
    get hasBlindHits() { return blindHitCount > 0; },
    // blindKnown=true may ONLY be passed for (holder, sourceId) pairs prefetched in prefetchMailVisibility: live mail (sender, id)/(world, id), standard local mapped (world, id), or non-std mapped (holder, id)/(holder, sourceId)/(sender, id).
    getBlindByRecord(recordId, blindKnown = false) {
      const hit = blindByRecordCache.get(recordId);
      if (hit !== undefined) return hit ?? undefined;
      if (blindKnown) return undefined;
      const r = s.blindByRecord().get(recordId) as { author_json: unknown; collector_json: unknown } | undefined;
      if (r) setBlindHit(recordId, r);
      else blindByRecordCache.set(recordId, null);
      return r;
    },
    getEvidenceExact(sourceId, deviceId, instanceId) {
      const hit = evidenceByIdCache.get(sourceId);
      if (hit !== undefined) {
        if (!hit) return undefined;
        return hit.holder_device_id === deviceId && hit.holder_instance_id === instanceId
          ? hit
          : undefined;
      }
      if (prefetchedMailIds.has(sourceId) || extraEvidencePrefetched.has(sourceId)) return undefined;
      const r = s.evidenceByIds().get(JSON.stringify([sourceId])) as
        { value_json: unknown; holder_device_id: unknown; holder_instance_id: unknown } | undefined;
      evidenceByIdCache.set(sourceId, r ?? null);
      if (!r) return undefined;
      return r.holder_device_id === deviceId && r.holder_instance_id === instanceId
        ? { value_json: r.value_json }
        : undefined;
    },
    getMessageRow: id => row<Message>('conversations.message', id),
    getRevealRows(messageId) {
      if (!revealRowsLoaded) return undefined;
      return revealRowsCache.get(messageId) ?? [];
    },
    getMappedByMsgHolder(messageId, deviceId, instanceId) {
      if (!prefetchedMailIds.has(messageId)) return undefined;
      if (localMappedIds.has(messageId) && deviceId === world.deviceId && instanceId === world.instanceId) {
        return {
          message_id: messageId,
          holder_device_id: world.deviceId,
          holder_instance_id: world.instanceId,
          source_id: messageId,
          record_id: JSON.stringify([world.deviceId, world.instanceId, messageId]),
        };
      }
      const mapped = mappedCache.get(messageId);
      if (mapped && String(mapped.holder_device_id) === deviceId && String(mapped.holder_instance_id) === instanceId) {
        return mapped;
      }
      return null;
    },
    getMappedByRecord(recordId) {
      return mappedByRecCache.get(recordId);
    },
    getPendingByMsgHolder(messageId, deviceId, instanceId) {
      const list = pendingByMsgCache.get(messageId);
      if (list === undefined) return undefined;
      return list.find(r => String(r.holder_device_id) === deviceId && String(r.holder_instance_id) === instanceId) ?? null;
    },
    getPendingByRecord(recordId) {
      return pendingByRecCache.get(recordId);
    },
  };
  const canReadScalar = (
    holderDeviceId: string,
    holderInstanceId: string,
    sourceId: string,
    flags: VisibilityFlags,
    blindKnown = false,
  ): boolean => {
    let holderMap: Map<string, boolean>;
    if (holderDeviceId === world.deviceId && holderInstanceId === world.instanceId) {
      holderMap = worldCanReadMap;
    } else {
      const holderKey = `${holderDeviceId}\0${holderInstanceId}`;
      let existing = canReadByHolder.get(holderKey);
      if (!existing) {
        existing = new Map<string, boolean>();
        canReadByHolder.set(holderKey, existing);
      }
      holderMap = existing;
    }
    const hit = holderMap.get(sourceId);
    if (hit !== undefined) return hit;
    const ok = canReadMailSourceParts(
      db, viewer, holderDeviceId, holderInstanceId, sourceId, undefined, undefined, undefined, flags, accessCaches, blindKnown,
    );
    holderMap.set(sourceId, ok);
    return ok;
  };
  const canRead = (source: RecordSourceRef): boolean => {
    const flags = ensureFlags();
    const ev = source as Evidence;
    if ('body' in ev || 'causeId' in ev || 'replyTo' in ev || 'activity' in ev) {
      return canReadMailSourceParts(
        db, viewer, source.holder.deviceId, source.holder.instanceId, source.sourceId, source.recordId, ev, undefined, flags, accessCaches,
      );
    }
    if (source.recordId === undefined || source.recordId === originalId(source)) {
      return canReadScalar(source.holder.deviceId, source.holder.instanceId, source.sourceId, flags);
    }
    const cacheKey = `${source.holder.deviceId}\0${source.holder.instanceId}\0${source.sourceId}\0${source.recordId}`;
    const hit = canReadExplicitCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const ok = canReadMailSourceParts(
      db, viewer, source.holder.deviceId, source.holder.instanceId, source.sourceId, source.recordId, undefined, undefined, flags, accessCaches,
    );
    canReadExplicitCache.set(cacheKey, ok);
    return ok;
  };

  const hasMessage = (id: string) => {
    ensureFlags();
    const hit = hasMessageCache.get(id);
    if (hit !== undefined) return hit;
    const present = localMappedIds.has(id)
      || row<Message>('conversations.message', id) !== undefined
      || getMappedRow(id) !== undefined
      || (cachedFlags!.hasPendingSources && (pendingByMsgCache.has(id)
        ? pendingByMsgCache.get(id)!.length > 0
        : pendingByMessage.get(id) !== undefined));
    hasMessageCache.set(id, present);
    return present;
  };

  function originalLinkParts(deviceId: string, instanceId: string, sourceId: string, blindKnown = false): RecordSourceRef | undefined {
    const key = JSON.stringify([deviceId, instanceId, sourceId]);
    let hasExact = exactOriginalCache.get(key);
    if (hasExact === undefined) {
      hasExact = hasExactOriginal.get(key, key, sourceId, deviceId, instanceId) !== undefined;
      exactOriginalCache.set(key, hasExact);
    }
    const flags = ensureFlags();
    if (!canReadScalar(deviceId, instanceId, sourceId, flags, blindKnown)) return undefined;
    return {
      holder: { deviceId, instanceId },
      sourceId,
      ...(hasExact && { recordId: key }),
    };
  }

  function originalLink(holder: RecordSourceRef['holder'], sourceId: string): RecordSourceRef | undefined {
    return originalLinkParts(holder.deviceId, holder.instanceId, sourceId);
  }

  const PRESENT_SENTINEL = {} as RecordSourceRef;

  function resolveMessageLinkCore(
    mailOrId: Message | string,
    visitedIds: Set<string> | undefined,
    needRef: boolean,
    allocateRefWhenNoNeed = false,
  ): RecordSourceRef | undefined {
    const flags = ensureFlags();
    const id = typeof mailOrId === 'string' ? mailOrId : mailOrId.messageId;
    if (visitedIds) {
      if (visitedIds.has(id)) return undefined;
      visitedIds.add(id);
    }

    const blindKnown = typeof mailOrId === 'string' && prefetchedMailIds.has(id);
    const mail = typeof mailOrId === 'string' ? row<Message>('conversations.message', id)?.value : mailOrId;
    const isLocalMapped = localMappedIds.has(id);
    const mapped = isLocalMapped ? undefined : getMappedRow(id);
    const pending = !mail && !isLocalMapped && !mapped && flags.hasPendingSources
      ? (pendingByMsgCache.has(id) ? pendingByMsgCache.get(id)![0] : pendingByMessage.get(id))
      : undefined;
    if (!mail && !isLocalMapped && !mapped && !pending) return undefined;

    const mHolderDev = isLocalMapped ? world.deviceId : mapped ? String(mapped.holder_device_id) : undefined;
    const mHolderInst = isLocalMapped ? world.instanceId : mapped ? String(mapped.holder_instance_id) : undefined;
    const mSenderDev = mapped && typeof mapped.sender_device_id === 'string' ? mapped.sender_device_id : undefined;
    const mSenderInst = mapped && typeof mapped.sender_instance_id === 'string' ? mapped.sender_instance_id : undefined;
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
      if (!canReadScalar(mail.sender.deviceId, mail.sender.instanceId, id, flags, blindKnown)) return undefined;
      if ((mail.sender.deviceId !== world.deviceId || mail.sender.instanceId !== world.instanceId) &&
          !canReadScalar(world.deviceId, world.instanceId, id, flags, blindKnown)) return undefined;
    } else if (mHolderDev !== undefined && mHolderInst !== undefined) {
      if (!canReadScalar(mHolderDev, mHolderInst, id, flags, blindKnown)) return undefined;
      if (!isLocalMapped && mSenderDev !== undefined && mSenderInst !== undefined &&
          (mSenderDev !== mHolderDev || mSenderInst !== mHolderInst) &&
          !canReadScalar(mSenderDev, mSenderInst, id, flags, blindKnown)) {
        return undefined;
      }
    } else if (pending) {
      const pHolderDev = String(pending.holder_device_id);
      const pHolderInst = String(pending.holder_instance_id);
      if (!canReadScalar(pHolderDev, pHolderInst, id, flags)) return undefined;
      const pSender = pendingPayload?.sender;
      if (pSender && pSender.deviceId && pSender.instanceId &&
          (pSender.deviceId !== pHolderDev || pSender.instanceId !== pHolderInst) &&
          !canReadScalar(pSender.deviceId, pSender.instanceId, id, flags)) {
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
      if (action ? !canRead(action) : !canReadId(causeId, visitedIds ?? (visitedIds = new Set([id])))) return undefined;
    }

    if (mHolderDev !== undefined && mHolderInst !== undefined) {
      const sid = isLocalMapped ? id : String(mapped!.source_id);
      if (!needRef) {
        if (sid !== id && !canReadScalar(mHolderDev, mHolderInst, sid, flags, blindKnown)) return undefined;
        return allocateRefWhenNoNeed ? { holder: { deviceId: mHolderDev, instanceId: mHolderInst }, sourceId: sid } : PRESENT_SENTINEL;
      }
      return cloneRef(originalLinkParts(mHolderDev, mHolderInst, sid, blindKnown));
    }
    if (pending) {
      const pHolderDev = String(pending.holder_device_id);
      const pHolderInst = String(pending.holder_instance_id);
      const sid = String(pending.source_id);
      if (!needRef) {
        if (sid !== id && !canReadScalar(pHolderDev, pHolderInst, sid, flags)) return undefined;
        return allocateRefWhenNoNeed ? { holder: { deviceId: pHolderDev, instanceId: pHolderInst }, sourceId: sid } : PRESENT_SENTINEL;
      }
      return cloneRef(originalLinkParts(pHolderDev, pHolderInst, sid));
    }
    const sourceId = mail!.causeKind === 'assignment' && mail!.causeId
      ? workByMessage.get(mail!.causeId, mail!.messageId, mail!.causeId, mail!.messageId)?.id
      : undefined;
    const resolvedSourceId = String(sourceId ?? mail!.messageId);
    if (!needRef) {
      if (resolvedSourceId !== id && !canReadScalar(world.deviceId, world.instanceId, resolvedSourceId, flags)) return undefined;
      return allocateRefWhenNoNeed ? { holder: { deviceId: world.deviceId, instanceId: world.instanceId }, sourceId: resolvedSourceId } : PRESENT_SENTINEL;
    }
    return cloneRef(originalLinkParts(world.deviceId, world.instanceId, resolvedSourceId, resolvedSourceId === id && blindKnown));
  }

  function resolveMessageLink(mailOrId: Message | string, visitedIds?: Set<string>, needRef = true): RecordSourceRef | undefined {
    return resolveMessageLinkCore(mailOrId, visitedIds, needRef, !needRef);
  }

  function canReadId(id: string, visitedIds?: Set<string>): boolean {
    const flags = ensureFlags();
    const topLevel = !visitedIds || visitedIds.size === 0;
    if (topLevel) {
      const hit = canReadIdCache.get(id);
      if (hit !== undefined) return hit;
    }
    const compute = (): boolean => {
      const correction = flags.hasCorrections ? row<Correction>('conversations.correction', id)?.value : undefined;
      if (correction && !canRead(correction.originalAction)) return false;
      const blindRec = (flags.hasBlindOriginals ? accessCaches.getBlindByRecord(id, false) : undefined)
        ?? (flags.hasPendingBlind ? blindPendingByRecord.get(id) : undefined);
      if (blindRec) {
        return canReadBlindReply(viewer, {
          author: JSON.parse(String(blindRec.author_json)),
          collector: JSON.parse(String(blindRec.collector_json)),
        });
      }
      if (hasMessage(id)) {
        return resolveMessageLinkCore(id, visitedIds, false) !== undefined;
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
      return canReadScalar(world.deviceId, world.instanceId, id, flags);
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
    const ok = resolveMessageLinkCore(id, undefined, false) !== undefined;
    mailVisibleCache.set(id, ok);
    return ok;
  };

  const canReadAction = (id: string) => {
    const binding = actionBinding(id);
    return binding ? canRead(binding.originalAction) && mailIsVisible(binding.mailbox.messageId) : canReadId(id);
  };

  const workIsVisible = (source: Assignment | Delivery) => {
    const flags = ensureFlags();
    const delivery = 'deliveryId' in source;
    const mail = delivery ? source.mail : source.origin;
    return canReadScalar(world.deviceId, world.instanceId, delivery ? source.deliveryId : source.assignmentId, flags)
      && mailIsVisible(mail.messageId);
  };

  // Data-only batch preloading into lookup caches; visibility judgment still flows solely through resolveMessageLink -> canRead -> directMailSource.
  // Prefetches blind originals for: (world, id), live mail (sender, id), and non-standard mapped (holder, id), (holder, sid), (sender, id); blindKnown skips DB miss lookups only for those exact pairs.
  function prefetchMailVisibility(ids: readonly string[]): void {
    const flags = ensureFlags();
    let missing: string[] | undefined;
    for (const id of ids) {
      if (typeof id === 'string' && !id.startsWith('[') && !mailVisibleCache.has(id) && !prefetchedMailIds.has(id)) {
        prefetchedMailIds.add(id);
        (missing ??= []).push(id);
      }
    }
    if (!missing) return;
    const missingJson = JSON.stringify(missing);
    const extraBlindRecIds: string[] = [];
    let extraEvidenceIds: string[] | undefined;
    let hasLiveMails = false;

    for (const r of s.mailsByIds().all(missingJson)) {
      hasLiveMails = true;
      const id = String(r.id);
      const parsedMsg = JSON.parse(String(r.value_json)) as Message;
      messageRowCache.set(id, {
        value: parsedMsg,
        version: Number(r.version),
        commitSequence: Number(r.commit_sequence),
      });
      if (flags.hasBlindOriginals &&
          (parsedMsg.sender.deviceId !== world.deviceId || parsedMsg.sender.instanceId !== world.instanceId)) {
        const sRecId = originalId({ holder: parsedMsg.sender, sourceId: id });
        if (!blindByRecordCache.has(sRecId)) extraBlindRecIds.push(sRecId);
      }
    }

    const mapRow = s.mapBatchForPrefetch().get(
      world.deviceId, world.instanceId, world.deviceId, world.instanceId,
      world.deviceId, world.instanceId, world.deviceId, world.instanceId,
      missingJson,
    ) as { std_json?: unknown; nonstd_json?: unknown } | undefined;
    let stdMappedCount = 0;
    if (mapRow) {
      const stdPayload = typeof mapRow.std_json === 'string' ? mapRow.std_json : '[]';
      if (stdPayload.length > 2) {
        const idxs = JSON.parse(stdPayload) as number[];
        stdMappedCount = idxs.length;
        for (let i = 0; i < idxs.length; i++) {
          localMappedIds.add(missing[idxs[i]!]!);
        }
      }
      const nonstdPayload = typeof mapRow.nonstd_json === 'string' ? mapRow.nonstd_json : '[]';
      if (nonstdPayload.length > 2) {
        for (const r of JSON.parse(nonstdPayload) as Record<string, SQLOutputValue>[]) {
          const id = String(r.message_id);
          mappedCache.set(id, r);
          if (flags.hasBlindOriginals) {
            const hd = String(r.holder_device_id);
            const hi = String(r.holder_instance_id);
            const sid = String(r.source_id);
            const holder = { deviceId: hd, instanceId: hi };
            const r1 = originalId({ holder, sourceId: id });
            if (!blindByRecordCache.has(r1)) extraBlindRecIds.push(r1);
            if (sid !== id) {
              const r2 = originalId({ holder, sourceId: sid });
              if (!blindByRecordCache.has(r2)) extraBlindRecIds.push(r2);
            }
            if (typeof r.sender_device_id === 'string' && typeof r.sender_instance_id === 'string' &&
                (r.sender_device_id !== hd || r.sender_instance_id !== hi)) {
              const r3 = originalId({ holder: { deviceId: r.sender_device_id, instanceId: r.sender_instance_id }, sourceId: id });
              if (!blindByRecordCache.has(r3)) extraBlindRecIds.push(r3);
            }
          }
          if (flags.hasEvidence) {
            const sid = String(r.source_id);
            if (sid !== id && !prefetchedMailIds.has(sid) && !extraEvidencePrefetched.has(sid) && !evidenceByIdCache.has(sid)) {
              (extraEvidenceIds ??= []).push(sid);
            }
          }
        }
      }
    }

    if (flags.hasBlindOriginals) {
      if (stdMappedCount > 0 || hasLiveMails) {
        for (const r of s.blindByWorld().all(missingJson, world.deviceId, world.instanceId)) {
          const recId = String(r.record_id);
          setBlindHit(recId, { author_json: r.author_json, collector_json: r.collector_json });
        }
      }
      if (extraBlindRecIds.length) {
        const uniqueBlind = extraBlindRecIds.length === 1 ? extraBlindRecIds : [...new Set(extraBlindRecIds)];
        for (const r of s.blindByRecords().all(JSON.stringify(uniqueBlind))) {
          const recId = String(r.record_id);
          setBlindHit(recId, { author_json: r.author_json, collector_json: r.collector_json });
        }
      }
    }

    if (flags.hasEvidence) {
      for (const r of s.evidenceByIds().all(missingJson) as
        { id: unknown; value_json: unknown; holder_device_id: unknown; holder_instance_id: unknown }[]) {
        evidenceByIdCache.set(String(r.id), {
          value_json: r.value_json,
          holder_device_id: r.holder_device_id,
          holder_instance_id: r.holder_instance_id,
        });
      }
      if (extraEvidenceIds?.length) {
        const uniqueExtra = extraEvidenceIds.length === 1 ? extraEvidenceIds : [...new Set(extraEvidenceIds)];
        for (const r of s.evidenceByIds().all(JSON.stringify(uniqueExtra)) as
          { id: unknown; value_json: unknown; holder_device_id: unknown; holder_instance_id: unknown }[]) {
          evidenceByIdCache.set(String(r.id), {
            value_json: r.value_json,
            holder_device_id: r.holder_device_id,
            holder_instance_id: r.holder_instance_id,
          });
        }
        for (const evId of uniqueExtra) extraEvidencePrefetched.add(evId);
      }
    }
  }

  function prefetchSourceBatch(input: {
    sourceRefs?: readonly RecordSourceRef[];
    messageIds?: readonly string[];
    originalPairs?: readonly { holder: { deviceId: string; instanceId: string }; sourceId: string; recordId?: string }[];
    blindRecordIds?: readonly string[];
    rows?: readonly { domain: string; id: string }[];
    preloadedRows?: readonly { domain: string; id: string; row: { value: unknown; version: number; commitSequence: number } | null }[];
    includeMappedRows?: boolean;
  }): { mappedRows: Map<string, Record<string, SQLOutputValue>> } {
    const flags = ensureFlags();
    const seedEvIds = new Set<string>();
    const mailIdSet = new Set<string>();
    const candidateBlindRecords = new Set<string>();
    const exactCandidates = new Map<string, [string, string, string, string]>();

    const addExact = (dev: string, inst: string, sid: string, recId?: string) => {
      const key = recId ?? JSON.stringify([dev, inst, sid]);
      if (!exactOriginalCache.has(key)) exactCandidates.set(key, [key, dev, inst, sid]);
    };

    for (const id of input.messageIds ?? []) {
      if (typeof id !== 'string') continue;
      mailIdSet.add(id);
      seedEvIds.add(id);
      addExact(world.deviceId, world.instanceId, id);
      candidateBlindRecords.add(JSON.stringify([world.deviceId, world.instanceId, id]));
    }
    for (const ref of input.sourceRefs ?? []) {
      seedEvIds.add(ref.sourceId);
      mailIdSet.add(ref.sourceId);
      const recId = ref.recordId ?? JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.sourceId]);
      candidateBlindRecords.add(recId);
      candidateBlindRecords.add(JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.sourceId]));
      addExact(ref.holder.deviceId, ref.holder.instanceId, ref.sourceId, ref.recordId);
    }
    for (const pair of input.originalPairs ?? []) {
      addExact(pair.holder.deviceId, pair.holder.instanceId, pair.sourceId, pair.recordId);
    }
    for (const rec of input.blindRecordIds ?? []) {
      if (typeof rec !== 'string') continue;
      candidateBlindRecords.add(rec);
      candidateBlindRecords.add(JSON.stringify([world.deviceId, world.instanceId, rec]));
    }
    for (const pr of input.preloadedRows ?? []) {
      rowCache.set(`${pr.domain}\0${pr.id}`, pr.row as { value: Record<string, unknown>; version: number; commitSequence: number } | null);
    }
    const rowReqs: { d: string; id: string }[] = [];
    const seenRowReq = new Set<string>();
    for (const rk of input.rows ?? []) {
      const cacheKey = `${rk.domain}\0${rk.id}`;
      if (!rowCache.has(cacheKey) && !seenRowReq.has(cacheKey)) {
        seenRowReq.add(cacheKey);
        rowReqs.push({ d: rk.domain, id: rk.id });
      }
    }

    // 1 + 2. Fetch transitive execution.finalEvidence closure + messages + memory_message_map + rows in 1 aggregate row.
    const needMappedRows = input.includeMappedRows !== false;
    const allMailSeedJson = JSON.stringify([...mailIdSet]);
    const emRow = (needMappedRows
      ? s.evidenceAndMailBatch().get(JSON.stringify([...seedEvIds]), JSON.stringify(rowReqs), allMailSeedJson)
      : s.evidenceAndCompactMailBatch().get({
          $seedEv: JSON.stringify([...seedEvIds]),
          $rowReqs: JSON.stringify(rowReqs),
          $mailSeed: allMailSeedJson,
          $wd: world.deviceId,
          $wi: world.instanceId,
        })) as {
      ev_json?: unknown; msgs_json?: unknown; map_json?: unknown; std_json?: unknown; nonstd_json?: unknown; rows_json?: unknown;
    } | undefined;
    for (const rk of rowReqs) {
      rowCache.set(`${rk.d}\0${rk.id}`, null);
    }
    const extraRows = typeof emRow?.rows_json === 'string'
      ? (JSON.parse(emRow.rows_json) as { d: string; id: string; v: number; c: number; val: string }[])
      : [];
    for (const rr of extraRows) {
      const parsedVal = JSON.parse(rr.val) as Record<string, unknown>;
      rowCache.set(`${rr.d}\0${rr.id}`, {
        value: parsedVal,
        version: Number(rr.v),
        commitSequence: Number(rr.c),
      });
      if (parsedVal && typeof parsedVal === 'object') {
        const h = parsedVal.holder as { deviceId?: unknown; instanceId?: unknown } | undefined;
        if (h && typeof h.deviceId === 'string' && typeof h.instanceId === 'string' && typeof parsedVal.sourceId === 'string') {
          const recId = typeof parsedVal.recordId === 'string'
            ? parsedVal.recordId
            : JSON.stringify([h.deviceId, h.instanceId, parsedVal.sourceId]);
          candidateBlindRecords.add(recId);
          candidateBlindRecords.add(JSON.stringify([h.deviceId, h.instanceId, parsedVal.sourceId]));
          addExact(h.deviceId, h.instanceId, parsedVal.sourceId, typeof parsedVal.recordId === 'string' ? parsedVal.recordId : undefined);
        }
        const origAct = (parsedVal.originalAction ?? (parsedVal.binding as { originalAction?: unknown } | undefined)?.originalAction) as RecordSourceRef | undefined;
        if (origAct?.holder && typeof origAct.sourceId === 'string') {
          const recId = origAct.recordId ?? JSON.stringify([origAct.holder.deviceId, origAct.holder.instanceId, origAct.sourceId]);
          candidateBlindRecords.add(recId);
          candidateBlindRecords.add(JSON.stringify([origAct.holder.deviceId, origAct.holder.instanceId, origAct.sourceId]));
          addExact(origAct.holder.deviceId, origAct.holder.instanceId, origAct.sourceId, origAct.recordId);
        }
        const boxMid = (parsedVal.binding as { mailbox?: { messageId?: unknown } } | undefined)?.mailbox?.messageId;
        if (typeof boxMid === 'string') {
          mailIdSet.add(boxMid);
          addExact(world.deviceId, world.instanceId, boxMid);
          candidateBlindRecords.add(JSON.stringify([world.deviceId, world.instanceId, boxMid]));
        }
      }
    }
    const evItems = typeof emRow?.ev_json === 'string'
      ? (JSON.parse(emRow.ev_json) as { id: string; hd: string | null; hi: string | null; val: string }[])
      : [];
    for (const sid of seedEvIds) extraEvidencePrefetched.add(sid);
    for (const item of evItems) {
      evidenceByIdCache.set(item.id, {
        value_json: item.val,
        holder_device_id: item.hd,
        holder_instance_id: item.hi,
      });
      extraEvidencePrefetched.add(item.id);
      prefetchedMailIds.add(item.id);
      try {
        const ev = JSON.parse(item.val) as Evidence;
        if (ev.causeId) {
          prefetchedMailIds.add(ev.causeId);
          extraEvidencePrefetched.add(ev.causeId);
          if (item.hd && item.hi) candidateBlindRecords.add(JSON.stringify([item.hd, item.hi, ev.causeId]));
        }
        if (ev.replyTo?.sourceId) {
          prefetchedMailIds.add(ev.replyTo.sourceId);
          extraEvidencePrefetched.add(ev.replyTo.sourceId);
          candidateBlindRecords.add(
            ev.replyTo.recordId ?? JSON.stringify([ev.replyTo.holder.deviceId, ev.replyTo.holder.instanceId, ev.replyTo.sourceId]),
          );
        }
      } catch { /* Malformed evidence JSON falls back cleanly to standard check. */ }
    }

    for (const id of mailIdSet) prefetchedMailIds.add(id);

    const msgs = typeof emRow?.msgs_json === 'string'
      ? (JSON.parse(emRow.msgs_json) as { id: string; v: number; c: number; val: string }[])
      : [];
    for (const m of msgs) {
      const parsed = JSON.parse(m.val) as Message;
      messageRowCache.set(m.id, { value: parsed, version: Number(m.v), commitSequence: Number(m.c) });
      candidateBlindRecords.add(JSON.stringify([parsed.sender.deviceId, parsed.sender.instanceId, m.id]));
    }

    const mappedRows = new Map<string, Record<string, SQLOutputValue>>();
    if (needMappedRows) {
      const maps = typeof emRow?.map_json === 'string'
        ? (JSON.parse(emRow.map_json) as Record<string, SQLOutputValue>[])
        : [];
      for (const r of maps) {
        const id = String(r.mid);
        const hd = String(r.hd);
        const hi = String(r.hi);
        const sid = String(r.sid);
        const sd = typeof r.sd === 'string' ? r.sd : undefined;
        const si = typeof r.si === 'string' ? r.si : undefined;
        const isStd = hd === world.deviceId && hi === world.instanceId && sid === id
          && r.ck == null && r.ci == null && sd === world.deviceId && si === world.instanceId;
        const mappedRec: Record<string, SQLOutputValue> = {
          message_id: id,
          record_id: String(r.rid),
          conversation_id: String(r.cid),
          holder_device_id: hd,
          holder_instance_id: hi,
          source_id: sid,
          sender_device_id: sd ?? null,
          sender_instance_id: si ?? null,
          cause_kind: r.ck ?? null,
          cause_id: r.ci ?? null,
          sender_json: r.sender_json ?? null,
          recipients_json: r.recipients_json ?? null,
          mentions_json: r.mentions_json ?? null,
          group_id: r.group_id ?? null,
          relation_id: r.relation_id ?? null,
          workspace_json: r.workspace_json ?? null,
          attachments_json: r.attachments_json ?? null,
          scope: r.scope ?? null,
          scope_id: r.scope_id ?? null,
          world_id: r.world_id ?? null,
          command_id: r.command_id ?? null,
          member_version: r.member_version ?? null,
          reply_conversation_id: r.reply_conversation_id ?? null,
          reply_id: r.reply_id ?? null,
          commit_sequence: r.commit_sequence ?? null,
          ordinal: r.ordinal ?? null,
        };
        mappedRows.set(id, mappedRec);
        if (isStd) localMappedIds.add(id);
        else mappedCache.set(id, mappedRec);

        candidateBlindRecords.add(JSON.stringify([hd, hi, id]));
        if (sid !== id) candidateBlindRecords.add(JSON.stringify([hd, hi, sid]));
        if (sd && si && (sd !== hd || si !== hi)) candidateBlindRecords.add(JSON.stringify([sd, si, id]));
        addExact(hd, hi, sid);
      }
    } else {
      const stdIds = typeof emRow?.std_json === 'string' ? (JSON.parse(emRow.std_json) as string[]) : [];
      for (const id of stdIds) {
        localMappedIds.add(id);
        candidateBlindRecords.add(JSON.stringify([world.deviceId, world.instanceId, id]));
        addExact(world.deviceId, world.instanceId, id);
      }
      const nonStd = typeof emRow?.nonstd_json === 'string'
        ? (JSON.parse(emRow.nonstd_json) as Record<string, SQLOutputValue>[])
        : [];
      for (const r of nonStd) {
        const id = String(r.mid);
        const hd = String(r.hd);
        const hi = String(r.hi);
        const sid = String(r.sid);
        const sd = typeof r.sd === 'string' ? r.sd : undefined;
        const si = typeof r.si === 'string' ? r.si : undefined;
        mappedCache.set(id, {
          message_id: id,
          record_id: String(r.rid),
          holder_device_id: hd,
          holder_instance_id: hi,
          source_id: sid,
          sender_device_id: sd ?? null,
          sender_instance_id: si ?? null,
          cause_kind: r.ck ?? null,
          cause_id: r.ci ?? null,
        });
        candidateBlindRecords.add(JSON.stringify([hd, hi, id]));
        if (sid !== id) candidateBlindRecords.add(JSON.stringify([hd, hi, sid]));
        if (sd && si && (sd !== hd || si !== hi)) candidateBlindRecords.add(JSON.stringify([sd, si, id]));
        addExact(hd, hi, sid);
      }
    }

    // 3. Fetch blind originals, exact memory.original presence, and reveal record mappings in 1 aggregate row.
    const checkBlindRecs = [...candidateBlindRecords];
    const exactList = [...exactCandidates.values()];
    const revMapRecs = flags.hasRevealDelivery && flags.revealedMappedRecordIds
      ? checkBlindRecs.filter(rec => flags.revealedMappedRecordIds!.has(rec))
      : [];
    const checkPendingMsgIds = flags.hasPendingSources ? [...new Set([...mailIdSet, ...extraEvidencePrefetched])] : [];
    const checkPendingRecs = flags.hasPendingSources ? checkBlindRecs : [];
    const beRow = s.blindAndExactBatch().get(
      JSON.stringify(checkBlindRecs),
      JSON.stringify(exactList),
      JSON.stringify(revMapRecs),
      JSON.stringify(checkPendingMsgIds),
      JSON.stringify(checkPendingRecs),
    ) as {
      blind_json?: unknown;
      exact_json?: unknown;
      rev_map_json?: unknown;
      pend_msg_json?: unknown;
      pend_rec_json?: unknown;
    } | undefined;

    for (const rec of checkBlindRecs) {
      if (!blindByRecordCache.has(rec)) blindByRecordCache.set(rec, null);
    }
    const blindRows = typeof beRow?.blind_json === 'string'
      ? (JSON.parse(beRow.blind_json) as { rec: string; a: unknown; c: unknown }[])
      : [];
    for (const br of blindRows) {
      setBlindHit(br.rec, { author_json: br.a, collector_json: br.c });
    }

    for (const [key] of exactList) exactOriginalCache.set(key, false);
    const exactMatched = typeof beRow?.exact_json === 'string' ? (JSON.parse(beRow.exact_json) as string[]) : [];
    for (const k of exactMatched) exactOriginalCache.set(k, true);

    for (const rec of revMapRecs) mappedByRecCache.set(rec, []);
    const revMaps = typeof beRow?.rev_map_json === 'string'
      ? (JSON.parse(beRow.rev_map_json) as { rec: string; mid: string; hd: string; hi: string }[])
      : [];
    for (const rm of revMaps) {
      const list = mappedByRecCache.get(rm.rec) ?? [];
      list.push({ message_id: rm.mid, holder_device_id: rm.hd, holder_instance_id: rm.hi });
      mappedByRecCache.set(rm.rec, list);
    }

    if (flags.hasPendingSources) {
      for (const mid of checkPendingMsgIds) pendingByMsgCache.set(mid, []);
      const pMsgs = typeof beRow?.pend_msg_json === 'string'
        ? (JSON.parse(beRow.pend_msg_json) as { mid: string; hd: string; hi: string; sid: string; rec: string; p: unknown }[])
        : [];
      for (const pendMsg of pMsgs) {
        const list = pendingByMsgCache.get(pendMsg.mid) ?? [];
        list.push({
          holder_device_id: pendMsg.hd,
          holder_instance_id: pendMsg.hi,
          source_id: pendMsg.sid,
          record_id: pendMsg.rec,
          payload_json: pendMsg.p,
        });
        pendingByMsgCache.set(pendMsg.mid, list);
      }
      for (const rec of checkPendingRecs) pendingByRecCache.set(rec, []);
      const pRecs = typeof beRow?.pend_rec_json === 'string'
        ? (JSON.parse(beRow.pend_rec_json) as { rec: string; mid: unknown; hd: string; hi: string }[])
        : [];
      for (const pr of pRecs) {
        const list = pendingByRecCache.get(pr.rec) ?? [];
        list.push({ message_id: pr.mid, holder_device_id: pr.hd, holder_instance_id: pr.hi });
        pendingByRecCache.set(pr.rec, list);
      }
    }

    return { mappedRows };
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
    ...(staticSnapshot && { roundSources }),
    canRead,
    canReadId,
    canReadAction,
    canReadSourceRef,
    hasMessage,
    prefetchMailVisibility,
    prefetchSourceBatch,
    hasPendingSources: () => ensureFlags().hasPendingSources,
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
