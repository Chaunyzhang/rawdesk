import { isDeepStrictEqual as equal } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { AuthenticatedCaller, DomainChanges, TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { ExclusivePosition, RoleAddress, RoundChange, SpeechAppend, SpeechDraft } from '@rawdesk/contracts/base';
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

export type DraftCursor = Pick<SpeechAppend, 'attemptId' | 'roundId' | 'segmentId' | 'sequence' | 'offsetUtf16'>;
type DraftFrame = { speechDraft?: SpeechDraft; speechAppend?: SpeechAppend; draftUnchanged?: true };
type LiveDraft = {
  round: RoundRef; segmentId: string; text: string; sequence: number; firstDeltaAtMs: number;
  startSequence: number;
  baseWatermark: number; speechWatermark: number; superseded: string[];
  causeId: string; holder: AuthenticatedRoundLink['peer'];
  published?: ReturnType<typeof snapshot>; timer?: NodeJS.Timeout;
};

function snapshot(draft: LiveDraft) {
  return { value: { roundId: draft.round.roundId, text: draft.text, sequence: draft.sequence },
    attemptId: draft.round.attemptId, segmentId: draft.segmentId, startSequence: draft.startSequence,
    firstDeltaAtMs: draft.firstDeltaAtMs, baseWatermark: draft.baseWatermark };
}

// The cursor is private to one transport subscription. Within a segment the
// authenticated driver only appends. Even a reused segment id starts afresh.
function draftFrame(visible: LiveDraft['published'], deltas?: { base?: DraftCursor }): DraftFrame {
  if (!visible || !deltas) return visible ? { speechDraft: visible.value } : {};
  const { attemptId, segmentId, startSequence, value: { roundId, sequence, text } } = visible;
  const base = deltas.base;
  if (base?.attemptId === attemptId && base.roundId === roundId && base.segmentId === segmentId &&
      base.sequence >= startSequence && base.offsetUtf16 >= 0) {
    if (base.sequence === sequence && base.offsetUtf16 === text.length) return { draftUnchanged: true };
    if (base.sequence < sequence && base.offsetUtf16 < text.length)
      return { speechAppend: { attemptId, segmentId, roundId, sequence, baseSequence: base.sequence,
        offsetUtf16: base.offsetUtf16, text: text.slice(base.offsetUtf16) } };
  }
  return { speechDraft: { ...visible.value, attemptId, segmentId } };
}

// Use the same read transaction as the mailbox, even if the writer's wake-up
// has not arrived. A published reply or terminal without pending reply closes the draft;
// a pending roundReply keeps the draft open until background reconciliation completes.
function roundClosure(
  db: DatabaseSync,
  attemptId: string,
  baseWatermark: number,
  speechWatermark: number,
  superseded: readonly string[],
): 'open' | 'superseded' | 'closed' {
  const pendingReply = db.prepare(`SELECT 1 FROM memory_pending_sources
    WHERE category='roundReply' AND attempt_id=? LIMIT 1`).get(attemptId);
  if (!pendingReply) {
    const publishedReply = db.prepare(`SELECT 1 FROM memory_entries
      WHERE category='roundReply' AND attempt_id=? AND published_commit_sequence>? LIMIT 1`).get(attemptId, baseWatermark);
    if (publishedReply) return 'closed';
    const terminal = db.prepare(`SELECT 1 FROM current_rows WHERE domain='occupancy.attempt' AND id=?
      AND (value_json->>'$.terminalSourceId' IS NOT NULL OR value_json->>'$.state' NOT IN ('starting','inRound','waitingOwner')) LIMIT 1`).get(attemptId);
    if (terminal) return 'closed';
  }
  const rows = db.prepare(`SELECT value_json->>'$.body' AS body FROM current_rows
    WHERE domain IN ('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress')
      AND domain='execution.finalEvidence' AND commit_sequence>? AND value_json->>'$.round.attemptId'=?
      AND value_json->>'$.activity.kind'='speech' AND value_json->>'$.activity.parentToolCallId' IS NULL
    ORDER BY commit_sequence`).all(speechWatermark, attemptId);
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
  private preparedDrafts = false;
  private unchangedSince = -1;
  private through = -1;

  constructor(private readonly notify: (signal: Signal) => void) {}

  // Only a contiguous run of explicitly unrelated commits can reuse an
  // authorized timeline tag. No records or persistent invalidation log.
  observeCommit({ sequence, areas }: { sequence?: number; areas: readonly string[] }) {
    if (sequence === undefined || !Number.isSafeInteger(sequence) || sequence < 1) {
      this.through = this.unchangedSince = -1;
      return;
    }
    if (!areas.length || !areas.every(area => ['notifications', 'usage', 'manage'].includes(area))) this.unchangedSince = sequence;
    else if (sequence !== this.through + 1) this.unchangedSince = sequence - 1;
    this.through = sequence;
  }

  historyVersion(watermark: number) {
    return watermark === this.through ? this.unchangedSince : watermark;
  }

  private ensureDraftsPrepared(): void {
    if (this.preparedDrafts) return;
    this.preparedDrafts = true;
    prepareSpeechDrafts();
  }

  private clear(draft: LiveDraft) {
    const roleId = draft.round.role.roleId;
    clearTimeout(draft.timer);
    this.drafts.delete(roleId);
    const last = this.lastDelta.get(roleId);
    if (last?.attemptId === draft.round.attemptId) delete last.publishedAt;
  }

  private publish(draft: LiveDraft, emit = true) {
    const roleId = draft.round.role.roleId;
    clearTimeout(draft.timer);
    delete draft.timer;
    this.lastDelta.get(roleId)!.publishedAt = Date.now();
    draft.published = snapshot(draft);
    if (emit) this.notify({ kind: 'speechDraft', roleId });
    return draft.published;
  }

  receive(tx: TransactionReader, input: DraftInput) {
    this.ensureDraftsPrepared();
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
      draft = { round, segmentId: report.segmentId, text: '', sequence: report.sequence, startSequence: report.sequence, firstDeltaAtMs: report.observedAtMs,
        baseWatermark: tx.commitSequence, speechWatermark, superseded, causeId: intent.causeId, holder: tx.world,
        ...(prior?.published && { published: prior.published }) };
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
        // Defer final closure to read(db, ...) so a failed/pending roundReply retains the draft
        // until background reconciliation publishes the reply into memory_entries.
        this.notify({ kind: 'roundChanged', roleId });
        continue;
      } else if (commitSequence > draft.speechWatermark) {
        if (draft.superseded.length && speechBodies?.length) {
          let cleared = false;
          for (const body of speechBodies) {
            if (draft.superseded.length && draft.superseded[0] === body) {
              draft.superseded.shift();
            } else {
              this.clear(draft);
              cleared = true;
              break;
            }
          }
          if (cleared) {
            this.notify({ kind: 'roundChanged', roleId });
            continue;
          }
          draft.speechWatermark = commitSequence;
          if (draft.published && draft.published.startSequence !== draft.startSequence) {
            this.publish(draft, false);
          }
        } else {
          this.clear(draft);
        }
      }
      this.notify({ kind: 'roundChanged', roleId });
    }
  }

  read(db: DatabaseSync, role: RoleAddress, viewer: ConversationViewer, subscription: boolean, timing: boolean, deltas?: { base?: DraftCursor }) {
    const draft = this.drafts.get(role.roleId);
    let visible: LiveDraft['published'];
    if (draft && equal(draft.round.role, role)) {
      const closure = roundClosure(db, draft.round.attemptId, draft.baseWatermark, draft.speechWatermark, draft.superseded);
      if (closure === 'closed') this.clear(draft);
      else if (canReadMailSource(db, viewer, { holder: draft.holder, sourceId: draft.causeId })) {
        visible = subscription ? draft.published : snapshot(draft);
        // A new segment can be waiting for the throttle while its predecessor
        // becomes durable. Replace the old displayed text in this same snapshot.
        if (visible && visible.startSequence !== draft.startSequence && closure === 'superseded')
          visible = this.publish(draft);
      }
    }
    return { ...draftFrame(visible, deltas), ...(timing && { firstDeltaAtMs: visible?.firstDeltaAtMs, commit: this.lastCommit.get(role.roleId) }) };
  }

  close() {
    for (const draft of this.drafts.values()) clearTimeout(draft.timer);
    this.drafts.clear();
    this.lastDelta.clear();
    this.lastCommit.clear();
  }
}

