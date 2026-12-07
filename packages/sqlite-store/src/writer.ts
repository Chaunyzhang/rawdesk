import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { workerData, type Worker } from 'node:worker_threads';
import type { Approval, ApprovalDecision, ManagedAction } from '@rawdesk/contracts/approval';
import {
  readExecutionScope, type ActivityEvent, type BlindReplyView, type ExecutionScope, type InstanceAddress,
  type Message, type MessageAuthor, type Receipt, type RecordSourceRef, type RoleAddress, type WireCommandEnvelope,
  type WorldAddress,
} from '@rawdesk/contracts/base';
import type { Correction } from '@rawdesk/contracts/intervention';
import type { OriginalRecord, OriginalRelation } from '@rawdesk/contracts/original';
import type { OriginalSource, RoundAttempt, RoundRef } from '@rawdesk/contracts/round';
import type { Assignment, Delivery } from '@rawdesk/contracts/work';
import { sameWorld } from '@rawdesk/conversations/members';
import { execute, RowVersionConflict, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type {
  AuthenticatedCaller, CheckWriteAuthority, CommandKey, MemorySourceContext, RowRef, StoredReceipt,
  TransactionPort, VersionedRow, WriteTransaction,
} from '@rawdesk/command-runtime/ports';
import {
  appendOriginal, explicitRelation, originalId, originalRecord, type SourceKey,
} from '@rawdesk/command-runtime/work-ports';
import {
  openWorldDatabase, serveWorldThread, startWorldThread, watermark, type WorldDatabase,
} from './world-db.js';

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

export interface MemoryStageEvent {
  stage: 'original' | 'relation' | 'blindReply';
  sourceId: string;
  recordId: string;
  category: string;
}

export interface WriterOptions {
  now?: () => number;
  onMemoryStage?: (event: MemoryStageEvent) => void;
  onTransactionTiming?: (sample: WriterTxSample) => void;
}

export type PendingCategory =
  | 'message'
  | 'roundReply'
  | 'blindReply'
  | 'approval'
  | 'rejection'
  | 'roundSource'
  | 'delivery'
  | 'assignment'
  | 'correction';

export interface ReconcileMemoryEntry {
  pendingId: string;
  category: PendingCategory;
  createdCommitSequence: number;
  createdOrdinal: number;
  conversationId?: string | undefined;
  attemptId?: string | undefined;
  roleId?: string | undefined;
  occurredAtMs?: number | undefined;
  message?: {
    messageId: string;
    authorKind: string;
    authorSubjectId: string;
    scope: string;
    scopeId?: string | undefined;
    worldId: string;
    commandId: string;
    memberVersion: number;
    causeKind?: string | undefined;
    causeId?: string | undefined;
    replyConversationId?: string | undefined;
    replyId?: string | undefined;
    occurredAtMs?: number | undefined;
  };
  blindReply?: {
    conversationId: string;
    replyId: string;
    holder: InstanceAddress;
    worldId: string;
    scope: string;
    scopeId?: string | undefined;
    memberVersion: number;
    author: MessageAuthor;
    collector: MessageAuthor;
    body: string;
    sourceRefs: RecordSourceRef[];
    commandId: string;
    occurredAtMs: number;
  };
  record?: OriginalRecord | undefined;
  relations?: readonly OriginalRelation[] | undefined;
}

function keyValues(key: CommandKey) {
  return [key.worldId, key.sourceDeviceId, key.principal, key.subjectId, key.sourceGeneration, key.commandId];
}

function compareByteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function holderOf(address: InstanceAddress): InstanceAddress {
  return { deviceId: address.deviceId, instanceId: address.instanceId };
}

function monotonicNow(min = 0): number {
  const t = performance.now();
  return t < min ? min : t;
}

/**
 * Strips mail, blind-reply, and inbox-reply message bodies before saving `command_receipts.request_json`.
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

export function createTransactionEngine(
  db: DatabaseSync,
  world: WorldAddress,
  checkWriteAuthority: CheckWriteAuthority = () => {},
  options: WriterOptions = {},
) {
  const read = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const receipt = db.prepare(`SELECT request_digest, receipt_json FROM command_receipts
    WHERE world_id=? AND source_device_id=? AND principal=? AND subject_id=? AND source_generation=? AND command_id=?`);
  const putRow = db.prepare(`INSERT INTO current_rows (domain, id, version, value_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(domain, id) DO UPDATE SET version=excluded.version,
    value_json=excluded.value_json, commit_sequence=excluded.commit_sequence`);
  const putEvent = db.prepare('INSERT INTO events(event_id, commit_sequence, event_json) VALUES (?, ?, ?)');
  const putAction = db.prepare(`INSERT INTO outbox(action_id, command_id, kind, payload_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?)`);
  const putReceipt = db.prepare(`INSERT INTO command_receipts(world_id, source_device_id, principal, subject_id,
    source_generation, command_id, request_digest, request_json, caller_json, receipt_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const advance = db.prepare('UPDATE world_state SET commit_sequence=? WHERE singleton=1');

  const roleNodes = lazy(db, `SELECT id FROM current_rows n WHERE domain='organization.business'
    AND EXISTS (SELECT 1 FROM json_each(n.value_json, '$.organization.values.relations') e
      WHERE (e.value ->> '$.from.kind', e.value ->> '$.from.id')=('role',?)
         OR (e.value ->> '$.to.kind', e.value ->> '$.to.id')=('role',?))`);
  const edgeRoles = lazy(db, `SELECT e.value AS edge FROM current_rows n, json_each(n.value_json, '$.organization.values.relations') e
    WHERE domain IN ('organization.world','organization.business','organization.role') AND e.value->>'$.relationId'=?`);

  const hasBlindCommitted = lazy(db, 'SELECT 1 FROM memory_blind_originals WHERE conversation_id=? AND reply_id=?');
  const hasBlindPending = lazy(db, 'SELECT 1 FROM memory_pending_blind_replies WHERE conversation_id=? AND reply_id=?');
  const findMappedMessage = lazy(db, `SELECT world_id, command_id, holder_device_id, holder_instance_id, source_id, record_id
    FROM memory_message_map WHERE message_id=?`);
  const findPendingMessage = lazy(db, `SELECT world_id, holder_device_id, holder_instance_id, source_id, record_id, payload_json
    FROM memory_pending_sources WHERE message_id=? LIMIT 1`);
  const findAssignmentByMsg = lazy(db, `SELECT value_json FROM current_rows WHERE domain='assignments.assignment'
    AND value_json ->> '$.origin.messageId'=?`);
  const findDeliveryByMsg = lazy(db, `SELECT value_json FROM current_rows WHERE domain='assignments.delivery'
    AND value_json ->> '$.mail.messageId'=?`);
  const findApprovalByAction = lazy(db, `SELECT value_json FROM current_rows WHERE domain='approvals.approval'
    AND value_json ->> '$.actionId'=?`);
  const hasEntry = lazy(db, 'SELECT 1 FROM memory_entries WHERE category=? AND world_id=? AND entry_key=?');

  const putBlind = lazy(db, `INSERT INTO memory_blind_originals (
    conversation_id, reply_id, record_id, holder_device_id, holder_instance_id, world_id, scope, scope_id,
    member_version, author_json, collector_json, body, source_refs_json, command_id, occurred_at_ms,
    created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(conversation_id, reply_id) DO NOTHING`);
  const putPendingBlind = lazy(db, `INSERT INTO memory_pending_blind_replies (
    conversation_id, reply_id, holder_device_id, holder_instance_id, world_id, scope, scope_id,
    member_version, author_json, collector_json, body, source_refs_json, command_id, occurred_at_ms,
    created_commit_sequence, created_ordinal, error_message
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(conversation_id, reply_id) DO NOTHING`);
  const putBlindRef = lazy(db, `INSERT OR IGNORE INTO memory_blind_source_refs (
    conversation_id, reply_id, holder_device_id, holder_instance_id, source_id, record_id, author_json, collector_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const putMessageMap = lazy(db, `INSERT INTO memory_message_map (
    message_id, record_id, holder_device_id, holder_instance_id, source_id, conversation_id,
    author_kind, author_subject_id, role_id, scope, scope_id, world_id, occurred_at_ms, command_id,
    member_version, cause_kind, cause_id, reply_conversation_id, reply_id, commit_sequence, ordinal
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(message_id) DO NOTHING`);
  const putEntry = lazy(db, `INSERT INTO memory_entries (
    category, world_id, entry_key, record_id, conversation_id, attempt_id, role_id, occurred_at_ms,
    created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
    updated_commit_sequence, updated_ordinal
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(category, world_id, entry_key) DO NOTHING`);
  const updateEntryPos = lazy(db, `UPDATE memory_entries
    SET updated_commit_sequence=?, updated_ordinal=?
    WHERE category='ownerItem' AND world_id=? AND entry_key=?`);
  const putFactOrdinal = lazy(db, `INSERT INTO memory_fact_ordinals (fact_domain, fact_key, commit_sequence, ordinal)
    VALUES (?, ?, ?, ?) ON CONFLICT(fact_domain, fact_key) DO UPDATE SET
    commit_sequence=excluded.commit_sequence, ordinal=excluded.ordinal`);
  const putPendingSource = lazy(db, `INSERT INTO memory_pending_sources (
    pending_id, category, holder_device_id, holder_instance_id, source_id, record_id,
    world_id, scope, scope_id, role_id, conversation_id, message_id, attempt_id,
    created_commit_sequence, created_ordinal, payload_json, error_message
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(pending_id) DO NOTHING`);

  type PreparedPublication = {
    category: PendingCategory;
    pendingId: string;
    record: OriginalRecord;
    relations: OriginalRelation[];
    scope: ExecutionScope;
    roleId?: string | undefined;
    conversationId?: string | undefined;
    messageId?: string | undefined;
    attemptId?: string | undefined;
    createdCommitSequence: number;
    createdOrdinal: number;
    pendingPayload: Record<string, unknown>;
    messageMap?: {
      messageId: string;
      recordId: string;
      holder: InstanceAddress;
      sourceId: string;
      conversationId: string;
      authorKind: string;
      authorSubjectId: string;
      roleId?: string | undefined;
      scope: ExecutionScope;
      occurredAtMs: number;
      commandId: string;
      memberVersion: number;
      causeKind?: string | undefined;
      causeId?: string | undefined;
      replyConversationId?: string | undefined;
      replyId?: string | undefined;
      commitSequence: number;
      ordinal: number;
    };
    memoryEntry?: {
      category: 'message' | 'roundReply';
      worldId: string;
      entryKey: string;
      recordId: string;
      conversationId?: string | undefined;
      attemptId?: string | undefined;
      roleId?: string | undefined;
      occurredAtMs: number;
      createdCommitSequence: number;
      createdOrdinal: number;
    };
  };

  type PreparedBlind = {
    conversationId: string;
    replyId: string;
    recordId: string;
    holder: InstanceAddress;
    scope: ExecutionScope;
    memberVersion: number;
    author: MessageAuthor;
    collector: MessageAuthor;
    body: string;
    sourceRefs: RecordSourceRef[];
    commandId: string;
    occurredAtMs: number;
    createdCommitSequence: number;
    createdOrdinal: number;
  };

  function runInActiveTransaction<Result extends Record<string, unknown>>(
    command: WireCommandEnvelope,
    caller: AuthenticatedCaller,
    commitSequence: number,
    run: (tx: WriteTransaction) => Receipt<Result>,
  ): { result: Receipt<Result>; changed: boolean } {
    let changed = false;
    const stagedRows = new Map<string, { ref: RowRef; next: VersionedRow }>();
    const stagedEvents: Omit<ActivityEvent, 'commitSequence'>[] = [];
    const stagedBlindReplies = new Map<string, BlindReplyView>();
    const ownerItemExistedBefore = new Map<string, boolean>();
    const sourceHints = new Map<string, MemorySourceContext>();

    const rowKey = (domain: string, id: string) => JSON.stringify([domain, id]);
    const readEffective = (ref: RowRef): VersionedRow | undefined => {
      const staged = stagedRows.get(rowKey(ref.domain, ref.id));
      if (staged) return staged.next;
      const row = read.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    };
    const readCommitted = (ref: RowRef): VersionedRow | undefined => {
      const row = read.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    };

    const tx: WriteTransaction = {
      world,
      commitSequence,
      readRow: readCommitted,
      roleRelationNodes(roleId) {
        return roleNodes().all(roleId, roleId).map(r => String(r.id));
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
        return hasBlindPending().get(conversationId, replyId) !== undefined;
      },
      findMessageIdentity(messageId) {
        const live = readEffective({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
        if (live) return { worldId: live.sender.worldId, commandId: live.commandId };
        const mapped = findMappedMessage().get(messageId) as { world_id?: unknown; command_id?: unknown } | undefined;
        if (mapped) return { worldId: String(mapped.world_id), commandId: String(mapped.command_id) };
        const pending = findPendingMessage().get(messageId) as { world_id?: unknown; payload_json?: unknown } | undefined;
        if (pending && typeof pending.payload_json === 'string') {
          try {
            const payload = JSON.parse(pending.payload_json) as { commandId?: unknown };
            if (typeof payload.commandId === 'string') return { worldId: String(pending.world_id), commandId: payload.commandId };
          } catch { /* ignore malformed payload */ }
        }
        return undefined;
      },
      noteMemoryContext(sourceId, context) {
        const prev = sourceHints.get(sourceId);
        sourceHints.set(sourceId, { ...prev, ...context });
      },
      findReceipt(key) {
        const row = receipt.get(...keyValues(key));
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
                  hasBlindCommitted().get(value.conversationId, value.replyId) !== undefined ||
                  hasBlindPending().get(value.conversationId, value.replyId) !== undefined;
                if ((taken ? 1 : 0) !== expectedVersion) {
                  throw new RowVersionConflict(`${ref.domain}/${blindKey}`);
                }
              }
              stagedBlindReplies.set(blindKey, JSON.parse(JSON.stringify(value)));
              continue;
            }
            if (expectedVersion !== undefined) {
              const cur = tx.readRow(ref)?.version ?? 0;
              if (cur !== expectedVersion) {
                throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
              }
              if (ref.domain === 'conversations.message' && expectedVersion === 0) {
                const used = findMappedMessage().get(ref.id) || findPendingMessage().get(ref.id);
                if (used) throw new RowVersionConflict(`${ref.domain}/${ref.id}`);
              }
            }
            if (ref.domain === 'owner-inbox.item' && !ownerItemExistedBefore.has(ref.id)) {
              ownerItemExistedBefore.set(ref.id, read.get('owner-inbox.item', ref.id) !== undefined);
            }
            const storedNext = JSON.parse(JSON.stringify(next.value)) as Record<string, unknown>;
            putRow.run(ref.domain, ref.id, next.version, JSON.stringify(storedNext), commitSequence);
            stagedRows.set(rowKey(ref.domain, ref.id), { ref, next: { version: next.version, value: storedNext } });
          }
          for (const event of changes.events ?? []) {
            putEvent.run(event.eventId, commitSequence, JSON.stringify({ ...event, commitSequence }));
            stagedEvents.push(event);
          }
          for (const action of changes.outbox ?? []) {
            putAction.run(action.actionId, action.commandId, action.kind, JSON.stringify(action.payload), commitSequence);
          }
          db.exec('RELEASE domain_changes');
          changed = true;
        } catch (error) {
          // A conditional write may fail after earlier changes in the same decision.
          if (db.isTransaction) db.exec('ROLLBACK TO domain_changes; RELEASE domain_changes');
          throw error;
        }
      },
      saveReceipt(key, record: StoredReceipt) {
        const storedCommand = redactCommandForReceipt(command);
        putReceipt.run(...keyValues(key), record.requestDigest, JSON.stringify(storedCommand), JSON.stringify(caller),
          JSON.stringify(record.receipt), commitSequence);
        changed = true;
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

    const nowMs = (options.now ?? Date.now)();
    publishStagedMemory(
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
    );
    return { result, changed: true };
  }

  function findRowEffective<T>(
    stagedRows: ReadonlyMap<string, { ref: RowRef; next: VersionedRow }>,
    readEffective: (ref: RowRef) => VersionedRow | undefined,
    domain: string,
    predicate: (value: T) => boolean,
    fallbackSql?: () => { value_json?: unknown } | undefined,
  ): T | undefined {
    for (const item of stagedRows.values()) {
      if (item.ref.domain === domain && predicate(item.next.value as unknown as T)) {
        return item.next.value as unknown as T;
      }
    }
    const rawFound = fallbackSql?.();
    if (rawFound?.value_json !== undefined) {
      return JSON.parse(String(rawFound.value_json)) as T;
    }
    return undefined;
  }

  function resolveRecordScope(worldId: string, record: unknown, roleId?: string,
    effective?: (ref: RowRef) => VersionedRow | undefined): ExecutionScope {
    if (record && typeof record === 'object' && 'scope' in record && typeof (record as { scope?: unknown }).scope === 'string') {
      return readExecutionScope(worldId, record as Parameters<typeof readExecutionScope>[1]);
    }
    if (roleId && effective) {
      const worker = effective({ domain: 'organization.worker', id: roleId })?.value as
        { scope?: string; worldId?: string; scopeId?: string } | undefined;
      if (worker?.scope === 'node' && typeof worker.scopeId === 'string') {
        return { scope: 'node', worldId: worker.worldId ?? worldId, scopeId: worker.scopeId };
      }
      const role = effective({ domain: 'organization.role', id: roleId })?.value as
        { scope?: string; worldId?: string; scopeId?: string } | undefined;
      if (role?.scope === 'node' && typeof role.scopeId === 'string') {
        return { scope: 'node', worldId: role.worldId ?? worldId, scopeId: role.scopeId };
      }
    }
    return { scope: 'world', worldId };
  }

  function resolveMessageSourceRef(
    stagedRows: ReadonlyMap<string, { ref: RowRef; next: VersionedRow }>,
    readEffective: (ref: RowRef) => VersionedRow | undefined,
    messageId: string,
  ): RecordSourceRef | undefined {
    const mapped = findMappedMessage().get(messageId) as {
      holder_device_id?: unknown; holder_instance_id?: unknown; source_id?: unknown; record_id?: unknown;
    } | undefined;
    if (mapped) {
      return {
        holder: { deviceId: String(mapped.holder_device_id), instanceId: String(mapped.holder_instance_id) },
        sourceId: String(mapped.source_id),
        recordId: String(mapped.record_id),
      };
    }
    const pending = findPendingMessage().get(messageId) as {
      holder_device_id?: unknown; holder_instance_id?: unknown; source_id?: unknown; record_id?: unknown;
    } | undefined;
    if (pending) {
      return {
        holder: { deviceId: String(pending.holder_device_id), instanceId: String(pending.holder_instance_id) },
        sourceId: String(pending.source_id),
        recordId: String(pending.record_id),
      };
    }
    const origin = readEffective({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
    if (!origin) return undefined;
    if (origin.causeKind === 'assignment' && origin.causeId) {
      const a = readEffective({ domain: 'assignments.assignment', id: origin.causeId })?.value as Assignment | undefined;
      if (a?.origin.messageId === messageId && sameWorld(a.origin.role, world)) {
        const holder = holderOf(a.origin.role);
        return { holder, sourceId: a.assignmentId, recordId: originalId({ holder, sourceId: a.assignmentId }) };
      }
      const d = findRowEffective<Delivery>(
        stagedRows, readEffective, 'assignments.delivery',
        val => val.mail.messageId === messageId,
        () => findDeliveryByMsg().get(messageId) as { value_json?: unknown } | undefined,
      );
      if (d && sameWorld(d.mail.role, world)) {
        const holder = holderOf(d.mail.role);
        return { holder, sourceId: d.deliveryId, recordId: originalId({ holder, sourceId: d.deliveryId }) };
      }
    }
    const holder = holderOf(world);
    return { holder, sourceId: origin.messageId, recordId: originalId({ holder, sourceId: origin.messageId }) };
  }

  function publishStagedMemory(
    commitSequence: number,
    nowMs: number,
    caller: AuthenticatedCaller,
    command: WireCommandEnvelope,
    stagedRows: ReadonlyMap<string, { ref: RowRef; next: VersionedRow }>,
    stagedEvents: readonly Omit<ActivityEvent, 'commitSequence'>[],
    stagedBlindReplies: ReadonlyMap<string, BlindReplyView>,
    ownerItemExistedBefore: ReadonlyMap<string, boolean>,
    sourceHints: ReadonlyMap<string, MemorySourceContext>,
    readEffective: (ref: RowRef) => VersionedRow | undefined,
  ): void {
    const canonTuple = (wId: string, key: string) => JSON.stringify([wId, key]);

    // Categorize all facts for deterministic ordinal allocation.
    const msgCreates: { sortKey: string; ref: RowRef; value: Message }[] = [];
    const roundReplyCreates: { sortKey: string; ref: RowRef; value: Record<string, unknown>; attemptId: string }[] = [];
    const blindCreates: { sortKey: string; key: string; value: BlindReplyView }[] = [];
    const ownerItemCreates: { sortKey: string; ref: RowRef; value: Record<string, unknown> }[] = [];
    const otherChanges: { sortKey: string; domain: string; id: string; itemIdUpdate?: string }[] = [];

    for (const { ref, next } of stagedRows.values()) {
      if (ref.domain === 'conversations.message') {
        if (!hasEntry().get('message', world.worldId, ref.id) && !findPendingMessage().get(ref.id)) {
          msgCreates.push({ sortKey: canonTuple(world.worldId, ref.id), ref, value: next.value as unknown as Message });
          continue;
        }
      } else if (ref.domain === 'execution.finalEvidence' && next.value.kind === 'reply') {
        const round = next.value.round as RoundRef | undefined;
        const entryKey = JSON.stringify([round?.attemptId ?? '', ref.id]);
        if (round && !hasEntry().get('roundReply', world.worldId, entryKey)) {
          roundReplyCreates.push({ sortKey: canonTuple(world.worldId, entryKey), ref, value: next.value, attemptId: round.attemptId });
          continue;
        }
      } else if (ref.domain === 'owner-inbox.item') {
        const existed = ownerItemExistedBefore.get(ref.id) ?? false;
        if (!existed && !hasEntry().get('ownerItem', world.worldId, ref.id)) {
          ownerItemCreates.push({ sortKey: canonTuple(world.worldId, ref.id), ref, value: next.value });
          continue;
        }
        otherChanges.push({ sortKey: canonTuple(ref.domain, ref.id), domain: ref.domain, id: ref.id, itemIdUpdate: ref.id });
        continue;
      }
      if (ref.domain !== 'memory.original' && ref.domain !== 'memory.relation') {
        otherChanges.push({ sortKey: canonTuple(ref.domain, ref.id), domain: ref.domain, id: ref.id });
      }
    }
    for (const [key, value] of stagedBlindReplies.entries()) {
      blindCreates.push({ sortKey: canonTuple(world.worldId, key), key, value });
    }
    for (const ev of stagedEvents) {
      otherChanges.push({ sortKey: canonTuple('event', ev.eventId), domain: 'event', id: ev.eventId });
    }

    msgCreates.sort((a, b) => compareByteOrder(a.sortKey, b.sortKey));
    roundReplyCreates.sort((a, b) => compareByteOrder(a.sortKey, b.sortKey));
    blindCreates.sort((a, b) => compareByteOrder(a.sortKey, b.sortKey));
    ownerItemCreates.sort((a, b) => compareByteOrder(a.sortKey, b.sortKey));
    otherChanges.sort((a, b) => compareByteOrder(a.sortKey, b.sortKey));

    let nextOrdinal = 0;
    const msgOrdinals = new Map<string, number>();
    for (const item of msgCreates) msgOrdinals.set(item.ref.id, nextOrdinal++);
    const replyOrdinals = new Map<string, number>();
    for (const item of roundReplyCreates) replyOrdinals.set(item.ref.id, nextOrdinal++);
    const blindOrdinals = new Map<string, number>();
    for (const item of blindCreates) blindOrdinals.set(item.key, nextOrdinal++);
    const ownerOrdinals = new Map<string, number>();
    for (const item of ownerItemCreates) ownerOrdinals.set(item.ref.id, nextOrdinal++);
    const otherOrdinals = new Map<string, number>();
    for (const item of otherChanges) otherOrdinals.set(item.sortKey, nextOrdinal++);

    // Record canonical ordinal indices across all 5 fact categories cleanly.
    for (const item of msgCreates) {
      putFactOrdinal().run('conversations.message', item.ref.id, commitSequence, msgOrdinals.get(item.ref.id)!);
    }
    for (const item of roundReplyCreates) {
      putFactOrdinal().run(
        'execution.finalEvidence',
        JSON.stringify([item.attemptId, item.ref.id]),
        commitSequence,
        replyOrdinals.get(item.ref.id)!,
      );
    }
    for (const item of blindCreates) {
      putFactOrdinal().run(
        'conversations.blindReply',
        JSON.stringify([item.value.conversationId, item.value.replyId]),
        commitSequence,
        blindOrdinals.get(item.key)!,
      );
    }

    // Owner inbox items belong to the owner-inbox domain; persist their entry & update positions directly.
    for (const item of ownerItemCreates) {
      const ord = ownerOrdinals.get(item.ref.id)!;
      const val = item.value;
      const roleObj = val.sourceRole as RoleAddress | undefined;
      const occurred = typeof val.createdAtMs === 'number' ? val.createdAtMs : nowMs;
      const convId = typeof val.conversationId === 'string' ? val.conversationId : null;
      const roleId = roleObj?.roleId ?? null;
      putEntry().run(
        'ownerItem', world.worldId, item.ref.id, null, convId, null, roleId, occurred,
        commitSequence, ord, commitSequence, ord, commitSequence, ord,
      );
      putFactOrdinal().run('owner-inbox.item', item.ref.id, commitSequence, ord);
    }
    for (const item of otherChanges) {
      const ord = otherOrdinals.get(item.sortKey)!;
      putFactOrdinal().run(item.domain, item.id, commitSequence, ord);
      if (item.itemIdUpdate !== undefined) {
        updateEntryPos().run(commitSequence, ord, world.worldId, item.itemIdUpdate);
      }
    }

    // Build all memory publications from staged rows.
    const publications: PreparedPublication[] = [];
    const extractionFailures: { pending: Omit<PreparedPublication, 'record' | 'relations'> & { errorMessage: string; recordId: string; holder: InstanceAddress; sourceId: string } }[] = [];

    const callerSession = (caller as AuthenticatedCaller & { session?: {
      role?: RoleAddress; scope?: ExecutionScope['scope']; worldId?: string; scopeId?: string;
      tree?: Record<string, unknown>;
    } }).session;

    // Track reveal deliveries created in this transaction so revealed mail gets mapped.
    const revealByMessageId = new Map<string, { conversationId: string; replyId: string }>();
    for (const { ref, next } of stagedRows.values()) {
      if (ref.domain === 'conversations.revealDelivery') {
        const rd = next.value as { conversationId?: unknown; replyId?: unknown; mail?: { messageId?: unknown } };
        if (typeof rd.mail?.messageId === 'string' && typeof rd.conversationId === 'string' && typeof rd.replyId === 'string') {
          revealByMessageId.set(rd.mail.messageId, { conversationId: rd.conversationId, replyId: rd.replyId });
        }
      }
    }

    const messageOccurredMs = new Map<string, number>();

    // (1) Messages
    for (const { ref, value: mail } of msgCreates) {
      const ordinal = msgOrdinals.get(ref.id)!;
      const hint = sourceHints.get(mail.messageId);
      const occurredAtMs = hint?.occurredAtMs ?? nowMs;
      messageOccurredMs.set(mail.messageId, occurredAtMs);

      const correction = readEffective({ domain: 'conversations.correction', id: mail.messageId })?.value as Correction | undefined;
      if (correction) {
        const holder = holderOf(correction.message.role);
        const scope = resolveRecordScope(world.worldId, mail, correction.message.role.roleId, readEffective);
        const rec = originalRecord({
          ...scope, holder, sourceId: correction.message.messageId, kind: 'correction',
          role: correction.message.role, author: mail.sender, commandId: mail.commandId,
          occurredAtMs, body: mail.body, conversationId: mail.conversationId,
          round: correction.originalAction.round, settingsVersion: correction.originalAction.settingsVersion,
          ...(mail.causeId !== undefined && { causeId: mail.causeId }),
        });
        const rel = explicitRelation(rec.recordId, 'corrects', originalId(correction.originalAction));
        const rev = revealByMessageId.get(mail.messageId);
        publications.push({
          category: 'correction',
          pendingId: JSON.stringify(['message', mail.messageId]),
          record: rec,
          relations: [rel],
          scope,
          roleId: correction.message.role.roleId,
          conversationId: mail.conversationId,
          messageId: mail.messageId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ordinal,
          pendingPayload: { kind: 'correction', occurredAtMs, commandId: mail.commandId },
          messageMap: {
            messageId: mail.messageId, recordId: rec.recordId, holder, sourceId: rec.sourceId,
            conversationId: mail.conversationId, authorKind: mail.sender.kind, authorSubjectId: mail.sender.subjectId,
            roleId: correction.message.role.roleId, scope, occurredAtMs, commandId: mail.commandId,
            memberVersion: mail.memberVersion, causeKind: mail.causeKind, causeId: mail.causeId,
            replyConversationId: rev?.conversationId, replyId: rev?.replyId,
            commitSequence, ordinal,
          },
          memoryEntry: {
            category: 'message', worldId: world.worldId, entryKey: mail.messageId, recordId: rec.recordId,
            conversationId: mail.conversationId, roleId: correction.message.role.roleId,
            occurredAtMs, createdCommitSequence: commitSequence, createdOrdinal: ordinal,
          },
        } as PreparedPublication);
        continue;
      }

      const delivery = findRowEffective<Delivery>(
        stagedRows, readEffective, 'assignments.delivery',
        val => val.mail.messageId === mail.messageId,
        () => findDeliveryByMsg().get(mail.messageId) as { value_json?: unknown } | undefined,
      );
      if (delivery && sameWorld(delivery.mail.role, world) && delivery.commandId === mail.commandId) {
        const holder = holderOf(delivery.mail.role);
        const role = sameWorld(delivery.sender.role, delivery.mail.role) ? delivery.sender.role : delivery.mail.role;
        const scope = resolveRecordScope(world.worldId, mail, role.roleId, readEffective);
        const rec = originalRecord({
          ...scope, holder, sourceId: delivery.deliveryId, kind: 'delivery',
          role, author: delivery.initiator, commandId: mail.commandId, occurredAtMs,
          body: mail.body, conversationId: mail.conversationId,
          ...(delivery.sender.round && { round: delivery.sender.round }),
          ...(mail.causeId !== undefined && { causeId: mail.causeId }),
        });
        const rel = explicitRelation(rec.recordId, 'dispatchDelivery', originalId({ holder: delivery.mail.role, sourceId: delivery.assignmentId }));
        publications.push({
          category: 'delivery',
          pendingId: JSON.stringify(['message', mail.messageId]),
          record: rec,
          relations: [rel],
          scope,
          roleId: role.roleId,
          conversationId: mail.conversationId,
          messageId: mail.messageId,
          attemptId: delivery.sender.round?.attemptId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ordinal,
          pendingPayload: { kind: 'delivery', occurredAtMs, deliveryId: delivery.deliveryId, assignmentId: delivery.assignmentId, commandId: mail.commandId },
          messageMap: {
            messageId: mail.messageId, recordId: rec.recordId, holder, sourceId: rec.sourceId,
            conversationId: mail.conversationId, authorKind: mail.sender.kind, authorSubjectId: mail.sender.subjectId,
            roleId: role.roleId, scope, occurredAtMs, commandId: mail.commandId,
            memberVersion: mail.memberVersion, causeKind: mail.causeKind, causeId: mail.causeId,
            commitSequence, ordinal,
          },
          memoryEntry: {
            category: 'message', worldId: world.worldId, entryKey: mail.messageId, recordId: rec.recordId,
            conversationId: mail.conversationId, roleId: role.roleId,
            occurredAtMs, createdCommitSequence: commitSequence, createdOrdinal: ordinal,
          },
        });
        continue;
      }

      const dispatch = findRowEffective<Assignment>(
        stagedRows, readEffective, 'assignments.assignment',
        val => val.origin.messageId === mail.messageId,
        () => findAssignmentByMsg().get(mail.messageId) as { value_json?: unknown } | undefined,
      );
      if (dispatch && sameWorld(dispatch.origin.role, world) && dispatch.dispatchCommandId === mail.commandId) {
        const holder = holderOf(dispatch.origin.role);
        const scope = resolveRecordScope(world.worldId, dispatch, dispatch.origin.role.roleId, readEffective);
        const rec = originalRecord({
          ...scope, holder, sourceId: dispatch.assignmentId, kind: 'assignment',
          role: dispatch.origin.role, author: mail.sender, commandId: mail.commandId, occurredAtMs,
          body: mail.body, conversationId: mail.conversationId,
          ...(hint?.round && { round: hint.round as RoundRef }),
          ...(hint?.settingsVersion && { settingsVersion: hint.settingsVersion }),
          ...(mail.causeId !== undefined && { causeId: mail.causeId }),
        });
        publications.push({
          category: 'assignment',
          pendingId: JSON.stringify(['message', mail.messageId]),
          record: rec,
          relations: [],
          scope,
          roleId: dispatch.origin.role.roleId,
          conversationId: mail.conversationId,
          messageId: mail.messageId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ordinal,
          pendingPayload: { kind: 'assignment', occurredAtMs, assignmentId: dispatch.assignmentId, commandId: mail.commandId },
          messageMap: {
            messageId: mail.messageId, recordId: rec.recordId, holder, sourceId: rec.sourceId,
            conversationId: mail.conversationId, authorKind: mail.sender.kind, authorSubjectId: mail.sender.subjectId,
            roleId: dispatch.origin.role.roleId, scope, occurredAtMs, commandId: mail.commandId,
            memberVersion: mail.memberVersion, causeKind: mail.causeKind, causeId: mail.causeId,
            commitSequence, ordinal,
          },
          memoryEntry: {
            category: 'message', worldId: world.worldId, entryKey: mail.messageId, recordId: rec.recordId,
            conversationId: mail.conversationId, roleId: dispatch.origin.role.roleId,
            occurredAtMs, createdCommitSequence: commitSequence, createdOrdinal: ordinal,
          },
        });
        continue;
      }

      // Resolve role without fabricating 'raw' on zero-local-role mail.
      const approval = mail.causeKind === 'action' && mail.causeId && !mail.recipients.length
        ? readEffective({ domain: 'approvals.action', id: mail.causeId })?.value as ManagedAction | undefined
        : undefined;
      const actionOrigin = approval?.binding.mailbox.conversationId === mail.conversationId
        ? approval.binding.originalAction : undefined;
      const localRecipient = mail.recipients.find(r => sameWorld(r, world));
      const role: RoleAddress | undefined = actionOrigin?.round.role
        ?? (mail.sender.kind === 'role' && sameWorld(mail.sender, world)
          ? { ...world, roleId: mail.sender.subjectId }
          : localRecipient);
      if (!role && !sameWorld(mail.sender, world) && !approval) continue;

      let round = (actionOrigin?.round ?? hint?.round) as RoundRef | undefined;
      let settingsVersion = actionOrigin?.settingsVersion ?? hint?.settingsVersion;
      if (!round && role && callerSession && isDeepStrictEqual(callerSession.role, role)) {
        const attemptId = readEffective({ domain: 'occupancy.current', id: role.roleId })?.value.attemptId;
        const attempt = typeof attemptId === 'string'
          ? readEffective({ domain: 'occupancy.attempt', id: attemptId })?.value as RoundAttempt | undefined
          : undefined;
        if (attempt && !attempt.terminalSourceId && isDeepStrictEqual(attempt.tree, callerSession.tree) &&
            isDeepStrictEqual(attempt.binding.round.role, role)) {
          round = attempt.binding.round;
          settingsVersion = attempt.binding.settingsVersion;
        }
      }

      let replyTo = hint?.replyTo;
      if (!replyTo && command.method === 'assignments.returnForRework' && command.params?.messageId === mail.messageId &&
          typeof command.params.assignmentId === 'string') {
        const assignment = readEffective({ domain: 'assignments.assignment', id: command.params.assignmentId })?.value as Assignment | undefined;
        if (assignment) {
          replyTo = { holder: holderOf(assignment.origin.role), sourceId: assignment.assignmentId };
        }
      }
      if (!replyTo && mail.causeKind === 'message' && mail.causeId) {
        replyTo = resolveMessageSourceRef(stagedRows, readEffective, mail.causeId);
      }

      const holder = role ? holderOf(role) : holderOf(world);
      const scope = resolveRecordScope(world.worldId, mail, role?.roleId, readEffective);
      const rec = originalRecord({
        ...scope,
        holder,
        sourceId: mail.messageId,
        kind: replyTo ? 'reply' : 'message',
        ...(role && { role }),
        author: mail.sender,
        commandId: mail.commandId,
        occurredAtMs,
        body: mail.body,
        conversationId: mail.conversationId,
        ...(round && { round }),
        ...(settingsVersion !== undefined && { settingsVersion }),
        ...(mail.causeId !== undefined && { causeId: mail.causeId }),
      });
      const relations = replyTo ? [explicitRelation(rec.recordId, 'reply', originalId(replyTo))] : [];
      const rev = revealByMessageId.get(mail.messageId);
      publications.push({
        category: 'message',
        pendingId: JSON.stringify(['message', mail.messageId]),
        record: rec,
        relations,
        scope,
        roleId: role?.roleId,
        conversationId: mail.conversationId,
        messageId: mail.messageId,
        attemptId: round?.attemptId,
        createdCommitSequence: commitSequence,
        createdOrdinal: ordinal,
        pendingPayload: {
          kind: 'message', occurredAtMs, commandId: mail.commandId,
          ...(role && { role }),
          ...(round && { round }),
          ...(settingsVersion !== undefined && { settingsVersion }),
          ...(replyTo && { replyTo }),
        },
        messageMap: {
          messageId: mail.messageId, recordId: rec.recordId, holder, sourceId: rec.sourceId,
          conversationId: mail.conversationId, authorKind: mail.sender.kind, authorSubjectId: mail.sender.subjectId,
          roleId: role?.roleId, scope, occurredAtMs, commandId: mail.commandId,
          memberVersion: mail.memberVersion, causeKind: mail.causeKind, causeId: mail.causeId,
          replyConversationId: rev?.conversationId, replyId: rev?.replyId,
          commitSequence, ordinal,
        },
        memoryEntry: {
          category: 'message', worldId: world.worldId, entryKey: mail.messageId, recordId: rec.recordId,
          conversationId: mail.conversationId, roleId: role?.roleId,
          occurredAtMs, createdCommitSequence: commitSequence, createdOrdinal: ordinal,
        },
      });
    }

    // (2) Round replies (execution.finalEvidence with kind='reply') and round sources (memory.roundSource)
    for (const { ref, value, attemptId } of roundReplyCreates) {
      const ordinal = replyOrdinals.get(ref.id)!;
      const source = value as unknown as OriginalSource & {
        kind: 'reply'; body: string; conversationId?: string; occurredAtMs: number; replyTo?: SourceKey;
      };
      const scope = resolveRecordScope(world.worldId, source, source.round.role.roleId, readEffective);
      const replyTarget = source.replyTo ?? (source.causeId ? resolveMessageSourceRef(stagedRows, readEffective, source.causeId) : undefined);
      const rec = originalRecord({
        ...scope,
        holder: holderOf(source.holder),
        sourceId: source.sourceId,
        kind: 'reply',
        role: source.round.role,
        author: { ...world, kind: 'role', subjectId: source.round.role.roleId },
        commandId: source.commandId,
        occurredAtMs: typeof source.occurredAtMs === 'number' ? source.occurredAtMs : nowMs,
        body: source.body,
        ...(source.conversationId !== undefined && { conversationId: source.conversationId }),
        round: source.round,
        settingsVersion: source.settingsVersion,
        ...(source.originalRef !== undefined && { originalRef: source.originalRef }),
        ...(source.causeId !== undefined && { causeId: source.causeId }),
      });
      const relations = replyTarget ? [explicitRelation(rec.recordId, 'reply', originalId(replyTarget))] : [];
      publications.push({
        category: 'roundReply',
        pendingId: JSON.stringify(['roundReply', source.sourceId]),
        record: rec,
        relations,
        scope,
        roleId: source.round.role.roleId,
        conversationId: source.conversationId,
        attemptId,
        createdCommitSequence: commitSequence,
        createdOrdinal: ordinal,
        pendingPayload: { kind: 'roundReply', sourceId: source.sourceId, ...(replyTarget && { replyTo: replyTarget }), commandId: source.commandId },
        memoryEntry: {
          category: 'roundReply', worldId: world.worldId, entryKey: JSON.stringify([attemptId, source.sourceId]),
          recordId: rec.recordId, conversationId: source.conversationId, attemptId,
          roleId: source.round.role.roleId, occurredAtMs: rec.occurredAtMs,
          createdCommitSequence: commitSequence, createdOrdinal: ordinal,
        },
      });
    }

    for (const { ref, next } of stagedRows.values()) {
      if (ref.domain === 'memory.roundSource') {
        const source = next.value as unknown as OriginalSource;
        if (read.get('memory.original', originalId({ holder: holderOf(source.holder), sourceId: source.sourceId }))) continue;
        const ev = readEffective({ domain: 'execution.finalEvidence', id: source.sourceId })?.value as
          (OriginalSource & {
            kind: 'action' | 'result'; body: string; occurredAtMs: number; conversationId?: string;
            author?: MessageAuthor; replyTo?: SourceKey; approvalAction?: SourceKey;
          }) | undefined;
        if (!ev) {
          const scope = resolveRecordScope(world.worldId, source, source.round?.role?.roleId, readEffective);
          const recId = originalId({ holder: holderOf(source.holder), sourceId: source.sourceId });
          extractionFailures.push({
            pending: {
              category: 'roundSource',
              pendingId: JSON.stringify(['roundSource', source.sourceId]),
              recordId: recId,
              holder: holderOf(source.holder),
              sourceId: source.sourceId,
              scope,
              roleId: source.round.role.roleId,
              attemptId: source.round.attemptId,
              createdCommitSequence: commitSequence,
              createdOrdinal: otherOrdinals.get(canonTuple(ref.domain, ref.id)) ?? 0,
              pendingPayload: { kind: 'roundSource', sourceId: source.sourceId },
              errorMessage: `Missing source execution.finalEvidence/${source.sourceId}`,
            },
          });
          continue;
        }
        const scope = resolveRecordScope(world.worldId, ev, source.round?.role?.roleId, readEffective);
        const rec = originalRecord({
          ...scope,
          holder: holderOf(source.holder),
          sourceId: source.sourceId,
          kind: ev.kind,
          role: source.round.role,
          author: ev.author ?? { ...world, kind: 'role', subjectId: source.round.role.roleId },
          commandId: source.commandId,
          occurredAtMs: ev.occurredAtMs,
          body: ev.body,
          ...(ev.conversationId !== undefined && { conversationId: ev.conversationId }),
          round: source.round,
          settingsVersion: source.settingsVersion,
          ...(source.originalRef !== undefined && { originalRef: source.originalRef }),
          ...(source.causeId !== undefined && { causeId: source.causeId }),
        });
        const link = ev.approvalAction
          ? explicitRelation(rec.recordId, 'approvalAction', originalId(ev.approvalAction))
          : ev.replyTo ? explicitRelation(rec.recordId, 'reply', originalId(ev.replyTo)) : undefined;
        const ord = otherOrdinals.get(canonTuple(ref.domain, ref.id)) ?? 0;
        publications.push({
          category: 'roundSource',
          pendingId: JSON.stringify(['roundSource', source.sourceId]),
          record: rec,
          relations: link ? [link] : [],
          scope,
          roleId: source.round.role.roleId,
          conversationId: ev.conversationId,
          attemptId: source.round.attemptId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ord,
          pendingPayload: { kind: 'roundSource', sourceId: source.sourceId },
        });
      }

      if (ref.domain === 'approvals.approval') {
        const approval = next.value as unknown as Approval;
        const action = readEffective({ domain: 'approvals.action', id: approval.actionId })?.value as ManagedAction | undefined;
        if (next.version > 1 || (action && read.get(
          'memory.original',
          originalId({ holder: holderOf(action.binding.mailbox.role), sourceId: approval.approvalId }),
        ))) continue;
        const mailId = action?.binding.mailbox.messageId;
        const mail = mailId ? readEffective({ domain: 'conversations.message', id: mailId })?.value as Message | undefined : undefined;
        const ord = otherOrdinals.get(canonTuple(ref.domain, ref.id)) ?? 0;
        if (!action || !mail) {
          const holder = holderOf(action?.binding.mailbox.role ?? world);
          const scope = action ? resolveRecordScope(world.worldId, action.binding, action.binding.originalAction.round.role.roleId, readEffective) : { scope: 'world' as const, worldId: world.worldId };
          extractionFailures.push({
            pending: {
              category: 'approval',
              pendingId: JSON.stringify(['approval', approval.approvalId]),
              recordId: originalId({ holder, sourceId: approval.approvalId }),
              holder,
              sourceId: approval.approvalId,
              scope,
              roleId: action?.binding.originalAction.round.role.roleId,
              conversationId: action?.binding.mailbox.conversationId,
              messageId: mailId,
              attemptId: action?.binding.originalAction.round.attemptId,
              createdCommitSequence: commitSequence,
              createdOrdinal: ord,
              pendingPayload: { kind: 'approval', approvalId: approval.approvalId, actionId: approval.actionId },
              errorMessage: !action ? `Missing source approvals.action/${approval.actionId}` : `Missing source conversations.message/${mailId}`,
            },
          });
          continue;
        }
        const source = action.binding.originalAction;
        const occurredAtMs = messageOccurredMs.get(mail.messageId) ??
          (findMappedMessage().get(mail.messageId) as { occurred_at_ms?: number } | undefined)?.occurred_at_ms ?? nowMs;
        const scope = resolveRecordScope(world.worldId, action.binding, source.round.role.roleId, readEffective);
        const holder = holderOf(action.binding.mailbox.role);
        const rec = originalRecord({
          ...scope, holder, sourceId: approval.approvalId, kind: 'approval',
          role: source.round.role, author: mail.sender, commandId: mail.commandId, occurredAtMs,
          body: mail.body, conversationId: action.binding.mailbox.conversationId,
          causeId: source.sourceId, round: source.round, settingsVersion: source.settingsVersion,
        });
        const rel = explicitRelation(rec.recordId, 'approvalAction', originalId(source));
        publications.push({
          category: 'approval',
          pendingId: JSON.stringify(['approval', approval.approvalId]),
          record: rec,
          relations: [rel],
          scope,
          roleId: source.round.role.roleId,
          conversationId: action.binding.mailbox.conversationId,
          attemptId: source.round.attemptId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ord,
          pendingPayload: { kind: 'approval', approvalId: approval.approvalId, actionId: approval.actionId, occurredAtMs },
        });
      }

      if (ref.domain === 'approvals.decision') {
        const decision = next.value as unknown as ApprovalDecision;
        if (decision.outcome !== 'rejected') continue;
        const ownerDec = readEffective({ domain: 'owner.decision', id: decision.decisionId })?.value as
          { decidedAtMs?: number; commandId?: string } | undefined;
        const approval = readEffective({ domain: 'approvals.approval', id: decision.approvalId })?.value as Approval | undefined;
        const action = readEffective({ domain: 'approvals.action', id: decision.actionId })?.value as ManagedAction | undefined;
        if (action && read.get(
          'memory.original',
          originalId({ holder: holderOf(action.binding.mailbox.role), sourceId: decision.decisionId }),
        )) continue;
        const ord = otherOrdinals.get(canonTuple(ref.domain, ref.id)) ?? 0;
        if (!ownerDec || !approval || !action || decision.reason === undefined) {
          const holder = holderOf(action?.binding.mailbox.role ?? world);
          const scope = action ? resolveRecordScope(world.worldId, action.binding, action.binding.originalAction.round.role.roleId, readEffective) : { scope: 'world' as const, worldId: world.worldId };
          extractionFailures.push({
            pending: {
              category: 'rejection',
              pendingId: JSON.stringify(['rejection', decision.decisionId]),
              recordId: originalId({ holder, sourceId: decision.decisionId }),
              holder,
              sourceId: decision.decisionId,
              scope,
              roleId: action?.binding.originalAction.round.role.roleId,
              conversationId: action?.binding.mailbox.conversationId,
              attemptId: action?.binding.originalAction.round.attemptId,
              createdCommitSequence: commitSequence,
              createdOrdinal: ord,
              pendingPayload: { kind: 'rejection', decisionId: decision.decisionId },
              errorMessage: 'Missing source for approval rejection',
            },
          });
          continue;
        }
        const source = action.binding.originalAction;
        const scope = resolveRecordScope(world.worldId, action.binding, source.round.role.roleId, readEffective);
        const holder = holderOf(action.binding.mailbox.role);
        const rec = originalRecord({
          ...scope, holder, sourceId: decision.decisionId, kind: 'rejection',
          role: source.round.role, author: { ...world, kind: 'owner', subjectId: 'owner' },
          commandId: String(ownerDec.commandId ?? command.commandId),
          occurredAtMs: Number(ownerDec.decidedAtMs ?? nowMs),
          body: decision.reason, conversationId: action.binding.mailbox.conversationId,
          causeId: source.sourceId, round: source.round, settingsVersion: source.settingsVersion,
        });
        const rel = explicitRelation(rec.recordId, 'corrects', originalId(source));
        publications.push({
          category: 'rejection',
          pendingId: JSON.stringify(['rejection', decision.decisionId]),
          record: rec,
          relations: [rel],
          scope,
          roleId: source.round.role.roleId,
          conversationId: action.binding.mailbox.conversationId,
          attemptId: source.round.attemptId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ord,
          pendingPayload: { kind: 'rejection', decisionId: decision.decisionId },
        });
      }
    }

    // (3) Private blind replies
    const blinds: PreparedBlind[] = blindCreates.map(({ key, value }) => {
      const ord = blindOrdinals.get(key)!;
      const hint = sourceHints.get(key);
      const occurredAtMs = hint?.occurredAtMs ?? nowMs;
      const holder = holderOf(world);
      let scope: ExecutionScope = { scope: 'world', worldId: world.worldId };
      if (callerSession && callerSession.scope === 'node' && typeof callerSession.scopeId === 'string' &&
          (!value.author || (value.author.kind === 'role' && callerSession.role?.roleId === value.author.subjectId))) {
        scope = { scope: 'node', worldId: world.worldId, scopeId: callerSession.scopeId };
      } else if (value.author.kind === 'role') {
        const roleRow = readEffective({ domain: 'organization.role', id: value.author.subjectId })?.value as
          { scope?: string; scopeId?: string } | undefined;
        if (roleRow?.scope === 'node' && typeof roleRow.scopeId === 'string') {
          scope = { scope: 'node', worldId: world.worldId, scopeId: roleRow.scopeId };
        }
      }
      const recordId = originalId({ holder, sourceId: key });
      return {
        conversationId: value.conversationId,
        replyId: value.replyId,
        recordId,
        holder,
        scope,
        memberVersion: value.memberVersion,
        author: value.author,
        collector: value.collector,
        body: value.body,
        sourceRefs: value.sourceRefs ?? [],
        commandId: value.receipt.commandId,
        occurredAtMs,
        createdCommitSequence: commitSequence,
        createdOrdinal: ord,
      };
    });

    if (!publications.length && !blinds.length && !extractionFailures.length) return;

    const txAdapter = { world, readRow: readEffective };
    const recordPendingSources = (errorMsg: string) => {
      for (const b of blinds) {
        const scopeId = b.scope.scope === 'node' ? b.scope.scopeId : null;
        putPendingBlind().run(
          b.conversationId, b.replyId, b.holder.deviceId, b.holder.instanceId, world.worldId, b.scope.scope, scopeId,
          b.memberVersion, JSON.stringify(b.author), JSON.stringify(b.collector), b.body, JSON.stringify(b.sourceRefs),
          b.commandId, b.occurredAtMs, b.createdCommitSequence, b.createdOrdinal, errorMsg,
        );
        for (const ref of b.sourceRefs) {
          const refRecordId = ref.recordId ?? originalId(ref);
          putBlindRef().run(
            b.conversationId, b.replyId, ref.holder.deviceId, ref.holder.instanceId, ref.sourceId, refRecordId,
            JSON.stringify(b.author), JSON.stringify(b.collector),
          );
        }
        putPendingSource().run(
          JSON.stringify(['blindReply', b.conversationId, b.replyId]),
          'blindReply',
          b.holder.deviceId,
          b.holder.instanceId,
          JSON.stringify([b.conversationId, b.replyId]),
          b.recordId,
          world.worldId,
          b.scope.scope,
          scopeId,
          b.author.kind === 'role' ? b.author.subjectId : null,
          b.conversationId,
          null,
          null,
          b.createdCommitSequence,
          b.createdOrdinal,
          JSON.stringify({ kind: 'blindReply', conversationId: b.conversationId, replyId: b.replyId }),
          errorMsg,
        );
      }
      for (const pub of publications) {
        const scopeId = pub.scope.scope === 'node' ? pub.scope.scopeId : null;
        putPendingSource().run(
          pub.pendingId,
          pub.category,
          pub.record.holder.deviceId,
          pub.record.holder.instanceId,
          pub.record.sourceId,
          pub.record.recordId,
          world.worldId,
          pub.scope.scope,
          scopeId,
          pub.roleId ?? null,
          pub.conversationId ?? null,
          pub.messageId ?? null,
          pub.attemptId ?? null,
          pub.createdCommitSequence,
          pub.createdOrdinal,
          JSON.stringify(pub.pendingPayload),
          errorMsg,
        );
      }
      for (const { pending } of extractionFailures) {
        const scopeId = pending.scope.scope === 'node' ? pending.scope.scopeId : null;
        putPendingSource().run(
          pending.pendingId,
          pending.category,
          pending.holder.deviceId,
          pending.holder.instanceId,
          pending.sourceId,
          pending.recordId,
          world.worldId,
          pending.scope.scope,
          scopeId,
          pending.roleId ?? null,
          pending.conversationId ?? null,
          pending.messageId ?? null,
          pending.attemptId ?? null,
          pending.createdCommitSequence,
          pending.createdOrdinal,
          JSON.stringify(pending.pendingPayload),
          pending.errorMessage,
        );
      }
    };

    db.exec('SAVEPOINT memory_pub');
    try {
      if (extractionFailures.length) {
        throw new Error(extractionFailures[0]!.pending.errorMessage);
      }
      for (const b of blinds) {
        options.onMemoryStage?.({
          stage: 'blindReply',
          sourceId: JSON.stringify([b.conversationId, b.replyId]),
          recordId: b.recordId,
          category: 'blindReply',
        });
        const scopeId = b.scope.scope === 'node' ? b.scope.scopeId : null;
        putBlind().run(
          b.conversationId, b.replyId, b.recordId, b.holder.deviceId, b.holder.instanceId, world.worldId,
          b.scope.scope, scopeId, b.memberVersion, JSON.stringify(b.author), JSON.stringify(b.collector),
          b.body, JSON.stringify(b.sourceRefs), b.commandId, b.occurredAtMs,
          b.createdCommitSequence, b.createdOrdinal, b.createdCommitSequence, b.createdOrdinal,
        );
        for (const ref of b.sourceRefs) {
          const refRecordId = ref.recordId ?? originalId(ref);
          putBlindRef().run(
            b.conversationId, b.replyId, ref.holder.deviceId, ref.holder.instanceId, ref.sourceId, refRecordId,
            JSON.stringify(b.author), JSON.stringify(b.collector),
          );
        }
        putEntry().run(
          'blindReply', world.worldId, JSON.stringify([b.conversationId, b.replyId]), b.recordId,
          b.conversationId, null, b.author.kind === 'role' ? b.author.subjectId : null, b.occurredAtMs,
          b.createdCommitSequence, b.createdOrdinal, b.createdCommitSequence, b.createdOrdinal,
          b.createdCommitSequence, b.createdOrdinal,
        );
      }

      // Phase 1: endpoints & mappings
      for (const pub of publications) {
        const manualKey = JSON.stringify(['memory.original', pub.record.recordId]);
        if (!stagedRows.has(manualKey)) {
          options.onMemoryStage?.({
            stage: 'original',
            sourceId: pub.record.sourceId,
            recordId: pub.record.recordId,
            category: pub.category,
          });
          const changes = appendOriginal(txAdapter, pub.record, []);
          for (const row of changes.rows) {
            const val = JSON.parse(JSON.stringify(row.next.value));
            putRow.run(row.ref.domain, row.ref.id, row.next.version, JSON.stringify(val), commitSequence);
          }
        }
        if (pub.messageMap) {
          const m = pub.messageMap;
          const scopeId = m.scope.scope === 'node' ? m.scope.scopeId : null;
          putMessageMap().run(
            m.messageId, m.recordId, m.holder.deviceId, m.holder.instanceId, m.sourceId, m.conversationId,
            m.authorKind, m.authorSubjectId, m.roleId ?? null, m.scope.scope, scopeId, m.scope.worldId,
            m.occurredAtMs, m.commandId, m.memberVersion, m.causeKind ?? null, m.causeId ?? null,
            m.replyConversationId ?? null, m.replyId ?? null, m.commitSequence, m.ordinal,
          );
        }
        if (pub.memoryEntry) {
          const e = pub.memoryEntry;
          putEntry().run(
            e.category, e.worldId, e.entryKey, e.recordId, e.conversationId ?? null, e.attemptId ?? null,
            e.roleId ?? null, e.occurredAtMs, e.createdCommitSequence, e.createdOrdinal,
            e.createdCommitSequence, e.createdOrdinal, e.createdCommitSequence, e.createdOrdinal,
          );
        }
      }

      // Phase 2: relations
      for (const pub of publications) {
        if (!pub.relations.length) continue;
        options.onMemoryStage?.({
          stage: 'relation',
          sourceId: pub.record.sourceId,
          recordId: pub.record.recordId,
          category: pub.category,
        });
        const relChanges = appendOriginal(txAdapter, pub.record, pub.relations)
          .rows.filter((r: { ref: RowRef }) => r.ref.domain === 'memory.relation');
        for (const row of relChanges) {
          if (!stagedRows.has(JSON.stringify(['memory.relation', row.ref.id]))) {
            putRow.run(row.ref.domain, row.ref.id, row.next.version, JSON.stringify(row.next.value), commitSequence);
          }
        }
      }

      db.exec('RELEASE memory_pub');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK TO memory_pub; RELEASE memory_pub');
      const errMsg = error instanceof Error ? error.message : String(error);
      recordPendingSources(errMsg);
    }
  }

  return { runInActiveTransaction, advance, putRow, putBlind, putBlindRef, putMessageMap, putEntry };
}

/**
 * Publishes pending reconciled entries into committed memory tables, preserving each item's
 * original `createdPosition` while assigning a fresh `publishedPosition` in the current commit,
 * and deletes reconciled rows from pending storage.
 */
export function applyPendingMemoryReconciliation(
  db: DatabaseSync,
  world: WorldAddress,
  tx: WriteTransaction,
  entries: readonly ReconcileMemoryEntry[],
  skipIds: ReadonlySet<string> = new Set(),
): { publishedIds: string[]; failed: { pendingId: string; error: string }[] } {
  const ordered = [...entries]
    .filter(e => !skipIds.has(e.pendingId))
    .sort((a, b) =>
      a.createdCommitSequence - b.createdCommitSequence
      || a.createdOrdinal - b.createdOrdinal
      || compareByteOrder(a.pendingId, b.pendingId));
  if (!ordered.length) return { publishedIds: [], failed: [] };

  const putBlind = db.prepare(`INSERT INTO memory_blind_originals (
    conversation_id, reply_id, record_id, holder_device_id, holder_instance_id, world_id, scope, scope_id,
    member_version, author_json, collector_json, body, source_refs_json, command_id, occurred_at_ms,
    created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(conversation_id, reply_id) DO NOTHING`);
  const putBlindRef = db.prepare(`INSERT OR IGNORE INTO memory_blind_source_refs (
    conversation_id, reply_id, holder_device_id, holder_instance_id, source_id, record_id, author_json, collector_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const putMessageMap = db.prepare(`INSERT INTO memory_message_map (
    message_id, record_id, holder_device_id, holder_instance_id, source_id, conversation_id,
    author_kind, author_subject_id, role_id, scope, scope_id, world_id, occurred_at_ms, command_id,
    member_version, cause_kind, cause_id, reply_conversation_id, reply_id, commit_sequence, ordinal
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(message_id) DO NOTHING`);
  const putEntry = db.prepare(`INSERT INTO memory_entries (
    category, world_id, entry_key, record_id, conversation_id, attempt_id, role_id, occurred_at_ms,
    created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
    updated_commit_sequence, updated_ordinal
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(category, world_id, entry_key) DO NOTHING`);
  const delPendingSource = db.prepare('DELETE FROM memory_pending_sources WHERE pending_id=?');
  const delPendingBlind = db.prepare('DELETE FROM memory_pending_blind_replies WHERE conversation_id=? AND reply_id=?');

  const published: ReconcileMemoryEntry[] = [];
  const failed: { pendingId: string; error: string }[] = [];
  let pubOrdinal = 0;

  // Phase 1: publish endpoints per entry inside individual SAVEPOINTs so one bad item cannot block valid ones.
  for (const item of ordered) {
    const itemOrd = pubOrdinal++;
    db.exec('SAVEPOINT reconcile_item');
    try {
      if (item.blindReply) {
        const b = item.blindReply;
        const recordId = originalId({ holder: holderOf(b.holder), sourceId: JSON.stringify([b.conversationId, b.replyId]) });
        const scopeId = b.scope === 'node' ? b.scopeId ?? null : null;
        putBlind.run(
          b.conversationId, b.replyId, recordId, b.holder.deviceId, b.holder.instanceId, b.worldId,
          b.scope, scopeId, b.memberVersion, JSON.stringify(b.author), JSON.stringify(b.collector),
          b.body, JSON.stringify(b.sourceRefs), b.commandId, b.occurredAtMs,
          item.createdCommitSequence, item.createdOrdinal, tx.commitSequence, itemOrd,
        );
        for (const ref of b.sourceRefs) {
          putBlindRef.run(
            b.conversationId, b.replyId, ref.holder.deviceId, ref.holder.instanceId, ref.sourceId,
            ref.recordId ?? originalId(ref), JSON.stringify(b.author), JSON.stringify(b.collector),
          );
        }
        putEntry.run(
          'blindReply', world.worldId, JSON.stringify([b.conversationId, b.replyId]), recordId,
          b.conversationId, null, b.author.kind === 'role' ? b.author.subjectId : null, b.occurredAtMs,
          item.createdCommitSequence, item.createdOrdinal, tx.commitSequence, itemOrd,
          tx.commitSequence, itemOrd,
        );
        delPendingBlind.run(b.conversationId, b.replyId);
      } else if (item.record) {
        const changes = appendOriginal(tx, item.record, []);
        if (changes.rows.length) tx.apply(changes);
        if (item.message) {
          const m = item.message;
          const scopeId = m.scope === 'node' ? m.scopeId ?? null : null;
          putMessageMap.run(
            m.messageId, item.record.recordId, item.record.holder.deviceId, item.record.holder.instanceId,
            item.record.sourceId, item.conversationId ?? '', m.authorKind, m.authorSubjectId,
            item.roleId ?? null, m.scope, scopeId, m.worldId, m.occurredAtMs ?? item.record.occurredAtMs,
            m.commandId, m.memberVersion, m.causeKind ?? null, m.causeId ?? null,
            m.replyConversationId ?? null, m.replyId ?? null, item.createdCommitSequence, item.createdOrdinal,
          );
          putEntry.run(
            'message', world.worldId, m.messageId, item.record.recordId, item.conversationId ?? null,
            item.attemptId ?? null, item.roleId ?? null, item.record.occurredAtMs,
            item.createdCommitSequence, item.createdOrdinal, tx.commitSequence, itemOrd,
            tx.commitSequence, itemOrd,
          );
        } else if (item.category === 'roundReply') {
          const entryKey = JSON.stringify([item.attemptId ?? '', item.record.sourceId]);
          putEntry.run(
            'roundReply', world.worldId, entryKey, item.record.recordId, item.conversationId ?? null,
            item.attemptId ?? null, item.roleId ?? null, item.record.occurredAtMs,
            item.createdCommitSequence, item.createdOrdinal, tx.commitSequence, itemOrd,
            tx.commitSequence, itemOrd,
          );
        }
      }
      db.exec('RELEASE reconcile_item');
      published.push(item);
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK TO reconcile_item; RELEASE reconcile_item');
      failed.push({ pendingId: item.pendingId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // Phase 2: land relations after all endpoints in this batch are visible.
  const publishedIds: string[] = [];
  for (const item of published) {
    db.exec('SAVEPOINT reconcile_rel');
    try {
      if (item.record && item.relations?.length) {
        const changes = appendOriginal(tx, item.record, item.relations);
        const relRows = changes.rows.filter((r: { ref: RowRef }) => r.ref.domain === 'memory.relation');
        if (relRows.length) tx.apply({ rows: relRows });
      }
      delPendingSource.run(item.pendingId);
      db.exec('RELEASE reconcile_rel');
      publishedIds.push(item.pendingId);
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK TO reconcile_rel; RELEASE reconcile_rel');
      failed.push({ pendingId: item.pendingId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (publishedIds.length > 0) tx.apply({});
  return { publishedIds, failed };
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
          engine.advance.run(seq);
          commitCalledAtMs = monotonicNow(lockAcquiredAtMs);
          db.exec('COMMIT');
          commitReturnedAtMs = monotonicNow(commitCalledAtMs);
          committed = true;
          commitSequence = seq;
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
      if (dirty) engine.advance.run(seq);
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
