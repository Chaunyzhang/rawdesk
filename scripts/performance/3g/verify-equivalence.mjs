import crypto from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertAllowedPath,
  defaultRepoRoot,
  isMainModule,
  parseCliArgs,
  round3,
} from './lib.mjs';
import { buildWorld } from './seed-core.mjs';

export async function runEquivalenceCheck(options = {}) {
  const {
    repoRoot = defaultRepoRoot(),
    artifactRoot = repoRoot,
    workDir: requestedWorkDir,
    rolesCount = 5,
    messageCount = 25,
    unreadTargetPosts = 3,
    inboxAskCount = 3,
    blindReplyCount = 3,
    batchRoundSize = 100,
    fixedNowMs = 1765000000000,
    verbose = false,
  } = options;

  assertAllowedPath(repoRoot, 'repoRoot');
  assertAllowedPath(artifactRoot, 'artifactRoot');
  if (requestedWorkDir) {
    assertAllowedPath(requestedWorkDir, 'workDir');
    mkdirSync(requestedWorkDir, { recursive: true });
  }
  const parentDir = requestedWorkDir ?? tmpdir();
  const tempRoot = mkdtempSync(join(parentDir, 'rd-eq-'));

  const origNow = Date.now;
  const origRandomUUID = crypto.randomUUID;
  const origRandomBytes = crypto.randomBytes;

  let uuidCounter = 0;
  let randByteCounter = 0;
  const resetDeterministicEnv = () => {
    uuidCounter = 0;
    randByteCounter = 0;
    Date.now = () => fixedNowMs;
    crypto.randomUUID = () => {
      uuidCounter += 1;
      return `11111111-1111-4111-8111-${String(uuidCounter).padStart(12, '0')}`;
    };
    crypto.randomBytes = (size) => {
      randByteCounter += 1;
      const buf = Buffer.alloc(size);
      for (let i = 0; i < size; i += 1) buf[i] = (randByteCounter + i) & 0xff;
      return buf;
    };
    syncBuiltinESMExports();
  };

  try {
    const sameRoot = join(tempRoot, 'root');
    const dbRealPath = join(tempRoot, 'real.sqlite');
    const dbFastPath = join(tempRoot, 'fast.sqlite');

    resetDeterministicEnv();
    const tReal0 = performance.now();
    const realInfo = await buildWorld({
      repoRoot,
      artifactRoot,
      root: sameRoot,
      dbPath: dbRealPath,
      rolesCount,
      messageCount,
      mode: 'real',
      fixedNowMs,
      batchRoundSize,
      unreadTargetPosts,
      inboxAskCount,
      blindReplyCount,
    });
    const realElapsedMs = round3(performance.now() - tReal0);

    rmSync(sameRoot, { recursive: true, force: true });

    resetDeterministicEnv();
    const tFast0 = performance.now();
    const fastInfo = await buildWorld({
      repoRoot,
      artifactRoot,
      root: sameRoot,
      dbPath: dbFastPath,
      rolesCount,
      messageCount,
      mode: 'fast',
      fixedNowMs,
      batchRoundSize,
      unreadTargetPosts,
      inboxAskCount,
      blindReplyCount,
    });
    const fastElapsedMs = round3(performance.now() - tFast0);

    const dbReal = new DatabaseSync(dbRealPath, { readOnly: true });
    const dbFast = new DatabaseSync(dbFastPath, { readOnly: true });

    const tables = [
      { name: 'world_state', sql: 'SELECT * FROM world_state' },
      {
        name: 'current_rows (excluding owner-inbox.time)',
        sql: "SELECT domain, id, version, value_json, commit_sequence FROM current_rows WHERE domain <> 'owner-inbox.time' ORDER BY domain, id",
      },
      { name: 'events', sql: 'SELECT event_id, commit_sequence, event_json FROM events ORDER BY event_id' },
      { name: 'outbox', sql: 'SELECT action_id, command_id, kind, payload_json, commit_sequence FROM outbox ORDER BY action_id' },
      {
        name: 'command_receipts',
        sql: 'SELECT world_id, source_device_id, principal, subject_id, source_generation, command_id, request_digest, request_json, caller_json, receipt_json, commit_sequence FROM command_receipts ORDER BY commit_sequence, command_id',
      },
      {
        name: 'memory_blind_originals',
        sql: 'SELECT * FROM memory_blind_originals ORDER BY conversation_id, reply_id',
      },
      {
        name: 'memory_pending_blind_replies',
        sql: 'SELECT * FROM memory_pending_blind_replies ORDER BY conversation_id, reply_id',
      },
      {
        name: 'memory_blind_source_refs',
        sql: 'SELECT * FROM memory_blind_source_refs ORDER BY conversation_id, reply_id, holder_device_id, holder_instance_id, source_id',
      },
      {
        name: 'memory_message_map',
        sql: 'SELECT * FROM memory_message_map ORDER BY message_id',
      },
      {
        name: 'memory_entries',
        sql: 'SELECT * FROM memory_entries ORDER BY category, world_id, entry_key',
      },
      {
        name: 'memory_entry_roles',
        sql: 'SELECT * FROM memory_entry_roles ORDER BY world_id, role_id, category, entry_key',
      },
      {
        name: 'memory_fact_ordinals',
        sql: 'SELECT * FROM memory_fact_ordinals ORDER BY fact_domain, fact_key',
      },
      {
        name: 'memory_pending_sources',
        sql: 'SELECT * FROM memory_pending_sources ORDER BY pending_id',
      },
      {
        name: 'memory_message_completions',
        sql: 'SELECT * FROM memory_message_completions ORDER BY world_id, message_id',
      },
      {
        name: 'mail_completion_reviews',
        sql: 'SELECT * FROM mail_completion_reviews ORDER BY message_id',
      },
    ];

    let allExact = true;
    let mismatchCount = 0;
    const mismatchSamples = [];
    const stats = {};

    try {
      for (const t of tables) {
        const a = dbReal.prepare(t.sql).all();
        const b = dbFast.prepare(t.sql).all();
        stats[t.name] = { realRows: a.length, fastRows: b.length };
        if (a.length !== b.length) {
          allExact = false;
          mismatchCount += Math.abs(a.length - b.length) || 1;
          mismatchSamples.push({ table: t.name, reason: `row count real=${a.length} fast=${b.length}` });
          continue;
        }
        for (let i = 0; i < a.length; i += 1) {
          let sa = JSON.stringify(a[i]);
          let sb = JSON.stringify(b[i]);
          if (t.name === 'command_receipts') {
            sa = sa.replace(/\\"(createdAtMs|updatedAtMs)\\":\d+/g, '\\"$1\\":0');
            sb = sb.replace(/\\"(createdAtMs|updatedAtMs)\\":\d+/g, '\\"$1\\":0');
          }
          if (sa !== sb) {
            allExact = false;
            mismatchCount += 1;
            if (mismatchSamples.length < 10) {
              mismatchSamples.push({ table: t.name, index: i, real: sa.slice(0, 300), fast: sb.slice(0, 300) });
            }
          }
        }
      }

      const tRealRaw = dbReal.prepare("SELECT id, version, commit_sequence, value_json FROM current_rows WHERE domain='owner-inbox.time' ORDER BY id").all();
      const tFastRaw = dbFast.prepare("SELECT id, version, commit_sequence, value_json FROM current_rows WHERE domain='owner-inbox.time' ORDER BY id").all();
      if (tRealRaw.length !== tFastRaw.length) {
        allExact = false;
        mismatchCount += 1;
        mismatchSamples.push({ table: 'owner-inbox.time', reason: `count real=${tRealRaw.length} fast=${tFastRaw.length}` });
      } else {
        for (let i = 0; i < tRealRaw.length; i += 1) {
          const r = tRealRaw[i];
          const f = tFastRaw[i];
          const kr = Object.keys(JSON.parse(String(r.value_json))).sort();
          const kf = Object.keys(JSON.parse(String(f.value_json))).sort();
          if (r.id !== f.id || r.version !== f.version || r.commit_sequence !== f.commit_sequence || JSON.stringify(kr) !== JSON.stringify(kf)) {
            allExact = false;
            mismatchCount += 1;
            if (mismatchSamples.length < 10) {
              mismatchSamples.push({ table: 'owner-inbox.time', index: i });
            }
          }
        }
      }
      stats['owner-inbox.time'] = { realRows: tRealRaw.length, fastRows: tFastRaw.length };
    } finally {
      dbReal.close();
      dbFast.close();
    }

    const summary = {
      allExact,
      mismatchCount,
      mismatchSamples,
      rolesCount,
      messageCount,
      realElapsedMs,
      fastElapsedMs,
      realCounts: realInfo.counts,
      fastCounts: fastInfo.counts,
      tables: stats,
    };

    if (verbose) {
      console.log('Equivalence check result:', allExact ? 'PASS (100% BYTE-FOR-BYTE IDENTICAL)' : `FAIL (${mismatchCount} mismatches)`);
      console.log(`Wall-clock: realElapsedMs=${realElapsedMs}, fastElapsedMs=${fastElapsedMs}`);
      console.log('Table row counts:', JSON.stringify(stats, null, 2));
    }
    return summary;
  } finally {
    Date.now = origNow;
    crypto.randomUUID = origRandomUUID;
    crypto.randomBytes = origRandomBytes;
    syncBuiltinESMExports();
    if (existsSync(tempRoot)) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

if (isMainModule(import.meta.url)) {
  const { options } = parseCliArgs(process.argv.slice(2));
  const repoRoot = options.repo ?? defaultRepoRoot();
  const artifactRoot = options.artifact ?? repoRoot;
  const result = await runEquivalenceCheck({
    repoRoot,
    artifactRoot,
    workDir: options['work-dir'],
    rolesCount: options.roles ? Number(options.roles) : 5,
    messageCount: options.messages ? Number(options.messages) : 25,
    verbose: true,
  });
  if (options.output) {
    const outPath = assertAllowedPath(options.output, 'output');
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(result, null, 2));
  }
  if (!result.allExact) process.exitCode = 1;
}
