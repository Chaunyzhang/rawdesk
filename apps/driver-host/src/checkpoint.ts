import { splitOpenedEvidence, type ResumeEvidence } from '@rawdesk/contracts/session-resume';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { replaceFile } from '@rawdesk/process-platform/files';
import { isDeepStrictEqual } from 'node:util';
import type { FormPending, HostSession, LiveRound, RoleAddress, RoundOpened, RoundOpenedV2, RoundPermit, TreeRef, UsageReading } from '@rawdesk/contracts/driver';
import type { HarnessReport, SendEvidence } from '@rawdesk/contracts/harness';
import type { InstanceAddress, TreeOutput } from '@rawdesk/contracts/tree';
import { usageEpoch, type ClaudeRound, type ModelUsageSnapshot, type ResultUsage, type RoundReport } from '@rawdesk/driver-claude/events';

export type ProtocolMapping = string | number | boolean | null | ProtocolMapping[] | { [key: string]: ProtocolMapping };

export interface SeatBinding {
  execution: InstanceAddress;
  role: RoleAddress;
  sessionId: string;
  occupancyGeneration: number;
  vendorInstanceId: string;
  driverId: string;
  driverVersion: string;
}

export type ExtraReport = Exclude<HarnessReport, RoundOpened | { kind: 'driver.commandCapabilities' }>;
type WithoutHeader<T> = T extends { header: unknown } ? Omit<T, 'header'> : never;
type LegacyReport = Exclude<RoundReport, { kind: 'driver.roundOpenedV2' | 'driver.speechDraft' }>;

export interface SessionCheckpoint {
  tree: TreeRef;
  vendorSessionId: string;
  vendorConnectionGeneration: number;
  contiguousThrough: number;
  partialLine: string; // base64: a proxy fragment may split a UTF-8 code point
  active?: ClaudeRound;
  resumableSession?: string;
  codexMeter?: import('@rawdesk/driver-codex/events').MeterCheckpoint;
  previousResultUsage?: ModelUsageSnapshot;
  reports: { id: string; report: LegacyReport; order?: number }[];
  seat?: SeatBinding;
  host?: Pick<HostSession, 'driverLaunchId'> & { generation: number };
  engine?: { engineLaunchId: string; generation: number };
  admission?: { requestId: string; digest: string; permit: RoundPermit<'wire'>; receipt: SendEvidence; platformBudgetPending?: true;
    resumeEvidence?: ResumeEvidence;
    opened?: Omit<RoundOpened, 'header'> | Omit<RoundOpenedV2, 'header'> };
  // Claude's existing active.live and its SDK mappings stay in their original location.
  childPermissions?: Record<string, { child: import('@rawdesk/contracts/driver').SubagentRef; target: LiveRound['target']; permit: RoundPermit<'wire'>;
    toolCallId: string; parameterDigest: string }>;
  sealedCut?: { target: import('@rawdesk/contracts/driver').VendorRoundRef; positions: import('@rawdesk/contracts/driver').StreamPosition[] };
  previousCut?: import('@rawdesk/contracts/driver').StreamPosition[];
  runningOpeningEvidence?: ResumeEvidence;
  runningOpening?: Omit<RoundOpenedV2, 'header'>;
  protocolRound?: LiveRound;
  children?: import('./child-observations.js').ChildIndex;
  childCalls?: Record<string, LiveRound['target']>;
  mapping?: ProtocolMapping;
  forms?: FormPending[];
  commands?: { id: string; key: string; digest: string; receipt: SendEvidence }[];
  // Old hosts can still drain their original reports array after a rollback.
  extraReports?: { id: string; report: WithoutHeader<ExtraReport>; resumeEvidence?: ResumeEvidence; order: number; legacyDelivered?: true }[];
  reportOrder?: number;
}

export function liveRound(state: SessionCheckpoint) { return state.active?.live ?? state.protocolRound; }

export class CheckpointFile {
  private writes: Promise<unknown> = Promise.resolve();
  private pendingDrafts: NonNullable<SessionCheckpoint['extraReports']> = [];
  private savedBytes?: string;
  private released = false;
  private opening = false;
  private constructor(readonly file: string, private state: SessionCheckpoint) {}

