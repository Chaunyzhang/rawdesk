import { resolve } from 'node:path';
import type { ActivityDetail, FrameHeader, HostSession, RoundTerminal, VendorRoundRef, WindowReading } from '@rawdesk/contracts/driver';
import type { SessionObservation } from '@rawdesk/contracts/harness';
import type { UsageReading } from '@rawdesk/contracts/round';

export type Fields = Record<string, unknown>;
export function fields(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected Codex object');
  return value as Fields;
}
export function string(value: unknown): string {
  if (typeof value !== 'string' || !value.length) throw Error('Missing Codex identifier or string');
  return value;
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error('Invalid Codex token counter');
  return value;
}
export type Evidence = { header: FrameHeader; sourceRef: string; sequence: number; observedAtMs: number };
// reasoningStarts: when each reasoning item of the turn started (observedAtMs), so its completion can say how long it took.
export type TurnBinding = { target: VendorRoundRef; consumptionId: string; model?: string; speechDrafts?: Map<string, string>;
  hasSpeech?: boolean; reasoningStarts?: Map<string, number> };

type Totals = { totalTokens: number; inputTokens: number; cachedInputTokens: number; outputTokens: number;
  cacheWriteInputTokens?: number; reasoningOutputTokens?: number };
function totals(raw: unknown): Totals {
  const t = fields(raw);
  return { totalTokens: count(t.totalTokens), inputTokens: count(t.inputTokens),
    cachedInputTokens: count(t.cachedInputTokens), outputTokens: count(t.outputTokens),
    ...(t.cacheWriteInputTokens != null && { cacheWriteInputTokens: count(t.cacheWriteInputTokens) }),
    ...(t.reasoningOutputTokens != null && { reasoningOutputTokens: count(t.reasoningOutputTokens) }) };
}

// Persist this checkpoint together with the reports derived from the frame before
// acknowledging its sequence. The meter belongs to the thread, across turns/models.
export type MeterCheckpoint = { threadId: string; total?: Totals };
export class CodexMeter {
  constructor(public checkpoint: MeterCheckpoint, private freshThread: boolean) {}

  update(params: Fields, binding: TurnBinding, evidence: Evidence): UsageReading | undefined {
    if (params.threadId !== this.checkpoint.threadId || params.threadId !== binding.target.vendorSessionId ||
        params.turnId !== binding.target.vendorRoundId) throw Error('Codex meter target mismatch');
    const total = totals(fields(params.tokenUsage).total);
    const before = this.checkpoint.total;
    // Optional breakdowns can disappear across a resume. Do not move a missing
    // counter's delta to a later turn or discard the other counters with it.
    if (before && (total.totalTokens < before.totalTokens || total.inputTokens < before.inputTokens ||
        total.cachedInputTokens < before.cachedInputTokens || total.outputTokens < before.outputTokens)) return;
    const input = total.inputTokens - (before?.inputTokens ?? 0);
    const cacheRead = total.cachedInputTokens - (before?.cachedInputTokens ?? 0);
    const output = total.outputTokens - (before?.outputTokens ?? 0);
    const cacheCreation = total.cacheWriteInputTokens === undefined || (before && before.cacheWriteInputTokens === undefined)
      ? undefined : total.cacheWriteInputTokens - (before?.cacheWriteInputTokens ?? 0);
    // Codex reports both cache reads and writes inside inputTokens. Our price
    // table charges three disjoint input categories. Without a write breakdown
    // all non-read input stays at the ordinary rate and cacheCreation is absent.
    const ordinary = input - cacheRead - (cacheCreation ?? 0);
    if (ordinary < 0 || (cacheCreation !== undefined && cacheCreation < 0)) return;
    if (before && !input && !output) return;
    this.checkpoint = { threadId: this.checkpoint.threadId, total };
    if (!before && (!this.freshThread || (!input && !output))) return;
    // A model may be learned later from turn_context. Never price a requested
    // model as though it had been observed.
    return { consumptionId: binding.consumptionId, model: binding.model ?? 'unknown',
      sourceId: JSON.stringify(['codex.thread.total', params.threadId, total]),
      sourceSequence: evidence.sequence, basis: { kind: 'reported', sourceRef: evidence.sourceRef, observedAtMs: evidence.observedAtMs },
      tokens: { input: ordinary, cacheRead, output, ...(cacheCreation !== undefined && { cacheCreation }) } };
  }
}

