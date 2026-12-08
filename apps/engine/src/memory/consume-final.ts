import type { DatabaseSync } from 'node:sqlite';
import {
  readExecutionScope, type ActivityEvent, type ExecutionScope, type InstanceAddress, type Message, type RecordSourceRef,
  type RoleAddress, type WorldAddress,
} from '@rawdesk/contracts/base';
import { sameWorld } from '@rawdesk/contracts/devices';
import type { Approval, ApprovalDecision, ManagedAction } from '@rawdesk/contracts/approval';
import type { Correction } from '@rawdesk/contracts/intervention';
import type { OriginalRecord, OriginalRelation } from '@rawdesk/contracts/original';
import type { OwnerDecision } from '@rawdesk/contracts/owner';
import type { OriginalSource } from '@rawdesk/contracts/round';
import type { Assignment, Delivery, MailboxRef } from '@rawdesk/contracts/work';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { correctedMatter, type OriginalPort } from '@rawdesk/command-runtime/work-ports';
import { appendOriginal, originalId, originalRecord, type SourceKey } from '@rawdesk/memory/originals';
import { explicitRelation } from '@rawdesk/memory/relations';
import { derivedOriginalsWatermark, type PendingSourceRow } from '@rawdesk/sqlite-store/source-visibility';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import {
  applyPendingMemoryReconciliation, type PendingCategory, type ReconcileMemoryEntry,
} from '@rawdesk/sqlite-store/writer';

type OwnerFields = Pick<OriginalRecord, 'scope' | 'worldId' | 'scopeId'>;
type Context = OwnerFields & { occurredAtMs: number };

export function originalOwnership(worldId: string, fields: OwnerFields): ExecutionScope {
  return readExecutionScope(worldId, fields);
}
export type MailOrigin =
  | { kind: 'message'; role?: RoleAddress; holder?: InstanceAddress; matter?: SourceKey }
  | { kind: 'reply'; role?: RoleAddress; holder?: InstanceAddress; replyTo: SourceKey; matter?: SourceKey }
  | { kind: 'assignment'; assignment: Assignment }
  | { kind: 'delivery'; delivery: Delivery }
  | { kind: 'correction'; correction: Correction; matter?: SourceKey };

export interface FinalEntry {
  record: OriginalRecord;
  relations: OriginalRelation[];
}

export type { PendingSourceRow, ReconcileMemoryEntry };

// An owner's intervention also supplements the original matter, once and never itself.
function entry(source: Omit<OriginalRecord, 'recordId'>, link?: { kind: OriginalRelation['kind']; target: SourceKey },
  matter?: SourceKey): FinalEntry {
  const record = originalRecord(source);
  const relations = link ? [explicitRelation(record.recordId, link.kind, originalId(link.target))] : [];
  const target = matter && originalId(matter);
  if (target && target !== record.recordId && !relations.some(edge => edge.toRecordId === target))
    relations.push(explicitRelation(record.recordId, 'supplements', target));
  return { record, relations };
}

// The letter's original: its dispatch or delivery record, or the letter itself.
export function letterSource(db: DatabaseSync, world: WorldAddress, messageId: string): SourceKey | undefined {
  const mapped = db.prepare(`SELECT holder_device_id, holder_instance_id, source_id FROM memory_message_map WHERE message_id=?`)
    .get(messageId);
  if (mapped) {
    return {
      holder: { deviceId: String(mapped.holder_device_id), instanceId: String(mapped.holder_instance_id) },
      sourceId: String(mapped.source_id),
    };
  }
  const pending = db.prepare(`SELECT holder_device_id, holder_instance_id, source_id FROM memory_pending_sources
    WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`).get(messageId);
  if (pending) {
    return {
      holder: { deviceId: String(pending.holder_device_id), instanceId: String(pending.holder_instance_id) },
      sourceId: String(pending.source_id),
    };
  }
  const mail = db.prepare(`SELECT value_json ->> '$.causeKind' AS kind,value_json ->> '$.causeId' AS cause_id
    FROM current_rows WHERE domain='conversations.message' AND id=?`).get(messageId);
  if (!mail) return;
  let sourceId = messageId;
  if (mail.kind === 'assignment' && mail.cause_id) {
    const assignment = db.prepare(`SELECT id FROM current_rows WHERE domain='assignments.assignment' AND id=?
      AND value_json ->> '$.origin.messageId'=?`).get(mail.cause_id, messageId);
    const work = assignment ?? db.prepare(`SELECT id FROM current_rows WHERE domain='assignments.delivery'
      AND value_json ->> '$.mail.messageId'=?`).get(messageId);
    if (work) sourceId = String(work.id);
  }
  return { holder: { deviceId: world.deviceId, instanceId: world.instanceId }, sourceId };
}

