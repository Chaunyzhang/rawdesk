import type { DatabaseSync } from 'node:sqlite';
import { readExecutionScope, type ActivityEvent, type Message } from '@rawdesk/contracts/base';
import { sameWorld } from '@rawdesk/contracts/devices';
import type { Approval, ApprovalDecision, ManagedAction } from '@rawdesk/contracts/approval';
import type { Correction } from '@rawdesk/contracts/intervention';
import type { CollectionPosition, OriginalRecord, OriginalRelation } from '@rawdesk/contracts/original';
import type { OwnerDecision } from '@rawdesk/contracts/owner';
import type { OriginalSource } from '@rawdesk/contracts/round';
import type { Assignment, Delivery, MailboxRef } from '@rawdesk/contracts/work';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { OriginalPort } from '@rawdesk/command-runtime/work-ports';
import { advanceCollection, appendOriginal, collectionPosition, collectionRef, originalId,
  originalRecord, type SourceKey } from '@rawdesk/memory/originals';
import { explicitRelation } from '@rawdesk/memory/relations';

type OwnerFields = Pick<OriginalRecord<'wire'>, 'scope' | 'worldId' | 'businessId'>;
type Context = OwnerFields & { occurredAtMs: number };

export function originalOwnership(worldId: string, fields: OwnerFields): OwnerFields {
  const owner = readExecutionScope(worldId, fields);
  return fields.scope === undefined && owner.scope === 'business' ? { businessId: owner.businessId } : owner;
}
export type MailOrigin =
  | { kind: 'message'; role: OriginalRecord['role'] }
  | { kind: 'reply'; role: OriginalRecord['role']; replyTo: SourceKey }
  | { kind: 'assignment'; assignment: Assignment<'wire'> }
  | { kind: 'delivery'; delivery: Delivery }
  | { kind: 'correction'; correction: Correction };

export interface FinalEntry {
  record: OriginalRecord<'wire'>;
  relations: OriginalRelation[];
}

function entry(source: Omit<OriginalRecord<'wire'>, 'recordId'>, link?: { kind: OriginalRelation['kind']; target: SourceKey }): FinalEntry {
  const record = originalRecord(source);
  const relations = link ? [explicitRelation(record.recordId, link.kind, originalId(link.target))] : [];
  return { record, relations };
}

function verifyMail(ref: MailboxRef, message: Message<'wire'>, commandId: string) {
  if (ref.messageId !== message.messageId || ref.conversationId !== message.conversationId ||
      commandId !== message.commandId) throw new Error('Final source refers to another message');
}

// A domain submits its committed message once, with the dispatch/delivery/correction
// that owns it. Do not also collect the mailbox projection as a second message.
export function finalMail(message: Message<'wire'>, origin: MailOrigin, context: Context &
  Pick<OriginalRecord, 'round' | 'settingsVersion'>): FinalEntry {
  const { scope, worldId, businessId, ...facts } = context;
  const owner = message.scope || message.businessId ? message : { scope, worldId, businessId } as OwnerFields;
  const role = origin.kind === 'assignment' ? origin.assignment.origin.role : origin.kind === 'delivery' ? origin.delivery.mail.role :
    origin.kind === 'correction' ? origin.correction.message.role : origin.role;
  const mail = { ...facts, ...originalOwnership(role.worldId, origin.kind === 'assignment' ? origin.assignment : owner),
    body: message.body, author: message.sender, conversationId: message.conversationId,
    commandId: message.commandId, ...(message.causeId !== undefined && { causeId: message.causeId }) };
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
        sourceId: c.message.messageId }, { kind: 'corrects', target: c.originalAction });
    }
    default:
      return entry({ ...mail, kind: origin.kind, role: origin.role, holder: instance(origin.role),
        sourceId: message.messageId }, origin.kind === 'reply' ? { kind: 'reply', target: origin.replyTo } : undefined);
  }
}