  static async load(file: string, tree: TreeRef, vendorConnectionGeneration: number, vendorSessionId?: string) {
    let state: SessionCheckpoint;
    try {
      state = JSON.parse(await readFile(file, 'utf8')) as SessionCheckpoint;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(dirname(file), { recursive: true });
      state = { tree, vendorSessionId: vendorSessionId ?? randomUUID(), vendorConnectionGeneration, contiguousThrough: 0, partialLine: '', reports: [] };
      // Only a new session starts at a known zero. Older checkpoints may lack a baseline.
      const epoch = usageEpoch(state.vendorSessionId, vendorConnectionGeneration);
      if (vendorConnectionGeneration === 1) state.previousResultUsage = { sessionEpoch: epoch, sourceId: epoch + '/start', models: {}, resultIndex: -1 };
    }
    if (!isDeepStrictEqual(state.tree, tree) || state.vendorConnectionGeneration !== vendorConnectionGeneration ||
        (vendorSessionId !== undefined && state.vendorSessionId !== vendorSessionId)) {
      throw new Error('Checkpoint belongs to another vendor connection');
    }
    return new CheckpointFile(resolve(file), state);
  }

  snapshot() {
    const snapshot = structuredClone(this.state);
    if (this.pendingDrafts.length) (snapshot.extraReports ??= []).push(...structuredClone(this.pendingDrafts));
    return snapshot;
  }

  get openInProgress() { return this.opening; }

  async openingRound<T>(work: () => Promise<T>) {
    if (this.opening || this.released) throw new Error('Session is busy or released');
    this.opening = true;
    try { return await work(); }
    finally { this.opening = false; }
  }

  update<T>(change: (next: SessionCheckpoint) => T): Promise<T> {
    return this.exclusive(writer => writer.update(change));
  }

  // Hold this checkpoint's write queue through all commits made by work.
  exclusive<T>(work: (writer: Pick<CheckpointFile, 'update'>) => Promise<T>): Promise<T> {
    if (this.released) return Promise.reject(new Error('Session checkpoint writer was released'));
    const write = this.writes.then(() => work({ update: change => this.commit(change) }));
    this.writes = write.catch(() => {});
    return write;
  }

  private async commit<T>(change: (next: SessionCheckpoint) => T): Promise<T> {
    try {
      const next = structuredClone(this.state);
      const result = change(next);
      // These two prompt receipts already reached the engine under their stable
      // IDs. Fold just their ACK deletion into the next write when reports follow,
      // so a first text delta does not wait for an extra disk sync per receipt.
      const previous = this.state.reports;
      const head = previous[0]?.report.kind;
      if ((head === 'driver.accepted' || head === 'driver.cancelReady') && (next.reports.length || next.extraReports?.length) &&
          previous.length === next.reports.length + 1 && isDeepStrictEqual({ ...this.state, reports: previous.slice(1) }, next)) {
        this.state = next;
        return result;
      }
      // The raw cursor and complete reports survive a restart. Draft deltas only
      // share their delivery order; they never enter the checkpoint on disk.
      const durable = next.extraReports?.some(entry => entry.report.kind === 'driver.speechDraft') ?
        { ...next, extraReports: next.extraReports.filter(entry => entry.report.kind !== 'driver.speechDraft') } : next;
      const bytes = JSON.stringify(durable);
      if (bytes !== this.savedBytes) {
        const temp = this.file + '.next';
        const fd = await open(temp, 'w', 0o600);
        try { await fd.writeFile(bytes); await fd.sync(); }
        finally { await fd.close(); }
        await replaceFile(temp, this.file);
        this.savedBytes = bytes;
      }
      this.state = next;
      return result;
    } finally {
      this.pendingDrafts = [];
    }
  }

  // The tree proxy owns the original stdout/stderr bytes. Commit their protocol
  // effects and cursor together before its fixed-role reader acknowledges them.
  record(frame: TreeOutput, map: (state: SessionCheckpoint) => void, draftsReady?: () => void): Promise<'new' | 'replayed'> {
    if (!isDeepStrictEqual(frame.tree, this.state.tree)) throw new Error('Output from another tree');
    const sequence = frame.sequence;
    return this.exclusive(writer => writer.update(state => {
      if (sequence <= state.contiguousThrough) return 'replayed' as const;
      if (sequence !== state.contiguousThrough + 1) throw new Error('Non-contiguous tree output');
      const previousOrder = state.reportOrder ?? 0;
      map(state);
      state.contiguousThrough = sequence;
      if (draftsReady) {
        // Only live text may leave while this raw cursor is syncing. Preserve the
        // order of opens, complete speeches and every other durable observation.
        const firstDurable = state.reports.find(entry => (entry.order ?? 0) > previousOrder)?.order ?? Infinity;
        for (const entry of state.extraReports ?? []) {
          if (entry.order <= previousOrder) continue;
          if (entry.order >= firstDurable || entry.report.kind !== 'driver.speechDraft') break;
          this.pendingDrafts.push(entry);
        }
        if (this.pendingDrafts.length) draftsReady();
      }
      return 'new' as const;
    }));
  }

  async release() {
    this.released = true;
    await this.writes;
    return this.snapshot();
  }
}

export type ModelUsageDifferences = (consumptionId: string, previous: ModelUsageSnapshot,
  current: ResultUsage & { previousSourceId: string }) => UsageReading[] | undefined;

