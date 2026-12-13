import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';
import {
  categoryOf, cleanFields, errorFields, type Component, type FaultCategory, type LogFields, type LooseFields,
} from './fields.js';
import { DiagnosticSink, type Priority } from './sink.js';
import { retention, type Retention } from './retention.js';

export const SLOW_READ_MS = 200;
const querySegments = new Set(['desktop.query', 'supervisor.query', 'engine.query']);
const readSuccess = (result: string) => result === 'read' || result === 'ok' || result === 'OK';

// A local, expiring opt-in shared by processes of this instance. Do not poll
// while idle, touch the filesystem for every RPC, or wait on the request path.
function queryTracing(root: string) {
  let nextCheck = 0;
  let until = 0;
  let pending = false;
  const marker = join(root, 'logs', 'trace-queries');
  return () => {
    const t = Date.now();
    if (t >= nextCheck && !pending) {
      nextCheck = t + 5000;
      pending = true;
      void lstat(marker).then(file => {
        // File timestamps can have sub-millisecond precision, Date.now() cannot.
        const modified = Math.floor(file.mtimeMs);
        until = file.isFile() && file.size === 0 && modified <= Date.now()
          ? modified + 600_000 : 0;
      }, () => { until = 0; }).finally(() => { pending = false; });
    }
    return until > t && until <= t + 600_000;
  };
}

export interface Identity { component: Component; build: string; launchId: string }

export interface OpFields {
  method: string;
  toolName?: string | undefined;
  pluginId?: string | undefined;
  roleId?: string | undefined;
  commandId?: string | undefined;
  kind: 'command' | 'query' | 'subscription' | 'internal';
  result: string;
  durationMs: number;
  segment?: string;
  correlationId?: string | undefined;
  callId?: string | undefined;
  attemptId?: string | undefined;
}

export interface FaultContext {
  code?: string;
  category?: FaultCategory;
  at?: string;
  commandId?: string | undefined;
  correlationId?: string | undefined;
  callId?: string | undefined;
  attemptId?: string | undefined;
  method?: string;
  segment?: string;
}

export interface SpanIds { commandId?: string | undefined; correlationId?: string | undefined; callId?: string | undefined; attemptId?: string | undefined }

export interface Span { readonly spanId: string; end(result?: string, extra?: { code?: string; at?: number }): number }

export interface MethodStats { count: number; failed: number; durations: number[] }

export interface Diagnostics {
  readonly identity: Identity;
  readonly root: string;
  op(fields: OpFields): void;
  fault(error: unknown, context?: FaultContext): void;
  note(fields: LooseFields & { kind: LogFields['kind'] }, priority?: Priority): void;
  span(segment: string, ids: SpanIds, startedAt?: number): Span;
  // A single point on a path, for boundaries that only see one side (a message
  // received, a frame written). Joined to spans by command or correlation id.
  mark(segment: string, ids: SpanIds, at?: number): void;
  // Counts a duration toward the per-method distribution without writing a line.
  observe(method: string, durationMs: number, failed?: boolean): void;
  // Per-method durations since the last metrics sample; the sampler drains it.
  takeMethodStats(): Map<string, MethodStats>;
  flush(): Promise<void>;
  flushSync(): void;
  readonly retention: Retention;
}

export interface DiagnosticsOptions extends Identity {
  root: string;
  now?: () => number;
  maxQueued?: number;
  maxShardBytes?: number;
  retention?: Retention;
  append?: (file: string, data: string) => Promise<void>;
  console?: boolean;
  traceQueries?: boolean;
}