// Resolve a committed mailbox source, including mail written before collection started.
// Extra context comes from the host facts fixed at commit (including the time).
export function committedMail(db: DatabaseSync, messageId: string, sequence: number,
  context: Context & Pick<OriginalRecord, 'round' | 'settingsVersion'> & {
    role: OriginalRecord['role']; replyTo?: SourceKey;
  }): FinalEntry {
  const read = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
  const row = read.get('conversations.message', messageId);
  if (!row) throw new Error('Missing committed message');
  const message: Message<'wire'> = JSON.parse(String(row.value_json));
  if (message.commitSequence !== sequence || message.messageId !== messageId) throw new Error('Mail does not match its commit');
  const { role, replyTo, ...fields } = context;
  const correction = read.get('conversations.correction', messageId);
  if (correction) return finalMail(message, { kind: 'correction', correction: JSON.parse(String(correction.value_json)) }, fields);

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
    if (typeof rework.assignmentId !== 'string') throw new Error('Missing rework assignment ID');
    const row = read.get('assignments.assignment', rework.assignmentId);
    if (!row) throw new Error('Missing assignment for rework message ' + messageId);
    const assignment: Assignment<'wire'> = JSON.parse(String(row.value_json));
    return finalMail(message, { kind: 'reply', role,
      replyTo: { holder: assignment.origin.role, sourceId: assignment.assignmentId } }, fields);
  }
  return finalMail(message, replyTo ? { kind: 'reply', role, replyTo } : { kind: 'message', role }, fields);
}

function instance({ deviceId, instanceId }: OriginalRecord['holder']) {
  return { deviceId, instanceId };
}

export function finalRoundSource(kind: 'action' | 'result' | 'reply', source: OriginalSource<'wire'>,
  context: Context & Pick<OriginalRecord, 'author' | 'body' | 'conversationId'>, replyTo?: SourceKey, approvalAction?: SourceKey): FinalEntry {
  const { scope: _scope, worldId: _world, businessId: _business, ...facts } = context;
  return entry({ ...facts, ...source, ...originalOwnership(source.round.role.worldId, source.scope || source.businessId ? source : context),
    kind, role: source.round.role },
    approvalAction ? { kind: 'approvalAction', target: approvalAction } : replyTo && { kind: 'reply', target: replyTo });
}

export function finalApproval(action: ManagedAction<'wire'>, approval: Approval, context:
  Pick<OriginalRecord, 'author' | 'occurredAtMs' | 'commandId'>,
  evidence: { kind: 'approval'; body: string } | { kind: 'rejection'; decision: ApprovalDecision }): FinalEntry {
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
  return entry({ ...fields, kind: 'rejection', sourceId: d.decisionId, body: d.reason }, { kind: 'corrects', target: source });
}

export function originalPort(graph: OriginalPort['graph']): OriginalPort {
  return { append: appendOriginal, advance: advanceCollection, graph };
}

export type CollectionWrite = { after: number; sequence: number } & (
  { entries: FinalEntry[]; gapSourceId?: string } | { gapSourceId: string; entries?: never }
);

// Called inside a separate transaction on the world's existing writer. Throwing
// rolls back the whole batch; an earlier source commit never participates.
export function applyFinalCollection(tx: WriteTransaction, batch: CollectionWrite): CollectionPosition {
  const current = collectionPosition(tx);
  if (current.throughSequence >= batch.sequence) return current;
  if (current.throughSequence !== batch.after) return current;
  const put = (changes: ReturnType<typeof appendOriginal>) => {
    if (changes.rows.length) tx.apply(changes);
  };
  // Multiple final facts can share a commit. Land every endpoint before its edges.
  let gapSourceId = batch.gapSourceId;
  const linked: FinalEntry[] = [];
  function append(item: FinalEntry, endpoints: boolean) {
    let changes: ReturnType<typeof appendOriginal>;
    try { changes = appendOriginal(tx, item.record, item.relations); }
    catch (error) {
      // The memory domain validates originals and immutable relations before any write.
      if (!(error instanceof Error) || !(error.message === 'Original does not belong to this world or source' ||
          error.message === 'Missing final source text or occurrence time' || error.message === 'Relation does not originate at this record' ||
          error.message.startsWith('Conflicting immutable memory source: '))) throw error;
      gapSourceId ??= item.record.sourceId;
      return;
    }
    if (endpoints && item.relations.length) {
      linked.push(item);
      put({ rows: changes.rows.filter(row => row.ref.domain === 'memory.original') });
    } else put(changes);
  }
  for (const item of batch.entries ?? []) append(item, true);
  for (const item of linked) append(item, false);
  if (gapSourceId !== undefined) {
    if (current.gapSequence !== undefined && current.gapSequence < batch.sequence) return current;
    const position = { throughSequence: batch.after, gapSequence: batch.sequence, gapSourceId };
    put(advanceCollection(tx, position));
    return position;
  }
  // Later independent commits may be readable while the contiguous watermark
  // waits at an earlier gap. Replaying their immutable rows needs no rewrite.
  if (current.gapSequence !== undefined && current.gapSequence < batch.sequence) return current;
  const position = current.gapSequence !== undefined && current.gapSequence > batch.sequence
    ? { ...current, throughSequence: batch.sequence } : { throughSequence: batch.sequence };
  put(advanceCollection(tx, position));
  return position;
}

