import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { inboxViews } from '@rawdesk/command-runtime/inbox-commands';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type {
  BlindReplyView, ConversationBlindReplyEntry, ConversationDelivery, ConversationEntry,
  ConversationMailState, ConversationMessageEntry, ConversationOwnerItem, ConversationOwnerItemEntry,
  ConversationRoundReplyEntry, ConversationSnapshot, ConversationUpdate, ExclusivePosition,
  FactPosition, Message, MessageAuthor, RecipientReceipt, RoleAddress, RoundChange, RoundReply,
  MessageAttachment, WorkspaceRef, WorldAddress,
} from '@rawdesk/contracts/base';
import type { MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import type { Correction, DeliveryLookup, DeliveryStatus, MessageDelivery, ProcessedMessage } from '@rawdesk/contracts/intervention';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { RoundRef } from '@rawdesk/contracts/round';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import { requestsWake, sameWorld } from '@rawdesk/conversations/members';
import { canReadBlindReply, isTrustedOwner, type ConversationViewer } from '@rawdesk/conversations/visibility';
import { correctionSource, queuedDelivery } from '@rawdesk/conversations/delivery';
import { watermark } from './world-db.js';
import {
  canReadMailSource, createSourceAccess, derivedOriginalsWatermark, readBlindReply, roleDelivery, rowToBlindReply, stored,
} from './source-visibility.js';

export { canReadMailSource, readBlindReply, readMailOriginal, roleDelivery } from './source-visibility.js';

const PAGE_SIZE = 100;
const SCAN_BATCH = 105;
const SUB_CHUNK_INIT = PAGE_SIZE + 4;
const CHAT_PENDING_CATEGORIES = new Set(['message', 'roundReply', 'blindReply', 'assignment', 'delivery', 'correction']);
const AGENT_ITEM_KINDS = new Set([
  'question', 'decision', 'material', 'approval', 'execution.formPending', 'execution.permissionPending',
]);

export interface ChatReadQuery {
  role: RoleAddress;
  conversationId?: string;
  cursor?: string;
  includeRoundActivity?: boolean;
  snapshotId?: string;
  filter?: Record<string, unknown>;
}

export interface ChatSubscribeQuery {
  role: RoleAddress;
  conversationId?: string;
  after: ExclusivePosition;
  includeRoundActivity?: boolean;
  includeTiming?: boolean;
}

export interface ChatSubscribeOptions {
  roundChanges?: Iterable<RoundChange>;
}

type CursorPayload = {
  v: 1;
  role: RoleAddress;
  conversationId?: string;
  includeRoundActivity?: boolean;
  viewer: { kind: MessageAuthor['kind']; subjectId: string; trustedOwner: boolean };
  watermark: number;
  before: FactPosition;
  category?: string;
  entryKey?: string;
};

type RoleEntryRow = {
  category: 'message' | 'roundReply' | 'blindReply' | 'ownerItem';
  entry_key: string;
  conversation_id: string | null;
  created_commit_sequence: number;
  created_ordinal: number;
  published_commit_sequence: number;
  published_ordinal: number;
  updated_commit_sequence: number;
  updated_ordinal: number;
};

function invalidArgument(location: 'params.cursor' | 'params.after'): Error {
  return Object.assign(new Error(location), { code: 'INVALID_ARGUMENT', location, retry: 'correctInput' });
}

export function validateChatExclusivePosition(after: ExclusivePosition): ExclusivePosition {
  if (after && typeof after === 'object' && Number.isSafeInteger(after.commitSequence) && after.commitSequence >= 0) {
    if (after.atCommitEnd === true && after.ordinal === undefined) {
      return { commitSequence: after.commitSequence, atCommitEnd: true };
    }
    if (after.atCommitEnd === undefined && typeof after.ordinal === 'number' &&
        Number.isSafeInteger(after.ordinal) && after.ordinal >= 0) {
      return { commitSequence: after.commitSequence, ordinal: after.ordinal };
    }
  }
  throw invalidArgument('params.after');
}

function compareFactPos(a: FactPosition, b: FactPosition): number {
  return a.commitSequence - b.commitSequence || a.ordinal - b.ordinal;
}

function inReadTx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
  try {
    return fn();
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(
  raw: string,
  role: RoleAddress,
  conversationId: string | undefined,
  includeRoundActivity: boolean | undefined,
  viewer: ConversationViewer,
  currentWatermark: number,
): CursorPayload {
  try {
    const json = Buffer.from(raw, 'base64url').toString('utf8');
    if (Buffer.from(json, 'utf8').toString('base64url') !== raw) throw new Error('non-canonical');
    const parsed = JSON.parse(json) as Partial<CursorPayload>;
    if (
      parsed.v !== 1 ||
      !isDeepStrictEqual(parsed.role, role) ||
      parsed.conversationId !== conversationId ||
      Boolean(parsed.includeRoundActivity) !== Boolean(includeRoundActivity) ||
      !parsed.viewer ||
      parsed.viewer.kind !== viewer.author.kind ||
      parsed.viewer.subjectId !== viewer.author.subjectId ||
      parsed.viewer.trustedOwner !== isTrustedOwner(viewer) ||
      typeof parsed.watermark !== 'number' || !Number.isSafeInteger(parsed.watermark) ||
      parsed.watermark < 0 || parsed.watermark > currentWatermark ||
      !parsed.before || typeof parsed.before !== 'object' ||
      !Number.isSafeInteger(parsed.before.commitSequence) || parsed.before.commitSequence < 0 ||
      !Number.isSafeInteger(parsed.before.ordinal) || parsed.before.ordinal < 0 ||
      typeof parsed.category !== 'string' ||
      typeof parsed.entryKey !== 'string'
    ) {
      throw new Error('mismatch');
    }
    return parsed as CursorPayload;
  } catch {
    throw invalidArgument('params.cursor');
  }
}

export function readWorldHeader(db: DatabaseSync, fallback: WorldAddress): {
  watermark: number;
  world: WorldAddress;
  connectionGeneration: number;
} {
  const row = db.prepare(`SELECT ws.commit_sequence, ws.device_id, ws.instance_id, ws.world_id,
      rw.value_json ->> '$.writerEpoch' AS epoch
    FROM world_state ws
    LEFT JOIN current_rows rw ON rw.domain='runtime.writer' AND rw.id='current'
    LIMIT 1`).get() as {
    commit_sequence?: unknown; device_id?: unknown; instance_id?: unknown; world_id?: unknown; epoch?: unknown;
  } | undefined;
  const epoch = Number(row?.epoch);
  return {
    watermark: Number(row?.commit_sequence ?? 0),
    world: row
      ? { deviceId: String(row.device_id), instanceId: String(row.instance_id), worldId: String(row.world_id) }
      : fallback,
    connectionGeneration: Number.isSafeInteger(epoch) && epoch >= 1 ? epoch : 1,
  };
}

function readWorldState(db: DatabaseSync, fallback: WorldAddress): WorldAddress {
  const row = db.prepare('SELECT device_id, instance_id, world_id FROM world_state LIMIT 1').get() as
    { device_id?: unknown; instance_id?: unknown; world_id?: unknown } | undefined;
  return row
    ? { deviceId: String(row.device_id), instanceId: String(row.instance_id), worldId: String(row.world_id) }
    : fallback;
}

function deliveryPosition(a: ConversationDelivery, b: ConversationDelivery): number {
  return compareFactPos(a.position, b.position) ||
    (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0) ||
    (a.recipient.roleId < b.recipient.roleId ? -1 : a.recipient.roleId > b.recipient.roleId ? 1 : 0);
}

function createEntryProjector(
  db: DatabaseSync,
  dbWorld: WorldAddress,
  viewer: ConversationViewer,
  frozenWatermark: number,
  liveWatermark: number,
  targetRoleId: string,
  scopedConversationId?: string,
) {
  const access = createSourceAccess(db, dbWorld, viewer, { staticSnapshot: true });
  const preloadedTx = new Map<string, { version: number; value: Record<string, unknown> } | null>();
  const rowStmt = db.prepare('SELECT version, value_json, commit_sequence FROM current_rows WHERE domain = ? AND id = ?');
  const batchStmt = db.prepare(`WITH
    in_flight_msgs AS (
      SELECT j.value AS mid
      FROM json_each($msgIds) j
      CROSS JOIN current_rows live ON live.domain = 'conversations.message' AND live.id = j.value
      WHERE NOT EXISTS (SELECT 1 FROM memory_message_completions mc WHERE mc.world_id = $world AND mc.message_id = j.value)
    ),
    rev_delivs AS (
      SELECT value_json ->> '$.mail.messageId' AS mid,
             value_json ->> '$.conversationId' AS cid,
             value_json ->> '$.replyId' AS rid
      FROM current_rows
      WHERE domain = 'conversations.revealDelivery'
    ),
    blind_rev_msgs AS (
      SELECT (j.value ->> '$[0]') AS bcid, (j.value ->> '$[1]') AS brid,
             mm.message_id AS mid, mm.recipients_json, mm.commit_sequence, mm.ordinal
      FROM json_each($blindPairs) j
      CROSS JOIN memory_message_map mm ON mm.reply_conversation_id = (j.value ->> '$[0]') AND mm.reply_id = (j.value ->> '$[1]')
      CROSS JOIN memory_entries me ON me.category = 'message' AND me.world_id = $world AND me.entry_key = mm.message_id
      WHERE me.published_commit_sequence <= $liveWatermark
    ),
    all_in_flight AS (
      SELECT mid, NULL AS bcid, NULL AS brid FROM in_flight_msgs
      UNION ALL
      SELECT br.mid, br.bcid, br.brid
      FROM blind_rev_msgs br
      CROSS JOIN current_rows live ON live.domain = 'conversations.message' AND live.id = br.mid
      WHERE NOT EXISTS (SELECT 1 FROM memory_message_completions mc WHERE mc.world_id = $world AND mc.message_id = br.mid)
    ),
    in_flight_delivs AS (
      SELECT af.mid, af.bcid, af.brid, d.commit_sequence, d.value_json,
             fo.commit_sequence AS fseq, fo.ordinal AS ford
      FROM all_in_flight af
      CROSS JOIN current_rows d ON d.domain = 'conversations.delivery' AND (d.value_json ->> '$.messageId') = af.mid
      LEFT JOIN memory_fact_ordinals fo ON fo.fact_domain = 'conversations.delivery' AND fo.fact_key = d.id
    ),
    all_pend_msgs AS (
      SELECT value AS id FROM json_each($msgIds)
      UNION ALL
      SELECT mid FROM blind_rev_msgs
    )
    SELECT
      (SELECT json_group_array(p.message_id)
       FROM all_pend_msgs ids
       CROSS JOIN memory_pending_sources p
       ON p.message_id = ids.id AND p.category IN ('message','assignment','delivery','correction')) AS pend_json,
      (SELECT json_group_array(json_object('mid', mm.message_id, 'val', omem.value_json,
         'thread', thread.value_json, 'ask', COALESCE(answer.value_json ->> '$.askStatus', CASE WHEN pending.id IS NOT NULL THEN 'pending' END)))
       FROM json_each($msgIds) j
       CROSS JOIN memory_message_map mm ON mm.message_id = j.value
       CROSS JOIN current_rows omem ON omem.domain = 'memory.original' AND omem.id = mm.record_id
       LEFT JOIN current_rows thread ON thread.domain='conversations.thread' AND thread.id=j.value
       LEFT JOIN current_rows answer ON answer.domain='conversations.askResult' AND answer.id=j.value
       LEFT JOIN current_rows pending ON pending.domain='conversations.pendingAsk' AND pending.id=j.value) AS msg_orig_json,
      (SELECT json_group_array(mc.message_id)
       FROM json_each($msgIds) j
       CROSS JOIN memory_message_completions mc ON mc.world_id = $world AND mc.message_id = j.value) AS comp_json,
      (SELECT json_group_array(json_object('mid', mid, 'seq', commit_sequence, 'val', value_json, 'fseq', fseq, 'ford', ford))
       FROM in_flight_delivs WHERE bcid IS NULL) AS msg_deliv_json,
      (SELECT json_group_array(json_object('mid', j.value, 'a', COALESCE(bo.author_json, bp.author_json), 'c', COALESCE(bo.collector_json, bp.collector_json)))
       FROM json_each($msgIds) j
       CROSS JOIN memory_message_map mm ON mm.message_id = j.value
       LEFT JOIN rev_delivs rd ON rd.mid = j.value
       LEFT JOIN memory_blind_originals bo ON bo.conversation_id = COALESCE(mm.reply_conversation_id, rd.cid) AND bo.reply_id = COALESCE(mm.reply_id, rd.rid)
       LEFT JOIN memory_pending_blind_replies bp ON bp.conversation_id = COALESCE(mm.reply_conversation_id, rd.cid) AND bp.reply_id = COALESCE(mm.reply_id, rd.rid)
       WHERE COALESCE(mm.reply_conversation_id, rd.cid) IS NOT NULL
         AND COALESCE(mm.reply_id, rd.rid) IS NOT NULL
         AND (bo.author_json IS NOT NULL OR bp.author_json IS NOT NULL)
         AND EXISTS (
           SELECT 1 FROM memory_entry_roles mer
           WHERE mer.world_id = $world AND mer.role_id = $targetRole
             AND mer.category = 'blindReply'
             AND mer.entry_key = json_array(COALESCE(mm.reply_conversation_id, rd.cid), COALESCE(mm.reply_id, rd.rid))
             AND mer.published_commit_sequence <= $frozenWatermark
             AND ($scopedConv IS NULL OR mer.conversation_id = $scopedConv)
         )) AS msg_suppressed_json,
      (SELECT json_group_array(json_object('key', j.value, 'rid', me.record_id, 'val', cr.value_json))
       FROM json_each($roundKeys) j
       CROSS JOIN memory_entries me ON me.category = 'roundReply' AND me.world_id = $world AND me.entry_key = j.value
       LEFT JOIN current_rows cr ON cr.domain = 'memory.original' AND cr.id = me.record_id) AS round_json,
      (SELECT json_group_array(json_object(
         'conversation_id', bo.conversation_id, 'reply_id', bo.reply_id, 'record_id', bo.record_id,
         'holder_device_id', bo.holder_device_id, 'holder_instance_id', bo.holder_instance_id,
         'world_id', bo.world_id, 'scope', bo.scope, 'scope_id', bo.scope_id, 'member_version', bo.member_version,
         'author_json', bo.author_json, 'collector_json', bo.collector_json, 'body', bo.body,
         'source_refs_json', bo.source_refs_json, 'command_id', bo.command_id, 'occurred_at_ms', bo.occurred_at_ms,
         'created_commit_sequence', bo.created_commit_sequence, 'published_commit_sequence', bo.published_commit_sequence
       ))
       FROM json_each($blindPairs) j
       CROSS JOIN memory_blind_originals bo ON bo.conversation_id = (j.value ->> '$[0]') AND bo.reply_id = (j.value ->> '$[1]')) AS blind_committed_json,
      (SELECT json_group_array(json_object(
         'conversation_id', bp.conversation_id, 'reply_id', bp.reply_id, 'record_id', bp.record_id,
         'holder_device_id', bp.holder_device_id, 'holder_instance_id', bp.holder_instance_id,
         'world_id', bp.world_id, 'scope', bp.scope, 'scope_id', bp.scope_id, 'member_version', bp.member_version,
         'author_json', bp.author_json, 'collector_json', bp.collector_json, 'body', bp.body,
         'source_refs_json', bp.source_refs_json, 'command_id', bp.command_id, 'occurred_at_ms', bp.occurred_at_ms,
         'created_commit_sequence', bp.created_commit_sequence, 'published_commit_sequence', 0
       ))
       FROM json_each($blindPairs) j
       CROSS JOIN memory_pending_blind_replies bp ON bp.conversation_id = (j.value ->> '$[0]') AND bp.reply_id = (j.value ->> '$[1]')) AS blind_pending_json,
      (SELECT json_group_array(json_object(
         'bcid', br.bcid, 'brid', br.brid, 'mid', br.mid,
         'comp', EXISTS(SELECT 1 FROM memory_message_completions mc WHERE mc.world_id=$world AND mc.message_id=br.mid),
         'cseq', br.commit_sequence, 'ord', br.ordinal, 'lval', lc2.value_json
       ))
       FROM blind_rev_msgs br
       LEFT JOIN current_rows lc2 ON lc2.domain='conversations.message' AND lc2.id=br.mid) AS blind_rev_json,
      (SELECT json_group_array(json_object('bcid', bcid, 'brid', brid, 'mid', mid, 'seq', commit_sequence, 'val', value_json, 'fseq', fseq, 'ford', ford))
       FROM in_flight_delivs WHERE bcid IS NOT NULL) AS blind_deliv_json,
      (SELECT json_group_array(json_object(
         'id', j.value, 'iv', oi.version, 'ival', oi.value_json, 'tval', ot.value_json, 'oval', oo.value_json,
         'mval', omem.value_json, 'mver', omem.version,
         'rmems', (SELECT json_group_array(json_object('id', rm.id, 'v', rm.version, 'val', rm.value_json))
                   FROM json_each(CASE WHEN json_type(oi.value_json, '$.responses') = 'array'
                                       THEN json_extract(oi.value_json, '$.responses') ELSE '[]' END) jr
                   CROSS JOIN current_rows rm ON rm.domain = 'memory.original' AND rm.id = (jr.value ->> '$.recordId')
                   WHERE (jr.value ->> '$.recordId') IS NOT NULL)
       ))
       FROM json_each($ownerIds) j
       CROSS JOIN current_rows oi ON oi.domain = 'owner-inbox.item' AND oi.id = j.value
       LEFT JOIN current_rows ot ON ot.domain = 'owner-inbox.time' AND ot.id = oi.id
       LEFT JOIN current_rows oo ON oo.domain = 'owner-inbox.origin' AND oo.id = oi.id
       LEFT JOIN current_rows omem ON omem.domain = 'memory.original' AND (oi.value_json ->> '$.recordId') IS NOT NULL AND omem.id = (oi.value_json ->> '$.recordId')) AS owner_json,
      (SELECT json_group_array(ow.id)
       FROM in_flight_delivs del
       CROSS JOIN current_rows ow ON ow.domain = 'organization.worker' AND ow.id = (del.value_json ->> '$.recipient.roleId')
       WHERE (ow.value_json ->> '$.archived') = 1) AS closed_workers_json`);

  const tx: Pick<TransactionReader, 'world' | 'readRow'> = {
    world: dbWorld,
    readRow(ref) {
      const key = `${ref.domain}\0${ref.id}`;
      if (preloadedTx.has(key)) return preloadedTx.get(key) ?? undefined;
      const r = rowStmt.get(ref.domain, ref.id) as { version?: unknown; value_json?: unknown } | undefined;
      return r && { version: Number(r.version), value: JSON.parse(String(r.value_json)) as Record<string, unknown> };
    },
  };
  const inbox = inboxViews(tx, [], viewer, (reader, source) =>
    reader === viewer ? access.canRead(source) : canReadMailSource(db, reader, source));
  const holder = { deviceId: dbWorld.deviceId, instanceId: dbWorld.instanceId };

  type DelivItem = { mid: string; seq: number; val: string; fseq: number | null; ford: number | null };
  function filterAndSortDeliveries(
    delivs: readonly DelivItem[] | undefined,
    recipients: readonly RoleAddress[],
    closedWorkers: Set<string>,
    expectedVersion?: number,
  ): ConversationDelivery[] {
    if (!recipients.length || !delivs?.length) return [];
    const allowed = new Set<string>();
    for (const r of recipients) {
      allowed.add(JSON.stringify([r.deviceId, r.instanceId, r.worldId, r.roleId]));
    }
    const items: ConversationDelivery[] = [];
    for (const d of delivs) {
      const val = JSON.parse(d.val) as RecipientReceipt;
      if (expectedVersion !== undefined && val.memberVersion !== expectedVersion) continue;
      if (!allowed.has(JSON.stringify([val.recipient.deviceId, val.recipient.instanceId, val.recipient.worldId, val.recipient.roleId]))) {
        continue;
      }
      if (val.status !== 'consumed' && sameWorld(val.recipient, dbWorld) && closedWorkers.has(val.recipient.roleId)) {
        continue;
      }
      items.push({
        messageId: val.messageId,
        recipient: val.recipient,
        memberVersion: val.memberVersion,
        status: val.status,
        commitSequence: val.commitSequence,
        position: { commitSequence: Number(d.fseq ?? d.seq), ordinal: Number(d.ford ?? 0) },
      });
    }
    return items.sort(deliveryPosition);
  }

  let didPrefetchSources = false;

  function projectBatch(rows: readonly RoleEntryRow[]): (ConversationEntry | undefined)[] {
    if (!rows.length) return [];
    const msgIds: string[] = [];
    const roundKeys: string[] = [];
    const blindPairs: [string, string][] = [];
    const ownerIds: string[] = [];
    for (const row of rows) {
      const k = String(row.entry_key);
      if (row.category === 'message') msgIds.push(k);
      else if (row.category === 'roundReply') roundKeys.push(k);
      else if (row.category === 'blindReply') blindPairs.push(JSON.parse(k) as [string, string]);
      else if (row.category === 'ownerItem') ownerIds.push(k);
    }

    const batchRow = batchStmt.get({
      $msgIds: JSON.stringify(msgIds),
      $roundKeys: JSON.stringify(roundKeys),
      $blindPairs: JSON.stringify(blindPairs),
      $ownerIds: JSON.stringify(ownerIds),
      $world: dbWorld.worldId,
      $targetRole: targetRoleId,
      $frozenWatermark: frozenWatermark,
      $liveWatermark: liveWatermark,
      $scopedConv: scopedConversationId ?? null,
    }) as Record<string, unknown>;

    const pendingMsgs = new Set<string>(typeof batchRow.pend_json === 'string' ? (JSON.parse(batchRow.pend_json) as string[]) : []);
    type MailSource = { mid: string; val: string; thread: string | null; ask: Message['askStatus'] | null };
    const sources: MailSource[] = typeof batchRow.msg_orig_json === 'string' ? JSON.parse(batchRow.msg_orig_json) : [];
    const msgOrigMap = new Map(sources.map(source => [source.mid, source]));
    const completedMsgs = new Set<string>(typeof batchRow.comp_json === 'string' ? (JSON.parse(batchRow.comp_json) as string[]) : []);

    const msgDelivMap = new Map<string, DelivItem[]>();
    for (const d of (typeof batchRow.msg_deliv_json === 'string'
      ? (JSON.parse(batchRow.msg_deliv_json) as DelivItem[]) : [])) {
      let arr = msgDelivMap.get(d.mid);
      if (!arr) { arr = []; msgDelivMap.set(d.mid, arr); }
      arr.push(d);
    }

    const suppressedMsgs = new Set<string>();
    for (const s of (typeof batchRow.msg_suppressed_json === 'string'
      ? (JSON.parse(batchRow.msg_suppressed_json) as { mid: string; a: string; c: string }[]) : [])) {
      if (canReadBlindReply(viewer, { author: JSON.parse(s.a), collector: JSON.parse(s.c) })) {
        suppressedMsgs.add(s.mid);
      }
    }

    const roundMap = new Map<string, { rid: string | null; val: string | null }>();
    for (const rr of (typeof batchRow.round_json === 'string'
      ? (JSON.parse(batchRow.round_json) as { key: string; rid: string | null; val: string | null }[]) : [])) {
      roundMap.set(rr.key, { rid: rr.rid, val: rr.val });
    }

    const blindViewMap = new Map<string, BlindReplyView>();
    const parseBlinds = (raw: unknown, isPending: boolean) => {
      if (typeof raw !== 'string') return;
      for (const b of JSON.parse(raw) as Record<string, unknown>[]) {
        const bk = JSON.stringify([b.conversation_id, b.reply_id]);
        if (blindViewMap.has(bk)) continue;
        const view = rowToBlindReply(b, -1, isPending);
        if (view && canReadBlindReply(viewer, { author: view.author, collector: view.collector })) {
          blindViewMap.set(bk, view);
        }
      }
    };
    parseBlinds(batchRow.blind_committed_json, false);
    parseBlinds(batchRow.blind_pending_json, true);

    const blindRevMap = new Map<string, {
      mid: string; comp: number; cseq: number; ord: number; lval: string | null;
    }[]>();
    const prefetchMsgs = [...msgIds];
    for (const r of (typeof batchRow.blind_rev_json === 'string'
      ? (JSON.parse(batchRow.blind_rev_json) as { bcid: string; brid: string; mid: string; comp: number; cseq: number; ord: number; lval: string | null }[]) : [])) {
      const bk = JSON.stringify([r.bcid, r.brid]);
      let arr = blindRevMap.get(bk);
      if (!arr) { arr = []; blindRevMap.set(bk, arr); }
      arr.push(r);
      prefetchMsgs.push(r.mid);
    }
    for (const arr of blindRevMap.values()) {
      arr.sort((a, b) => a.cseq - b.cseq || a.ord - b.ord || (a.mid < b.mid ? -1 : a.mid > b.mid ? 1 : 0));
    }

    const blindDelivMap = new Map<string, DelivItem[]>();
    for (const d of (typeof batchRow.blind_deliv_json === 'string'
      ? (JSON.parse(batchRow.blind_deliv_json) as (DelivItem & { bcid: string; brid: string })[]) : [])) {
      let arr = blindDelivMap.get(d.mid);
      if (!arr) { arr = []; blindDelivMap.set(d.mid, arr); }
      arr.push(d);
    }

    const closedWorkers = new Set<string>(typeof batchRow.closed_workers_json === 'string'
      ? (JSON.parse(batchRow.closed_workers_json) as string[]) : []);

    const ownerItemMap = new Map<string, InboxItem>();
    const sourceRefs: NonNullable<Parameters<typeof access.prefetchSourceBatch>[0]['sourceRefs']> & unknown[] = [];

    for (const rr of roundMap.values()) {
      if (rr.val && rr.rid) {
        try {
          const ev = JSON.parse(rr.val) as OriginalRecord & { round?: RoundRef };
          if (ev.round) {
            sourceRefs.push({
              holder: ev.holder ?? ev.round.role,
              sourceId: ev.sourceId,
              recordId: rr.rid,
            });
          }
        } catch { /* Handled during entry assembly. */ }
      }
    }

    for (const oi of (typeof batchRow.owner_json === 'string'
      ? (JSON.parse(batchRow.owner_json) as {
          id: string; iv: number; ival: string; tval: string | null; oval: string | null;
          mval: string | null; mver: number | null; rmems: string | null;
        }[]) : [])) {
      const item = JSON.parse(oi.ival) as InboxItem;
      ownerItemMap.set(oi.id, item);
      if (!AGENT_ITEM_KINDS.has(item.kind)) continue;
      preloadedTx.set(`owner-inbox.item\0${oi.id}`, { version: oi.iv, value: item as unknown as Record<string, unknown> });
      preloadedTx.set(`owner-inbox.time\0${oi.id}`, oi.tval ? { version: 1, value: JSON.parse(oi.tval) } : null);
      const originVal = oi.oval ? (JSON.parse(oi.oval) as Record<string, unknown>) : null;
      preloadedTx.set(`owner-inbox.origin\0${oi.id}`, originVal ? { version: 1, value: originVal } : null);
      const origVal = oi.mval ? (JSON.parse(oi.mval) as Record<string, unknown>) : null;
      if (item.recordId !== undefined) {
        preloadedTx.set(`memory.original\0${item.recordId}`, origVal ? { version: oi.mver ?? 1, value: origVal } : null);
      }
      const rmList = (typeof oi.rmems === 'string'
        ? JSON.parse(oi.rmems)
        : Array.isArray(oi.rmems) ? oi.rmems : []) as { id: string; v: number; val: string }[];
      for (const rm of rmList) {
        preloadedTx.set(`memory.original\0${rm.id}`, { version: rm.v, value: JSON.parse(rm.val) });
      }
      for (const resp of item.responses ?? []) {
        if (resp.recordId !== undefined && !preloadedTx.has(`memory.original\0${resp.recordId}`)) {
          preloadedTx.set(`memory.original\0${resp.recordId}`, null);
        }
      }
      const originHolder = (originVal as { holder?: { deviceId: string; instanceId: string } } | null)?.holder ?? holder;
      sourceRefs.push({ holder: originHolder, sourceId: item.sourceId });
      if (origVal && typeof origVal.sourceId === 'string' && origVal.holder && item.recordId !== undefined) {
        sourceRefs.push({
          holder: origVal.holder as { deviceId: string; instanceId: string },
          sourceId: origVal.sourceId,
          recordId: item.recordId,
        });
      }
      for (const resp of item.responses ?? []) {
        sourceRefs.push({ holder, sourceId: resp.mail.messageId });
        sourceRefs.push({ holder, sourceId: resp.causeId });
        if (resp.recordId !== undefined) {
          const rOrig = preloadedTx.get(`memory.original\0${resp.recordId}`)?.value as
            { holder?: { deviceId: string; instanceId: string }; sourceId?: string } | undefined;
          if (rOrig?.holder && typeof rOrig.sourceId === 'string') {
            sourceRefs.push({ holder: rOrig.holder, sourceId: rOrig.sourceId, recordId: resp.recordId });
          }
        }
      }
    }

    if (prefetchMsgs.length > 0 || sourceRefs.length > 0) didPrefetchSources = true;
    const { mappedRows } = prefetchMsgs.length > 0 || sourceRefs.length > 0
      ? access.prefetchSourceBatch({ messageIds: prefetchMsgs, sourceRefs })
      : { mappedRows: new Map<string, Record<string, unknown>>() };

    return rows.map((row): ConversationEntry | undefined => {
      const createdPosition: FactPosition = {
        commitSequence: Number(row.created_commit_sequence),
        ordinal: Number(row.created_ordinal),
      };
      const publishedPosition: FactPosition = {
        commitSequence: Number(row.published_commit_sequence),
        ordinal: Number(row.published_ordinal),
      };
      const position: FactPosition = {
        commitSequence: Number(row.updated_commit_sequence),
        ordinal: Number(row.updated_ordinal),
      };

      if (row.category === 'message') {
        const messageId = String(row.entry_key);
        if (pendingMsgs.has(messageId)) return undefined;
        const source = access.messageLink(messageId);
        if (!source) return undefined;
        const mapped = mappedRows.get(messageId) as {
          message_id: string; record_id: string; conversation_id: string; sender_json: string; recipients_json: string;
          mentions_json: string | null; group_id: string | null; relation_id: string | null; workspace_json: string | null;
          attachments_json: string | null; scope: 'world' | 'node'; scope_id: string | null; world_id: string; command_id: string;
          member_version: number; cause_kind: Message['causeKind'] | null; cause_id: string | null;
          reply_conversation_id: string | null; reply_id: string | null; commit_sequence: number;
        } | undefined;
        if (!mapped) return undefined;
        if (suppressedMsgs.has(messageId)) return undefined;
        const origRaw = msgOrigMap.get(messageId);
        if (!origRaw) return undefined;
        const orig = JSON.parse(origRaw.val) as OriginalRecord;
        const thread = origRaw.thread && JSON.parse(origRaw.thread);
        const value: Message = {
          threadId: messageId, ...thread,
          ...(origRaw.ask && { askStatus: origRaw.ask }),
          ...(orig.round && { round: orig.round }),
          messageId: String(mapped.message_id),
          conversationId: String(mapped.conversation_id),
          body: orig.body,
          recipients: JSON.parse(String(mapped.recipients_json)) as RoleAddress[],
          sender: JSON.parse(String(mapped.sender_json)) as MessageAuthor,
          memberVersion: Number(mapped.member_version),
          commandId: String(mapped.command_id),
          commitSequence: Number(mapped.commit_sequence),
          scope: mapped.scope,
          worldId: String(mapped.world_id),
          ...(mapped.scope_id !== null && { scopeId: String(mapped.scope_id) }),
          ...(mapped.cause_kind ? { causeKind: mapped.cause_kind } : {}),
          ...(mapped.cause_id !== null && { causeId: String(mapped.cause_id) }),
          ...(mapped.group_id !== null && { groupId: mapped.group_id }),
          ...(mapped.mentions_json !== null && { mentions: JSON.parse(mapped.mentions_json) as RoleAddress[] }),
          ...(mapped.relation_id !== null && { relationId: mapped.relation_id }),
          ...(mapped.workspace_json !== null && { workspace: JSON.parse(mapped.workspace_json) as WorkspaceRef }),
          ...(mapped.attachments_json !== null && { attachments: JSON.parse(mapped.attachments_json) as MessageAttachment[] }),
          ...(source.recordId && { recordId: source.recordId }),
        };
        const liveRow = access.row<Message>('conversations.message', messageId);
        const isProcessed = completedMsgs.has(messageId) || liveRow === undefined;
        const mailState: ConversationMailState = isProcessed ? 'processed' : 'inFlight';
        const deliveries = isProcessed ? [] : filterAndSortDeliveries(msgDelivMap.get(messageId), value.recipients, closedWorkers, value.memberVersion);

        const entry: ConversationMessageEntry = {
          kind: 'message',
          key: { world: dbWorld, messageId },
          createdPosition,
          publishedPosition,
          position,
          mailState,
          deliveries,
          value,
        };
        return entry as unknown as ConversationEntry;
      }

      if (row.category === 'roundReply') {
        const [attemptId, sourceId] = JSON.parse(String(row.entry_key)) as [string, string];
        const meta = roundMap.get(String(row.entry_key));
        if (!meta?.rid || !meta.val) return undefined;
        const ev = JSON.parse(meta.val) as (OriginalRecord & { round?: RoundRef });
        if (!ev || !ev.round) return undefined;
        if (!access.canRead({
          holder: ev.holder ?? ev.round.role,
          sourceId: ev.sourceId ?? sourceId,
          recordId: meta.rid,
        })) {
          return undefined;
        }
        const value: RoundReply = {
          round: ev.round,
          sourceId: ev.sourceId ?? sourceId,
          conversationId: String(ev.conversationId ?? row.conversation_id ?? ('owner/' + ev.round.role.roleId)),
          body: ev.body,
          commitSequence: Number(row.created_commit_sequence),
        };
        const entry: ConversationRoundReplyEntry = {
          kind: 'roundReply',
          key: { world: dbWorld, attemptId, sourceId },
          createdPosition,
          publishedPosition,
          position,
          value,
        };
        return entry as unknown as ConversationEntry;
      }

      if (row.category === 'blindReply') {
        const [convId, replyId] = JSON.parse(String(row.entry_key)) as [string, string];
        const bk = JSON.stringify([convId, replyId]);
        const reply = blindViewMap.get(bk);
        if (!reply) return undefined;

        let inFlightCount = 0;
        let processedCount = 0;
        const allDeliveries: ConversationDelivery[] = [];
        for (const rev of blindRevMap.get(bk) ?? []) {
          if (pendingMsgs.has(rev.mid) || !access.messageLink(rev.mid)) continue;
          if (rev.comp || !rev.lval) {
            processedCount++;
            continue;
          }
          inFlightCount++;
          const liveMsg = JSON.parse(rev.lval) as Message;
          allDeliveries.push(...filterAndSortDeliveries(blindDelivMap.get(rev.mid), liveMsg.recipients, closedWorkers, liveMsg.memberVersion));
        }

        const mailState: ConversationMailState | undefined =
          inFlightCount > 0 ? 'inFlight' : processedCount > 0 ? 'processed' : undefined;
        if (mailState === 'inFlight') allDeliveries.sort(deliveryPosition);

        const entry: ConversationBlindReplyEntry = {
          kind: 'blindReply',
          key: { world: dbWorld, conversationId: convId, replyId },
          createdPosition,
          publishedPosition,
          position,
          ...(mailState !== undefined && {
            mailState,
            deliveries: mailState === 'processed' ? [] : allDeliveries,
          }),
          value: reply as BlindReplyView,
        };
        return entry as unknown as ConversationEntry;
      }

      if (row.category === 'ownerItem') {
        const item = ownerItemMap.get(String(row.entry_key));
        const projected = item && inbox.card(item);
        if (!projected) return undefined;
        const entry: ConversationOwnerItemEntry = {
          kind: 'ownerItem',
          key: { world: dbWorld, itemId: String(row.entry_key) },
          createdPosition,
          publishedPosition,
          position,
          value: projected as unknown as ConversationOwnerItem,
        };
        return entry as unknown as ConversationEntry;
      }

      return undefined;
    });
  }

  return { projectBatch, hasPendingSources: () => didPrefetchSources && access.hasPendingSources(), canSkipWatermarkCheck: () => didPrefetchSources };
}

function pendingFilterForChat(roleId: string, conversationId?: string) {
  return (row: { category: string; conversation_id: string | null }) => {
    if (!CHAT_PENDING_CATEGORIES.has(row.category)) return false;
    if (conversationId === undefined) return true;
    const effectiveConv = row.conversation_id ?? (row.category === 'roundReply' ? 'owner/' + roleId : null);
    return effectiveConv === conversationId;
  };
}

export function mailWakesRole(db: DatabaseSync, role: RoleAddress, mail: Message) {
  if (sameWorld(readWorldState(db, role), role) &&
      stored<{ archived?: boolean }>(db, 'organization.worker', role.roleId)?.archived === true) return false;
  if (!roleDelivery(db, role, mail) || stored(db, 'execution.mailSource', mail.messageId)) return false;
  const ref = membershipVersionRef(mail.conversationId, mail.memberVersion);
  const snapshot = stored<MembershipSnapshot>(db, ref.domain, ref.id);
  return requestsWake(mail, role, snapshot);
}

export function readTimelineMailbox(db: DatabaseSync, viewer: ConversationViewer, role: RoleAddress, from: number, before?: number) {
  const { world, watermark, connectionGeneration } = readWorldHeader(db, role);
  if (!sameWorld(world, role) || !sameWorld(world, viewer.author) || !isTrustedOwner(viewer)) throw new Error('ACCESS_DENIED');
  const projector = createEntryProjector(db, world, viewer, watermark, watermark, role.roleId);
  const rows = db.prepare(`SELECT entries.*, input.value_json AS reading,
      CASE WHEN input.value_json ->> '$.readMode'='insert' THEN input.commit_sequence ELSE created_commit_sequence END AS shown
    FROM memory_entry_roles entries LEFT JOIN current_rows input ON category='message'
      AND input.domain='conversations.readInput' AND input.id=json_array(entry_key,role_id)
    WHERE world_id=? AND role_id=? AND category IN ('message','ownerItem','blindReply')
      AND published_commit_sequence<=? AND shown>=? AND shown<?
    ORDER BY shown,created_ordinal,category,entry_key`)
    .all(world.worldId, role.roleId, watermark, from, before ?? watermark + 1) as unknown as (RoleEntryRow & { reading: string | null })[];
  const inputs = new Map<string, Pick<RecipientReceipt, 'readMode' | 'readRound' | 'commitSequence'>>();
  for (const row of rows) if (row.reading) inputs.set(row.entry_key, JSON.parse(row.reading));
  const entries: (ConversationMessageEntry | ConversationOwnerItemEntry | ConversationBlindReplyEntry)[] = [];
  for (let offset = 0; offset < rows.length; offset += SCAN_BATCH) {
    for (const entry of projector.projectBatch(rows.slice(offset, offset + SCAN_BATCH))) {
      if (entry) entries.push(entry as typeof entries[number]);
    }
  }
  return { entries, connectionGeneration, inputs };
}

/**
 * Reads up to 100 visible entries for a role mailbox or conversation page from `memory_entry_roles`,
 * projecting current `mailState` / in-flight `deliveries` and optional `collectionThrough` gap watermark.
 */
export function readGroupMailbox(
  db: DatabaseSync,
  viewer: ConversationViewer,
  lookup: ChatReadQuery,
): ConversationSnapshot {
  const { role, conversationId, cursor, includeRoundActivity } = lookup;
  return inReadTx(db, () => {
    const { watermark: W, world: dbWorld, connectionGeneration } = readWorldHeader(db, role);
    const snapshotId = lookup.snapshotId ?? randomUUID();
    const filter = lookup.filter ?? {
      ...(conversationId !== undefined && { conversationId }),
      ...(cursor !== undefined && { cursor }),
      ...(includeRoundActivity !== undefined && { includeRoundActivity }),
    };

    const parsedCursor = cursor === undefined
      ? undefined
      : decodeCursor(cursor, role, conversationId, includeRoundActivity, viewer, W);
    const pageW = parsedCursor ? parsedCursor.watermark : W;

    if (!sameWorld(dbWorld, role) || !sameWorld(viewer.author, role)) {
      return {
        entries: [],
        position: { snapshotId, target: role, filter, watermark: pageW, connectionGeneration, complete: true },
        resumeAfter: { commitSequence: pageW, atCommitEnd: true },
      };
    }

    const projector = createEntryProjector(db, dbWorld, viewer, pageW, W, role.roleId, conversationId);
    const convClause = conversationId === undefined ? '' : 'AND conversation_id = $conv ';
    const firstBatchStmt = db.prepare(`SELECT category, entry_key, conversation_id,
        created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
        updated_commit_sequence, updated_ordinal
      FROM memory_entry_roles
      WHERE world_id = $world AND role_id = $role ${convClause}
        AND published_commit_sequence <= $pageW
      ORDER BY created_commit_sequence DESC, created_ordinal DESC, category DESC, entry_key DESC
      LIMIT $limit`);
    const cursorBatchStmt = db.prepare(`SELECT category, entry_key, conversation_id,
        created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
        updated_commit_sequence, updated_ordinal
      FROM memory_entry_roles
      WHERE world_id = $world AND role_id = $role ${convClause}
        AND published_commit_sequence <= $pageW
        AND (created_commit_sequence, created_ordinal, category, entry_key) < ($bSeq, $bOrd, $bCat, $bKey)
      ORDER BY created_commit_sequence DESC, created_ordinal DESC, category DESC, entry_key DESC
      LIMIT $limit`);

    const entriesDesc: ConversationEntry[] = [];
    let scanCursor: { seq: number; ord: number; cat: string; key: string } | undefined = parsedCursor
      ? { seq: parsedCursor.before.commitSequence, ord: parsedCursor.before.ordinal, cat: parsedCursor.category!, key: parsedCursor.entryKey! }
      : undefined;
    let scanMeta: { seq: number; ord: number; cat: string; key: string } | undefined;
    let moreCandidates = true;
    let hasMoreVisible = false;
    let batchPreloaded = false;

    while (moreCandidates) {
      const batch = (scanCursor
        ? cursorBatchStmt.all({
            $world: dbWorld.worldId,
            $role: role.roleId,
            ...(conversationId !== undefined && { $conv: conversationId }),
            $pageW: pageW,
            $bSeq: scanCursor.seq,
            $bOrd: scanCursor.ord,
            $bCat: scanCursor.cat,
            $bKey: scanCursor.key,
            $limit: SCAN_BATCH,
          })
        : firstBatchStmt.all({
            $world: dbWorld.worldId,
            $role: role.roleId,
            ...(conversationId !== undefined && { $conv: conversationId }),
            $pageW: pageW,
            $limit: SCAN_BATCH,
          })) as unknown as RoleEntryRow[];
      if (batch.length < SCAN_BATCH) moreCandidates = false;
      if (batch.length > 0) batchPreloaded = true;
      const projectedList = projector.projectBatch(batch);
      for (let i = 0; i < batch.length; i++) {
        const row = batch[i]!;
        scanCursor = {
          seq: Number(row.created_commit_sequence),
          ord: Number(row.created_ordinal),
          cat: String(row.category),
          key: String(row.entry_key),
        };
        const projected = projectedList[i];
        if (!projected) continue;
        if (entriesDesc.length < PAGE_SIZE) {
          entriesDesc.push(projected);
          scanMeta = scanCursor;
        } else {
          hasMoreVisible = true;
          break;
        }
      }
      if (hasMoreVisible) break;
    }

    const nextCursor = hasMoreVisible && entriesDesc.length === PAGE_SIZE && scanMeta
      ? encodeCursor({
          v: 1,
          role,
          ...(conversationId !== undefined && { conversationId }),
          ...(includeRoundActivity !== undefined && { includeRoundActivity }),
          viewer: {
            kind: viewer.author.kind,
            subjectId: viewer.author.subjectId,
            trustedOwner: isTrustedOwner(viewer),
          },
          watermark: pageW,
          before: entriesDesc[entriesDesc.length - 1]!.createdPosition,
          category: scanMeta.cat,
          entryKey: scanMeta.key,
        })
      : undefined;

    entriesDesc.reverse();

    const collection = batchPreloaded && projector.canSkipWatermarkCheck() && !projector.hasPendingSources()
      ? pageW
      : derivedOriginalsWatermark(db, pageW, {
          viewer,
          roleId: role.roleId,
          filterPending: pendingFilterForChat(role.roleId, conversationId),
        });

    return {
      entries: entriesDesc,
      position: {
        snapshotId,
        target: role,
        filter,
        watermark: pageW,
        connectionGeneration,
        complete: nextCursor === undefined,
        ...(nextCursor !== undefined && { nextCursor }),
      },
      resumeAfter: { commitSequence: pageW, atCommitEnd: true },
      ...(collection < pageW && { collectionThrough: collection }),
    };
  });
}

/**
 * Reads bounded incremental chat entry updates (and interleaved `roundChanges`) strictly after
 * an exclusive `(commitSequence, ordinal | atCommitEnd)` position up to the read snapshot watermark.
 */
export function subscribeGroupMailbox(
  db: DatabaseSync,
  viewer: ConversationViewer,
  lookup: ChatSubscribeQuery,
  options: ChatSubscribeOptions = {},
): ConversationUpdate {
  const after = validateChatExclusivePosition(lookup.after);
  const { role, conversationId } = lookup;
  return inReadTx(db, () => {
    const { watermark: W, world: dbWorld } = readWorldHeader(db, role);
    if (after.commitSequence > W) {
      return { entries: [], from: after, through: after, caughtUp: true };
    }
    if (!sameWorld(dbWorld, role) || !sameWorld(viewer.author, role)) {
      return { entries: [], from: after, through: { commitSequence: W, atCommitEnd: true }, caughtUp: true };
    }

    const projector = createEntryProjector(db, dbWorld, viewer, W, W, role.roleId, conversationId);
    const convClause = conversationId === undefined ? '' : 'AND conversation_id = ? ';
    const afterClause = after.atCommitEnd === true
      ? 'updated_commit_sequence > ?'
      : '(updated_commit_sequence, updated_ordinal) > (?, ?)';
    const params: (string | number)[] = [
      dbWorld.worldId,
      role.roleId,
      ...(conversationId !== undefined ? [conversationId] : []),
      ...(after.atCommitEnd === true
        ? [after.commitSequence, W]
        : [after.commitSequence, after.ordinal!, W]),
    ];

    const entryStmt = db.prepare(`SELECT category, entry_key, conversation_id,
        created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
        updated_commit_sequence, updated_ordinal
      FROM memory_entry_roles
      WHERE world_id = ? AND role_id = ? ${convClause}
        AND ${afterClause} AND updated_commit_sequence <= ?
      ORDER BY updated_commit_sequence ASC, updated_ordinal ASC, category ASC, entry_key ASC`);

    let entryIter: Iterator<RoleEntryRow> | undefined;
    let roundIter: Iterator<RoundChange> | undefined;
    let entryIterDone = false;
    let batchPreloaded = false;
    try {
      entryIter = (entryStmt.iterate(...params) as Iterable<RoleEntryRow>)[Symbol.iterator]();
      roundIter = options.roundChanges?.[Symbol.iterator]();

      const pullBatchFromIter = (maxRows: number): RoleEntryRow[] => {
        const out: RoleEntryRow[] = [];
        while (out.length < maxRows && !entryIterDone) {
          const step = entryIter!.next();
          if (step.done) {
            entryIterDone = true;
            break;
          }
          out.push(step.value);
        }
        return out;
      };
      const buffer: ConversationEntry[] = [];
      let bufIdx = 0;
      let chunkIndex = 0;
      let takenCount = 0;
      const pullEntry = (): ConversationEntry | undefined => {
        while (bufIdx >= buffer.length) {
          if (entryIterDone) return undefined;
          buffer.length = 0;
          bufIdx = 0;
          const remaining = PAGE_SIZE + 4 - takenCount;
          const maxRows = chunkIndex === 0 ? SUB_CHUNK_INIT : Math.min(32, Math.max(4, remaining));
          chunkIndex++;
          const raw = pullBatchFromIter(maxRows);
          if (raw.length === 0) break;
          batchPreloaded = true;
          for (const projected of projector.projectBatch(raw)) {
            if (projected) buffer.push(projected);
          }
        }
        return bufIdx < buffer.length ? buffer[bufIdx++] : undefined;
      };
      const pullRound = (): RoundChange | undefined => {
        if (!roundIter) return undefined;
        const next = roundIter.next();
        return next.done ? undefined : next.value;
      };

      type StreamItem =
        | { kind: 'entry'; entry: ConversationEntry; position: FactPosition }
        | { kind: 'round'; change: RoundChange; position: FactPosition };

      const taken: StreamItem[] = [];
      let nextEv = pullEntry();
      let nextRc = pullRound();
      let deferred = false;

      while (nextEv !== undefined || nextRc !== undefined) {
        if (taken.length >= PAGE_SIZE) {
          deferred = true;
          break;
        }
        const minPos = nextRc === undefined || (
          nextEv !== undefined && compareFactPos(nextEv.position, nextRc.position) <= 0
        )
          ? nextEv!.position
          : nextRc!.position;
        const group: StreamItem[] = [];
        while (nextEv !== undefined && compareFactPos(nextEv.position, minPos) === 0) {
          group.push({ kind: 'entry', entry: nextEv, position: nextEv.position });
          takenCount = taken.length + group.length;
          nextEv = pullEntry();
        }
        while (nextRc !== undefined && compareFactPos(nextRc.position, minPos) === 0) {
          group.push({ kind: 'round', change: nextRc, position: nextRc.position });
          nextRc = pullRound();
        }
        if (taken.length > 0 && taken.length + group.length > PAGE_SIZE) {
          // Never split co-ordinal items across batches; rewind to previous position.
          deferred = true;
          break;
        }
        taken.push(...group);
        takenCount = taken.length;
      }

      const caughtUp = !deferred && nextEv === undefined && nextRc === undefined;
      const entries: ConversationEntry[] = [];
      const roundByAttempt = new Map<string, RoundChange>();
      for (const item of taken) {
        if (item.kind === 'entry') entries.push(item.entry);
        else {
          roundByAttempt.delete(item.change.attemptId);
          roundByAttempt.set(item.change.attemptId, item.change);
        }
      }
      const roundChanges = [...roundByAttempt.values()];
      const through: ExclusivePosition = caughtUp
        ? { commitSequence: W, atCommitEnd: true }
        : taken.at(-1)!.position;

      const collection = batchPreloaded && projector.canSkipWatermarkCheck() && !projector.hasPendingSources()
        ? W
        : derivedOriginalsWatermark(db, W, {
            viewer,
            roleId: role.roleId,
            filterPending: pendingFilterForChat(role.roleId, conversationId),
          });

      return {
        entries,
        from: after,
        through,
        caughtUp,
        ...(collection < W && { collectionThrough: collection }),
        ...(roundChanges.length > 0 && { roundChanges }),
      };
    } finally {
      entryIter?.return?.();
      roundIter?.return?.();
    }
  });
}

function deliveryStatusPosition(db: DatabaseSync, target: WorldAddress, filter: Record<string, unknown>) {
  return { target, filter, connectionGeneration: 1, complete: true, watermark: watermark(db), snapshotId: randomUUID() };
}

type Closed<T> = { entry: T; sender: MessageAuthor };

/**
 * Letters to the role whose live rows are gone. A processed letter is answered once from its completion
 * marker and message map. A correction is rebuilt from its original and corrects relation.
 */
export function closedDeliveries(db: DatabaseSync, role: RoleAddress, lookup: DeliveryLookup) {
  const column = lookup.commandId === undefined ? 'conversation_id' : 'command_id';
  const key = lookup.commandId ?? lookup.conversationId!;
  const processed: Closed<ProcessedMessage>[] = [];
  const completed = db.prepare(`SELECT mm.message_id, mm.conversation_id, mm.sender_json, mm.recipients_json,
      mc.commit_sequence, mc.ordinal
    FROM memory_message_map mm JOIN memory_message_completions mc ON mc.world_id=? AND mc.message_id=mm.message_id
    WHERE mm.${column}=? ORDER BY mc.commit_sequence, mc.ordinal, mm.message_id`);
  for (const row of completed.iterate(role.worldId, key)) {
    const recipients = JSON.parse(String(row.recipients_json)) as RoleAddress[];
    const sender = JSON.parse(String(row.sender_json)) as MessageAuthor;
    const sent = sender.kind === 'role' && sender.subjectId === role.roleId && sameWorld(sender, role);
    if (!sent && !recipients.some(recipient => isDeepStrictEqual(recipient, role))) continue;
    processed.push({ sender, entry: {
      messageId: String(row.message_id), conversationId: String(row.conversation_id),
      completedPosition: { commitSequence: Number(row.commit_sequence), ordinal: Number(row.ordinal) } } });
  }
  const corrections: Closed<Correction>[] = [];
  const corrected = db.prepare(`SELECT mm.message_id, mm.record_id, mm.conversation_id, mm.sender_json FROM memory_message_map mm
    WHERE mm.${column}=? AND mm.cause_kind='correction' AND mm.role_id=?
      AND NOT EXISTS (SELECT 1 FROM current_rows m WHERE m.domain='conversations.message' AND m.id=mm.message_id)
    ORDER BY mm.commit_sequence, mm.ordinal, mm.message_id`).all(key, role.roleId);
  if (!corrected.length) return { processed, corrections };
  const byKey = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = { readRow({ domain, id }: { domain: string; id: string }) {
    const row = byKey.get(domain, id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
  } };
  const corrects = db.prepare(`SELECT json_extract(value_json, '$.toRecordId') AS target FROM current_rows
    WHERE domain='memory.relation' AND json_extract(value_json, '$.fromRecordId')=? AND json_extract(value_json, '$.kind')='corrects'`);
  for (const row of corrected) {
    const record = reader.readRow({ domain: 'memory.original', id: String(row.record_id) })?.value as OriginalRecord | undefined;
    const target = corrects.get(String(row.record_id))?.target;
    if (record?.kind !== 'correction' || !isDeepStrictEqual(record.role, role) || record.causeId === undefined ||
        typeof target !== 'string') continue;
    const originalAction = correctionSource(reader, record.causeId, target);
    if (!originalAction) continue;
    corrections.push({ sender: JSON.parse(String(row.sender_json)) as MessageAuthor, entry: {
      message: { messageId: String(row.message_id), conversationId: String(row.conversation_id), role },
      commandId: record.commandId, originalAction } });
  }
  return { processed, corrections };
}

export function readGroupDeliveryStatus(db: DatabaseSync, viewer: ConversationViewer, role: RoleAddress, lookup: DeliveryLookup): DeliveryStatus {
  const messages: MessageDelivery[] = [];
  const processed: ProcessedMessage[] = [];
  const corrections: Correction[] = [];
  if (sameWorld(viewer.author, role)) {
    const dbWorld = readWorldState(db, role);
    const access = createSourceAccess(db, dbWorld, viewer);
    const closedWorker = sameWorld(dbWorld, role) &&
      stored<{ archived?: boolean }>(db, 'organization.worker', role.roleId)?.archived === true;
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
      if (!isDeepStrictEqual(delivery.recipient, role) || delivery.memberVersion !== mail.memberVersion ||
          !access.mailIsVisible(mail.messageId) ||
          !canReadMailSource(db, viewer, { holder: mail.sender, sourceId: mail.messageId })) continue;
      if (row.evidence) {
        const evidence = JSON.parse(String(row.evidence)) as MessageDelivery;
        if (!closedWorker || evidence.state === 'consumed') messages.push(evidence);
      } else if (!closedWorker && delivery.status !== 'consumed' && (row.dispatch_id == null || row.offered_to === role.roleId)) {
        const evidence = queuedDelivery(mail, role);
        messages.push(mailWakesRole(db, role, mail) ? evidence : { ...evidence, state: 'nextRound' });
      }
      if (row.correction) {
        const correction = JSON.parse(String(row.correction)) as Correction;
        if (isDeepStrictEqual(correction.message.role, role) &&
            canReadMailSource(db, viewer, correction.originalAction)) {
          corrections.push(correction);
        }
      }
    }
    const closed = closedDeliveries(db, role, lookup);
    const visible = ({ entry, sender }: Closed<{ messageId: string }>) => access.mailIsVisible(entry.messageId) &&
      canReadMailSource(db, viewer, { holder: sender, sourceId: entry.messageId });
    for (const item of closed.processed) if (visible(item)) processed.push(item.entry);
    for (const { entry, sender } of closed.corrections) {
      if (visible({ entry: entry.message, sender }) && canReadMailSource(db, viewer, entry.originalAction)) corrections.push(entry);
    }
  }
  return { messages, processed, corrections, position: deliveryStatusPosition(db, role, lookup) };
}