type RoundChangeRow = {
  domain: string;
  row_id: string;
  commit_sequence: number;
  ordinal: number;
  value_json: string;
  attempt_state: string | null;
};

function projectRoundRow(
  db: DatabaseSync,
  target: RoleAddress,
  viewer: ConversationViewer,
  row: RoundChangeRow,
  latestState?: Map<string, string>,
): RoundChange | undefined {
  const value = JSON.parse(String(row.value_json));
  const round: RoundRef = value.binding?.round ?? value.round;
  if (!round || !equal(round.role, target)) return undefined;
  if (row.domain === 'execution.toolProgress') {
    if (!canReadMailSource(db, viewer, toolProgressSource(target, String(row.row_id), value))) return undefined;
  } else if (row.domain !== 'occupancy.attempt') {
    const source = { ...value, holder: value.holder ?? target, sourceId: value.sourceId ?? String(row.row_id) };
    if (!canReadMailSource(db, viewer, { ...source, recordId: originalId(source) })) return undefined;
  }
  const state = row.domain === 'occupancy.attempt' ? value.state : latestState?.get(round.attemptId) ?? row.attempt_state;
  if (!state) return undefined;
  latestState?.set(round.attemptId, String(state));
  return {
    roundId: round.roundId,
    attemptId: round.attemptId,
    state: state as RoundChange['state'],
    position: { commitSequence: Number(row.commit_sequence), ordinal: Number(row.ordinal) },
  };
}