// Some final objects are committed without an activity event. Scan their own
// durable keys as well as the ordered event log. The collector never journals
// the text a second time. Mutable assignment/approval views are reached via
// their original mail or immutable managed action, not their latest version.
type SourceDomain = 'conversations.message' | 'memory.roundSource' | 'approvals.action' | 'approvals.decision';
export type FinalChange = { commitSequence: number; sourceId: string } & (
  { domain: SourceDomain } | { domain: 'event'; event: ActivityEvent }
);

export function readFinalChanges(db: DatabaseSync, after: number): FinalChange[] {
  const rows = db.prepare(`SELECT commit_sequence, domain, id, NULL AS event_json FROM current_rows
    WHERE domain IN ('conversations.message','memory.roundSource','approvals.action','approvals.decision')
      AND commit_sequence > ?
    UNION ALL SELECT commit_sequence, 'event', event_id, event_json FROM events WHERE commit_sequence > ?
      AND json_extract(event_json, '$.kind') <> 'conversation.sent'
    ORDER BY commit_sequence, domain, id`).all(after, after);
  return rows.map(row => {
    const key = { commitSequence: Number(row.commit_sequence), sourceId: String(row.id) };
    return row.domain === 'event' ? { ...key, domain: 'event', event: JSON.parse(String(row.event_json)) } :
      { ...key, domain: row.domain as SourceDomain };
  });
}

export function readFinalPosition(db: DatabaseSync): CollectionPosition {
  const row = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?')
    .get(collectionRef.domain, collectionRef.id);
  return row ? JSON.parse(String(row.value_json)) : { throughSequence: 0 };
}

// Only the source owner can resolve an archive reference or supply historical
// fields missing from a pre-round message. All object joins stay on durable IDs.
export interface FinalEvidence {
  mail(messageId: string, sequence: number): Parameters<typeof committedMail>[3];
  round(source: OriginalSource<'wire'>): { kind: 'action' | 'reply' | 'result';
    context: Parameters<typeof finalRoundSource>[2]; replyTo?: SourceKey; approvalAction?: SourceKey };
  approval(approval: Approval, sequence: number): Parameters<typeof finalApproval>[2] & { body: string };
  owner(decision: OwnerDecision): OriginalRecord['author'];
  event(event: ActivityEvent): readonly FinalEntry[];
}

export function resolveFinalChange(db: DatabaseSync, change: FinalChange, evidence: FinalEvidence): readonly FinalEntry[] {
  try { return readFinalChange(db, change, evidence); }
  catch (error) {
    if (!sourceMissing(error, change) && !(error instanceof SyntaxError)) throw error;
    throw new Error(error instanceof Error ? error.message : 'Missing final source',
      { cause: { kind: 'missingFinalSource', sourceId: change.sourceId } });
  }
}

