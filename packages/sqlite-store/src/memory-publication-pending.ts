import type { DatabaseSync } from 'node:sqlite';
import type { Approval, ApprovalDecision, ManagedAction } from '@rawdesk/contracts/approval';
import type {
  ActivityEvent, BlindReplyView, ExecutionScope, InstanceAddress, Message, MessageAuthor, RoleAddress,
  WireCommandEnvelope, WorldAddress,
} from '@rawdesk/contracts/base';
import type { Correction } from '@rawdesk/contracts/intervention';
import type { OriginalSource, RoundRef } from '@rawdesk/contracts/round';
import type { Assignment, Delivery } from '@rawdesk/contracts/work';
import { sameWorld } from '@rawdesk/conversations/members';
import type {
  AuthenticatedCaller, MemorySourceContext, RowRef, VersionedRow, WriteTransaction,
} from '@rawdesk/command-runtime/ports';
import { appendOriginal, originalId } from '@rawdesk/command-runtime/work-ports';
import {
  collectBlindRoleIds, collectMessageRoleIds, compareByteOrder, holderOf, insertPendingSourceRow, letterFields,
  memoryStatements, writeEntryWithRoles, writeMessageMapRow, type EffectiveReader, type MemoryStatements,
  type MemoryStageEvent, type PendingCategory, type ReconcileMemoryEntry,
} from './memory-publication-statements.js';

export interface PublishMemoryContext {
  db: DatabaseSync;
  world: WorldAddress;
  commitSequence: number;
  nowMs: number;
  caller: AuthenticatedCaller;
  command: WireCommandEnvelope;
  stagedRows: ReadonlyMap<string, { ref: RowRef; next: VersionedRow }>;
  stagedEvents: readonly Omit<ActivityEvent, 'commitSequence'>[];
  stagedBlindReplies: ReadonlyMap<string, BlindReplyView>;
  ownerItemExistedBefore: ReadonlyMap<string, boolean>;
  sourceHints: ReadonlyMap<string, MemorySourceContext>;
  readEffective: EffectiveReader;
  onMemoryStage?: ((event: MemoryStageEvent) => void) | undefined;
  // Ordinals the writer already gave this commit's letter completions.
  firstOrdinal?: number;
}

