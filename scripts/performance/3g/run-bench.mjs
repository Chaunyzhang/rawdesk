import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertAllowedPath,
  assertSameArtifactIdentity,
  BEFORE_BASELINE,
  captureHostEnvironment,
  captureLoadSnapshot,
  CONTRACT_THRESHOLDS,
  defaultRepoRoot,
  evaluateStage3gVerdict,
  identifyArtifact,
  isMainModule,
  median,
  parseCliArgs,
  round3,
  OFFLINE_CELL,
  STANDARD_TIERS,
} from './lib.mjs';
import { collectExplainPlans } from './explain.mjs';
import { DEFAULT_TIERS, parseTierSpec, seedTierDatabases } from './seed-dbs.mjs';
import { runEquivalenceCheck } from './verify-equivalence.mjs';

export const ALL_OPS = Object.freeze([
  'wake',
  'subscribe_push_relevant',
  'subscribe_push_whole',
  'subscribe_push_unrelated',
  'catchup_gap50_scoped',
  'catchup_gap50_whole',
  'inbox_list',
  'system_messages',
  'activity_ceo',
  'activity_world',
  'read_owner_ceo',
  'read_group0',
  'catchup_cold_subscribe',
  'catchup_cold_inbox',
  'read_whole_mailbox',
  'catchup_cold_activity',
  'envelope_delete',
  'envelope_delete_multi',
]);

const DEFAULT_WORKER = join(dirname(fileURLToPath(import.meta.url)), 'bench-worker.mjs');

