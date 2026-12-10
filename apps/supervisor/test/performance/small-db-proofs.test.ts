import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const PERF_3G_DIR = join(REPO_ROOT, 'scripts/performance/3g');
const TIER = '4-4';

async function importModule(name: string) {
  return import(/* @vite-ignore */ pathToFileURL(join(PERF_3G_DIR, name)).href);
}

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

describe('small-DB query determinism and missing-index scan detection', () => {
  let lib: any, seedDbs: any, workerMod: any, explainMod: any;
  let tmp: string, dbDir: string, workDir: string;
  const origExec = DatabaseSync.prototype.exec;

  beforeAll(async () => {
    // bench-worker.mjs (outside write surface) has no testSkipFullfsync option; keep WAL transactions
    // identical while skipping hardware fsync/F_FULLFSYNC so B-gate parallel SSD contention cannot stall it.
    DatabaseSync.prototype.exec = function (sql: string) {
      return origExec.call(
        this,
        sql.replace(/PRAGMA synchronous=FULL/g, 'PRAGMA synchronous=NORMAL').replace(/PRAGMA fullfsync=ON/g, 'PRAGMA fullfsync=OFF'),
      );
    };
    [lib, seedDbs, workerMod, explainMod] = await Promise.all([
      importModule('lib.mjs'),
      importModule('seed-dbs.mjs'),
      importModule('bench-worker.mjs'),
      importModule('explain.mjs'),
    ]);
    tmp = mkdtempSync(join(tmpdir(), 'perf4-small-db-'));
    dbDir = join(tmp, 'dbs');
    workDir = join(tmp, 'work');
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    await seedDbs.seedTierDatabases({
      repoRoot: REPO_ROOT,
      artifactRoot: REPO_ROOT,
      dbDir,
      tiers: [{ name: TIER, messageCount: 1, rolesCount: 4 }],
      batchRoundSize: 10,
      unreadTargetPosts: 1,
      inboxAskCount: 0,
      blindReplyCount: 1,
      verbose: false,
    });
  });

  afterAll(() => {
    DatabaseSync.prototype.exec = origExec;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  const runWorker = (op: string, targetDbDir = dbDir) =>
    workerMod.runBenchWorker({ repoRoot: REPO_ROOT, artifactRoot: REPO_ROOT, dbDir: targetDbDir, workDir, tier: TIER, op, iters: 1, warmup: 0 });

  it('proves determinism across two sequential runs on read op activity_ceo', async () => {
    const act1 = await runWorker('activity_ceo');
    const act2 = await runWorker('activity_ceo');
    expect(normalizeQueries(act1.queryStats)).toEqual(normalizeQueries(act2.queryStats));
  });

  it('proves determinism across two sequential runs on wake write transactions', async () => {
    const wake1 = await runWorker('wake');
    const wake2 = await runWorker('wake');
    expect(normalizeQueries(wake1.queryStats)).toEqual(normalizeQueries(wake2.queryStats));
    for (const txOp of ['conversation.send', 'execution.prepare', 'session.issue', 'driver.consumed', 'driver.terminal']) {
      expect(wake1.txQueryStats[txOp], txOp).toBeDefined();
      expect(wake1.txQueryStats[txOp].queryCalls).toBeGreaterThan(0);
      expect(normalizeQueries(wake1.txQueryStats[txOp])).toEqual(normalizeQueries(wake2.txQueryStats[txOp]));
    }
  });

  it('proves determinism across two sequential runs on envelope_delete', async () => {
    const del1 = await runWorker('envelope_delete');
    const del2 = await runWorker('envelope_delete');
    expect(del1.txQueryStats['envelope.delete']).toBeDefined();
    expect(del1.txQueryStats['envelope.delete'].queryCalls).toBeGreaterThan(0);
    expect(normalizeQueries(del1.txQueryStats['envelope.delete'])).toEqual(normalizeQueries(del2.txQueryStats['envelope.delete']));
  });

  it('catches table scan after dropping a read index', async () => {
    const badDbDir = join(tmp, 'dbs-no-index');
    cpSync(join(dbDir, TIER), join(badDbDir, TIER), { recursive: true });
    const droppedDb = new DatabaseSync(join(badDbDir, TIER, 'world.sqlite'));
    try { droppedDb.exec('DROP INDEX activity_events_pos'); }
    finally { droppedDb.close(); }

    const badActRun = await runWorker('activity_world', badDbDir);
    expect(badActRun.queryStats.fullScanTables).toContain('activity_events');

    const badExplain = explainMod.collectExplainPlans({ dbDir: badDbDir, tiers: [TIER] });
    const negVerdict = lib.evaluateStage3gVerdict({
      identity: { verifiedBefore: true, verifiedAfter: true, beforeDigest: 'aa', afterDigest: 'aa' },
      equivalence: { allExact: true, mismatchCount: 0 },
      explain: { tiers: badExplain.tiers },
      runs: [badActRun],
    });
    expect(negVerdict.passed).toBe(false);
    expect(negVerdict.failures.join('\n')).toMatch(/activity_events/);
  });
});