export function createDiagnostics(options: DiagnosticsOptions): Diagnostics {
  const { root, component, build, launchId } = options;
  const now = options.now ?? Date.now;
  const budget = options.retention ?? retention(root, { now });
  const sinkOf = (stream: 'ops' | 'trace') => new DiagnosticSink({ now, root, component, budget, stream,
    ...(options.maxQueued !== undefined && { maxQueued: options.maxQueued }),
    ...(options.maxShardBytes !== undefined && { maxShardBytes: options.maxShardBytes }),
    ...(options.append && { append: options.append }) });
  const ops = sinkOf('ops');
  const trace = sinkOf('trace');
  const base = { build: safeBuild(build), component, launchId: cleanFields({ callId: launchId }).callId, pid: process.pid };
  const mirror = options.console ?? process.env.RAWDESK_LOG_CONSOLE === '1';
  const tracing = queryTracing(root);
  const detailed = () => options.traceQueries ?? tracing();
  let stats = new Map<string, MethodStats>();

  function line(sink: DiagnosticSink, fields: LooseFields, priority: Priority) {
    const record = { ...base, ...cleanFields(fields) };
    sink.write(record, priority);
    if (mirror) process.stderr.write(JSON.stringify(record) + '\n');
  }

  function observe(method: string, durationMs: number, failed: boolean) {
    const entry = stats.get(method) ?? { count: 0, failed: 0, durations: [] };
    entry.count++;
    if (failed) entry.failed++;
    if (entry.durations.length < 4096) entry.durations.push(durationMs);
    stats.set(method, entry);
  }

  return {
    identity: { component, build, launchId },
    root,
    retention: budget,
    op({ method, commandId, kind, result, durationMs, segment, correlationId, callId, attemptId, toolName, pluginId, roleId }) {
      const failed = /^[A-Z][A-Z_]+$/.test(result) && !['OK'].includes(result);
      observe(method, durationMs, failed);
      // Do not persist routine successful reads. Count them in metrics above.
      const routine = kind === 'query' && readSuccess(result) && durationMs >= 0 &&
        durationMs < SLOW_READ_MS && !toolName && !attemptId && !callId && !roleId;
      if (routine && !detailed()) return;
      line(ops, { kind: 'op', method, commandId, correlationId, callId, attemptId, toolName, pluginId, roleId,
        result, durationMs, segment, type: kind }, routine ? 'low' : 'high');
    },
    fault(error, context = {}) {
      const fromError = errorFields(error);
      const code = context.code ?? fromError.code;
      line(ops, { kind: 'fault', code, category: categoryOf(code, context.category), at: context.at ?? fromError.at,
        commandId: context.commandId, correlationId: context.correlationId, callId: context.callId, attemptId: context.attemptId, method: context.method,
        segment: context.segment, stack: fromError.stack }, 'high');
    },
    note(fields, priority = 'high') { line(ops, fields, priority); },
    span(segment, ids, startedAt = now()) {
      const spanId = randomBytes(6).toString('hex');
      const defer = querySegments.has(segment) && !ids.attemptId && !ids.callId && !detailed();
      let opened = false;
      const open = () => {
        if (opened) return;
        opened = true;
        line(trace, { kind: 'span', segment, ...ids, result: 'started', spanId, readings: { startAt: startedAt } }, 'high');
      };
      // Long or hung reads remain visible before completion. Commands, mail,
      // subscriptions and execution spans always record their start immediately.
      const timeout = defer ? setTimeout(open, SLOW_READ_MS).unref() : undefined;
      if (!defer) open();
      let ended = false;
      return {
        spanId,
        end(result = 'ok', extra = {}) {
          const endAt = extra.at ?? now();
          if (ended) return endAt - startedAt;
          ended = true;
          if (timeout) clearTimeout(timeout);
          if (!opened && !extra.code && readSuccess(result) &&
              endAt >= startedAt && endAt - startedAt < SLOW_READ_MS) return endAt - startedAt;
          open();
          line(trace, { kind: 'span', segment, ...ids, result, code: extra.code, spanId,
            durationMs: endAt - startedAt, readings: { startAt: startedAt, endAt } }, 'high');
          return endAt - startedAt;
        },
      };
    },
    mark(segment, ids, at = now()) {
      line(trace, { kind: 'mark', segment, ...ids, readings: { at } }, 'high');
    },
    observe(method, durationMs, failed = false) { observe(method, durationMs, failed); },
    takeMethodStats() { const taken = stats; stats = new Map(); return taken; },
    async flush() { await Promise.all([ops.flush(), trace.flush()]); },
    flushSync() { ops.flushSync(); trace.flushSync(); },
  };
}

// A version directory is <commit>-<artifact digest>; a short prefix of each is enough to tell builds apart.
// Both must be shortened: a full 40-hex commit looks like a secret and would blank the whole build.
const safeBuild = (build: string) => cleanFields({ result: build
  .replace(/^([0-9a-f]{12})[0-9a-f]{28,}(?=-|$)/, '$1')
  .replace(/-([0-9a-f]{12})[0-9a-f]{28,}$/, '-$1') }).result ?? 'unknown';

// Code deep inside a process reports faults without threading a logger through
// every call. Entry points install the process instance once.
let installed: Diagnostics | undefined;
export function installDiagnostics(diagnostics: Diagnostics) {
  installed = diagnostics;
  process.once('exit', () => diagnostics.flushSync());
  return diagnostics;
}
export const processDiagnostics = () => installed;
export function resetDiagnosticsForTest() { installed = undefined; perRoot.clear(); }

// Worker threads and helpers that only know the instance root share one sink per
// root, named after the process's own identity when it has one.
const perRoot = new Map<string, Diagnostics>();
export function diagnosticsFor(root: string) {
  if (installed?.root === root) return installed;
  let diagnostics = perRoot.get(root);
  if (!diagnostics) {
    diagnostics = createDiagnostics({ root, component: installed?.identity.component ?? 'engine', build: installed?.identity.build ?? 'unknown',
      launchId: (installed?.identity.launchId ?? 'thread') + '.' + threadId });
    perRoot.set(root, diagnostics);
    process.once('exit', () => diagnostics!.flushSync());
  }
  return diagnostics;
}

// Replaces console.error at fault sites. Without an installed sink (unit tests,
// bare scripts) the same whitelisted line goes to stderr so nothing is lost.
export function fault(error: unknown, context: FaultContext = {}) {
  if (installed) { installed.fault(error, context); return; }
  const fromError = errorFields(error);
  const code = context.code ?? fromError.code;
  process.stderr.write(JSON.stringify(cleanFields({ kind: 'fault', code, category: categoryOf(code, context.category),
    at: context.at ?? fromError.at, commandId: context.commandId, callId: context.callId, attemptId: context.attemptId,
    method: context.method, segment: context.segment })) + '\n');
}

export function note(fields: LooseFields & { kind: LogFields['kind'] }, priority: Priority = 'high') {
  if (installed) installed.note(fields, priority);
}

export function span(segment: string, ids: SpanIds, startedAt?: number): Span {
  if (installed) return installed.span(segment, ids, startedAt);
  return { spanId: '', end: () => 0 };
}