function currentRow(db: DatabaseSync) {
  const read = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  return ({ domain, id }: { domain: string; id: string }) => {
    const row = read.get(domain, id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
  };
}

// The same matter the world writer linked when it first published the owner's text.
function ownerMatter(db: DatabaseSync, world: WorldAddress, message: Message): SourceKey | undefined {
  if (message.sender.kind !== 'owner' || message.causeKind !== 'assignment') return;
  return correctedMatter(world, currentRow(db), message.causeId, () => undefined);
}

export function correctionMatter(db: DatabaseSync, world: WorldAddress, originalAction: OriginalSource): SourceKey | undefined {
  return correctedMatter(world, currentRow(db), originalAction.causeId, id => letterSource(db, world, id));
}

function verifyMail(ref: MailboxRef, message: Message, commandId: string) {
  if (ref.messageId !== message.messageId || ref.conversationId !== message.conversationId ||
      commandId !== message.commandId) throw new Error('Final source refers to another message');
}

function instance({ deviceId, instanceId }: Pick<InstanceAddress, 'deviceId' | 'instanceId'>) {
  return { deviceId, instanceId };
}

// A domain submits its committed message once, with the dispatch/delivery/correction
// that owns it. Support both role-owned and world-owned (zero local role) originals.
export function finalMail(message: Message, origin: MailOrigin, context: Context &
  Pick<OriginalRecord, 'round' | 'settingsVersion'>): FinalEntry {
  const { scope: _scope, worldId: _world, scopeId: _scopeId, ...facts } = context;
  const role = origin.kind === 'assignment' ? origin.assignment.origin.role
    : origin.kind === 'delivery' ? origin.delivery.mail.role
    : origin.kind === 'correction' ? origin.correction.message.role
    : origin.role;
  const worldId = role?.worldId ?? message.worldId ?? message.sender.worldId;
  const mail = {
    ...facts,
    ...originalOwnership(worldId, origin.kind === 'assignment' ? origin.assignment : message),
    body: message.body,
    author: message.sender,
    conversationId: message.conversationId,
    commandId: message.commandId,
    ...(message.causeId !== undefined && { causeId: message.causeId }),
  };
  switch (origin.kind) {
    case 'assignment': {
      const a = origin.assignment;
      verifyMail(a.origin, message, a.dispatchCommandId);
      return entry({ ...mail, kind: origin.kind, holder: instance(a.origin.role), role: a.origin.role,
        sourceId: a.assignmentId });
    }
    case 'delivery': {
      const d = origin.delivery;
      verifyMail(d.mail, message, d.commandId);
      const { round: _mailRound, ...deliveryMail } = mail;
      return entry({ ...deliveryMail, kind: origin.kind, holder: instance(d.mail.role),
        role: sameWorld(d.sender.role, d.mail.role) ? d.sender.role : d.mail.role,
        sourceId: d.deliveryId, author: d.initiator, ...(d.sender.round && { round: d.sender.round }) }, {
        kind: 'dispatchDelivery', target: { holder: d.mail.role, sourceId: d.assignmentId },
      });
    }
    case 'correction': {
      const c = origin.correction;
      verifyMail(c.message, message, c.commandId);
      return entry({ ...mail, kind: origin.kind, holder: instance(c.message.role), role: c.message.role,
        sourceId: c.message.messageId }, { kind: 'corrects', target: c.originalAction }, origin.matter);
    }
    default: {
      const holder = instance(role ?? origin.holder ?? message.sender);
      return entry(
        { ...mail, kind: origin.kind, ...(role && { role }), holder, sourceId: message.messageId },
        origin.kind === 'reply' ? { kind: 'reply', target: origin.replyTo } : undefined, origin.matter,
      );
    }
  }
}

export function missingSourceError(message: string, details: Record<string, unknown> = {}): Error {
  return new Error(message, { cause: { kind: 'missingFinalSource', ...details } });
}

export function isMissingSourceError(error: unknown): boolean {
  return error instanceof Error
    && typeof error.cause === 'object'
    && error.cause !== null
    && (error.cause as { kind?: unknown }).kind === 'missingFinalSource';
}

function readLocalHolder(db: DatabaseSync): InstanceAddress | undefined {
  const row = db.prepare('SELECT device_id, instance_id FROM world_state').get() as
    { device_id?: unknown; instance_id?: unknown } | undefined;
  return row ? { deviceId: String(row.device_id), instanceId: String(row.instance_id) } : undefined;
}

function readLocalWorld(db: DatabaseSync, fallbackWorldId: string): WorldAddress {
  const row = db.prepare('SELECT device_id, instance_id, world_id FROM world_state').get() as
    { device_id?: unknown; instance_id?: unknown; world_id?: unknown } | undefined;
  return {
    deviceId: row ? String(row.device_id) : '',
    instanceId: row ? String(row.instance_id) : '',
    worldId: row ? String(row.world_id) : fallbackWorldId,
  };
}

function collectMessageAudiences(db: DatabaseSync, localWorld: WorldAddress, message: Message): string[] {
  const roles = new Set<string>();
  if (message.sender.kind === 'role' && sameWorld(message.sender, localWorld)) {
    roles.add(message.sender.subjectId);
  }
  for (const r of message.recipients) {
    if (sameWorld(r, localWorld)) roles.add(r.roleId);
  }
  const read = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
  const correction = read.get('conversations.correction', message.messageId) as { value_json?: unknown } | undefined;
  if (correction?.value_json) {
    const corr = JSON.parse(String(correction.value_json)) as Correction;
    if (sameWorld(corr.message.role, localWorld)) roles.add(corr.message.role.roleId);
  }
  const delivery = db.prepare(`SELECT value_json FROM current_rows WHERE domain='assignments.delivery'
    AND json_extract(value_json, '$.mail.messageId')=?`).get(message.messageId) as { value_json?: unknown } | undefined;
  if (delivery?.value_json) {
    const d = JSON.parse(String(delivery.value_json)) as Delivery;
    if (sameWorld(d.mail.role, localWorld)) roles.add(d.mail.role.roleId);
    if (sameWorld(d.sender.role, localWorld)) roles.add(d.sender.role.roleId);
  }
  const dispatch = db.prepare(`SELECT value_json FROM current_rows WHERE domain='assignments.assignment'
    AND json_extract(value_json, '$.origin.messageId')=?`).get(message.messageId) as { value_json?: unknown } | undefined;
  if (dispatch?.value_json) {
    const a = JSON.parse(String(dispatch.value_json)) as Assignment;
    if (sameWorld(a.origin.role, localWorld)) roles.add(a.origin.role.roleId);
    if (a.offeredTo && sameWorld(a.offeredTo, localWorld)) roles.add(a.offeredTo.roleId);
  }
  if (message.causeKind === 'action' && message.causeId && !message.recipients.length) {
    const action = read.get('approvals.action', message.causeId) as { value_json?: unknown } | undefined;
    if (action?.value_json) {
      const a = JSON.parse(String(action.value_json)) as ManagedAction;
      if (a.binding.mailbox.conversationId === message.conversationId && sameWorld(a.binding.originalAction.round.role, localWorld)) {
        roles.add(a.binding.originalAction.round.role.roleId);
      }
    }
  }
  return [...roles].sort();
}

export function committedMail(db: DatabaseSync, messageId: string, sequence: number,
  context: Context & Pick<OriginalRecord, 'round' | 'settingsVersion'> & {
    role?: RoleAddress; replyTo?: SourceKey; holder?: InstanceAddress;
  }): FinalEntry {
  const read = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
  const row = read.get('conversations.message', messageId);
  if (!row) throw missingSourceError('Missing committed message: ' + messageId, { domain: 'conversations.message', id: messageId });
  const message: Message = JSON.parse(String(row.value_json));
  if (message.commitSequence !== sequence || message.messageId !== messageId) {
    throw missingSourceError('Mail does not match its commit: ' + messageId, { domain: 'conversations.message', id: messageId });
  }
  const { role, replyTo, holder, ...fields } = context;
  const worldHolder = holder ?? (role ? instance(role) : readLocalHolder(db));
  const correction = read.get('conversations.correction', messageId);
  const localWorld = readLocalWorld(db, message.worldId ?? message.sender.worldId);
  if (correction) {
    const value: Correction = JSON.parse(String(correction.value_json));
    const matter = correctionMatter(db, localWorld, value.originalAction);
    return finalMail(message, { kind: 'correction', correction: value, ...(matter && { matter }) }, fields);
  }

  const delivery = db.prepare(`SELECT value_json FROM current_rows WHERE domain='assignments.delivery'
    AND json_extract(value_json, '$.mail.messageId')=?`).get(messageId);
  if (delivery) return finalMail(message, { kind: 'delivery', delivery: JSON.parse(String(delivery.value_json)) }, fields);
  const dispatch = db.prepare(`SELECT value_json FROM current_rows WHERE domain='assignments.assignment'
    AND json_extract(value_json, '$.origin.messageId')=?`).get(messageId);
  if (dispatch) return finalMail(message, { kind: 'assignment', assignment: JSON.parse(String(dispatch.value_json)) }, fields);

  // A rework message points back to the assignment named by the committed request.
  const rework = db.prepare(`SELECT request_json ->> '$.params.assignmentId' AS assignmentId FROM command_receipts
    WHERE commit_sequence=? AND command_id=? AND request_json ->> '$.method'='assignments.returnForRework'
      AND request_json ->> '$.params.messageId'=?`).get(sequence, message.commandId, messageId);
  if (rework) {
    if (typeof rework.assignmentId !== 'string') {
      throw missingSourceError('Missing rework assignment ID', { messageId });
    }
    const row = read.get('assignments.assignment', rework.assignmentId);
    if (!row) {
      throw missingSourceError('Missing assignment for rework message ' + messageId, { domain: 'assignments.assignment', id: rework.assignmentId });
    }
    const assignment: Assignment = JSON.parse(String(row.value_json));
    const matter = ownerMatter(db, localWorld, message);
    return finalMail(message, { kind: 'reply', ...(role && { role }), ...(worldHolder && { holder: worldHolder }),
      replyTo: { holder: assignment.origin.role, sourceId: assignment.assignmentId }, ...(matter && { matter }) }, fields);
  }
  const matter = ownerMatter(db, localWorld, message);
  return finalMail(message, replyTo
    ? { kind: 'reply', ...(role && { role }), ...(worldHolder && { holder: worldHolder }), replyTo, ...(matter && { matter }) }
    : { kind: 'message', ...(role && { role }), ...(worldHolder && { holder: worldHolder }), ...(matter && { matter }) }, fields);
}

export function finalRoundSource(kind: 'action' | 'result' | 'reply', source: OriginalSource,
  context: Context & Pick<OriginalRecord, 'author' | 'body' | 'conversationId'>, replyTo?: SourceKey, approvalAction?: SourceKey): FinalEntry {
  const { scope: _scope, worldId: _world, scopeId: _scopeId, ...facts } = context;
  return entry({ ...facts, ...source, ...originalOwnership(source.round.role.worldId, source),
    kind, role: source.round.role },
    approvalAction ? { kind: 'approvalAction', target: approvalAction } : replyTo && { kind: 'reply', target: replyTo });
}

export function finalApproval(action: ManagedAction, approval: Approval, context:
  Pick<OriginalRecord, 'author' | 'occurredAtMs' | 'commandId'>,
  evidence: { kind: 'approval'; body: string } | { kind: 'rejection'; decision: ApprovalDecision; matter?: SourceKey }): FinalEntry {
  const { binding } = action;
  const source = binding.originalAction;
  if (approval.actionId !== binding.actionId) throw new Error('Approval does not refer to this action');
  const fields = { ...context, holder: instance(binding.mailbox.role), ...originalOwnership(binding.mailbox.role.worldId, binding),
    conversationId: binding.mailbox.conversationId, role: source.round.role, causeId: source.sourceId,
    round: source.round, settingsVersion: source.settingsVersion };
  if (evidence.kind === 'approval') return entry({ ...fields, kind: 'approval', sourceId: approval.approvalId,
    body: evidence.body }, { kind: 'approvalAction', target: source });
  const d = evidence.decision;
  if (d.approvalId !== approval.approvalId || d.actionId !== binding.actionId || d.outcome !== 'rejected' ||
      d.reason === undefined) throw new Error('Missing committed rejection for this action');
  return entry({ ...fields, kind: 'rejection', sourceId: d.decisionId, body: d.reason }, { kind: 'corrects', target: source },
    evidence.matter);
}

export function originalPort(graph: OriginalPort['graph']): OriginalPort {
  return { append: appendOriginal, graph };
}

export interface FinalEvidence {
  mail(messageId: string, sequence: number): Parameters<typeof committedMail>[3];
  round(source: OriginalSource): { kind: 'action' | 'reply' | 'result';
    context: Parameters<typeof finalRoundSource>[2]; replyTo?: SourceKey; approvalAction?: SourceKey };
  approval(approval: Approval, sequence: number): Parameters<typeof finalApproval>[2] & { body: string };
  owner(decision: OwnerDecision): OriginalRecord['author'];
  event(event: ActivityEvent): readonly FinalEntry[];
}

export function readPendingWatermark(db: DatabaseSync): number {
  return derivedOriginalsWatermark(db, watermark(db));
}

export function readPendingChanges(db: DatabaseSync): PendingSourceRow[] {
  return db.prepare(`SELECT pending_id, category, holder_device_id, holder_instance_id, source_id, record_id,
    world_id, scope, scope_id, role_id, conversation_id, message_id, attempt_id,
    created_commit_sequence, created_ordinal, payload_json, error_message
    FROM memory_pending_sources ORDER BY created_commit_sequence ASC, created_ordinal ASC, pending_id ASC`).all() as unknown as PendingSourceRow[];
}

export function resolvePendingChange(db: DatabaseSync, pending: PendingSourceRow, evidence: FinalEvidence): ReconcileMemoryEntry {
  const read = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
  function required<T>(domain: string, id: string): T {
    const row = read.get(domain, id);
    if (!row) {
      throw missingSourceError('Missing final source ' + domain + '/' + id, {
        pendingId: pending.pending_id, domain, id,
      });
    }
    return JSON.parse(String(row.value_json));
  }
  const base = {
    pendingId: pending.pending_id,
    category: pending.category as PendingCategory,
    createdCommitSequence: Number(pending.created_commit_sequence),
    createdOrdinal: Number(pending.created_ordinal),
    ...(pending.conversation_id !== null && { conversationId: pending.conversation_id }),
    ...(pending.attempt_id !== null && { attemptId: pending.attempt_id }),
    ...(pending.role_id !== null && { roleId: pending.role_id }),
  };

  try {
    if (pending.category === 'blindReply') {
      const payload = JSON.parse(pending.payload_json) as { conversationId: string; replyId: string };
      const b = db.prepare('SELECT * FROM memory_pending_blind_replies WHERE conversation_id=? AND reply_id=?')
        .get(payload.conversationId, payload.replyId);
      if (!b) {
        throw missingSourceError(`Missing pending blind reply ${payload.conversationId}/${payload.replyId}`, {
          pendingId: pending.pending_id, conversationId: payload.conversationId, replyId: payload.replyId,
        });
      }
      return {
        ...base,
        occurredAtMs: Number(b.occurred_at_ms),
        blindReply: {
          conversationId: String(b.conversation_id),
          replyId: String(b.reply_id),
          holder: { deviceId: String(b.holder_device_id), instanceId: String(b.holder_instance_id) },
          worldId: String(b.world_id),
          scope: String(b.scope),
          ...(b.scope_id !== null && { scopeId: String(b.scope_id) }),
          memberVersion: Number(b.member_version),
          author: JSON.parse(String(b.author_json)),
          collector: JSON.parse(String(b.collector_json)),
          body: String(b.body),
          sourceRefs: JSON.parse(String(b.source_refs_json)),
          commandId: String(b.command_id),
          occurredAtMs: Number(b.occurred_at_ms),
        },
      };
    }

    if (pending.category === 'message' || pending.category === 'assignment' ||
        pending.category === 'delivery' || pending.category === 'correction') {
      const messageId = pending.message_id!;
      const message = required<Message>('conversations.message', messageId);
      const mail = evidence.mail(messageId, Number(pending.created_commit_sequence));
      const entryOut = committedMail(db, messageId, Number(pending.created_commit_sequence), mail);
      const rd = db.prepare(`SELECT value_json FROM current_rows WHERE domain='conversations.revealDelivery'
        AND value_json ->> '$.mail.messageId'=? LIMIT 1`).get(messageId);
      const rev = rd ? JSON.parse(String(rd.value_json)) as { conversationId: string; replyId: string } : undefined;
      const rec = entryOut.record;
      const localWorld = readLocalWorld(db, rec.worldId);
      const roleIds = collectMessageAudiences(db, localWorld, message);
      if (rec.role && sameWorld(rec.role, localWorld) && !roleIds.includes(rec.role.roleId)) {
        roleIds.push(rec.role.roleId);
        roleIds.sort();
      }
      return {
        ...base,
        occurredAtMs: rec.occurredAtMs,
        record: rec,
        relations: entryOut.relations,
        message: {
          messageId,
          sender: message.sender,
          recipients: message.recipients,
          roleIds,
          authorKind: message.sender.kind,
          authorSubjectId: message.sender.subjectId,
          scope: rec.scope,
          ...(rec.scope === 'node' && { scopeId: rec.scopeId }),
          worldId: rec.worldId,
          commandId: message.commandId,
          memberVersion: message.memberVersion,
          ...(message.causeKind !== undefined && { causeKind: message.causeKind }),
          ...(message.causeId !== undefined && { causeId: message.causeId }),
          ...(rev && { replyConversationId: rev.conversationId, replyId: rev.replyId }),
        },
      };
    }

    if (pending.category === 'roundReply') {
      const ev = required<OriginalSource & {
        kind: 'reply'; body: string; occurredAtMs: number; conversationId?: string;
      }>('execution.finalEvidence', pending.source_id);
      const payload = JSON.parse(pending.payload_json) as { replyTo?: SourceKey };
      const scope = originalOwnership(pending.world_id, ev);
      const entryOut = finalRoundSource('reply', ev, {
        ...scope,
        occurredAtMs: ev.occurredAtMs,
        author: { deviceId: ev.round.role.deviceId, instanceId: ev.round.role.instanceId, worldId: ev.round.role.worldId,
          kind: 'role', subjectId: ev.round.role.roleId },
        body: ev.body,
        ...(ev.conversationId !== undefined && { conversationId: ev.conversationId }),
      }, payload.replyTo);
      return { ...base, occurredAtMs: entryOut.record.occurredAtMs, record: entryOut.record, relations: entryOut.relations };
    }

    if (pending.category === 'roundSource') {
      const source = required<OriginalSource>('memory.roundSource', pending.source_id);
      const { kind, context, replyTo, approvalAction } = evidence.round(source);
      const entryOut = finalRoundSource(kind, source, context, replyTo, approvalAction);
      return { ...base, occurredAtMs: entryOut.record.occurredAtMs, record: entryOut.record, relations: entryOut.relations };
    }

    if (pending.category === 'rejection') {
      const decision = required<ApprovalDecision>('approvals.decision', pending.source_id);
      const owner = required<OwnerDecision>('owner.decision', decision.decisionId);
      const approval = required<Approval>('approvals.approval', decision.approvalId);
      const action = required<ManagedAction>('approvals.action', decision.actionId);
      const matter = correctionMatter(db, readLocalWorld(db, pending.world_id), action.binding.originalAction);
      const entryOut = finalApproval(action, approval, {
        author: evidence.owner(owner), occurredAtMs: owner.decidedAtMs, commandId: owner.commandId,
      }, { kind: 'rejection', decision, ...(matter && { matter }) });
      return { ...base, occurredAtMs: entryOut.record.occurredAtMs, record: entryOut.record, relations: entryOut.relations };
    }

    // approval
    const approval = required<Approval>('approvals.approval', pending.source_id);
    const action = required<ManagedAction>('approvals.action', approval.actionId);
    const { body, ...context } = evidence.approval(approval, Number(pending.created_commit_sequence));
    const entryOut = finalApproval(action, approval, context, { kind: 'approval', body });
    return { ...base, occurredAtMs: entryOut.record.occurredAtMs, record: entryOut.record, relations: entryOut.relations };
  } catch (error) {
    if (isMissingSourceError(error)) {
      const prevCause = error instanceof Error && typeof error.cause === 'object' && error.cause !== null
        ? error.cause as Record<string, unknown>
        : {};
      throw missingSourceError(error instanceof Error ? error.message : String(error), {
        ...prevCause,
        pendingId: pending.pending_id,
      });
    }
    throw error;
  }
}

export function applyPendingCollection(
  db: DatabaseSync,
  world: WorldAddress,
  tx: WriteTransaction,
  entries: readonly ReconcileMemoryEntry[],
  skipIds?: ReadonlySet<string>,
) {
  return applyPendingMemoryReconciliation(db, world, tx, entries, skipIds);
}

export interface PendingConsumer {
  pending(): Promise<PendingSourceRow[]>;
  resolve(change: PendingSourceRow): Promise<ReconcileMemoryEntry>;
  write(entries: readonly ReconcileMemoryEntry[]): Promise<{ publishedIds: string[]; failed: { pendingId: string; error: string }[] }>;
}

/**
 * Reconciles ONLY failed pending memory sources in original `(createdCommit, createdOrdinal)` order,
 * endpoints before relations, retrying only while unresolved pending items remain.
 */
export async function reconcilePending(host: PendingConsumer & { readonly sourceChanged: AbortSignal }, signal: AbortSignal) {
  while (!signal.aborted) {
    const wake = AbortSignal.any([signal, host.sourceChanged]);
    const changes = await host.pending();
    if (changes.length) {
      const entries: ReconcileMemoryEntry[] = [];
      let itemError: unknown;
      for (const change of changes) {
        if (signal.aborted) return;
        try {
          entries.push(await host.resolve(change));
        } catch (error) {
          if (isMissingSourceError(error)) {
            itemError ??= error;
            continue;
          }
          throw error;
        }
      }
      const outcome = entries.length ? await host.write(entries) : { publishedIds: [], failed: [] };
      if (itemError) throw itemError;
      if (outcome.publishedIds.length > 0 && outcome.failed.length === 0) {
        continue;
      }
      if (outcome.failed.length > 0) {
        throw new Error(outcome.failed[0]!.error);
      }
    }
    if (!wake.aborted) {
      await new Promise<void>(resolve => wake.addEventListener('abort', () => resolve(), { once: true }));
    }
  }
}