type WindowEvidence = Pick<Evidence, 'sourceRef' | 'observedAtMs'>;
export type AccountWindow = { basis?: WindowEvidence; usedPercent: number; windowDurationMins: number | null; resetsAt: number | null };
type Bucket = { primary: AccountWindow | null; secondary: AccountWindow | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null };
export type AccountSnapshot = { accountRef: string; ordinaryUsageAllowed: boolean | null;
  buckets: Record<string, Bucket>; sourceRef: string; observedAtMs: number };

function window(value: unknown, basis: WindowEvidence): AccountWindow | null {
  if (value == null) return null;
  const { usedPercent, windowDurationMins, resetsAt } = fields(value);
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) throw Error('Invalid Codex window');
  return { basis, usedPercent, windowDurationMins: windowDurationMins == null ? null : count(windowDurationMins),
    resetsAt: resetsAt == null ? null : count(resetsAt) };
}
function bucket(value: Fields, basis: WindowEvidence): Bucket {
  let credits: Bucket['credits'] = null;
  if (value.credits != null) {
    const { hasCredits, unlimited, balance } = fields(value.credits);
    if (typeof hasCredits !== 'boolean' || typeof unlimited !== 'boolean' ||
        (balance != null && typeof balance !== 'string')) throw Error('Invalid Codex credits');
    credits = { hasCredits, unlimited, balance: balance ?? null };
  }
  return { primary: window(value.primary, basis), secondary: window(value.secondary, basis), credits };
}

// read is a full snapshot; updated is a sparse notification from this very
// connection. Neither a window nor a credit balance is a per-turn charge.
export function accountSnapshot(accountRef: string, method: 'account/rateLimits/read' | 'account/rateLimits/updated',
  payload: Fields, evidence: Pick<Evidence, 'sourceRef' | 'observedAtMs'>, previous?: AccountSnapshot): AccountSnapshot {
  if (previous && previous.accountRef !== accountRef) throw Error('Codex account mismatch');
  const full = method === 'account/rateLimits/read';
  const buckets = Object.assign(Object.create(null) as Record<string, Bucket>, full ? {} : previous?.buckets);
  const value = fields(payload.rateLimits);
  const id = typeof value.limitId === 'string' ? value.limitId : 'default';
  const old = buckets[id];
  const basis = { sourceRef: evidence.sourceRef, observedAtMs: evidence.observedAtMs };
  const updated = bucket(value, basis);
  buckets[id] = !full && old ? {
    primary: 'primary' in value ? updated.primary : old.primary,
    secondary: 'secondary' in value ? updated.secondary : old.secondary,
    credits: updated.credits ?? old.credits,
  } : updated;
  if (full && payload.rateLimitsByLimitId != null) {
    for (const [name, snapshot] of Object.entries(fields(payload.rateLimitsByLimitId))) buckets[name] = bucket(fields(snapshot), basis);
  }
  return { accountRef, buckets, sourceRef: evidence.sourceRef, observedAtMs: evidence.observedAtMs, ordinaryUsageAllowed: full
    ? (typeof payload.ordinaryUsageAllowed === 'boolean' ? payload.ordinaryUsageAllowed : null) : previous?.ordinaryUsageAllowed ?? null };
}

export function windowReadings(snapshot: AccountSnapshot): WindowReading[] {
  const readings: WindowReading[] = [];
  for (const [id, bucket] of Object.entries(snapshot.buckets)) {
    for (const slot of ['primary', 'secondary'] as const) {
      const value = bucket[slot];
      if (!value) continue;
      const { sourceRef, observedAtMs } = value.basis ?? snapshot;
      readings.push({ accountRef: snapshot.accountRef, windowId: id + '.' + slot,
        usedBps: Math.round(value.usedPercent * 100), basis: { kind: 'reported', sourceRef, observedAtMs } });
    }
  }
  return readings;
}

