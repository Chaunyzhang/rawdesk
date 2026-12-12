import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { controlClockMs } from './control-timing.js';
import { diagnosticsFor } from './log.js';

// Each message is followed through the trace store by a digest of world and message
// id, so the same correlation id appears at every boundary without the id itself.
export const messageCorrelation = (worldId: string, messageId: string) =>
  createHash('sha256').update(JSON.stringify([worldId, messageId])).digest('hex').slice(0, 32);

const traceFor = diagnosticsFor;

type Mark = { worldId: string; messageIds: readonly string[]; stage: string; atMs: number; attemptId: string | undefined };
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
        const lines = batch.flatMap(({ worldId, messageIds, stage, atMs, attemptId }) => messageIds.map(id => {
          const correlationId = createHash('sha256').update(JSON.stringify([worldId, id])).digest('hex');
          return JSON.stringify({ correlationId, stage, atMs, attemptId });
        }));
        if (dropped) lines.push(JSON.stringify({ stage: 'timingDropped', count: dropped }));
        await fd.appendFile(lines.join('\n') + '\n');
      } finally { await fd.close(); }
    } catch { /* Diagnostics cannot change delivery or recreate a disabled log. */ }
  }
  queues.delete(file);
}

// Always on: every mark goes to the trace store, joined by command id when the
// caller has one and by message correlation otherwise. The monotonic experiment
// file stays opt-in by its presence, for the delivery-latency regressions.
export function deliveryTiming(root: string) {
  const trace = traceFor(root);
  const file = join(root, 'logs', 'delivery-timing.jsonl');
  const experiment = existsSync(file);
  return (worldId: string, messageIds: readonly string[], stage: string, atMs = controlClockMs(), attemptId?: string, commandId?: string) => {
    if (!messageIds.length) return;
    // Producers capture the monotonic clock inline; the trace store keeps wall time.
    const wall = Date.now() - Math.max(0, controlClockMs() - atMs);
    for (const id of messageIds) trace.mark(stage, { correlationId: messageCorrelation(worldId, id), commandId, attemptId }, wall);
    if (!experiment) return;
    let queue = queues.get(file);
    if (!queue) {
      const next: Queue = { pending: [], dropped: 0, flushed: Promise.resolve() };
      queues.set(file, next);
      next.flushed = delay(batchWindowMs).then(() => flush(file, next));
      queue = next;
    }
    if (queue.pending.length < maxPendingMarks) {
      queue.pending.push({ worldId, messageIds: [...messageIds], stage, atMs, attemptId });
    } else queue.dropped += messageIds.length;
    return queue.flushed;
  };
}
