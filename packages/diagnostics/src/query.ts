import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { cleanFields } from './fields.js';
import { methodSummary } from './metrics.js';
import { streamDir, type Stream } from './sink.js';

export type Line = Record<string, unknown> & { time: string; component?: string };

export interface LineFilter {
  since?: number;
  until?: number;
  components?: readonly string[];
  method?: string;
  toolName?: string;
  roleId?: string;
  commandId?: string;
  code?: string;
  kind?: string;
}

async function files(root: string, stream: Stream, filter: LineFilter, low: boolean) {
  const base = streamDir(root, stream);
  const out: string[] = [];
  const first = filter.since === undefined ? '' : new Date(filter.since).toISOString().slice(0, 10);
  const last = filter.until === undefined ? '9999' : new Date(filter.until).toISOString().slice(0, 10);
  for (const component of await readdir(base).catch(() => [] as string[])) {
    if (filter.components?.length && !filter.components.includes(component)) continue;
    for (const name of await readdir(join(base, component)).catch(() => [] as string[])) {
      const day = name.slice(0, 10);
      if (!name.endsWith('.jsonl') || day < first || day > last) continue;
      if (!low && name.includes('.low')) continue;
      out.push(join(base, component, name));
    }
  }
  return out.sort();
}

export async function* readLines(root: string, stream: Stream, filter: LineFilter = {}, low = true): AsyncGenerator<Line> {
  const { toolName, roleId } = stream === 'ops' ? cleanFields({ toolName: filter.toolName, roleId: filter.roleId }) : {};
  for (const file of await files(root, stream, filter, low)) {
    const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    try {
      for await (const text of lines) {
        if (!text) continue;
        let line: Line;
        try { line = JSON.parse(text); } catch { continue; }
        const at = Date.parse(line.time);
        if (filter.since !== undefined && at < filter.since) continue;
        if (filter.until !== undefined && at > filter.until) continue;
        if (filter.method && line.method !== filter.method) continue;
        if (toolName && line.toolName !== toolName) continue;
        if (roleId && line.roleId !== roleId) continue;
        if (filter.commandId && line.commandId !== filter.commandId && line.correlationId !== filter.commandId) continue;
        if (filter.code && line.code !== filter.code && line.result !== filter.code) continue;
        if (filter.kind && line.kind !== filter.kind) continue;
        yield line;
      }
    } catch { /* a shard pruned while reading ends early */ }
  }
}

export async function logs(root: string, filter: LineFilter & { limit?: number } = {}) {
  const limit = filter.limit ?? 200;
  const out: Line[] = [];
  for await (const line of readLines(root, 'ops', filter)) {
    out.push(line);
    if (out.length > limit * 4) out.splice(0, out.length - limit);
  }
  return out.sort((a, b) => a.time.localeCompare(b.time)).slice(-limit);
}

export interface SpanView {
  spanId: string; component: string; segment: string; commandId?: string; correlationId?: string; callId?: string; attemptId?: string;
  startAt: number; endAt?: number; durationMs?: number; result?: string; code?: string;
}

export async function spans(root: string, filter: LineFilter = {}) {
  const byId = new Map<string, SpanView>();
  for await (const line of readLines(root, 'trace', filter)) {
    if (line.kind !== 'span' || typeof line.spanId !== 'string') continue;
    const readings = (line.readings ?? {}) as { startAt?: number; endAt?: number };
    const key = line.component + '/' + line.spanId;
    const span = byId.get(key) ?? { spanId: line.spanId, component: String(line.component), segment: String(line.segment),
      startAt: readings.startAt ?? Date.parse(line.time) };
    for (const field of ['commandId', 'correlationId', 'callId', 'attemptId'] as const) {
      if (typeof line[field] === 'string') span[field] = line[field] as string;
    }
    if (line.result !== 'started') {
      span.endAt = readings.endAt ?? Date.parse(line.time);
      span.durationMs = typeof line.durationMs === 'number' ? line.durationMs : span.endAt - span.startAt;
      span.result = String(line.result);
      if (typeof line.code === 'string') span.code = line.code;
    }
    byId.set(key, span);
  }
  return [...byId.values()].sort((a, b) => a.startAt - b.startAt);
}

export interface MarkView { component: string; segment: string; at: number; commandId?: string; correlationId?: string; attemptId?: string }

