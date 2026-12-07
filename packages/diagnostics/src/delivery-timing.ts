import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { controlClockMs } from './control-timing.js';

type Mark = { companyId: string; messageIds: readonly string[]; stage: string; atMs: number; attemptId: string | undefined };
type Queue = { pending: Mark[]; dropped: number; flushed: Promise<void> };
const queues = new Map<string, Queue>();
const maxPendingMarks = 1024;
// Coalesce the handshake and permit replies as well as marks from the same turn.
const batchWindowMs = 100;

async function flush(file: string, queue: Queue) {
  while (queue.pending.length || queue.dropped) {
    const batch = queue.pending;
    const dropped = queue.dropped;
    queue.pending = [];
    queue.dropped = 0;
    try {
      const fd = await open(file, constants.O_WRONLY | constants.O_APPEND);
      try {
        const lines = batch.flatMap(({ companyId, messageIds, stage, atMs, attemptId }) => messageIds.map(id => {
          const correlationId = createHash('sha256').update(JSON.stringify([companyId, id])).digest('hex');
          return JSON.stringify({ correlationId, stage, atMs, attemptId });
        }));
        if (dropped) lines.push(JSON.stringify({ stage: 'timingDropped', count: dropped }));
        await fd.appendFile(lines.join('\n') + '\n');
      } finally { await fd.close(); }
    } catch { /* Diagnostics cannot change delivery or recreate a disabled log. */ }
  }
  queues.delete(file);
}

// File presence opts in. Each producer captures the clock inline. One asynchronous
// appender per file and isolate coalesces marks while the business path continues.
export function deliveryTiming(root: string) {
  const file = join(root, 'logs', 'delivery-timing.jsonl');
  if (!existsSync(file)) return;
  return (companyId: string, messageIds: readonly string[], stage: string, atMs = controlClockMs(), attemptId?: string) => {
    if (!messageIds.length) return;
    let queue = queues.get(file);
    if (!queue) {
      const next: Queue = { pending: [], dropped: 0, flushed: Promise.resolve() };
      queues.set(file, next);
      next.flushed = delay(batchWindowMs).then(() => flush(file, next));
      queue = next;
    }
    if (queue.pending.length < maxPendingMarks) {
      queue.pending.push({ companyId, messageIds: [...messageIds], stage, atMs, attemptId });
    } else queue.dropped += messageIds.length;
    return queue.flushed;
  };
}
