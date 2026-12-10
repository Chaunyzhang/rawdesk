import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  assertAllowedPath,
  defaultRepoRoot,
  isMainModule,
  parseCliArgs,
  readDatabaseMetrics,
} from './lib.mjs';
import { buildWorld } from './seed-core.mjs';

const DEFAULT_WORKER = join(dirname(fileURLToPath(import.meta.url)), 'bench-worker.mjs');

export async function runDiagScaling(options = {}) {
  const {
    repoRoot = defaultRepoRoot(),
    artifactRoot = repoRoot,
    nodePath = process.execPath,
    workerPath = DEFAULT_WORKER,
    dbDir,
    workDir: requestedWorkDir,
    sizes = [200, 1000],
    ops = ['wake', 'read_owner_ceo', 'read_group0', 'catchup_cold_subscribe', 'read_whole_mailbox', 'catchup_cold_activity'],
    iters = 3,
    warmup = 1,
    timeoutMs = 180_000,
    verbose = true,
  } = options;

  assertAllowedPath(repoRoot, 'repoRoot');
  assertAllowedPath(artifactRoot, 'artifactRoot');
  assertAllowedPath(workerPath, 'workerPath');
  if (dbDir) assertAllowedPath(dbDir, 'dbDir');
  if (requestedWorkDir) {
    assertAllowedPath(requestedWorkDir, 'workDir');
    mkdirSync(requestedWorkDir, { recursive: true });
  }

  const tempWork = mkdtempSync(join(requestedWorkDir ?? tmpdir(), 'rd-diag-'));
  const tempDbDir = join(tempWork, 'dbs');
  mkdirSync(tempDbDir, { recursive: true });

  const diagOut = {
    generatedAt: new Date().toISOString(),
    artifactRoot,
    intermediate: [],
    envelopeDeleteBySize: [],
  };

  try {
    const tempTierNames = [];
    for (const msgCount of sizes) {
      const name = `_${msgCount >= 1000 ? `${msgCount / 1000}k` : msgCount}-5`;
      tempTierNames.push(name);
      const dir = join(tempDbDir, name);
      mkdirSync(dir, { recursive: true });
      const dbPath = join(dir, 'world.sqlite');
      const t0 = performance.now();
      const info = await buildWorld({
        repoRoot,
        artifactRoot,
        root: join(dir, 'root'),
        dbPath,
        rolesCount: 5,
        messageCount: msgCount,
        mode: 'fast',
        batchRoundSize: 20,
        unreadTargetPosts: 5,
      });
      const elapsedMs = performance.now() - t0;
      const db = new DatabaseSync(dbPath, { readOnly: true });
      let dbMetrics;
      try {
        dbMetrics = readDatabaseMetrics(db, dbPath);
      } finally {
        db.close();
      }
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({
        name,
        messageCount: msgCount,
        rolesCount: 5,
        world: info.world,
        instance: info.instance,
        accountRef: info.accountRef,
        office: info.office,
        repo: info.repo,
        finalWatermark: dbMetrics.finalWatermark,
        counts: dbMetrics.counts,
        dbBytes: dbMetrics.dbBytes,
        walBytes: dbMetrics.walBytes,
        seedElapsedMs: Math.round(elapsedMs),
      }, null, 2));
      if (verbose) {
        console.log(`[diag] Seeded ${name} in ${(elapsedMs / 1000).toFixed(2)}s`, dbMetrics.counts);
      }
    }

    for (const tier of tempTierNames) {
      for (const op of ops) {
        const res = spawnSync(nodePath, [
          workerPath,
          '--repo', repoRoot,
          '--artifact', artifactRoot,
          '--db-dir', tempDbDir,
          '--work-dir', tempWork,
          '--tier', tier,
          '--op', op,
          '--iters', String(iters),
          '--warmup', String(warmup),
        ], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
        if (res.status !== 0 || res.error) {
          diagOut.intermediate.push({ tier, op, error: res.error ? String(res.error) : (res.stderr || res.stdout) });
          continue;
        }
        const parsed = JSON.parse(res.stdout.trim().split('\n').pop());
        diagOut.intermediate.push(parsed);
        if (verbose) {
          const qs = parsed.queryStats;
          console.log(
            `[diag] ${tier} ${op}: queries=${qs?.queryCalls ?? 'n/a'} rows=${qs?.rowsReturned ?? 'n/a'}/${qs?.rowsModified ?? 'n/a'} `
            + `fullScans=${qs?.fullScanTables?.length ?? 0} P50=${parsed.timingMs.p50}ms maxRSS=${parsed.memory.maxRssMB}MB`,
          );
        }
      }
    }

    // The deletion of one consumed letter with one local recipient, on each history size: its rows and time
    // should not grow with the processed history.
    const inspectCandidates = [];
    if (dbDir && existsSync(join(dbDir, '1k-5', 'meta.json'))) {
      inspectCandidates.push({ tier: '1k-5', root: dbDir });
    }
    for (const name of tempTierNames) {
      inspectCandidates.push({ tier: name, root: tempDbDir });
    }

    for (const { tier, root } of inspectCandidates) {
      const res = spawnSync(nodePath, [
        workerPath,
        '--repo', repoRoot,
        '--artifact', artifactRoot,
        '--db-dir', root,
        '--work-dir', tempWork,
        '--tier', tier,
        '--op', 'envelope_delete',
        '--iters', String(iters),
        '--warmup', String(warmup),
      ], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
      if (res.status !== 0 || res.error) {
        diagOut.envelopeDeleteBySize.push({ tier, error: res.error ? String(res.error) : (res.stderr || res.stdout) });
        continue;
      }
      const parsed = JSON.parse(res.stdout.trim().split('\n').pop());
      const segment = parsed.writerSegments?.['envelope.delete'];
      const qs = parsed.queryStats;
      const txQs = parsed.txQueryStats?.['envelope.delete'];
      diagOut.envelopeDeleteBySize.push({
        tier,
        msgCount: parsed.counts.msgCount,
        deletedRows: parsed.resultSummary.deletedRows,
        queryCalls: qs?.queryCalls ?? null,
        rowsReturned: qs?.rowsReturned ?? null,
        rowsModified: qs?.rowsModified ?? null,
        fullScanTables: qs?.fullScanTables ?? [],
        fullIndexScanTables: qs?.fullIndexScanTables ?? [],
        txQueryCalls: txQs?.queryCalls ?? null,
        txRowsModified: txQs?.rowsModified ?? null,
        p50Ms: parsed.timingMs.p50,
        p95Ms: parsed.timingMs.p95,
        sqlP50Ms: segment?.sqlMs?.p50 ?? null,
        fsyncP50Ms: segment?.fsyncMs?.p50 ?? null,
        maxRssMB: parsed.memory.maxRssMB,
      });
      if (verbose) {
        console.log(
          `[diag] envelope.delete ${tier}: queries=${qs?.queryCalls ?? 'n/a'} rowsModified=${qs?.rowsModified ?? 'n/a'} `
          + `deleted=${parsed.resultSummary.deletedRows} P50=${parsed.timingMs.p50}ms`,
        );
      }
    }
  } finally {
    if (existsSync(tempWork)) {
      rmSync(tempWork, { recursive: true, force: true });
    }
  }

  return diagOut;
}

if (isMainModule(import.meta.url)) {
  const { options } = parseCliArgs(process.argv.slice(2), ['op', 'ops', 'size', 'sizes']);
  const repoRoot = options.repo ?? defaultRepoRoot();
  const artifactRoot = options.artifact ?? repoRoot;
  const dbDir = options['db-dir'] ?? (options['work-dir'] ? join(options['work-dir'], 'dbs') : undefined);
  const sizes = [...(options.sizes ?? []), ...(options.size ?? [])].map(Number).filter(Number.isFinite);
  const ops = [...(options.ops ?? []), ...(options.op ?? [])];
  const res = await runDiagScaling({
    repoRoot,
    artifactRoot,
    nodePath: options.node ?? process.execPath,
    workerPath: options.worker ?? DEFAULT_WORKER,
    dbDir,
    workDir: options['work-dir'],
    ...(sizes.length && { sizes }),
    ...(ops.length && { ops }),
    ...(options.iters !== undefined && { iters: Number(options.iters) }),
    ...(options.warmup !== undefined && { warmup: Number(options.warmup) }),
    verbose: !options.quiet,
  });
  if (options.output) {
    const outPath = assertAllowedPath(options.output, 'output');
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(res, null, 2));
  }
}