function runWorkerProcess({ nodePath, workerPath, repoRoot, artifactRoot, dbDir, workDir, tier, op, iters, warmup, cold, noQueryStats, timeoutMs }) {
  const args = [
    workerPath,
    '--repo', repoRoot,
    '--artifact', artifactRoot,
    '--db-dir', dbDir,
    '--work-dir', workDir,
    '--tier', tier,
    '--op', op,
    '--iters', String(cold ? 1 : iters),
    '--warmup', String(cold ? 0 : warmup),
    '--timeout-ms', String(timeoutMs),
  ];
  if (cold) args.push('--cold');
  if (noQueryStats) args.push('--no-query-stats');

  const proc = spawnSync(nodePath, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (proc.error) {
    return {
      error: String(proc.error),
      signal: proc.signal,
      timedOut: proc.error.code === 'ETIMEDOUT',
    };
  }
  if (proc.status !== 0) {
    return { error: `exit ${proc.status}: ${(proc.stderr || proc.stdout).trim()}` };
  }
  const lines = proc.stdout.trim().split('\n').filter(Boolean);
  if (!lines.length) {
    return { error: 'worker produced empty output' };
  }
  return JSON.parse(lines[lines.length - 1]);
}

function summarizePercentilesAcrossBatches(statsList) {
  const valid = statsList.filter(Boolean);
  if (!valid.length) return null;
  const fields = ['min', 'p50', 'p95', 'p99', 'max', 'mean'];
  const raw = { n: valid.reduce((acc, s) => acc + (s.n ?? 0), 0) };
  const rounded = { n: raw.n };
  for (const f of fields) {
    const m = median(valid.map(s => Number(s[f])));
    raw[f] = m;
    rounded[f] = round3(m);
  }
  return { raw, rounded };
}

function aggregateBatches({ tier, op, coldProbe, batches }) {
  const firstOk = batches[0];
  const timingSummary = summarizePercentilesAcrossBatches(batches.map(b => b.timingMsRaw ?? b.timingMs));

  const subKeys = new Set();
  for (const b of batches) {
    for (const k of Object.keys(b.subMetricsRaw ?? b.subMetrics ?? {})) subKeys.add(k);
  }
  const subMetrics = {};
  const subMetricsRaw = {};
  for (const k of subKeys) {
    const summ = summarizePercentilesAcrossBatches(
      batches.map(b => b.subMetricsRaw?.[k] ?? b.subMetrics?.[k]),
    );
    if (summ) {
      subMetrics[k] = summ.rounded;
      subMetricsRaw[k] = summ.raw;
    }
  }

  const writerOps = new Set();
  for (const b of batches) {
    for (const k of Object.keys(b.writerSegments ?? {})) writerOps.add(k);
  }
  const writerSegments = {};
  for (const wOp of writerOps) {
    const entries = batches.map(b => b.writerSegments?.[wOp]).filter(Boolean);
    if (!entries.length) continue;
    // A transaction type whose every sample rolled back has no committed timings in any batch.
    const segment = field => summarizePercentilesAcrossBatches(entries.map(e => e[`${field}Raw`] ?? e[field]));
    const [waitSumm, sqlSumm, fsyncSumm, totalSumm] = ['waitLockMs', 'sqlMs', 'fsyncMs', 'totalMs'].map(segment);
    writerSegments[wOp] = {
      count: entries.reduce((acc, e) => acc + (e.count ?? 0), 0),
      rollbackCount: entries.reduce((acc, e) => acc + (e.rollbackCount ?? 0), 0),
      commitSequences: entries.flatMap(e => e.commitSequences ?? []),
      timingSource: entries[0].timingSource,
      waitLockMs: waitSumm?.rounded ?? null,
      sqlMs: sqlSumm?.rounded ?? null,
      fsyncMs: fsyncSumm?.rounded ?? null,
      totalMs: totalSumm?.rounded ?? null,
      waitLockMsRaw: waitSumm?.raw ?? null,
      sqlMsRaw: sqlSumm?.raw ?? null,
      fsyncMsRaw: fsyncSumm?.raw ?? null,
      totalMsRaw: totalSumm?.raw ?? null,
    };
  }

  const maxRssMBRaw = median(batches.map(b => b.memory.maxRssMBRaw ?? b.memory.maxRssMB));
  const peakHeapUsedMBRaw = median(batches.map(b => b.memory.peakHeapUsedMBRaw ?? b.memory.peakHeapUsedMB));
  const peakSampledRssMB = median(batches.map(b => b.memory.peakSampledRssMB));

  const sendCommitSequences = batches.flatMap(b => b.sendCommitSequences ?? []);
  const batchLoads = batches.map(b => b.load).filter(Boolean);
  let resultSummary = firstOk.resultSummary;
  if (op.startsWith('subscribe_push_') && batches.some(b => b.resultSummary?.emptyPacketCount !== undefined)) {
    resultSummary = {
      measuredIters: batches.reduce((acc, b) => acc + (b.resultSummary?.measuredIters ?? 0), 0),
      emptyPacketCount: batches.reduce((acc, b) => acc + (b.resultSummary?.emptyPacketCount ?? 0), 0),
      nonEmptyPacketCount: batches.reduce((acc, b) => acc + (b.resultSummary?.nonEmptyPacketCount ?? 0), 0),
      totalMessages: batches.reduce((acc, b) => acc + (b.resultSummary?.totalMessages ?? 0), 0),
      totalDeliveries: batches.reduce((acc, b) => acc + (b.resultSummary?.totalDeliveries ?? 0), 0),
    };
  }

  return {
    tier,
    op,
    batchCount: batches.length,
    warmup: firstOk.warmup,
    itersPerBatch: firstOk.iters,
    counts: firstOk.counts,
    dbBytes: firstOk.dbBytes,
    walBytes: firstOk.walBytes,
    finalWatermark: firstOk.finalWatermark,
    coldProbe: coldProbe ?? null,
    timingMs: timingSummary.rounded,
    timingMsRaw: timingSummary.raw,
    rawTimingsMs: batches.flatMap(b => b.rawTimingsMs ?? []),
    rawTimingsMsRaw: batches.flatMap(b => b.rawTimingsMsRaw ?? b.rawTimingsMs ?? []),
    ...(Object.keys(subMetrics).length && { subMetrics, subMetricsRaw }),
    ...(Object.keys(writerSegments).length && { writerSegments }),
    ...(sendCommitSequences.length && { sendCommitSequences }),
    ...(batchLoads.length && { batchLoads }),
    queryStats: batches.find(b => b.queryStats)?.queryStats ?? null,
    resultSummary,
    memory: {
      maxRssMB: Number(maxRssMBRaw.toFixed(2)),
      maxRssMBRaw,
      peakSampledRssMB: Number(peakSampledRssMB.toFixed(2)),
      peakHeapUsedMB: Number(peakHeapUsedMBRaw.toFixed(2)),
      peakHeapUsedMBRaw,
    },
    batches,
  };
}

export async function runBench(options = {}) {
  const {
    repoRoot = defaultRepoRoot(),
    artifactRoot = repoRoot,
    revision,
    nodePath = process.execPath,
    workerPath = DEFAULT_WORKER,
    workDir: requestedWorkDir,
    dbDir: requestedDbDir,
    outputPath,
    referencePath,
    referenceReport: inlineReferenceReport,
    tiers: requestedTiers,
    ops: requestedOps,
    batches = 3,
    iters = 20,
    warmup = 1,
    timeoutMs = 180_000,
    skipCold = false,
    skipSeed = false,
    skipEquivalence = false,
    skipExplain = false,
    overwrite = false,
    requireAllStandardTiers = (!requestedTiers?.length && !requestedOps?.length),
    beforeBaseline = BEFORE_BASELINE,
    thresholds = CONTRACT_THRESHOLDS,
    verbose = true,
  } = options;

  assertAllowedPath(repoRoot, 'repoRoot');
  assertAllowedPath(artifactRoot, 'artifactRoot');
  assertAllowedPath(workerPath, 'workerPath');
  if (requestedWorkDir) assertAllowedPath(requestedWorkDir, 'workDir');
  if (requestedDbDir) assertAllowedPath(requestedDbDir, 'dbDir');
  if (outputPath) {
    assertAllowedPath(outputPath, 'output');
    if (existsSync(outputPath) && !overwrite) {
      throw new Error(`Refusing to overwrite existing output file: ${outputPath} (pass --overwrite to replace)`);
    }
  }
  if (referencePath) assertAllowedPath(referencePath, 'reference');

  // 1. Verify artifact identity before any seeding or sampling
  const beforeIdentity = await identifyArtifact(artifactRoot, {
    expectedRevision: revision,
  });

  const referenceReport = inlineReferenceReport
    ?? (referencePath ? JSON.parse(readFileSync(referencePath, 'utf8')) : null);

  let ephemeralWorkDir;
  let effectiveWorkDir = requestedWorkDir;
  if (!effectiveWorkDir) {
    ephemeralWorkDir = mkdtempSync(join(tmpdir(), 'rd-bench-'));
    effectiveWorkDir = ephemeralWorkDir;
  } else {
    mkdirSync(effectiveWorkDir, { recursive: true });
  }
  const dbDir = requestedDbDir ?? join(effectiveWorkDir, 'dbs');
  const workerTmpDir = mkdtempSync(join(effectiveWorkDir, 'worker-tmp-'));
  mkdirSync(dbDir, { recursive: true });

  try {
    const targetTierSpecs = (requestedTiers?.length ? requestedTiers : [...STANDARD_TIERS, OFFLINE_CELL.tier]).map(parseTierSpec);
    const opsFor = tierSpec => (requestedOps?.length ? requestedOps
      : tierSpec.offlineBacklog ? [...ALL_OPS, OFFLINE_CELL.op] : [...ALL_OPS]);
    const hostEnvironment = captureHostEnvironment();
    const initialLoad = captureLoadSnapshot();

    // 2. Equivalence check (25 msgs, 5 roles, byte-for-byte real vs fast)
    let equivalence = null;
    if (!skipEquivalence) {
      if (verbose) console.log('[run-bench] Running deterministic 25-msg / 5-role real-vs-fast equivalence check...');
      equivalence = await runEquivalenceCheck({
        repoRoot,
        artifactRoot,
        workDir: workerTmpDir,
        verbose,
      });
    }

    // 3. Ensure requested tiers are seeded in dbDir
    const seededMetaByTier = {};
    const missingTiers = targetTierSpecs.filter(t => !existsSync(join(dbDir, t.name, 'meta.json')));
    if (missingTiers.length > 0 && !skipSeed) {
      if (verbose) console.log(`[run-bench] Seeding missing tiers: ${missingTiers.map(t => t.name).join(', ')}`);
      await seedTierDatabases({
        repoRoot,
        artifactRoot,
        dbDir,
        tiers: missingTiers,
        verbose,
      });
    }
    for (const t of targetTierSpecs) {
      const metaPath = join(dbDir, t.name, 'meta.json');
      if (!existsSync(metaPath)) {
        throw new Error(`Missing seeded tier database ${t.name} at ${metaPath}`);
      }
      seededMetaByTier[t.name] = JSON.parse(readFileSync(metaPath, 'utf8'));
    }

    // 4. Explain query plans
    let explain = null;
    if (!skipExplain) {
      if (verbose) console.log('[run-bench] Collecting EXPLAIN QUERY PLAN plans...');
      explain = collectExplainPlans({
        dbDir,
        tiers: targetTierSpecs.map(t => t.name),
      });
    }

    // 5. Execute per-process measurements
    const runs = [];
    const loadLogs = [];
    for (const tierSpec of targetTierSpecs) {
      const tier = tierSpec.name;
      const beforeLoad = captureLoadSnapshot();
      if (verbose) console.log(`\n=== TIER ${tier} === ${beforeLoad.uptimeText}`);

      for (const op of opsFor(tierSpec)) {
        let coldProbe = null;
        if (!skipCold) {
          coldProbe = runWorkerProcess({
            nodePath,
            workerPath,
            repoRoot,
            artifactRoot,
            dbDir,
            workDir: workerTmpDir,
            tier,
            op,
            iters: 1,
            warmup: 0,
            cold: true,
            noQueryStats: true,
            timeoutMs,
          });
          if (coldProbe.error) {
            if (verbose) console.log(`  [${tier}] ${op}: COLD PROBE ERROR -> ${coldProbe.error}`);
            runs.push({
              tier,
              op,
              counts: seededMetaByTier[tier]?.counts,
              dbBytes: seededMetaByTier[tier]?.dbBytes ?? 0,
              walBytes: seededMetaByTier[tier]?.walBytes ?? 0,
              coldProbe,
              error: coldProbe.error,
              timedOut: Boolean(coldProbe.timedOut),
            });
            continue;
          }
          if (verbose) {
            console.log(`  [${tier}] ${op} (cold): ${coldProbe.timingMs.p50}ms maxRSS=${coldProbe.memory.maxRssMB}MB`);
          }
        }

        const batchResults = [];
        let batchFailure = null;
        for (let b = 0; b < batches; b += 1) {
          const batchRes = runWorkerProcess({
            nodePath,
            workerPath,
            repoRoot,
            artifactRoot,
            dbDir,
            workDir: workerTmpDir,
            tier,
            op,
            iters,
            warmup,
            cold: false,
            noQueryStats: b > 0, // collect queryStats once on batch 0
            timeoutMs,
          });
          if (batchRes.error) {
            batchFailure = batchRes;
            break;
          }
          batchResults.push(batchRes);
        }

        if (batchFailure || batchResults.length === 0) {
          if (verbose) console.log(`  [${tier}] ${op}: BATCH ERROR -> ${batchFailure?.error}`);
          runs.push({
            tier,
            op,
            counts: seededMetaByTier[tier]?.counts,
            dbBytes: seededMetaByTier[tier]?.dbBytes ?? 0,
            walBytes: seededMetaByTier[tier]?.walBytes ?? 0,
            coldProbe,
            batches: batchResults,
            error: batchFailure?.error ?? 'No batch results',
            timedOut: Boolean(batchFailure?.timedOut),
          });
          continue;
        }

        const aggregated = aggregateBatches({ tier, op, coldProbe, batches: batchResults });
        runs.push(aggregated);
        if (verbose) {
          console.log(`  [${tier}] ${op} (${batches}x median, n=${iters}/batch): P50=${aggregated.timingMs.p50}ms P95=${aggregated.timingMs.p95}ms P99=${aggregated.timingMs.p99}ms maxRSS=${aggregated.memory.maxRssMB}MB heap=${aggregated.memory.peakHeapUsedMB}MB`);
          if (aggregated.subMetrics) {
            for (const [k, v] of Object.entries(aggregated.subMetrics)) {
              console.log(`      ${k}: P50=${v.p50}ms P95=${v.p95}ms P99=${v.p99}ms`);
            }
          }
        }
      }

      const afterLoad = captureLoadSnapshot();
      loadLogs.push({ tier, beforeLoad, afterLoad });
      if (verbose) console.log(`=== FINISHED ${tier} === ${afterLoad.uptimeText}`);
    }

    // 6. Verify artifact identity AFTER sampling
    const afterIdentity = await identifyArtifact(artifactRoot, {
      expectedRevision: revision,
    });
    assertSameArtifactIdentity(beforeIdentity, afterIdentity);

    const report = {
      schemaVersion: 'stage-3g.v1',
      generatedAt: new Date().toISOString(),
      repoRoot,
      artifactRoot,
      dbDir,
      protocol: {
        coldProbe: !skipCold,
        batches,
        itersPerBatch: iters,
        warmupPerBatch: warmup,
        timeoutMs,
      },
      identity: {
        expectedRevision: beforeIdentity.expectedRevision,
        resolvedRevision: beforeIdentity.resolvedRevision,
        revisionMatch: beforeIdentity.revisionMatch && afterIdentity.revisionMatch,
        beforeDigest: beforeIdentity.artifactDigest,
        afterDigest: afterIdentity.artifactDigest,
        verifiedBefore: true,
        verifiedAfter: true,
      },
      hostEnvironment,
      initialLoad,
      finalLoad: captureLoadSnapshot(),
      loadLogs,
      equivalence,
      explain: explain ? { generatedAt: explain.generatedAt, tiers: explain.tiers } : null,
      tiersMeta: seededMetaByTier,
      runs,
    };

    const verdict = evaluateStage3gVerdict(report, {
      referenceReport,
      beforeBaseline,
      thresholds,
      requireAllStandardTiers,
      requireOfflineCell: requireAllStandardTiers,
    });
    report.verdict = verdict;

    if (outputPath) {
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, JSON.stringify(report, null, 2), { flag: overwrite ? 'w' : 'wx' });
    }

    return report;
  } finally {
    if (existsSync(workerTmpDir)) {
      rmSync(workerTmpDir, { recursive: true, force: true });
    }
    if (ephemeralWorkDir && existsSync(ephemeralWorkDir)) {
      rmSync(ephemeralWorkDir, { recursive: true, force: true });
    }
  }
}