// Only inspect the indexed round changes in `(after, through]` lazily via `.iterate()`.
export function* iterateChangedRounds(
  db: DatabaseSync,
  target: RoleAddress,
  after: ExclusivePosition,
  through: number,
  viewer: ConversationViewer,
): IterableIterator<RoundChange> {
  if (after.commitSequence > through) return;
  if (after.atCommitEnd === true && after.commitSequence >= through) return;
  const roleId = target.roleId;
  const worldId = target.worldId;
  const afterClause = after.atCommitEnd === true
    ? 'crc.commit_sequence > ?'
    : '(crc.commit_sequence, crc.ordinal) > (?, ?)';
  const params: (string | number)[] = after.atCommitEnd === true
    ? [worldId, roleId, after.commitSequence, through]
    : [worldId, roleId, after.commitSequence, after.ordinal!, through];
  const stmt = db.prepare(`SELECT crc.domain, crc.row_id, crc.commit_sequence, crc.ordinal,
      cr.value_json, att.value_json ->> '$.state' AS attempt_state
    FROM chat_round_changes crc
    CROSS JOIN current_rows cr ON cr.domain = crc.domain AND cr.id = crc.row_id
    LEFT JOIN current_rows att ON att.domain = 'occupancy.attempt' AND att.id = crc.attempt_id
    WHERE crc.world_id = ? AND crc.role_id = ? AND ${afterClause} AND crc.commit_sequence <= ?
    ORDER BY crc.commit_sequence ASC, crc.ordinal ASC, crc.domain ASC, crc.row_id ASC`);
  const latestState = new Map<string, string>();
  for (const row of stmt.iterate(...params) as Iterable<RoundChangeRow>) {
    const change = projectRoundRow(db, target, viewer, row, latestState);
    if (change) yield change;
  }
}

export function changedRounds(
  db: DatabaseSync,
  target: RoleAddress,
  after: ExclusivePosition,
  through: number,
  viewer: ConversationViewer,
): RoundChange[] {
  return [...iterateChangedRounds(db, target, after, through, viewer)];
}

