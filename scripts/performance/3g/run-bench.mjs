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
  computeLoadLimit,
  CONTRACT_THRESHOLDS,
  DEFAULT_LOAD_CPU_RATIO,
  DEFAULT_LOAD_POLL_INTERVAL_MS,
  DEFAULT_MAX_LOAD_WAIT_MS,
  defaultLoadWaiter,
  defaultRepoRoot,
  evaluateStage3gVerdict,
  identifyArtifact,
  isLoadExceeded,
  isMainModule,
  MAX_BATCH_LOAD_RETRIES,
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

function aggregateBatches({ tier, op, coldProbe, batches, loadRetries = 0, invalidatedAttempts = [] }) {
  const firstOk = batches[0];
  const machineBusy = batches.some(b => b.machineBusy === true);
  const timingSummary = machineBusy ? null : summarizePercentilesAcrossBatches(batches.map(b => b.timingMsRaw ?? b.timingMs));

  const subMetrics = {};
  const subMetricsRaw = {};
  const subKeys = new Set();
  for (const b of batches) {
    for (const k of Object.keys(b.subMetricsRaw ?? b.subMetrics ?? {})) subKeys.add(k);
  }
  for (const k of subKeys) {
    if (machineBusy) {
      const sampleCount = batches.reduce((acc, b) => acc + (b.subMetrics?.[k]?.n ?? 0), 0);
      subMetrics[k] = { timingDiscarded: true, n: sampleCount };
      continue;
    }
    const summ = summarizePercentilesAcrossBatches(
      batches.map(b => b.subMetricsRaw?.[k] ?? b.subMetrics?.[k]),
    );
    if (summ) {
      subMetrics[k] = summ.rounded;
      subMetricsRaw[k] = summ.raw;
    }
  }

  const writerSegments = {};
  const writerOps = new Set();
  for (const b of batches) {
    for (const k of Object.keys(b.writerSegments ?? {})) writerOps.add(k);
  }
  for (const wOp of writerOps) {
    const entries = batches.map(b => b.writerSegments?.[wOp]).filter(Boolean);
    if (!entries.length) continue;
    // A transaction type whose every sample rolled back has no committed timings in any batch.
    const segment = field => (machineBusy ? null : summarizePercentilesAcrossBatches(entries.map(e => e[`${field}Raw`] ?? e[field])));
    const [waitSumm, sqlSumm, fsyncSumm, totalSumm] = ['waitLockMs', 'sqlMs', 'fsyncMs', 'totalMs'].map(segment);
    writerSegments[wOp] = {
      count: entries.reduce((acc, e) => acc + (e.count ?? 0), 0),
      rollbackCount: entries.reduce((acc, e) => acc + (e.rollbackCount ?? 0), 0),
      commitSequences: entries.flatMap(e => e.commitSequences ?? []),
      timingSource: entries[0].timingSource,
      ...(machineBusy && { timingDiscarded: true }),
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

  const normalizedColdProbe = coldProbe
    ? (machineBusy
      ? {
          ...coldProbe,
          timingDiscarded: true,
          timingValid: false,
          timingMs: null,
          timingMsRaw: null,
          rawTimingsMs: [],
          rawTimingsMsRaw: [],
        }
      : coldProbe)
    : null;

  const maxRssMBRaw = median(batches.map(b => b.memory.maxRssMBRaw ?? b.memory.maxRssMB));
  const peakHeapUsedMBRaw = median(batches.map(b => b.memory.peakHeapUsedMBRaw ?? b.memory.peakHeapUsedMB));
  const peakSampledRssMB = median(batches.map(b => b.memory.peakSampledRssMB ?? b.memory.maxRssMBRaw ?? b.memory.maxRssMB));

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
    coldProbe: normalizedColdProbe,
    machineBusy,
    ...(machineBusy && { machineBusyLabel: '机器忙', timingDiscarded: true, timingValid: false }),
    loadRetries,
    ...(invalidatedAttempts.length > 0 && { invalidatedAttempts }),
    timingMs: timingSummary?.rounded ?? null,
    timingMsRaw: timingSummary?.raw ?? null,
    rawTimingsMs: machineBusy ? [] : batches.flatMap(b => b.rawTimingsMs ?? []),
    rawTimingsMsRaw: machineBusy ? [] : batches.flatMap(b => b.rawTimingsMsRaw ?? b.rawTimingsMs ?? []),
    ...(Object.keys(subMetrics).length && { subMetrics }),
    ...(Object.keys(subMetricsRaw).length && { subMetricsRaw }),
    ...(Object.keys(writerSegments).length && { writerSegments }),
    ...(sendCommitSequences.length && { sendCommitSequences }),
    ...(batchLoads.length && { batchLoads }),
    queryStats: batches.find(b => b.queryStats)?.queryStats ?? null,
    txQueryStats: batches.find(b => b.txQueryStats)?.txQueryStats ?? null,
    resultSummary,
    memory: {
      maxRssMB: Number(maxRssMBRaw.toFixed(2)),
      maxRssMBRaw,
      peakSampledRssMB: Number(peakSampledRssMB.toFixed(2)),
      peakHeapUsedMB: Number(peakHeapUsedMBRaw.toFixed(2)),
      peakHeapUsedMBRaw,
    },
    batches: machineBusy
      ? batches.map(b => ({ ...b, timingMs: null, timingMsRaw: null, rawTimingsMs: [], rawTimingsMsRaw: [], timingDiscarded: true }))
      : batches,
  };
}

function buildExecutionTierGroups(targetTierSpecs) {
  return targetTierSpecs.map(t => ({ roleCount: t.rolesCount, tiers: [t], interleaved: false }));
}

async function waitForLoadBelowLimit({
  role,
  tier,
  op,
  b,
  attempt,
  initialSnap,
  loadSampler,
  loadWaiter,
  cpuCount,
  loadCpuRatio,
  pollIntervalMs,
  maxLoadWaitMs,
  waitedSoFarMs,
}) {
  let waitedMs = waitedSoFarMs;
  let polls = 0;
  let lastSnap = initialSnap;
  while (isLoadExceeded(lastSnap, cpuCount, loadCpuRatio)) {
    const remaining = maxLoadWaitMs - waitedMs;
    if (remaining <= 0) {
      return { recovered: false, waitedMs, polls, lastSnap };
    }
    const waitMs = Math.min(pollIntervalMs, remaining);
    waitedMs += waitMs;
    polls += 1;
    await loadWaiter({
      waitMs,
      waitedMs,
      maxLoadWaitMs,
      role,
      tier,
      op,
      batch: b,
      attempt,
      loadSnapshot: lastSnap,
      loadLimit: computeLoadLimit(cpuCount, loadCpuRatio),
    });
    lastSnap = await loadSampler({ phase: 'cooldown', role, tier, op, batch: b, attempt, poll: polls, waitedMs });
  }
  return { recovered: true, waitedMs, polls, lastSnap };
}

async function runBatchWithLoadRetry({
  role,
  tier,
  op,
  b,
  loadSampler,
  loadWaiter,
  cpuCount,
  loadCpuRatio,
  maxRetries,
  loadPollIntervalMs,
  maxLoadWaitMs,
  invokeWorker,
}) {
  const invalidated = [];
  let totalWaitedMs = 0;
  let totalWaitPolls = 0;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const preLoad = await loadSampler({ phase: 'before', role, tier, op, batch: b, attempt });
    const res = await invokeWorker(attempt);
    const postLoad = await loadSampler({ phase: 'after', role, tier, op, batch: b, attempt });
    if (res?.error) {
      return {
        error: res,
        attempts: attempt + 1,
        retriesUsed: attempt,
        machineBusy: false,
        loadWaitExhausted: false,
        waitMs: totalWaitedMs,
        waitPolls: totalWaitPolls,
        invalidated,
      };
    }
    const loadSnapshots = [
      preLoad,
      res.load?.before,
      res.load?.after,
      postLoad,
    ].filter(Boolean);
    const maxLoad1m = loadSnapshots.reduce(
      (mx, snap) => Math.max(mx, Number(snap?.loadavg?.[0] ?? 0)),
      0,
    );
    const exceeded = loadSnapshots.some(snap => isLoadExceeded(snap, cpuCount, loadCpuRatio));
    const batchRecord = {
      ...res,
      load: {
        before: res.load?.before ?? preLoad,
        after: res.load?.after ?? postLoad,
        orchestratorBefore: preLoad,
        orchestratorAfter: postLoad,
      },
      attempt,
    };
    if (!exceeded) {
      return {
        accepted: batchRecord,
        attempts: attempt + 1,
        retriesUsed: attempt,
        machineBusy: false,
        loadWaitExhausted: false,
        waitMs: totalWaitedMs,
        waitPolls: totalWaitPolls,
        maxLoad1m,
        invalidated,
      };
    }
    invalidated.push({
      attempt,
      maxLoad1m,
      loadLimit: computeLoadLimit(cpuCount, loadCpuRatio),
      preLoad1m: Number(preLoad?.loadavg?.[0] ?? 0),
      postLoad1m: Number(postLoad?.loadavg?.[0] ?? 0),
    });
    if (attempt === maxRetries) {
      return {
        accepted: { ...batchRecord, machineBusy: true },
        attempts: attempt + 1,
        retriesUsed: attempt,
        machineBusy: true,
        loadWaitExhausted: false,
        waitMs: totalWaitedMs,
        waitPolls: totalWaitPolls,
        maxLoad1m,
        invalidated,
      };
    }
    // Batch was invalidated by over-limit load; wait for 1m loadavg to drop back below limit before retrying.
    const latestSnap = postLoad ?? res.load?.after ?? preLoad;
    const cooldown = await waitForLoadBelowLimit({
      role,
      tier,
      op,
      b,
      attempt,
      initialSnap: latestSnap,
      loadSampler,
      loadWaiter,
      cpuCount,
      loadCpuRatio,
      pollIntervalMs: loadPollIntervalMs,
      maxLoadWaitMs,
      waitedSoFarMs: totalWaitedMs,
    });
    totalWaitedMs = cooldown.waitedMs;
    totalWaitPolls += cooldown.polls;
    if (!cooldown.recovered) {
      return {
        accepted: { ...batchRecord, machineBusy: true },
        attempts: attempt + 1,
        retriesUsed: attempt,
        machineBusy: true,
        loadWaitExhausted: true,
        waitMs: totalWaitedMs,
        waitPolls: totalWaitPolls,
        maxLoad1m: Math.max(maxLoad1m, Number(cooldown.lastSnap?.loadavg?.[0] ?? 0)),
        invalidated,
      };
    }
  }
  throw new Error('Unreachable retry state');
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
    referenceArtifactRoot,
    referenceRevision,
    referenceNodePath,
    referenceWorkerPath,
    referenceDbDir,
    workerRunner,
    referenceWorkerRunner,
    loadSampler = captureLoadSnapshot,
    loadWaiter = defaultLoadWaiter,
    cpuCount: requestedCpuCount,
    loadCpuRatio = DEFAULT_LOAD_CPU_RATIO,
    maxLoadRetries = MAX_BATCH_LOAD_RETRIES,
    loadPollIntervalMs = DEFAULT_LOAD_POLL_INTERVAL_MS,
    maxLoadWaitMs = DEFAULT_MAX_LOAD_WAIT_MS,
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
    allowMissingExplain = false,
    overwrite = false,
    requireAllStandardTiers = (!requestedTiers?.length && !requestedOps?.length),
    beforeBaseline = BEFORE_BASELINE,
    thresholds = CONTRACT_THRESHOLDS,
    verbose = true,
  } = options;

  assertAllowedPath(repoRoot, 'repoRoot');
  assertAllowedPath(artifactRoot, 'artifactRoot');
  assertAllowedPath(workerPath, 'workerPath');
  if (referenceArtifactRoot) assertAllowedPath(referenceArtifactRoot, 'referenceArtifactRoot');
  if (referenceWorkerPath) assertAllowedPath(referenceWorkerPath, 'referenceWorkerPath');
  if (referenceDbDir) assertAllowedPath(referenceDbDir, 'referenceDbDir');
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
  const hasLiveReference = Boolean(referenceArtifactRoot || referenceWorkerRunner);
  const refBeforeIdentity = referenceArtifactRoot
    ? await identifyArtifact(referenceArtifactRoot, { expectedRevision: referenceRevision })
    : null;

  const staticReferenceReport = inlineReferenceReport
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
    const effectiveCpuCount = Number(requestedCpuCount ?? hostEnvironment.cpuCount);
    const initialLoad = await loadSampler({ phase: 'initial' });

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

    // 5. Execute per-process measurements (interleaved candidate/reference per batch when --reference is live)
    const runs = [];
    const refRuns = [];
    const loadLogs = [];
    const batchSchedule = [];
    const invokeCandidate = workerRunner ?? runWorkerProcess;
    const invokeReference = referenceWorkerRunner ?? invokeCandidate;
    const invoke = (role, params) => (role === 'reference' ? invokeReference(params) : invokeCandidate(params));
    const tierGroups = buildExecutionTierGroups(targetTierSpecs);

    const makeWorkerParams = (role, { tier, op, cold, noQueryStats }) => {
      if (role === 'reference') {
        return {
          role: 'reference',
          nodePath: referenceNodePath ?? nodePath,
          workerPath: referenceWorkerPath ?? workerPath,
          repoRoot,
          artifactRoot: referenceArtifactRoot ?? artifactRoot,
          dbDir: referenceDbDir ?? dbDir,
          workDir: workerTmpDir,
          tier,
          op,
          iters,
          warmup,
          cold,
          noQueryStats,
          timeoutMs,
        };
      }
      return {
        role: 'candidate',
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
        cold,
        noQueryStats,
        timeoutMs,
      };
    };

    let totalWaitUsedMs = 0;

    for (const group of tierGroups) {
      const beforeLoad = await loadSampler({ phase: 'group-before', tiers: group.tiers.map(t => t.name) });
      if (verbose) {
        console.log(`\n=== TIER GROUP [${group.tiers.map(t => t.name).join(', ')}] === ${beforeLoad.uptimeText ?? ''} (loadLimit=${round3(computeLoadLimit(effectiveCpuCount, loadCpuRatio))})`);
      }

      const groupOps = [];
      for (const t of group.tiers) {
        for (const op of opsFor(t)) {
          if (!groupOps.includes(op)) groupOps.push(op);
        }
      }

      for (const op of groupOps) {
        const activeTiers = group.tiers.filter(t => opsFor(t).includes(op));
        const stateByKey = new Map();
        for (const t of activeTiers) {
          for (const role of (hasLiveReference ? ['candidate', 'reference'] : ['candidate'])) {
            stateByKey.set(`${role}::${t.name}`, {
              role,
              tier: t.name,
              coldProbe: null,
              batches: [],
              loadRetries: 0,
              invalidatedAttempts: [],
              error: null,
            });
          }
        }

        // 5a. Cold probes first
        if (!skipCold) {
          for (const t of activeTiers) {
            for (const role of (hasLiveReference ? ['candidate', 'reference'] : ['candidate'])) {
              const st = stateByKey.get(`${role}::${t.name}`);
              const cp = await invoke(role, makeWorkerParams(role, { tier: t.name, op, cold: true, noQueryStats: true }));
              if (cp?.error) {
                st.error = cp;
                if (verbose) console.log(`  [${t.name}/${role}] ${op}: COLD PROBE ERROR -> ${cp.error}`);
              } else {
                st.coldProbe = cp;
                if (verbose) {
                  console.log(`  [${t.name}/${role}] ${op} (cold): ${cp.timingMs?.p50}ms maxRSS=${cp.memory?.maxRssMB}MB`);
                }
              }
            }
          }
        }

        // 5b. Interleaved batches (candidate b0 -> [reference b0] -> candidate b1 -> [reference b1] -> ...)
        for (let b = 0; b < batches; b += 1) {
          for (const t of activeTiers) {
            for (const role of (hasLiveReference ? ['candidate', 'reference'] : ['candidate'])) {
              const st = stateByKey.get(`${role}::${t.name}`);
              if (st.error) continue;
              const outcome = await runBatchWithLoadRetry({
                role,
                tier: t.name,
                op,
                b,
                loadSampler,
                loadWaiter,
                cpuCount: effectiveCpuCount,
                loadCpuRatio,
                maxRetries: maxLoadRetries,
                loadPollIntervalMs,
                maxLoadWaitMs: Math.max(0, maxLoadWaitMs - totalWaitUsedMs),
                invokeWorker: attempt => invoke(
                  role,
                  makeWorkerParams(role, { tier: t.name, op, cold: false, noQueryStats: b > 0, attempt }),
                ),
              });
              totalWaitUsedMs += outcome.waitMs ?? 0;
              batchSchedule.push({
                role,
                tier: t.name,
                op,
                batch: b,
                attempts: outcome.attempts,
                retriesUsed: outcome.retriesUsed,
                machineBusy: outcome.machineBusy,
                ...(outcome.loadWaitExhausted && { loadWaitExhausted: true }),
                ...(outcome.waitMs > 0 && { waitMs: outcome.waitMs, waitPolls: outcome.waitPolls }),
                ...(outcome.maxLoad1m !== undefined && { maxLoad1m: round3(outcome.maxLoad1m) }),
                ...(outcome.invalidated.length > 0 && { invalidated: outcome.invalidated }),
              });
              st.loadRetries += outcome.retriesUsed;
              if (outcome.invalidated.length > 0) {
                st.invalidatedAttempts.push(...outcome.invalidated.map(inv => ({ batch: b, ...inv })));
              }
              if (outcome.error) {
                st.error = outcome.error;
                if (verbose) console.log(`  [${t.name}/${role}] ${op}: BATCH ERROR -> ${outcome.error.error}`);
              } else {
                st.batches.push(outcome.accepted);
              }
            }
          }
        }

        for (const t of activeTiers) {
          for (const role of (hasLiveReference ? ['candidate', 'reference'] : ['candidate'])) {
            const st = stateByKey.get(`${role}::${t.name}`);
            const dest = role === 'reference' ? refRuns : runs;
            if (st.error || st.batches.length === 0) {
              dest.push({
                tier: t.name,
                op,
                counts: seededMetaByTier[t.name]?.counts,
                dbBytes: seededMetaByTier[t.name]?.dbBytes ?? 0,
                walBytes: seededMetaByTier[t.name]?.walBytes ?? 0,
                coldProbe: st.coldProbe,
                batches: st.batches,
                loadRetries: st.loadRetries,
                ...(st.invalidatedAttempts.length > 0 && { invalidatedAttempts: st.invalidatedAttempts }),
                error: st.error?.error ?? 'No batch results',
                timedOut: Boolean(st.error?.timedOut),
              });
              continue;
            }
            const aggregated = aggregateBatches({
              tier: t.name,
              op,
              coldProbe: st.coldProbe,
              batches: st.batches,
              loadRetries: st.loadRetries,
              invalidatedAttempts: st.invalidatedAttempts,
            });
            dest.push(aggregated);
            if (verbose) {
              const msText = aggregated.machineBusy
                ? '[机器忙: timings discarded]'
                : `P50=${aggregated.timingMs?.p50}ms P95=${aggregated.timingMs?.p95}ms P99=${aggregated.timingMs?.p99}ms`;
              console.log(`  [${t.name}/${role}] ${op} (${batches}x median, n=${iters}/batch${st.loadRetries ? `, retries=${st.loadRetries}` : ''}): ${msText} maxRSS=${aggregated.memory.maxRssMB}MB heap=${aggregated.memory.peakHeapUsedMB}MB`);
              if (!aggregated.machineBusy && aggregated.subMetrics) {
                for (const [k, v] of Object.entries(aggregated.subMetrics)) {
                  console.log(`      ${k}: P50=${v.p50}ms P95=${v.p95}ms P99=${v.p99}ms`);
                }
              }
            }
          }
        }
      }

      const afterLoad = await loadSampler({ phase: 'group-after', tiers: group.tiers.map(t => t.name) });
      loadLogs.push({ tier: group.tiers.map(t => t.name).join('+'), beforeLoad, afterLoad });
      if (verbose) console.log(`=== FINISHED [${group.tiers.map(t => t.name).join(', ')}] === ${afterLoad.uptimeText ?? ''}`);
    }

    // 6. Verify artifact identity AFTER sampling
    const afterIdentity = await identifyArtifact(artifactRoot, {
      expectedRevision: revision,
    });
    assertSameArtifactIdentity(beforeIdentity, afterIdentity);
    let refAfterIdentity = null;
    if (referenceArtifactRoot && refBeforeIdentity) {
      refAfterIdentity = await identifyArtifact(referenceArtifactRoot, {
        expectedRevision: referenceRevision,
      });
      assertSameArtifactIdentity(refBeforeIdentity, refAfterIdentity);
    }

    const effectiveReferenceReport = staticReferenceReport ?? (hasLiveReference
      ? {
          schemaVersion: 'stage-3g.v1',
          artifactRoot: referenceArtifactRoot ?? artifactRoot,
          identity: refBeforeIdentity && refAfterIdentity
            ? {
                expectedRevision: refBeforeIdentity.expectedRevision,
                resolvedRevision: refBeforeIdentity.resolvedRevision,
                revisionMatch: refBeforeIdentity.revisionMatch && refAfterIdentity.revisionMatch,
                beforeDigest: refBeforeIdentity.artifactDigest,
                afterDigest: refAfterIdentity.artifactDigest,
                verifiedBefore: true,
                verifiedAfter: true,
              }
            : null,
          explain,
          runs: refRuns,
        }
      : null);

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
        interleavedReference: hasLiveReference,
        loadLimit1m: round3(computeLoadLimit(effectiveCpuCount, loadCpuRatio)),
        loadCpuRatio,
        maxLoadRetries,
        loadPollIntervalMs,
        maxLoadWaitMs,
        totalLoadWaitMs: totalWaitUsedMs,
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
      hostEnvironment: {
        ...hostEnvironment,
        cpuCount: effectiveCpuCount,
      },
      initialLoad,
      finalLoad: await loadSampler({ phase: 'final' }),
      loadLogs,
      batchSchedule,
      equivalence,
      explain: explain ? { generatedAt: explain.generatedAt, tiers: explain.tiers } : null,
      tiersMeta: seededMetaByTier,
      runs,
      ...(hasLiveReference && { referenceRuns: refRuns }),
    };

    const verdict = evaluateStage3gVerdict(report, {
      referenceReport: effectiveReferenceReport,
      beforeBaseline,
      thresholds,
      requireAllStandardTiers,
      requireOfflineCell: requireAllStandardTiers,
      allowMissingExplain,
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
    referenceArtifactRoot: options['reference-artifact'],
    referenceRevision: options['reference-revision'],
    referenceNodePath: options['reference-node'],
    referenceWorkerPath: options['reference-worker'],
    referenceDbDir: options['reference-db-dir'],
    ...(tiers.length && { tiers }),
    ...(ops.length && { ops }),
    ...(options.batches !== undefined && { batches: Number(options.batches) }),
    ...(options.iters !== undefined && { iters: Number(options.iters) }),
    ...(options.warmup !== undefined && { warmup: Number(options.warmup) }),
    ...(options['timeout-ms'] !== undefined && { timeoutMs: Number(options['timeout-ms']) }),
    ...(options['load-poll-ms'] !== undefined && { loadPollIntervalMs: Number(options['load-poll-ms']) }),
    ...(options['max-load-wait-ms'] !== undefined
      ? { maxLoadWaitMs: Number(options['max-load-wait-ms']) }
      : (verdictMode === 'record-only' || process.env.VITEST === 'true')
        ? { maxLoadWaitMs: 0 }
        : {}),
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
