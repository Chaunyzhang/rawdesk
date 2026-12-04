import type { DatabaseSync } from 'node:sqlite';
import { registered } from '@rawdesk/artifact-store/delivery';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { Message, RoleAddress } from '@rawdesk/contracts/base';
import type { ActivityDetail, OriginalRecord } from '@rawdesk/contracts/original';
import type { OriginalSource } from '@rawdesk/contracts/round';
import type { Assignment, Delivery } from '@rawdesk/contracts/work';
import { sameCompany } from '@rawdesk/conversations/members';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { originalId } from '@rawdesk/memory/originals';
import {
  carryHandoffInput, clearHandoffInput, type CarryTarget, type HandoffCandidate, type HandoffEncoder,
  type HandoffMaterial, type HandoffMaterialKind, type HandoffSource,
} from '@rawdesk/occupancy/handoff-input';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { canReadMailSource, readBlindReply, readMailOriginal } from '@rawdesk/sqlite-store/group-read';
import { readWorktree } from '@rawdesk/workspaces/trees';
import { settingsFor, type RoleSelection } from './role-input.js';

type BlockSelection = { kind: HandoffMaterialKind; sources: readonly HandoffSource[] };
type CommonInput = { role: RoleAddress; selection: RoleSelection };
type ClearRequest = CommonInput & { mode: 'clear' };
type CarryRequest = CommonInput & {
  mode: 'carry';
  handoffId: string;
  sourceWatermark: number;
  target: CarryTarget;
  blocks: readonly BlockSelection[];
  encoder?: HandoffEncoder;
  // The existing artifact read authority, evaluated for the target role and scope.
  canReadArtifact(assignment: Assignment<'wire'>): boolean;
};

type ReadMaterial = { item: HandoffMaterial; sequence: number } | 'unavailable' | 'notTransferable';
type RoundEvidence = OriginalSource<'wire'> & Pick<OriginalRecord, 'kind' | 'body'> & { activity?: ActivityDetail };

