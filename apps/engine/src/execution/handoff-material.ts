import type { DatabaseSync } from 'node:sqlite';
import { registered } from '@rawdesk/artifact-store/delivery';
import { todoRef } from '@rawdesk/assignments/todos';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { ApprovalDecision, ManagedAction } from '@rawdesk/contracts/approval';
import { canonicalJson, type ExecutionScope, type InstanceAddress, type Message, type MessageAuthor, type MessageCauseKind, type RecipientReceipt, type RoleAddress } from '@rawdesk/contracts/base';
import type { Correction } from '@rawdesk/contracts/intervention';
import type { ActivityDetail, OriginalRecord, OriginalRelation, Source } from '@rawdesk/contracts/original';
import type { OriginalSource } from '@rawdesk/contracts/round';
import type { ArtifactVersion, Assignment, AssignmentAction, AssignmentClaim, Delivery, Todo } from '@rawdesk/contracts/work';
import { sameWorld } from '@rawdesk/conversations/members';
import { originalId } from '@rawdesk/memory/originals';
import { relationId } from '@rawdesk/memory/relations';
import type { FirstInput } from '@rawdesk/occupancy/handoff';
import {
  calibrationScale, carryHandoffInput, clearHandoffInput, measurementUnit, summaryReplyLimit, summaryRoom, type CarryTarget, type HandoffCandidate, type HandoffEncoder,
  type HandoffBaseInput, type HandoffMaterial, type HandoffMaterialKind, type HandoffSource,
} from '@rawdesk/occupancy/handoff-input';
import { workRecordId } from '@rawdesk/search-views/original-links';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { canReadMailSource, readBlindReply, readMailOriginal } from '@rawdesk/sqlite-store/group-read';
import { readWorktree } from '@rawdesk/workspaces/trees';
import { settingsFor, type RoleSelection } from './role-input.js';
import { deliveryRef, mailScope, type MailIntent } from './wake.js';

type BlockSelection = { kind: HandoffMaterialKind; sources: readonly HandoffSource[] };
type CommonInput = { role: RoleAddress; selection: RoleSelection };
type ClearRequest = CommonInput & { mode: 'clear' };
type CarryRequest = CommonInput & {
  mode: 'carry';
  handoffId: string;
  sourceWatermark: number;
  target: CarryTarget;
  blocks?: readonly BlockSelection[];
  encoder?: HandoffEncoder;
  // The existing artifact read authority, evaluated for the target role and scope.
  canReadArtifact(assignment: Assignment): boolean;
};

type OriginalRef = Extract<HandoffSource, { kind: 'original' }>;
type RoundRef = Extract<HandoffSource, { kind: 'round' }>;
type TodoSource = Extract<HandoffSource, { kind: 'todo' }>;
type ReadMaterial = { item: HandoffMaterial; sequence: number; correctionTopic?: string } | 'unavailable' | 'notTransferable';
type RoundEvidence = OriginalSource & Pick<OriginalRecord, 'kind' | 'body'> & { activity?: ActivityDetail };

function originalSource({ holder: { deviceId, instanceId }, sourceId }: Source): OriginalRef {
  return { kind: 'original', holder: { deviceId, instanceId }, sourceId };
}

function roundSource(evidence: RoundEvidence): RoundRef {
  return { ...originalSource(evidence), kind: 'round', role: evidence.round.role, attemptId: evidence.round.attemptId };
}

function sameRole(a: RoleAddress | undefined, b: RoleAddress) {
  return a?.roleId === b.roleId && sameWorld(a, b);
}

function sameHolder(a: InstanceAddress, b: InstanceAddress) {
  return a.deviceId === b.deviceId && a.instanceId === b.instanceId;
}

function scopeMatches(fields: Pick<OriginalRecord, 'scope' | 'worldId' | 'scopeId'>, scope: ExecutionScope) {
  return fields.worldId === scope.worldId &&
    (scope.scope === 'world' ? fields.scope === 'world' && fields.scopeId === undefined
      : fields.scope === 'node' && fields.scopeId === scope.scopeId);
}

function factKind(evidence: RoundEvidence) {
  try { return (JSON.parse(evidence.body) as { kind?: string } | null)?.kind; }
  catch { return undefined; }
}

function isToolResult(evidence: RoundEvidence) {
  if (evidence.activity) return evidence.activity.kind === 'toolResult';
  if (evidence.kind !== 'result') return false;
  try {
    const key: unknown = JSON.parse(evidence.sourceId);
    return Array.isArray(key) && key[1] === 'result' && typeof key[3] === 'string';
  } catch { return false; }
}