export function vendorEvent(frame: Fields, target: VendorRoundRef, evidence: Evidence): SessionObservation {
  return { kind: 'driver.activity', target, header: evidence.header, sourceRef: evidence.sourceRef,
    activity: { kind: 'vendorEvent' }, body: JSON.stringify(frame) };
}

function activity(item: Fields, completed: boolean): ActivityDetail {
  const id = string(item.id);
  switch (item.type) {
    case 'agentMessage': return { kind: 'speech' };
    case 'userMessage': return { kind: 'message' };
    case 'fileChange': return { kind: 'fileChange', toolCallId: id,
      ...(Array.isArray(item.changes) && { files: item.changes.map(c => string(fields(c).path)) }) };
    case 'commandExecution': return { kind: completed ? 'toolResult' : 'command', toolCallId: id, toolName: 'commandExecution' };
    case 'mcpToolCall':
    case 'dynamicToolCall': return { kind: completed ? 'toolResult' : 'toolCall', toolCallId: id, toolName: string(item.tool) };
    case 'collabAgentToolCall':
    case 'subAgentActivity': return { kind: 'subagent', toolCallId: id };
    default: return { kind: 'vendorEvent' };
  }
}

// The host resolves the original pair even after the next turn has finished.
// Resume snapshots are deliberately never passed into this notification path.
export function turnObservations(method: string, p: Fields, binding: TurnBinding, meter: CodexMeter,
  session: HostSession, evidence: Evidence, frame: Fields = { method, params: p }): SessionObservation[] {
  const { target } = binding;
  const turn = p.turn == null ? undefined : fields(p.turn);
  if (p.threadId !== target.vendorSessionId || !target.vendorRoundId || (p.turnId ?? turn?.id) !== target.vendorRoundId) return [];
  const { header, sourceRef } = evidence;
  if (method === 'thread/tokenUsage/updated') {
    const reading = meter.update(p, binding, evidence);
    return reading ? [{ kind: 'driver.meterReading', header, session, target, usage: { reading,
      rawSourceId: sourceRef, meterSequence: evidence.sequence, parentInclusion: 'unknown' } }] : [];
  }
  if (method === 'turn/completed' && turn) {
    const state = turn.status;
    if (state !== 'completed' && state !== 'interrupted' && state !== 'failed') throw Error('Unexpected Codex terminal status');
    const reports: SessionObservation[] = [];
    if (binding.speechDrafts?.size) {
      for (const [itemId, body] of binding.speechDrafts) {
        if (body) reports.push({ kind: 'driver.activity', target,
          header: { ...header, requestId: JSON.stringify([header.requestId, 'driver.activity', itemId]) },
          sourceRef: sourceRef + '/speech/' + itemId, activity: { kind: 'speech' }, body });
      }
      binding.speechDrafts.clear();
    }
    const report: RoundTerminal = { kind: 'driver.terminal', header, sourceRef, state, target, activityVersion: 1 };
    const final = Array.isArray(turn.items) && turn.items.findLast(i => i.type === 'agentMessage' && i.phase === 'final_answer');
    if (!binding.hasSpeech && !reports.length && final && typeof final.text === 'string') report.finalText = final.text;
    if (state === 'failed' && turn.error != null) {
      const e = fields(turn.error);
      report.error = { code: e.codexErrorInfo === 'unauthorized' ? 'ACCOUNT_LOGIN_REQUIRED'
        : e.codexErrorInfo === 'usageLimitExceeded' ? 'ACCOUNT_QUOTA_EXHAUSTED' : 'VENDOR_ERROR',
        ...(e.codexErrorInfo === 'responseTooManyRequests' || e.codexErrorInfo === 'rateLimitExceeded' || e.httpStatusCode === 429
          ? { rateLimited: true } : {}),
        ...(typeof e.retryAtMs === 'number' && Number.isSafeInteger(e.retryAtMs) && e.retryAtMs > 0 && e.retryAtMs <= 8640000000000000 && { retryAtMs: e.retryAtMs }),
        evidenceLevel: 'direct', vendorReason: typeof e.message === 'string' && e.message ? e.message : JSON.stringify(e) };
    }
    reports.push(report);
    return reports;
  }
  if ((method === 'item/started' || method === 'item/completed') && fields(p.item).type === 'reasoning') {
    // Reasoning becomes one thinking record when it completes: the summary (and raw reasoning, if the model shares it) as text.
    const item = fields(p.item);
    const id = string(item.id);
    if (method === 'item/started') {
      binding.reasoningStarts?.set(id, evidence.observedAtMs);
      return [];
    }
    const started = binding.reasoningStarts?.get(id);
    binding.reasoningStarts?.delete(id);
    const texts = [item.summary, item.content].flatMap(part => Array.isArray(part) ? part.filter(t => typeof t === 'string' && t) : []);
    return [{ kind: 'driver.activity', target, header, sourceRef,
      activity: { kind: 'thinking', ...(started !== undefined && { durationMs: Math.max(0, evidence.observedAtMs - started) }) },
      body: texts.join('\n\n') }];
  }
  if (method === 'item/started' || method === 'item/completed') {
    const item = fields(p.item);
    const completed = method === 'item/completed';
    const detail = activity(item, completed);
    if (detail.kind === 'speech' && (!completed || typeof item.text !== 'string' || !item.text)) return [];
    if (detail.kind === 'speech') {
      binding.hasSpeech = true;
      binding.speechDrafts?.delete(string(item.id));
    }
    if (completed && detail.kind === 'toolResult') {
      return [{ kind: 'driver.toolResult', target, header, sourceRef, activity: { ...detail,
        vendorResult: JSON.stringify(item), isError: item.status === 'failed' || item.status === 'declined' },
        toolCallId: string(item.id), body: JSON.stringify(item) }];
    }
    const body = detail.kind === 'speech' && typeof item.text === 'string' && item.text ? item.text : JSON.stringify(item);
    return [{ kind: 'driver.activity', target, header, sourceRef, activity: detail, body }];
  }
  if (typeof p.itemId === 'string' && typeof p.delta === 'string' && p.delta) {
    if (method === 'item/agentMessage/delta') {
      binding.speechDrafts?.set(p.itemId, (binding.speechDrafts.get(p.itemId) ?? '') + p.delta);
      return [{ kind: 'driver.speechDraft', target, header,
        segmentId: p.itemId, delta: p.delta, sequence: evidence.sequence, observedAtMs: evidence.observedAtMs }];
    }
    if (method === 'item/commandExecution/outputDelta') return [{ kind: 'driver.toolProgress', target, header,
      reading: { toolCallId: p.itemId, sourceSequence: evidence.sequence, body: p.delta } }];
  }
  return [vendorEvent(frame, target, evidence)];
}

