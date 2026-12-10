import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const PERF_3G_DIR = join(REPO_ROOT, 'scripts/performance/3g');

async function importRunBench() {
  return import(/* @vite-ignore */ pathToFileURL(join(PERF_3G_DIR, 'run-bench.mjs')).href);
}

describe('stage-3g interleaved scheduling & load cooldown wait (task-perf4)', () => {
  function prepareMinimalTierDbMeta(dbDir: string, tiers: string[]) {
    for (const t of tiers) {
      const roleCount = Number(t.split('-')[1] ?? 5);
      const tDir = join(dbDir, t);
      mkdirSync(tDir, { recursive: true });
      writeFileSync(join(tDir, 'meta.json'), JSON.stringify({
        name: t,
        messageCount: 1000,
        rolesCount: roleCount,
        finalWatermark: 100,
        counts: { msgCount: 1000, roleCount },
        dbBytes: 4096,
        walBytes: 0,
      }));
    }
  }

  function makeMockWorkerOutput({ tier, op, p50 = 2.0, rowsReturned = 100, queryCalls = 10, fullScanTables = [], load1m = 0.5 }: any) {
    return {
      tier,
      op,
      cold: false,
      warmup: 0,
      iters: 2,
      counts: { msgCount: 1000, roleCount: Number(tier.split('-')[1] ?? 5) },
      dbBytes: 4096,
      walBytes: 0,
      finalWatermark: 100,
      timingMs: { n: 2, min: p50, p50, p95: p50, p99: p50, max: p50, mean: p50 },
      timingMsRaw: { n: 2, min: p50, p50, p95: p50, p99: p50, max: p50, mean: p50 },
      rawTimingsMs: [p50, p50],
      rawTimingsMsRaw: [p50, p50],
      queryStats: {
        queryCalls,
        rowsReturned,
        rowsModified: 0,
        fullScanTables,
        fullIndexScanTables: [],
        fullIndexScanQueryCount: 0,
        hasFullIndexScan: false,
        estimatedFullScanRowsVisited: 0,
        queries: [{
          sqlPreview: 'SELECT 1 FROM current_rows WHERE domain=? AND id=?',
          calls: queryCalls,
          rowsReturned,
          rowsModified: 0,
          totalTimeMs: 0.2,
          hasFullTableScan: fullScanTables.length > 0,
          fullTableScans: fullScanTables.map((t: string) => ({ table: t, detail: `SCAN ${t}` })),
          hasFullIndexScan: false,
          fullIndexScans: [],
          planDetails: fullScanTables.length ? fullScanTables.map((t: string) => `SCAN ${t}`) : ['SEARCH current_rows USING PRIMARY KEY'],
        }],
      },
      load: { before: { loadavg: [load1m, load1m, load1m] }, after: { loadavg: [load1m, load1m, load1m] } },
      resultSummary: { entries: 100 },
      memory: { maxRssMB: 100, maxRssMBRaw: 100, peakSampledRssMB: 100, peakHeapUsedMB: 25, peakHeapUsedMBRaw: 25 },
    };
  }

  it('interleaves candidate and reference per batch across 1k role tiers without 100k pairing', async () => {
    const { runBench } = await importRunBench();
    const tmp = mkdtempSync(join(tmpdir(), 'perf4-interleave-'));
    try {
      const dbDir = join(tmp, 'dbs');
      prepareMinimalTierDbMeta(dbDir, ['1k-5', '1k-50']);
      const sequence: string[] = [];

      const report = await runBench({
        repoRoot: REPO_ROOT,
        artifactRoot: REPO_ROOT,
        dbDir,
        workDir: tmp,
        tiers: ['1k-5', '1k-50'],
        ops: ['read_owner_ceo'],
        batches: 2,
        iters: 2,
        warmup: 0,
        skipCold: true,
        skipSeed: true,
        skipEquivalence: true,
        skipExplain: true,
        allowMissingExplain: true,
        verbose: false,
        cpuCount: 10,
        loadSampler: () => ({ loadavg: [1.0, 1.0, 1.0], uptimeText: 'load=1.00' }),
        workerRunner: ({ tier, op }: any) => {
          const batchIdx = sequence.filter(s => s.startsWith(`${tier}:candidate:`)).length;
          sequence.push(`${tier}:candidate:b${batchIdx}`);
          return makeMockWorkerOutput({ tier, op, load1m: 1.0 });
        },
        referenceWorkerRunner: ({ tier, op }: any) => {
          const batchIdx = sequence.filter(s => s.startsWith(`${tier}:reference:`)).length;
          sequence.push(`${tier}:reference:b${batchIdx}`);
          return makeMockWorkerOutput({ tier, op, load1m: 1.0 });
        },
      });

      expect(sequence).toEqual([
        '1k-5:candidate:b0',
        '1k-5:reference:b0',
        '1k-5:candidate:b1',
        '1k-5:reference:b1',
        '1k-50:candidate:b0',
        '1k-50:reference:b0',
        '1k-50:candidate:b1',
        '1k-50:reference:b1',
      ]);
      expect(report.protocol.interleavedReference).toBe(true);
      expect(report.protocol.loadLimit1m).toBe(3);
      expect(report.verdict.passed).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('waits for 1m load to drop below limit before rerunning invalidated batches and marks 机器忙 if wait budget or retries exhaust', async () => {
    const { runBench } = await importRunBench();
    const tmp = mkdtempSync(join(tmpdir(), 'perf4-load-retry-'));
    try {
      const dbDir = join(tmp, 'dbs');
      prepareMinimalTierDbMeta(dbDir, ['1k-5']);

      // Case 1: attempt 0 exceeds (3.5 > 3.0), waits through 2 over-limit cooldown polls, recovers on 3rd (2.4 <= 3.0), retries & passes
      let attemptCalls = 0;
      const waitCalls: number[] = [];
      let cooldownPolls = 0;
      const retryReport = await runBench({
        repoRoot: REPO_ROOT,
        artifactRoot: REPO_ROOT,
        dbDir,
        workDir: tmp,
        tiers: ['1k-5'],
        ops: ['read_owner_ceo'],
        batches: 1,
        iters: 1,
        warmup: 0,
        skipCold: true,
        skipSeed: true,
        skipEquivalence: true,
        skipExplain: true,
        allowMissingExplain: true,
        verbose: false,
        cpuCount: 10, // limit = 3.0
        loadPollIntervalMs: 100,
        maxLoadWaitMs: 500,
        loadWaiter: ({ waitMs }: any) => {
          waitCalls.push(waitMs);
        },
        loadSampler: ({ phase, attempt }: any) => {
          if (phase === 'after' && attempt === 0) return { loadavg: [3.5, 1.0, 1.0] };
          if (phase === 'cooldown') {
            cooldownPolls += 1;
            if (cooldownPolls < 3) return { loadavg: [3.3, 1.0, 1.0] };
            return { loadavg: [2.4, 1.0, 1.0] };
          }
          return { loadavg: [1.2, 1.0, 1.0] };
        },
        workerRunner: ({ tier, op }: any) => {
          attemptCalls += 1;
          return makeMockWorkerOutput({
            tier,
            op,
            p50: attemptCalls === 1 ? 999 : 2.5,
            load1m: 1.2,
          });
        },
      });

      expect(attemptCalls).toBe(2);
      expect(waitCalls).toEqual([100, 100, 100]);
      const retryRun = retryReport.runs[0];
      expect(retryRun.loadRetries).toBe(1);
      expect(retryRun.machineBusy).toBe(false);
      expect(retryRun.timingMs.p50).toBe(2.5);
      expect(retryReport.batchSchedule[0].waitMs).toBe(300);
      expect(retryReport.batchSchedule[0].waitPolls).toBe(3);

      // Case 2: cooldown wait cap exhausted -> marks 机器忙 immediately with ms discarded, clean work PASSES
      let busyWaitCalls = 0;
      let busyCallsClean = 0;
      const busyCleanReport = await runBench({
        repoRoot: REPO_ROOT,
        artifactRoot: REPO_ROOT,
        dbDir,
        workDir: tmp,
        tiers: ['1k-5'],
        ops: ['read_owner_ceo'],
        batches: 1,
        iters: 1,
        warmup: 0,
        skipCold: true,
        skipSeed: true,
        skipEquivalence: true,
        skipExplain: true,
        allowMissingExplain: true,
        verbose: false,
        cpuCount: 10,
        loadPollIntervalMs: 100,
        maxLoadWaitMs: 250,
        loadWaiter: () => {
          busyWaitCalls += 1;
        },
        loadSampler: () => ({ loadavg: [4.2, 4.0, 3.8] }),
        workerRunner: ({ tier, op }: any) => {
          busyCallsClean += 1;
          return makeMockWorkerOutput({ tier, op, p50: 888, load1m: 4.2 });
        },
      });

      expect(busyCallsClean).toBe(1);
      expect(busyWaitCalls).toBe(3); // 100 + 100 + 50 = 250ms total wait budget exhausted
      const busyRun = busyCleanReport.runs[0];
      expect(busyRun.machineBusy).toBe(true);
      expect(busyRun.machineBusyLabel).toBe('机器忙');
      expect(busyRun.timingDiscarded).toBe(true);
      expect(busyRun.timingValid).toBe(false);
      expect(busyRun.timingMs).toBeNull();
      expect(busyCleanReport.batchSchedule[0].loadWaitExhausted).toBe(true);
      expect(busyCleanReport.batchSchedule[0].waitMs).toBe(250);
      expect(busyCleanReport.verdict.passed).toBe(true);
      expect(busyCleanReport.verdict.warnings.join('\n')).toMatch(/机器忙/);

      // Case 3: retry attempts exhaust after cooldown recovers, AND query scans growing table -> MUST FAIL despite machineBusy
      let busyCallsTainted = 0;
      const busyFailReport = await runBench({
        repoRoot: REPO_ROOT,
        artifactRoot: REPO_ROOT,
        dbDir,
        workDir: tmp,
        tiers: ['1k-5'],
        ops: ['read_owner_ceo'],
        batches: 1,
        iters: 1,
        warmup: 0,
        skipCold: true,
        skipSeed: true,
        skipEquivalence: true,
        skipExplain: true,
        allowMissingExplain: true,
        verbose: false,
        cpuCount: 10,
        loadPollIntervalMs: 50,
        maxLoadWaitMs: 500,
        loadWaiter: () => {},
        loadSampler: ({ phase }: any) => (
          phase === 'cooldown' ? { loadavg: [1.5, 1.5, 1.5] } : { loadavg: [4.5, 4.0, 3.8] }
        ),
        workerRunner: ({ tier, op }: any) => {
          busyCallsTainted += 1;
          return makeMockWorkerOutput({ tier, op, p50: 888, fullScanTables: ['current_rows'], load1m: 4.5 });
        },
      });

      expect(busyCallsTainted).toBe(3);
      expect(busyFailReport.runs[0].machineBusy).toBe(true);
      expect(busyFailReport.verdict.passed).toBe(false);
      expect(busyFailReport.verdict.failures.join('\n')).toMatch(/current_rows/);

      // Case 4: shared run-wide maxLoadWaitMs cap across multiple batches stops further waiting once exhausted
      let multiWaitCalls = 0;
      const sharedCapReport = await runBench({
        repoRoot: REPO_ROOT,
        artifactRoot: REPO_ROOT,
        dbDir,
        workDir: tmp,
        tiers: ['1k-5'],
        ops: ['read_owner_ceo'],
        batches: 2,
        iters: 1,
        warmup: 0,
        skipCold: true,
        skipSeed: true,
        skipEquivalence: true,
        skipExplain: true,
        allowMissingExplain: true,
        verbose: false,
        cpuCount: 10,
        loadPollIntervalMs: 100,
        maxLoadWaitMs: 150,
        loadWaiter: () => {
          multiWaitCalls += 1;
        },
        loadSampler: () => ({ loadavg: [4.2, 4.0, 3.8] }),
        workerRunner: ({ tier, op }: any) => makeMockWorkerOutput({ tier, op, p50: 888, load1m: 4.2 }),
      });

      expect(multiWaitCalls).toBe(2); // batch 0 waits 100 + 50 = 150ms, exhausting cap; batch 1 does 0 waits
      expect(sharedCapReport.protocol.totalLoadWaitMs).toBe(150);
      expect(sharedCapReport.batchSchedule[0].loadWaitExhausted).toBe(true);
      expect(sharedCapReport.batchSchedule[1].loadWaitExhausted).toBe(true);
      expect(sharedCapReport.runs[0].machineBusy).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
