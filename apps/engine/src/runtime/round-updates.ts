import { isDeepStrictEqual as equal } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { AuthenticatedCaller, DomainChanges, TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { RoleAddress, RoundChange, SpeechDraft } from '@rawdesk/contracts/base';
import type { TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { RoundRef, SpeechDraftReport } from '@rawdesk/contracts/round';
import { isSpeechDraft, prepareSpeechDrafts } from '@rawdesk/contracts/harness';
import { sameCompany, sameInstance } from '@rawdesk/contracts/devices';
import { originalId } from '@rawdesk/memory/originals';
import { canReadMailSource } from '@rawdesk/sqlite-store/group-read';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { canReadRound, toolProgressSource } from '../execution/round-activity.js';
import { InvalidDriverReport, sameVendorRound } from '../execution/ingest.js';
import { authenticated, launchRef, type Launch, type PeerLink } from '../execution/peer-placement.js';
import { intentRef, reconnectRef, type MailIntent } from '../execution/wake.js';

export interface DraftInput {
  report: SpeechDraftReport; link: AuthenticatedRoundLink; tree: TreeRef; attemptId: string;
  reconnect?: boolean; peer?: PeerLink; launch?: Launch;
}
export type DraftSink = (input: DraftInput) => Promise<unknown>;
export type RoundNotice = { round: RoundRef; clear: boolean };
export type RoundCommit = { changes: RoundNotice[]; commitSequence: number; committedAtMs: number };
type Signal = { kind: 'roundChanged' | 'speechDraft'; roleId: string };
const domains = ['execution.finalEvidence', 'execution.mailSource', 'execution.toolProgress', 'memory.original'];

export function collectRoundNotice(changed: Map<string, RoundNotice>, { ref, next }: NonNullable<DomainChanges['rows']>[number]) {
  const value = next.value;
  const attempt = ref.domain === 'occupancy.attempt';
  if (!attempt && !domains.includes(ref.domain)) return;
  const round = (attempt ? (value.binding as { round?: RoundRef })?.round : value.round) as RoundRef | undefined;
  if (!round) return;
  const activity = value.activity as { kind: string; parentToolCallId?: string } | undefined;
  const clear = attempt ? !!value.terminalSourceId || !['inRound', 'starting', 'waitingOwner'].includes(String(value.state)) :
    ref.domain === 'execution.finalEvidence' && activity?.kind === 'speech' && !activity.parentToolCallId;
  changed.set(round.attemptId, { round, clear: clear || changed.get(round.attemptId)?.clear === true });
}

type LiveDraft = {
  round: RoundRef; segmentId: string; text: string; sequence: number; firstDeltaAtMs: number;
  baseWatermark: number; causeId: string; holder: AuthenticatedRoundLink['peer'];
  published?: { value: SpeechDraft; firstDeltaAtMs: number; baseWatermark: number }; timer?: NodeJS.Timeout;
};

function snapshot(draft: LiveDraft) {
  return { value: { roundId: draft.round.roundId, text: draft.text, sequence: draft.sequence },
    firstDeltaAtMs: draft.firstDeltaAtMs, baseWatermark: draft.baseWatermark };
}

// Use the same read transaction as the mailbox, even if the writer's wake-up
// has not arrived. A completed paragraph also ends its draft in a running turn.
function closedSince(db: DatabaseSync, attemptId: string, after: number) {
  return !!db.prepare(`SELECT 1 FROM current_rows WHERE domain='occupancy.attempt' AND id=?
    AND (value_json->>'$.terminalSourceId' IS NOT NULL OR value_json->>'$.state' NOT IN ('starting','inRound','waitingOwner'))
    UNION ALL SELECT 1 FROM current_rows WHERE domain='execution.finalEvidence' AND commit_sequence>?
      AND value_json->>'$.round.attemptId'=? AND value_json->>'$.activity.kind'='speech'
      AND value_json->>'$.activity.parentToolCallId' IS NULL LIMIT 1`).get(attemptId, after, attemptId);
}

// One instance in the company's shared read worker, including when there are no subscribers.
export class RoundUpdates {
  private readonly drafts = new Map<string, LiveDraft>();
  private readonly lastDelta = new Map<string, { attemptId: string; sequence: number; publishedAt?: number }>();
  private readonly lastCommit = new Map<string, Pick<RoundCommit, 'commitSequence' | 'committedAtMs'>>();

  constructor(private readonly notify: (signal: Signal) => void) { prepareSpeechDrafts(); }

  private clear(draft: LiveDraft) {
    const roleId = draft.round.role.roleId;
    clearTimeout(draft.timer);
    this.drafts.delete(roleId);
    const last = this.lastDelta.get(roleId);
    if (last?.attemptId === draft.round.attemptId) delete last.publishedAt;
  }

  private publish(draft: LiveDraft) {
    const roleId = draft.round.role.roleId;
    clearTimeout(draft.timer);
    delete draft.timer;
    this.lastDelta.get(roleId)!.publishedAt = Date.now();
    draft.published = snapshot(draft);
    this.notify({ kind: 'speechDraft', roleId });
    return draft.published;
  }

  receive(tx: TransactionReader, input: DraftInput) {
    const { report, link, tree, attemptId, peer, launch } = input;
    if (!isSpeechDraft(report) || checkInboundHeader(link, report.header) || !sameInstance(tx.company, link.local))
      throw new InvalidDriverReport('Invalid draft header');
    const { round } = report.target;
    const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
    const vendor = tx.readRow({ domain: 'execution.vendorRound', id: attemptId })?.value as VendorRoundRef | undefined;
    const host = tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.value;
    if (!intent || !sameCompany(tx.company, round.role) || !equal(intent.round, round) || !equal(intent.tree, tree) ||
        !equal(intent.execution, link.peer) || !equal(host?.link, link) ||
        (peer && (!launch || !equal(launch, tx.readRow(launchRef(attemptId))?.value) || !authenticated(tx, intent.execution, peer))))
      throw new InvalidDriverReport('Draft does not address this live send');
    if (input.reconnect) {
      const identity = tx.readRow(reconnectRef(attemptId))?.value.identity as import('@rawdesk/contracts/tree').TreeIdentityReport | undefined;
      if (!identity || checkInboundHeader(link, identity.header) || !equal(identity.tree, tree) || !equal(identity.activeRound, round))
        throw new InvalidDriverReport('Draft outside confirmed reconnect');
    }
    const seat = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
    const attempt = tx.readRow({ domain: 'occupancy.attempt', id: attemptId })?.value;
    if (seat?.attemptId !== attemptId || attempt?.terminalSourceId || !['inRound', 'starting', 'waitingOwner'].includes(String(attempt?.state))) return;
    if (!vendor) return;
    if (!sameVendorRound(vendor, report.target)) throw new InvalidDriverReport('Draft vendor differs from original');
    const roleId = round.role.roleId;
    let last = this.lastDelta.get(roleId);
    if (!last || last.attemptId !== attemptId) {
      last = { attemptId, sequence: 0 };
      this.lastDelta.set(roleId, last);
    }
    if (last.sequence >= report.sequence) return;
    last.sequence = report.sequence;
    let draft = this.drafts.get(roleId);
    if (!draft || !equal(draft.round, round) || draft.segmentId !== report.segmentId) {
      clearTimeout(draft?.timer);
      draft = { round, segmentId: report.segmentId, text: '', sequence: report.sequence, firstDeltaAtMs: report.observedAtMs,
        baseWatermark: tx.commitSequence, causeId: intent.causeId, holder: tx.company,
        ...(draft?.round.attemptId === attemptId && draft.published && { published: draft.published }) };
      this.drafts.set(roleId, draft);
    }
    draft.text += report.delta;
    draft.sequence = report.sequence;
    if (draft.timer) return;
    const now = Date.now();
    const due = last.publishedAt === undefined ? now : last.publishedAt + 35;
    draft.timer = setTimeout(() => this.publish(draft), Math.max(0, due - now));
  }

  committed({ changes, commitSequence, committedAtMs }: RoundCommit) {
    for (const { round, clear } of changes) {
      const roleId = round.role.roleId;
      if (commitSequence >= (this.lastCommit.get(roleId)?.commitSequence ?? 0))
        this.lastCommit.set(roleId, { commitSequence, committedAtMs });
      const draft = this.drafts.get(roleId);
      if (clear && draft?.round.attemptId === round.attemptId && commitSequence > draft.baseWatermark) this.clear(draft);
      this.notify({ kind: 'roundChanged', roleId });
    }
  }

  read(db: DatabaseSync, role: RoleAddress, viewer: ConversationViewer, subscription: boolean, timing: boolean) {
    const draft = this.drafts.get(role.roleId);
    let visible: LiveDraft['published'];
    if (draft && equal(draft.round.role, role)) {
      if (closedSince(db, draft.round.attemptId, draft.baseWatermark)) this.clear(draft);
      else if (canReadMailSource(db, viewer, { holder: draft.holder, sourceId: draft.causeId })) {
        visible = subscription ? draft.published : snapshot(draft);
        // A new segment can be waiting for the throttle while its predecessor
        // becomes durable. Replace the old displayed text in this same snapshot.
        if (visible && visible.baseWatermark < draft.baseWatermark && closedSince(db, draft.round.attemptId, visible.baseWatermark))
          visible = this.publish(draft);
      }
    }
    return { speechDraft: visible?.value, ...(timing && { firstDeltaAtMs: visible?.firstDeltaAtMs, commit: this.lastCommit.get(role.roleId) }) };
  }

  close() {
    for (const draft of this.drafts.values()) clearTimeout(draft.timer);
    this.drafts.clear();
    this.lastDelta.clear();
    this.lastCommit.clear();
  }
}

// Only inspect the new rows; a token never requires rebuilding an entire round of tool history.
export function changedRounds(db: DatabaseSync, target: RoleAddress, after: number, through: number, viewer: ConversationViewer): RoundChange[] {
  if (after >= through) return [];
  const roleId = target.roleId;
  const rows = db.prepare(`SELECT id,domain,value_json,commit_sequence FROM current_rows
    WHERE domain='occupancy.attempt' AND commit_sequence>? AND commit_sequence<=? AND value_json->>'$.binding.round.role.roleId'=?
    UNION ALL SELECT id,domain,value_json,commit_sequence FROM current_rows
    WHERE domain IN ('execution.finalEvidence','execution.mailSource','execution.toolProgress','memory.original')
      AND commit_sequence>? AND commit_sequence<=? AND value_json->>'$.round.role.roleId'=? ORDER BY commit_sequence`).iterate(after, through, roleId, after, through, roleId);
  const found = new Map<string, RoundChange>();
  const attempt = db.prepare("SELECT value_json->>'$.state' AS state FROM current_rows WHERE domain='occupancy.attempt' AND id=?");
  for (const row of rows) {
    const value = JSON.parse(String(row.value_json));
    const round: RoundRef = value.binding?.round ?? value.round;
    if (!equal(round.role, target)) continue;
    if (row.domain === 'execution.toolProgress') {
      if (!canReadMailSource(db, viewer, toolProgressSource(target, String(row.id), value))) continue;
    } else if (row.domain !== 'occupancy.attempt') {
      const source = { ...value, holder: value.holder ?? target, sourceId: value.sourceId ?? String(row.id) };
      if (!canReadMailSource(db, viewer, { ...source, recordId: originalId(source) })) continue;
    }
    const state = row.domain === 'occupancy.attempt' ? value.state : found.get(round.attemptId)?.state ?? attempt.get(round.attemptId)?.state;
    if (state) found.set(round.attemptId, { roundId: round.roundId, attemptId: round.attemptId, state, commitSequence: Number(row.commit_sequence) });
  }
  return [...found.values()];
}

export function followsRounds(db: DatabaseSync, caller: AuthenticatedCaller, role: RoleAddress, conversationId?: string) {
  return (!conversationId || conversationId === 'owner/' + role.roleId) && canReadRound(db, caller, role);
}
