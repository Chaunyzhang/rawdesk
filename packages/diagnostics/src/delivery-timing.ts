import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { controlClockMs } from './control-timing.js';

// An existing instance-local file opts in. Removing it stops every writer, including resident trees.
export function deliveryTiming(root: string) {
  const file = join(root, 'logs', 'delivery-timing.jsonl');
  if (!existsSync(file)) return;
  return (companyId: string, messageIds: readonly string[], stage: string, atMs = controlClockMs(), attemptId?: string) => {
    try {
      const lines = messageIds.map(id => {
        const correlationId = createHash('sha256').update(JSON.stringify([companyId, id])).digest('hex');
        return JSON.stringify({ correlationId, stage, atMs, attemptId }) + '\n';
      });
      if (!lines.length) return;
      const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND);
      try { writeSync(fd, lines.join('')); } finally { closeSync(fd); }
    } catch { /* Diagnostics cannot change delivery or recreate a disabled log. */ }
  };
}