function materialReader(db: DatabaseSync, tx: TransactionReader, request: CarryRequest) {
  const { role, sourceWatermark, selection: { scope } } = request;
  const viewer = { author: { ...tx.world, kind: 'role' as const, subjectId: role.roleId } };
  const row = db.prepare('SELECT value_json, commit_sequence FROM current_rows WHERE domain=? AND id=? AND commit_sequence<=?');
  const rows = db.prepare('SELECT id, value_json, commit_sequence FROM current_rows WHERE domain=? AND commit_sequence<=? ORDER BY commit_sequence, id');
  const deliveryByMail = db.prepare(`SELECT value_json FROM current_rows WHERE domain='assignments.delivery'
    AND json_extract(value_json, '$.mail.messageId')=?`);
  const relationsFrom = db.prepare(`SELECT value_json FROM current_rows WHERE domain='memory.relation' AND commit_sequence<=?
    AND json_extract(value_json, '$.fromRecordId')=? ORDER BY id`);
  const relationsTo = db.prepare(`SELECT value_json FROM current_rows WHERE domain='memory.relation' AND commit_sequence<=?
    AND json_extract(value_json, '$.toRecordId')=? ORDER BY id`);

  const current = <T>(domain: string, id: string) => tx.readRow({ domain, id })?.value as T | undefined;
  function atSource<T>(domain: string, id: string) {
    const found = row.get(domain, id, sourceWatermark);
    return found && { value: JSON.parse(String(found.value_json)) as T, sequence: Number(found.commit_sequence) };
  }
  function* through<T>(domain: string) {
    for (const found of rows.iterate(domain, sourceWatermark)) {
      yield { id: String(found.id), value: JSON.parse(String(found.value_json)) as T, sequence: Number(found.commit_sequence) };
    }
  }

  // An assignment's version can advance after the cut. Its immutable origin
  // letter dates the assignment, and gives the same link before and after collection.
  type MessageMeta = {
    scope: ExecutionScope['scope'];
    worldId: string;
    scopeId?: string;
    messageId: string;
    memberVersion?: number;
    conversationId: string;
    sender: MessageAuthor;
    recipients: RoleAddress[];
    commandId: string;
    causeKind?: MessageCauseKind;
    causeId?: string;
    commitSequence: number;
    body?: string;
  };
  const mappedMsgStmt = db.prepare(`SELECT message_id, record_id, conversation_id, sender_json, recipients_json, scope, scope_id,
    world_id, command_id, cause_kind, cause_id, commit_sequence
    FROM memory_message_map WHERE message_id=? AND commit_sequence<=?`);
  const pendingMsgStmt = db.prepare(`SELECT role_id, holder_device_id, holder_instance_id, world_id, scope, scope_id,
    conversation_id, message_id, created_commit_sequence, payload_json
    FROM memory_pending_sources
    WHERE message_id=? AND category IN ('message','assignment','delivery','correction') AND created_commit_sequence<=? LIMIT 1`);
  const mappedMsgList = db.prepare(`SELECT message_id, record_id, conversation_id, sender_json, recipients_json, scope, scope_id,
    world_id, command_id, cause_kind, cause_id, commit_sequence
    FROM memory_message_map WHERE world_id=? AND commit_sequence<=? ORDER BY commit_sequence, message_id`);
  const pendingMsgList = db.prepare(`SELECT role_id, holder_device_id, holder_instance_id, world_id, scope, scope_id,
    conversation_id, message_id, created_commit_sequence, payload_json
    FROM memory_pending_sources
    WHERE world_id=? AND category IN ('message','assignment','delivery','correction') AND message_id IS NOT NULL AND created_commit_sequence<=?
    ORDER BY created_commit_sequence, pending_id`);
  const entryCreatedStmt = db.prepare('SELECT created_commit_sequence FROM memory_entries WHERE record_id=? LIMIT 1');

  const rowToMeta = (r: Record<string, unknown>, isPending = false): { value: MessageMeta; sequence: number } | undefined => {
    if (!isPending) {
      const sequence = Number(r.commit_sequence);
      const original = current<OriginalRecord>('memory.original', String(r.record_id));
      return {
        sequence,
        value: {
          scope: String(r.scope) as ExecutionScope['scope'],
          worldId: String(r.world_id),
          ...(typeof r.scope_id === 'string' && { scopeId: r.scope_id }),
          messageId: String(r.message_id),
          conversationId: String(r.conversation_id),
          sender: JSON.parse(String(r.sender_json)) as MessageAuthor,
          recipients: JSON.parse(String(r.recipients_json)) as RoleAddress[],
          commandId: String(r.command_id),
          ...(typeof r.cause_kind === 'string' && { causeKind: r.cause_kind as MessageCauseKind }),
          ...(typeof r.cause_id === 'string' && { causeId: r.cause_id }),
          commitSequence: sequence,
          ...(original?.body !== undefined && { body: original.body }),
        },
      };
    }
    const payload = typeof r.payload_json === 'string'
      ? (JSON.parse(r.payload_json) as { commandId?: unknown; sender?: MessageAuthor; causeKind?: MessageCauseKind; causeId?: string; recipients?: RoleAddress[] })
      : {};
    if (!payload.sender || typeof payload.commandId !== 'string' || typeof r.conversation_id !== 'string') {
      return undefined;
    }
    const sequence = Number(r.created_commit_sequence);
    const recipients: RoleAddress[] = Array.isArray(payload.recipients) ? payload.recipients : [];
    return {
      sequence,
      value: {
        scope: String(r.scope) as ExecutionScope['scope'],
        worldId: String(r.world_id),
        ...(typeof r.scope_id === 'string' && { scopeId: r.scope_id }),
        messageId: String(r.message_id),
        conversationId: r.conversation_id,
        sender: payload.sender,
        recipients,
        commandId: payload.commandId,
        ...(payload.causeKind !== undefined && { causeKind: payload.causeKind }),
        ...(payload.causeId !== undefined && { causeId: payload.causeId }),
        commitSequence: sequence,
      },
    };
  };

  const assignment = (id: string) => current<Assignment>('assignments.assignment', id);
  const mailAt = (id: string): { value: MessageMeta; sequence: number } | undefined => {
    const live = atSource<Message>('conversations.message', id);
    if (live) return live;
    const mapped = mappedMsgStmt.get(id, sourceWatermark) as Record<string, unknown> | undefined;
    if (mapped) return rowToMeta(mapped, false);
    const pending = pendingMsgStmt.get(id, sourceWatermark) as Record<string, unknown> | undefined;
    if (pending) return rowToMeta(pending, true);
  };
  const canRead = (source: Source) => canReadMailSource(db, viewer, { ...source, recordId: originalId(source) });
  const addressed = (mail: Pick<MessageMeta, 'recipients'> | undefined) => mail?.recipients.some(to => sameRole(to, role)) === true;
  function workFor(id: string, mail?: Pick<MessageMeta, 'causeKind' | 'causeId'>) {
    const work = assignment(id) ?? atSource<Delivery>('assignments.delivery', id)?.value;
    if (work || mail?.causeKind !== 'assignment' || mail.causeId === undefined) return work;
    const dispatch = assignment(mail.causeId);
    if (dispatch?.origin.messageId === id) return dispatch;
    const delivery = deliveryByMail.get(id);
    return delivery && JSON.parse(String(delivery.value_json)) as Delivery;
  }

  function resolveOriginal(source: OriginalRef) {
    const supplied = mailAt(source.sourceId);
    const work = workFor(source.sourceId, supplied?.value);
    const ref = work && ('deliveryId' in work ? work.mail : work.origin);
    const canonical = work && ref ? originalSource({ holder: ref.role,
      sourceId: 'deliveryId' in work ? work.deliveryId : work.assignmentId }) : source;
    const mail = ref ? mailAt(ref.messageId) : supplied;
    const holder = ref?.role ?? mail?.value.sender;
    if ((ref && mail?.value.conversationId !== ref.conversationId) ||
        (holder && (!sameHolder(holder, source.holder) || !sameWorld(holder, role)))) return;
    return { source: canonical, work, mail, holder };
  }

  function visibleOriginal(requested: OriginalRef) {
    const found = resolveOriginal(requested);
    if (!found || !canRead(found.source) || (found.mail && !canRead({
      holder: found.holder ?? found.source.holder, sourceId: found.mail.value.messageId,
    }))) return;
    return found;
  }

  // The recipient's read marker survives transport collection. Acceptance and even
  // an ended attempt alone do not prove consumption at this cut. The origin copy
  // of a dispatch, unlike the offered role's copy, is history from the start.
  function historical(mail: MessageMeta, work?: Assignment | Delivery) {
    if (!addressed(mail) || (work && 'origin' in work && !sameRole(work.offeredTo, role))) return true;
    const ref = deliveryRef(mail.messageId, role.roleId);
    const reading = atSource<Pick<RecipientReceipt, 'readRound'>>('conversations.readInput', ref.id);
    if (reading) return sameRole(reading.value.readRound?.role, role);
    const receipt = atSource<RecipientReceipt>(ref.domain, ref.id)?.value;
    return receipt?.status === 'consumed' && sameRole(receipt.recipient, role) && receipt.messageId === mail.messageId &&
      (mail.memberVersion === undefined || receipt.memberVersion === mail.memberVersion);
  }

  const rejectionLetter = db.prepare(`SELECT event_json ->> '$.data.message.messageId' AS message_id FROM events
    WHERE commit_sequence=? AND event_json ->> '$.kind'='approvals.correction' AND event_json ->> '$.data.decisionId'=?`);

  function relations(query: typeof relationsFrom, recordId: string) {
    return query.all(sourceWatermark, recordId).map(row => JSON.parse(String(row.value_json)) as OriginalRelation)
      .filter(edge => edge.edgeId === relationId(edge));
  }

  function readOriginal(requested: OriginalRef, kind: HandoffMaterialKind): ReadMaterial {
    const found = visibleOriginal(requested);
    if (!found) return 'unavailable';
    const { source, work, mail } = found;
    if (mail && !historical(mail.value, work)) return 'notTransferable';
    const recordId = originalId(source);
    const linkedId = work && workRecordId(db, work, { canRead: record => Boolean(record.role && sameWorld(record.role, role)) && canRead(record),
      canFollow: () => true });
    const origId = linkedId ?? recordId;
    const saved = atSource<OriginalRecord>('memory.original', origId);
    const entrySeq = !saved
      ? (entryCreatedStmt.get(origId) as { created_commit_sequence?: unknown } | undefined)?.created_commit_sequence
      : undefined;
    const lateReconciled = typeof entrySeq === 'number' && entrySeq <= sourceWatermark
      ? current<OriginalRecord>('memory.original', origId)
      : undefined;
    const savedRecord = saved?.value ?? lateReconciled ?? (mail ? current<OriginalRecord>('memory.original', origId) : undefined);
    const stored = savedRecord && readMailOriginal(db, viewer, origId);
    const letter = mail?.value;
    const decision = atSource<ApprovalDecision>('approvals.decision', source.sourceId);
    const actionId = decision?.value.actionId ?? (letter?.causeKind === 'action' ? letter.causeId : undefined);
    const action = actionId && current<ManagedAction>('approvals.action', actionId);
    const decisionRole = action ? action.binding.mailbox.role : undefined;
    if (decision && (!decisionRole || !sameHolder(decisionRole, source.holder) || !sameWorld(decisionRole, role))) return 'unavailable';
    const opening = letter && action && letter.recipients.length === 0;
    const sequence = mail?.sequence ?? decision?.sequence ?? saved?.sequence ??
      (lateReconciled && typeof entrySeq === 'number' ? entrySeq : undefined);
    const correction = letter && atSource<Correction>('conversations.correction', letter.messageId);
    const oldApproval = stored?.kind === 'approval' || opening || decision?.value.outcome === 'approved';
    if (sequence === undefined || (savedRecord && !stored)) return 'unavailable';
    if (oldApproval) return kind === 'approval' ? { item: { source, historicalApproval: true }, sequence } : 'notTransferable';

    const rejection = decision?.value.outcome === 'rejected';
    if (rejection) {
      // The signed decision and its correction letter represent the same input.
      const id = rejectionLetter.get(decision.sequence, decision.value.decisionId)?.message_id;
      const alias = typeof id === 'string' && mailAt(id);
      if (alias && !historical(alias.value)) return 'notTransferable';
    }
    const body = stored?.body ?? letter?.body ?? (rejection ? decision.value.reason : undefined);
    const author = letter?.sender ?? stored?.author;
    if (body === undefined) return 'unavailable';
    if (kind === 'approval' || (stored && (stored.kind === 'action' || stored.kind === 'result'))) return 'notTransferable';
    if ((kind === 'correction' || kind === 'constraint') &&
        !addressed(letter) && !sameRole(correction?.value.message.role ?? (decision ? decisionRole : stored?.role), role))
      return 'notTransferable';
    if (kind !== 'correction') return { item: { source, body }, sequence };
    const edge = relations(relationsFrom, recordId).find(link => link.kind === 'corrects');
    if (!correction && !rejection && stored?.kind !== 'correction' && stored?.kind !== 'rejection' && !edge &&
        !(author?.kind === 'owner' && action && sameRole(decisionRole, role))) return 'notTransferable';

    const subject = correction?.value.originalAction ?? (action ? action.binding.originalAction : undefined);
    const cause = stored?.causeId ?? letter?.causeId;
    const correctionTopic = subject ? originalId(subject) : edge?.toRecordId ?? (cause
      ? originalId({ holder: source.holder, sourceId: cause }) : recordId);
    return { item: { source, body }, sequence, correctionTopic };
  }

  function roundKind(evidence: RoundEvidence): HandoffMaterialKind | undefined {
    if (evidence.activity?.kind === 'approval' ||
        (!evidence.activity && evidence.kind === 'action' && (factKind(evidence) === 'driver.toolRequest' ||
          current<ManagedAction>('approvals.action', evidence.sourceId)?.binding.originalAction.sourceId === evidence.sourceId)))
      return 'approval';
    if (isToolResult(evidence)) return;
    if (evidence.kind === 'reply' || evidence.activity?.kind === 'speech') return 'interaction';
  }

  function readRound(source: RoundRef, kind: HandoffMaterialKind): ReadMaterial {
    const currentEvidence = atSource<RoundEvidence>('execution.finalEvidence', source.sourceId);
    const row = currentEvidence ?? atSource<RoundEvidence>('execution.mailSource', source.sourceId);
    if (!row) return 'unavailable';
    const { value: evidence, sequence } = row;
    if (!sameWorld(source.role, role) || !sameRole(evidence.round.role, source.role) ||
        evidence.round.attemptId !== source.attemptId || originalId(evidence) !== originalId(source) || !canRead(source) ||
        !visibleOriginal(originalSource({ holder: tx.world, sourceId: evidence.causeId })) ||
        (!currentEvidence && evidence.kind === 'reply' && !visibleOriginal(originalSource({ holder: tx.world, sourceId: evidence.sourceId }))))
      return 'unavailable';
    if (evidence.kind === 'reply') {
      const letter = mailAt(evidence.sourceId);
      if (letter && !historical(letter.value)) return 'notTransferable';
    }
    const acquired = roundKind(evidence);
    if (kind === 'approval' && acquired === 'approval') return { item: { source, historicalApproval: true }, sequence };
    if ((kind === 'interaction' || kind === 'interrupted' || kind === 'progress') && acquired === 'interaction')
      return { item: { source, body: evidence.body }, sequence };
    return 'notTransferable';
  }

  function visibleAssignment(id: string) {
    const job = assignment(id);
    if (job && mailAt(job.origin.messageId) && visibleOriginal(originalSource({ holder: job.origin.role, sourceId: id })))
      return job;
  }

  function roleAssignments() {
    // Assignment ownership comes from the dispatch, a claim, or an explicit
    // transfer. A letter quoting the assignment cannot change its ownership.
    const ids = new Set<string>();
    for (const row of db.prepare(`SELECT id, value_json FROM current_rows WHERE domain='assignments.assignment'
      AND (value_json ->> '$.origin.role.roleId'=? OR value_json ->> '$.offeredTo.roleId'=?) ORDER BY id`).iterate(role.roleId, role.roleId)) {
      const job = JSON.parse(String(row.value_json)) as Assignment;
      if (sameRole(job.origin.role, role) || sameRole(job.offeredTo, role)) ids.add(String(row.id));
    }
    for (const { id, value } of through<AssignmentClaim>('assignments.claim')) {
      if (sameRole(value.claimant.role, role)) ids.add(id);
    }
    for (const { value } of through<AssignmentAction>('assignments.action')) {
      if (sameRole(value.toRole, role)) ids.add(value.assignmentId);
      else if (ids.has(value.assignmentId) && !sameRole(assignment(value.assignmentId)?.origin.role, role))
        ids.delete(value.assignmentId);
    }
    const jobs = new Map<string, Assignment>();
    for (const id of ids) {
      const job = visibleAssignment(id);
      if (job && scopeMatches(job, scope)) jobs.set(id, job);
    }
    return jobs;
  }
  let jobs: ReturnType<typeof roleAssignments> | undefined;
  const ownedJobs = () => jobs ??= roleAssignments();

  function readArtifact(source: Extract<HandoffSource, { kind: 'artifact' }>): ReadMaterial {
    const id = JSON.stringify([source.ref.holder.deviceId, source.ref.holder.instanceId, source.ref.artifactId, source.ref.version]);
    const version = atSource('artifacts.version', id);
    const artifact = version && registered(tx, source.ref);
    if (!artifact) return 'unavailable';
    const job = visibleAssignment(artifact.assignmentId);
    if (!job || !request.canReadArtifact(job)) return 'unavailable';
    const tree = readWorktree(tx, artifact.worktreeId);
    if (!tree || tree.holder.deviceId !== source.ref.holder.deviceId ||
        tree.holder.instanceId !== source.ref.holder.instanceId) return 'unavailable';
    return { item: { source, byteLength: artifact.byteLength, commit: artifact.commit, workspace: tree.checkout },
      sequence: version.sequence };
  }

  function todoAt(key: Pick<Todo, 'assignmentId' | 'todoId'>) {
    const saved = atSource<Todo>('assignments.todo', todoRef(key).id);
    if (saved) return saved;
    // The current row keeps only the latest edit. Recover a previous value from
    // the applied command when a todo was updated after the handoff cut.
    const receipt = db.prepare(`SELECT request_json -> '$.params' AS value_json, commit_sequence FROM command_receipts
      WHERE commit_sequence<=? AND request_json ->> '$.method'='assignments.putTodo' AND receipt_json ->> '$.status'='applied'
      AND request_json ->> '$.params.assignmentId'=? AND request_json ->> '$.params.todoId'=?
      ORDER BY commit_sequence DESC LIMIT 1`).get(sourceWatermark, key.assignmentId, key.todoId);
    return receipt && { value: JSON.parse(String(receipt.value_json)) as Todo, sequence: Number(receipt.commit_sequence) };
  }

  function read(source: HandoffSource, kind: HandoffMaterialKind): ReadMaterial {
    switch (source.kind) {
      case 'original':
        return readOriginal(source, kind);
      case 'round':
        return readRound(source, kind);
      case 'artifact':
        return kind === 'file' ? readArtifact(source) : 'notTransferable';
      case 'todo': {
        if (!visibleAssignment(source.assignmentId)) return 'unavailable';
        const todo = todoAt(source);
        if (!todo || (todo.value.source && !visibleOriginal(originalSource({
          holder: todo.value.source.role, sourceId: todo.value.source.messageId,
        })))) return 'unavailable';
        const { title, status, blocker, nextStep, acceptance } = todo.value;
        if (kind === 'constraint' && !ownedJobs().has(source.assignmentId)) return 'notTransferable';
        const body = source.field === 'acceptance' && (kind === 'constraint' || kind === 'interaction') ? acceptance
          : source.field === 'status' && kind === 'pending' ? canonicalJson({ title, status, blocker, nextStep }) : undefined;
        return body ? { item: { source, body }, sequence: todo.sequence } : 'notTransferable';
      }
      case 'blindReply': {
        if (kind !== 'interaction') return 'notTransferable';
        const reply = readBlindReply(db, viewer, source.conversationId, source.replyId);
        if (!reply || reply.receipt.commitSequence > sourceWatermark) return 'unavailable';
        return { item: { source, body: reply.body }, sequence: reply.receipt.commitSequence };
      }
    }
  }

  function collect() {
    const selected: BlockSelection[] = [];
    const add = (kind: HandoffMaterialKind, sources: readonly HandoffSource[]) => selected.push({ kind, sources });
    const jobs = ownedJobs();
    const indexed = new Set<string>();
    const workRoots = new Set<string>();
    const representedRejections = new Set<string>();
    const addOriginal = (kind: HandoffMaterialKind, source: OriginalRef) => {
      const recordId = originalId(source);
      if (indexed.has(recordId)) return;
      indexed.add(recordId);
      add(kind, [source]);
    };
    for (const job of jobs.values()) {
      const source = originalSource({ holder: job.origin.role, sourceId: job.assignmentId });
      workRoots.add(originalId(source));
      const origin = mailAt(job.origin.messageId);
      if (origin && historical(origin.value, job)) addOriginal('objective', source);
    }

    function* messages() {
      const seen = new Set<string>();
      for (const { value: mail } of through<Message>('conversations.message')) {
        if (!sameWorld(mail.sender, role)) continue;
        seen.add(mail.messageId);
        yield mail as MessageMeta;
      }
      for (const row of mappedMsgList.iterate(tx.world.worldId, sourceWatermark)) {
        const msgId = String(row.message_id);
        if (seen.has(msgId)) continue;
        const meta = rowToMeta(row as Record<string, unknown>, false)?.value;
        if (!meta || !sameWorld(meta.sender, role)) continue;
        seen.add(msgId);
        yield meta;
      }
      for (const row of pendingMsgList.iterate(tx.world.worldId, sourceWatermark)) {
        const msgId = String(row.message_id);
        if (seen.has(msgId)) continue;
        const meta = rowToMeta(row as Record<string, unknown>, true)?.value;
        if (!meta || !sameWorld(meta.sender, role)) continue;
        seen.add(msgId);
        yield meta;
      }
    }
    function owned(mail: MessageMeta) {
      if ((mail.sender.kind === 'role' && mail.sender.subjectId === role.roleId) || addressed(mail)) return true;
      return mail.causeKind === 'action' && mail.causeId !== undefined &&
        sameRole(current<ManagedAction>('approvals.action', mail.causeId)?.binding.mailbox.role, role);
    }
    const aboutJobs = db.prepare(`SELECT 1 FROM command_receipts WHERE commit_sequence=? AND command_id=?
      AND request_json ->> '$.method'='assignments.returnForRework'
      AND request_json ->> '$.params.messageId'=?`);
    const rejectionByMail = db.prepare(`SELECT event_json ->> '$.data.decisionId' AS decision_id FROM events WHERE commit_sequence=?
      AND event_json ->> '$.kind'='approvals.correction' AND event_json ->> '$.data.message.messageId'=?`);
    const loose: OriginalRef[] = [];
    for (const mail of messages()) {
      const job = mail.causeKind === 'assignment' && mail.causeId && jobs.has(mail.causeId);
      if ((!owned(mail) && !job) || !scopeMatches(mailScope(tx, role, { ...mail, body: mail.body ?? '', memberVersion: 0 }), scope)) continue;
      const roundReply = atSource<RoundEvidence>('execution.mailSource', mail.messageId);
      if (roundReply && sameRole(roundReply.value.round.role, role)) continue;
      const found = visibleOriginal(originalSource({ holder: mail.sender, sourceId: mail.messageId }));
      if (!found) continue;
      const { source, work } = found;
      if (!historical(mail, work)) continue;
      if (work && jobs.has(work.assignmentId)) {
        workRoots.add(originalId(source));
        addOriginal('deliveryId' in work ? 'progress' : 'objective', source);
      } else if (job && aboutJobs.get(mail.commitSequence, mail.commandId, mail.messageId)) addOriginal('revision', source);
      else if (atSource('conversations.correction', mail.messageId) ||
          (mail.sender.kind === 'owner' && addressed(mail))) {
        const material = readOriginal(source, 'correction');
        if (typeof material !== 'string') {
          addOriginal('correction', source);
          const event = rejectionByMail.get(mail.commitSequence, mail.messageId);
          if (typeof event?.decision_id === 'string') representedRejections.add(event.decision_id);
        } else loose.push(source);
      } else if (typeof readOriginal(source, 'approval') !== 'string') addOriginal('approval', source);
      else loose.push(source);
    }

    // Only corrections need discovery. Resolve explicit supplement edges by primary key.
    const corrections = db.prepare(`SELECT value_json FROM current_rows WHERE domain='memory.original'
      AND value_json ->> '$.kind' IN ('correction','rejection') AND value_json ->> '$.role.roleId'=?
      AND commit_sequence<=? ORDER BY commit_sequence, id`);
    for (const row of corrections.iterate(role.roleId, sourceWatermark)) {
      const value = JSON.parse(String(row.value_json)) as OriginalRecord;
      if (!scopeMatches(value, scope)) continue;
      if (value.role && sameRole(value.role, role) && (value.kind === 'correction' || value.kind === 'rejection') &&
          !representedRejections.has(value.sourceId)) {
        const source = originalSource(value);
        if (typeof readOriginal(source, 'correction') !== 'string') addOriginal('correction', source);
      }
    }
    // Only explicit supplements extend the selected assignment and delivery
    // chains. Ordinary reply edges belong to the interaction history. The owner's
    // correction of the assignee's work supplements the assigning role's original.
    for (const id of workRoots) {
      for (const edge of relations(relationsTo, id)) {
        if (edge.kind !== 'supplements') continue;
        const linked = atSource<OriginalRecord>('memory.original', edge.fromRecordId)?.value;
        if (!linked || !scopeMatches(linked, scope)) continue;
        if (linked?.kind !== 'message' && linked?.kind !== 'reply' && linked?.kind !== 'correction' && linked?.kind !== 'rejection') continue;
        if (atSource('execution.mailSource', linked.sourceId) ||
            atSource<RoundEvidence>('execution.finalEvidence', linked.sourceId)?.value.kind === 'reply') continue;
        const source = originalSource(linked);
        if (typeof readOriginal(source, 'revision') === 'string') continue;
        workRoots.add(linked.recordId);
        addOriginal('revision', source);
      }
    }

    for (const { value } of through<ArtifactVersion>('artifacts.version')) {
      if (jobs.has(value.assignmentId)) add('file', [{ kind: 'artifact', ref: value.ref }]);
    }
    for (const row of db.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.todo' ORDER BY id").iterate()) {
      const key = JSON.parse(String(row.value_json)) as Todo;
      if (!jobs.has(key.assignmentId)) continue;
      const todo = todoAt(key)?.value;
      if (!todo) continue;
      const status: TodoSource = { kind: 'todo', assignmentId: todo.assignmentId, todoId: todo.todoId, field: 'status' };
      if (typeof read(status, 'pending') === 'string') continue;
      if (todo.acceptance) add('constraint', [{ ...status, field: 'acceptance' }]);
      add('pending', [status]);
    }

    const speech = new Map<string, { fragments: RoundRef[]; reply?: RoundRef; completed?: boolean }>();
    // Match the partial index. Legacy terminal facts have no activity or tool call ID.
    // A tool result that looks like a terminal report must never complete a round.
    const history = db.prepare(`SELECT value_json FROM current_rows
      WHERE domain IN ('execution.finalEvidence','execution.mailSource')
      AND (value_json ->> '$.activity.kind' IN ('speech','approval') OR value_json ->> '$.kind'='reply'
        OR (value_json ->> '$.activity' IS NULL AND (value_json ->> '$.kind'='action'
          OR (value_json ->> '$.kind'='result' AND substr(id,-6)=',null]'))))
      AND value_json ->> '$.round.role.roleId'=? AND commit_sequence<=? ORDER BY commit_sequence, id`);
    for (const row of history.iterate(role.roleId, sourceWatermark)) {
      const value = JSON.parse(String(row.value_json)) as RoundEvidence;
      if (!sameRole(value.round.role, role) || !scopeMatches(value, scope)) continue;
      const source = roundSource(value);
      const kind = roundKind(value);
      if (kind === 'approval') add(kind, [source]);
      const terminal = value.kind === 'result' && !value.activity && !isToolResult(value) && factKind(value) === 'driver.terminal';
      if (kind !== 'interaction' && !terminal) continue;
      const round = speech.get(source.attemptId) ?? { fragments: [] };
      speech.set(source.attemptId, round);
      if (kind === 'interaction' && typeof readRound(source, kind) !== 'string') {
        if (value.kind === 'reply') round.reply = source;
        else round.fragments.push(source);
      } else if (terminal) {
        round.completed = (JSON.parse(value.body) as { state: string }).state === 'completed';
      }
    }
    for (const [attemptId, evidence] of speech) {
      const kind = evidence.completed ? 'interaction' : 'interrupted';
      const output = evidence.completed && evidence.reply ? [evidence.reply] : evidence.fragments.length ? evidence.fragments
        : evidence.reply ? [evidence.reply] : [];
      if (!output.length) continue;
      const mails = atSource<MailIntent>('execution.mailIntent', attemptId)?.value.messageIds ?? [];
      const inputs = mails.flatMap(sourceId => {
        const found = visibleOriginal(originalSource({ holder: tx.world, sourceId }));
        if (!found || (found.mail && !historical(found.mail.value, found.work)) || indexed.has(originalId(found.source))) return [];
        indexed.add(originalId(found.source));
        return [found.source];
      });
      for (const source of output) indexed.add(originalId(source));
      add(kind, [...inputs, ...output]);
    }
    for (const source of loose) addOriginal('interaction', source);
    return selected;
  }

  return { read, collect };
}

