import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const PERF_3G_DIR = join(REPO_ROOT, 'scripts/performance/3g');

async function importModule(name: string) {
  return import(/* @vite-ignore */ pathToFileURL(join(PERF_3G_DIR, name)).href);
}

describe('stage-3g small-DB determinism & drop-index negative proof (task-perf4)', () => {
  it('proves determinism across two sequential runs on the same DB/code AND catches table scan after dropping a read index', async () => {
    const [lib, seedDbs, workerMod, explainMod] = await Promise.all([
      importModule('lib.mjs'),
      importModule('seed-dbs.mjs'),
      importModule('bench-worker.mjs'),
      importModule('explain.mjs'),
    ]);

    const tmp = mkdtempSync(join(tmpdir(), 'perf4-small-db-'));
    try {
      const dbDir = join(tmp, 'dbs');
      const workDir = join(tmp, 'work');
      mkdirSync(dbDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      await seedDbs.seedTierDatabases({
        repoRoot: REPO_ROOT,
        artifactRoot: REPO_ROOT,
        dbDir,
        tiers: ['20-5'],
        quiet: true,
      });

      const normalizeQueries = (qs: any) => ({
        queryCalls: qs.queryCalls,
        rowsReturned: qs.rowsReturned,
        rowsModified: qs.rowsModified,
        fullScanTables: qs.fullScanTables,
        fullIndexScanTables: qs.fullIndexScanTables,
        queries: (qs.queries ?? [])
          .map((q: any) => ({
            sqlPreview: q.sqlPreview,
            calls: q.calls,
            rowsReturned: q.rowsReturned,
            rowsModified: q.rowsModified,
            fullTableScans: q.fullTableScans,
            fullIndexScans: q.fullIndexScans,
            planDetails: q.planDetails,
          }))
          .sort((a: any, b: any) => a.sqlPreview.localeCompare(b.sqlPreview)),
      });

      // 1. Determinism proof on same DB + same code across read op, wake (5 write tx types), and envelope_delete (6th tx type)
      const act1 = await workerMod.runBenchWorker({ repoRoot: REPO_ROOT, artifactRoot: REPO_ROOT, dbDir, workDir, tier: '20-5', op: 'activity_ceo', iters: 1, warmup: 0 });
      const act2 = await workerMod.runBenchWorker({ repoRoot: REPO_ROOT, artifactRoot: REPO_ROOT, dbDir, workDir, tier: '20-5', op: 'activity_ceo', iters: 1, warmup: 0 });
      expect(normalizeQueries(act1.queryStats)).toEqual(normalizeQueries(act2.queryStats));

      const wake1 = await workerMod.runBenchWorker({ repoRoot: REPO_ROOT, artifactRoot: REPO_ROOT, dbDir, workDir, tier: '20-5', op: 'wake', iters: 1, warmup: 0 });
      const wake2 = await workerMod.runBenchWorker({ repoRoot: REPO_ROOT, artifactRoot: REPO_ROOT, dbDir, workDir, tier: '20-5', op: 'wake', iters: 1, warmup: 0 });
      expect(normalizeQueries(wake1.queryStats)).toEqual(normalizeQueries(wake2.queryStats));
      for (const txOp of ['conversation.send', 'execution.prepare', 'session.issue', 'driver.consumed', 'driver.terminal']) {
        expect(wake1.txQueryStats[txOp], txOp).toBeDefined();
        expect(wake1.txQueryStats[txOp].queryCalls).toBeGreaterThan(0);
        expect(normalizeQueries(wake1.txQueryStats[txOp])).toEqual(normalizeQueries(wake2.txQueryStats[txOp]));
      }

      const del1 = await workerMod.runBenchWorker({ repoRoot: REPO_ROOT, artifactRoot: REPO_ROOT, dbDir, workDir, tier: '20-5', op: 'envelope_delete', iters: 1, warmup: 0 });
      const del2 = await workerMod.runBenchWorker({ repoRoot: REPO_ROOT, artifactRoot: REPO_ROOT, dbDir, workDir, tier: '20-5', op: 'envelope_delete', iters: 1, warmup: 0 });
      expect(del1.txQueryStats['envelope.delete']).toBeDefined();
      expect(del1.txQueryStats['envelope.delete'].queryCalls).toBeGreaterThan(0);
      expect(normalizeQueries(del1.txQueryStats['envelope.delete'])).toEqual(normalizeQueries(del2.txQueryStats['envelope.delete']));

      // 2. Negative proof: drop `activity_events_pos` index on copied small DB -> read query & EXPLAIN report table scan -> FAIL
      const badDbDir = join(tmp, 'dbs-no-index');
      cpSync(join(dbDir, '20-5'), join(badDbDir, '20-5'), { recursive: true });
      const droppedDb = new DatabaseSync(join(badDbDir, '20-5', 'world.sqlite'));
      droppedDb.exec('DROP INDEX activity_events_pos');
      droppedDb.close();

      const badActRun = await workerMod.runBenchWorker({
        repoRoot: REPO_ROOT,
        artifactRoot: REPO_ROOT,
        dbDir: badDbDir,
        workDir,
        tier: '20-5',
        op: 'activity_world',
        iters: 1,
        warmup: 0,
      });
      expect(badActRun.queryStats.fullScanTables).toContain('activity_events');

      const badExplain = explainMod.collectExplainPlans({ dbDir: badDbDir, tiers: ['20-5'] });
      const negVerdict = lib.evaluateStage3gVerdict({
        identity: { verifiedBefore: true, verifiedAfter: true, beforeDigest: 'aa', afterDigest: 'aa' },
        equivalence: { allExact: true, mismatchCount: 0 },
        explain: { tiers: badExplain.tiers },
        runs: [badActRun],
      });
      expect(negVerdict.passed).toBe(false);
      expect(negVerdict.failures.join('\n')).toMatch(/activity_events/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
