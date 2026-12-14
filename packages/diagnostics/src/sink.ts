import { appendFileSync, mkdirSync } from 'node:fs';
import { appendFile, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Component } from './fields.js';
import { retention, type Retention } from './retention.js';

export type Stream = 'ops' | 'trace' | 'metrics';
export type Priority = 'high' | 'low';

export interface SinkOptions {
  root: string;
  stream: Stream;
  component: Component;
  now?: () => number;
  maxQueued?: number;
  // Only shared raw metrics opt in. High priority lines always trigger an immediate drain.
  lowBatchMs?: number;
  maxShardBytes?: number;
  budget?: Retention;
  // Tests replace the asynchronous append to prove a failed or slow disk never
  // reaches the business path.
  append?: (file: string, data: string) => Promise<void>;
}

export const diagnosticsDir = (root: string) => join(root, 'logs');
export const streamDir = (root: string, stream: Stream | 'crash', component?: string) =>
  component ? join(diagnosticsDir(root), stream, component) : join(diagnosticsDir(root), stream);
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type Line = { text: string; priority: Priority; day: string };

// Producers enqueue and return. One asynchronous writer per sink drains the queue
// on libuv's file threads, so a slow or failing disk delays only diagnostics.
export class DiagnosticSink {
  readonly component: Component;
  readonly stream: Stream;
  readonly now: () => number;
  private readonly root: string;
  private readonly maxQueued: number;
  private readonly lowBatchMs: number;
  private batchTimer: NodeJS.Timeout | undefined;
  private readonly maxShardBytes: number;
  private readonly append: (file: string, data: string) => Promise<void>;
  private readonly budget: Retention;
  private queue: Line[] = [];
  private dropped = { high: 0, low: 0, failed: 0 };
  private writing: Promise<void> | undefined;
  private scheduled: NodeJS.Immediate | undefined;
  private shards = new Map<string, { index: number; bytes: number }>();
  private made = new Set<string>();

  constructor(options: SinkOptions) {
    this.root = options.root;
    this.stream = options.stream;
    this.component = options.component;
    this.now = options.now ?? Date.now;
    this.maxQueued = options.maxQueued ?? 4096;
    this.lowBatchMs = options.lowBatchMs ?? 0;
    this.maxShardBytes = options.maxShardBytes ?? 64 * 1024 * 1024;
    this.budget = options.budget ?? retention(options.root, { now: this.now });
    this.append = options.append ?? ((file, data) => appendFile(file, data, { mode: 0o600 }));
  }

  get stats() { return { queued: this.queue.length, ...this.dropped }; }

  write(record: object, priority: Priority = 'high', at = this.now()) {
    if (priority === 'low' && this.budget.dropLow()) { this.dropped.low++; return; }
    const line: Line = { text: JSON.stringify({ time: new Date(at).toISOString(), ...record }) + '\n', priority, day: dayOf(at) };
    if (this.queue.length >= this.maxQueued) {
      if (priority === 'low') { this.dropped.low++; return; }
      const victim = this.queue.findIndex(queued => queued.priority === 'low');
      if (victim < 0) { this.dropped.high++; return; }
      this.queue.splice(victim, 1);
      this.dropped.low++;
    }
    this.queue.push(line);
    if (!this.writing && priority === 'low' && this.lowBatchMs > 0) {
      this.batchTimer ??= setTimeout(() => this.schedule(), this.lowBatchMs).unref();
    } else this.schedule();
  }

  private schedule() {
    if (this.writing) return;
    if (this.batchTimer) { clearTimeout(this.batchTimer); this.batchTimer = undefined; }
    const done = Promise.withResolvers<void>();
    this.writing = done.promise;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      void this.drain().finally(() => { this.writing = undefined; done.resolve(); if (this.queue.length) this.schedule(); });
    }).unref();
  }

  private droppedLine(day: string) {
    const { high, low, failed } = this.dropped;
    if (!high && !low && !failed) return undefined;
    this.dropped = { high: 0, low: 0, failed: 0 };
    return { text: JSON.stringify({ time: new Date(this.now()).toISOString(), kind: 'dropped',
      readings: { high, low, failed } }) + '\n', priority: 'high' as const, day };
  }

  private async drain() {
    while (this.queue.length) {
      const batch = this.queue;
      this.queue = [];
      const note = this.droppedLine(batch[0]!.day);
      if (note) batch.unshift(note);
      const groups = new Map<string, { file: string; text: string; count: number }>();
      for (const line of batch) {
        const file = await this.fileFor(line);
        const group = groups.get(file) ?? { file, text: '', count: 0 };
        group.text += line.text;
        group.count++;
        groups.set(file, group);
      }
      for (const { file, text, count } of groups.values()) {
        try {
          await this.append(file, text);
          this.budget.wrote(Buffer.byteLength(text));
        } catch {
          // The business result already left. Count the loss so the next line says so.
          this.dropped.failed += count;
        }
      }
    }
  }

  private async fileFor(line: Line) {
    const dir = streamDir(this.root, this.stream, this.component);
    if (!this.made.has(dir)) {
      try { await mkdir(dir, { recursive: true, mode: 0o700 }); this.made.add(dir); } catch { /* append reports it */ }
    }
    const key = line.day + (line.priority === 'low' ? '.low' : '');
    let shard = this.shards.get(key);
    if (!shard) {
      shard = { index: 0, bytes: 0 };
      for (;;) {
        const size = (await stat(join(dir, shardName(key, shard.index))).catch(() => undefined))?.size;
        if (size === undefined || size < this.maxShardBytes) { shard.bytes = size ?? 0; break; }
        shard.index++;
      }
      this.shards.set(key, shard);
    }
    const bytes = Buffer.byteLength(line.text);
    if (shard.bytes > 0 && shard.bytes + bytes > this.maxShardBytes) { shard.index++; shard.bytes = 0; }
    shard.bytes += bytes;
    return join(dir, shardName(key, shard.index));
  }

  // Waits for everything enqueued so far. Tests and orderly shutdown use it.
  async flush() {
    while (this.writing || this.queue.length) {
      if (!this.writing) this.schedule();
      // Explicit shutdown may have closed the last port keeping the loop alive.
      this.scheduled?.ref();
      await this.writing;
    }
  }

  // Last chance on process exit: whatever is still queued is written synchronously.
  flushSync() {
    if (this.batchTimer) { clearTimeout(this.batchTimer); this.batchTimer = undefined; }
    const batch = this.queue;
    this.queue = [];
    if (!batch.length) return;
    const dir = streamDir(this.root, this.stream, this.component);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const files = new Map<string, string>();
      for (const line of batch) {
        const key = line.day + (line.priority === 'low' ? '.low' : '');
        const file = join(dir, shardName(key, this.shards.get(key)?.index ?? 0));
        files.set(file, (files.get(file) ?? '') + line.text);
      }
      for (const [file, text] of files) appendFileSync(file, text, { mode: 0o600 });
    } catch { /* exiting anyway */ }
  }
}

export const shardName = (key: string, index: number) => key + (index ? '.' + index : '') + '.jsonl';