function readFinalChange(db: DatabaseSync, change: FinalChange, evidence: FinalEvidence): readonly FinalEntry[] {
  const { sourceId, commitSequence } = change;
  if (change.domain === 'event') return evidence.event(change.event);
  if (change.domain === 'conversations.message') {
    // Roleless mail stays in the world mailbox. Older writers stored the timestamp without a role.
    const skipped = db.prepare(`SELECT 1 FROM current_rows WHERE id=? AND (domain='execution.mailSkipped'
      OR (domain='execution.mailContext' AND json_type(value_json,'$.occurredAtMs')='integer'
        AND (value_json ->> '$.withoutLocalRole'=1 OR json_type(value_json,'$.role') IS NULL)))`).get(sourceId);
    if (skipped) return [];
    return [committedMail(db, sourceId, commitSequence, evidence.mail(sourceId, commitSequence))];
  }
  const read = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
  function required<T>(domain: string, id: string): T {
    const row = read.get(domain, id);
    if (!row) throw new Error('Missing final source ' + domain + '/' + id);
    return JSON.parse(String(row.value_json));
  }
  if (change.domain === 'memory.roundSource') {
    const source = required<OriginalSource<'wire'>>(change.domain, sourceId);
    const { kind, context, replyTo, approvalAction } = evidence.round(source);
    return [finalRoundSource(kind, source, context, replyTo, approvalAction)];
  }
  if (change.domain === 'approvals.decision') {
    const decision = required<ApprovalDecision>(change.domain, sourceId);
    if (decision.outcome !== 'rejected') return [];
    const owner = required<OwnerDecision>('owner.decision', decision.decisionId);
    const approval = required<Approval>('approvals.approval', decision.approvalId);
    const action = required<ManagedAction<'wire'>>('approvals.action', decision.actionId);
    return [finalApproval(action, approval, { author: evidence.owner(owner), occurredAtMs: owner.decidedAtMs,
      commandId: owner.commandId }, { kind: 'rejection', decision })];
  }
  const action = required<ManagedAction<'wire'>>('approvals.action', sourceId);
  const row = db.prepare(`SELECT value_json FROM current_rows WHERE domain='approvals.approval'
    AND json_extract(value_json,'$.actionId')=?`).get(sourceId);
  if (!row) throw new Error('Missing approval for action ' + sourceId);
  const approval: Approval = JSON.parse(String(row.value_json));
  const { body, ...context } = evidence.approval(approval, commitSequence);
  return [finalApproval(action, approval, context, { kind: 'approval', body })];
}

export interface FinalConsumer {
  position(): Promise<CollectionPosition>;
  after(sequence: number): Promise<FinalChange[]>;
  // On the read worker, resolve original bodies and commit-time metadata from
  // the source owner. Unrelated events yield nothing; a missing original throws.
  resolve(change: FinalChange): Promise<readonly FinalEntry[]>;
  write(batch: CollectionWrite): Promise<CollectionPosition>;
}

function sourceMissing(error: unknown, change: FinalChange) {
  if (!(error instanceof Error)) return false;
  const cause = error.cause as { kind?: string; sourceId?: string } | undefined;
  if (cause?.kind === 'missingFinalSource') return cause.sourceId === change.sourceId;
  // Old read workers report source validation without a structured cause.
  const message = error.message, id = change.sourceId;
  return message === 'Missing committed mail: ' + id || message === 'Missing original mail time: ' + id ||
    message === 'Missing original mail role: ' + id || message === 'Missing approval for action ' + id ||
    message === 'Missing assignment for rework message ' + id || message === 'Missing committed message' ||
    message === 'Mail does not match its commit' || message === 'Final source refers to another message' ||
    message === 'Missing rework assignment ID' || message === 'Invalid round source' ||
    message === 'Approval does not refer to this action' || message === 'Missing committed rejection for this action' ||
    /^(?:Missing source |Missing final source )(?:execution\.finalEvidence|execution\.mailContext|memory\.roundSource|conversations\.message|approvals\.(?:action|approval|decision)|owner\.decision)\//.test(message);
}

// On startup replay the durable event stream, then wait for the next world
// source change. Collection-only writes do not signal sourceChanged. Register
// before the read so a source committed during catch-up is observed.
export async function consumeFinal(host: FinalConsumer & { readonly sourceChanged: AbortSignal }, signal: AbortSignal) {
  scan: while (!signal.aborted) {
    const wake = AbortSignal.any([signal, host.sourceChanged]);
    let { throughSequence: through } = await host.position();
    const changes = await host.after(through);
    const groups = Map.groupBy(changes, change => change.commitSequence);
    for (const [sequence, group] of groups) {
      if (signal.aborted) return;
      const entries: FinalEntry[] = [];
      let gapSourceId: string | undefined;
      for (const change of group) {
        try { entries.push(...await host.resolve(change)); }
        catch (error) {
          if (!sourceMissing(error, change)) throw error;
          gapSourceId ??= change.sourceId;
        }
      }
      const position = await host.write({ after: through, sequence, entries, ...(gapSourceId !== undefined && { gapSourceId }) });
      // Another consumer advanced partway to this sequence. The writer
      // returned its position without applying this stale batch.
      if (position.throughSequence > through && position.throughSequence < sequence) continue scan;
      through = position.throughSequence;
    }
    if (!wake.aborted) await new Promise<void>(resolve => wake.addEventListener('abort', () => resolve(), { once: true }));
  }
}