function materialReader(db: DatabaseSync, tx: TransactionReader, request: CarryRequest) {
  const { role, sourceWatermark } = request;
  const viewer: ConversationViewer = { author: { ...tx.company, kind: 'role', subjectId: role.roleId } };
  const row = db.prepare('SELECT value_json, commit_sequence FROM current_rows WHERE domain=? AND id=? AND commit_sequence<=?');
  function atSource<T>(domain: string, id: string) {
    const found = row.get(domain, id, sourceWatermark);
    return found && { value: JSON.parse(String(found.value_json)) as T, sequence: Number(found.commit_sequence) };
  }

  function readOriginal(source: Extract<HandoffSource, { kind: 'original' }>, kind: HandoffMaterialKind): ReadMaterial {
    const recordId = originalId(source);
    const assignment = atSource<Assignment<'wire'>>('assignments.assignment', source.sourceId)?.value;
    const delivery = atSource<Delivery>('assignments.delivery', source.sourceId)?.value;
    const mailRef = assignment?.origin ?? delivery?.mail;
    const mailId = mailRef?.messageId ?? source.sourceId;
    const mail = atSource<Message<'wire'>>('conversations.message', mailId);
    const saved = atSource('memory.original', recordId);
    // A collection commit can lag the original mailbox commit. Resolve either
    // representation through the same source and visibility checks.
    if (mail && !canReadMailSource(db, viewer, { holder: mailRef?.role ?? source.holder, sourceId: mailId })) return 'unavailable';
    if (!canReadMailSource(db, viewer, { ...source, recordId })) return 'unavailable';
    const holder = mailRef?.role ?? mail?.value.sender;
    const record = saved ? readMailOriginal(db, viewer, recordId)
      : mail && holder && sameCompany(holder, role) && originalId({ holder, sourceId: source.sourceId }) === recordId
        ? { body: mail.value.body, kind: assignment ? 'assignment' : delivery ? 'delivery' :
          atSource('conversations.correction', mailId) ? 'correction' : 'message' }
        : undefined;
    if (!record) return 'unavailable';
    const sequence = mail?.sequence ?? saved?.sequence ?? 0;
    const oldApproval = record.kind === 'approval' || record.kind === 'rejection' ||
      (mail?.value.causeKind === 'action' && mail.value.causeId !== undefined &&
        atSource('approvals.action', mail.value.causeId) !== undefined);
    if (oldApproval) return kind === 'approval' ? { item: { source, historicalApproval: true }, sequence } : 'notTransferable';
    if (kind === 'correction' && record.kind !== 'correction') return 'notTransferable';
    if (kind === 'approval' || !['correction', 'message', 'reply', 'assignment', 'delivery'].includes(record.kind))
      return 'notTransferable';
    return { item: { source, body: record.body }, sequence };
  }

  function readRound(source: Extract<HandoffSource, { kind: 'round' }>, kind: HandoffMaterialKind): ReadMaterial {
    const row = atSource<RoundEvidence>('execution.finalEvidence', source.sourceId)
      ?? atSource<RoundEvidence>('execution.mailSource', source.sourceId);
    if (!row) return 'unavailable';
    const { value: evidence, sequence } = row;
    if (!sameCompany(source.role, role) || !sameCompany(evidence.round.role, role) ||
        evidence.round.role.roleId !== source.role.roleId || evidence.round.attemptId !== source.attemptId ||
        originalId(evidence) !== originalId(source) || !canReadMailSource(db, viewer, { ...source, recordId: originalId(source) }) ||
        !canReadMailSource(db, viewer, { holder: tx.company, sourceId: evidence.causeId })) return 'unavailable';
    if (kind === 'approval' && evidence.activity?.kind === 'approval')
      return { item: { source, historicalApproval: true }, sequence };
    // Raw vendor events, progress readings, and reasoning are outside the
    // displayed speech and completed tool results that can enter a handoff.
    const activity = evidence.activity?.kind;
    if (((kind === 'interaction' || kind === 'interrupted' || kind === 'progress') &&
        (activity === 'speech' || evidence.kind === 'reply')) ||
        (kind === 'tool' && activity === 'toolResult' && evidence.body !== '厂商未提供'))
      return { item: { source, body: evidence.body }, sequence };
    return 'notTransferable';
  }

  function readArtifact(source: Extract<HandoffSource, { kind: 'artifact' }>): ReadMaterial {
    const id = JSON.stringify([source.ref.holder.deviceId, source.ref.holder.instanceId, source.ref.artifactId, source.ref.version]);
    const version = atSource('artifacts.version', id);
    const artifact = version && registered(tx, source.ref);
    if (!artifact) return 'unavailable';
    const assignment = atSource<Assignment<'wire'>>('assignments.assignment', artifact.assignmentId)?.value;
    if (!assignment || !request.canReadArtifact(assignment)) return 'unavailable';
    const holder = assignment.origin.role;
    const assignmentSource = { holder, sourceId: assignment.assignmentId };
    if (!canReadMailSource(db, viewer, { ...assignmentSource, recordId: originalId(assignmentSource) }) ||
        !canReadMailSource(db, viewer, { holder, sourceId: assignment.origin.messageId })) return 'unavailable';
    const tree = readWorktree(tx, artifact.worktreeId);
    if (!tree || tree.holder.deviceId !== source.ref.holder.deviceId ||
        tree.holder.instanceId !== source.ref.holder.instanceId) return 'unavailable';
    return { item: { source, byteLength: artifact.byteLength, commit: artifact.commit, workspace: tree.checkout },
      sequence: version.sequence };
  }

  return (source: HandoffSource, kind: HandoffMaterialKind): ReadMaterial => {
    switch (source.kind) {
      case 'original':
        return readOriginal(source, kind);
      case 'round':
        return readRound(source, kind);
      case 'artifact':
        return kind === 'file' ? readArtifact(source) : 'notTransferable';
      case 'blindReply': {
        if (kind !== 'interaction') return 'notTransferable';
        const reply = readBlindReply(db, viewer, source.conversationId, source.replyId);
        if (!reply || reply.receipt.commitSequence > sourceWatermark) return 'unavailable';
        return { item: { source, body: reply.body }, sequence: reply.receipt.commitSequence };
      }
    }
  };
}

// Prepare under the company's writer snapshot. Task-25 can keep the returned
// package with its handoff intent and reuse those exact bytes on retries.
export function prepareHandoffMaterial(db: DatabaseSync, tx: TransactionReader, request: ClearRequest): ReturnType<typeof clearHandoffInput>;
export function prepareHandoffMaterial(db: DatabaseSync, tx: TransactionReader, request: CarryRequest): ReturnType<typeof carryHandoffInput>;
export function prepareHandoffMaterial(db: DatabaseSync, tx: TransactionReader, request: ClearRequest | CarryRequest) {
  const { role, selection } = request;
  const settings = settingsFor(tx, role, selection);
  const input = { settings: settings.prompt, settingsVersion: settings.settingsVersion, mailbox: role, memoryTools: ['memory.graph'] };
  if (request.mode === 'clear') return clearHandoffInput(input);

  if (!Number.isSafeInteger(request.sourceWatermark) || request.sourceWatermark < 0 || request.sourceWatermark > watermark(db))
    throw new Error('Invalid handoff source watermark');
  const read = materialReader(db, tx, request);
  const candidates = request.blocks.map(({ kind, sources }): HandoffCandidate => {
    const items: HandoffMaterial[] = [];
    let sequence = 0;
    if (!sources.length) return { kind, sources, reason: 'unavailable' };
    for (const source of sources) {
      const material = read(source, kind);
      if (typeof material === 'string') return { kind, sources, reason: material };
      items.push(material.item);
      sequence = Math.max(sequence, material.sequence);
    }
    return { kind, sources, items, sequence };
  });
  const { handoffId, sourceWatermark, target, encoder } = request;
  return carryHandoffInput({ handoffId, sourceWatermark, target, input, candidates }, encoder);
}