// Advance the baseline in the same checkpoint as the readings, terminal and raw cursor.
// A missing result breaks adjacency. The next complete snapshot starts a new baseline.
export function reconcileResultUsage(state: SessionCheckpoint, consumptionId: string, current: ResultUsage | undefined,
  differences: ModelUsageDifferences): UsageReading[] {
  const previous = state.previousResultUsage;
  if (!current) {
    delete state.previousResultUsage;
    return [];
  }
  const { basis, sourceSequence, ...snapshot } = current;
  state.previousResultUsage = snapshot;
  if (!previous || (previous.resultIndex !== undefined && current.resultIndex !== undefined &&
      current.resultIndex !== previous.resultIndex + 1)) return [];
  return differences(consumptionId, previous, { ...snapshot, basis, sourceSequence, previousSourceId: previous.sourceId }) ?? [];
}

export function enqueue(state: SessionCheckpoint, reports: RoundReport[]) {
  for (const report of reports) {
    if (report.kind === 'driver.roundOpenedV2' || report.kind === 'driver.speechDraft') {
      enqueueHarnessReport(state, report);
      continue;
    }
    const admission = state.admission;
    if (admission && 'target' in report && isDeepStrictEqual(report.target.round, admission.permit.binding.round)) {
      if (report.kind === 'driver.roundOpened') admission.opened ??= structuredClone(report);
      if ((report.kind === 'driver.accepted' || report.kind === 'driver.consumed') && report.vendorRequestId === state.active?.promptId) {
        admission.receipt = { state: 'vendorAccepted', sourceRef: report.evidenceRef };
      }
    }
    if (report.kind === 'driver.toolProgress') {
      const { toolCallId, taskId } = report.reading;
      const existing = state.reports.find(e => e.report.kind === 'driver.toolProgress' &&
        e.report.target.round.attemptId === report.target.round.attemptId &&
        (toolCallId ? e.report.reading.toolCallId === toolCallId : !e.report.reading.toolCallId && e.report.reading.taskId === taskId));
      if (existing?.report.kind === 'driver.toolProgress') {
        // Multiple SDK lines in one proxy frame share a sequence and arrive in order.
        if (report.reading.sourceSequence >= existing.report.reading.sourceSequence) existing.report = structuredClone(report);
        continue;
      }
    }
    const id = report.kind === 'driver.roundOpened' ? state.active?.openRequestId ?? state.admission?.requestId : randomUUID();
    if (!id) throw new Error('Opened report lacks the original request');
    state.reports.push({ id, report: structuredClone(report), order: nextOrder(state) });
  }
  const admission = state.admission;
  const target = liveRound(state)?.target ?? admission?.opened?.target;
  if (admission?.platformBudgetPending && target && isDeepStrictEqual(target.round, admission.permit.binding.round)) {
    delete admission.platformBudgetPending;
    state.reports.push({ id: randomUUID(), order: nextOrder(state), report: {
      kind: 'driver.activity', target, activity: { kind: 'vendorEvent' },
      sourceRef: admission.permit.consumptionId + '/api-budget', body: 'Claude API 金额上限仅限平台派送，本轮已消费预留。',
    } });
  }
}

function nextOrder(state: SessionCheckpoint) {
  return state.reportOrder = (state.reportOrder ?? 0) + 1;
}

export function enqueueHarnessReport(state: SessionCheckpoint, report: WithoutHeader<ExtraReport>) {
  if ('session' in report && !isDeepStrictEqual(report.session.tree, state.tree)) throw new Error('Report belongs to another tree');
  // Multiple observations can come from a single proxy frame. Its header ID
  // identifies that frame, not each individual commit in the engine.
  const id = report.kind === 'driver.roundOpenedV2' ? report.openRequestId : randomUUID();
  const order = nextOrder(state);
  if (report.kind === 'driver.roundOpenedV2') {
    const { opened, resumeEvidence } = splitOpenedEvidence(structuredClone(report));
    const admission = state.admission;
    if (admission?.requestId === id) {
      if (resumeEvidence !== undefined) admission.resumeEvidence = resumeEvidence;
      else if (!isDeepStrictEqual(admission.opened, opened)) delete admission.resumeEvidence;
      admission.opened = opened;
    }
    (state.extraReports ??= []).push({ id, order, report: opened, ...(resumeEvidence !== undefined && { resumeEvidence }) });
    return;
  }
  // Several complete JSON lines can arrive in one proxy read. Order each delta,
  // including across an engine reconnect, independently of the raw frame number.
  (state.extraReports ??= []).push({ id, report: report.kind === 'driver.speechDraft' ? { ...report, sequence: order } : structuredClone(report), order });
}