const INITIAL_ROUND_SCAN_LIMIT = 128;

export function readRoundStates(db: DatabaseSync, target: RoleAddress, through: number, viewer: ConversationViewer): RoundChange[] {
  const byAttempt = new Map<string, RoundChange>();
  const recentStmt = db.prepare(`SELECT crc.domain, crc.row_id, crc.commit_sequence, crc.ordinal,
      cr.value_json, att.value_json ->> '$.state' AS attempt_state
    FROM chat_round_changes crc
    CROSS JOIN current_rows cr ON cr.domain = crc.domain AND cr.id = crc.row_id
    LEFT JOIN current_rows att ON att.domain = 'occupancy.attempt' AND att.id = crc.attempt_id
    WHERE crc.world_id = ? AND crc.role_id = ? AND crc.commit_sequence <= ?
    ORDER BY crc.commit_sequence DESC, crc.ordinal DESC, crc.domain DESC, crc.row_id DESC
    LIMIT ?`);
  for (const row of recentStmt.iterate(target.worldId, target.roleId, through, INITIAL_ROUND_SCAN_LIMIT) as Iterable<RoundChangeRow>) {
    const change = projectRoundRow(db, target, viewer, row);
    if (change && !byAttempt.has(change.attemptId)) byAttempt.set(change.attemptId, change);
  }

  const activeAttempt = db.prepare(`SELECT att.id, att.commit_sequence, att.value_json
    FROM current_rows att
    WHERE att.domain = 'occupancy.attempt'
      AND json_extract(att.value_json, '$.binding.round.role.roleId') = ?
      AND json_extract(att.value_json, '$.state') IN ('starting', 'inRound', 'waitingOwner')`).get(target.roleId) as
    { id?: unknown; commit_sequence?: unknown; value_json?: unknown } | undefined;
  if (activeAttempt?.id && Number(activeAttempt.commit_sequence) <= through && !byAttempt.has(String(activeAttempt.id))) {
    const attemptId = String(activeAttempt.id);
    const attemptStmt = db.prepare(`SELECT crc.domain, crc.row_id, crc.commit_sequence, crc.ordinal,
        cr.value_json, att.value_json ->> '$.state' AS attempt_state
      FROM chat_round_changes crc
      CROSS JOIN current_rows cr ON cr.domain = crc.domain AND cr.id = crc.row_id
      LEFT JOIN current_rows att ON att.domain = 'occupancy.attempt' AND att.id = crc.attempt_id
      WHERE crc.attempt_id = ? AND crc.commit_sequence <= ?
      ORDER BY crc.commit_sequence DESC, crc.ordinal DESC
      LIMIT 16`);
    for (const row of attemptStmt.iterate(attemptId, through) as Iterable<RoundChangeRow>) {
      const change = projectRoundRow(db, target, viewer, row);
      if (change) {
        byAttempt.set(change.attemptId, change);
        break;
      }
    }
    if (!byAttempt.has(attemptId)) {
      const fallback = projectRoundRow(db, target, viewer, {
        domain: 'occupancy.attempt',
        row_id: attemptId,
        commit_sequence: Number(activeAttempt.commit_sequence),
        ordinal: 0,
        value_json: String(activeAttempt.value_json),
        attempt_state: null,
      });
      if (fallback) byAttempt.set(fallback.attemptId, fallback);
    }
  }

  return [...byAttempt.values()].sort((a, b) =>
    (a.position.commitSequence - b.position.commitSequence) ||
    (a.position.ordinal - b.position.ordinal) ||
    (a.attemptId < b.attemptId ? -1 : a.attemptId > b.attemptId ? 1 : 0));
}

export function followsRounds(db: DatabaseSync, caller: AuthenticatedCaller, role: RoleAddress, conversationId?: string) {
  return (!conversationId || conversationId === 'owner/' + role.roleId) && canReadRound(db, caller, role);
}