/** Looks up a row first in staged transaction writes, then in the backing SQLite fallback query. */
export function findRowEffective<T>(
  stagedRows: ReadonlyMap<string, { ref: RowRef; next: VersionedRow }>,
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

/** Records reference-only pending rows after `SAVEPOINT memory_pub` rolls back without copying bodies. */
export function recordPendingFromStaged(
  stmts: MemoryStatements,
  ctx: PublishMemoryContext,
  msgCreates: readonly { sortKey: string; ref: RowRef; value: Record<string, unknown> }[],
  msgOrdinals: ReadonlyMap<string, number>,
  roundReplyCreates: readonly { sortKey: string; ref: RowRef; value: Record<string, unknown>; attemptId: string }[],
  replyOrdinals: ReadonlyMap<string, number>,
  blindCreates: readonly { sortKey: string; key: string; value: BlindReplyView }[],
  blindOrdinals: ReadonlyMap<string, number>,
  otherOrdinals: ReadonlyMap<string, number>,
  errorMsg: string,
): void {
  const { db, world, commitSequence, nowMs, caller, stagedRows, sourceHints, readEffective } = ctx;
  const callerSession = (caller as AuthenticatedCaller & { session?: {
    role?: RoleAddress; scope?: ExecutionScope['scope']; worldId?: string; scopeId?: string;
  } }).session;
  const worldHolder = holderOf(world);
  const canonTuple = (wId: string, key: string) => JSON.stringify([wId, key]);
  const safeScope = (raw: unknown): { scope: 'world' | 'node'; scopeId?: string } => {
    if (raw && typeof raw === 'object') {
      const rec = raw as { scope?: unknown; scopeId?: unknown; worldId?: unknown };
      if (rec.scope === 'node' && typeof rec.scopeId === 'string' && rec.scopeId.length > 0
          && (rec.worldId === undefined || rec.worldId === world.worldId)) {
        return { scope: 'node', scopeId: rec.scopeId };
      }
    }
    return { scope: 'world' };
  };

  for (const { key, value } of blindCreates) {
    const ord = blindOrdinals.get(key) ?? 0;
    const hint = sourceHints.get(key);
    const occurredAtMs = hint?.occurredAtMs ?? nowMs;
    const convId = typeof value.conversationId === 'string' ? value.conversationId : '';
    const replyId = typeof value.replyId === 'string' ? value.replyId : key;
    const blindSourceId = JSON.stringify([convId, replyId]);
    const recordId = originalId({ holder: worldHolder, sourceId: blindSourceId });
    let scope: 'world' | 'node' = 'world';
    let scopeId: string | undefined;
    if (callerSession?.scope === 'node' && typeof callerSession.scopeId === 'string' &&
        (!value.author || (value.author.kind === 'role' && callerSession.role?.roleId === value.author.subjectId))) {
      scope = 'node';
      scopeId = callerSession.scopeId;
    } else if (value.author?.kind === 'role') {
      const roleRow = readEffective({ domain: 'organization.role', id: value.author.subjectId })?.value as
        { scope?: string; scopeId?: string } | undefined;
      if (roleRow?.scope === 'node' && typeof roleRow.scopeId === 'string') {
        scope = 'node';
        scopeId = roleRow.scopeId;
      }
    }
    const sourceRefs = Array.isArray(value.sourceRefs) ? value.sourceRefs : [];
    stmts.putPendingBlind().run(
      convId, replyId, recordId, worldHolder.deviceId, worldHolder.instanceId, world.worldId, scope, scopeId ?? null,
      typeof value.memberVersion === 'number' ? value.memberVersion : 0,
      JSON.stringify(value.author ?? { ...world, kind: 'owner', subjectId: 'unknown' }),
      JSON.stringify(value.collector ?? { ...world, kind: 'owner', subjectId: 'unknown' }),
      typeof value.body === 'string' ? value.body : '',
      JSON.stringify(sourceRefs),
      typeof value.receipt?.commandId === 'string' ? value.receipt.commandId : ctx.command.commandId,
      occurredAtMs, commitSequence, ord, errorMsg,
    );
    for (const ref of sourceRefs) {
      if (!ref?.holder || typeof ref.sourceId !== 'string') continue;
      stmts.putBlindRef().run(
        convId, replyId, ref.holder.deviceId, ref.holder.instanceId, ref.sourceId,
        ref.recordId ?? originalId(ref),
        JSON.stringify(value.author ?? { ...world, kind: 'owner', subjectId: 'unknown' }),
        JSON.stringify(value.collector ?? { ...world, kind: 'owner', subjectId: 'unknown' }),
      );
    }
    insertPendingSourceRow(stmts, {
      pendingId: JSON.stringify(['blindReply', convId, replyId]),
      category: 'blindReply',
      holder: worldHolder,
      sourceId: blindSourceId,
      recordId,
      worldId: world.worldId,
      scope,
      scopeId,
      roleId: value.author?.kind === 'role' ? value.author.subjectId : undefined,
      conversationId: convId,
      createdCommitSequence: commitSequence,
      createdOrdinal: ord,
      pendingPayload: { kind: 'blindReply', conversationId: convId, replyId },
      errorMessage: errorMsg,
    });
  }

  for (const { ref, value: rawMail } of msgCreates) {
    const mailId = typeof rawMail.messageId === 'string' ? rawMail.messageId : ref.id;
    const ord = msgOrdinals.get(ref.id) ?? 0;
    const hint = sourceHints.get(mailId);
    const occurredAtMs = hint?.occurredAtMs ?? nowMs;
    const cmdId = typeof rawMail.commandId === 'string' ? rawMail.commandId : ctx.command.commandId;
    const sender = rawMail.sender as MessageAuthor | undefined;
    const convId = typeof rawMail.conversationId === 'string' ? rawMail.conversationId : undefined;
    const correction = readEffective({ domain: 'conversations.correction', id: mailId })?.value as Correction | undefined;
    const delivery = !correction ? findRowEffective<Delivery>(
      stagedRows, 'assignments.delivery', val => val.mail?.messageId === mailId,
      () => stmts.findDeliveryByMsg().get(mailId) as { value_json?: unknown } | undefined,
    ) : undefined;
    const dispatch = !correction && !delivery ? findRowEffective<Assignment>(
      stagedRows, 'assignments.assignment', val => val.origin?.messageId === mailId,
      () => stmts.findAssignmentByMsg().get(mailId) as { value_json?: unknown } | undefined,
    ) : undefined;

    let category: PendingCategory = 'message';
    let sourceId = mailId;
    let roleId: string | undefined;
    let attemptId = typeof hint?.round === 'object' && hint.round && 'attemptId' in hint.round
      ? String((hint.round as RoundRef).attemptId) : undefined;
    let holder = worldHolder;
    let sc = safeScope(rawMail);
    const payloadMeta: Record<string, unknown> = {
      occurredAtMs,
      commandId: cmdId,
      ...(sender && { sender }),
      ...(typeof rawMail.causeKind === 'string' && { causeKind: rawMail.causeKind }),
      ...(typeof rawMail.causeId === 'string' && { causeId: rawMail.causeId }),
      ...(hint?.replyTo && { replyTo: hint.replyTo }),
      ...(hint?.round && { round: hint.round }),
      ...(hint?.settingsVersion !== undefined && { settingsVersion: hint.settingsVersion }),
      // The letter's mentions, group, relation and folder, for its memory mapping once the source is published.
      ...letterFields(rawMail as Message),
    };

    if (correction?.message?.messageId) {
      category = 'correction';
      sourceId = correction.message.messageId;
      roleId = correction.message.role?.roleId;
      attemptId ??= correction.originalAction?.round?.attemptId;
      if (correction.message.role?.deviceId && correction.message.role?.instanceId) {
        holder = holderOf(correction.message.role);
      }
    } else if (delivery && sameWorld(delivery.mail.role, world) && delivery.commandId === cmdId) {
      category = 'delivery';
      sourceId = delivery.deliveryId;
      holder = holderOf(delivery.mail.role);
      roleId = sameWorld(delivery.sender.role, delivery.mail.role) ? delivery.sender.role.roleId : delivery.mail.role.roleId;
      attemptId ??= delivery.sender?.round?.attemptId;
      payloadMeta.deliveryId = delivery.deliveryId;
      payloadMeta.assignmentId = delivery.assignmentId;
    } else if (dispatch && sameWorld(dispatch.origin.role, world) && dispatch.dispatchCommandId === cmdId) {
      category = 'assignment';
      sourceId = dispatch.assignmentId;
      holder = holderOf(dispatch.origin.role);
      roleId = dispatch.origin.role.roleId;
      sc = safeScope(dispatch);
      payloadMeta.assignmentId = dispatch.assignmentId;
    } else {
      const recipients = Array.isArray(rawMail.recipients) ? (rawMail.recipients as RoleAddress[]) : [];
      const approval = !recipients.length && rawMail.causeKind === 'action' && typeof rawMail.causeId === 'string'
        ? readEffective({ domain: 'approvals.action', id: rawMail.causeId })?.value as ManagedAction | undefined
        : undefined;
      const actionOrigin = approval?.binding?.mailbox?.conversationId === convId
        ? approval?.binding.originalAction : undefined;
      const localRecip = recipients.find(r => r && sameWorld(r, world));
      const roleObj: RoleAddress | undefined = actionOrigin?.round?.role
        ?? (sender?.kind === 'role' && sameWorld(sender, world)
          ? { ...world, roleId: sender.subjectId }
          : localRecip);
      roleId = roleObj?.roleId;
      holder = roleObj ? holderOf(roleObj) : worldHolder;
      if (roleObj && payloadMeta.role === undefined) payloadMeta.role = roleObj;
      if (actionOrigin?.round && payloadMeta.round === undefined) payloadMeta.round = actionOrigin.round;
      if (actionOrigin?.settingsVersion !== undefined && payloadMeta.settingsVersion === undefined) {
        payloadMeta.settingsVersion = actionOrigin.settingsVersion;
      }
      attemptId ??= actionOrigin?.round?.attemptId;
    }

    insertPendingSourceRow(stmts, {
      pendingId: JSON.stringify(['message', mailId]),
      category,
      holder,
      sourceId,
      recordId: originalId({ holder, sourceId }),
      worldId: world.worldId,
      scope: sc.scope,
      scopeId: sc.scopeId,
      roleId,
      conversationId: convId,
      messageId: mailId,
      attemptId,
      createdCommitSequence: commitSequence,
      createdOrdinal: ord,
      pendingPayload: { kind: category, ...payloadMeta },
      errorMessage: errorMsg,
    });
  }

  for (const { ref, value: rawSource, attemptId } of roundReplyCreates) {
    const srcId = typeof rawSource.sourceId === 'string' ? rawSource.sourceId : ref.id;
    const ord = replyOrdinals.get(ref.id) ?? 0;
    const rawHolder = rawSource.holder as InstanceAddress | undefined;
    const holder = rawHolder?.deviceId && rawHolder?.instanceId ? holderOf(rawHolder) : worldHolder;
    const sc = safeScope(rawSource);
    const round = rawSource.round as RoundRef | undefined;
    insertPendingSourceRow(stmts, {
      pendingId: JSON.stringify(['roundReply', srcId]),
      category: 'roundReply',
      holder,
      sourceId: srcId,
      recordId: originalId({ holder, sourceId: srcId }),
      worldId: world.worldId,
      scope: sc.scope,
      scopeId: sc.scopeId,
      roleId: round?.role?.roleId,
      conversationId: typeof rawSource.conversationId === 'string' ? rawSource.conversationId : undefined,
      attemptId,
      createdCommitSequence: commitSequence,
      createdOrdinal: ord,
      pendingPayload: {
        kind: 'roundReply',
        sourceId: srcId,
        ...(rawSource.replyTo ? { replyTo: rawSource.replyTo } : {}),
        ...(typeof rawSource.commandId === 'string' && { commandId: rawSource.commandId }),
      },
      errorMessage: errorMsg,
    });
  }

  for (const { ref, next } of stagedRows.values()) {
    if (ref.domain === 'memory.roundSource') {
      const source = next.value as unknown as Partial<OriginalSource>;
      const srcId = typeof source.sourceId === 'string' ? source.sourceId : ref.id;
      const holder = source.holder?.deviceId && source.holder?.instanceId ? holderOf(source.holder) : worldHolder;
      const recId = originalId({ holder, sourceId: srcId });
      if (stmts.hasOriginal().get(recId)) continue;
      const ord = otherOrdinals.get(canonTuple(ref.domain, ref.id)) ?? 0;
      const sc = safeScope(source);
      insertPendingSourceRow(stmts, {
        pendingId: JSON.stringify(['roundSource', srcId]),
        category: 'roundSource',
        holder,
        sourceId: srcId,
        recordId: recId,
        worldId: world.worldId,
        scope: sc.scope,
        scopeId: sc.scopeId,
        roleId: source.round?.role?.roleId,
        attemptId: source.round?.attemptId,
        createdCommitSequence: commitSequence,
        createdOrdinal: ord,
        pendingPayload: { kind: 'roundSource', sourceId: srcId },
        errorMessage: errorMsg,
      });
    } else if (ref.domain === 'approvals.approval') {
      const approval = next.value as unknown as Partial<Approval>;
      if ((next.version ?? 1) > 1) continue;
      const approvalId = typeof approval.approvalId === 'string' ? approval.approvalId : ref.id;
      const action = typeof approval.actionId === 'string'
        ? readEffective({ domain: 'approvals.action', id: approval.actionId })?.value as ManagedAction | undefined
        : undefined;
      const holder = action?.binding?.mailbox?.role ? holderOf(action.binding.mailbox.role) : worldHolder;
      const recId = originalId({ holder, sourceId: approvalId });
      if (action && stmts.hasOriginal().get(recId)) continue;
      const ord = otherOrdinals.get(canonTuple(ref.domain, ref.id)) ?? 0;
      const sc = safeScope(action?.binding);
      insertPendingSourceRow(stmts, {
        pendingId: JSON.stringify(['approval', approvalId]),
        category: 'approval',
        holder,
        sourceId: approvalId,
        recordId: recId,
        worldId: world.worldId,
        scope: sc.scope,
        scopeId: sc.scopeId,
        roleId: action?.binding?.originalAction?.round?.role?.roleId,
        conversationId: action?.binding?.mailbox?.conversationId,
        attemptId: action?.binding?.originalAction?.round?.attemptId,
        createdCommitSequence: commitSequence,
        createdOrdinal: ord,
        pendingPayload: {
          kind: 'approval',
          approvalId,
          actionId: approval.actionId,
          occurredAtMs: nowMs,
          ...(action?.binding?.mailbox?.messageId !== undefined && { mailboxMessageId: action.binding.mailbox.messageId }),
        },
        errorMessage: errorMsg,
      });
    } else if (ref.domain === 'approvals.decision') {
      const decision = next.value as unknown as Partial<ApprovalDecision>;
      if (decision.outcome !== 'rejected') continue;
      const decId = typeof decision.decisionId === 'string' ? decision.decisionId : ref.id;
      const action = typeof decision.actionId === 'string'
        ? readEffective({ domain: 'approvals.action', id: decision.actionId })?.value as ManagedAction | undefined
        : undefined;
      const holder = action?.binding?.mailbox?.role ? holderOf(action.binding.mailbox.role) : worldHolder;
      const recId = originalId({ holder, sourceId: decId });
      if (action && stmts.hasOriginal().get(recId)) continue;
      const ord = otherOrdinals.get(canonTuple(ref.domain, ref.id)) ?? 0;
      const sc = safeScope(action?.binding);
      insertPendingSourceRow(stmts, {
        pendingId: JSON.stringify(['rejection', decId]),
        category: 'rejection',
        holder,
        sourceId: decId,
        recordId: recId,
        worldId: world.worldId,
        scope: sc.scope,
        scopeId: sc.scopeId,
        roleId: action?.binding?.originalAction?.round?.role?.roleId,
        conversationId: action?.binding?.mailbox?.conversationId,
        attemptId: action?.binding?.originalAction?.round?.attemptId,
        createdCommitSequence: commitSequence,
        createdOrdinal: ord,
        pendingPayload: { kind: 'rejection', decisionId: decId },
        errorMessage: errorMsg,
      });
    }
  }
}

/**
 * Publishes pending reconciled entries into committed memory tables inside a converging outer
 * `SAVEPOINT reconcile_batch`, guaranteeing failed Phase 2 relations leave zero half-published
 * endpoints/entries and converged survivors commit with the current `tx.commitSequence`.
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

  const stmts = memoryStatements(db);
  const excluded = new Set<string>(skipIds);
  const permanentFailures = new Map<string, string>();
  let committedCandidates: ReconcileMemoryEntry[] = [];

  // Converge on the maximal subset of entries whose Phase 1 endpoints AND Phase 2 relations both succeed.
  while (true) {
    const candidates = ordered.filter(e => !excluded.has(e.pendingId));
    if (!candidates.length) {
      committedCandidates = [];
      break;
    }

    db.exec('SAVEPOINT reconcile_batch');
    let failedId: string | undefined;
    let failedError = '';

    try {
      const batchWritten = new Map<string, VersionedRow>();
      const batchTx: WriteTransaction = {
        ...tx,
        readRow: (ref: RowRef) => {
          const hit = batchWritten.get(JSON.stringify([ref.domain, ref.id]));
          if (hit) return hit;
          // Query SQLite directly without touching txRowCache so missing rows followed by putRow never leave stale negatives.
          const row = stmts.readRow().get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
          return row ? { version: Number(row.version), value: JSON.parse(String(row.value_json)) } : undefined;
        },
      };

      // Phase 1 trial: blind originals & memory.original endpoints.
      for (const item of candidates) {
        try {
          if (item.blindReply) {
            const b = item.blindReply;
            const recordId = originalId({ holder: holderOf(b.holder), sourceId: JSON.stringify([b.conversationId, b.replyId]) });
            const scopeId = b.scope === 'node' ? b.scopeId ?? null : null;
            stmts.putBlind().run(
              b.conversationId, b.replyId, recordId, b.holder.deviceId, b.holder.instanceId, b.worldId,
              b.scope, scopeId, b.memberVersion, JSON.stringify(b.author), JSON.stringify(b.collector),
              b.body, JSON.stringify(b.sourceRefs), b.commandId, b.occurredAtMs,
              item.createdCommitSequence, item.createdOrdinal, tx.commitSequence, 0,
            );
          } else if (item.record) {
            const changes = appendOriginal(batchTx, item.record, []);
            for (const row of changes.rows) {
              stmts.putRow.run(row.ref.domain, row.ref.id, row.next.version, JSON.stringify(row.next.value), tx.commitSequence);
              batchWritten.set(JSON.stringify([row.ref.domain, row.ref.id]), row.next);
            }
          }
        } catch (error) {
          failedId = item.pendingId;
          failedError = error instanceof Error ? error.message : String(error);
          throw error;
        }
      }

      // Phase 2 trial: memory.relation edges against all endpoints staged in Phase 1.
      for (const item of candidates) {
        if (!item.record || !item.relations?.length) continue;
        try {
          const changes = appendOriginal(batchTx, item.record, item.relations);
          const relRows = changes.rows.filter((r: { ref: RowRef }) => r.ref.domain === 'memory.relation');
          for (const row of relRows) {
            stmts.putRow.run(row.ref.domain, row.ref.id, row.next.version, JSON.stringify(row.next.value), tx.commitSequence);
            batchWritten.set(JSON.stringify([row.ref.domain, row.ref.id]), row.next);
          }
        } catch (error) {
          failedId = item.pendingId;
          failedError = error instanceof Error ? error.message : String(error);
          throw error;
        }
      }

      // Converged! Now finalize mappings, memory_entries, memory_entry_roles, and clear pending rows.
      let pubOrdinal = 0;
      for (const item of candidates) {
        const itemOrd = pubOrdinal++;
        if (item.blindReply) {
          const b = item.blindReply;
          const recordId = originalId({ holder: holderOf(b.holder), sourceId: JSON.stringify([b.conversationId, b.replyId]) });
          stmts.updateBlindPubOrdinal().run(itemOrd, b.conversationId, b.replyId, tx.commitSequence);
          for (const ref of b.sourceRefs) {
            stmts.putBlindRef().run(
              b.conversationId, b.replyId, ref.holder.deviceId, ref.holder.instanceId, ref.sourceId,
              ref.recordId ?? originalId(ref), JSON.stringify(b.author), JSON.stringify(b.collector),
            );
          }
          writeEntryWithRoles(stmts, {
            category: 'blindReply',
            worldId: world.worldId,
            entryKey: JSON.stringify([b.conversationId, b.replyId]),
            recordId,
            conversationId: b.conversationId,
            roleId: b.author.kind === 'role' ? b.author.subjectId : undefined,
            occurredAtMs: b.occurredAtMs,
            createdCommitSequence: item.createdCommitSequence,
            createdOrdinal: item.createdOrdinal,
            publishedCommitSequence: tx.commitSequence,
            publishedOrdinal: itemOrd,
            roleIds: collectBlindRoleIds(ref => tx.readRow(ref), world, b.conversationId, b.memberVersion, b.author, b.collector),
          });
          stmts.delPendingBlind().run(b.conversationId, b.replyId);
        } else if (item.record && item.message) {
          const m = item.message;
          const sender = m.sender ?? {
            deviceId: item.record.holder.deviceId,
            instanceId: item.record.holder.instanceId,
            worldId: m.worldId,
            kind: m.authorKind as MessageAuthor['kind'],
            subjectId: m.authorSubjectId,
          };
          const recipients = m.recipients ?? [];
          const scope: ExecutionScope = m.scope === 'node' && m.scopeId
            ? { scope: 'node', worldId: m.worldId, scopeId: m.scopeId }
            : { scope: 'world', worldId: m.worldId };
          const roleIds = new Set(collectMessageRoleIds(world, { sender, recipients }, [
            item.record.role,
            item.roleId ? { ...world, roleId: item.roleId } : undefined,
          ]));
          for (const rId of m.roleIds ?? []) roleIds.add(rId);
          // The pending source kept the letter's own fields from its send. A replay of an already published letter finds
          // no source; its mapping row stays as first written.
          const pending = stmts.pendingPayload().get(item.pendingId) as { payload_json: string } | undefined;
          writeMessageMapRow(stmts, {
            messageId: m.messageId,
            recordId: item.record.recordId,
            holder: item.record.holder,
            sourceId: item.record.sourceId,
            conversationId: item.conversationId ?? '',
            sender,
            recipients,
            ...(pending && letterFields(JSON.parse(pending.payload_json) as Message)),
            authorKind: m.authorKind,
            authorSubjectId: m.authorSubjectId,
            roleId: item.roleId,
            scope,
            occurredAtMs: m.occurredAtMs ?? item.record.occurredAtMs,
            commandId: m.commandId,
            memberVersion: m.memberVersion,
            causeKind: m.causeKind,
            causeId: m.causeId,
            replyConversationId: m.replyConversationId,
            replyId: m.replyId,
            commitSequence: item.createdCommitSequence,
            ordinal: item.createdOrdinal,
          });
          writeEntryWithRoles(stmts, {
            category: 'message',
            worldId: world.worldId,
            entryKey: m.messageId,
            recordId: item.record.recordId,
            conversationId: item.conversationId,
            attemptId: item.attemptId,
            roleId: item.roleId,
            occurredAtMs: item.record.occurredAtMs,
            createdCommitSequence: item.createdCommitSequence,
            createdOrdinal: item.createdOrdinal,
            publishedCommitSequence: tx.commitSequence,
            publishedOrdinal: itemOrd,
            roleIds: [...roleIds].sort(),
          });
        } else if (item.record && item.category === 'roundReply') {
          const entryKey = JSON.stringify([item.attemptId ?? '', item.record.sourceId]);
          writeEntryWithRoles(stmts, {
            category: 'roundReply',
            worldId: world.worldId,
            entryKey,
            recordId: item.record.recordId,
            conversationId: item.conversationId,
            attemptId: item.attemptId,
            roleId: item.roleId,
            occurredAtMs: item.record.occurredAtMs,
            createdCommitSequence: item.createdCommitSequence,
            createdOrdinal: item.createdOrdinal,
            publishedCommitSequence: tx.commitSequence,
            publishedOrdinal: itemOrd,
            roleIds: item.roleId ? [item.roleId] : [],
          });
        }
        stmts.delPendingSource().run(item.pendingId);
      }

      db.exec('RELEASE reconcile_batch');
      committedCandidates = candidates;
      break;
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK TO reconcile_batch; RELEASE reconcile_batch');
      if (!failedId) throw err;
      excluded.add(failedId);
      permanentFailures.set(failedId, failedError);
    }
  }

  const publishedIds = committedCandidates.map(c => c.pendingId);
  if (publishedIds.length > 0) tx.apply({});
  const failed = [...permanentFailures.entries()].map(([pendingId, error]) => ({ pendingId, error }));
  return { publishedIds, failed };
}
