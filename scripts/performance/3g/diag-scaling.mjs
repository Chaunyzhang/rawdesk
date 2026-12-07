import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    sizes = [5000, 10000],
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
    advanceMailPositionGapVsLast: [],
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
          console.log(`[diag] ${tier} ${op}: P50=${parsed.timingMs.p50}ms maxRSS=${parsed.memory.maxRssMB}MB`);
        }
      }
    }

    const inspectCandidates = [];
    if (dbDir && existsSync(join(dbDir, '1k-5', 'meta.json'))) {
      inspectCandidates.push({ tier: '1k-5', dir: join(dbDir, '1k-5') });
    }
    for (const name of tempTierNames) {
      inspectCandidates.push({ tier: name, dir: join(tempDbDir, name) });
    }
    if (dbDir && existsSync(join(dbDir, '100k-5', 'meta.json'))) {
      inspectCandidates.push({ tier: '100k-5', dir: join(dbDir, '100k-5') });
    }

    for (const { tier, dir } of inspectCandidates) {
      const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
      const db = new DatabaseSync(join(dir, 'world.sqlite'), { readOnly: true });
      try {
        const ws = db.prepare('SELECT * FROM world_state').get();
        const assignmentOrigin = `LEFT JOIN current_rows a ON a.domain='assignments.assignment'
          AND a.id=m.value_json ->> '$.causeId' AND a.value_json ->> '$.origin.messageId'=m.id`;
        const mailRows = `FROM current_rows d JOIN current_rows m
          ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
          ${assignmentOrigin}
          WHERE d.domain='conversations.delivery' AND d.value_json ->> '$.recipient.roleId'=?
          AND d.value_json ->> '$.recipient.worldId'=? AND d.value_json ->> '$.recipient.deviceId'=?
          AND d.value_json ->> '$.recipient.instanceId'=?
          AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
          AND (a.id IS NULL OR a.value_json ->> '$.offeredTo.roleId'=d.value_json ->> '$.recipient.roleId')`;

        const gapStmt = db.prepare(`SELECT min(m.commit_sequence) AS seq FROM current_rows m
          JOIN json_each(m.value_json, '$.recipients') r
          LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
            AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
            AND (d.value_json ->> '$.recipient.roleId', d.value_json ->> '$.recipient.worldId',
                 d.value_json ->> '$.recipient.deviceId', d.value_json ->> '$.recipient.instanceId') =
                (r.value ->> '$.roleId', r.value ->> '$.worldId', r.value ->> '$.deviceId', r.value ->> '$.instanceId')
          ${assignmentOrigin}
          WHERE m.domain='conversations.message' AND (a.id IS NULL OR a.value_json ->> '$.offeredTo.roleId'=r.value ->> '$.roleId')
          AND (r.value ->> '$.roleId', r.value ->> '$.worldId',
            r.value ->> '$.deviceId', r.value ->> '$.instanceId')=(?,?,?,?)
            AND d.value_json ->> '$.status' IS NOT 'consumed'`);

        const lastStmt = db.prepare(`SELECT max(m.commit_sequence) AS seq ${mailRows}
          AND m.commit_sequence > ? AND (? IS NULL OR m.commit_sequence < ?)`);

        const rawRoleRow = db.prepare("SELECT id FROM current_rows WHERE domain='organization.role' AND id IN ('raw','ceo') ORDER BY CASE id WHEN 'raw' THEN 0 ELSE 1 END LIMIT 1").get();
        const rawId = rawRoleRow ? String(rawRoleRow.id) : 'raw';
        const tg0 = performance.now();
        const gapRes = gapStmt.get(rawId, rawId, ws.world_id, ws.device_id, ws.instance_id);
        const gapMs = performance.now() - tg0;

        const tl0 = performance.now();
        const lastInterleaved = lastStmt.get(rawId, ws.world_id, ws.device_id, ws.instance_id, 0, gapRes?.seq ?? null, gapRes?.seq ?? null);
        const lastInterleavedMs = performance.now() - tl0;

        diagOut.advanceMailPositionGapVsLast.push({
          tier,
          msgCount: meta.counts.msgCount,
          gapMs: Number(gapMs.toFixed(2)),
          gapSeq: gapRes?.seq ?? null,
          lastInterleavedMs: Number(lastInterleavedMs.toFixed(2)),
          lastSeq: lastInterleaved?.seq ?? null,
        });
        if (verbose) {
          console.log(`[diag] advanceMailPosition ${tier}: gap=${gapMs.toFixed(2)}ms (seq=${gapRes?.seq}), lastInterleaved=${lastInterleavedMs.toFixed(2)}ms`);
        }
      } finally {
        db.close();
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
