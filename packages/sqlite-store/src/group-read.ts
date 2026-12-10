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
import { isTrustedOwner, type ConversationViewer } from '@rawdesk/conversations/visibility';
import { correctionSource, queuedDelivery } from '@rawdesk/conversations/delivery';
import { watermark } from './world-db.js';
import {
  canReadMailSource, createSourceAccess, derivedOriginalsWatermark, readBlindReply, roleDelivery, stored,
} from './source-visibility.js';

export { canReadMailSource, readBlindReply, readMailOriginal, roleDelivery } from './source-visibility.js';

const PAGE_SIZE = 100;
const SCAN_BATCH = 128;
const CHAT_PENDING_CATEGORIES = new Set(['message', 'roundReply', 'blindReply', 'assignment', 'delivery', 'correction']);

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

function readWorldState(db: DatabaseSync, fallback: WorldAddress): WorldAddress {
  const row = db.prepare('SELECT device_id, instance_id, world_id FROM world_state LIMIT 1').get() as
    { device_id?: unknown; instance_id?: unknown; world_id?: unknown } | undefined;
  return row
    ? { deviceId: String(row.device_id), instanceId: String(row.instance_id), worldId: String(row.world_id) }
    : fallback;
}

function readConnectionGeneration(db: DatabaseSync): number {
  const row = db.prepare("SELECT value_json ->> '$.writerEpoch' AS epoch FROM current_rows WHERE domain='runtime.writer' AND id='current'").get() as
    { epoch?: unknown } | undefined;
  const n = Number(row?.epoch);
  return Number.isSafeInteger(n) && n >= 1 ? n : 1;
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
  const access = createSourceAccess(db, dbWorld, viewer);
  const rowStmt = db.prepare('SELECT version, value_json, commit_sequence FROM current_rows WHERE domain = ? AND id = ?');
  const hasBlindInRoleStmt = db.prepare(`SELECT 1 FROM memory_entry_roles
    WHERE world_id = ? AND role_id = ? AND category = 'blindReply' AND entry_key = ?
      AND published_commit_sequence <= ?${scopedConversationId === undefined ? '' : ' AND conversation_id = ?'}`);
  const mapStmt = db.prepare(`SELECT message_id, record_id, conversation_id, sender_json, recipients_json,
      mentions_json, group_id, relation_id, workspace_json, attachments_json,
      scope, scope_id, world_id, command_id, member_version, cause_kind, cause_id,
      reply_conversation_id, reply_id, commit_sequence, ordinal
    FROM memory_message_map WHERE message_id = ?`);
  const revealsByReplyStmt = db.prepare(`SELECT mm.message_id, mm.recipients_json
    FROM memory_message_map mm
    CROSS JOIN memory_entries me ON me.category = 'message' AND me.world_id = ? AND me.entry_key = mm.message_id
    WHERE mm.reply_conversation_id = ? AND mm.reply_id = ? AND me.published_commit_sequence <= ?
    ORDER BY mm.commit_sequence ASC, mm.ordinal ASC, mm.message_id ASC`);
  const revealByMsgStmt = db.prepare(`SELECT value_json ->> '$.conversationId' AS conv_id, value_json ->> '$.replyId' AS reply_id
    FROM current_rows WHERE domain = 'conversations.revealDelivery' AND value_json ->> '$.mail.messageId' = ? LIMIT 1`);
  const completionStmt = db.prepare(`SELECT commit_sequence, ordinal FROM memory_message_completions
    WHERE world_id = ? AND message_id = ?`);
  const deliveriesForMsgStmt = db.prepare(`SELECT d.id, d.commit_sequence, d.value_json,
      fo.commit_sequence AS fact_seq, fo.ordinal AS fact_ord
    FROM current_rows d
    LEFT JOIN memory_fact_ordinals fo ON fo.fact_domain = 'conversations.delivery' AND fo.fact_key = d.id
    WHERE d.domain = 'conversations.delivery' AND (d.value_json ->> '$.messageId') = ?`);
  const entryRecordStmt = db.prepare('SELECT record_id FROM memory_entries WHERE category = ? AND world_id = ? AND entry_key = ?');
  const pendingMsgStmt = db.prepare(`SELECT 1 FROM memory_pending_sources
    WHERE message_id = ? AND category IN ('message','assignment','delivery','correction') LIMIT 1`);

  const tx: Pick<TransactionReader, 'world' | 'readRow'> = {
    world: dbWorld,
    readRow(ref) {
      const r = rowStmt.get(ref.domain, ref.id) as { version?: unknown; value_json?: unknown } | undefined;
      return r && { version: Number(r.version), value: JSON.parse(String(r.value_json)) as Record<string, unknown> };
    },
  };
  const inbox = inboxViews(tx, [], viewer, (reader, source) => canReadMailSource(db, reader, source));

  const closedWorkerCache = new Map<string, boolean>();
  function isClosedWorker(role: RoleAddress): boolean {
    if (!sameWorld(role, dbWorld)) return false;
    const cached = closedWorkerCache.get(role.roleId);
    if (cached !== undefined) return cached;
    const row = rowStmt.get('organization.worker', role.roleId) as { value_json?: unknown } | undefined;
    const closed = typeof row?.value_json === 'string' &&
      (JSON.parse(row.value_json) as { archived?: unknown }).archived === true;
    closedWorkerCache.set(role.roleId, closed);
    return closed;
  }

  function readDeliveries(messageId: string, recipients: readonly RoleAddress[], expectedVersion?: number): ConversationDelivery[] {
    if (!recipients.length) return [];
    const allowed = new Set<string>();
    for (const r of recipients) {
      allowed.add(JSON.stringify([r.deviceId, r.instanceId, r.worldId, r.roleId]));
    }
    const items: ConversationDelivery[] = [];
    for (const r of deliveriesForMsgStmt.iterate(messageId) as Iterable<{
      id: string; commit_sequence: number; value_json: string; fact_seq: number | null; fact_ord: number | null;
    }>) {
      const val = JSON.parse(String(r.value_json)) as RecipientReceipt;
      if (expectedVersion !== undefined && val.memberVersion !== expectedVersion) continue;
      if (!allowed.has(JSON.stringify([
        val.recipient.deviceId, val.recipient.instanceId, val.recipient.worldId, val.recipient.roleId,
      ]))) {
        continue;
      }
      if (val.status !== 'consumed' && isClosedWorker(val.recipient)) continue;
      items.push({
        messageId: val.messageId,
        recipient: val.recipient,
        memberVersion: val.memberVersion,
        status: val.status,
        commitSequence: val.commitSequence,
        position: {
          commitSequence: Number(r.fact_seq ?? r.commit_sequence),
          ordinal: Number(r.fact_ord ?? 0),
        },
      });
    }
    return items.sort(deliveryPosition);
  }

  function readMessageCompletion(messageId: string): FactPosition | undefined {
    const row = completionStmt.get(dbWorld.worldId, messageId) as { commit_sequence: number; ordinal: number } | undefined;
    if (!row) return undefined;
    return { commitSequence: Number(row.commit_sequence), ordinal: Number(row.ordinal) };
  }

  return function projectEntry(row: RoleEntryRow): ConversationEntry | undefined {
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
      if (pendingMsgStmt.get(messageId)) return undefined;
      const source = access.messageLink(messageId);
      if (!source) return undefined;

      const mapped = mapStmt.get(messageId) as {
        message_id: string; record_id: string; conversation_id: string; sender_json: string; recipients_json: string;
        mentions_json: string | null; group_id: string | null; relation_id: string | null; workspace_json: string | null;
        attachments_json: string | null; scope: 'world' | 'node'; scope_id: string | null; world_id: string; command_id: string;
        member_version: number; cause_kind: Message['causeKind'] | null; cause_id: string | null;
        reply_conversation_id: string | null; reply_id: string | null; commit_sequence: number;
      } | undefined;
      if (!mapped) return undefined;
      const liveReveal = mapped.reply_conversation_id && mapped.reply_id
        ? { convId: String(mapped.reply_conversation_id), replyId: String(mapped.reply_id) }
        : (() => {
            const rev = revealByMsgStmt.get(messageId) as { conv_id?: unknown; reply_id?: unknown } | undefined;
            return rev?.conv_id && rev?.reply_id ? { convId: String(rev.conv_id), replyId: String(rev.reply_id) } : undefined;
          })();
      const blindKey = liveReveal ? JSON.stringify([liveReveal.convId, liveReveal.replyId]) : undefined;
      if (liveReveal && blindKey &&
          hasBlindInRoleStmt.get(
            dbWorld.worldId, targetRoleId, blindKey, frozenWatermark,
            ...(scopedConversationId !== undefined ? [scopedConversationId] : []),
          ) &&
          readBlindReply(db, viewer, liveReveal.convId, liveReveal.replyId)) {
        // Author/collector/trusted owner see the consolidated blindReply row when it exists in this role's scope.
        return undefined;
      }

      const origRow = rowStmt.get('memory.original', String(mapped.record_id)) as { value_json?: unknown } | undefined;
      if (!origRow?.value_json) return undefined;
      const orig = JSON.parse(String(origRow.value_json)) as OriginalRecord;

      const liveRow = rowStmt.get('conversations.message', messageId) as { value_json?: unknown } | undefined;
      const value: Message = {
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

      const completion = readMessageCompletion(messageId);
      const isProcessed = completion !== undefined || liveRow === undefined;
      const mailState: ConversationMailState = isProcessed ? 'processed' : 'inFlight';
      const deliveries = isProcessed ? [] : readDeliveries(messageId, value.recipients, value.memberVersion);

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
      const entryMeta = entryRecordStmt.get('roundReply', dbWorld.worldId, row.entry_key) as { record_id?: unknown } | undefined;
      const entryRecordId = entryMeta?.record_id ? String(entryMeta.record_id) : undefined;
      const origRow = entryRecordId
        ? rowStmt.get('memory.original', entryRecordId) as { value_json?: unknown } | undefined
        : undefined;
      if (!origRow?.value_json) return undefined;
      const ev = JSON.parse(String(origRow.value_json)) as (OriginalRecord & { round?: RoundRef });
      if (!ev || !ev.round) return undefined;
      if (!canReadMailSource(db, viewer, {
        holder: ev.holder ?? ev.round.role,
        sourceId: ev.sourceId ?? sourceId,
        recordId: entryRecordId!,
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
      const reply = readBlindReply(db, viewer, convId, replyId);
      if (!reply) return undefined;

      let inFlightCount = 0;
      let processedCount = 0;
      const allDeliveries: ConversationDelivery[] = [];
      for (const rev of revealsByReplyStmt.iterate(dbWorld.worldId, convId, replyId, liveWatermark) as Iterable<{
        message_id: string; recipients_json: string;
      }>) {
        const revMsgId = String(rev.message_id);
        if (pendingMsgStmt.get(revMsgId) || !access.messageLink(revMsgId)) continue;
        const comp = readMessageCompletion(revMsgId);
        const liveRev = rowStmt.get('conversations.message', revMsgId) as { value_json?: unknown } | undefined;
        if (comp !== undefined || liveRev === undefined) {
          processedCount++;
          continue;
        }
        inFlightCount++;
        const liveMsg = JSON.parse(String(liveRev.value_json)) as Message;
        allDeliveries.push(...readDeliveries(revMsgId, liveMsg.recipients, liveMsg.memberVersion));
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
      const itemId = String(row.entry_key);
      const raw = rowStmt.get('owner-inbox.item', itemId) as { value_json?: unknown } | undefined;
      if (!raw?.value_json) return undefined;
      const item = JSON.parse(String(raw.value_json)) as InboxItem;
      const projected = inbox.card(item);
      if (!projected) return undefined;
      const entry: ConversationOwnerItemEntry = {
        kind: 'ownerItem',
        key: { world: dbWorld, itemId },
        createdPosition,
        publishedPosition,
        position,
        value: projected as unknown as ConversationOwnerItem,
      };
      return entry as unknown as ConversationEntry;
    }

    return undefined;
  };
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
    const W = watermark(db);
    const dbWorld = readWorldState(db, role);
    const connectionGeneration = readConnectionGeneration(db);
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

    const projectEntry = createEntryProjector(db, dbWorld, viewer, pageW, W, role.roleId, conversationId);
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
      for (const row of batch) {
        scanCursor = {
          seq: Number(row.created_commit_sequence),
          ord: Number(row.created_ordinal),
          cat: String(row.category),
          key: String(row.entry_key),
        };
        const projected = projectEntry(row);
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

    const collection = derivedOriginalsWatermark(db, pageW, {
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
    const W = watermark(db);
    if (after.commitSequence > W) {
      return { entries: [], from: after, through: after, caughtUp: true };
    }
    const dbWorld = readWorldState(db, role);
    if (!sameWorld(dbWorld, role) || !sameWorld(viewer.author, role)) {
      return { entries: [], from: after, through: { commitSequence: W, atCommitEnd: true }, caughtUp: true };
    }

    const projectEntry = createEntryProjector(db, dbWorld, viewer, W, W, role.roleId, conversationId);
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
    try {
      entryIter = (entryStmt.iterate(...params) as Iterable<RoleEntryRow>)[Symbol.iterator]();
      roundIter = options.roundChanges?.[Symbol.iterator]();

      const pullEntry = (): ConversationEntry | undefined => {
        while (true) {
          const next = entryIter!.next();
          if (next.done) return undefined;
          const projected = projectEntry(next.value);
          if (projected) return projected;
        }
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

      const collection = derivedOriginalsWatermark(db, W, {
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
    if (!recipients.some(recipient => isDeepStrictEqual(recipient, role))) continue;
    processed.push({ sender: JSON.parse(String(row.sender_json)) as MessageAuthor, entry: {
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