function mailboxTools({ mailbox, memoryTools }: HandoffBaseInput) {
  return JSON.stringify({ mailbox, memoryTools });
}

export function handoffPrompt(first: FirstInput) {
  const input = first.mode === 'clear' ? first : first.input;
  return [input.settings, mailboxTools(input), first.mode !== 'clear' && first.input.body].filter(Boolean).join('\n\n');
}

// The same mailbox and memory instructions and separators that reach the vendor after the tool list.
function mailboxDescriptions(input: HandoffBaseInput) {
  return (input.settings ? '\n\n' : '') + mailboxTools(input) + '\n\n';
}

// Room for the outgoing Agent's reply in the successor's first prompt, measured as the final check measures it.
// A target encoder replaces any calibration, so the saved target never carries both.
export function summaryCapacity(target: CarryTarget, input: HandoffBaseInput, encoder?: HandoffEncoder) {
  const { calibration, ...rest } = target;
  const effective = { ...rest, ...(!encoder && calibration && { calibration }), mailboxDescriptions: mailboxDescriptions(input) };
  return { target: effective, room: Math.min(summaryReplyLimit, summaryRoom(effective, input, encoder)), unit: measurementUnit(effective, encoder) };
}

type Capacity = { target: CarryTarget; room: number };

// The length limit given to the outgoing Agent. Calibrated, it is in characters at the costlier of the two rates,
// so any mix of English and Chinese within it fits the room. Otherwise it is the room itself.
export function summaryLimit({ target, room }: Capacity) {
  const calibration = target.calibration;
  if (!calibration || room <= 0) return room;
  return Math.floor(room * calibrationScale / Math.max(calibration.asciiScaled, calibration.nonAsciiScaled));
}

