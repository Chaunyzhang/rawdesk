import { readFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { cleanFields, type Component } from './fields.js';
import type { Diagnostics, MethodStats } from './log.js';
import { latencySummary } from './control-timing.js';
import { DiagnosticSink, streamDir } from './sink.js';
import { DAY_MS } from './retention.js';

// Raw samples are short-lived, hourly summaries stay for trends. Dimensions are
// host, component and error category only; roles and messages belong to traces.
export const RAW_KEEP_DAYS = 2;
export const SUMMARY_KEEP_DAYS = 90;

export type Gauge = () => number | undefined | Record<string, number | undefined> | Promise<number | undefined | Record<string, number | undefined>>;

export interface MetricsOptions {
  intervalMs?: number;
  gauges?: Record<string, Gauge>;
  // Worker threads share their process's readings and add only their own gauges.
  process?: boolean;
  // An engine writer may hand off just its low priority raw samples.
  samplePort?: MessagePort;
  now?: () => number;
  append?: (file: string, data: string) => Promise<void>;
}

function threadCount() {
  if (process.platform !== 'linux') return undefined;
  try { return Number(/^Threads:\s+(\d+)/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]); } catch { return undefined; }
}

export function processReadings(): Record<string, number> {
  const memory = process.memoryUsage();
  const resources = process.getActiveResourcesInfo();
  const count = (match: (name: string) => boolean) => resources.filter(match).length;
  const readings: Record<string, number> = {
    heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal, externalBytes: memory.external,
    arrayBufferBytes: memory.arrayBuffers, rssBytes: memory.rss,
    handles: resources.length, timers: count(name => name === 'Timeout' || name === 'Immediate'),
    listeners: count(name => /ServerWrap$/.test(name)), sockets: count(name => /^(TCPSocketWrap|PipeWrap|TTYWrap)$/.test(name)),
    fileRequests: count(name => name === 'FSReqCallback' || name === 'FileHandle'),
  };
  const threads = threadCount();
  if (threads !== undefined && Number.isFinite(threads)) readings.threads = threads;
  return readings;
}

export function methodSummary(stats: MethodStats) {
  const ordered = [...stats.durations].sort((a, b) => a - b);
  const at = (q: number) => ordered[Math.min(ordered.length - 1, Math.max(0, Math.ceil(ordered.length * q) - 1))] ?? 0;
  return { count: stats.count, failed: stats.failed, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: ordered.at(-1) ?? 0 };
}

type Hour = { hour: string; readings: Map<string, { min: number; max: number; sum: number; n: number; last: number }>;
  methods: Map<string, { count: number; failed: number; durations: number[] }> };

export interface Metrics {
  sample(): Promise<Record<string, number>>;
  latest(): Record<string, number> | undefined;
  // A reader that needs a number now takes it from the series instead of measuring again.
  stop(): Promise<void>;
}