// Every segment one command went through, in start order, with what is still open.
// Message marks recorded without the command id are joined through the
// correlation ids that the command's own marks carry.
// Rounds the message opened are joined the same way, through their attempt ids:
// the driver host and the vendor process only know the attempt.
export async function traceOf(root: string, commandId: string, filter: LineFilter = {}) {
  const correlations = new Set<string>([commandId]);
  for await (const line of readLines(root, 'trace', { ...filter, commandId })) {
    if (typeof line.correlationId === 'string') correlations.add(line.correlationId);
  }
  const marks: MarkView[] = [];
  const all = await spans(root, filter);
  for await (const line of readLines(root, 'trace', filter)) {
    if (line.kind !== 'mark') continue;
    if (line.commandId !== commandId && !correlations.has(String(line.correlationId))) continue;
    const at = (line.readings as { at?: number } | undefined)?.at ?? Date.parse(line.time);
    marks.push({ component: String(line.component), segment: String(line.segment), at,
      ...(typeof line.commandId === 'string' && { commandId: line.commandId }),
      ...(typeof line.correlationId === 'string' && { correlationId: line.correlationId }),
      ...(typeof line.attemptId === 'string' && { attemptId: line.attemptId }) });
  }
  const attempts = new Set(marks.flatMap(mark => mark.attemptId ? [mark.attemptId] : []));
  const segments = all.filter(span => span.commandId === commandId || (span.correlationId && correlations.has(span.correlationId)) ||
    (span.attemptId && attempts.has(span.attemptId)));
  const opLines = [] as Line[];
  for await (const line of readLines(root, 'ops', filter)) {
    if (line.commandId === commandId || (typeof line.attemptId === 'string' && attempts.has(line.attemptId))) opLines.push(line);
  }
  const first = Math.min(segments[0]?.startAt ?? Infinity, ...marks.map(mark => mark.at));
  marks.sort((a, b) => a.at - b.at);
  return {
    commandId,
    segments: segments.map(span => ({ ...span, offsetMs: Number.isFinite(first) ? span.startAt - first : 0 })),
    marks: marks.map(mark => ({ ...mark, offsetMs: Number.isFinite(first) ? mark.at - first : 0 })),
    open: segments.filter(span => span.endAt === undefined).map(span => span.component + '/' + span.segment),
    lines: opLines.sort((a, b) => a.time.localeCompare(b.time)),
  };
}

export async function slowest(root: string, filter: LineFilter & { limit?: number } = {}) {
  const limit = filter.limit ?? 10;
  const ops: Line[] = [];
  for await (const line of readLines(root, 'ops', { ...filter, kind: 'op' })) {
    if (typeof line.durationMs !== 'number') continue;
    ops.push(line);
    if (ops.length > limit * 8) { ops.sort((a, b) => (b.durationMs as number) - (a.durationMs as number)); ops.length = limit; }
  }
  ops.sort((a, b) => (b.durationMs as number) - (a.durationMs as number));
  return ops.slice(0, limit);
}

// Segments with a start and no end, older than the grace period: where a request went missing.
export async function lost(root: string, filter: LineFilter & { limit?: number; graceMs?: number; now?: number } = {}) {
  const now = filter.now ?? Date.now();
  const grace = filter.graceMs ?? 60_000;
  return (await spans(root, filter)).filter(span => span.endAt === undefined && now - span.startAt > grace)
    .sort((a, b) => a.startAt - b.startAt).slice(-(filter.limit ?? 20));
}

export async function metrics(root: string, filter: LineFilter & { raw?: boolean } = {}) {
  const samples: Line[] = [];
  const summaries: Line[] = [];
  const methods = new Map<string, { count: number; failed: number; durations: number[] }>();
  for await (const line of readLines(root, 'metrics', filter, filter.raw ?? true)) {
    if (line.kind === 'sample') samples.push(line);
    else if (line.kind === 'summary') summaries.push(line);
    else if (line.kind === 'method' && typeof line.method === 'string') {
      const readings = line.readings as Record<string, number>;
      const entry = methods.get(line.method) ?? { count: 0, failed: 0, durations: [] };
      entry.count += readings.count ?? 0; entry.failed += readings.failed ?? 0;
      for (const key of ['p50Ms', 'p95Ms', 'maxMs']) if (typeof readings[key] === 'number') entry.durations.push(readings[key]!);
      methods.set(line.method, entry);
    }
  }
  const current = new Map<string, Line>();
  for (const sample of samples) current.set(String(sample.component) + '/' + String(sample.pid), sample);
  // Live per-method numbers also come straight from the op log, which holds every command and slow read.
  const fromOps = new Map<string, { count: number; failed: number; durations: number[] }>();
  for await (const line of readLines(root, 'ops', { ...filter, kind: 'op' })) {
    if (typeof line.method !== 'string' || typeof line.durationMs !== 'number') continue;
    const entry = fromOps.get(line.method) ?? { count: 0, failed: 0, durations: [] };
    const weight = typeof (line.readings as { sampled?: number } | undefined)?.sampled === 'number' ? (line.readings as { sampled: number }).sampled : 1;
    entry.count += weight;
    if (/^[A-Z][A-Z_]+$/.test(String(line.result))) entry.failed++;
    entry.durations.push(line.durationMs);
    fromOps.set(line.method, entry);
  }
  return {
    current: [...current.values()],
    trend: summaries,
    methods: [...fromOps].map(([method, stats]) => ({ method, ...methodSummary(stats) })).sort((a, b) => b.p95Ms - a.p95Ms),
  };
}

// Output from every query passes the same allowlist again before it is shown.
export function present(line: Record<string, unknown>) {
  const { time, build, component, pid, launchId, ...rest } = line;
  return { time, ...(typeof build === 'string' && { build }), ...(typeof component === 'string' && { component }),
    ...(typeof pid === 'number' && { pid }), ...(typeof launchId === 'string' && { launchId }), ...cleanFields(rest) };
}
