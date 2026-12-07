import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const PERF_3G_DIR = join(REPO_ROOT, 'scripts/performance/3g');

async function importPerfModule(name: string) {
  return import(/* @vite-ignore */ pathToFileURL(join(PERF_3G_DIR, name)).href);
}

describe('stage-3g performance harness unit contracts (task-3g-02)', () => {
  it('loads all 40 built engine modules from repository artifact without deleted modules', async () => {
    const lib = await importPerfModule('lib.mjs');
    const mods = await lib.loadEngineModules(REPO_ROOT);

    expect(mods.artifactRoot).toBe(REPO_ROOT);
    expect(mods.worldDb.worldSchemaVersion).toBeGreaterThanOrEqual(17);
    expect(typeof mods.wakeMod.prepareMailWake).toBe('function');
    expect(typeof mods.prepareRoundMod.prepareRound).toBe('function');
    expect(typeof mods.worldViews.readWorldActivity).toBe('function');
    expect(typeof mods.presetMod.worldAddressFor).toBe('function');
    expect('roundBoundary' in mods).toBe(false);
    expect('sessionHandoff' in mods).toBe(false);
  });

  it('rejects any reference or path inside the historical probe directory', async () => {
    const lib = await importPerfModule('lib.mjs');
    const forbidden = join('/tmp/rawdesk-build/task-plan-s4b', '\u5b9e\u6d4b', 'results.json');
    expect(() => lib.assertAllowedPath(forbidden, 'output')).toThrow(lib.ForbiddenProbePathError);

    for (const file of [
      'lib.mjs',
      'seed-core.mjs',
      'seed-dbs.mjs',
      'verify-equivalence.mjs',
      'explain.mjs',
      'bench-worker.mjs',
      'diag-scaling.mjs',
      'run-bench.mjs',
    ]) {
      const content = readFileSync(join(PERF_3G_DIR, file), 'utf8');
      expect(content.includes('/tmp/rawdesk-build/task-plan-s4b/\u5b9e\u6d4b')).toBe(false);
    }
  });

  it('detects artifact revision mismatch and mid-run file tampering cleanly', async () => {
    const lib = await importPerfModule('lib.mjs');
    const before = lib.identifyArtifact(REPO_ROOT, { expectedRevision: 'HEAD' });
    expect(before.revisionMatch).toBe(true);
    expect(before.fileCount).toBe(Object.keys(lib.ENGINE_MODULE_PATHS).length);

    expect(() => lib.identifyArtifact(REPO_ROOT, { expectedRevision: '0000000deadbeef' })).toThrow(lib.ArtifactIdentityError);

    // Create a minimal synthetic artifact directory with build-metadata.json to verify tampering checks cleanly
    const tempArtifact = mkdtempSync(join(tmpdir(), 'rd-3g-artifact-'));
    try {
      for (const relPath of Object.values(lib.ENGINE_MODULE_PATHS) as string[]) {
        const dst = join(tempArtifact, relPath);
        mkdirSync(dirname(dst), { recursive: true });
        writeFileSync(dst, `// stub ${relPath}\nexport const ok = true;\n`);
      }
      writeFileSync(join(tempArtifact, 'build-metadata.json'), JSON.stringify({ revision: 'abc123456789' }));

      const idBefore = lib.identifyArtifact(tempArtifact, { expectedRevision: 'abc1234' });
      expect(idBefore.revisionMatch).toBe(true);
      expect(idBefore.sourceKind).toBe('build-metadata');

      // Mutate a single built module file after before-check
      const tamperedRel = Object.values(lib.ENGINE_MODULE_PATHS)[0] as string;
      writeFileSync(join(tempArtifact, tamperedRel), `// tampered\nexport const ok = false;\n`);

      const idAfter = lib.identifyArtifact(tempArtifact, { expectedRevision: 'abc1234' });
      expect(() => lib.assertSameArtifactIdentity(idBefore, idAfter)).toThrow(lib.ArtifactTamperedError);

      // Declared SHA mismatch in build-metadata.json must also reject immediately
      const expectedSha = createHash('sha256').update('// original').digest('hex');
      writeFileSync(
        join(tempArtifact, 'build-metadata.json'),
        JSON.stringify({ revision: 'abc1234', artifactDigest: 'x'.repeat(64), files: [{ path: tamperedRel, sha256: expectedSha }] }),
      );
      expect(() => lib.identifyArtifact(tempArtifact, { expectedRevision: 'abc1234' })).toThrow(lib.ArtifactTamperedError);
    } finally {
      rmSync(tempArtifact, { recursive: true, force: true });
    }
  });

  it('preserves frozen f280e38 before-baseline timeout, untested, and single-sample markers', async () => {
    const lib = await importPerfModule('lib.mjs');
    expect(lib.BEFORE_BASELINE.revision).toBe('f280e38');
    expect(lib.BEFORE_BASELINE.tiers.read_owner_ceo['100k-5']).toEqual({
      status: 'timeout',
      timeoutMs: 180_000,
      p50: null,
      p95: null,
      p99: null,
      maxRssMB: null,
      peakHeapMB: null,
    });
    expect(lib.BEFORE_BASELINE.tiers.catchup_gap50_whole['100k-500'].status).toBe('timeout');
    expect(lib.BEFORE_BASELINE.tiers.read_group0['100k-5'].status).toBe('untested');
    expect(lib.BEFORE_BASELINE.tiers.catchup_gap50_whole['100k-50']).toMatchObject({
      status: 'singleSample',
      p50: 85283.0,
      p95: 85283.0,
      p99: 85283.0,
    });
    expect(lib.BEFORE_BASELINE.tiers.catchup_cold_activity['100k-5']).toMatchObject({
      status: 'singleSample',
      p50: 108317.66,
      p95: 108317.66,
      p99: 108317.66,
    });
    expect(lib.BEFORE_BASELINE.subMetrics.tx_conversation_send['1k-5'].status).toBe('untested');
    expect(lib.BEFORE_BASELINE.subMetrics.tx_envelope_delete['100k-500'].status).toBe('untested');
  });

  it('validates writer 4-timestamp segments without subtracting percentiles', async () => {
    const lib = await importPerfModule('lib.mjs');
    expect(lib.WRITER_TX_OPS).toEqual([
      'conversation.send',
      'execution.prepare',
      'session.issue',
      'driver.consumed',
      'driver.terminal',
      'envelope.delete',
    ]);

    expect(() =>
      lib.validateWriterSample({
        op: 'conversation.send',
        beginImmediateAtMs: 10,
        lockAcquiredAtMs: 9,
        commitCalledAtMs: 12,
        commitReturnedAtMs: 15,
      }),
    ).toThrow(/non-monotonic/);

    // Construct samples with asymmetric waitLock / sql / fsync so P95(total) != P95(wait)+P95(sql)+P95(fsync)
    const rawSamples = [
      { op: 'driver.consumed', beginImmediateAtMs: 100, lockAcquiredAtMs: 100.2, commitCalledAtMs: 105.2, commitReturnedAtMs: 106.2, commitSequence: 1 },
      { op: 'driver.consumed', beginImmediateAtMs: 200, lockAcquiredAtMs: 204.0, commitCalledAtMs: 205.0, commitReturnedAtMs: 206.0, commitSequence: 2 },
      { op: 'driver.consumed', beginImmediateAtMs: 300, lockAcquiredAtMs: 300.1, commitCalledAtMs: 300.6, commitReturnedAtMs: 310.6, commitSequence: 3 },
    ];
    const agg = lib.aggregateWriterSamples(rawSamples);
    const stats = agg['driver.consumed'];
    expect(stats.count).toBe(3);
    // totals are [6.2, 6.0, 10.6] -> p95=10.6; p95(wait)=4.0, p95(sql)=5.0, p95(fsync)=10.0 -> sum=19.0 != 10.6
    expect(stats.waitLockMs.p95).toBeCloseTo(4.0, 3);
    expect(stats.sqlMs.p95).toBeCloseTo(5.0, 3);
    expect(stats.fsyncMs.p95).toBeCloseTo(10.0, 3);
    expect(stats.totalMs.p95).toBeCloseTo(10.6, 3);

    // Test instrumentWriterDatabase against an in-memory SQLite transaction
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT)');
      const inst = lib.instrumentWriterDatabase(db);
      const insert = db.prepare('INSERT INTO items (id, v) VALUES (?, ?)');
      inst.runTransaction('envelope.delete', () => {
        db.exec('BEGIN IMMEDIATE');
        insert.run(1, 'hello');
        db.exec('COMMIT');
      }, () => 42);
      const samples = inst.samples();
      expect(samples).toHaveLength(1);
      expect(samples[0]).toMatchObject({ op: 'envelope.delete', commitSequence: 42, timingSource: 'sqlite-exec-4ts' });
      expect(samples[0].waitLockMs + samples[0].sqlMs + samples[0].fsyncMs).toBeCloseTo(samples[0].totalMs, 6);
      inst.restore();
    } finally {
      db.close();
    }
  });

  it('collects query call counts, returned row counts, and EXPLAIN QUERY PLAN scan detection', async () => {
    const lib = await importPerfModule('lib.mjs');
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE current_rows (domain TEXT NOT NULL, id TEXT NOT NULL, commit_sequence INTEGER NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY (domain, id));
        CREATE TABLE events (event_id TEXT PRIMARY KEY, commit_sequence INTEGER NOT NULL, event_json TEXT NOT NULL);
        CREATE TABLE outbox (action_id TEXT PRIMARY KEY, command_id TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, commit_sequence INTEGER NOT NULL);
        CREATE TABLE command_receipts (command_id TEXT PRIMARY KEY);
        CREATE TABLE conversations_blind_reply (conversation_id TEXT NOT NULL, reply_id TEXT NOT NULL, commit_sequence INTEGER NOT NULL, PRIMARY KEY (conversation_id, reply_id));
      `);
      db.prepare("INSERT INTO current_rows VALUES ('t', 'a', 1, '{}'), ('t', 'b', 2, '{}'), ('u', 'c', 3, '{}')").run();

      const qs = lib.instrumentQueryStats(db);
      const stmtIdx = db.prepare('SELECT id FROM current_rows WHERE domain=? AND id=?');
      const stmtScan = db.prepare('SELECT id FROM current_rows WHERE commit_sequence > ?');

      expect(stmtIdx.get('t', 'a')).toMatchObject({ id: 'a' });
      expect(stmtScan.all(0)).toHaveLength(3);

      const snap = qs.snapshot();
      expect(snap.queryCalls).toBe(2);
      expect(snap.rowsReturned).toBe(4);
      expect(snap.fullScanTables).toContain('current_rows');
      expect(snap.estimatedFullScanRowsVisited).toBe(3);

      const idxPlan = lib.explainQuery(db, 'SELECT id FROM current_rows WHERE domain=? AND id=?', ['t', 'a']);
      expect(idxPlan.hasFullTableScan).toBe(false);
      qs.restore();
    } finally {
      db.close();
    }
  });

  it('evaluates full Stage-3G contract checks and catches regressions across thresholds, hard caps, growth, memory, and 2ms floor', async () => {
    const lib = await importPerfModule('lib.mjs');

    function makeSyntheticRun(tier: string, op: string): Record<string, any> {
      const rolesCount = Number(tier.split('-')[1]);
      const is100k = tier.startsWith('100k-');
      const baseLat = is100k ? 1.5 : 1.0;
      const run: Record<string, any> = {
        tier,
        op,
        counts: { msgCount: is100k ? 100000 : 1000, roleCount: rolesCount },
        timingMs: { n: 20, min: baseLat, p50: baseLat, p95: baseLat + 0.5, p99: baseLat + 1, max: baseLat + 2, mean: baseLat },
        timingMsRaw: { n: 20, min: baseLat, p50: baseLat, p95: baseLat + 0.5, p99: baseLat + 1, max: baseLat + 2, mean: baseLat },
        rawTimingsMs: [baseLat, baseLat + 2],
        coldProbe: { timingMs: { max: baseLat + 2 } },
        memory: { maxRssMB: 120, maxRssMBRaw: 120, peakHeapUsedMB: 30, peakHeapUsedMBRaw: 30 },
      };
      if (op === 'wake') {
        const sub = { n: 20, min: 0.4, p50: 0.4, p95: 0.6, p99: 0.6, max: 0.7, mean: 0.4 };
        run.subMetricsRaw = {
          tx_recoverWakeWork: sub,
          tx_conversation_send: { ...sub, p50: 3, p95: 4 },
          tx_execution_prepare: { ...sub, p50: 4, p95: 6 },
          tx_session_issue: { ...sub, p50: 2, p95: 3 },
          tx_driver_consumed: { ...sub, p50: 3, p95: 5 },
          tx_driver_terminal: { ...sub, p50: 3, p95: 5 },
        };
        const seg = {
          waitLockMsRaw: { n: 20, p50: 0.01, p95: 0.02 },
          sqlMsRaw: { n: 20, p50: is100k ? 0.9 : 0.4, p95: is100k ? 0.95 : 0.45 },
          fsyncMsRaw: { n: 20, p50: 2.5, p95: 3.5 },
          totalMsRaw: { n: 20, p50: 3, p95: 4 },
        };
        run.writerSegments = {
          'conversation.send': seg,
          'execution.prepare': seg,
          'session.issue': seg,
          'driver.consumed': seg,
          'driver.terminal': seg,
        };
      } else if (op.startsWith('subscribe_push_')) {
        run.subMetricsRaw = { tx_conversation_send: { n: 20, p50: 3, p95: 4 } };
        run.writerSegments = {
          'conversation.send': {
            sqlMsRaw: { n: 20, p50: is100k ? 0.8 : 0.4, p95: is100k ? 0.95 : 0.4 },
          },
        };
      }
      return run;
    }

    const buildFullReport = () => {
      const runs: Array<Record<string, any>> = [];
      for (const tier of lib.STANDARD_TIERS as string[]) {
        for (const op of Object.keys(lib.CONTRACT_THRESHOLDS.ops)) {
          runs.push(makeSyntheticRun(tier, op));
        }
      }
      return {
        identity: { verifiedBefore: true, verifiedAfter: true, beforeDigest: 'aa', afterDigest: 'aa', expectedRevision: '1f5ab8d', revisionMatch: true },
        equivalence: { allExact: true, mismatchCount: 0 },
        runs,
      };
    };

    const findRun = (report: { runs: Array<Record<string, any>> }, tier: string, op: string): Record<string, any> => {
      const hit = report.runs.find(r => r.tier === tier && r.op === op);
      if (!hit) throw new Error(`Missing synthetic run ${tier}::${op}`);
      return hit;
    };

    // Baseline synthetic report passes completely
    const clean = buildFullReport();
    // Set 1k-5 system_messages P50/P95 to 1.9ms: BEFORE was 0.49/0.59, 2ms floor allows <= 2ms
    const sys1k5 = findRun(clean, '1k-5', 'system_messages');
    sys1k5.timingMsRaw.p50 = 1.9;
    sys1k5.timingMsRaw.p95 = 2.0;

    const okVerdict = lib.evaluateStage3gVerdict(clean, { requireAllStandardTiers: true });
    expect(okVerdict.passed).toBe(true);
    expect(okVerdict.failureCount).toBe(0);

    // 1. Exceed 2ms floor on system_messages
    const badNoiseFloor = buildFullReport();
    findRun(badNoiseFloor, '1k-5', 'system_messages').timingMsRaw.p50 = 2.1;
    expect(lib.evaluateStage3gVerdict(badNoiseFloor).failures.join('\n')).toMatch(/system_messages p50=2\.1 exceeded non-regression cap 2/);

    // 2. Exceed 100k single-sample hard cap (250ms on read_owner_ceo cold probe) even with P50/P95 low
    const badHardCap = buildFullReport();
    findRun(badHardCap, '100k-5', 'read_owner_ceo').coldProbe.timingMs.max = 260;
    expect(lib.evaluateStage3gVerdict(badHardCap).failures.join('\n')).toMatch(/single-sample max=260ms exceeded 100k hard upper bound 250ms/);

    // 3. Exceed write tx SQL 1ms-floored scaling growth (0.45ms -> 1.2ms at 100k)
    const badSqlGrowth = buildFullReport();
    findRun(badSqlGrowth, '100k-5', 'wake').writerSegments['execution.prepare'].sqlMsRaw.p95 = 1.2;
    expect(lib.evaluateStage3gVerdict(badSqlGrowth).failures.join('\n')).toMatch(/sql p95=1\.2ms exceeded 1ms-floored scaling cap 1ms/);

    // 4. Exceed RSS scaling growth (> 1.5x 1k)
    const badMemGrowth = buildFullReport();
    findRun(badMemGrowth, '100k-5', 'read_group0').memory.maxRssMBRaw = 190;
    expect(lib.evaluateStage3gVerdict(badMemGrowth).failures.join('\n')).toMatch(/maxRSS=190MB exceeded 1\.5x1k cap 180MB/);

    // 5. Same-tier reference tightening vs relaxing (raise 1k p95 to 3.6 so 1k->100k growth cap is 7.2, isolating --reference)
    const relaxedByRef = buildFullReport();
    findRun(relaxedByRef, '1k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 3.6;
    findRun(relaxedByRef, '100k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 7.0;
    expect(lib.evaluateStage3gVerdict(relaxedByRef).passed).toBe(false);
    const refReport = buildFullReport();
    findRun(refReport, '1k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 3.6;
    findRun(refReport, '100k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 6.0;
    // max(L=6, 1.2 * 6 = 7.2) allows 7.0!
    expect(lib.evaluateStage3gVerdict(relaxedByRef, { referenceReport: refReport }).passed).toBe(true);
    // And raising candidate above 7.2 fails!
    findRun(relaxedByRef, '100k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 7.5;
    expect(lib.evaluateStage3gVerdict(relaxedByRef, { referenceReport: refReport }).passed).toBe(false);
  });
});
