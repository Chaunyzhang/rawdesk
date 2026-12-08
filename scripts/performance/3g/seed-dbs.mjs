import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertAllowedPath,
  defaultRepoRoot,
  isMainModule,
  parseCliArgs,
  readDatabaseMetrics,
} from './lib.mjs';
import { buildWorld } from './seed-core.mjs';

export const DEFAULT_TIERS = Object.freeze([
  { name: '1k-5', messageCount: 1000, rolesCount: 5 },
  { name: '1k-50', messageCount: 1000, rolesCount: 50 },
  { name: '1k-500', messageCount: 1000, rolesCount: 500 },
  { name: '100k-5', messageCount: 100000, rolesCount: 5 },
  { name: '100k-50', messageCount: 100000, rolesCount: 50 },
  { name: '100k-500', messageCount: 100000, rolesCount: 500 },
  // Offline backlog cell: one role stopped for an eight-hour shift, a letter every five minutes.
  { name: '100k-50-offline', messageCount: 100000, rolesCount: 50, offlineBacklog: 96 },
]);

const OFFLINE_BACKLOG = 96;

export function parseTierSpec(spec) {
  if (typeof spec === 'object' && spec !== null) {
    const messageCount = Number(spec.messageCount);
    const rolesCount = Number(spec.rolesCount);
    if (!Number.isFinite(messageCount) || !Number.isFinite(rolesCount)) {
      throw new Error(`Invalid tier object: ${JSON.stringify(spec)}`);
    }
    return {
      name: String(spec.name ?? `${messageCount}-${rolesCount}`), messageCount, rolesCount,
      ...(spec.offlineBacklog && { offlineBacklog: Number(spec.offlineBacklog) }),
    };
  }
  const s = String(spec).trim();
  const preset = DEFAULT_TIERS.find(t => t.name === s);
  if (preset) return { ...preset };
  const match = s.match(/^_?(\d+(?:\.\d+)?)(k|K)?[-:](\d+)(-offline)?$/);
  if (!match) {
    throw new Error(`Invalid tier spec "${s}" (expected e.g. 1k-5, 100k-500, 40-5 or 1k-50-offline)`);
  }
  const rawMsgs = Number(match[1]);
  const msgCount = Math.round(match[2] ? rawMsgs * 1000 : rawMsgs);
  const rolesCount = Number(match[3]);
  return { name: s, messageCount: msgCount, rolesCount, ...(match[4] && { offlineBacklog: OFFLINE_BACKLOG }) };
}

export async function seedTierDatabases(options) {
  const {
    repoRoot = defaultRepoRoot(),
    artifactRoot = repoRoot,
    dbDir,
    tiers = DEFAULT_TIERS,
    mode = 'fast',
    batchRoundSize,
    unreadTargetPosts = 5,
    inboxAskCount,
    blindReplyCount,
    verbose = true,
  } = options;

  if (!dbDir) throw new Error('seedTierDatabases requires dbDir');
  assertAllowedPath(repoRoot, 'repoRoot');
  assertAllowedPath(artifactRoot, 'artifactRoot');
  assertAllowedPath(dbDir, 'dbDir');
  mkdirSync(dbDir, { recursive: true });

  const resolvedTiers = tiers.map(parseTierSpec);
  const results = [];

  for (const tier of resolvedTiers) {
    const tierDir = join(dbDir, tier.name);
    if (existsSync(tierDir)) rmSync(tierDir, { recursive: true, force: true });
    mkdirSync(tierDir, { recursive: true });
    const root = join(tierDir, 'root');
    const dbPath = join(tierDir, 'world.sqlite');
    const effectiveBatchSize = batchRoundSize ?? (tier.messageCount >= 100000 ? 20 : 10);
    const t0 = performance.now();
    if (verbose) {
      console.log(`[seed] Starting ${tier.name} (messages=${tier.messageCount}, roles=${tier.rolesCount})...`);
    }
    const info = await buildWorld({
      repoRoot,
      artifactRoot,
      root,
      dbPath,
      rolesCount: tier.rolesCount,
      messageCount: tier.messageCount,
      mode,
      batchRoundSize: effectiveBatchSize,
      unreadTargetPosts,
      ...(tier.offlineBacklog && { offlineBacklog: tier.offlineBacklog }),
      ...(inboxAskCount !== undefined && { inboxAskCount }),
      ...(blindReplyCount !== undefined && { blindReplyCount }),
      verbose,
    });
    const elapsedMs = performance.now() - t0;

    const db = new DatabaseSync(dbPath, { readOnly: true });
    let dbMetrics;
    try {
      dbMetrics = readDatabaseMetrics(db, dbPath);
    } finally {
      db.close();
    }

    const meta = {
      ...tier,
      recipe: {
        mode,
        batchRoundSize: effectiveBatchSize,
        unreadTargetPosts,
        inboxAskCount: inboxAskCount ?? null,
        blindReplyCount: blindReplyCount ?? null,
        offlineBacklog: tier.offlineBacklog ?? 0,
      },
      tail: info.tail,
      ...(info.offline && { offline: info.offline }),
      world: info.world,
      instance: info.instance,
      accountRef: info.accountRef,
      office: info.office,
      repo: info.repo,
      finalWatermark: dbMetrics.finalWatermark,
      counts: dbMetrics.counts,
      byDomain: dbMetrics.byDomain,
      dbBytes: dbMetrics.dbBytes,
      walBytes: dbMetrics.walBytes,
      shmBytes: dbMetrics.shmBytes,
      sizeMb: dbMetrics.sizeMb,
      seedElapsedMs: Math.round(elapsedMs),
    };
    writeFileSync(join(tierDir, 'meta.json'), JSON.stringify(meta, null, 2));
    if (verbose) {
      console.log(`[seed] Done ${tier.name} in ${(elapsedMs / 1000).toFixed(2)}s | size=${meta.sizeMb}MB (${meta.dbBytes}B, wal=${meta.walBytes}B) |`, JSON.stringify(meta.counts));
    }
    results.push(meta);
  }

  return results;
}

if (isMainModule(import.meta.url)) {
  const { options, positionals } = parseCliArgs(process.argv.slice(2), ['tier', 'tiers']);
  const repoRoot = options.repo ?? defaultRepoRoot();
  const artifactRoot = options.artifact ?? repoRoot;
  const workDir = options['work-dir'];
  const dbDir = options['db-dir'] ?? (workDir ? join(workDir, 'dbs') : null);
  if (!dbDir) {
    console.error('Usage: node scripts/performance/3g/seed-dbs.mjs --work-dir <dir> [--db-dir <dir>] [--tier <spec>] [--repo <path>] [--artifact <path>]');
    process.exit(2);
  }
  const tierArgs = [...(options.tiers ?? []), ...(options.tier ?? []), ...positionals].filter(t => t !== 'all');
  const tiers = tierArgs.length ? tierArgs.map(parseTierSpec) : DEFAULT_TIERS;
  const results = await seedTierDatabases({
    repoRoot,
    artifactRoot,
    dbDir,
    tiers,
    ...(options['batch-round-size'] && { batchRoundSize: Number(options['batch-round-size']) }),
    ...(options['unread-target-posts'] && { unreadTargetPosts: Number(options['unread-target-posts']) }),
    ...(options['inbox-ask-count'] && { inboxAskCount: Number(options['inbox-ask-count']) }),
    ...(options['blind-reply-count'] && { blindReplyCount: Number(options['blind-reply-count']) }),
    verbose: !options.quiet,
  });
  if (options.output) {
    const outPath = assertAllowedPath(options.output, 'output');
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify({ dbDir, seeded: results }, null, 2));
  }
}