// The only input of the summary round. It reuses the occurrence prompt and is identified by the handoff ID.
export function summaryPrompt(handoffId: string, room: number, unit: string, characters = false) {
  return ['系统交接请求（交接号 ' + handoffId + '）：这个岗位要换一个新的 Agent 接手。',
    '请直接在这次回复里写交接摘要：你在做什么、做到哪一步、接下来要做什么。新 Agent 上岗时只会看到这次回复的全文，需要更多细节时会自己查记忆。',
    '只写交接要点，不附日志、推理或工具原文。不要处理来信，也不要调用工具改动任何东西。',
    characters ? '回复全文不能超过 ' + room + ' 个字符（中英文都按 1 个字符算），超出时交接失败。'
      : '回复全文不能超过 ' + room + ' 个计量单位（计量方式 ' + unit + (unit === 'utf8-bytes-v1' ? '，按 UTF-8 字节计' : '') + '），超出时交接失败。'].join('\n');
}

// Prepare under the world writer's snapshot. Reuse the saved package on retry.
export function prepareHandoffMaterial(db: DatabaseSync, tx: TransactionReader, request: ClearRequest): ReturnType<typeof clearHandoffInput>;
export function prepareHandoffMaterial(db: DatabaseSync, tx: TransactionReader, request: CarryRequest): ReturnType<typeof carryHandoffInput>;
export function prepareHandoffMaterial(db: DatabaseSync, tx: TransactionReader, request: ClearRequest | CarryRequest) {
  const { role, selection } = request;
  const settings = settingsFor(tx, role, selection);
  const input = { settings: settings.prompt, settingsVersion: settings.settingsVersion, mailbox: role, memoryTools: ['memory.graph'] };
  if (request.mode === 'clear') return clearHandoffInput(input);

  if (!Number.isSafeInteger(request.sourceWatermark) || request.sourceWatermark < 0 || request.sourceWatermark > watermark(db))
    throw new Error('Invalid handoff source watermark');
  const { read, collect } = materialReader(db, tx, request);
  const candidates = (request.blocks ?? collect()).map(({ kind, sources }): HandoffCandidate => {
    const items: HandoffMaterial[] = [];
    let sequence = 0;
    const topics = new Set<string>();
    if (!sources.length) return { kind, sources, reason: 'unavailable' };
    for (const source of sources) {
      const material = read(source, kind);
      if (typeof material === 'string') return { kind, sources, reason: material };
      items.push(material.item);
      sequence = Math.max(sequence, material.sequence);
      if (material.correctionTopic !== undefined) topics.add(material.correctionTopic);
    }
    const correctionTopic = topics.size === 1 ? [...topics][0] : undefined;
    return { kind, sources: items.map(item => item.source), items, sequence,
      ...(correctionTopic !== undefined && { correctionTopic }) };
  });
  const { handoffId, sourceWatermark, target, encoder } = request;
  return carryHandoffInput({ handoffId, sourceWatermark, target: { ...target, mailboxDescriptions: mailboxDescriptions(input) }, input,
    candidates }, encoder);
}
