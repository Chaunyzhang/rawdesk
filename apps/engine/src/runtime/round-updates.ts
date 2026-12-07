import { isDeepStrictEqual as equal } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { AuthenticatedCaller, DomainChanges, TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { RoleAddress, RoundChange, SpeechDraft } from '@rawdesk/contracts/base';
import type { TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { RoundRef, SpeechDraftReport } from '@rawdesk/contracts/round';
import { isSpeechDraft, prepareSpeechDrafts } from '@rawdesk/contracts/harness';
import { sameWorld, sameInstance } from '@rawdesk/contracts/devices';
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
export type RoundNotice = { round: RoundRef; clear: boolean; terminal?: boolean; speechBodies?: string[] };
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
  const terminal = attempt && (!!value.terminalSourceId || !['inRound', 'starting', 'waitingOwner'].includes(String(value.state)));
  const speech = ref.domain === 'execution.finalEvidence' && activity?.kind === 'speech' && !activity.parentToolCallId;
  const clear = attempt ? terminal : speech;
  const prior = changed.get(round.attemptId);
  const bodies = [...(prior?.speechBodies ?? []), ...(speech && typeof value.body === 'string' ? [value.body] : [])];
  changed.set(round.attemptId, {
    round,
    clear: clear || prior?.clear === true,
    ...((terminal || prior?.terminal) && { terminal: true }),
    ...(bodies.length && { speechBodies: bodies }),
  });
}

type LiveDraft = {
  round: RoundRef; segmentId: string; text: string; sequence: number; firstDeltaAtMs: number;
  baseWatermark: number; speechWatermark: number; superseded: string[];
  causeId: string; holder: AuthenticatedRoundLink['peer'];
  publishedSegmentId?: string; published?: { value: SpeechDraft; firstDeltaAtMs: number; baseWatermark: number }; timer?: NodeJS.Timeout;
};

function snapshot(draft: LiveDraft) {
  return { value: { roundId: draft.round.roundId, text: draft.text, sequence: draft.sequence },
    firstDeltaAtMs: draft.firstDeltaAtMs, baseWatermark: draft.baseWatermark };
}

// Use the same read transaction as the mailbox, even if the writer's wake-up
// has not arrived. A completed paragraph also ends its draft in a running turn.
function roundClosure(db: DatabaseSync, attemptId: string, after: number, superseded: readonly string[]): 'open' | 'superseded' | 'closed' {
  const terminal = db.prepare(`SELECT 1 FROM current_rows WHERE domain='occupancy.attempt' AND id=?
    AND (value_json->>'$.terminalSourceId' IS NOT NULL OR value_json->>'$.state' NOT IN ('starting','inRound','waitingOwner')) LIMIT 1`).get(attemptId);
  if (terminal) return 'closed';
  const rows = db.prepare(`SELECT value_json->>'$.body' AS body FROM current_rows
    WHERE domain='execution.finalEvidence' AND commit_sequence>? AND value_json->>'$.round.attemptId'=?
      AND value_json->>'$.activity.kind'='speech' AND value_json->>'$.activity.parentToolCallId' IS NULL
    ORDER BY commit_sequence,id`).all(after, attemptId);
  if (!rows.length) return 'open';
  const pending = [...superseded];
  for (const row of rows) {
    if (!pending.length || pending[0] !== row.body) return 'closed';
    pending.shift();
  }
  return 'superseded';
}

// One instance in the world's shared read worker, including when there are no subscribers.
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
    draft.publishedSegmentId = draft.segmentId;
    draft.published = snapshot(draft);
    this.notify({ kind: 'speechDraft', roleId });
    return draft.published;
  }

  receive(tx: TransactionReader, input: DraftInput) {
    const { report, link, tree, attemptId, peer, launch } = input;
    if (!isSpeechDraft(report) || checkInboundHeader(link, report.header) || !sameInstance(tx.world, link.local))
      throw new InvalidDriverReport('Invalid draft header');
    const { round } = report.target;
    const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
    const vendor = tx.readRow({ domain: 'execution.vendorRound', id: attemptId })?.value as VendorRoundRef | undefined;
    const host = tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.value;
    if (!intent || !sameWorld(tx.world, round.role) || !equal(intent.round, round) || !equal(intent.tree, tree) ||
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
      const prior = draft?.round.attemptId === attemptId ? draft : undefined;
      const superseded = prior ? [...prior.superseded, prior.text] : [];
      const speechWatermark = prior ? prior.speechWatermark : tx.commitSequence;
      draft = { round, segmentId: report.segmentId, text: '', sequence: report.sequence, firstDeltaAtMs: report.observedAtMs,
        baseWatermark: tx.commitSequence, speechWatermark, superseded, causeId: intent.causeId, holder: tx.world,
        ...(prior?.published && {
          published: prior.published,
          ...(prior.publishedSegmentId && { publishedSegmentId: prior.publishedSegmentId }),
        }) };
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
    for (const { round, clear, terminal, speechBodies } of changes) {
      const roleId = round.role.roleId;
      if (commitSequence >= (this.lastCommit.get(roleId)?.commitSequence ?? 0))
        this.lastCommit.set(roleId, { commitSequence, committedAtMs });
      const draft = this.drafts.get(roleId);
      if (!clear || draft?.round.attemptId !== round.attemptId) {
        this.notify({ kind: 'roundChanged', roleId });
        continue;
      }
      if (terminal) {
        if (commitSequence > draft.baseWatermark) this.clear(draft);
      } else if (draft.superseded.length && speechBodies?.length) {
        let cleared = false;
        for (const body of speechBodies) {
          if (draft.superseded.length && draft.superseded[0] === body) {
            draft.superseded.shift();
            draft.speechWatermark = Math.max(draft.speechWatermark, commitSequence);
            if (draft.publishedSegmentId && draft.publishedSegmentId !== draft.segmentId) {
              delete draft.published;
              delete draft.publishedSegmentId;
              this.notify({ kind: 'speechDraft', roleId });
            }
          } else {
            if (commitSequence > draft.speechWatermark) {
              this.clear(draft);
              cleared = true;
            }
            break;
          }
        }
        if (cleared) {
          this.notify({ kind: 'roundChanged', roleId });
          continue;
        }
      } else if (commitSequence > draft.speechWatermark) {
        this.clear(draft);
      }
      this.notify({ kind: 'roundChanged', roleId });
    }
  }

  read(db: DatabaseSync, role: RoleAddress, viewer: ConversationViewer, subscription: boolean, timing: boolean) {
    const draft = this.drafts.get(role.roleId);
    let visible: LiveDraft['published'];
    if (draft && equal(draft.round.role, role)) {
      const closure = roundClosure(db, draft.round.attemptId, draft.speechWatermark, draft.superseded);
      if (closure === 'closed') this.clear(draft);
      else if (canReadMailSource(db, viewer, { holder: draft.holder, sourceId: draft.causeId })) {
        visible = subscription ? draft.published : snapshot(draft);
        // A new segment can be waiting for the throttle while its predecessor
        // becomes durable. Replace the old displayed text in this same snapshot.
        if (visible && draft.publishedSegmentId !== draft.segmentId && closure === 'superseded')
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