// Each process samples itself. Raw lines go to <day>.low.jsonl, hourly summaries
// to <day>.jsonl, both under logs/metrics/<component>.
export function startMetrics(diagnostics: Diagnostics, options: MetricsOptions = {}): Metrics {
  const now = options.now ?? Date.now;
  const sink = new DiagnosticSink({ root: diagnostics.root, stream: 'metrics', component: diagnostics.identity.component, now,
    ...(options.append && { append: options.append }) });
  const ownProcess = options.process ?? true;
  const loop = ownProcess ? monitorEventLoopDelay({ resolution: 20 }) : undefined;
  loop?.enable();
  const base = { build: diagnostics.identity.build, component: diagnostics.identity.component, pid: process.pid };
  let latest: Record<string, number> | undefined;
  let hour: Hour | undefined;
  const prune = metricPruner(diagnostics.root, diagnostics.identity.component);
  const controlLatency: number[] = [];

  function summarize(current: Hour) {
    const readings: Record<string, number> = {};
    for (const [name, value] of current.readings) {
      readings[name + '.min'] = value.min; readings[name + '.max'] = value.max;
      readings[name + '.avg'] = Math.round((value.sum / value.n) * 100) / 100; readings[name + '.last'] = value.last;
    }
    sink.write({ ...base, kind: 'summary', hour: current.hour, ...cleanFields({ readings }) }, 'high');
    for (const [method, stats] of current.methods) {
      sink.write({ ...base, kind: 'method', hour: current.hour, ...cleanFields({ method, readings: methodSummary(stats) }) }, 'high');
    }
  }

  const port = options.samplePort;
  let closed = false;
  let pending: { done: ReturnType<typeof Promise.withResolvers<void>>; fallback(): void } | undefined;
  function accepted() { pending?.done.resolve(); pending = undefined; }
  port?.on('message', accepted);
  port?.once('close', () => {
    closed = true;
    pending?.fallback();
    accepted();
  });
  port?.unref();

  async function sample() {
    const at = now();
    const readings: Record<string, number> = ownProcess ? processReadings() : {};
    if (loop) {
      readings.loopDelayP99Ms = Math.round(loop.percentile(99) / 1e4) / 100;
      readings.loopDelayMaxMs = Math.round(loop.max / 1e4) / 100;
      loop.reset();
    }
    for (const [name, gauge] of Object.entries(options.gauges ?? {})) {
      let value: Awaited<ReturnType<Gauge>>;
      try { value = await gauge(); } catch { continue; }
      if (typeof value === 'number') readings[name] = value;
      else if (value) for (const [key, inner] of Object.entries(value)) if (typeof inner === 'number') readings[name + '.' + key] = inner;
    }
    const methods = diagnostics.takeMethodStats();
    const control = [...methods].filter(([method]) => /^occupancy\.(interrupt|stop|pause|resume)|^approval\.|^conversation\.interrupt/.test(method))
      .flatMap(([, stats]) => stats.durations);
    controlLatency.push(...control);
    if (controlLatency.length) {
      const summary = latencySummary(controlLatency.splice(0));
      if (summary.p99Ms !== null) readings.controlP99Ms = summary.p99Ms;
      if (summary.maxMs !== null) readings.controlMaxMs = summary.maxMs;
    }
    const fields = cleanFields({ readings });
    const clean = fields.readings ?? {};
    latest = clean;
    const record = { ...base, kind: 'sample', ...fields };
    // At most one unacknowledged sample per worker. If the receiver falls
    // behind, subsequent samples use the existing bounded local sink.
    if (port && !closed && !pending) {
      pending = { done: Promise.withResolvers<void>(), fallback() {
        sink.write({ ...base, kind: 'sample', ...cleanFields({ readings: clean }) }, 'low', at);
        void prune(at);
      } };
      port.postMessage({ at, record });
    } else {
      sink.write(record, 'low', at);
      void prune(at);
    }
    const label = new Date(at).toISOString().slice(0, 13);
    if (hour && hour.hour !== label) { summarize(hour); hour = undefined; }
    hour ??= { hour: label, readings: new Map(), methods: new Map() };
    for (const [name, value] of Object.entries(clean)) {
      const entry = hour.readings.get(name) ?? { min: value, max: value, sum: 0, n: 0, last: value };
      entry.min = Math.min(entry.min, value); entry.max = Math.max(entry.max, value);
      entry.sum += value; entry.n++; entry.last = value;
      hour.readings.set(name, entry);
    }
    for (const [method, stats] of methods) {
      const entry = hour.methods.get(method) ?? { count: 0, failed: 0, durations: [] };
      entry.count += stats.count; entry.failed += stats.failed;
      if (entry.durations.length < 8192) entry.durations.push(...stats.durations.slice(0, 8192 - entry.durations.length));
      hour.methods.set(method, entry);
    }
    return clean;
  }

  const timer = setInterval(() => { void sample().catch(() => {}); }, options.intervalMs ?? 15_000);
  timer.unref();
  const onExit = () => { if (hour) { summarize(hour); hour = undefined; } sink.flushSync(); };
  process.once('exit', onExit);
  return {
    sample,
    latest: () => latest,
    async stop() {
      clearInterval(timer);
      loop?.disable();
      process.off('exit', onExit);
      if (hour) { summarize(hour); hour = undefined; }
      if (pending) {
        port?.ref();
        await pending.done.promise;
      }
      port?.close();
      await sink.flush();
    },
  };
}

function metricPruner(root: string, component: Component) {
  let lastPrune = -Infinity;
  return async function pruneMetrics(at: number) {
    if (at - lastPrune <= DAY_MS) return;
    lastPrune = at;
    const dir = streamDir(root, 'metrics', component);
    const rawCut = new Date(at - RAW_KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);
    const summaryCut = new Date(at - SUMMARY_KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const day = name.slice(0, 10);
      if ((name.includes('.low') && day < rawCut) || day < summaryCut) await rm(join(dir, name), { force: true }).catch(() => {});
    }
  };
}

// A dedicated port keeps raw metrics out of the command queue. Workers wait for
// admission only during orderly shutdown. The engine drains after workers stop.
export function metricSampleWriter(root: string, component: Component,
  options: Pick<MetricsOptions, 'append' | 'now'> = {}) {
  const sink = new DiagnosticSink({ root, component, stream: 'metrics', lowBatchMs: 100, ...options });
  const prune = metricPruner(root, component);
  const ports = new Set<MessagePort>();
  const onExit = () => sink.flushSync();
  process.once('exit', onExit);
  return {
    workerPort() {
      const { port1, port2 } = new MessageChannel();
      ports.add(port1);
      port1.once('close', () => ports.delete(port1));
      port1.on('message', ({ at, record }: { at: number; record: object }) => {
        sink.write(record, 'low', at);
        port1.postMessage(null);
        void prune(at);
      });
      port1.unref();
      return port2;
    },
    async close() {
      for (const port of ports) port.close();
      await sink.flush();
      process.off('exit', onExit);
    },
  };
}