if (isMainModule(import.meta.url)) {
  const { options } = parseCliArgs(process.argv.slice(2), ['tier', 'tiers', 'op', 'ops']);
  const repoRoot = options.repo ?? defaultRepoRoot();
  const artifactRoot = options.artifact ?? repoRoot;
  const tiers = [...(options.tiers ?? []), ...(options.tier ?? [])];
  const ops = [...(options.ops ?? []), ...(options.op ?? [])];
  const verdictMode = options['verdict-mode'] ?? 'contract';

  const report = await runBench({
    repoRoot,
    artifactRoot,
    revision: options.revision,
    nodePath: options.node ?? process.execPath,
    workerPath: options.worker ?? DEFAULT_WORKER,
    workDir: options['work-dir'],
    dbDir: options['db-dir'],
    outputPath: options.output,
    referencePath: options.reference,
    ...(tiers.length && { tiers }),
    ...(ops.length && { ops }),
    ...(options.batches !== undefined && { batches: Number(options.batches) }),
    ...(options.iters !== undefined && { iters: Number(options.iters) }),
    ...(options.warmup !== undefined && { warmup: Number(options.warmup) }),
    ...(options['timeout-ms'] !== undefined && { timeoutMs: Number(options['timeout-ms']) }),
    skipCold: options['skip-cold'] === true,
    skipSeed: options['skip-seed'] === true,
    skipEquivalence: options['skip-equivalence'] === true,
    skipExplain: options['skip-explain'] === true,
    overwrite: options.overwrite === true,
    requireAllStandardTiers: options['require-all-tiers'] === true || (!tiers.length && !ops.length),
    verbose: options.quiet !== true,
  });

  if (options.quiet !== true) {
    console.log(`\n[run-bench] Verdict: ${report.verdict.passed ? 'PASS' : 'FAIL'} (checks=${report.verdict.checkCount}, failures=${report.verdict.failureCount}, warnings=${report.verdict.warningCount})`);
    for (const f of report.verdict.failures.slice(0, 20)) {
      console.error(`  FAIL: ${f}`);
    }
  }
  if (verdictMode !== 'record-only' && !report.verdict.passed) {
    process.exitCode = 1;
  }
}
