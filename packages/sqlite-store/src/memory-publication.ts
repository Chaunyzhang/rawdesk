import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Approval, ApprovalDecision, ManagedAction } from '@rawdesk/contracts/approval';
import {
  readExecutionScope, type BlindReplyView, type ExecutionScope, type InstanceAddress, type Message, type MessageAuthor,
  type RoleAddress, type WorldAddress,
} from '@rawdesk/contracts/base';
import type { Correction } from '@rawdesk/contracts/intervention';
import type { InboxItem } from '@rawdesk/contracts/owner';
import { cardOriginal } from '@rawdesk/command-runtime/inbox-commands';
import type { OriginalSource, RoundAttempt, RoundRef } from '@rawdesk/contracts/round';
import type { Assignment, Delivery } from '@rawdesk/contracts/work';
import { sameWorld } from '@rawdesk/conversations/members';
import type { AuthenticatedCaller, RowRef, VersionedRow } from '@rawdesk/command-runtime/ports';
import {
  appendOriginal, correctedMatter, explicitRelation, letterOriginal, originalId, originalRecord, supplementing,
  type LetterRows, type SourceKey,
} from '@rawdesk/command-runtime/work-ports';
import {
  applyPendingMemoryReconciliation, findRowEffective, recordPendingFromStaged,
  type PublishMemoryContext,
} from './memory-publication-pending.js';
import {
  collectBlindRoleIds, collectMessageRoleIds, collectOwnerItemRoles, compareByteOrder, holderOf, letterFields,
  insertPendingSourceRow, memoryStatements, writeBlindReplyRows, writeEntryWithRoles, writeMessageMapRow,
  type EffectiveReader, type MemoryStatements, type PreparedBlind, type PreparedPublication,
} from './memory-publication-statements.js';

export { applyPendingMemoryReconciliation, type PublishMemoryContext };

type MapRow = { holder_device_id?: unknown; holder_instance_id?: unknown; source_id?: unknown } | undefined;

// The writer's rows for letterOriginal: staged rows first, then the committed ones.
function letterRows(
  stmts: MemoryStatements,
  stagedRows: ReadonlyMap<string, { ref: RowRef; next: VersionedRow }>,
  readEffective: EffectiveReader,
  hasPendingSources: boolean,
  hasDeliveryRows: boolean,
): LetterRows {
  const key = (row: MapRow) => row && {
    holder: { deviceId: String(row.holder_device_id), instanceId: String(row.holder_instance_id) }, sourceId: String(row.source_id),
  };
  return {
    readRow: readEffective,
    mapped: messageId => key(stmts.findMappedMessage().get(messageId) as MapRow),
    pending: messageId => hasPendingSources ? key(stmts.findPendingMessage().get(messageId) as MapRow) : undefined,
    delivery: messageId => findRowEffective<Delivery>(stagedRows, 'assignments.delivery', val => val.mail?.messageId === messageId,
      hasDeliveryRows ? () => stmts.findDeliveryByMsg().get(messageId) as { value_json?: unknown } | undefined : undefined),
  };
}

/**
 * Assigns deterministic transaction ordinals and atomically publishes memory records, mappings,
 * audiences, and relations inside `SAVEPOINT memory_pub`, recording reference-only pending rows on failure.
 */
