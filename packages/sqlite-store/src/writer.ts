import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { settleAsks } from './ask-settlement.js';
import { workerData, type Worker } from 'node:worker_threads';
import type {
  ActivityEvent, BlindReplyView, ExecutionScope, Message, MessageAuthor, MessageCauseKind,
  Receipt, RecipientReceipt, RecordSourceRef, RoleAddress, WireCommandEnvelope, WorldAddress,
} from '@rawdesk/contracts/base';
import type { MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { Assignment, Delivery } from '@rawdesk/contracts/work';
import { asMember, memberKey, sameWorld } from '@rawdesk/conversations/members';
import { canReadBlindReply } from '@rawdesk/conversations/visibility';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import { execute, RowVersionConflict, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type {
  AuthenticatedCaller, CheckWriteAuthority, CommandKey, MemorySourceContext, MessageOriginFact,
  RowRef, StoredReceipt, TransactionPort, VersionedRow, WaitMailFact, WaitRoleMailFacts,
  WriteTransaction,
} from '@rawdesk/command-runtime/ports';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import { memoryStatements, type MemoryStageEvent, type PendingCategory, type ReconcileMemoryEntry } from './memory-publication-statements.js';
import { applyPendingMemoryReconciliation, publishStagedMemory } from './memory-publication.js';
import { blindReplies, createSourceAccess } from './source-visibility.js';
import { openWorldDatabase, serveWorldThread, startWorldThread, watermark, type WorldDatabase } from './world-db.js';

export type { MemoryStageEvent, PendingCategory, ReconcileMemoryEntry };
export { applyPendingMemoryReconciliation };

export interface WriterTxSample {
  op: string;
  committed: boolean;
  commitSequence: number | null;
  timingSource: string;
  beginImmediateAtMs: number;
  lockAcquiredAtMs: number;
  commitCalledAtMs: number;
  commitReturnedAtMs: number;
}

/** Ephemeral, synchronous metadata. Listeners must not retain transaction rows. */
export interface WorldCommit {
  sequence: number;
  method: string;
  rows: ReadonlyMap<string, { ref: RowRef; next: VersionedRow }>;
  deleted: readonly RowRef[];
  hasEvents: boolean;
}
const observers = new WeakMap<DatabaseSync, Set<(change: WorldCommit) => void>>();
export function onWorldCommit(db: DatabaseSync, listener: (change: WorldCommit) => void): () => void {
  const listeners = observers.get(db) ?? new Set<(change: WorldCommit) => void>();
  observers.set(db, listeners);
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export interface WriterOptions {
  now?: () => number;
  onMemoryStage?: (event: MemoryStageEvent) => void;
  onTransactionTiming?: (sample: WriterTxSample) => void;
}

function keyValues(key: CommandKey) {
  return [key.worldId, key.sourceDeviceId, key.principal, key.subjectId, key.sourceGeneration, key.commandId];
}

function monotonicNow(min = 0): number {
  const t = performance.now();
  return t < min ? min : t;
}

/**
 * Strips mail, blind-reply, and inbox-reply message bodies, and uploaded attachment bytes, before saving `command_receipts.request_json`.
 * Callers compute `request_digest` over the unredacted canonical request before calling `saveReceipt`.
 */
export function redactCommandForReceipt(command: WireCommandEnvelope): WireCommandEnvelope {
  const params = command.params;
  if (!params || typeof params !== 'object') return command;
  switch (command.method) {
    case 'conversation.send': {
      if (params.kind === 'blindReply') {
        return {
          ...command,
          params: {
            kind: 'blindReply',
            conversationId: params.conversationId,
            replyId: params.replyId,
          },
        };
      }
      if ('message' in params && params.message && typeof params.message === 'object') {
        const { body: _body, ...msgRest } = params.message as Record<string, unknown>;
        return { ...command, params: { ...params, message: msgRest } };
      }
      if ('body' in params) {
        const { body: _body, ...rest } = params as Record<string, unknown>;
        return { ...command, params: rest };
      }
      return command;
    }
    case 'assignments.dispatch': {
      if ('dispatch' in params && params.dispatch && typeof params.dispatch === 'object') {
        const { body: _body, ...dispatchRest } = params.dispatch as Record<string, unknown>;
        return { ...command, params: { ...params, dispatch: dispatchRest } };
      }
      if ('body' in params) {
        const { body: _body, ...rest } = params as Record<string, unknown>;
        return { ...command, params: rest };
      }
      return command;
    }
    case 'artifacts.upload': {
      const { bytesBase64: _bytes, ...rest } = params as Record<string, unknown>;
      return { ...command, params: rest };
    }
    case 'assignments.delegate': {
      if ('prompt' in params) {
        const { prompt: _prompt, ...rest } = params as Record<string, unknown>;
        return { ...command, params: rest };
      }
      return command;
    }
    case 'assignments.deliver': {
      if ('delivery' in params && params.delivery && typeof params.delivery === 'object') {
        const { body: _body, ...deliveryRest } = params.delivery as Record<string, unknown>;
        return { ...command, params: { ...params, delivery: deliveryRest } };
      }
      if ('body' in params) {
        const { body: _body, ...rest } = params as Record<string, unknown>;
        return { ...command, params: rest };
      }
      return command;
    }
    case 'assignments.returnForRework':
    case 'inbox.ask':
    case 'inbox.requestMaterial':
    case 'inbox.reply': {
      const next = { ...params } as Record<string, unknown>;
      let mutated = false;
      if ('body' in next) {
        delete next.body;
        mutated = true;
      }
      if (command.method === 'inbox.requestMaterial' && Array.isArray(next.materials)) {
        next.materials = next.materials.map((item) => {
          if (!item || typeof item !== 'object') return item;
          const copy = { ...(item as Record<string, unknown>) };
          delete copy.content;
          delete copy.body;
          return copy;
        });
        mutated = true;
      }
      return mutated ? { ...command, params: next } : command;
    }
    case 'devices.receiveMail': {
      if ('content' in params && params.content && typeof params.content === 'object') {
        const content = params.content as Record<string, unknown>;
        if (content.message && typeof content.message === 'object') {
          const { body: _body, ...msgRest } = content.message as Record<string, unknown>;
          return { ...command, params: { ...params, content: { ...content, message: msgRest } } };
        }
      }
      return command;
    }
    default:
      return command;
  }
}

function lazy(db: DatabaseSync, sql: string): () => StatementSync {
  let compiled: StatementSync | undefined;
  return () => (compiled ??= db.prepare(sql));
}

function buildWriterStatements(db: DatabaseSync) {
  const readStmt = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const receiptStmt = db.prepare(`SELECT request_digest, receipt_json FROM command_receipts
    WHERE world_id=? AND source_device_id=? AND principal=? AND subject_id=? AND source_generation=? AND command_id=?`);
  const putReceiptStmt = db.prepare(`INSERT INTO command_receipts(world_id, source_device_id, principal, subject_id,
    source_generation, command_id, request_digest, request_json, caller_json, receipt_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const advanceStmt = db.prepare('UPDATE world_state SET commit_sequence=? WHERE singleton=1');
  return {
    read: () => readStmt,
    organizationMembers: lazy(db, `SELECT domain, id, value_json ->> '$.organization.orgId' AS orgId,
      CASE domain WHEN 'organization.node' THEN value_json ->> '$.organization.parentId'
        WHEN 'organization.role' THEN value_json ->> '$.organization.nodeId' END AS parentNode,
      value_json ->> '$.organization.archived' AS archived FROM current_rows
      WHERE domain IN ('organization.org','organization.node','organization.role') ORDER BY domain, id`),
    pendingAssignments: lazy(db, `WITH owned AS (
      SELECT job.id, COALESCE(state.version, 0) AS revision,
        CASE WHEN state.id IS NULL THEN job.value_json -> '$.offeredTo' ELSE state.value_json -> '$.assignee' END AS recipient
      FROM current_rows job LEFT JOIN current_rows state ON state.domain='assignments.state' AND state.id=job.id
      WHERE job.domain='assignments.assignment')
      SELECT id FROM owned WHERE recipient ->> '$.roleId' IN (SELECT value FROM json_each(?))
        AND recipient ->> '$.deviceId'=? AND recipient ->> '$.instanceId'=? AND recipient ->> '$.worldId'=?
        AND (id, revision) NOT IN (SELECT value_json ->> '$.assignmentId', COALESCE(value_json ->> '$.stateVersion', 0)
          FROM current_rows WHERE domain='assignments.delivery')`),
    pendingQuestions: lazy(db, `SELECT id FROM current_rows WHERE domain='owner-inbox.item'
      AND value_json ->> '$.status'='open' AND value_json ->> '$.kind' IN ('question','material','decision')
      AND value_json ->> '$.sourceRole.roleId' IN (SELECT value FROM json_each(?))`),
    receipt: () => receiptStmt,
    putEvent: lazy(db, 'INSERT INTO events(event_id, commit_sequence, event_json) VALUES (?, ?, ?)'),
    putAction: lazy(db, `INSERT INTO outbox(action_id, command_id, kind, payload_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?)`),
    deleteRow: lazy(db, 'DELETE FROM current_rows WHERE domain=? AND id=? AND version=?'),
    deleteFact: lazy(db, 'DELETE FROM memory_fact_ordinals WHERE fact_domain=? AND fact_key=?'),
    deleteAction: lazy(db, 'DELETE FROM outbox WHERE action_id=?'),
    deleteReview: lazy(db, 'DELETE FROM mail_completion_reviews WHERE message_id=?'),
    putCompletion: lazy(db, `INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal)
    VALUES (?, ?, ?, ?, ?)`),
    putReceipt: () => putReceiptStmt,
    replacedReceipt: lazy(db, `UPDATE command_receipts SET receipt_json=? WHERE world_id=? AND source_device_id=?
    AND principal=? AND subject_id=? AND source_generation=? AND command_id=? AND request_digest=?`),
    advance: () => advanceStmt,
    roleNodes: lazy(db, `SELECT id FROM current_rows n WHERE domain='organization.node'
    AND EXISTS (SELECT 1 FROM json_each(n.value_json, '$.organization.values.relations') e
      WHERE (e.value ->> '$.from.kind', e.value ->> '$.from.id')=('role',?)
         OR (e.value ->> '$.to.kind', e.value ->> '$.to.id')=('role',?))`),
    roleGroupRows: lazy(db, `SELECT id FROM current_rows c WHERE domain='conversations.membership'
    AND c.value_json->>'$.kind' IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(c.value_json, '$.members') m
      WHERE m.value->>'$.kind'='role' AND m.value->>'$.subjectId'=? AND m.value->>'$.worldId'=?
        AND m.value->>'$.deviceId'=? AND m.value->>'$.instanceId'=?)`),
    enqueueClosedWorkerMailReviews: lazy(db, `INSERT INTO mail_completion_reviews(message_id)
    SELECT DISTINCT d.value_json ->> '$.messageId' FROM current_rows d
    WHERE d.domain='conversations.delivery'
      AND d.value_json ->> '$.recipient.roleId'=?
      AND d.value_json ->> '$.recipient.worldId'=?
      AND d.value_json ->> '$.recipient.deviceId'=?
      AND d.value_json ->> '$.recipient.instanceId'=?
      AND d.value_json ->> '$.messageId' IS NOT NULL
    ON CONFLICT DO NOTHING`),
    enqueueMailReview: lazy(db, 'INSERT INTO mail_completion_reviews(message_id) VALUES (?) ON CONFLICT DO NOTHING'),
    edgeRoles: lazy(db, `SELECT e.value AS edge FROM current_rows n, json_each(n.value_json, '$.organization.values.relations') e
    WHERE domain IN ('organization.world','organization.org','organization.node','organization.role') AND e.value->>'$.relationId'=?`),
    mappedMsgFull: lazy(db, `SELECT message_id, record_id, holder_device_id, holder_instance_id, source_id, conversation_id,
    sender_json, recipients_json, scope, scope_id, world_id, occurred_at_ms, command_id, member_version, cause_kind, cause_id, commit_sequence
    FROM memory_message_map WHERE message_id=?`),
    pendingMsgFull: lazy(db, `SELECT world_id, holder_device_id, holder_instance_id, source_id, record_id, scope, scope_id,
    conversation_id, created_commit_sequence, payload_json
    FROM memory_pending_sources WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`),
    pendingByRecFull: lazy(db, `SELECT holder_device_id, holder_instance_id, source_id, record_id, world_id, role_id
    FROM memory_pending_sources WHERE record_id=? LIMIT 1`),
    readMsgWithSeq: lazy(db, `SELECT commit_sequence FROM current_rows WHERE domain='conversations.message' AND id=?`),
    roleMappedMailAll: lazy(db, `SELECT m.message_id, m.conversation_id, m.sender_json, m.recipients_json, m.cause_kind, m.cause_id, m.commit_sequence
    FROM memory_entry_roles r JOIN memory_message_map m ON m.message_id=r.entry_key
    WHERE r.world_id=? AND r.role_id=? AND r.category='message'`),
    roleMappedMailConv: lazy(db, `SELECT m.message_id, m.conversation_id, m.sender_json, m.recipients_json, m.cause_kind, m.cause_id, m.commit_sequence
    FROM memory_entry_roles r JOIN memory_message_map m ON m.message_id=r.entry_key
    WHERE r.world_id=? AND r.role_id=? AND r.conversation_id=? AND r.category='message'`),
    roleDeliveryMailAll: lazy(db, `SELECT m.value_json, m.commit_sequence
    FROM current_rows d JOIN current_rows m ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
    WHERE d.domain='conversations.delivery' AND d.value_json ->> '$.recipient.roleId'=?`),
    roleDeliveryMailConv: lazy(db, `SELECT m.value_json, m.commit_sequence
    FROM current_rows d JOIN current_rows m ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
    WHERE d.domain='conversations.delivery' AND d.value_json ->> '$.recipient.roleId'=? AND m.value_json ->> '$.conversationId'=?`),
    rolePendingMailAll: lazy(db, `SELECT message_id, conversation_id, role_id, created_commit_sequence, payload_json
    FROM memory_pending_sources
    WHERE world_id=? AND category IN ('message','assignment','delivery','correction') AND message_id IS NOT NULL`),
    rolePendingMailConv: lazy(db, `SELECT message_id, conversation_id, role_id, created_commit_sequence, payload_json
    FROM memory_pending_sources
    WHERE world_id=? AND conversation_id=? AND category IN ('message','assignment','delivery','correction') AND message_id IS NOT NULL`),
    pendingBlindAll: lazy(db, `SELECT * FROM memory_pending_blind_replies WHERE world_id=? ORDER BY created_commit_sequence, conversation_id, reply_id`),
    pendingBlindConv: lazy(db, `SELECT * FROM memory_pending_blind_replies WHERE conversation_id=? AND world_id=? ORDER BY created_commit_sequence, conversation_id, reply_id`),
  };
}

const writerStatementCache = new WeakMap<DatabaseSync, { prepare: DatabaseSync['prepare']; stmts: ReturnType<typeof buildWriterStatements> }>();

function writerStatements(db: DatabaseSync) {
  const cached = writerStatementCache.get(db);
  if (cached && cached.prepare === db.prepare) return cached.stmts;
  const stmts = buildWriterStatements(db);
  writerStatementCache.set(db, { prepare: db.prepare, stmts });
  return stmts;
}

export function createTransactionEngine(
  db: DatabaseSync,
  world: WorldAddress,
  checkWriteAuthority: CheckWriteAuthority = () => {},
  options: WriterOptions = {},
) {
  const stmts = memoryStatements(db);
  const wstmts = writerStatements(db);
  const { putRow, insertNewRow } = stmts;
  const {
    read, receipt, putEvent, putAction, deleteRow, deleteFact, deleteAction, deleteReview,
    putCompletion, putReceipt, replacedReceipt, advance,
    roleNodes, roleGroupRows, enqueueClosedWorkerMailReviews, enqueueMailReview, edgeRoles,
    mappedMsgFull, pendingMsgFull, pendingByRecFull, readMsgWithSeq,
    roleMappedMailAll, roleMappedMailConv, roleDeliveryMailAll, roleDeliveryMailConv,
    rolePendingMailAll, rolePendingMailConv, pendingBlindAll, pendingBlindConv,
  } = wstmts;

  type CachedRow = { version: number; valueJson: string };

  function runInActiveTransaction<Result extends Record<string, unknown>>(
    command: WireCommandEnvelope,
    caller: AuthenticatedCaller,
    commitSequence: number,
    run: (tx: WriteTransaction) => Receipt<Result>,
  ): { result: Receipt<Result>; changed: boolean; changes?: WorldCommit } {
    const deleted: RowRef[] = [];
    let changed = false;
    // Letter completions take the commit's first ordinals; their transaction creates no facts.
    let completions = 0;
    // Code that writes directly to current_rows via SQL (bypassing tx.apply) must not read that row back via tx.readRow in the same transaction.
    const txRowCache = new Map<string, CachedRow | null>();
    const stagedRows = new Map<string, { ref: RowRef; next: VersionedRow }>();
    const stagedEvents: Omit<ActivityEvent, 'commitSequence'>[] = [];
    const stagedBlindReplies = new Map<string, BlindReplyView>();
    const ownerItemExistedBefore = new Map<string, boolean>();
    const sourceHints = new Map<string, MemorySourceContext>();

    const rowKey = (domain: string, id: string) => JSON.stringify([domain, id]);
    const readRawCommitted = (domain: string, id: string): CachedRow | null => {
      const key = rowKey(domain, id);
      if (txRowCache.has(key)) return txRowCache.get(key)!;
      const row = read().get(domain, id);
      const entry = row ? { version: Number(row.version), valueJson: String(row.value_json) } : null;
      txRowCache.set(key, entry);
      return entry;
    };

    const readDbRow = (ref: RowRef): VersionedRow | undefined => {
      const row = read().get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    };
    const readCommitted = (ref: RowRef): VersionedRow | undefined => {
      const entry = readRawCommitted(ref.domain, ref.id);
      return entry ? { version: entry.version, value: JSON.parse(entry.valueJson) } : undefined;
    };
    const readEffective = (ref: RowRef): VersionedRow | undefined => {
      const staged = stagedRows.get(rowKey(ref.domain, ref.id));
      if (staged) return staged.next;
      return readCommitted(ref);
    };

    const tx: WriteTransaction = {
      world,
      commitSequence,
      readRow: readCommitted,
      organizationMembers() {
        return wstmts.organizationMembers().all().map(row => ({
          kind: row.domain === 'organization.org' ? 'org' : row.domain === 'organization.node' ? 'node' : 'role',
          id: String(row.id), orgId: row.orgId as string | null, parentNode: row.parentNode as string | null,
          archived: row.archived === 1,
        }));
      },
      pendingRoleWork(roleIds) {
        const ids = JSON.stringify(roleIds);
        return {
          assignments: wstmts.pendingAssignments().all(ids, world.deviceId, world.instanceId, world.worldId).map(row => String(row.id)),
          questions: wstmts.pendingQuestions().all(ids).map(row => String(row.id)),
        };
      },
      roleRelationNodes(roleId) {
        return roleNodes().all(roleId, roleId).map(r => String(r.id));
      },
      roleGroups(roleId) {
        return roleGroupRows().all(roleId, world.worldId, world.deviceId, world.instanceId).map(r => String(r.id));
      },
      relationRoles(relationId) {
        const rows = edgeRoles().all(relationId);
        const roles = new Set<string>();
        for (const row of rows) {
          const { from, to } = JSON.parse(String(row.edge));
          for (const endpoint of [from, to]) if (endpoint.kind === 'role') roles.add(endpoint.id);
        }
        const stored = tx.readRow({ domain: 'organization.relation', id: relationId })?.value as
          { from?: { kind?: string; id?: string }; to?: { kind?: string; id?: string } } | undefined;
        if (stored) {
          for (const endpoint of [stored.from, stored.to]) {
            if (endpoint?.kind === 'role' && typeof endpoint.id === 'string') roles.add(endpoint.id);
          }
        }
        return [...roles];
      },
      pendingBlindReply(conversationId, replyId) {
        return stmts.hasBlindPending().get(conversationId, replyId) !== undefined;
      },
      findMessageIdentity(messageId) {
        const live = readEffective({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
        if (live) return { worldId: live.sender.worldId, commandId: live.commandId };
        const origin = tx.readMessageOrigin?.(messageId);
        return origin && { worldId: origin.worldId, commandId: origin.commandId };
      },
      readMessageOrigin(messageId): MessageOriginFact | undefined {
        const live = readEffective({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
        const mapped = mappedMsgFull().get(messageId) as Record<string, unknown> | undefined;
        if (mapped) {
          return {
            messageId: String(mapped.message_id),
            conversationId: String(mapped.conversation_id),
            sender: JSON.parse(String(mapped.sender_json)) as MessageAuthor,
            recipients: JSON.parse(String(mapped.recipients_json)) as RoleAddress[],
            commandId: String(mapped.command_id),
            memberVersion: Number(mapped.member_version),
            scope: String(mapped.scope) as ExecutionScope['scope'],
            worldId: String(mapped.world_id),
            ...(typeof mapped.scope_id === 'string' && { scopeId: mapped.scope_id }),
            holder: { deviceId: String(mapped.holder_device_id), instanceId: String(mapped.holder_instance_id) },
            sourceId: String(mapped.source_id),
            recordId: String(mapped.record_id),
            ...(typeof mapped.cause_kind === 'string' && { causeKind: mapped.cause_kind as MessageCauseKind }),
            ...(typeof mapped.cause_id === 'string' && { causeId: mapped.cause_id }),
            ...(live?.workspace && { workspace: live.workspace }),
            occurredAtMs: Number(mapped.occurred_at_ms),
            commitSequence: Number(mapped.commit_sequence),
          };
        }
        const pending = pendingMsgFull().get(messageId) as Record<string, unknown> | undefined;
        if (pending) {
          const payload = typeof pending.payload_json === 'string'
            ? (JSON.parse(pending.payload_json) as {
                commandId?: unknown; occurredAtMs?: unknown; sender?: MessageAuthor;
                recipients?: RoleAddress[]; causeKind?: MessageCauseKind; causeId?: string; memberVersion?: unknown;
              })
            : {};
          const sender = live?.sender ?? payload.sender;
          const convId = live?.conversationId ?? (typeof pending.conversation_id === 'string' ? pending.conversation_id : undefined);
          const cmdId = live?.commandId ?? (typeof payload.commandId === 'string' ? payload.commandId : undefined);
          if (!sender || !convId || !cmdId) return undefined;
          const causeKind = live?.causeKind ?? payload.causeKind;
          const causeId = live?.causeId ?? payload.causeId;
          const scopeId = live?.scopeId ?? (typeof pending.scope_id === 'string' ? pending.scope_id : undefined);
          return {
            messageId,
            conversationId: convId,
            sender,
            recipients: live?.recipients ?? (Array.isArray(payload.recipients) ? payload.recipients : []),
            commandId: cmdId,
            memberVersion: live?.memberVersion ?? (typeof payload.memberVersion === 'number' ? payload.memberVersion : 0),
            scope: (live?.scope ?? String(pending.scope)) as ExecutionScope['scope'],
            worldId: live?.worldId ?? String(pending.world_id),
            ...(scopeId !== undefined && { scopeId }),
            holder: { deviceId: String(pending.holder_device_id), instanceId: String(pending.holder_instance_id) },
            sourceId: String(pending.source_id),
            recordId: String(pending.record_id),
            ...(causeKind !== undefined && { causeKind }),
            ...(causeId !== undefined && { causeId }),
            ...(live?.workspace && { workspace: live.workspace }),
            ...(typeof payload.occurredAtMs === 'number' && { occurredAtMs: payload.occurredAtMs }),
            commitSequence: Number(pending.created_commit_sequence),
            pending: true,
          };
        }
        if (!live) return undefined;
        const msgRow = readMsgWithSeq().get(messageId) as { commit_sequence?: unknown } | undefined;
        const seq = msgRow ? Number(msgRow.commit_sequence) : commitSequence;
        let sourceId = messageId;
        if (live.causeKind === 'assignment' && live.causeId) {
          const assignment = readEffective({ domain: 'assignments.assignment', id: live.causeId })?.value as Assignment | undefined;
          if (assignment?.origin.messageId === messageId) {
            sourceId = assignment.assignmentId;
          } else {
            const delRow = stmts.findDeliveryByMsg().get(messageId) as { value_json?: unknown } | undefined;
            const delivery = delRow?.value_json ? (JSON.parse(String(delRow.value_json)) as Delivery) : undefined;
            if (delivery?.assignmentId === live.causeId) sourceId = delivery.deliveryId;
          }
        }
        const holder = { deviceId: world.deviceId, instanceId: world.instanceId };
        const occurredAtMs = sourceHints.get(messageId)?.occurredAtMs;
        return {
          messageId: live.messageId,
          conversationId: live.conversationId,
          sender: live.sender,
          recipients: live.recipients,
          commandId: live.commandId,
          memberVersion: live.memberVersion,
          scope: live.scope,
          worldId: live.worldId,
          ...(live.scopeId !== undefined && { scopeId: live.scopeId }),
          holder,
          sourceId,
          recordId: originalId({ holder, sourceId }),
          ...(live.causeKind !== undefined && { causeKind: live.causeKind }),
          ...(live.causeId !== undefined && { causeId: live.causeId }),
          ...(live.workspace && { workspace: live.workspace }),
          ...(occurredAtMs !== undefined && { occurredAtMs }),
          commitSequence: seq,
        };
      },
      readOriginalSource(recordId) {
        const original = readEffective({ domain: 'memory.original', id: recordId })?.value as OriginalRecord | undefined;
        if (original) {
          return {
            holder: original.holder,
            sourceId: original.sourceId,
            recordId: original.recordId,
            worldId: original.worldId,
            ...(original.role && { role: original.role }),
          };
        }
        const pending = pendingByRecFull().get(recordId) as Record<string, unknown> | undefined;
        if (!pending) return undefined;
        const holder = { deviceId: String(pending.holder_device_id), instanceId: String(pending.holder_instance_id) };
        const worldId = String(pending.world_id);
        return {
          holder,
          sourceId: String(pending.source_id),
          recordId: String(pending.record_id),
          worldId,
          ...(typeof pending.role_id === 'string' && { role: { ...holder, worldId, roleId: pending.role_id } }),
        };
      },
      checkMessageAudience(messageId, recipient, memberVersion) {
        const delivery = readEffective({
          domain: 'conversations.delivery',
          id: JSON.stringify([messageId, recipient.roleId]),
        })?.value as RecipientReceipt | undefined;
        if (delivery) {
          return delivery.messageId === messageId
            && delivery.memberVersion === memberVersion
            && isDeepStrictEqual(delivery.recipient, recipient);
        }
        if (readEffective({ domain: 'conversations.message', id: messageId })) return false;
        const mapped = mappedMsgFull().get(messageId) as Record<string, unknown> | undefined;
        if (!mapped || Number(mapped.member_version) !== memberVersion) return false;
        if (!sameWorld(recipient, world)) return false;
        const recipients = JSON.parse(String(mapped.recipients_json)) as RoleAddress[];
        return recipients.some(r => isDeepStrictEqual(r, recipient));
      },
      readRoleMailFacts(role, conversationId): WaitRoleMailFacts {
        const viewer = { author: asMember(role) };
        const access = createSourceAccess(db, world, viewer);
        const byId = new Map<string, WaitMailFact>();
        const addMail = (fact: WaitMailFact) => {
          if (byId.has(fact.messageId) || !access.mailIsVisible(fact.messageId)) return;
          byId.set(fact.messageId, fact);
        };
        if (sameWorld(role, world)) {
          const mappedRows = conversationId === undefined
            ? roleMappedMailAll().all(world.worldId, role.roleId)
            : roleMappedMailConv().all(world.worldId, role.roleId, conversationId);
          for (const row of mappedRows) {
            addMail({
              messageId: String(row.message_id),
              conversationId: String(row.conversation_id),
              sender: JSON.parse(String(row.sender_json)) as MessageAuthor,
              recipients: JSON.parse(String(row.recipients_json)) as RoleAddress[],
              ...(typeof row.cause_kind === 'string' && { causeKind: row.cause_kind as MessageCauseKind }),
              ...(typeof row.cause_id === 'string' && { causeId: row.cause_id }),
              commitSequence: Number(row.commit_sequence),
            });
          }
          const pendingRows = conversationId === undefined
            ? rolePendingMailAll().all(world.worldId)
            : rolePendingMailConv().all(world.worldId, conversationId);
          for (const row of pendingRows) {
            const msgId = String(row.message_id);
            if (byId.has(msgId)) continue;
            const live = readEffective({ domain: 'conversations.message', id: msgId })?.value as Message | undefined;
            if (live) {
              if ((conversationId !== undefined && live.conversationId !== conversationId) ||
                  !live.recipients.some(r => isDeepStrictEqual(r, role))) continue;
              addMail({
                messageId: live.messageId,
                conversationId: live.conversationId,
                sender: live.sender,
                recipients: live.recipients,
                ...(live.causeKind !== undefined && { causeKind: live.causeKind }),
                ...(live.causeId !== undefined && { causeId: live.causeId }),
                commitSequence: Number(row.created_commit_sequence),
              });
              continue;
            }
            const payload = typeof row.payload_json === 'string'
              ? (JSON.parse(row.payload_json) as {
                  sender?: MessageAuthor; recipients?: RoleAddress[]; causeKind?: MessageCauseKind; causeId?: string;
                })
              : {};
            if (!payload.sender || typeof row.conversation_id !== 'string') continue;
            addMail({
              messageId: msgId,
              conversationId: row.conversation_id,
              sender: payload.sender,
              recipients: Array.isArray(payload.recipients) ? payload.recipients : [],
              ...(payload.causeKind !== undefined && { causeKind: payload.causeKind }),
              ...(payload.causeId !== undefined && { causeId: payload.causeId }),
              commitSequence: Number(row.created_commit_sequence),
            });
          }
        }
        const delivRows = conversationId === undefined
          ? roleDeliveryMailAll().all(role.roleId)
          : roleDeliveryMailConv().all(role.roleId, conversationId);
        for (const row of delivRows) {
          const msg = JSON.parse(String(row.value_json)) as Message;
          addMail({
            messageId: msg.messageId,
            conversationId: msg.conversationId,
            sender: msg.sender,
            recipients: msg.recipients,
            ...(msg.causeKind !== undefined && { causeKind: msg.causeKind }),
            ...(msg.causeId !== undefined && { causeId: msg.causeId }),
            commitSequence: Number(row.commit_sequence),
          });
        }
        for (const { ref, next } of stagedRows.values()) {
          if (ref.domain !== 'conversations.message') continue;
          const msg = next.value as unknown as Message;
          if ((conversationId === undefined || msg.conversationId === conversationId) &&
              msg.recipients.some(r => isDeepStrictEqual(r, role))) {
            addMail({
              messageId: msg.messageId,
              conversationId: msg.conversationId,
              sender: msg.sender,
              recipients: msg.recipients,
              ...(msg.causeKind !== undefined && { causeKind: msg.causeKind }),
              ...(msg.causeId !== undefined && { causeId: msg.causeId }),
              commitSequence,
            });
          }
        }
        const blindMap = new Map<string, BlindReplyView>();
        for (const view of blindReplies(db, viewer, 0, conversationId, undefined, role)) {
          blindMap.set(JSON.stringify([view.conversationId, view.replyId]), view);
        }
        const mailboxMember = memberKey(viewer.author);
        const visibleBlind = (view: BlindReplyView) => {
          if (!canReadBlindReply(viewer, { author: view.author, collector: view.collector })) return false;
          if (mailboxMember === memberKey(view.author) || mailboxMember === memberKey(view.collector)) return true;
          const snapshot = readEffective(membershipVersionRef(view.conversationId, view.memberVersion))?.value as
            MembershipSnapshot | undefined;
          return snapshot?.members.some(member => memberKey(member) === mailboxMember) ?? false;
        };
        const pendBlinds = conversationId === undefined
          ? pendingBlindAll().all(world.worldId)
          : pendingBlindConv().all(conversationId, world.worldId);
        for (const row of pendBlinds) {
          const key = JSON.stringify([String(row.conversation_id), String(row.reply_id)]);
          if (blindMap.has(key)) continue;
          const view: BlindReplyView = {
            author: JSON.parse(String(row.author_json)),
            collector: JSON.parse(String(row.collector_json)),
            conversationId: String(row.conversation_id),
            replyId: String(row.reply_id),
            memberVersion: Number(row.member_version),
            body: String(row.body),
            sourceRefs: JSON.parse(String(row.source_refs_json)),
            receipt: { commandId: String(row.command_id), commitSequence: Number(row.created_commit_sequence) },
          };
          if (visibleBlind(view)) blindMap.set(key, view);
        }
        for (const [key, view] of stagedBlindReplies.entries()) {
          if ((conversationId === undefined || view.conversationId === conversationId) && !blindMap.has(key) && visibleBlind(view)) {
            blindMap.set(key, view);
          }
        }
        return { messages: [...byId.values()], blindReplies: [...blindMap.values()] };
      },
      canReadWaitSource(role, source) {
        const access = createSourceAccess(db, world, { author: asMember(role) });
        if (source.kind === 'delivery') return access.workIsVisible(source.delivery);
        return access.hasMessage(source.messageId)
          ? access.mailIsVisible(source.messageId)
          : access.canRead({ holder: world, sourceId: source.messageId });
      },
      noteMemoryContext(sourceId, context) {
        const prev = sourceHints.get(sourceId);
        sourceHints.set(sourceId, { ...prev, ...context });
      },
      findReceipt(key) {
        const row = receipt().get(...keyValues(key));
        return row && { requestDigest: String(row.request_digest), receipt: JSON.parse(String(row.receipt_json)) };
      },
      apply(changes) {
        db.exec('SAVEPOINT domain_changes');
        try {
          for (const { ref, expectedVersion, next } of changes.rows ?? []) {
            if (ref.domain === 'conversations.blindReply') {
              const value = next.value as unknown as BlindReplyView;
              const blindKey = JSON.stringify([value.conversationId, value.replyId]);
              if (expectedVersion !== undefined) {
                const taken = stagedBlindReplies.has(blindKey) ||
                  stmts.hasBlindCommitted().get(value.conversationId, value.replyId) !== undefined ||
                  stmts.hasBlindPending().get(value.conversationId, value.replyId) !== undefined;
                if ((taken ? 1 : 0) !== expectedVersion) {
                  throw new RowVersionConflict(`${ref.domain}/${blindKey}`);
                }
              }
              stagedBlindReplies.set(blindKey, JSON.parse(JSON.stringify(value)));
              continue;
            }
            const key = rowKey(ref.domain, ref.id);
            const rawVal = next.value;
            const serializedNext = JSON.stringify(rawVal);
            let insertedNew = false;
            if (expectedVersion !== undefined) {
              if (expectedVersion === 0 && ref.domain === 'conversations.message' && readEffective({ domain: 'owner-inbox.source', id: ref.id }))
                throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
              if (expectedVersion === 0 && !stagedRows.has(key) && !txRowCache.get(key)) {
                if (ref.domain === 'conversations.message') {
                  const used = stmts.findMappedMessage().get(ref.id) || stmts.findPendingMessage().get(ref.id);
                  if (used) throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
                }
                if (insertNewRow.run(ref.domain, ref.id, next.version, serializedNext, commitSequence).changes !== 1) {
                  throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
                }
                insertedNew = true;
              } else {
                // Read SQLite directly (bypassing stagedRows and txRowCache) so chained writes and trigger updates inside apply() see live DB versions.
                const existingRow = read().get(ref.domain, ref.id);
                const cur = existingRow ? Number(existingRow.version) : 0;
                if (cur !== expectedVersion) {
                  throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
                }
                if (ref.domain === 'conversations.message' && expectedVersion === 0) {
                  const used = stmts.findMappedMessage().get(ref.id) || stmts.findPendingMessage().get(ref.id);
                  if (used) throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
                }
              }
            }
            if (ref.domain === 'owner-inbox.item' && !ownerItemExistedBefore.has(ref.id)) {
              ownerItemExistedBefore.set(ref.id, insertedNew ? false : read().get('owner-inbox.item', ref.id) !== undefined);
            }
            const prevForReview = !insertedNew && (ref.domain === 'organization.worker' || ref.domain === 'conversations.roundDelivery' ||
              ref.domain === 'execution.mailInput') ? readDbRow(ref) : undefined;
            const closedWorkerTransition = ref.domain === 'organization.worker' && rawVal.archived === true &&
              prevForReview?.value.archived !== true;
            const closedWorkerReconciled = (ref.domain === 'conversations.roundDelivery' &&
                prevForReview?.value.state === 'needsReconciliation' && rawVal.state !== 'needsReconciliation') ||
              (ref.domain === 'execution.mailInput' && typeof prevForReview?.value.attemptId === 'string' &&
                rawVal.attemptId == null);
            if (!insertedNew) putRow.run(ref.domain, ref.id, next.version, serializedNext, commitSequence);
            let parsedNext: VersionedRow | undefined;
            stagedRows.set(key, {
              ref,
              get next() {
                return (parsedNext ??= { version: next.version, value: JSON.parse(serializedNext) as Record<string, unknown> });
              },
            });
            if (closedWorkerTransition) {
              enqueueClosedWorkerMailReviews().run(ref.id, world.worldId, world.deviceId, world.instanceId);
            } else if (closedWorkerReconciled) {
              const [msgId, roleId] = JSON.parse(ref.id) as [unknown, unknown];
              if (typeof msgId === 'string' && typeof roleId === 'string' &&
                  readDbRow({ domain: 'organization.worker', id: roleId })?.value.archived === true) {
                enqueueMailReview().run(msgId);
              }
            }
          }
          for (const { ref, expectedVersion } of changes.deletes ?? []) {
            if (deleteRow().run(ref.domain, ref.id, expectedVersion).changes !== 1) {
              throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
            }
            deleteFact().run(ref.domain, ref.id);
            const key = rowKey(ref.domain, ref.id);
            deleted.push(ref);
            stagedRows.delete(key);
          }
          const committedAtMs = Date.now();
          for (const event of changes.events ?? []) {
            // The local commit time is this writer's own; vendor and host times only come from the producer.
            const times = { vendorAtMs: event.times?.vendorAtMs ?? 'unknown', hostReceivedAtMs: event.times?.hostReceivedAtMs ?? 'unknown', committedAtMs };
            putEvent().run(event.eventId, commitSequence, JSON.stringify({ ...event, commitSequence, eventVersion: event.eventVersion ?? 1, times }));
            stagedEvents.push(event);
          }
          if (changes.rows?.length || changes.deletes?.length || changes.events?.length) {
            txRowCache.clear();
          }
          for (const action of changes.outbox ?? []) {
            putAction().run(action.actionId, action.commandId, action.kind, JSON.stringify(action.payload), commitSequence);
          }
          for (const actionId of changes.outboxDeletes ?? []) {
            if (deleteAction().run(actionId).changes !== 1) throw new RowVersionConflict(`outbox/${actionId}`);
          }
          for (const messageId of changes.reviewedMail ?? []) deleteReview().run(messageId);
          db.exec('RELEASE domain_changes');
          changed = true;
        } catch (error) {
          // A conditional write may fail after earlier changes in the same decision.
          if (db.isTransaction) db.exec('ROLLBACK TO domain_changes; RELEASE domain_changes');
          txRowCache.clear();
          throw error;
        }
      },
      saveReceipt(key, record: StoredReceipt) {
        const storedCommand = redactCommandForReceipt(command);
        putReceipt().run(
          ...keyValues(key), record.requestDigest, JSON.stringify(storedCommand),
          JSON.stringify(caller), JSON.stringify(record.receipt), commitSequence,
        );
        changed = true;
      },
      replaceReceipt(key, record: StoredReceipt) {
        if (replacedReceipt().run(JSON.stringify(record.receipt), ...keyValues(key), record.requestDigest).changes !== 1)
          throw new RowVersionConflict('command_receipts/' + key.commandId);
        changed = true;
      },
      completeMail(messageId, conversationId) {
        const position = { commitSequence, ordinal: completions++ };
        putCompletion().run(world.worldId, messageId, conversationId, commitSequence, position.ordinal);
        changed = true;
        return position;
      },
    };

    checkWriteAuthority(tx, command, caller);
    const target = command.target;
    const holderTarget = target.worldId === undefined && target.roleId === undefined &&
      (command.method === 'workspaces.write' || command.method === 'workspaces.transfer');
    if ((!holderTarget && (target.deviceId !== world.deviceId || target.instanceId !== world.instanceId)) ||
        (target.worldId !== undefined && target.worldId !== world.worldId)) {
      return {
        result: {
          commandId: command.commandId,
          status: 'failed',
          error: { code: 'INSTANCE_MISMATCH', correlationId: command.commandId, location: 'target', retry: 'correctInput' },
        } as Receipt<Result>,
        changed: false,
      };
    }

    const result = run(tx);
    if (!changed) return { result, changed: false };

    settleAsks(db, tx, stagedRows.values());
    const nowMs = (options.now ?? Date.now)();
    publishStagedMemory({
      db,
      world,
      commitSequence,
      nowMs,
      caller,
      command,
      stagedRows,
      stagedEvents,
      stagedBlindReplies,
      ownerItemExistedBefore,
      sourceHints,
      readEffective,
      onMemoryStage: options.onMemoryStage,
      firstOrdinal: completions,
    });
    return { result, changed: true, changes: { sequence: commitSequence, method: command.method,
      rows: stagedRows, deleted, hasEvents: !!(stagedEvents.length || stagedBlindReplies.size || completions) } };
  }

  return { runInActiveTransaction, advance };
}

export function worldTransactions(
  db: DatabaseSync,
  world: WorldAddress,
  checkWriteAuthority: CheckWriteAuthority = () => {},
  options: WriterOptions = {},
): TransactionPort {
  const engine = createTransactionEngine(db, world, checkWriteAuthority, options);
  return {
    commit<Result extends Record<string, unknown>>(
      command: WireCommandEnvelope,
      caller: AuthenticatedCaller,
      run: (tx: WriteTransaction) => Receipt<Result>,
    ): Receipt<Result> {
      const beginImmediateAtMs = monotonicNow();
      db.exec('BEGIN IMMEDIATE');
      const lockAcquiredAtMs = monotonicNow(beginImmediateAtMs);
      let committed = false;
      let commitSequence: number | null = null;
      let commitCalledAtMs = lockAcquiredAtMs;
      let commitReturnedAtMs = lockAcquiredAtMs;
      try {
        const seq = watermark(db) + 1;
        const outcome = engine.runInActiveTransaction(command, caller, seq, run);
        if (outcome.changed) {
          engine.advance().run(seq);
          commitCalledAtMs = monotonicNow(lockAcquiredAtMs);
          db.exec('COMMIT');
          commitReturnedAtMs = monotonicNow(commitCalledAtMs);
          committed = true;
          commitSequence = seq;
          // A notification failure must never turn an already durable command into a failed receipt.
          const listeners = observers.get(db);
          if (listeners && outcome.changes) for (const listener of listeners) {
            try { listener(outcome.changes); } catch { /* Observers recover from a sequence gap. */ }
          }
        } else {
          commitCalledAtMs = monotonicNow(lockAcquiredAtMs);
          db.exec('ROLLBACK');
          commitReturnedAtMs = monotonicNow(commitCalledAtMs);
        }
        return outcome.result;
      } catch (error) {
        if (db.isTransaction) {
          commitCalledAtMs = monotonicNow(lockAcquiredAtMs);
          db.exec('ROLLBACK');
          commitReturnedAtMs = monotonicNow(commitCalledAtMs);
        }
        throw error;
      } finally {
        options.onTransactionTiming?.({
          op: command.method,
          committed,
          commitSequence,
          timingSource: 'engine-writer-4ts',
          beginImmediateAtMs,
          lockAcquiredAtMs,
          commitCalledAtMs,
          commitReturnedAtMs,
        });
      }
    },
  };
}

/**
 * Batch transaction port sharing the exact memory publication, ordinal, redaction, and
 * schema logic of `worldTransactions` for benchmark/seeding harnesses.
 */
export function batchWorldTransactions(
  db: DatabaseSync,
  world: WorldAddress,
  checkWriteAuthority: CheckWriteAuthority = () => {},
  options: WriterOptions = {},
): TransactionPort & { flush(): void; watermark(): number } {
  const engine = createTransactionEngine(db, world, checkWriteAuthority, options);
  let seq = watermark(db);
  let inBatch = false;
  let dirty = false;

  function beginBatch() {
    if (!inBatch) {
      db.exec('BEGIN IMMEDIATE');
      inBatch = true;
    }
  }

  function flushBatch() {
    if (inBatch) {
      if (dirty) engine.advance().run(seq);
      db.exec('COMMIT');
      inBatch = false;
      dirty = false;
    }
  }

  return {
    commit<Result extends Record<string, unknown>>(
      command: WireCommandEnvelope,
      caller: AuthenticatedCaller,
      run: (tx: WriteTransaction) => Receipt<Result>,
    ): Receipt<Result> {
      beginBatch();
      const nextSeq = seq + 1;
      db.exec('SAVEPOINT cmd_tx');
      try {
        const outcome = engine.runInActiveTransaction(command, caller, nextSeq, run);
        if (outcome.changed) {
          seq = nextSeq;
          dirty = true;
          db.exec('RELEASE cmd_tx');
        } else {
          db.exec('ROLLBACK TO cmd_tx; RELEASE cmd_tx');
        }
        return outcome.result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK TO cmd_tx; RELEASE cmd_tx');
        throw error;
      }
    },
    flush: flushBatch,
    watermark: () => seq,
  };
}

interface WriteRequest { command: WireCommandEnvelope; caller: AuthenticatedCaller }

// The engine's trusted worker entry statically imports the domain and authority implementations.
export function startWorldWriter<Options extends WorldDatabase = WorldDatabase>(options: Options, workerEntry: URL,
  takePreloaded?: (data: Options) => Worker | undefined) {
  return startWorldThread<WriteRequest, Receipt, Options>(workerEntry, options, takePreloaded);
}

export function serveWorldWriter(
  handlerFor: (method: string) => CommandHandler, checkWriteAuthority?: CheckWriteAuthority,
): void {
  const options: WorldDatabase = workerData;
  const db = openWorldDatabase(options);
  const transactions = worldTransactions(db, options.world, checkWriteAuthority);
  serveWorldThread<WriteRequest, Receipt>(({ command, caller }) =>
    execute(transactions, command, caller, handlerFor(command.method)), () => db.close());
}
