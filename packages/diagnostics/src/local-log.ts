import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ErrorCode } from '@rawdesk/contracts/base';

type Result = 'ready' | 'applied' | 'received' | 'read' | 'nofile-limited' | ErrorCode;
export interface DiagnosticRecord {
  commandId: string;
  result: Result;
  durationMs: number;
}

// Engines sharing an instance can overlap during handoff. Use the on-disk size for rotation.
export function localLog(instanceRoot: string, build: string, component: 'engine' | 'supervisor', launchId: string) {
  const dir = join(instanceRoot, 'logs');
  const file = join(dir, component + '.jsonl');
  let reads = 0;
  return ({ commandId, result, durationMs }: DiagnosticRecord) => {
    if (component === 'engine' && result === 'read' && reads++ % 128 !== 0) return;
    const line = JSON.stringify({ time: new Date().toISOString(), build, component, launchId,
      commandId, result, durationMs: Math.round(durationMs) }) + '\n';
    try {
      const stat = statSync(file, { throwIfNoEntry: false });
      if (!stat) mkdirSync(dir, { recursive: true, mode: 0o700 });
      else if (stat.size + Buffer.byteLength(line) > 1024 * 1024) {
        try { renameSync(file, file + '.1'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      appendFileSync(file, line, { mode: 0o600 });
    } catch {
      // A diagnostic write failure must preserve the business result, including its original error.
    }
  };
}
