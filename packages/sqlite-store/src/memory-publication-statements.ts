import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type {
  BlindReplyView, ExecutionScope, InstanceAddress, Message, MessageAttachment, MessageAuthor, RecordSourceRef, RoleAddress, WorkspaceRef, WorldAddress,
} from '@rawdesk/contracts/base';
import type { MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import type { OriginalRecord, OriginalRelation } from '@rawdesk/contracts/original';
import { sameWorld } from '@rawdesk/conversations/members';
import type { RowRef, VersionedRow } from '@rawdesk/command-runtime/ports';
import { originalId } from '@rawdesk/command-runtime/work-ports';

export interface MemoryStageEvent {
  stage: 'original' | 'relation' | 'blindReply';
  sourceId: string;
  recordId: string;
  category: string;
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
    sender?: MessageAuthor;
    recipients?: readonly RoleAddress[];
    roleIds?: readonly string[];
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

export interface PreparedPublication {
  category: PendingCategory;
  pendingId: string;
  record: OriginalRecord;
  relations: OriginalRelation[];
  scope: ExecutionScope;
  roleId?: string | undefined;
  roleIds: string[];
  conversationId?: string | undefined;
  messageId?: string | undefined;
  attemptId?: string | undefined;
  createdCommitSequence: number;
  createdOrdinal: number;
  messageMap?: {
    messageId: string;
    recordId: string;
    holder: InstanceAddress;
    sourceId: string;
    conversationId: string;
    sender: MessageAuthor;
    recipients: readonly RoleAddress[];
    mentions?: readonly RoleAddress[] | undefined;
    groupId?: string | undefined;
    relationId?: string | undefined;
    workspace?: WorkspaceRef | undefined;
    attachments?: readonly MessageAttachment[] | undefined;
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
}

export interface PreparedBlind {
  conversationId: string;
  replyId: string;
  recordId: string;
  holder: InstanceAddress;
  scope: ExecutionScope;
  memberVersion: number;
  author: MessageAuthor;
  collector: MessageAuthor;
  roleIds: string[];
  body: string;
  sourceRefs: RecordSourceRef[];
  commandId: string;
  occurredAtMs: number;
  createdCommitSequence: number;
  createdOrdinal: number;
}

export type EffectiveReader = (ref: RowRef) => VersionedRow | undefined;

export function holderOf(address: InstanceAddress): InstanceAddress {
  return { deviceId: address.deviceId, instanceId: address.instanceId };
}

export function compareByteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function collectMessageRoleIds(
  world: WorldAddress,
  mail: { sender?: MessageAuthor; recipients?: readonly RoleAddress[] },
  extras: readonly (RoleAddress | undefined)[] = [],
): string[] {
  const roles = new Set<string>();
  if (mail.sender?.kind === 'role' && sameWorld(mail.sender, world) && typeof mail.sender.subjectId === 'string') {
    roles.add(mail.sender.subjectId);
  }
  if (Array.isArray(mail.recipients)) {
    for (const r of mail.recipients) {
      if (r && sameWorld(r, world) && typeof r.roleId === 'string') roles.add(r.roleId);
    }
  }
  for (const extra of extras) {
    if (extra && sameWorld(extra, world) && typeof extra.roleId === 'string') roles.add(extra.roleId);
  }
  return [...roles].sort();
}

export function collectBlindRoleIds(
  readRow: EffectiveReader,
  world: WorldAddress,
  conversationId: string,
  memberVersion: number,
  author: MessageAuthor,
  collector: MessageAuthor,
): string[] {
  const roles = new Set<string>();
  if (author.kind === 'role' && sameWorld(author, world)) roles.add(author.subjectId);
  if (collector.kind === 'role' && sameWorld(collector, world)) roles.add(collector.subjectId);
  const membership = (
    readRow({ domain: 'conversations.membershipVersion', id: JSON.stringify([conversationId, memberVersion]) })?.value
    ?? readRow({ domain: 'conversations.membership', id: conversationId })?.value
  ) as MembershipSnapshot | undefined;
  if (Array.isArray(membership?.members)) {
    for (const member of membership.members) {
      if (member?.kind === 'role' && sameWorld(member, world) && typeof member.subjectId === 'string') {
        roles.add(member.subjectId);
      }
    }
  }
  return [...roles].sort();
}

export function collectOwnerItemRoles(
  world: WorldAddress,
  item: Record<string, unknown>,
  fallbackConvId?: string | null,
): Map<string, string | null> {
  const roles = new Map<string, string | null>();
  const baseConv = typeof item.conversationId === 'string' ? item.conversationId : (fallbackConvId ?? null);
  const sourceRole = item.sourceRole as RoleAddress | undefined;
  if (sourceRole && sameWorld(sourceRole, world) && typeof sourceRole.roleId === 'string') {
    roles.set(sourceRole.roleId, baseConv);
  }
  const recipient = item.recipient as MessageAuthor | undefined;
  if (recipient && recipient.kind === 'role' && sameWorld(recipient, world) && typeof recipient.subjectId === 'string') {
    roles.set(recipient.subjectId, baseConv);
  }
  const responses = item.responses;
  if (Array.isArray(responses)) {
    for (const resp of responses) {
      if (!resp || typeof resp !== 'object') continue;
      const r = resp as { kind?: unknown; invitee?: RoleAddress; mail?: { conversationId?: unknown } };
      if (r.kind === 'forward' && r.invitee && sameWorld(r.invitee, world) && typeof r.invitee.roleId === 'string') {
        const fwdConv = typeof r.mail?.conversationId === 'string' ? r.mail.conversationId : 'owner/' + r.invitee.roleId;
        if (!roles.has(r.invitee.roleId)) roles.set(r.invitee.roleId, fwdConv);
      }
    }
  }
  return roles;
}

export function collectOwnerItemRoleIds(world: WorldAddress, item: Record<string, unknown>): string[] {
  return [...collectOwnerItemRoles(world, item).keys()].sort();
}

const lazy = (db: DatabaseSync, sql: string): (() => StatementSync) => {
  let compiled: StatementSync | undefined;
  return () => (compiled ??= db.prepare(sql));
};

const statementCache = new WeakMap<DatabaseSync, { prepare: DatabaseSync['prepare']; stmts: ReturnType<typeof buildStatements> }>();

function buildStatements(db: DatabaseSync) {
  const putRow = db.prepare(`INSERT INTO current_rows (domain, id, version, value_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(domain, id) DO UPDATE SET version=excluded.version,
    value_json=excluded.value_json, commit_sequence=excluded.commit_sequence`);
  const insertNewRow = db.prepare(`INSERT INTO current_rows (domain, id, version, value_json, commit_sequence)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(domain, id) DO NOTHING`);
  return {
    putRow,
    insertNewRow,
    readRow: lazy(db, 'SELECT version, value_json FROM current_rows WHERE domain=? AND id=?'),
    hasPendingAny: lazy(db, 'SELECT 1 FROM memory_pending_sources LIMIT 1'),
    hasDomainRow: lazy(db, 'SELECT 1 FROM current_rows WHERE domain=? LIMIT 1'),
    hasBlindCommitted: lazy(db, 'SELECT 1 FROM memory_blind_originals WHERE conversation_id=? AND reply_id=?'),
    hasBlindPending: lazy(db, 'SELECT 1 FROM memory_pending_blind_replies WHERE conversation_id=? AND reply_id=?'),
    findMappedMessage: lazy(db, `SELECT world_id, command_id, holder_device_id, holder_instance_id, source_id, record_id, occurred_at_ms
      FROM memory_message_map WHERE message_id=?`),
    findPendingMessage: lazy(db, `SELECT world_id, holder_device_id, holder_instance_id, source_id, record_id, payload_json
      FROM memory_pending_sources WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`),
    hasOriginal: lazy(db, "SELECT 1 FROM current_rows WHERE domain='memory.original' AND id=?"),
    findAssignmentByMsg: lazy(db, `SELECT value_json FROM current_rows WHERE domain='assignments.assignment'
      AND value_json ->> '$.origin.messageId'=?`),
    findDeliveryByMsg: lazy(db, `SELECT value_json FROM current_rows WHERE domain='assignments.delivery'
      AND value_json ->> '$.mail.messageId'=?`),
    hasEntry: lazy(db, 'SELECT 1 FROM memory_entries WHERE category=? AND world_id=? AND entry_key=?'),
    readOwnerItemEntry: lazy(db, `SELECT conversation_id, created_commit_sequence, created_ordinal,
      published_commit_sequence, published_ordinal FROM memory_entries
      WHERE category='ownerItem' AND world_id=? AND entry_key=?`),
    putBlind: lazy(db, `INSERT INTO memory_blind_originals (
      conversation_id, reply_id, record_id, holder_device_id, holder_instance_id, world_id, scope, scope_id,
      member_version, author_json, collector_json, body, source_refs_json, command_id, occurred_at_ms,
      created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(conversation_id, reply_id) DO NOTHING`),
    updateBlindPubOrdinal: lazy(db, `UPDATE memory_blind_originals
      SET published_ordinal=? WHERE conversation_id=? AND reply_id=? AND published_commit_sequence=?`),
    putPendingBlind: lazy(db, `INSERT INTO memory_pending_blind_replies (
      conversation_id, reply_id, record_id, holder_device_id, holder_instance_id, world_id, scope, scope_id,
      member_version, author_json, collector_json, body, source_refs_json, command_id, occurred_at_ms,
      created_commit_sequence, created_ordinal, error_message
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(conversation_id, reply_id) DO NOTHING`),
    putBlindRef: lazy(db, `INSERT OR IGNORE INTO memory_blind_source_refs (
      conversation_id, reply_id, holder_device_id, holder_instance_id, source_id, record_id, author_json, collector_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    putMessageMap: lazy(db, `INSERT INTO memory_message_map (
      message_id, record_id, holder_device_id, holder_instance_id, source_id, conversation_id,
      sender_json, recipients_json, mentions_json, group_id, relation_id, workspace_json, attachments_json,
      author_kind, author_subject_id, role_id, scope, scope_id, world_id, occurred_at_ms, command_id,
      member_version, cause_kind, cause_id, reply_conversation_id, reply_id, commit_sequence, ordinal
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO NOTHING`),
    putEntry: lazy(db, `INSERT INTO memory_entries (
      category, world_id, entry_key, record_id, conversation_id, attempt_id, role_id, occurred_at_ms,
      created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
      updated_commit_sequence, updated_ordinal
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(category, world_id, entry_key) DO NOTHING`),
    putEntryRole: lazy(db, `INSERT INTO memory_entry_roles (
      world_id, role_id, category, entry_key, conversation_id,
      created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
      updated_commit_sequence, updated_ordinal
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(world_id, role_id, category, entry_key) DO NOTHING`),
    updateEntryPos: lazy(db, `UPDATE memory_entries
      SET updated_commit_sequence=?, updated_ordinal=?
      WHERE category='ownerItem' AND world_id=? AND entry_key=?`),
    updateEntryRolePos: lazy(db, `UPDATE memory_entry_roles
      SET updated_commit_sequence=?, updated_ordinal=?
      WHERE world_id=? AND category='ownerItem' AND entry_key=?`),
    upsertEntryRoleUpdate: lazy(db, `INSERT INTO memory_entry_roles (
      world_id, role_id, category, entry_key, conversation_id,
      created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
      updated_commit_sequence, updated_ordinal
    ) VALUES (?, ?, 'ownerItem', ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(world_id, role_id, category, entry_key) DO UPDATE SET
      conversation_id=COALESCE(excluded.conversation_id, memory_entry_roles.conversation_id),
      updated_commit_sequence=excluded.updated_commit_sequence,
      updated_ordinal=excluded.updated_ordinal`),
    putFactOrdinal: lazy(db, `INSERT INTO memory_fact_ordinals (fact_domain, fact_key, commit_sequence, ordinal)
      VALUES (?, ?, ?, ?) ON CONFLICT(fact_domain, fact_key) DO UPDATE SET
      commit_sequence=excluded.commit_sequence, ordinal=excluded.ordinal`),
    putPendingSource: lazy(db, `INSERT INTO memory_pending_sources (
      pending_id, category, holder_device_id, holder_instance_id, source_id, record_id,
      world_id, scope, scope_id, role_id, conversation_id, message_id, attempt_id,
      created_commit_sequence, created_ordinal, payload_json, error_message
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pending_id) DO NOTHING`),
    pendingPayload: lazy(db, 'SELECT payload_json FROM memory_pending_sources WHERE pending_id=?'),
    delPendingSource: lazy(db, 'DELETE FROM memory_pending_sources WHERE pending_id=?'),
    delPendingBlind: lazy(db, 'DELETE FROM memory_pending_blind_replies WHERE conversation_id=? AND reply_id=?'),
  };
}

export type MemoryStatements = ReturnType<typeof buildStatements>;

export function memoryStatements(db: DatabaseSync): MemoryStatements {
  const cached = statementCache.get(db);
  if (cached && cached.prepare === db.prepare) return cached.stmts;
  const stmts = buildStatements(db);
  statementCache.set(db, { prepare: db.prepare, stmts });
  return stmts;
}

export function writeEntryWithRoles(
  stmts: MemoryStatements,
  entry: {
    category: 'message' | 'roundReply' | 'blindReply' | 'ownerItem';
    worldId: string;
    entryKey: string;
    recordId: string | null;
    conversationId?: string | undefined;
    attemptId?: string | undefined;
    roleId?: string | undefined;
    occurredAtMs: number;
    createdCommitSequence: number;
    createdOrdinal: number;
    publishedCommitSequence: number;
    publishedOrdinal: number;
    roleIds: readonly string[];
  },
): void {
  stmts.putEntry().run(
    entry.category, entry.worldId, entry.entryKey, entry.recordId, entry.conversationId ?? null,
    entry.attemptId ?? null, entry.roleId ?? null, entry.occurredAtMs,
    entry.createdCommitSequence, entry.createdOrdinal,
    entry.publishedCommitSequence, entry.publishedOrdinal,
    entry.publishedCommitSequence, entry.publishedOrdinal,
  );
  for (const rId of entry.roleIds) {
    stmts.putEntryRole().run(
      entry.worldId, rId, entry.category, entry.entryKey, entry.conversationId ?? null,
      entry.createdCommitSequence, entry.createdOrdinal,
      entry.publishedCommitSequence, entry.publishedOrdinal,
      entry.publishedCommitSequence, entry.publishedOrdinal,
    );
  }
}

// The letter's own mentions, group, relation, folder and attachments; the mapping keeps them for its chat entry after deletion.
export function letterFields({ mentions, groupId, relationId, workspace, attachments }: Message) {
  return { mentions, groupId, relationId, workspace, attachments };
}

export function writeMessageMapRow(
  stmts: MemoryStatements,
  m: NonNullable<PreparedPublication['messageMap']>,
): void {
  const scopeId = m.scope.scope === 'node' ? m.scope.scopeId : null;
  stmts.putMessageMap().run(
    m.messageId, m.recordId, m.holder.deviceId, m.holder.instanceId, m.sourceId, m.conversationId,
    JSON.stringify(m.sender), JSON.stringify(m.recipients), m.mentions ? JSON.stringify(m.mentions) : null,
    m.groupId ?? null, m.relationId ?? null, m.workspace ? JSON.stringify(m.workspace) : null,
    m.attachments?.length ? JSON.stringify(m.attachments) : null,
    m.authorKind, m.authorSubjectId, m.roleId ?? null, m.scope.scope, scopeId, m.scope.worldId,
    m.occurredAtMs, m.commandId, m.memberVersion, m.causeKind ?? null, m.causeId ?? null,
    m.replyConversationId ?? null, m.replyId ?? null, m.commitSequence, m.ordinal,
  );
}

export function writeBlindReplyRows(
  stmts: MemoryStatements,
  b: {
    conversationId: string;
    replyId: string;
    recordId: string;
    holder: InstanceAddress;
    worldId: string;
    scope: string;
    scopeId?: string | undefined;
    memberVersion: number;
    author: MessageAuthor;
    collector: MessageAuthor;
    body: string;
    sourceRefs: readonly RecordSourceRef[];
    commandId: string;
    occurredAtMs: number;
    createdCommitSequence: number;
    createdOrdinal: number;
    roleIds: readonly string[];
  },
  pubCommitSequence: number,
  pubOrdinal: number,
): void {
  const scopeId = b.scope === 'node' ? b.scopeId ?? null : null;
  stmts.putBlind().run(
    b.conversationId, b.replyId, b.recordId, b.holder.deviceId, b.holder.instanceId, b.worldId,
    b.scope, scopeId, b.memberVersion, JSON.stringify(b.author), JSON.stringify(b.collector),
    b.body, JSON.stringify(b.sourceRefs), b.commandId, b.occurredAtMs,
    b.createdCommitSequence, b.createdOrdinal, pubCommitSequence, pubOrdinal,
  );
  for (const ref of b.sourceRefs) {
    stmts.putBlindRef().run(
      b.conversationId, b.replyId, ref.holder.deviceId, ref.holder.instanceId, ref.sourceId,
      ref.recordId ?? originalId(ref), JSON.stringify(b.author), JSON.stringify(b.collector),
    );
  }
  writeEntryWithRoles(stmts, {
    category: 'blindReply',
    worldId: b.worldId,
    entryKey: JSON.stringify([b.conversationId, b.replyId]),
    recordId: b.recordId,
    conversationId: b.conversationId,
    roleId: b.author.kind === 'role' ? b.author.subjectId : undefined,
    occurredAtMs: b.occurredAtMs,
    createdCommitSequence: b.createdCommitSequence,
    createdOrdinal: b.createdOrdinal,
    publishedCommitSequence: pubCommitSequence,
    publishedOrdinal: pubOrdinal,
    roleIds: b.roleIds,
  });
}

export type PendingSourceInsert = {
  pendingId: string;
  category: PendingCategory;
  holder: InstanceAddress;
  sourceId: string;
  recordId: string;
  worldId: string;
  scope: string;
  scopeId?: string | undefined;
  roleId?: string | undefined;
  conversationId?: string | undefined;
  messageId?: string | undefined;
  attemptId?: string | undefined;
  createdCommitSequence: number;
  createdOrdinal: number;
  pendingPayload: Record<string, unknown>;
  errorMessage: string;
};

export function insertPendingSourceRow(stmts: MemoryStatements, item: PendingSourceInsert): void {
  stmts.putPendingSource().run(
    item.pendingId,
    item.category,
    item.holder.deviceId,
    item.holder.instanceId,
    item.sourceId,
    item.recordId,
    item.worldId,
    item.scope,
    item.scope === 'node' ? item.scopeId ?? null : null,
    item.roleId ?? null,
    item.conversationId ?? null,
    item.messageId ?? null,
    item.attemptId ?? null,
    item.createdCommitSequence,
    item.createdOrdinal,
    JSON.stringify(item.pendingPayload),
    item.errorMessage,
  );
}