export function observedModel(record: Fields, target: VendorRoundRef): string | undefined {
  if (record.type !== 'turn_context' || !target.vendorRoundId) return;
  const payload = fields(record.payload);
  if (payload.turn_id === target.vendorRoundId) return string(payload.model);
}

// Only a successful read of the selected file can establish this skill marker.
// Preserve the complete command and output separately in driver.toolResult.
export function observedSkillRead(frame: Fields, target: VendorRoundRef, selectedPath: string, marker: string) {
  if (frame.method !== 'item/completed' || !target.vendorRoundId || !marker) return;
  const p = fields(frame.params);
  if (p.threadId !== target.vendorSessionId || p.turnId !== target.vendorRoundId) return;
  const item = fields(p.item);
  if (item.type !== 'commandExecution' || item.status !== 'completed' || item.exitCode !== 0 ||
      typeof item.aggregatedOutput !== 'string' || !item.aggregatedOutput.split(/\r?\n/).includes(marker) ||
      !Array.isArray(item.commandActions) || item.commandActions.length !== 1) return;
  const action = fields(item.commandActions[0]);
  if (action.type === 'read' && typeof action.path === 'string' && typeof item.cwd === 'string' &&
      resolve(item.cwd, action.path) === selectedPath) {
    return { target, itemId: string(item.id), path: selectedPath, marker };
  }
}
