import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const PERF_3G_DIR = join(REPO_ROOT, 'scripts/performance/3g');

function runNodeScript(scriptName: string, args: string[], timeoutMs = 25_000) {
  return spawnSync(process.execPath, [join(PERF_3G_DIR, scriptName), ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
}

describe('fast-seeding vs real-write database equivalence', () => {
  it('runs deterministic 25-message / 5-role real-vs-fast equivalence check in an isolated temp workspace', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'rd-slice-3g-eq-'));
    const outPath = join(workDir, 'eq.json');
    try {
      const res = runNodeScript('verify-equivalence.mjs', ['--work-dir', workDir, '--output', outPath]);
      expect(res.status, res.stderr || res.stdout).toBe(0);
      const eq = JSON.parse(readFileSync(outPath, 'utf8'));
      expect(eq.allExact).toBe(true);
      expect(eq.mismatchCount).toBe(0);
      expect(eq.messageCount).toBe(25);
      expect(eq.rolesCount).toBe(5);
      expect(eq.realCounts).toEqual(eq.fastCounts);
      expect(eq.realCounts.msgCount).toBe(25);
      expect(eq.realCounts.roleCount).toBe(5);
      expect(Object.keys(eq.tables)).toHaveLength(16);
      expect(eq.tables.memory_message_map).toEqual({ realRows: 25, fastRows: 25 });
      expect(eq.tables['owner-inbox.time'].realRows).toBe(eq.tables['owner-inbox.time'].fastRows);

      expect(readdirSync(workDir)).toEqual(['eq.json']);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 15_000);
});
