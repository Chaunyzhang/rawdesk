import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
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
    expect(typeof mods.worldMod.worldAddressFor).toBe('function');
    expect(typeof mods.orgMod.applyOrganizationSteps).toBe('function');
    expect(typeof mods.companyLikeMod.companyLikeApplySteps).toBe('function');
    expect('presetMod' in mods).toBe(false);
    expect('roundBoundary' in mods).toBe(false);
    expect('sessionHandoff' in mods).toBe(false);
  });

  it('rejects historical probe paths and preserves root-level non-existent basenames', async () => {
    const lib = await importPerfModule('lib.mjs');
    const forbidden = join('/tmp/rawdesk-build/task-plan-s4b', '\u5b9e\u6d4b', 'results.json');
    expect(() => lib.assertAllowedPath(forbidden, 'output')).toThrow(lib.ForbiddenProbePathError);
    expect(lib.assertAllowedPath('/nonexistent/subdir/file.json', 'output')).toBe(resolve('/nonexistent/subdir/file.json'));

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
      expect(content.includes('build-metadata.json')).toBe(false);
    }
  });

  it('verifies candidate identity via F11 identify(), full SHA equality, and build-manifest tampering rejection', async () => {
    const lib = await importPerfModule('lib.mjs');
    const { host } = await import(/* @vite-ignore */ pathToFileURL(join(REPO_ROOT, 'scripts/test-3f-performance.mjs')).href);
    const { artifactDigest } = await import(/* @vite-ignore */ pathToFileURL(join(REPO_ROOT, 'apps/supervisor/target/src/runtime/artifact-digest.js')).href);

    const before = await lib.identifyArtifact(REPO_ROOT);
    expect(before.resolvedRevision).toMatch(/^[0-9a-f]{40}$/);

    const exact = await lib.identifyArtifact(REPO_ROOT, { expectedRevision: before.resolvedRevision });
    expect(exact.revisionMatch).toBe(true);

    // Reject short prefixes, symbolic refs, and wrong full SHAs
    await expect(lib.identifyArtifact(REPO_ROOT, { expectedRevision: before.resolvedRevision.slice(0, 7) })).rejects.toThrow(lib.ArtifactIdentityError);
    await expect(lib.identifyArtifact(REPO_ROOT, { expectedRevision: 'HEAD' })).rejects.toThrow(lib.ArtifactIdentityError);
    await expect(lib.identifyArtifact(REPO_ROOT, { expectedRevision: '0'.repeat(40) })).rejects.toThrow(lib.ArtifactIdentityError);

    // Packaged candidate using build-manifest.json
    const tempPkg = mkdtempSync(join(tmpdir(), 'rd-3g-pkg-'));
    try {
      const proxyName = `rawdesk-tree-proxy${process.platform === 'win32' ? '.exe' : ''}`;
      mkdirSync(join(tempPkg, 'bin'), { recursive: true });
      writeFileSync(join(tempPkg, 'bin/engine.js'), 'export const v = 1;\n');
      writeFileSync(join(tempPkg, 'bin/driver-host.js'), 'export const d = 1;\n');
      writeFileSync(join(tempPkg, 'bin', proxyName), '#!/bin/sh\nexit 0\n');
      chmodSync(join(tempPkg, 'bin', proxyName), 0o755);

      const digestFormat = { artifactDigestFormat: 'portable-v2', executablePaths: [`bin/${proxyName}`] };
      const digest = await artifactDigest(tempPkg, digestFormat);
      const fakeSha = 'a'.repeat(40);
      writeFileSync(join(tempPkg, 'build-manifest.json'), JSON.stringify({
        manifest: {
          sourceCommit: fakeSha,
          platform: host.platform,
          arch: host.arch,
          ...digestFormat,
          build: { artifactDigest: digest },
        },
      }));

      const pkgBefore = await lib.identifyArtifact(tempPkg, { expectedRevision: fakeSha });
      expect(pkgBefore.artifactDigest).toBe(digest);

      // Mutate bin/engine.js without updating build-manifest.json -> immediate rejection
      writeFileSync(join(tempPkg, 'bin/engine.js'), 'export const v = 2;\n');
      await expect(lib.identifyArtifact(tempPkg, { expectedRevision: fakeSha })).rejects.toThrow(lib.ArtifactIdentityError);

      // Assert digest drift detection helper
      expect(() =>
        lib.assertSameArtifactIdentity(pkgBefore, { ...pkgBefore, artifactDigest: 'b'.repeat(64) }),
      ).toThrow(lib.ArtifactTamperedError);
    } finally {
      rmSync(tempPkg, { recursive: true, force: true });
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
    expect((lib.CONTRACT_THRESHOLDS.subMetrics.tx_envelope_delete as any).rssMB).toBeUndefined();
    expect((lib.CONTRACT_THRESHOLDS.subMetrics.tx_envelope_delete as any).heapMB).toBeUndefined();
  });

  it('validates writer 4-timestamp segments, handles rollbacks/exceptions cleanly, and keeps independent percentiles', async () => {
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

    // Asymmetric waitLock / sql / fsync so P95(total) != P95(wait)+P95(sql)+P95(fsync), plus a rollback sample
    const rawSamples = [
      { op: 'driver.consumed', beginImmediateAtMs: 100, lockAcquiredAtMs: 100.2, commitCalledAtMs: 105.2, commitReturnedAtMs: 106.2, commitSequence: 1 },
      { op: 'driver.consumed', beginImmediateAtMs: 200, lockAcquiredAtMs: 204.0, commitCalledAtMs: 205.0, commitReturnedAtMs: 206.0, commitSequence: 2 },
      { op: 'driver.consumed', beginImmediateAtMs: 300, lockAcquiredAtMs: 300.1, commitCalledAtMs: 300.6, commitReturnedAtMs: 310.6, commitSequence: 3 },
      { op: 'driver.consumed', committed: false, commitSequence: 99, beginImmediateAtMs: 400, lockAcquiredAtMs: 400.1, commitCalledAtMs: 490.0, commitReturnedAtMs: 491.0 },
    ];
    const agg = lib.aggregateWriterSamples(rawSamples);
    const stats = agg['driver.consumed'];
    expect(stats.count).toBe(3);
    expect(stats.rollbackCount).toBe(1);
    expect(stats.commitSequences).toEqual([1, 2, 3]);
    expect(stats.rollbacks).toHaveLength(1);
    expect(stats.rollbacks[0]).toMatchObject({ committed: false, commitSequence: null });
    // Rollback (totalMs=91ms) MUST NOT pollute committed totals [6.2, 6.0, 10.6] -> p95=10.6
    expect(stats.waitLockMs.p95).toBeCloseTo(4.0, 3);
    expect(stats.sqlMs.p95).toBeCloseTo(5.0, 3);
    expect(stats.fsyncMs.p95).toBeCloseTo(10.0, 3);
    expect(stats.totalMs.p95).toBeCloseTo(10.6, 3);

    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT)');
      const inst = lib.instrumentWriterDatabase(db);
      const insert = db.prepare('INSERT INTO items (id, v) VALUES (?, ?)');
      let seq = 41;

      // 1. Multi-transaction inside one runTransaction -> 2 distinct samples
      inst.runTransaction('envelope.delete', () => {
        db.exec('BEGIN IMMEDIATE');
        insert.run(1, 'a');
        seq += 1;
        db.exec('COMMIT');

        db.exec('BEGIN IMMEDIATE');
        insert.run(2, 'b');
        seq += 1;
        db.exec('COMMIT');
      }, () => seq);

      // 2. Rollback inside runTransaction -> recorded as uncommitted with commitSequence=null
      inst.runTransaction('conversation.send', () => {
        db.exec('BEGIN IMMEDIATE');
        db.exec('ROLLBACK');
      }, () => seq);

      // 3. Throwing fn -> produces zero samples
      expect(() =>
        inst.runTransaction('execution.prepare', () => {
          db.exec('BEGIN IMMEDIATE');
          throw new Error('boom');
        }, () => seq),
      ).toThrow('boom');
      // Roll back the dangling SQLite tx left by simulated crash
      db.exec('ROLLBACK');

      const samples = inst.samples();
      expect(samples).toHaveLength(3);
      expect(samples[0]).toMatchObject({ op: 'envelope.delete', committed: true, commitSequence: 42, timingSource: 'sqlite-exec-4ts' });
      expect(samples[1]).toMatchObject({ op: 'envelope.delete', committed: true, commitSequence: 43, timingSource: 'sqlite-exec-4ts' });
      expect(samples[2]).toMatchObject({ op: 'conversation.send', committed: false, commitSequence: null, timingSource: 'sqlite-rollback-4ts' });
      expect(samples.filter((s: any) => s.op === 'execution.prepare')).toHaveLength(0);
      inst.restore();
    } finally {
      db.close();
    }
  });

  it('collects bound-parameter EXPLAIN plans, maps aliases dynamically, excludes virtual tables, and exposes fullIndexScans', async () => {
    const lib = await importPerfModule('lib.mjs');
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE current_rows (domain TEXT NOT NULL, id TEXT NOT NULL, commit_sequence INTEGER NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY (domain, id));
        CREATE TABLE events (event_id TEXT PRIMARY KEY, commit_sequence INTEGER NOT NULL, event_json TEXT NOT NULL);
        CREATE INDEX idx_partial_domain ON current_rows(id) WHERE domain = 'hot';
        CREATE INDEX idx_events_seq ON events(commit_sequence);
      `);
      db.prepare("INSERT INTO current_rows VALUES ('hot', 'a', 1, '{\"tags\":[\"x\",\"y\"]}'), ('cold', 'b', 2, '{\"tags\":[]}'), ('cold', 'c', 3, '{\"tags\":[]}')").run();
      db.prepare("INSERT INTO events VALUES ('e1', 1, '{}'), ('e2', 2, '{}')").run();

      const qs = lib.instrumentQueryStats(db);

      // 1. Partial index WHERE domain=? ONLY uses SEARCH USING INDEX when bound to 'hot' on first execution
      const stmtPartial = db.prepare('SELECT id FROM current_rows WHERE domain=? AND id=?');
      expect(stmtPartial.get('hot', 'a')).toMatchObject({ id: 'a' });

      // 2. Aliased table full scan + json_each virtual table -> maps 'm' -> 'current_rows', excludes json_each 'r'
      const stmtAliasVirtual = db.prepare('SELECT m.id, r.value FROM current_rows m JOIN json_each(m.value_json, \'$.tags\') r WHERE m.commit_sequence > ?');
      expect(stmtAliasVirtual.all(0)).toHaveLength(2);

      // 3. Full index scan via covering index -> reported in fullIndexScans / hasFullIndexScan
      const stmtFullIdx = db.prepare('SELECT commit_sequence FROM events ORDER BY commit_sequence');
      const iterated = [...stmtFullIdx.iterate()];
      expect(iterated).toHaveLength(2);

      const snap = qs.snapshot();
      expect(snap.queryCalls).toBe(3);
      expect(snap.rowsReturned).toBe(5);
      // Table scan on aliased 'm' maps back to 'current_rows' (cardinality 3) and json_each virtual table 'r' is excluded
      expect(snap.fullScanTables).toEqual(['current_rows']);
      expect(snap.estimatedFullScanRowsVisited).toBe(3);
      expect(snap.hasFullIndexScan).toBe(true);
      expect(snap.fullIndexScanTables).toEqual(['events']);
      expect(snap.tableCounts).toMatchObject({ current_rows: 3, events: 2 });

      const partialEntry = snap.queries.find((q: any) => q.sqlPreview.includes('domain=? AND id=?'));
      expect(partialEntry.hasFullTableScan).toBe(false);
      const aliasEntry = snap.queries.find((q: any) => q.sqlPreview.includes('json_each'));
      expect(aliasEntry.virtualTableScans.length).toBeGreaterThan(0);
      expect(aliasEntry.fullTableScans).toEqual([expect.objectContaining({ table: 'current_rows', alias: 'm' })]);
      const idxEntry = snap.queries.find((q: any) => q.sqlPreview.includes('FROM events'));
      expect(idxEntry.hasFullIndexScan).toBe(true);
      expect(idxEntry.fullIndexScans[0].table).toBe('events');
      qs.restore();
    } finally {
      db.close();
    }
  });

  it('evaluates strict Stage-3G verdict checks across missing evidence, cold probe, unrounded hard caps, --reference, and growth formulas', async () => {
    const lib = await importPerfModule('lib.mjs');

    const makeCleanStats = (calls = 10, returned = 10, modified = 0) => ({
      queryCalls: calls,
      rowsReturned: returned,
      rowsModified: modified,
      fullScanTables: [] as string[],
      fullIndexScanTables: [] as string[],
      fullIndexScanQueryCount: 0,
      hasFullIndexScan: false,
      estimatedFullScanRowsVisited: 0,
      queries: [
        {
          sqlPreview: 'SELECT 1 FROM current_rows WHERE domain=? AND id=?',
          calls,
          rowsReturned: returned,
          rowsModified: modified,
          totalTimeMs: 0.2,
          hasFullTableScan: false,
          fullTableScans: [],
          hasFullIndexScan: false,
          fullIndexScans: [],
          planDetails: ['SEARCH current_rows USING PRIMARY KEY'],
        },
      ],
    });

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
        rawTimingsMsRaw: [baseLat, baseLat + 2],
        coldProbe: { timingMs: { max: baseLat + 2 }, timingMsRaw: { max: baseLat + 2 }, rawTimingsMsRaw: [baseLat + 2] },
        queryStats: makeCleanStats(20, 20, 0),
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
        run.txQueryStats = {
          'conversation.send': makeCleanStats(10, 4, 6),
          'execution.prepare': makeCleanStats(20, 8, 9),
          'session.issue': makeCleanStats(6, 1, 3),
          'driver.consumed': makeCleanStats(25, 10, 12),
          'driver.terminal': makeCleanStats(18, 8, 7),
        };
      } else if (op.startsWith('subscribe_push_')) {
        run.subMetricsRaw = { tx_conversation_send: { n: 20, p50: 3, p95: 4 } };
        run.writerSegments = {
          'conversation.send': {
            sqlMsRaw: { n: 20, p50: is100k ? 0.8 : 0.4, p95: is100k ? 0.95 : 0.4 },
            totalMsRaw: { n: 20, p50: 3, p95: 4 },
          },
        };
        run.txQueryStats = {
          'conversation.send': makeCleanStats(10, 4, 6),
        };
      } else if (op === 'envelope_delete') {
        run.subMetricsRaw = { tx_envelope_delete: { n: 20, p50: 3, p95: 4 } };
        run.writerSegments = {
          'envelope.delete': {
            sqlMsRaw: { n: 20, p50: is100k ? 0.6 : 0.3, p95: is100k ? 0.7 : 0.35 },
            totalMsRaw: { n: 20, p50: 3, p95: 4 },
          },
        };
        run.txQueryStats = {
          'envelope.delete': makeCleanStats(18, 6, 9),
        };
        run.queryStats = run.txQueryStats['envelope.delete'];
      } else if (op === 'inbox_list') {
        run.resultSummary = { items: 100 };
      } else if (op === 'system_messages') {
        run.resultSummary = { messages: 4 };
        run.queryStats = makeCleanStats(8, 8, 0);
      } else if (op.startsWith('activity_') || op === 'catchup_cold_activity') {
        run.resultSummary = { events: 100 };
      } else if (op.startsWith('read_') || op.startsWith('catchup_')) {
        run.resultSummary = { entries: 100 };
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
        identity: { verifiedBefore: true, verifiedAfter: true, beforeDigest: 'aa', afterDigest: 'aa', expectedRevision: 'a'.repeat(40), revisionMatch: true },
        equivalence: { allExact: true, mismatchCount: 0 },
        explain: {
          tiers: (lib.STANDARD_TIERS as string[]).map(tier => ({
            tier,
            queryCount: 1,
            queries: [{ name: '1. check', planDetails: ['SEARCH current_rows USING PRIMARY KEY'] }],
          })),
        },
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
    findRun(clean, '1k-5', 'system_messages').timingMsRaw.p50 = 1.9;
    findRun(clean, '1k-5', 'system_messages').timingMsRaw.p95 = 2.0;
    const okVerdict = lib.evaluateStage3gVerdict(clean, { requireAllStandardTiers: true });
    expect(okVerdict.passed).toBe(true);
    expect(okVerdict.failureCount).toBe(0);

    // 1. Missing identity, missing explain, explain query error, and missing wake writerSegments all FAIL
    const noIdentity = buildFullReport();
    delete (noIdentity as any).identity;
    expect(lib.evaluateStage3gVerdict(noIdentity).failures.join('\n')).toMatch(/Missing artifact identity/);

    const noExplain = buildFullReport();
    (noExplain as any).explain = null;
    expect(lib.evaluateStage3gVerdict(noExplain).failures.join('\n')).toMatch(/Missing EXPLAIN QUERY PLAN/);

    const errExplain = buildFullReport();
    const firstExplainTier = errExplain.explain.tiers[0];
    if (!firstExplainTier) throw new Error('Missing explain tier');
    firstExplainTier.queries[0] = { name: '1. broken', error: 'no such index' } as any;
    expect(lib.evaluateStage3gVerdict(errExplain).failures.join('\n')).toMatch(/EXPLAIN QUERY PLAN failed/);

    const missingSeg = buildFullReport();
    delete findRun(missingSeg, '1k-5', 'wake').writerSegments['execution.prepare'];
    expect(lib.evaluateStage3gVerdict(missingSeg).failures.join('\n')).toMatch(/missing required writerSegments for execution\.prepare/);

    // 2. Exceed 2ms noise floor on system_messages -> record-only warning/marker (no failure); work regression vs reference fails
    const badNoiseFloor = buildFullReport();
    findRun(badNoiseFloor, '1k-5', 'system_messages').timingMsRaw.p50 = 2.1;
    const noiseVerdict = lib.evaluateStage3gVerdict(badNoiseFloor);
    expect(noiseVerdict.passed).toBe(true);
    expect(noiseVerdict.warnings.join('\n')).toMatch(/system_messages p50=2\.1 exceeded non-regression reference line 2 \[record-only\]/);
    expect(noiseVerdict.timingMarkers.some((m: any) => m.scope === '1k-5::system_messages' && m.metric === 'p50' && m.actual === 2.1)).toBe(true);

    // 3. Unrounded 250.0004 > 250 triggers 100k reference marker on raw sample even though rounded [250] does not
    const roundedAtCap = buildFullReport();
    findRun(roundedAtCap, '100k-5', 'read_owner_ceo').coldProbe = null;
    findRun(roundedAtCap, '100k-5', 'read_owner_ceo').rawTimingsMs = [250];
    findRun(roundedAtCap, '100k-5', 'read_owner_ceo').rawTimingsMsRaw = [250];
    const atCapVerdict = lib.evaluateStage3gVerdict(roundedAtCap);
    expect(atCapVerdict.passed).toBe(true);
    expect(atCapVerdict.warnings.join('\n')).not.toMatch(/exceeded 100k reference line 250ms/);

    const badUnroundedHardCap = buildFullReport();
    findRun(badUnroundedHardCap, '100k-5', 'read_owner_ceo').coldProbe = null;
    findRun(badUnroundedHardCap, '100k-5', 'read_owner_ceo').rawTimingsMs = [250];
    findRun(badUnroundedHardCap, '100k-5', 'read_owner_ceo').rawTimingsMsRaw = [250.0004];
    const hardCapVerdict = lib.evaluateStage3gVerdict(badUnroundedHardCap);
    expect(hardCapVerdict.passed).toBe(true);
    expect(hardCapVerdict.warnings.join('\n')).toMatch(/exceeded 100k reference line 250ms \[record-only\]/);
    expect(hardCapVerdict.timingMarkers.some((m: any) => m.scope === '100k-5::read_owner_ceo' && m.metric === 'singleSampleHardCapMs' && m.limit === 250)).toBe(true);

    // 4. Write tx SQL 1ms-floored scaling growth -> record-only warning; RSS 1.5x growth & 100k write-tx work growth FAIL
    const badSqlGrowth = buildFullReport();
    findRun(badSqlGrowth, '100k-5', 'wake').writerSegments['execution.prepare'].sqlMsRaw.p95 = 1.2;
    const sqlVerdict = lib.evaluateStage3gVerdict(badSqlGrowth);
    expect(sqlVerdict.passed).toBe(true);
    expect(sqlVerdict.warnings.join('\n')).toMatch(/sql p95=1\.2ms exceeded 1ms-floored scaling reference line 1ms \[record-only\]/);

    const badWorkGrowth = buildFullReport();
    findRun(badWorkGrowth, '100k-5', 'wake').txQueryStats['execution.prepare'].queryCalls = 21;
    expect(lib.evaluateStage3gVerdict(badWorkGrowth).failures.join('\n')).toMatch(/growth-5::wake#execution\.prepare queryCalls=21 exceeded 1k equal-workload count 20/);

    const badMemGrowth = buildFullReport();
    findRun(badMemGrowth, '100k-5', 'read_group0').memory.maxRssMBRaw = 190;
    expect(lib.evaluateStage3gVerdict(badMemGrowth).failures.join('\n')).toMatch(/maxRSS=190MB exceeded 1\.5x1k cap 180MB/);

    // 5. Same-tier --reference missing cell fails as对照缺证; ref ms only scales record-only marker, while ref work/memory caps enforce failure
    const partialRef = buildFullReport();
    partialRef.runs = partialRef.runs.filter(r => !(r.tier === '100k-5' && r.op === 'subscribe_push_relevant'));
    expect(lib.evaluateStage3gVerdict(clean, { referenceReport: partialRef }).failures.join('\n')).toMatch(/missing valid reference evidence/);

    const relaxedByRef = buildFullReport();
    findRun(relaxedByRef, '1k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 3.6;
    findRun(relaxedByRef, '100k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 7.0;
    expect(lib.evaluateStage3gVerdict(relaxedByRef).passed).toBe(true);
    const refReport = buildFullReport();
    findRun(refReport, '1k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 3.6;
    findRun(refReport, '100k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 6.0;
    const refOk = lib.evaluateStage3gVerdict(relaxedByRef, { referenceReport: refReport });
    expect(refOk.passed).toBe(true);
    expect(refOk.timingMarkers.some((m: any) => m.scope === '100k-5::subscribe_push_relevant' && m.metric === 'p95')).toBe(false);
    findRun(relaxedByRef, '100k-5', 'subscribe_push_relevant').timingMsRaw.p95 = 7.5;
    const refMarker = lib.evaluateStage3gVerdict(relaxedByRef, { referenceReport: refReport });
    expect(refMarker.passed).toBe(true);
    expect(refMarker.warnings.join('\n')).toMatch(/100k-5::subscribe_push_relevant p95=7\.5 exceeded reference line 7\.2/);
    findRun(relaxedByRef, '1k-5', 'system_messages').queryStats.rowsReturned = 9;
    expect(lib.evaluateStage3gVerdict(relaxedByRef, { referenceReport: refReport }).failures.join('\n')).toMatch(/1k-5::system_messages rowsReturned=9 exceeded reference 8/);
  });
});
