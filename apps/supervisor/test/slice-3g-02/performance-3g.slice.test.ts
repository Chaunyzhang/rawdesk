import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

describe('stage-3g performance harness process slice (slice-3g-02)', () => {
  it('runs deterministic 25-message / 5-role real-vs-fast equivalence check in an isolated temp workspace', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'rd-slice-3g-eq-'));
    const outPath = join(workDir, 'eq.json');
    try {
      const res = runNodeScript('verify-equivalence.mjs', ['--work-dir', workDir, '--output', outPath]);
      expect(res.status, res.stderr || res.stdout).toBe(0);
      const eq = JSON.parse(readFileSync(outPath, 'utf8'));
      expect(eq.allExact).toBe(true);
      expect(eq.mismatchCount).toBe(0);
      expect(eq.messages ?? eq.realCounts.msgCount).toBe(25);
      expect(eq.realCounts.roleCount).toBe(5);
      expect(eq.realElapsedMs).toBeGreaterThan(0);
      expect(eq.fastElapsedMs).toBeGreaterThan(0);

      // Only eq.json should remain; internal rd-eq-* temp dir must be cleaned up
      expect(readdirSync(workDir)).toEqual(['eq.json']);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('executes end-to-end seeding, explain plans, per-process sampling, contract checks, and failure guards', async () => {
    const lib = await import(/* @vite-ignore */ pathToFileURL(join(PERF_3G_DIR, 'lib.mjs')).href);
    const workDir = mkdtempSync(join(tmpdir(), 'rd-slice-3g-run-'));
    try {
      const dbDir = join(workDir, 'dbs');
      const outputJson = join(workDir, 'results.json');

      // 1. Run full orchestrator on small tier 25-5 with 1 cold + 3 batches x (1 warmup + 2 hot)
      const benchRes = runNodeScript('run-bench.mjs', [
        '--revision', 'HEAD',
        '--artifact', REPO_ROOT,
        '--work-dir', workDir,
        '--db-dir', dbDir,
        '--output', outputJson,
        '--tier', '25-5',
        '--op', 'wake,subscribe_push_relevant,read_owner_ceo,inbox_list',
        '--batches', '3',
        '--iters', '2',
        '--warmup', '1',
        '--skip-equivalence',
        '--quiet',
      ], 25_000);
      expect(benchRes.status, benchRes.stderr || benchRes.stdout).toBe(0);

      // Assert worker-tmp-* cleanup happened inside workDir
      const workEntries = readdirSync(workDir);
      expect(workEntries.some(e => e.startsWith('worker-tmp-'))).toBe(false);

      const report = JSON.parse(readFileSync(outputJson, 'utf8'));
      expect(report.identity.verifiedBefore).toBe(true);
      expect(report.identity.verifiedAfter).toBe(true);
      expect(report.identity.beforeDigest).toBe(report.identity.afterDigest);
      expect(report.tiersMeta['25-5'].dbBytes).toBeGreaterThan(0);
      expect(report.explain.tiers).toHaveLength(1);
      expect(report.explain.tiers[0].queryCount).toBe(36);

      const wakeRun = report.runs.find((r: any) => r.op === 'wake');
      expect(wakeRun.coldProbe.cold).toBe(true);
      expect(wakeRun.batches).toHaveLength(3);
      expect(Object.keys(wakeRun.subMetrics)).toEqual(
        expect.arrayContaining([
          'tx_conversation_send',
          'tx_recoverWakeWork',
          'tx_execution_prepare',
          'tx_session_issue',
          'tx_driver_consumed',
          'tx_driver_terminal',
        ]),
      );
      expect(wakeRun.writerSegments['conversation.send']).toBeDefined();
      expect(wakeRun.writerSegments['execution.prepare']).toBeDefined();
      expect(wakeRun.queryStats.queryCalls).toBeGreaterThan(0);

      const pushRun = report.runs.find((r: any) => r.op === 'subscribe_push_relevant');
      expect(pushRun.subMetrics.tx_conversation_send).toBeDefined();
      expect(pushRun.writerSegments['conversation.send']).toBeDefined();
      expect(pushRun.queryStats.queryCalls).toBeGreaterThan(0);

      // 2. Standalone explain & worker CLIs work against the seeded DB without writing into repo or forbidden probe dir
      const standaloneExplainJson = join(workDir, 'explain-standalone.json');
      const expRes = runNodeScript('explain.mjs', [
        '--db-dir', dbDir,
        '--tier', '25-5',
        '--output', standaloneExplainJson,
        '--quiet',
      ]);
      expect(expRes.status, expRes.stderr).toBe(0);
      expect(JSON.parse(readFileSync(standaloneExplainJson, 'utf8')).tiers[0].queryCount).toBe(36);

      const workerRes = runNodeScript('bench-worker.mjs', [
        '--repo', REPO_ROOT,
        '--artifact', REPO_ROOT,
        '--db-dir', dbDir,
        '--work-dir', workDir,
        '--tier', '25-5',
        '--op', 'read_group0',
        '--iters', '2',
        '--warmup', '1',
      ]);
      expect(workerRes.status, workerRes.stderr).toBe(0);
      const workerParsed = JSON.parse(workerRes.stdout.trim().split('\n').pop()!);
      expect(workerParsed.timingMs.n).toBe(2);
      expect(workerParsed.queryStats.queryCalls).toBeGreaterThan(0);

      // 2b. Standalone seed-dbs & diag-scaling CLIs work cleanly in isolated dirs and clean up after themselves
      const standaloneDbDir = join(workDir, 'standalone-dbs');
      const seedRes = runNodeScript('seed-dbs.mjs', [
        '--repo', REPO_ROOT,
        '--artifact', REPO_ROOT,
        '--db-dir', standaloneDbDir,
        '--tier', '20-5',
        '--quiet',
      ]);
      expect(seedRes.status, seedRes.stderr).toBe(0);
      const seededMeta = JSON.parse(readFileSync(join(standaloneDbDir, '20-5', 'meta.json'), 'utf8'));
      expect(seededMeta.counts.msgCount).toBe(20);
      expect(seededMeta.dbBytes).toBeGreaterThan(0);

      const diagOut = join(workDir, 'diag.json');
      const diagWork = join(workDir, 'diag-tmp');
      const diagRes = runNodeScript('diag-scaling.mjs', [
        '--repo', REPO_ROOT,
        '--artifact', REPO_ROOT,
        '--db-dir', dbDir,
        '--work-dir', diagWork,
        '--sizes', '20',
        '--ops', 'read_owner_ceo',
        '--iters', '1',
        '--warmup', '0',
        '--output', diagOut,
        '--quiet',
      ]);
      expect(diagRes.status, diagRes.stderr).toBe(0);
      expect(readdirSync(diagWork)).toEqual([]);
      const diagParsed = JSON.parse(readFileSync(diagOut, 'utf8'));
      expect(diagParsed.intermediate).toHaveLength(1);
      expect(diagParsed.advanceMailPositionGapVsLast.length).toBeGreaterThanOrEqual(1);

      // 2c. Forbidden probe directory rejection via CLI
      const forbiddenRes = runNodeScript('run-bench.mjs', [
        '--work-dir', join('/tmp/rawdesk-build/task-plan-s4b', '\u5b9e\u6d4b', 'forbidden'),
        '--tier', '25-5',
        '--op', 'inbox_list',
      ]);
      expect(forbiddenRes.status).not.toBe(0);

      // 3. Deliberate contract regression vs --reference MUST return non-zero exit code & failing verdict
      const tightRefPath = join(workDir, 'tight-reference.json');
      writeFileSync(tightRefPath, JSON.stringify({
        runs: [{
          tier: '25-5',
          op: 'inbox_list',
          timingMs: { p50: 0.01, p95: 0.01 },
          memory: { maxRssMB: 1, peakHeapUsedMB: 1 },
        }],
      }));
      const failOutPath = join(workDir, 'failed-results.json');
      const regRes = runNodeScript('run-bench.mjs', [
        '--revision', 'HEAD',
        '--artifact', REPO_ROOT,
        '--work-dir', workDir,
        '--db-dir', dbDir,
        '--output', failOutPath,
        '--reference', tightRefPath,
        '--tier', '25-5',
        '--op', 'inbox_list',
        '--batches', '1',
        '--iters', '2',
        '--warmup', '1',
        '--skip-cold',
        '--skip-seed',
        '--skip-equivalence',
        '--skip-explain',
        '--quiet',
      ]);
      expect(regRes.status).toBe(1);
      const regReport = JSON.parse(readFileSync(failOutPath, 'utf8'));
      expect(regReport.verdict.passed).toBe(false);
      expect(regReport.verdict.failures.join('\n')).toMatch(/25-5::inbox_list.*exceeded memory non-regression cap/);

      // 4. Artifact identity mismatch against a tampered build-metadata.json artifact rejects immediately
      const fakeArtifact = join(workDir, 'fake-artifact');
      for (const relPath of Object.values(lib.ENGINE_MODULE_PATHS) as string[]) {
        const dst = join(fakeArtifact, relPath);
        mkdirSync(dirname(dst), { recursive: true });
        writeFileSync(dst, 'export const stub = true;\n');
      }
      writeFileSync(join(fakeArtifact, 'build-metadata.json'), JSON.stringify({ revision: '0000000tampered' }));
      const idRes = runNodeScript('run-bench.mjs', [
        '--revision', '1f5ab8d',
        '--artifact', fakeArtifact,
        '--work-dir', workDir,
        '--output', join(workDir, 'never-written.json'),
        '--tier', '25-5',
        '--op', 'inbox_list',
      ]);
      expect(idRes.status).not.toBe(0);
      expect(existsSync(join(workDir, 'never-written.json'))).toBe(false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 29_000);
});