export function publishStagedMemory(ctx: PublishMemoryContext): void {
  const {
    db, world, commitSequence, nowMs, caller, command, stagedRows, stagedEvents,
    stagedBlindReplies, ownerItemExistedBefore, sourceHints, readEffective, onMemoryStage,
  } = ctx;
  const stmts = memoryStatements(db);
  const hasPendingSources = stmts.hasPendingAny().get() !== undefined;
  const hasDeliveryRows = stmts.hasDomainRow().get('assignments.delivery') !== undefined;
  const hasAssignmentRows = stmts.hasDomainRow().get('assignments.assignment') !== undefined;
  const letters = letterRows(stmts, stagedRows, readEffective, hasPendingSources, hasDeliveryRows);
  const canonTuple = (wId: string, key: string) => JSON.stringify([wId, key]);

  // Step 1: Allocate deterministic ordinals outside SAVEPOINT memory_pub so createdOrdinal survives rollback.
  const msgCreates: { sortKey: string; ref: RowRef; value: Record<string, unknown> }[] = [];
  const roundReplyCreates: { sortKey: string; ref: RowRef; value: Record<string, unknown>; attemptId: string }[] = [];
  const blindCreates: { sortKey: string; key: string; value: BlindReplyView }[] = [];
  const ownerItemCreates: { sortKey: string; ref: RowRef; value: Record<string, unknown> }[] = [];
  const otherChanges: { sortKey: string; domain: string; id: string; itemValue?: Record<string, unknown> }[] = [];

  for (const entry of stagedRows.values()) {
    const { ref } = entry;
    if (ref.domain === 'conversations.message') {
      if (!stmts.hasEntry().get('message', world.worldId, ref.id) &&
          (!hasPendingSources || !stmts.findPendingMessage().get(ref.id))) {
        msgCreates.push({ sortKey: canonTuple(world.worldId, ref.id), ref, value: entry.next.value });
        continue;
      }
    } else if (ref.domain === 'execution.finalEvidence') {
      const next = entry.next;
      if (next.value.kind === 'reply') {
        const round = next.value.round as { attemptId?: unknown } | undefined;
        if (round && typeof round.attemptId === 'string') {
          const entryKey = JSON.stringify([round.attemptId, ref.id]);
          if (next.version === 1 || !stmts.hasEntry().get('roundReply', world.worldId, entryKey)) {
            roundReplyCreates.push({ sortKey: canonTuple(world.worldId, entryKey), ref, value: next.value, attemptId: round.attemptId });
            continue;
          }
        }
      }
    } else if (ref.domain === 'owner-inbox.item') {
      const existed = ownerItemExistedBefore.get(ref.id) ?? false;
      const next = entry.next;
      if (next.value.questionState !== 'held' && (!existed || next.value.releasedSequence === commitSequence) &&
          !stmts.hasEntry().get('ownerItem', world.worldId, ref.id)) {
        ownerItemCreates.push({ sortKey: canonTuple(world.worldId, ref.id), ref, value: next.value });
        continue;
      }
      otherChanges.push({ sortKey: canonTuple(ref.domain, ref.id), domain: ref.domain, id: ref.id, itemValue: next.value });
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

  let nextOrdinal = ctx.firstOrdinal ?? 0;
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

  for (const item of msgCreates) {
    stmts.putFactOrdinal().run('conversations.message', item.ref.id, commitSequence, msgOrdinals.get(item.ref.id)!);
  }
  for (const item of roundReplyCreates) {
    stmts.putFactOrdinal().run(
      'execution.finalEvidence', JSON.stringify([item.attemptId, item.ref.id]), commitSequence, replyOrdinals.get(item.ref.id)!,
    );
  }
  for (const item of blindCreates) {
    stmts.putFactOrdinal().run(
      'conversations.blindReply', JSON.stringify([item.value.conversationId, item.value.replyId]),
      commitSequence, blindOrdinals.get(item.key)!,
    );
  }

  for (const item of ownerItemCreates) {
    const ord = ownerOrdinals.get(item.ref.id)!;
    const val = item.value;
    const roleObj = val.sourceRole as RoleAddress | undefined;
    const occurred = typeof val.createdAtMs === 'number' ? val.createdAtMs : nowMs;
    const convId = typeof val.conversationId === 'string' ? val.conversationId : undefined;
    const roleId = roleObj?.roleId;
    stmts.putEntry().run(
      'ownerItem', world.worldId, item.ref.id, null, convId ?? null, null,
      roleId ?? null, occurred, commitSequence, ord, commitSequence, ord, commitSequence, ord,
    );
    const roles = collectOwnerItemRoles(world, val, convId ?? null);
    for (const [entryRoleId, roleConv] of [...roles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      stmts.putEntryRole().run(
        world.worldId, entryRoleId, 'ownerItem', item.ref.id, roleConv ?? null,
        commitSequence, ord, commitSequence, ord, commitSequence, ord,
      );
    }
    stmts.putFactOrdinal().run('owner-inbox.item', item.ref.id, commitSequence, ord);
  }
  for (const item of otherChanges) {
    const ord = otherOrdinals.get(item.sortKey)!;
    if (item.domain === 'execution.roundReplyLink') {
      const link = readEffective({ domain: item.domain, id: item.id })!.value;
      const roleId = String(link.roleId);
      const sourceId = String(link.sourceId);
      writeEntryWithRoles(stmts, {
        category: 'roundReply', worldId: world.worldId, entryKey: JSON.stringify([item.id, sourceId]),
        recordId: originalId({ holder: link.holder as InstanceAddress, sourceId }), conversationId: 'owner/' + roleId,
        attemptId: item.id, roleId, roleIds: [roleId], occurredAtMs: nowMs,
        createdCommitSequence: commitSequence, createdOrdinal: ord, publishedCommitSequence: commitSequence, publishedOrdinal: ord,
      });
    }
    stmts.putFactOrdinal().run(item.domain, item.id, commitSequence, ord);
    if (item.itemValue !== undefined) {
      stmts.updateEntryPos().run(commitSequence, ord, world.worldId, item.id);
      stmts.updateEntryRolePos().run(commitSequence, ord, world.worldId, item.id);
      const entryRow = stmts.readOwnerItemEntry().get(world.worldId, item.id) as {
        conversation_id: string | null;
        created_commit_sequence: number;
        created_ordinal: number;
        published_commit_sequence: number;
        published_ordinal: number;
      } | undefined;
      if (entryRow) {
        const convId = entryRow.conversation_id ?? (typeof item.itemValue.conversationId === 'string' ? item.itemValue.conversationId : null);
        const roles = collectOwnerItemRoles(world, item.itemValue, convId);
        for (const [roleId, roleConv] of [...roles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
          stmts.upsertEntryRoleUpdate().run(
            world.worldId, roleId, item.id, roleConv,
            entryRow.created_commit_sequence, entryRow.created_ordinal,
            entryRow.published_commit_sequence, entryRow.published_ordinal,
            commitSequence, ord,
          );
        }
      }
    }
  }

  const hasRoundSourceOrApproval = [...stagedRows.values()].some(({ ref }) =>
    ref.domain === 'memory.roundSource' || ref.domain === 'approvals.approval' || ref.domain === 'approvals.decision');
  const questions = ownerItemCreates.filter(entry => entry.value.questionState).map(entry => {
    const item = entry.value as InboxItem;
    return { item, fields: { category: 'roundSource' as const, pendingId: JSON.stringify(['ownerQuestion', item.sourceId]),
      roleId: item.sourceRole.roleId, conversationId: item.conversationId, attemptId: item.round?.attemptId,
      createdCommitSequence: commitSequence, createdOrdinal: ownerOrdinals.get(entry.ref.id)! } };
  });
  if (!questions.length && !msgCreates.length && !roundReplyCreates.length && !blindCreates.length && !hasRoundSourceOrApproval) return;

  // Step 2: Run ALL extraction, strict scope checks, record building, and DB publication inside SAVEPOINT memory_pub.
  db.exec('SAVEPOINT memory_pub');
  try {
    const publications: PreparedPublication[] = [];
    for (const { item, fields } of questions) {
      const source = readEffective({ domain: 'owner-inbox.source', id: item.sourceId })!.value;
      publications.push({ ...fields, ...cardOriginal(item, source), scope: readExecutionScope(world.worldId, item), roleIds: [] });
    }
    const callerSession = (caller as AuthenticatedCaller & { session?: {
      role?: RoleAddress; scope?: ExecutionScope['scope']; worldId?: string; scopeId?: string;
      tree?: Record<string, unknown>;
    } }).session;

    const revealByMessageId = new Map<string, { conversationId: string; replyId: string }>();
    for (const entry of stagedRows.values()) {
      if (entry.ref.domain === 'conversations.revealDelivery') {
        const rd = entry.next.value as { conversationId?: unknown; replyId?: unknown; mail?: { messageId?: unknown } };
        if (typeof rd.mail?.messageId === 'string' && typeof rd.conversationId === 'string' && typeof rd.replyId === 'string') {
          revealByMessageId.set(rd.mail.messageId, { conversationId: rd.conversationId, replyId: rd.replyId });
        }
      }
    }

    const messageOccurredMs = new Map<string, number>();

    for (const { ref, value: rawMail } of msgCreates) {
      const mail = rawMail as unknown as Message;
      if (!mail || typeof mail.messageId !== 'string' || typeof mail.conversationId !== 'string' ||
          typeof mail.commandId !== 'string' || !Array.isArray(mail.recipients) || !mail.sender) {
        throw new Error(`Incomplete mail metadata for ${ref.id}`);
      }
      const ordinal = msgOrdinals.get(ref.id)!;
      const hint = sourceHints.get(mail.messageId);
      const occurredAtMs = hint?.occurredAtMs ?? nowMs;
      messageOccurredMs.set(mail.messageId, occurredAtMs);

      const correction = readEffective({ domain: 'conversations.correction', id: mail.messageId })?.value as Correction | undefined;
      if (correction) {
        const holder = holderOf(correction.message.role);
        const scope = readExecutionScope(world.worldId, mail);
        const rec = originalRecord({
          ...scope, holder, sourceId: correction.message.messageId, kind: 'correction',
          role: correction.message.role, author: mail.sender, commandId: mail.commandId,
          occurredAtMs, body: mail.body, conversationId: mail.conversationId,
          round: correction.originalAction.round, settingsVersion: correction.originalAction.settingsVersion,
          ...(mail.causeId !== undefined && { causeId: mail.causeId }),
        });
        const rel = explicitRelation(rec.recordId, 'corrects', originalId(correction.originalAction));
        const matter = correctedMatter(world, readEffective, correction.originalAction.causeId, letters);
        const rev = revealByMessageId.get(mail.messageId);
        publications.push({
          category: 'correction',
          pendingId: JSON.stringify(['message', mail.messageId]),
          record: rec,
          relations: supplementing(rec.recordId, [rel], matter),
          scope,
          roleId: correction.message.role.roleId,
          roleIds: collectMessageRoleIds(world, mail, [correction.message.role]),
          conversationId: mail.conversationId,
          messageId: mail.messageId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ordinal,
          messageMap: {
            messageId: mail.messageId, recordId: rec.recordId, holder, sourceId: rec.sourceId,
            conversationId: mail.conversationId, sender: mail.sender, recipients: mail.recipients, ...letterFields(mail),
            authorKind: mail.sender.kind, authorSubjectId: mail.sender.subjectId,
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
        });
        continue;
      }

      const delivery = findRowEffective<Delivery>(
        stagedRows, 'assignments.delivery', val => val.mail?.messageId === mail.messageId,
        hasDeliveryRows ? () => stmts.findDeliveryByMsg().get(mail.messageId) as { value_json?: unknown } | undefined : undefined,
      );
      if (delivery && sameWorld(delivery.mail.role, world) && delivery.commandId === mail.commandId) {
        const holder = holderOf(delivery.mail.role);
        const role = sameWorld(delivery.sender.role, delivery.mail.role) ? delivery.sender.role : delivery.mail.role;
        const scope = readExecutionScope(world.worldId, mail);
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
          roleIds: collectMessageRoleIds(world, mail, [delivery.mail.role, delivery.sender.role]),
          conversationId: mail.conversationId,
          messageId: mail.messageId,
          attemptId: delivery.sender.round?.attemptId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ordinal,
          messageMap: {
            messageId: mail.messageId, recordId: rec.recordId, holder, sourceId: rec.sourceId,
            conversationId: mail.conversationId, sender: mail.sender, recipients: mail.recipients, ...letterFields(mail),
            authorKind: mail.sender.kind, authorSubjectId: mail.sender.subjectId,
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
        stagedRows, 'assignments.assignment', val => val.origin?.messageId === mail.messageId,
        hasAssignmentRows ? () => stmts.findAssignmentByMsg().get(mail.messageId) as { value_json?: unknown } | undefined : undefined,
      );
      if (dispatch && sameWorld(dispatch.origin.role, world) && dispatch.dispatchCommandId === mail.commandId) {
        const holder = holderOf(dispatch.origin.role);
        const scope = readExecutionScope(world.worldId, dispatch);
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
          roleIds: collectMessageRoleIds(world, mail, [dispatch.origin.role, dispatch.offeredTo]),
          conversationId: mail.conversationId,
          messageId: mail.messageId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ordinal,
          messageMap: {
            messageId: mail.messageId, recordId: rec.recordId, holder, sourceId: rec.sourceId,
            conversationId: mail.conversationId, sender: mail.sender, recipients: mail.recipients, ...letterFields(mail),
            authorKind: mail.sender.kind, authorSubjectId: mail.sender.subjectId,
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
        replyTo = letterOriginal(world, letters, mail.causeId);
      }

      const holder = role ? holderOf(role) : holderOf(world);
      const scope = readExecutionScope(world.worldId, mail);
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
      const matter = mail.sender.kind === 'owner' && mail.causeKind === 'assignment'
        ? correctedMatter(world, readEffective, mail.causeId) : undefined;
      const relations = supplementing(rec.recordId, replyTo ? [explicitRelation(rec.recordId, 'reply', originalId(replyTo))] : [], matter);
      const rev = revealByMessageId.get(mail.messageId);
      const roleIds = collectMessageRoleIds(world, mail, [role]);
      publications.push({
        category: 'message',
        pendingId: JSON.stringify(['message', mail.messageId]),
        record: rec,
        relations,
        scope,
        roleId: role?.roleId,
        roleIds,
        conversationId: mail.conversationId,
        messageId: mail.messageId,
        attemptId: round?.attemptId,
        createdCommitSequence: commitSequence,
        createdOrdinal: ordinal,
        messageMap: {
          messageId: mail.messageId, recordId: rec.recordId, holder, sourceId: rec.sourceId,
          conversationId: mail.conversationId, sender: mail.sender, recipients: mail.recipients, ...letterFields(mail),
          authorKind: mail.sender.kind, authorSubjectId: mail.sender.subjectId,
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

    for (const { ref, value, attemptId } of roundReplyCreates) {
      const ordinal = replyOrdinals.get(ref.id)!;
      const source = value as unknown as OriginalSource & {
        kind: 'reply'; body: string; conversationId?: string; occurredAtMs: number; replyTo?: SourceKey;
      };
      const scope = readExecutionScope(world.worldId, source);
      const replyTarget = source.replyTo ?? (source.causeId ? letterOriginal(world, letters, source.causeId) : undefined);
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
        roleIds: sameWorld(source.round.role, world) ? [source.round.role.roleId] : [],
        conversationId: source.conversationId,
        attemptId,
        createdCommitSequence: commitSequence,
        createdOrdinal: ordinal,
        memoryEntry: {
          category: 'roundReply', worldId: world.worldId, entryKey: JSON.stringify([attemptId, source.sourceId]),
          recordId: rec.recordId, conversationId: source.conversationId, attemptId,
          roleId: source.round.role.roleId, occurredAtMs: rec.occurredAtMs,
          createdCommitSequence: commitSequence, createdOrdinal: ordinal,
        },
      });
    }

    for (const entry of stagedRows.values()) {
      const { ref } = entry;
      if (ref.domain === 'memory.roundSource') {
        const source = entry.next.value as unknown as OriginalSource;
        const roundRecId = originalId({ holder: holderOf(source.holder), sourceId: source.sourceId });
        if (entry.next.version > 1 && stmts.hasOriginal().get(roundRecId)) continue;
        const ev = readEffective({ domain: 'execution.finalEvidence', id: source.sourceId })?.value as
          (OriginalSource & {
            kind: 'action' | 'result'; body: string; occurredAtMs: number; conversationId?: string;
            author?: MessageAuthor; replyTo?: SourceKey; approvalAction?: SourceKey;
          }) | undefined;
        if (!ev) throw new Error(`Missing source execution.finalEvidence/${source.sourceId}`);
        const scope = readExecutionScope(world.worldId, ev);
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
          roleIds: [],
          conversationId: ev.conversationId,
          attemptId: source.round.attemptId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ord,
        });
      }

      if (ref.domain === 'approvals.approval') {
        const approval = entry.next.value as unknown as Approval;
        const action = readEffective({ domain: 'approvals.action', id: approval.actionId })?.value as ManagedAction | undefined;
        if (entry.next.version > 1 || (action && stmts.hasOriginal()
          .get(originalId({ holder: holderOf(action.binding.mailbox.role), sourceId: approval.approvalId })))) continue;
        if (!action) throw new Error(`Missing source approvals.action/${approval.actionId}`);
        const mailId = action.binding.mailbox.messageId;
        const mail = readEffective({ domain: 'conversations.message', id: mailId })?.value as Message | undefined;
        if (!mail) throw new Error(`Missing source conversations.message/${mailId}`);
        const ord = otherOrdinals.get(canonTuple(ref.domain, ref.id)) ?? 0;
        const source = action.binding.originalAction;
        const mappedRow = stmts.findMappedMessage().get(mail.messageId) as { occurred_at_ms?: number } | undefined;
        const occurredAtMs = messageOccurredMs.get(mail.messageId) ?? mappedRow?.occurred_at_ms ?? nowMs;
        const scope = readExecutionScope(world.worldId, action.binding);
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
          roleIds: [],
          conversationId: action.binding.mailbox.conversationId,
          attemptId: source.round.attemptId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ord,
        });
      }

      if (ref.domain === 'approvals.decision') {
        const decision = entry.next.value as unknown as ApprovalDecision;
        if (decision.outcome !== 'rejected') continue;
        const ownerDec = readEffective({ domain: 'owner.decision', id: decision.decisionId })?.value as
          { decidedAtMs?: number; commandId?: string } | undefined;
        const approval = readEffective({ domain: 'approvals.approval', id: decision.approvalId })?.value as Approval | undefined;
        const action = readEffective({ domain: 'approvals.action', id: decision.actionId })?.value as ManagedAction | undefined;
        if (action && stmts.hasOriginal()
          .get(originalId({ holder: holderOf(action.binding.mailbox.role), sourceId: decision.decisionId }))) continue;
        if (!ownerDec || !approval || !action || decision.reason === undefined) {
          throw new Error('Missing source for approval rejection');
        }
        const ord = otherOrdinals.get(canonTuple(ref.domain, ref.id)) ?? 0;
        const source = action.binding.originalAction;
        const scope = readExecutionScope(world.worldId, action.binding);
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
        const matter = correctedMatter(world, readEffective, source.causeId, letters);
        publications.push({
          category: 'rejection',
          pendingId: JSON.stringify(['rejection', decision.decisionId]),
          record: rec,
          relations: supplementing(rec.recordId, [rel], matter),
          scope,
          roleId: source.round.role.roleId,
          roleIds: [],
          conversationId: action.binding.mailbox.conversationId,
          attemptId: source.round.attemptId,
          createdCommitSequence: commitSequence,
          createdOrdinal: ord,
        });
      }
    }

    const blinds: PreparedBlind[] = blindCreates.map(({ key, value }) => {
      const ord = blindOrdinals.get(key)!;
      const hint = sourceHints.get(key);
      const occurredAtMs = hint?.occurredAtMs ?? nowMs;
      const holder = holderOf(world);
      // BlindReplyView/Params intentionally carry no `scope` field in contract schema; derive from caller/role.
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
        roleIds: collectBlindRoleIds(readEffective, world, value.conversationId, value.memberVersion, value.author, value.collector),
        body: value.body,
        sourceRefs: value.sourceRefs ?? [],
        commandId: value.receipt.commandId,
        occurredAtMs,
        createdCommitSequence: commitSequence,
        createdOrdinal: ord,
      };
    });

    if (publications.length || blinds.length) {
      for (const b of blinds) {
        onMemoryStage?.({
          stage: 'blindReply',
          sourceId: JSON.stringify([b.conversationId, b.replyId]),
          recordId: b.recordId,
          category: 'blindReply',
        });
        writeBlindReplyRows(stmts, {
          ...b, worldId: b.scope.worldId, scope: b.scope.scope,
          scopeId: b.scope.scope === 'node' ? b.scope.scopeId : undefined,
        }, b.createdCommitSequence, b.createdOrdinal);
      }

      // Phase 1: endpoints & mappings (validate & normalize via `appendOriginal`; use `insertNewRow` to skip pre-read on new rows).
      const writtenRows = new Map<string, VersionedRow>();
      const txAdapter = {
        world,
        readRow(ref: RowRef): VersionedRow | undefined {
          const key = canonTuple(ref.domain, ref.id);
          return writtenRows.get(key) ?? stagedRows.get(key)?.next;
        },
      };
      const applyOriginalRows = (rows: ReturnType<typeof appendOriginal>['rows']) => {
        for (const row of rows) {
          const key = canonTuple(row.ref.domain, row.ref.id);
          if (stagedRows.has(key)) continue;
          writtenRows.set(key, row.next);
          const info = stmts.insertNewRow.run(
            row.ref.domain, row.ref.id, row.next.version, JSON.stringify(row.next.value), commitSequence,
          );
          if (info.changes === 0) {
            const existing = readEffective(row.ref);
            if (!isDeepStrictEqual(existing?.value, row.next.value)) {
              throw new Error('Conflicting immutable memory source: ' + row.ref.id);
            }
          }
        }
      };

      for (const pub of publications) {
        const manualKey = canonTuple('memory.original', pub.record.recordId);
        if (!stagedRows.has(manualKey)) {
          onMemoryStage?.({
            stage: 'original',
            sourceId: pub.record.sourceId,
            recordId: pub.record.recordId,
            category: pub.category,
          });
        }
        applyOriginalRows(appendOriginal(txAdapter, pub.record, []).rows);
        if (pub.messageMap) writeMessageMapRow(stmts, pub.messageMap);
        if (pub.memoryEntry) {
          writeEntryWithRoles(stmts, {
            ...pub.memoryEntry,
            publishedCommitSequence: pub.memoryEntry.createdCommitSequence,
            publishedOrdinal: pub.memoryEntry.createdOrdinal,
            roleIds: pub.roleIds,
          });
        }
      }

      // Phase 2: relations
      for (const pub of publications) {
        if (!pub.relations.length) continue;
        onMemoryStage?.({
          stage: 'relation',
          sourceId: pub.record.sourceId,
          recordId: pub.record.recordId,
          category: pub.category,
        });
        const relRows = appendOriginal(txAdapter, pub.record, pub.relations).rows.filter(
          (r: { ref: RowRef }) => r.ref.domain === 'memory.relation',
        );
        applyOriginalRows(relRows);
      }
    }

    db.exec('RELEASE memory_pub');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK TO memory_pub; RELEASE memory_pub');
    const errMsg = error instanceof Error ? error.message : String(error);
    recordPendingFromStaged(
      stmts, ctx, msgCreates, msgOrdinals, roundReplyCreates, replyOrdinals,
      blindCreates, blindOrdinals, otherOrdinals, errMsg,
    );
    for (const { item, fields } of questions) {
      const key = { holder: holderOf(world), sourceId: item.sourceId };
      insertPendingSourceRow(stmts, { ...fields, ...key, recordId: originalId(key), worldId: world.worldId,
        scope: item.scope, scopeId: item.scopeId, pendingPayload: { kind: 'ownerQuestion', itemId: item.itemId }, errorMessage: errMsg });
    }
  }
}
