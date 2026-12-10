import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { arch, cpus, freemem, loadavg, platform, release, totalmem, uptime } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { identify } from '../../test-3f-performance.mjs';

const FORBIDDEN_PROBE_PATTERN = /[\\/]task-plan-s4b[\\/]\u5b9e\u6d4b(?:[\\/]|$)/;

export class ForbiddenProbePathError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ForbiddenProbePathError';
  }
}

export class ArtifactIdentityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ArtifactIdentityError';
  }
}

export class ArtifactTamperedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ArtifactTamperedError';
  }
}

export function defaultRepoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
}

function realpathAncestor(targetPath) {
  let cur = resolve(targetPath);
  const suffix = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    suffix.unshift(basename(cur));
    cur = parent;
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur;
  return suffix.length ? join(realBase, ...suffix) : realBase;
}

export function assertAllowedPath(targetPath, label = 'path') {
  if (!targetPath) return targetPath;
  const resolved = resolve(String(targetPath));
  const realResolved = realpathAncestor(resolved);
  for (const candidate of [String(targetPath), resolved, realResolved]) {
    if (FORBIDDEN_PROBE_PATTERN.test(candidate)) {
      throw new ForbiddenProbePathError(
        `Refusing ${label} inside forbidden historical probe directory: ${candidate}`,
      );
    }
  }
  return resolved;
}

export function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  return realpathAncestor(process.argv[1]) === realpathAncestor(fileURLToPath(metaUrl));
}

export function parseCliArgs(argv, multiValueKeys = []) {
  const multi = new Set(multiValueKeys);
  const options = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const body = token.slice(2);
    const eqIdx = body.indexOf('=');
    let key;
    let value;
    if (eqIdx >= 0) {
      key = body.slice(0, eqIdx);
      value = body.slice(eqIdx + 1);
    } else {
      key = body;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i += 1;
      } else {
        value = true;
      }
    }
    if (multi.has(key)) {
      const items = String(value).split(',').map(s => s.trim()).filter(Boolean);
      options[key] = [...(options[key] ?? []), ...items];
    } else {
      options[key] = value;
    }
  }
  return { options, positionals };
}

export function resolvePathArg(value, baseDir) {
  if (!value) return undefined;
  return isAbsolute(value) ? resolve(value) : resolve(baseDir ?? process.cwd(), value);
}

export const ENGINE_MODULE_PATHS = Object.freeze({
  worldDb: 'packages/sqlite-store/target/src/world-db.js',
  writerMod: 'packages/sqlite-store/target/src/writer.js',
  groupRead: 'packages/sqlite-store/target/src/group-read.js',
  roleActivityRead: 'packages/sqlite-store/target/src/role-activity-read.js',
  executeMod: 'packages/command-runtime/target/src/execute.js',
  accountCommands: 'packages/command-runtime/target/src/account-commands.js',
  admitRound: 'packages/command-runtime/target/src/admit-round.js',
  assignmentCommands: 'packages/command-runtime/target/src/assignment-commands.js',
  collaborationPorts: 'packages/command-runtime/target/src/collaboration-ports.js',
  groupCommands: 'packages/command-runtime/target/src/group-commands.js',
  inboxCommands: 'packages/command-runtime/target/src/inbox-commands.js',
  organizationCommands: 'packages/command-runtime/target/src/organization-commands.js',
  sessionCaller: 'packages/command-runtime/target/src/session-caller.js',
  serverMod: 'apps/engine/target/src/server.js',
  worldCommands: 'apps/engine/target/src/execution/world-commands.js',
  wakeMod: 'apps/engine/target/src/execution/wake.js',
  roundConfig: 'apps/engine/target/src/execution/round-config.js',
  roleInput: 'apps/engine/target/src/execution/role-input.js',
  prepareRoundMod: 'apps/engine/target/src/execution/prepare-round.js',
  roundPrep: 'apps/engine/target/src/execution/round-preparation.js',
  roundAdmission: 'apps/engine/target/src/execution/round-admission.js',
  dispatchMod: 'apps/engine/target/src/execution/dispatch.js',
  ingestMod: 'apps/engine/target/src/execution/ingest.js',
  interveneMod: 'apps/engine/target/src/execution/intervene.js',
  roundActivity: 'apps/engine/target/src/execution/round-activity.js',
  triggersMod: 'apps/engine/target/src/execution/triggers.js',
  consumeFinal: 'apps/engine/target/src/memory/consume-final.js',
  finalCollection: 'apps/engine/target/src/runtime/final-collection.js',
  mailEvidenceMod: 'apps/engine/target/src/memory/mail-evidence.js',
  worldViews: 'apps/engine/target/src/runtime/world-views.js',
  roundUpdatesMod: 'apps/engine/target/src/runtime/round-updates.js',
  roleActivityView: 'packages/search-views/target/src/role-activity.js',
  inboxPageMod: 'packages/search-views/target/src/inbox-page.js',
  mailMod: 'packages/domains/wakeups/target/src/mail.js',
  deliveryMod: 'packages/domains/conversations/target/src/delivery.js',
  attemptMod: 'packages/domains/occupancy/target/src/attempt.js',
  appliedSettingsMod: 'packages/domains/occupancy/target/src/applied-settings.js',
  grantMod: 'packages/domains/privacy/target/src/grant.js',
  originalsMod: 'packages/domains/memory/target/src/originals.js',
  membersMod: 'packages/domains/conversations/target/src/members.js',
  worldMod: 'packages/domains/organization/target/src/world.js',
  orgMod: 'packages/domains/organization/target/src/org.js',
  companyLikeMod: 'packages/domains/organization/target/test/fixtures/company-like.js',
});

export function resolveArtifactModulePath(artifactRoot, relPath) {
  const root = assertAllowedPath(artifactRoot, 'artifactRoot');
  const p = join(root, relPath);
  if (existsSync(p)) return p;
  throw new ArtifactIdentityError(`Missing built artifact module ${relPath} under ${artifactRoot}`);
}

export async function identifyArtifact(artifactRoot, options = {}) {
  const root = assertAllowedPath(artifactRoot, 'artifactRoot');
  if (!existsSync(root)) {
    throw new ArtifactIdentityError(`Artifact root does not exist: ${root}`);
  }
  const { expectedRevision } = options;
  let candidate;
  try {
    candidate = await identify(root);
  } catch (error) {
    throw new ArtifactIdentityError(error.message);
  }
  const resolvedRevision = candidate.revision;
  if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== '') {
    if (!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(expectedRevision)) {
      throw new ArtifactIdentityError(
        `Invalid revision "${expectedRevision}": expected exact full 40- or 64-char hex SHA`,
      );
    }
    if (expectedRevision !== resolvedRevision) {
      throw new ArtifactIdentityError(
        `Revision mismatch for ${root}: expected=${expectedRevision}, actual=${resolvedRevision}`,
      );
    }
  }

  return {
    artifactRoot: root,
    artifactDigest: candidate.artifactDigest,
    expectedRevision: expectedRevision ?? null,
    resolvedRevision,
    revisionMatch: expectedRevision ? expectedRevision === resolvedRevision : true,
  };
}

export function assertSameArtifactIdentity(beforeIdentity, afterIdentity) {
  if (!beforeIdentity || !afterIdentity) {
    throw new ArtifactIdentityError('Missing before/after artifact identity snapshot');
  }
  if (beforeIdentity.artifactDigest !== afterIdentity.artifactDigest) {
    throw new ArtifactTamperedError(
      `Artifact modified during run: before=${beforeIdentity.artifactDigest} after=${afterIdentity.artifactDigest}`,
    );
  }
  if (beforeIdentity.resolvedRevision !== afterIdentity.resolvedRevision) {
    throw new ArtifactTamperedError(
      `Artifact revision changed during run: before=${beforeIdentity.resolvedRevision} after=${afterIdentity.resolvedRevision}`,
    );
  }
}

export async function loadEngineModules(artifactRoot = defaultRepoRoot()) {
  const root = assertAllowedPath(artifactRoot, 'artifactRoot');
  const keys = Object.keys(ENGINE_MODULE_PATHS);
  const loaded = await Promise.all(
    keys.map(key => import(pathToFileURL(resolveArtifactModulePath(root, ENGINE_MODULE_PATHS[key])).href)),
  );
  const modules = { artifactRoot: root };
  for (let i = 0; i < keys.length; i += 1) {
    modules[keys[i]] = loaded[i];
  }
  return modules;
}

export function round3(n) {
  return Number(n.toFixed(3));
}

export function percentiles(values, { round = true } = {}) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pick = p => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const fmt = round ? round3 : x => x;
  return {
    n: sorted.length,
    min: fmt(sorted[0]),
    p50: fmt(pick(0.5)),
    p95: fmt(pick(0.95)),
    p99: fmt(pick(0.99)),
    max: fmt(sorted[sorted.length - 1]),
    mean: fmt(sum / sorted.length),
  };
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function captureLoadSnapshot() {
  const load = loadavg();
  return {
    at: new Date().toISOString(),
    loadavg: load,
    freeMemMB: Number((freemem() / (1024 * 1024)).toFixed(2)),
    uptimeSeconds: Math.round(uptime()),
    uptimeText: `loadavg=${load.map(x => x.toFixed(2)).join(',')}`,
  };
}

export function captureHostEnvironment() {
  const cpuList = cpus();
  return {
    platform: platform(),
    arch: arch(),
    release: release(),
    nodeVersion: process.version,
    cpuModel: cpuList[0]?.model ?? 'unknown',
    cpuCount: cpuList.length,
    totalMemMB: Number((totalmem() / (1024 * 1024)).toFixed(2)),
  };
}

export function deterministicUuids(prefix = '00000000-0000-4000-8000-') {
  let n = 0;
  return () => {
    n += 1;
    return prefix + String(n).padStart(12, '0');
  };
}

export function setupInstanceRoot(root, instance, executionConfig) {
  assertAllowedPath(root, 'instanceRoot');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: 'bench-key' }));
  const office = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const repo = { ownerDeviceId: instance.deviceId, rootId: 'repo', relativePath: '.' };
  writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([
    { ...office, localPath: join(root, 'office') },
    { ...repo, localPath: join(root, 'repo') },
  ]));
  mkdirSync(join(root, 'office'), { recursive: true });
  mkdirSync(join(root, 'repo'), { recursive: true });
  const profile = {
    driverId: 'claude',
    executable: process.execPath,
    configDir: join(root, 'account'),
    driverVersion: '2.1.0',
    model: 'claude-sonnet-4-5',
    currency: 'USD',
    estimatedMicros: 0,
    estimateSource: 'bench',
    windows: [],
    ...executionConfig,
  };
  mkdirSync(profile.configDir, { recursive: true });
  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    accounts: { official: profile },
  }));
  return { office, repo, profile };
}

export function readDatabaseMetrics(db, dbPath) {
  const count = (sql, ...args) => Number(db.prepare(sql).get(...args)?.n ?? 0);
  const byDomain = Object.fromEntries(
    db.prepare('SELECT domain, count(*) AS n FROM current_rows GROUP BY domain')
      .all()
      .map(r => [String(r.domain), Number(r.n)]),
  );
  const blindCount = count('SELECT count(*) AS n FROM memory_blind_originals');
  // Letters count by distinct message ID in memory; processed letters have no transport rows left.
  const msgCount = count('SELECT count(*) AS n FROM memory_message_map');
  const sentDeliveries = count('SELECT coalesce(sum(json_array_length(recipients_json)), 0) AS n FROM memory_message_map');
  const completedCount = count('SELECT count(*) AS n FROM memory_message_completions');
  const totalRows = count('SELECT count(*) AS n FROM current_rows');
  const eventCount = count('SELECT count(*) AS n FROM events');
  const finalWatermark = count('SELECT commit_sequence AS n FROM world_state WHERE singleton=1');
  const dbBytes = dbPath && existsSync(dbPath) ? statSync(dbPath).size : 0;
  const walPath = dbPath ? `${dbPath}-wal` : null;
  const shmPath = dbPath ? `${dbPath}-shm` : null;
  const walBytes = walPath && existsSync(walPath) ? statSync(walPath).size : 0;
  const shmBytes = shmPath && existsSync(shmPath) ? statSync(shmPath).size : 0;

  return {
    dbBytes,
    walBytes,
    shmBytes,
    sizeMb: Number((dbBytes / (1024 * 1024)).toFixed(2)),
    finalWatermark,
    counts: {
      msgCount,
      delivCount: sentDeliveries,
      completedCount,
      inFlightCount: byDomain['conversations.message'] ?? 0,
      inFlightDeliveryCount: byDomain['conversations.delivery'] ?? 0,
      blindCount,
      inboxCount: byDomain['owner-inbox.item'] ?? 0,
      roleCount: byDomain['organization.role'] ?? 0,
      originalsCount: byDomain['memory.original'] ?? 0,
      relationsCount: (byDomain['memory.relation'] ?? 0) + (byDomain['memory.originalRelation'] ?? 0),
      totalRows,
      eventCount,
    },
    byDomain,
  };
}

export function createBatchTransactionPort(db, world, writerMod, checkWriteAuthority, options) {
  if (!writerMod?.batchWorldTransactions) {
    throw new Error('createBatchTransactionPort requires mods.writerMod.batchWorldTransactions');
  }
  return writerMod.batchWorldTransactions(db, world, checkWriteAuthority, options);
}

// ---------------------------------------------------------------------------
// Writer 4-timestamp telemetry specification (contract shared with G06 / G15)
// ---------------------------------------------------------------------------

export const WRITER_TX_OPS = Object.freeze([
  'conversation.send',
  'execution.prepare',
  'session.issue',
  'driver.consumed',
  'driver.terminal',
  'envelope.delete',
]);

export const WRITER_TIMESTAMP_FIELDS = Object.freeze([
  'beginImmediateAtMs',
  'lockAcquiredAtMs',
  'commitCalledAtMs',
  'commitReturnedAtMs',
]);

export function validateWriterSample(sample) {
  if (!sample || typeof sample !== 'object') {
    throw new Error('Writer timestamp sample must be an object');
  }
  const op = sample.op ?? sample.method;
  if (typeof op !== 'string' || !op.trim()) {
    throw new Error('Writer timestamp sample missing non-empty op/method');
  }
  const values = WRITER_TIMESTAMP_FIELDS.map(field => {
    const val = sample[field];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new Error(`Writer timestamp sample (${op}) invalid field ${field}: ${String(val)}`);
    }
    return val;
  });
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] < values[i - 1]) {
      throw new Error(
        `Writer timestamp sample (${op}) non-monotonic: ${WRITER_TIMESTAMP_FIELDS[i - 1]}=${values[i - 1]} > ${WRITER_TIMESTAMP_FIELDS[i]}=${values[i]}`,
      );
    }
  }
  return true;
}

export function computeWriterSegments(sample) {
  validateWriterSample(sample);
  const op = sample.op ?? sample.method;
  const committed = sample.committed !== false;
  return {
    op,
    committed,
    commitSequence: committed ? (sample.commitSequence ?? null) : null,
    timingSource: sample.timingSource ?? 'writer-4ts',
    beginImmediateAtMs: sample.beginImmediateAtMs,
    lockAcquiredAtMs: sample.lockAcquiredAtMs,
    commitCalledAtMs: sample.commitCalledAtMs,
    commitReturnedAtMs: sample.commitReturnedAtMs,
    waitLockMs: sample.lockAcquiredAtMs - sample.beginImmediateAtMs,
    sqlMs: sample.commitCalledAtMs - sample.lockAcquiredAtMs,
    fsyncMs: sample.commitReturnedAtMs - sample.commitCalledAtMs,
    totalMs: sample.commitReturnedAtMs - sample.beginImmediateAtMs,
    ...(sample.metadata && { metadata: sample.metadata }),
  };
}

export function aggregateWriterSamples(samples, { round = true } = {}) {
  const byOp = new Map();
  for (const raw of samples) {
    const seg = computeWriterSegments(raw);
    let bucket = byOp.get(seg.op);
    if (!bucket) {
      bucket = { committed: [], rollbacks: [] };
      byOp.set(seg.op, bucket);
    }
    if (seg.committed === false) {
      bucket.rollbacks.push(seg);
    } else {
      bucket.committed.push(seg);
    }
  }
  const aggregated = {};
  for (const [op, { committed, rollbacks }] of byOp) {
    aggregated[op] = {
      count: committed.length,
      rollbackCount: rollbacks.length,
      commitSequences: committed.map(x => x.commitSequence).filter(s => s != null),
      ...(rollbacks.length > 0 && {
        rollbacks: rollbacks.map(r => ({
          committed: false,
          commitSequence: null,
          timingSource: r.timingSource,
          waitLockMs: round ? round3(r.waitLockMs) : r.waitLockMs,
          sqlMs: round ? round3(r.sqlMs) : r.sqlMs,
          fsyncMs: round ? round3(r.fsyncMs) : r.fsyncMs,
          totalMs: round ? round3(r.totalMs) : r.totalMs,
        })),
      }),
      timingSource: committed[committed.length - 1]?.timingSource ?? rollbacks[rollbacks.length - 1]?.timingSource ?? 'writer-4ts',
      waitLockMs: percentiles(committed.map(x => x.waitLockMs), { round }),
      sqlMs: percentiles(committed.map(x => x.sqlMs), { round }),
      fsyncMs: percentiles(committed.map(x => x.fsyncMs), { round }),
      totalMs: percentiles(committed.map(x => x.totalMs), { round }),
      sqlMsRaw: percentiles(committed.map(x => x.sqlMs), { round: false }),
      totalMsRaw: percentiles(committed.map(x => x.totalMs), { round: false }),
      waitLockMsRaw: percentiles(committed.map(x => x.waitLockMs), { round: false }),
      fsyncMsRaw: percentiles(committed.map(x => x.fsyncMs), { round: false }),
    };
  }
  return aggregated;
}

export function instrumentWriterDatabase(db) {
  const origExec = db.exec.bind(db);
  let active = null;
  const completed = [];

  db.exec = function patchedExec(sql) {
    const trimmed = String(sql).trim().toUpperCase();
    if (trimmed === 'BEGIN IMMEDIATE' || trimmed === 'BEGIN') {
      const tBefore = performance.now();
      if (active) {
        if (!active.currentTx || active.currentTx.lockAcquiredAtMs !== undefined) {
          active.currentTx = { beginImmediateAtMs: tBefore, lockAcquiredAtMs: undefined };
        }
      }
      const res = origExec(sql);
      if (active?.currentTx) {
        active.currentTx.lockAcquiredAtMs = performance.now();
      }
      return res;
    }
    if (trimmed === 'COMMIT' || trimmed === 'COMMIT TRANSACTION') {
      const txState = active?.currentTx ?? null;
      const tBeforeCommit = performance.now();
      const res = origExec(sql);
      const tAfterCommit = performance.now();
      if (active && txState && txState.beginImmediateAtMs !== undefined && txState.lockAcquiredAtMs !== undefined) {
        active.txSamples.push({
          op: active.op,
          committed: true,
          timingSource: 'sqlite-exec-4ts',
          commitSequence: active.getCommitSequence ? active.getCommitSequence() : null,
          beginImmediateAtMs: txState.beginImmediateAtMs,
          lockAcquiredAtMs: txState.lockAcquiredAtMs,
          commitCalledAtMs: tBeforeCommit,
          commitReturnedAtMs: tAfterCommit,
        });
        active.currentTx = null;
      }
      return res;
    }
    if (trimmed === 'ROLLBACK' || trimmed === 'ROLLBACK TRANSACTION') {
      const txState = active?.currentTx ?? null;
      const tCalled = performance.now();
      const res = origExec(sql);
      const tReturned = performance.now();
      if (active && txState && txState.beginImmediateAtMs !== undefined) {
        active.txSamples.push({
          op: active.op,
          committed: false,
          timingSource: 'sqlite-rollback-4ts',
          commitSequence: null,
          beginImmediateAtMs: txState.beginImmediateAtMs,
          lockAcquiredAtMs: txState.lockAcquiredAtMs ?? txState.beginImmediateAtMs,
          commitCalledAtMs: tCalled,
          commitReturnedAtMs: tReturned,
        });
        active.currentTx = null;
      }
      return res;
    }
    return origExec(sql);
  };

  return {
    runTransaction(op, fn, getCommitSequence) {
      const state = { op, getCommitSequence, currentTx: null, txSamples: [] };
      const prev = active;
      active = state;
      let threw = false;
      try {
        return fn();
      } catch (error) {
        threw = true;
        throw error;
      } finally {
        active = prev;
        if (!threw) {
          for (const sample of state.txSamples) {
            completed.push(computeWriterSegments(sample));
          }
        }
      }
    },
    pushNativeSample(sample) {
      completed.push(computeWriterSegments({ ...sample, timingSource: sample.timingSource ?? 'engine-writer-4ts' }));
    },
    samples() {
      return [...completed];
    },
    restore() {
      db.exec = origExec;
    },
  };
}

// ---------------------------------------------------------------------------
// Query plan + per-statement call/row instrumentation
// ---------------------------------------------------------------------------

const SQL_CLAUSE_STOP_WORDS = new Set([
  'ON', 'WHERE', 'USING', 'SET', 'VALUES', 'ORDER', 'GROUP', 'HAVING', 'LIMIT',
  'OFFSET', 'UNION', 'ALL', 'EXCEPT', 'INTERSECT', 'WINDOW', 'RETURNING',
  'CROSS', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'NATURAL', 'JOIN',
  'AS', 'AND', 'OR', 'WHEN', 'THEN', 'ELSE', 'END', 'SELECT', 'WITH',
]);

export function parseSqlAliases(sql) {
  const cleaned = String(sql)
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""');

  const cteNames = new Set();
  for (const m of cleaned.matchAll(/(?:\bWITH(?:\s+RECURSIVE)?|,)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\)\s*)?AS\s*(?:(?:NOT\s+)?MATERIALIZED\s*)?\(/gi)) {
    cteNames.add(m[1]);
  }

  const aliasMap = new Map();
  const tokens = cleaned.match(/[A-Za-z_][A-Za-z0-9_]*|[(),;]/g) ?? [];
  const fromDepthStack = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const upper = tok.toUpperCase();
    if (tok === '(') {
      fromDepthStack.push(false);
      continue;
    }
    if (tok === ')') {
      if (fromDepthStack.length) fromDepthStack.pop();
      continue;
    }
    if (tok === ';' || (SQL_CLAUSE_STOP_WORDS.has(upper) && upper !== 'AS' && upper !== 'JOIN' && upper !== 'ON' && upper !== 'USING' && !['CROSS', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'NATURAL'].includes(upper))) {
      if (upper === 'WHERE' || upper === 'GROUP' || upper === 'ORDER' || upper === 'HAVING' || upper === 'LIMIT' || upper === 'UNION' || upper === 'INTERSECT' || upper === 'EXCEPT' || upper === 'SET' || upper === 'VALUES' || upper === 'WINDOW' || upper === 'RETURNING' || tok === ';') {
        if (fromDepthStack.length) fromDepthStack[fromDepthStack.length - 1] = false;
      }
      continue;
    }

    const topInFrom = fromDepthStack.length ? fromDepthStack[fromDepthStack.length - 1] : false;
    const isFrom = upper === 'FROM';
    const isJoin = upper === 'JOIN';
    const isCommaInFrom = tok === ',' && topInFrom;

    if (isFrom || isJoin || isCommaInFrom) {
      if (isFrom) {
        if (fromDepthStack.length === 0) fromDepthStack.push(true);
        else fromDepthStack[fromDepthStack.length - 1] = true;
      }
      const tbl = tokens[i + 1];
      if (!tbl || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tbl) || tokens[i + 2] === '(' || SQL_CLAUSE_STOP_WORDS.has(tbl.toUpperCase())) {
        continue;
      }
      aliasMap.set(tbl, tbl);
      i += 1;
      let nextIdx = i + 1;
      if (tokens[nextIdx]?.toUpperCase() === 'AS') {
        nextIdx += 1;
      }
      const maybeAlias = tokens[nextIdx];
      if (maybeAlias && /^[A-Za-z_][A-Za-z0-9_]*$/.test(maybeAlias) && !SQL_CLAUSE_STOP_WORDS.has(maybeAlias.toUpperCase())) {
        aliasMap.set(maybeAlias, tbl);
        i = nextIdx;
      }
    }
  }

  return { aliasMap, cteNames };
}

export function classifyPlanRows(planRows, sqlInfo = {}) {
  const { aliasMap, cteNames } = sqlInfo;
  const details = planRows.map(r => String(r.detail ?? r));
  const fullTableScans = [];
  const fullIndexScans = [];
  const virtualTableScans = [];
  const cteScans = [];

  for (const d of details) {
    if (/\bVIRTUAL\s+TABLE\b/i.test(d)) {
      virtualTableScans.push({ detail: d });
      continue;
    }
    const scanMatch = d.match(/\bSCAN\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+AS\s+([A-Za-z_][A-Za-z0-9_]*))?/i);
    if (!scanMatch) continue;
    const firstIdent = scanMatch[1];
    const explicitAlias = scanMatch[2];
    if (firstIdent === 'CONSTANT' || firstIdent === 'SUBQUERY' || /\bCONSTANT\s+ROW\b/i.test(d)) {
      continue;
    }

    const resolvedTable = explicitAlias ? firstIdent : (aliasMap?.get(firstIdent) ?? firstIdent);
    const alias = explicitAlias ?? (resolvedTable !== firstIdent ? firstIdent : undefined);
    const isIndexScan = /\bUSING\s+(?:COVERING\s+)?INDEX\b|\bUSING\s+INTEGER\s+PRIMARY\s+KEY\b/i.test(d);

    if (cteNames?.has(resolvedTable) || cteNames?.has(firstIdent)) {
      cteScans.push({ cte: resolvedTable, ...(alias && { alias }), detail: d });
      continue;
    }
    if (isIndexScan) {
      fullIndexScans.push({ table: resolvedTable, ...(alias && { alias }), detail: d });
    } else if (!resolvedTable.startsWith('sqlite_')) {
      fullTableScans.push({ table: resolvedTable, ...(alias && { alias }), detail: d });
    }
  }

  return {
    details,
    fullTableScans,
    fullIndexScans,
    virtualTableScans,
    cteScans,
    hasFullTableScan: fullTableScans.length > 0,
    hasFullIndexScan: fullIndexScans.length > 0,
  };
}

export function explainQuery(db, sql, params = []) {
  const stmt = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  const rows = Array.isArray(params) ? stmt.all(...params) : stmt.all(params);
  return {
    rows: rows.map(r => ({ id: Number(r.id), parent: Number(r.parent), detail: String(r.detail) })),
    ...classifyPlanRows(rows, parseSqlAliases(sql)),
  };
}

export function instrumentQueryStats(db) {
  const rawPrepare = db.prepare.bind(db);
  const bySql = new Map();

  function tableCountsMap() {
    const out = {};
    const tableRows = rawPrepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const row of tableRows) {
      const table = String(row.name);
      const quoted = `"${table.replace(/"/g, '""')}"`;
      try {
        out[table] = Number(rawPrepare(`SELECT count(*) AS n FROM ${quoted}`).get()?.n ?? 0);
      } catch {
        out[table] = 0;
      }
    }
    return out;
  }

  let cachedTableCounts = null;
  function getEntry(rawSql) {
    const normalized = String(rawSql).replace(/\s+/g, ' ').trim();
    let entry = bySql.get(normalized);
    if (!entry) {
      entry = {
        rawSql: String(rawSql),
        sql: normalized,
        sqlInfo: parseSqlAliases(rawSql),
        calls: 0,
        rowsReturned: 0,
        rowsModified: 0,
        totalTimeMs: 0,
        plan: null,
      };
      bySql.set(normalized, entry);
    }
    return entry;
  }

  function ensurePlanOnFirstExecution(entry, args) {
    if (entry.plan !== null) return;
    if (/^(?:EXPLAIN|PRAGMA|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|CREATE|DROP|ALTER)\b/i.test(entry.sql)) {
      entry.plan = { details: [], fullTableScans: [], fullIndexScans: [], virtualTableScans: [], cteScans: [], hasFullTableScan: false, hasFullIndexScan: false };
      return;
    }
    const explainRows = rawPrepare(`EXPLAIN QUERY PLAN ${entry.rawSql}`).all(...args);
    entry.plan = classifyPlanRows(explainRows, entry.sqlInfo);
  }

  db.prepare = function patchedPrepare(sql) {
    const stmt = rawPrepare(sql);
    const entry = getEntry(sql);
    return {
      all(...args) {
        ensurePlanOnFirstExecution(entry, args);
        const t0 = performance.now();
        const rows = stmt.all(...args);
        entry.totalTimeMs += performance.now() - t0;
        entry.calls += 1;
        entry.rowsReturned += rows.length;
        return rows;
      },
      get(...args) {
        ensurePlanOnFirstExecution(entry, args);
        const t0 = performance.now();
        const row = stmt.get(...args);
        entry.totalTimeMs += performance.now() - t0;
        entry.calls += 1;
        if (row !== undefined) entry.rowsReturned += 1;
        return row;
      },
      run(...args) {
        ensurePlanOnFirstExecution(entry, args);
        const t0 = performance.now();
        const info = stmt.run(...args);
        entry.totalTimeMs += performance.now() - t0;
        entry.calls += 1;
        entry.rowsModified += Number(info?.changes ?? 0);
        return info;
      },
      *iterate(...args) {
        ensurePlanOnFirstExecution(entry, args);
        entry.calls += 1;
        const t0 = performance.now();
        try {
          for (const row of stmt.iterate(...args)) {
            entry.rowsReturned += 1;
            yield row;
          }
        } finally {
          entry.totalTimeMs += performance.now() - t0;
        }
      },
      columns: () => stmt.columns(),
      setAllowBareNamedParameters: v => stmt.setAllowBareNamedParameters(v),
      setAllowUnknownNamedParameters: v => stmt.setAllowUnknownNamedParameters(v),
      setReadBigInts: v => stmt.setReadBigInts(v),
      setReturnArrays: v => stmt.setReturnArrays(v),
      close: () => stmt.close(),
    };
  };

  return {
    reset() {
      for (const e of bySql.values()) {
        e.calls = 0;
        e.rowsReturned = 0;
        e.rowsModified = 0;
        e.totalTimeMs = 0;
        e.plan = null;
      }
      cachedTableCounts = null;
    },
    snapshot() {
      if (!cachedTableCounts) cachedTableCounts = tableCountsMap();
      const queries = [];
      let totalCalls = 0;
      let totalRowsReturned = 0;
      let totalRowsModified = 0;
      let estimatedFullScanRowsVisited = 0;
      let fullIndexScanQueryCount = 0;
      const fullScanTables = new Set();
      const fullIndexScanTables = new Set();

      for (const e of bySql.values()) {
        if (e.calls === 0) continue;
        totalCalls += e.calls;
        totalRowsReturned += e.rowsReturned;
        totalRowsModified += e.rowsModified;
        const plan = e.plan ?? { details: [], fullTableScans: [], fullIndexScans: [], virtualTableScans: [], cteScans: [], hasFullTableScan: false, hasFullIndexScan: false };
        for (const scan of plan.fullTableScans) {
          fullScanTables.add(scan.table);
          estimatedFullScanRowsVisited += (cachedTableCounts[scan.table] ?? 0) * e.calls;
        }
        if (plan.hasFullIndexScan) {
          fullIndexScanQueryCount += 1;
          for (const idxScan of plan.fullIndexScans) {
            fullIndexScanTables.add(idxScan.table);
          }
        }
        queries.push({
          sqlPreview: e.sql.length > 180 ? `${e.sql.slice(0, 177)}...` : e.sql,
          calls: e.calls,
          rowsReturned: e.rowsReturned,
          rowsModified: e.rowsModified,
          totalTimeMs: round3(e.totalTimeMs),
          hasFullTableScan: plan.hasFullTableScan,
          fullTableScans: plan.fullTableScans,
          hasFullIndexScan: plan.hasFullIndexScan,
          fullIndexScans: plan.fullIndexScans,
          ...(plan.virtualTableScans.length > 0 && { virtualTableScans: plan.virtualTableScans }),
          planDetails: plan.details,
        });
      }
      queries.sort((a, b) => b.totalTimeMs - a.totalTimeMs || b.calls - a.calls);
      return {
        queryCalls: totalCalls,
        rowsReturned: totalRowsReturned,
        rowsModified: totalRowsModified,
        fullScanTables: [...fullScanTables].sort(),
        fullIndexScanTables: [...fullIndexScanTables].sort(),
        fullIndexScanQueryCount,
        hasFullIndexScan: fullIndexScanQueryCount > 0,
        estimatedFullScanRowsVisited,
        tableCounts: cachedTableCounts,
        estimatedNote: 'estimatedFullScanRowsVisited sums sqlite_master table cardinality * calls when EXPLAIN QUERY PLAN shows a physical table SCAN without index (virtual tables excluded, aliases mapped to physical tables)',
        queries,
      };
    },
    restore() {
      db.prepare = rawPrepare;
    },
  };
}

// ---------------------------------------------------------------------------
// Frozen f280e38 before-baseline & Stage-3G contract numerical criteria
// ---------------------------------------------------------------------------

const m = (p50, p95, p99, maxRssMB, peakHeapMB) => ({
  status: 'measured',
  p50,
  p95,
  p99,
  maxRssMB,
  peakHeapMB,
});
const ss = (p50, maxRssMB, peakHeapMB) => ({
  status: 'singleSample',
  p50,
  p95: p50,
  p99: p50,
  maxRssMB,
  peakHeapMB,
});
const to = (timeoutMs = 180_000) => ({ status: 'timeout', timeoutMs, p50: null, p95: null, p99: null, maxRssMB: null, peakHeapMB: null });
const un = () => ({ status: 'untested', p50: null, p95: null, p99: null, maxRssMB: null, peakHeapMB: null });
const sub = (p50, p95, p99) => ({ status: 'measured', p50, p95, p99 });

export const STANDARD_TIERS = Object.freeze(['1k-5', '1k-50', '1k-500', '100k-5', '100k-50', '100k-500']);
// The offline backlog cell runs every operation of the matrix plus the recovery of the role that was stopped.
export const OFFLINE_CELL = Object.freeze({ tier: '100k-50-offline', op: 'offline_recovery' });

export const BEFORE_BASELINE = Object.freeze({
  revision: 'f280e38',
  platform: 'macOS arm64 / Node 24',
  tiers: {
    wake: {
      '1k-5': m(21.88, 63.42, 79.53, 133.58, 36.53),
      '1k-50': m(12.01, 30.53, 41.61, 158.95, 55.94),
      '1k-500': m(12.96, 15.69, 17.72, 160.91, 56.10),
      '100k-5': m(116.99, 193.66, 193.66, 152.77, 56.02),
      '100k-50': m(123.24, 133.85, 153.44, 159.86, 55.91),
      '100k-500': m(135.96, 462.98, 462.98, 130.39, 36.68),
    },
    read_owner_ceo: {
      '1k-5': m(126.46, 139.61, 150.30, 308.45, 55.89),
      '1k-50': m(138.24, 155.05, 156.71, 306.67, 53.37),
      '1k-500': m(124.90, 137.49, 143.71, 286.55, 57.81),
      '100k-5': to(180_000),
      '100k-50': un(),
      '100k-500': un(),
    },
    read_group0: {
      '1k-5': m(213.77, 225.00, 233.10, 262.38, 56.53),
      '1k-50': m(275.43, 292.22, 293.60, 262.98, 57.01),
      '1k-500': m(251.42, 265.68, 267.76, 250.20, 56.73),
      '100k-5': un(),
      '100k-50': un(),
      '100k-500': un(),
    },
    read_whole_mailbox: {
      '1k-5': m(338.24, 370.49, 372.08, 282.20, 58.48),
      '1k-50': m(430.08, 441.13, 446.68, 280.83, 58.27),
      '1k-500': m(400.37, 406.39, 407.09, 278.70, 57.81),
      '100k-5': un(),
      '100k-50': un(),
      '100k-500': un(),
    },
    subscribe_push_relevant: {
      '1k-5': m(0.99, 1.05, 1.06, 128.70, 30.95),
      '1k-50': m(0.97, 1.18, 1.28, 128.83, 31.02),
      '1k-500': m(0.97, 1.11, 1.57, 128.84, 32.12),
      '100k-5': m(21.59, 24.02, 24.65, 130.77, 31.47),
      '100k-50': m(21.99, 23.35, 24.41, 129.66, 31.00),
      '100k-500': m(21.29, 22.33, 24.02, 129.13, 31.84),
    },
    subscribe_push_whole: {
      '1k-5': m(2.50, 2.59, 2.59, 129.80, 30.86),
      '1k-50': m(2.92, 3.33, 3.41, 130.53, 31.07),
      '1k-500': m(3.10, 4.31, 4.31, 130.55, 31.57),
      '100k-5': m(197.34, 204.18, 208.73, 129.91, 30.96),
      '100k-50': m(229.82, 243.14, 243.60, 129.98, 31.26),
      '100k-500': m(227.87, 908.79, 908.79, 128.47, 30.29),
    },
    subscribe_push_unrelated: {
      '1k-5': m(0.61, 0.71, 0.74, 125.84, 30.43),
      '1k-50': m(0.64, 0.71, 0.92, 126.95, 30.56),
      '1k-500': m(0.99, 1.11, 1.13, 128.09, 31.39),
      '100k-5': m(21.79, 22.66, 22.70, 127.02, 30.46),
      '100k-50': m(20.97, 21.88, 21.96, 128.27, 30.48),
      '100k-500': m(21.05, 46.41, 70.17, 127.23, 30.86),
    },
    catchup_gap50_scoped: {
      '1k-5': m(20.65, 21.95, 23.39, 137.92, 35.71),
      '1k-50': m(42.07, 43.92, 44.76, 135.42, 35.76),
      '1k-500': m(92.40, 96.88, 98.48, 133.98, 34.94),
      '100k-5': m(2119.54, 2167.20, 2169.86, 137.75, 35.51),
      '100k-50': m(5643.96, 6398.75, 6599.74, 140.22, 35.92),
      '100k-500': m(42100.98, 50929.77, 50929.77, 118.92, 29.93),
    },
    catchup_gap50_whole: {
      '1k-5': m(119.54, 127.56, 128.39, 171.06, 36.73),
      '1k-50': m(280.39, 292.54, 293.20, 196.02, 46.18),
      '1k-500': m(483.37, 536.69, 551.29, 169.34, 36.09),
      '100k-5': m(22311.67, 22775.64, 22775.64, 132.69, 35.37),
      '100k-50': ss(85283.00, 124.22, 32.98),
      '100k-500': to(180_000),
    },
    catchup_cold_subscribe: {
      '1k-5': m(126.70, 138.05, 147.93, 311.11, 53.30),
      '1k-50': m(140.08, 152.18, 163.41, 305.77, 54.86),
      '1k-500': m(128.11, 141.70, 143.70, 284.94, 58.02),
      '100k-5': un(),
      '100k-50': un(),
      '100k-500': un(),
    },
    catchup_cold_inbox: {
      '1k-5': m(11.42, 12.22, 13.84, 225.14, 50.03),
      '1k-50': m(12.20, 15.13, 19.00, 178.88, 36.71),
      '1k-500': m(12.02, 15.66, 16.68, 162.48, 39.53),
      '100k-5': m(317.67, 367.06, 388.93, 305.53, 59.08),
      '100k-50': m(272.48, 284.61, 287.62, 304.44, 60.67),
      '100k-500': m(264.10, 283.10, 286.80, 295.89, 62.33),
    },
    catchup_cold_activity: {
      '1k-5': m(457.87, 507.61, 521.84, 544.58, 95.06),
      '1k-50': m(502.73, 545.74, 555.45, 568.41, 117.40),
      '1k-500': m(589.99, 662.80, 898.70, 558.69, 144.81),
      '100k-5': ss(108317.66, 855.16, 447.16),
      '100k-50': un(),
      '100k-500': un(),
    },
    activity_ceo: {
      '1k-5': m(18.51, 20.69, 23.25, 176.95, 37.12),
      '1k-50': m(17.00, 19.14, 22.35, 175.14, 37.37),
      '1k-500': m(18.69, 20.61, 23.10, 178.45, 38.89),
      '100k-5': m(871.26, 1047.60, 1207.62, 188.17, 37.94),
      '100k-50': m(910.58, 1267.65, 1574.73, 186.45, 37.90),
      '100k-500': m(734.91, 835.39, 835.39, 174.56, 37.20),
    },
    activity_world: {
      '1k-5': m(16.15, 55.13, 75.22, 213.75, 53.62),
      '1k-50': m(41.58, 53.87, 56.99, 264.63, 54.88),
      '1k-500': m(149.04, 159.78, 220.30, 276.22, 79.77),
      '100k-5': m(525.63, 1240.94, 1240.94, 168.98, 35.83),
      '100k-50': m(506.29, 855.63, 855.63, 280.22, 53.90),
      '100k-500': m(1736.69, 2037.27, 2037.27, 359.31, 100.49),
    },
    inbox_list: {
      '1k-5': m(10.65, 13.10, 17.64, 179.16, 36.44),
      '1k-50': m(10.83, 13.81, 18.26, 177.58, 36.29),
      '1k-500': m(11.01, 12.86, 16.82, 206.47, 53.71),
      '100k-5': m(35.45, 40.27, 41.79, 220.83, 47.70),
      '100k-50': m(32.60, 34.26, 36.23, 223.19, 49.82),
      '100k-500': m(33.88, 35.69, 36.45, 211.13, 55.03),
    },
    system_messages: {
      '1k-5': m(0.49, 0.59, 1.93, 118.13, 35.88),
      '1k-50': m(2.08, 2.65, 4.19, 128.22, 35.63),
      '1k-500': m(2.96, 3.21, 4.84, 138.41, 35.83),
      '100k-5': m(5.39, 6.37, 6.40, 116.98, 37.53),
      '100k-50': m(9.42, 10.26, 10.55, 121.22, 37.68),
      '100k-500': m(10.69, 11.42, 11.74, 135.97, 35.81),
    },
  },
  subMetrics: {
    tx_recoverWakeWork: {
      '1k-5': sub(0.51, 0.61, 0.61),
      '1k-50': sub(0.67, 0.76, 0.87),
      '1k-500': sub(1.79, 1.92, 1.93),
      '100k-5': sub(14.84, 80.32, 80.32),
      '100k-50': sub(14.90, 15.44, 15.54),
      '100k-500': sub(28.20, 141.96, 141.96),
    },
    tx_execution_prepare: {
      '1k-5': sub(13.43, 51.41, 67.30),
      '1k-50': sub(7.30, 23.23, 27.27),
      '1k-500': sub(7.35, 9.13, 12.09),
      '100k-5': sub(98.46, 174.61, 174.61),
      '100k-50': sub(102.39, 111.26, 126.59),
      '100k-500': sub(99.40, 350.36, 350.36),
    },
    tx_session_issue: {
      '1k-5': sub(6.63, 13.72, 14.81),
      '1k-50': sub(3.89, 6.60, 13.55),
      '1k-500': sub(3.77, 4.82, 5.62),
      '100k-5': sub(3.92, 7.97, 7.97),
      '100k-50': sub(3.98, 10.32, 11.37),
      '100k-500': sub(3.79, 7.47, 7.47),
    },
    tx_driver_consumed: {
      '1k-5': sub(11.05, 27.98, 39.75),
      '1k-50': sub(9.45, 17.09, 17.94),
      '1k-500': sub(9.78, 11.21, 12.88),
      '100k-5': sub(462.39, 947.06, 947.06),
      '100k-50': sub(495.13, 524.17, 526.76),
      '100k-500': sub(509.26, 2253.57, 2253.57),
    },
    tx_driver_terminal: {
      '1k-5': sub(12.16, 43.45, 58.50),
      '1k-50': sub(6.67, 16.43, 17.45),
      '1k-500': sub(7.19, 9.22, 11.31),
      '100k-5': sub(66.88, 160.44, 160.44),
      '100k-50': sub(66.04, 91.74, 109.52),
      '100k-500': sub(63.24, 166.45, 166.45),
    },
    tx_conversation_send: {
      '1k-5': un(), '1k-50': un(), '1k-500': un(), '100k-5': un(), '100k-50': un(), '100k-500': un(),
    },
    tx_envelope_delete: {
      '1k-5': un(), '1k-50': un(), '1k-500': un(), '100k-5': un(), '100k-50': un(), '100k-500': un(),
    },
  },
});

export const CONTRACT_THRESHOLDS = Object.freeze({
  ops: {
    wake: { p50: 35, p95: 90, rssMB: 192, heapMB: 80, kind: 'write-workflow' },
    read_owner_ceo: { p50: 40, p95: 100, rssMB: 320, heapMB: 96, kind: 'bounded-read' },
    read_group0: { p50: 60, p95: 150, rssMB: 320, heapMB: 96, kind: 'bounded-read' },
    read_whole_mailbox: { p50: 60, p95: 150, rssMB: 320, heapMB: 96, kind: 'bounded-read' },
    subscribe_push_relevant: { p50: 3, p95: 6, rssMB: 160, heapMB: 48, kind: 'push' },
    subscribe_push_whole: { p50: 5, p95: 10, rssMB: 160, heapMB: 48, kind: 'push' },
    subscribe_push_unrelated: { p50: 2, p95: 4, rssMB: 160, heapMB: 48, kind: 'push' },
    catchup_gap50_scoped: { p50: 60, p95: 150, rssMB: 224, heapMB: 64, kind: 'gap50' },
    catchup_gap50_whole: { p50: 120, p95: 300, rssMB: 224, heapMB: 64, kind: 'gap50' },
    catchup_cold_subscribe: { p50: 40, p95: 100, rssMB: 320, heapMB: 96, kind: 'cold-first-batch' },
    catchup_cold_activity: { p50: 40, p95: 100, rssMB: 256, heapMB: 80, kind: 'cold-first-batch' },
    activity_ceo: { p50: 30, p95: 60, rssMB: 256, heapMB: 80, kind: 'bounded-read' },
    activity_world: {
      byRoleCount: { 5: { p50: 25, p95: 75 }, 50: { p50: 60, p95: 90 }, 500: { p50: 180, p95: 250 } },
      rssMB: 384,
      heapMB: 128,
      kind: 'bounded-read',
    },
    catchup_cold_inbox: { kind: 'record-only' },
    inbox_list: { kind: 'non-regression', noiseFloorMs: 2, ratio: 1.2 },
    system_messages: { kind: 'non-regression', noiseFloorMs: 2, ratio: 1.2 },
    envelope_delete: { p50: 16, p95: 40, rssMB: 192, heapMB: 80, kind: 'write-workflow' },
    // One letter to three local roles, deleted after the last role consumed it: recorded apart from the gated sample.
    envelope_delete_multi: { kind: 'record-only' },
  },
  subMetrics: {
    tx_recoverWakeWork: { p50: 3, p95: 6, kind: 'bounded-read' },
    tx_conversation_send: { p50: 16, p95: 40, kind: 'write-tx', txOp: 'conversation.send' },
    tx_execution_prepare: { p50: 20, p95: 65, kind: 'write-tx', txOp: 'execution.prepare' },
    tx_session_issue: { p50: 8, p95: 20, kind: 'write-tx', txOp: 'session.issue' },
    tx_driver_consumed: { p50: 16, p95: 40, kind: 'write-tx', txOp: 'driver.consumed' },
    tx_driver_terminal: { p50: 20, p95: 55, kind: 'write-tx', txOp: 'driver.terminal' },
    tx_envelope_delete: { p50: 16, p95: 40, kind: 'write-tx', txOp: 'envelope.delete' },
  },
  singleSample100kHardCapsMs: {
    read_owner_ceo: 250,
    catchup_gap50_whole: 1000,
  },
  nonRegressionNoiseFloorMs: 2,
  nonRegressionRatio: 1.2,
  writeSqlGrowthFloorMs: 1,
  memoryGrowthFactor: 1.5,
});

export function resolveOpThreshold(op, rolesCount, thresholds = CONTRACT_THRESHOLDS) {
  // The offline recovery batch is only recorded; its gate is judged from the run's own checks.
  const spec = op === OFFLINE_CELL.op ? { kind: 'record-only' } : thresholds.ops[op];
  if (!spec) return null;
  if (spec.byRoleCount) {
    const bucket = rolesCount <= 5 ? 5 : rolesCount <= 50 ? 50 : 500;
    const lat = spec.byRoleCount[bucket] ?? spec.byRoleCount[500];
    return { ...spec, p50: lat.p50, p95: lat.p95 };
  }
  return spec;
}

export function extractRunMetrics(run) {
  const t = run?.timingMsRaw ?? run?.timingMs;
  const mem = run?.memory;
  if (!t || !mem) return null;
  return {
    p50: t.p50,
    p95: t.p95,
    p99: t.p99,
    max: t.max,
    maxRssMB: mem.maxRssMBRaw ?? mem.maxRssMB,
    peakHeapMB: mem.peakHeapUsedMBRaw ?? mem.peakHeapMBRaw ?? mem.peakHeapUsedMB ?? mem.peakHeapMB,
  };
}

function indexRunsByTierOp(report) {
  const map = new Map();
  for (const r of report?.runs ?? []) {
    if (r?.tier && r?.op) map.set(`${r.tier}::${r.op}`, r);
  }
  return map;
}

function parseTierRoleCount(run) {
  if (run?.counts?.roleCount) return Number(run.counts.roleCount);
  const parts = String(run?.tier ?? '').split('-');
  return Number(parts[1] ?? 5);
}

export const DEFAULT_LOAD_CPU_RATIO = 0.3;
export const MAX_BATCH_LOAD_RETRIES = 2;

export function computeLoadLimit(cpuCount, ratio = DEFAULT_LOAD_CPU_RATIO) {
  return Number(cpuCount) * Number(ratio);
}

export function isLoadExceeded(loadSnapshot, cpuCount, ratio = DEFAULT_LOAD_CPU_RATIO) {
  const load1m = Number(loadSnapshot?.loadavg?.[0]);
  if (!Number.isFinite(load1m) || !Number.isFinite(Number(cpuCount)) || Number(cpuCount) <= 0) {
    return false;
  }
  return load1m > computeLoadLimit(cpuCount, ratio);
}

// Explicit non-growing table whitelist with structural justification per table.
// NOTE: `mail_completion_reviews` is intentionally excluded (it holds unreviewed/backlog
// message IDs without a schema-level constant row bound and grows if uncollected mail
// accumulates; any scan against it is reported as a real failure per Stage-3G/Task-PERF4).
export const NON_GROWING_TABLE_WHITELIST = Object.freeze({
  world_state: {
    reason: 'Singleton configuration row constrained by singleton INTEGER PRIMARY KEY CHECK (singleton = 1); row count is strictly 1 across 1k and 100k tiers.',
  },
  memory_pending_sources: {
    reason: 'Transient pending-publication retry queue cleared immediately after background reconcilePending deletion (delPendingSource); 0 rows in reconciled steady-state history across 1k and 100k tiers.',
  },
  memory_pending_blind_replies: {
    reason: 'Transient fallback queue for unreconciled blind replies cleared on publication; 0 rows in steady-state history across 1k and 100k tiers.',
  },
});

// Exact fixed per-call SQL metadata row overhead derived from source code for paged/batched reads.
export const PAGED_READ_METADATA_ROWS = Object.freeze({
  // Chat paginated reads (read_owner_ceo, read_group0, read_whole_mailbox):
  // - packages/sqlite-store/src/world-db.ts:85 watermark(db): 1 row (world_state)
  // - packages/sqlite-store/src/group-read.ts:151 readWorldState(): 1 row (world_state)
  // - packages/sqlite-store/src/group-read.ts:159 readConnectionGeneration(): 1 row (runtime.writer)
  // - packages/sqlite-store/src/source-visibility.ts:150 readWorldStateCached(): 1 row (world_state)
  // - packages/sqlite-store/src/source-visibility.ts:812-858 ensureFlags(): 7 1-row flag probes + 1 revealMessageIds sample (<=8)
  // - packages/sqlite-store/src/group-read.ts:30,548,571 SCAN_BATCH(128) - PAGE_SIZE(100) + 1 nextCursor lookahead: 28 batch-rounding rows
  chatPage: 40,
  // Chat incremental subscription batches (catchup_cold_subscribe, catchup_gap50_* per page):
  // - world_state (watermark + readWorldState + readWorldStateCached): 3 rows
  // - packages/sqlite-store/src/source-visibility.ts:812-858 ensureFlags(): <= 8 rows
  // - packages/sqlite-store/src/group-read.ts:713 co-ordinal boundary / lookahead: 2 rows
  chatSubscribeBatch: 13,
  // Activity snapshots & catch-up batches (activity_ceo, activity_world, catchup_cold_activity):
  // - packages/sqlite-store/src/role-activity-read.ts:215 verifyWorld(): 2 rows (PRAGMA user_version + world_state)
  // - packages/sqlite-store/src/role-activity-read.ts:915 watermark(db): 1 row (world_state)
  // - packages/sqlite-store/src/role-activity-read.ts:738 roleBaseOrdinal(): 1 row (activity_events)
  // - apps/engine/src/runtime/world-views.ts + activity-page.ts:25,33 connectionGeneration / remoteActivity: 1 row
  // - packages/sqlite-store/src/role-activity-read.ts:923 organization.world: 1 row
  // - packages/sqlite-store/src/role-activity-read.ts:121-122 + apps/engine/src/execution/remote-evidence.ts:61 probes: 3 rows
  // - packages/sqlite-store/src/source-visibility.ts:150,812-858 readWorldStateCached + ensureFlags(): <= 9 rows
  // - packages/search-views/src/role-activity.ts:35 & role-activity-read.ts:746 2*BATCH(64) - pageSize(100): 28 batch-rounding rows
  activityPage: 46,
  // Owner inbox / system messages pages (inbox_list, system_messages):
  // - packages/search-views/src/inbox-page.ts:16 watermark(db): 1 row (world_state)
  // - packages/sqlite-store/src/source-visibility.ts:150 readWorldStateCached(): 1 row (world_state)
  // - packages/sqlite-store/src/source-visibility.ts:812-858 ensureFlags(): <= 8 rows
  // - packages/search-views/src/inbox-page.ts:46-48 nextCursor lookahead + margin: 2 rows
  inboxPage: 12,
});

export function mergeQueryStatsSnapshots(snapshots) {
  const valid = (snapshots ?? []).filter(s => s && !s.skipped);
  if (valid.length === 0) return null;
  let queryCalls = 0;
  let rowsReturned = 0;
  let rowsModified = 0;
  let estimatedFullScanRowsVisited = 0;
  let tableCounts = null;
  const fullScanTables = new Set();
  const fullIndexScanTables = new Set();
  const bySql = new Map();

  for (const s of valid) {
    queryCalls += Number(s.queryCalls ?? 0);
    rowsReturned += Number(s.rowsReturned ?? 0);
    rowsModified += Number(s.rowsModified ?? 0);
    estimatedFullScanRowsVisited += Number(s.estimatedFullScanRowsVisited ?? 0);
    if (s.tableCounts) tableCounts = s.tableCounts;
    for (const t of s.fullScanTables ?? []) fullScanTables.add(t);
    for (const t of s.fullIndexScanTables ?? []) fullIndexScanTables.add(t);
    for (const q of s.queries ?? []) {
      const key = q.sqlPreview ?? q.sql ?? '';
      const prev = bySql.get(key);
      if (!prev) {
        bySql.set(key, { ...q });
      } else {
        bySql.set(key, {
          ...prev,
          calls: Number(prev.calls ?? 0) + Number(q.calls ?? 0),
          rowsReturned: Number(prev.rowsReturned ?? 0) + Number(q.rowsReturned ?? 0),
          rowsModified: Number(prev.rowsModified ?? 0) + Number(q.rowsModified ?? 0),
          totalTimeMs: round3(Number(prev.totalTimeMs ?? 0) + Number(q.totalTimeMs ?? 0)),
        });
      }
    }
  }

  const queries = [...bySql.values()].sort((a, b) => (b.totalTimeMs ?? 0) - (a.totalTimeMs ?? 0) || (b.calls ?? 0) - (a.calls ?? 0));
  const fullIndexScanQueryCount = queries.filter(q => q.hasFullIndexScan).length;
  return {
    queryCalls,
    rowsReturned,
    rowsModified,
    fullScanTables: [...fullScanTables].sort(),
    fullIndexScanTables: [...fullIndexScanTables].sort(),
    fullIndexScanQueryCount,
    hasFullIndexScan: fullIndexScanQueryCount > 0 || fullIndexScanTables.size > 0,
    estimatedFullScanRowsVisited,
    ...(tableCounts && { tableCounts }),
    queries,
  };
}

function getPagedReadBudget(op, resultSummary) {
  if (!resultSummary || typeof resultSummary !== 'object') return null;
  if (op === 'read_owner_ceo' || op === 'read_group0' || op === 'read_whole_mailbox') {
    if (typeof resultSummary.entries !== 'number') return null;
    const outputRows = Number(resultSummary.entries) + Number(resultSummary.deliveries ?? 0);
    return { outputRows, metadataRows: PAGED_READ_METADATA_ROWS.chatPage };
  }
  if (op === 'catchup_cold_subscribe') {
    if (typeof resultSummary.entries !== 'number') return null;
    const outputRows = Number(resultSummary.entries) + Number(resultSummary.deliveries ?? 0);
    return { outputRows, metadataRows: PAGED_READ_METADATA_ROWS.chatSubscribeBatch };
  }
  if (op === 'catchup_gap50_scoped' || op === 'catchup_gap50_whole') {
    if (typeof resultSummary.entries !== 'number') return null;
    const outputRows = Number(resultSummary.entries) + Number(resultSummary.deliveries ?? 0);
    const estPages = Math.max(1, Math.ceil(Math.max(1, outputRows) / 100));
    return { outputRows, metadataRows: estPages * PAGED_READ_METADATA_ROWS.chatSubscribeBatch };
  }
  if (op === 'activity_ceo' || op === 'activity_world' || op === 'catchup_cold_activity') {
    if (typeof resultSummary.events !== 'number') return null;
    return { outputRows: Number(resultSummary.events), metadataRows: PAGED_READ_METADATA_ROWS.activityPage };
  }
  if (op === 'inbox_list') {
    if (typeof resultSummary.items !== 'number') return null;
    return { outputRows: Number(resultSummary.items), metadataRows: PAGED_READ_METADATA_ROWS.inboxPage };
  }
  if (op === 'system_messages') {
    if (typeof resultSummary.messages !== 'number') return null;
    return { outputRows: Number(resultSummary.messages), metadataRows: PAGED_READ_METADATA_ROWS.inboxPage };
  }
  return null;
}

const UNFILTERED_LIMIT1_PROBE_RE = /^SELECT\s+1\s+FROM\s+([A-Za-z_][A-Za-z0-9_]*)\s+LIMIT\s+1;?$/i;

function isAllowedPlanScan({ table, sql, isIndexScan }) {
  if (table && Object.hasOwn(NON_GROWING_TABLE_WHITELIST, table)) {
    return true;
  }
  // An unfiltered `SELECT 1 FROM <tbl> LIMIT 1` covering-index probe touches at most 1 index leaf O(1)
  // regardless of table size; `mail_completion_reviews` is explicitly kept disallowed per contract.
  if (isIndexScan && table !== 'mail_completion_reviews' && typeof sql === 'string') {
    const m = sql.replace(/\s+/g, ' ').trim().match(UNFILTERED_LIMIT1_PROBE_RE);
    if (m && (!table || m[1] === table)) {
      return true;
    }
  }
  return false;
}

function collectDisallowedScansFromEntries(entries, whitelist = NON_GROWING_TABLE_WHITELIST) {
  const disallowed = [];
  for (const entry of entries ?? []) {
    const sql = entry?.sql ?? entry?.sqlPreview ?? '';
    let tableScans = entry?.fullTableScans;
    let indexScans = entry?.fullIndexScans;
    if ((!Array.isArray(tableScans) || !Array.isArray(indexScans)) && Array.isArray(entry?.planDetails)) {
      const classified = classifyPlanRows(entry.planDetails.map(d => ({ detail: d })), parseSqlAliases(sql));
      tableScans = classified.fullTableScans;
      indexScans = classified.fullIndexScans;
    }
    for (const s of tableScans ?? []) {
      const tbl = s?.table ?? String(s);
      if (!Object.hasOwn(whitelist, tbl)) {
        disallowed.push({ kind: 'table-scan', table: tbl, query: entry?.name ?? sql, detail: s?.detail ?? `SCAN ${tbl}` });
      }
    }
    for (const s of indexScans ?? []) {
      const tbl = s?.table ?? String(s);
      if (!isAllowedPlanScan({ table: tbl, sql, isIndexScan: true })) {
        disallowed.push({ kind: 'index-scan', table: tbl, query: entry?.name ?? sql, detail: s?.detail ?? `INDEX SCAN ${tbl}` });
      }
    }
  }
  return disallowed;
}

function auditStatsScans({ scope, stats, failures }) {
  if (!stats) return;
  if (Array.isArray(stats.queries) && stats.queries.length > 0) {
    const disallowed = collectDisallowedScansFromEntries(stats.queries);
    for (const d of disallowed) {
      failures.push(`${scope} plan scanned non-whitelisted ${d.kind === 'index-scan' ? 'index on table' : 'table'} ${d.table}: ${d.detail} (sql=${String(d.query).slice(0, 120)})`);
    }
    return;
  }
  for (const tbl of stats.fullScanTables ?? []) {
    if (!Object.hasOwn(NON_GROWING_TABLE_WHITELIST, tbl)) {
      failures.push(`${scope} plan scanned non-whitelisted table ${tbl}`);
    }
  }
  for (const tbl of stats.fullIndexScanTables ?? []) {
    if (!Object.hasOwn(NON_GROWING_TABLE_WHITELIST, tbl)) {
      failures.push(`${scope} plan scanned non-whitelisted index on table ${tbl}`);
    }
  }
}

function recordTimingMarker({ scope, metric, actual, baseLimit, refVal, warnings, timingMarkers, checks, ratio = 1.2 }) {
  const limit = refVal != null && Number.isFinite(refVal) ? Math.max(baseLimit, refVal * ratio) : baseLimit;
  const withinReference = actual <= limit;
  checks.push({ scope, metric, actual: round3(actual), limit: round3(limit), baseLimit, refVal: refVal ?? null, recordOnly: true, withinReference, ok: true });
  if (!withinReference) {
    const msg = `${scope} ${metric}=${round3(actual)} exceeded reference line ${round3(limit)} (L=${baseLimit}${refVal != null ? `, 1.2*ref=${round3(refVal * ratio)}` : ''}) [record-only]`;
    warnings.push(msg);
    timingMarkers.push({ scope, metric, actual: round3(actual), limit: round3(limit), baseLimit, refVal: refVal ?? null, message: msg });
  }
}

function evaluateMemoryMetric({ scope, metric, actual, baseLimit, refVal, failures, checks, ratio = 1.2 }) {
  const limit = refVal != null && Number.isFinite(refVal) ? Math.max(baseLimit, refVal * ratio) : baseLimit;
  const ok = actual <= limit;
  const entry = { scope, metric, actual: round3(actual), limit: round3(limit), baseLimit, refVal: refVal ?? null, ok };
  checks.push(entry);
  if (!ok) {
    failures.push(`${scope} ${metric}=${round3(actual)} exceeded contract limit ${round3(limit)} (L=${baseLimit}${refVal != null ? `, 1.2*ref=${round3(refVal * ratio)}` : ''})`);
  }
}

const EXPECTED_SUBMETRICS_BY_OP = Object.freeze({
  wake: [
    'tx_recoverWakeWork',
    'tx_conversation_send',
    'tx_execution_prepare',
    'tx_session_issue',
    'tx_driver_consumed',
    'tx_driver_terminal',
  ],
  subscribe_push_relevant: ['tx_conversation_send'],
  subscribe_push_whole: ['tx_conversation_send'],
  subscribe_push_unrelated: ['tx_conversation_send'],
  envelope_delete: ['tx_envelope_delete'],
});

const EXPECTED_WRITER_SEGMENTS_BY_OP = Object.freeze({
  wake: ['conversation.send', 'execution.prepare', 'session.issue', 'driver.consumed', 'driver.terminal'],
  subscribe_push_relevant: ['conversation.send'],
  subscribe_push_whole: ['conversation.send'],
  subscribe_push_unrelated: ['conversation.send'],
  envelope_delete: ['envelope.delete'],
});

export function evaluateStage3gVerdict(report, options = {}) {
  const {
    referenceReport = null,
    beforeBaseline = BEFORE_BASELINE,
    thresholds = CONTRACT_THRESHOLDS,
    requireAllStandardTiers = false,
    requireOfflineCell = false,
    allowMissingExplain = false,
    allowMissingQueryStats = allowMissingExplain,
  } = options;

  const failures = [];
  const warnings = [];
  const timingMarkers = [];
  const checks = [];

  if (!report || typeof report !== 'object') {
    failures.push('Missing benchmark report object');
    return { passed: false, failureCount: 1, warningCount: 0, checkCount: 0, failures, warnings, timingMarkers, checks };
  }

  if (!report.identity || typeof report.identity !== 'object') {
    failures.push('Missing artifact identity verification in report');
  } else {
    if (report.identity.verifiedBefore !== true || report.identity.verifiedAfter !== true) {
      failures.push('Artifact identity verification incomplete');
    }
    if (!report.identity.beforeDigest || !report.identity.afterDigest) {
      failures.push('Missing before/after artifact digest in report.identity');
    } else if (report.identity.beforeDigest !== report.identity.afterDigest) {
      failures.push('Artifact digest changed between before/after sampling');
    }
    if (report.identity.expectedRevision && report.identity.revisionMatch !== true) {
      failures.push(`Artifact revision mismatch: expected=${report.identity.expectedRevision} actual=${report.identity.resolvedRevision}`);
    }
  }

  if (report.equivalence && report.equivalence.allExact === false) {
    failures.push(`Seeding equivalence check failed (${report.equivalence.mismatchCount ?? 'unknown'} mismatches)`);
  }

  const runs = Array.isArray(report.runs) ? report.runs : [];
  if (runs.length === 0) {
    failures.push('Benchmark report has no recorded runs');
  }

  const runsByKey = indexRunsByTierOp(report);
  const refByKey = indexRunsByTierOp(referenceReport);
  const refHasWorkStats = Boolean(referenceReport?.runs?.some(r => r?.queryStats && !r.queryStats.skipped));

  if (!allowMissingExplain) {
    const explainTiers = report.explain?.tiers;
    if (!report.explain || !Array.isArray(explainTiers) || explainTiers.length === 0) {
      failures.push('Missing EXPLAIN QUERY PLAN evidence (report.explain)');
    } else {
      const explainByTier = new Map(explainTiers.map(t => [t.tier, t]));
      const runTiers = new Set(runs.map(r => r?.tier).filter(Boolean));
      for (const t of runTiers) {
        const expTier = explainByTier.get(t);
        if (!expTier || !Array.isArray(expTier.queries) || expTier.queries.length === 0) {
          failures.push(`Missing EXPLAIN QUERY PLAN results for tier ${t}`);
          continue;
        }
        const badQueries = expTier.queries.filter(q => q.error);
        if (badQueries.length > 0) {
          failures.push(`EXPLAIN QUERY PLAN failed on tier ${t} (${badQueries.length} query error(s), first: ${badQueries[0].name}: ${badQueries[0].error})`);
        }
        for (const d of collectDisallowedScansFromEntries(expTier.queries)) {
          failures.push(`EXPLAIN QUERY PLAN on tier ${t} scanned non-whitelisted ${d.kind === 'index-scan' ? 'index on table' : 'table'} ${d.table}: ${d.detail} (${d.query})`);
        }
      }
    }
  }

  if (requireAllStandardTiers) {
    for (const tier of STANDARD_TIERS) {
      for (const op of Object.keys(thresholds.ops)) {
        if (!runsByKey.has(`${tier}::${op}`)) {
          failures.push(`Missing standard benchmark cell ${tier}::${op}`);
        }
      }
    }
  }

  if (requireOfflineCell) {
    for (const op of [...Object.keys(thresholds.ops), OFFLINE_CELL.op]) {
      if (!runsByKey.has(`${OFFLINE_CELL.tier}::${op}`)) {
        failures.push(`Missing offline backlog cell ${OFFLINE_CELL.tier}::${op}`);
      }
    }
  }

  for (const run of runs) {
    const scope = `${run?.tier ?? 'unknown'}::${run?.op ?? 'unknown'}`;
    if (run.error) {
      failures.push(`${scope} failed with error: ${run.error}`);
      continue;
    }
    const spec = resolveOpThreshold(run.op, parseTierRoleCount(run), thresholds);
    const machineBusy = run.machineBusy === true;
    const metrics = extractRunMetrics(run);
    const memOnly = run?.memory
      ? {
          maxRssMB: run.memory.maxRssMBRaw ?? run.memory.maxRssMB,
          peakHeapMB: run.memory.peakHeapUsedMBRaw ?? run.memory.peakHeapMBRaw ?? run.memory.peakHeapUsedMB ?? run.memory.peakHeapMB,
        }
      : null;

    if (!spec || (!machineBusy && !metrics) || (machineBusy && (!memOnly || !Number.isFinite(memOnly.maxRssMB) || !Number.isFinite(memOnly.peakHeapMB)))) {
      failures.push(`${scope} missing contract threshold spec or timing/memory metrics`);
      continue;
    }

    const activeMem = metrics ?? memOnly;

    if (machineBusy) {
      const msg = `${scope} marked 机器忙 (host 1m loadavg exceeded load limit across all retries; ms readings discarded, work and plans still checked)`;
      warnings.push(msg);
      timingMarkers.push({ scope, metric: 'machineBusy', label: '机器忙', message: msg });
    }

    const refRun = referenceReport ? refByKey.get(scope) : null;
    const refMetrics = refRun && !refRun.error ? extractRunMetrics(refRun) : null;
    const refMem = refRun?.memory
      ? {
          maxRssMB: refRun.memory.maxRssMBRaw ?? refRun.memory.maxRssMB,
          peakHeapMB: refRun.memory.peakHeapUsedMBRaw ?? refRun.memory.peakHeapMBRaw ?? refRun.memory.peakHeapUsedMB ?? refRun.memory.peakHeapMB,
        }
      : null;
    if (referenceReport && spec.kind !== 'record-only' && (!refRun || refRun.error || (!refRun.machineBusy && !refMetrics && !refMem))) {
      failures.push(`${scope} missing valid reference evidence in --reference report`);
      continue;
    }

    if (run.op === OFFLINE_CELL.op && run.resultSummary?.gate !== 'passed') {
      failures.push(`${scope} offline backlog gate not passed`);
    }

    // 1. Work telemetry (queryStats & per-tx txQueryStats) completeness and query plans
    const qs = run.queryStats;
    if (qs?.skipped) {
      failures.push(`${scope} queryStats collection was skipped: ${qs.reason ?? 'unknown reason'}`);
    } else if (!qs) {
      if (!allowMissingQueryStats) {
        failures.push(`${scope} missing required queryStats work telemetry`);
      }
    } else {
      auditStatsScans({ scope, stats: qs, failures });
      if (spec.kind !== 'record-only') {
        const paged = getPagedReadBudget(run.op, run.resultSummary);
        if (paged) {
          const cap = paged.outputRows + paged.metadataRows;
          const actual = Number(qs.rowsReturned ?? 0);
          const ok = actual <= cap;
          checks.push({ scope, metric: 'pagedRowsReturned', actual, limit: cap, outputRows: paged.outputRows, metadataRows: paged.metadataRows, ok });
          if (!ok) {
            failures.push(`${scope} paged rowsReturned=${actual} exceeded output(${paged.outputRows})+metadata(${paged.metadataRows})=${cap}`);
          }
        }
      }
    }

    const expectedWriterOps = EXPECTED_WRITER_SEGMENTS_BY_OP[run.op] ?? [];
    for (const txOp of expectedWriterOps) {
      const txStats = run.txQueryStats?.[txOp];
      if (!txStats) {
        if (!allowMissingQueryStats) {
          failures.push(`${scope} missing required txQueryStats for ${txOp}`);
        }
      } else if (txStats.skipped) {
        failures.push(`${scope}#${txOp} txQueryStats skipped: ${txStats.reason ?? 'unknown reason'}`);
      } else {
        auditStatsScans({ scope: `${scope}#${txOp}`, stats: txStats, failures });
      }
    }
    if (run.txQueryStats) {
      for (const [txOp, txStats] of Object.entries(run.txQueryStats)) {
        if (expectedWriterOps.includes(txOp)) continue;
        if (txStats && !txStats.skipped) {
          auditStatsScans({ scope: `${scope}#${txOp}`, stats: txStats, failures });
        }
      }
    }

    // 2. Memory (enforced) + Latency (record-only warnings/markers unless machineBusy)
    if (spec.kind === 'record-only') {
      if (!machineBusy && metrics) {
        checks.push({ scope, metric: 'record-only', p50: round3(metrics.p50), p95: round3(metrics.p95), recordOnly: true, ok: true });
      }
    } else if (spec.kind === 'non-regression') {
      const beforeCell = beforeBaseline?.tiers?.[run.op]?.[run.tier];
      const beforeOk = beforeCell && (beforeCell.status === 'measured' || beforeCell.status === 'singleSample');
      if (!beforeOk && !refMetrics && !refMem) {
        warnings.push(`${scope} has no before-baseline or reference cell for non-regression check`);
      } else {
        if (!machineBusy && metrics) {
          for (const metric of ['p50', 'p95']) {
            const refLat = refRun?.machineBusy ? 0 : (refMetrics ? refMetrics[metric] : 0);
            const baseBase = Math.max(beforeOk ? beforeCell[metric] : 0, refLat);
            if (baseBase > 0 || beforeOk || (refMetrics && !refRun?.machineBusy)) {
              const cap = Math.max(thresholds.nonRegressionNoiseFloorMs, baseBase * thresholds.nonRegressionRatio);
              const actual = metrics[metric];
              const withinReference = actual <= cap;
              checks.push({ scope, metric, actual: round3(actual), limit: round3(cap), before: beforeOk ? beforeCell[metric] : null, ref: refMetrics?.[metric] ?? null, recordOnly: true, withinReference, ok: true });
              if (!withinReference) {
                const msg = `${scope} ${metric}=${round3(actual)} exceeded non-regression reference line ${round3(cap)} [record-only]`;
                warnings.push(msg);
                timingMarkers.push({ scope, metric, actual: round3(actual), limit: round3(cap), message: msg });
              }
            }
          }
        }
        for (const metric of ['maxRssMB', 'peakHeapMB']) {
          const baseBase = Math.max(beforeOk ? beforeCell[metric] : 0, refMem ? refMem[metric] : 0);
          const cap = baseBase * thresholds.nonRegressionRatio;
          const actual = activeMem[metric];
          const ok = actual <= cap;
          checks.push({ scope, metric, actual: round3(actual), limit: round3(cap), before: beforeOk ? beforeCell[metric] : null, ref: refMem?.[metric] ?? null, ok });
          if (!ok) {
            failures.push(`${scope} ${metric}=${round3(actual)} exceeded memory non-regression cap ${round3(cap)}`);
          }
        }
      }
      if (referenceReport && qs && !qs.skipped) {
        const refQs = refRun?.queryStats;
        if (!refQs || refQs.skipped) {
          if (refHasWorkStats) {
            failures.push(`${scope} missing queryStats evidence in --reference report`);
          } else {
            warnings.push(`${scope} reference report has no queryStats; skipped statement/row comparison`);
          }
        } else {
          for (const [field, label] of [['queryCalls', 'queryCalls'], ['rowsReturned', 'rowsReturned'], ['rowsModified', 'rowsModified']]) {
            const actual = Number(qs[field] ?? 0);
            const limit = Number(refQs[field] ?? 0);
            const ok = actual <= limit;
            checks.push({ scope, metric: `ref_${label}`, actual, limit, ok });
            if (!ok) {
              failures.push(`${scope} ${label}=${actual} exceeded reference ${limit}`);
            }
          }
        }
      }
    } else {
      if (!machineBusy && metrics) {
        const refLat = refRun?.machineBusy ? null : refMetrics;
        recordTimingMarker({ scope, metric: 'p50', actual: metrics.p50, baseLimit: spec.p50, refVal: refLat?.p50, warnings, timingMarkers, checks });
        recordTimingMarker({ scope, metric: 'p95', actual: metrics.p95, baseLimit: spec.p95, refVal: refLat?.p95, warnings, timingMarkers, checks });
      }
      evaluateMemoryMetric({ scope, metric: 'maxRssMB', actual: activeMem.maxRssMB, baseLimit: spec.rssMB, refVal: refMem?.maxRssMB, failures, checks });
      evaluateMemoryMetric({ scope, metric: 'peakHeapMB', actual: activeMem.peakHeapMB, baseLimit: spec.heapMB, refVal: refMem?.peakHeapMB, failures, checks });
    }

    // 100k single-sample latency reference lines -> record-only warnings/markers unless machineBusy
    const is100k = String(run.tier).startsWith('100k-') || Number(run?.counts?.msgCount ?? 0) >= 100000;
    const hardCap = thresholds.singleSample100kHardCapsMs[run.op];
    if (!machineBusy && is100k && hardCap !== undefined) {
      const coldMax = run.coldProbe && !run.coldProbe.error
        ? (run.coldProbe.timingMsRaw?.max ?? run.coldProbe.rawTimingsMsRaw?.[0] ?? run.coldProbe.timingMs?.max)
        : null;
      if (coldMax == null || !Number.isFinite(coldMax)) {
        const msg = `${scope} missing un-warmed cold probe for 100k reference line ${hardCap}ms [record-only]`;
        warnings.push(msg);
        timingMarkers.push({ scope, metric: 'singleSampleHardCapMs', actual: null, limit: hardCap, message: msg });
      }
      const hotSamples = run.rawTimingsMsRaw
        ?? (run.batches ? run.batches.flatMap(b => b.rawTimingsMsRaw ?? b.rawTimingsMs ?? []) : null)
        ?? run.rawTimingsMs
        ?? [];
      if (hotSamples.length === 0 && coldMax == null) {
        const msg = `${scope} missing sample timings for 100k reference line ${hardCap}ms [record-only]`;
        warnings.push(msg);
        timingMarkers.push({ scope, metric: 'singleSampleHardCapMs', actual: null, limit: hardCap, message: msg });
      } else {
        const allSamples = [
          ...(coldMax != null && Number.isFinite(coldMax) ? [coldMax] : []),
          ...hotSamples,
        ];
        const worst = Math.max(...allSamples);
        const withinReference = worst <= hardCap;
        checks.push({ scope, metric: 'singleSampleHardCapMs', actual: round3(worst), limit: hardCap, recordOnly: true, withinReference, ok: true });
        if (!withinReference) {
          const msg = `${scope} single-sample max=${round3(worst)}ms exceeded 100k reference line ${hardCap}ms [record-only]`;
          warnings.push(msg);
          timingMarkers.push({ scope, metric: 'singleSampleHardCapMs', actual: round3(worst), limit: hardCap, message: msg });
        }
      }
    }

    // Required sub-metrics & writer 4-timestamp segments completeness (skip timing segment requirement when machineBusy discarded timings)
    if (!machineBusy) {
      const activeSubs = run.subMetricsRaw ?? run.subMetrics;
      const expectedSubs = EXPECTED_SUBMETRICS_BY_OP[run.op] ?? [];
      for (const reqSub of expectedSubs) {
        if (!activeSubs?.[reqSub]) {
          failures.push(`${scope} missing required subMetric ${reqSub}`);
        }
      }
      for (const reqWriterOp of expectedWriterOps) {
        const seg = run.writerSegments?.[reqWriterOp];
        if (!seg || !(seg.sqlMsRaw ?? seg.sqlMs) || !(seg.totalMsRaw ?? seg.totalMs)) {
          failures.push(`${scope} missing required writerSegments for ${reqWriterOp}`);
        }
      }

      if (activeSubs) {
        for (const [subKey, subStats] of Object.entries(activeSubs)) {
          const subSpec = thresholds.subMetrics[subKey];
          if (!subSpec || !subStats) continue;
          const subScope = `${scope}#${subKey}`;
          const refSub = refRun && !refRun.machineBusy ? (refRun.subMetricsRaw?.[subKey] ?? refRun.subMetrics?.[subKey]) : null;
          if (referenceReport && !refRun?.machineBusy && !refSub) {
            failures.push(`${subScope} missing subMetric reference evidence in --reference report`);
            continue;
          }
          recordTimingMarker({ scope: subScope, metric: 'p50', actual: subStats.p50, baseLimit: subSpec.p50, refVal: refSub?.p50, warnings, timingMarkers, checks });
          recordTimingMarker({ scope: subScope, metric: 'p95', actual: subStats.p95, baseLimit: subSpec.p95, refVal: refSub?.p95, warnings, timingMarkers, checks });
        }
      }
    }
  }

  // 1k -> 100k scaling growth checks per role tier ('5', '50', '500')
  for (const roles of ['5', '50', '500']) {
    for (const op of Object.keys(thresholds.ops)) {
      const spec = resolveOpThreshold(op, Number(roles), thresholds);
      if (!spec || spec.kind === 'record-only') continue;
      const low = runsByKey.get(`1k-${roles}::${op}`);
      const high = runsByKey.get(`100k-${roles}::${op}`);
      if (!low || !high || low.error || high.error) continue;

      const growthScope = `growth-${roles}::${op}`;

      // A. Equal-workload work amount growth check (100k <= 1k for queryCalls, rowsReturned, rowsModified)
      if (low.queryStats && !low.queryStats.skipped && high.queryStats && !high.queryStats.skipped) {
        for (const [field, label] of [['queryCalls', 'queryCalls'], ['rowsReturned', 'rowsReturned'], ['rowsModified', 'rowsModified']]) {
          const lowVal = Number(low.queryStats[field] ?? 0);
          const highVal = Number(high.queryStats[field] ?? 0);
          const ok = highVal <= lowVal;
          checks.push({ scope: growthScope, metric: `${label}_100k_vs_1k`, actual: highVal, limit: lowVal, v1k: lowVal, ok });
          if (!ok) {
            failures.push(`${growthScope} ${label}=${highVal} exceeded 1k equal-workload count ${lowVal}`);
          }
        }
      }

      // B. Per-write-tx equal-workload work amount growth check (all 6 write transaction types)
      for (const txOp of WRITER_TX_OPS) {
        const txLow = low.txQueryStats?.[txOp];
        const txHigh = high.txQueryStats?.[txOp];
        if (!txLow || !txHigh || txLow.skipped || txHigh.skipped) continue;
        const txScope = `${growthScope}#${txOp}`;
        for (const [field, label] of [['queryCalls', 'queryCalls'], ['rowsReturned', 'rowsReturned'], ['rowsModified', 'rowsModified']]) {
          const lowVal = Number(txLow[field] ?? 0);
          const highVal = Number(txHigh[field] ?? 0);
          const ok = highVal <= lowVal;
          checks.push({ scope: txScope, metric: `${label}_100k_vs_1k`, actual: highVal, limit: lowVal, v1k: lowVal, ok });
          if (!ok) {
            failures.push(`${txScope} ${label}=${highVal} exceeded 1k equal-workload count ${lowVal}`);
          }
        }
      }

      if (spec.kind === 'non-regression') continue;

      // C. Memory growth check (enforced)
      const memLow = low.memory ? {
        maxRssMB: low.memory.maxRssMBRaw ?? low.memory.maxRssMB,
        peakHeapMB: low.memory.peakHeapUsedMBRaw ?? low.memory.peakHeapMBRaw ?? low.memory.peakHeapUsedMB ?? low.memory.peakHeapMB,
      } : null;
      const memHigh = high.memory ? {
        maxRssMB: high.memory.maxRssMBRaw ?? high.memory.maxRssMB,
        peakHeapMB: high.memory.peakHeapUsedMBRaw ?? high.memory.peakHeapMBRaw ?? high.memory.peakHeapUsedMB ?? high.memory.peakHeapMB,
      } : null;
      if (memLow && memHigh && Number.isFinite(memLow.maxRssMB) && Number.isFinite(memHigh.maxRssMB)) {
        const rssCap = thresholds.memoryGrowthFactor * memLow.maxRssMB;
        const rssOk = memHigh.maxRssMB <= rssCap;
        checks.push({ scope: growthScope, metric: 'maxRss_100k_vs_1k', actual: round3(memHigh.maxRssMB), limit: round3(rssCap), rss1k: round3(memLow.maxRssMB), ok: rssOk });
        if (!rssOk) failures.push(`${growthScope} maxRSS=${round3(memHigh.maxRssMB)}MB exceeded 1.5x1k cap ${round3(rssCap)}MB`);

        const heapCap = Math.max(spec.heapMB, thresholds.memoryGrowthFactor * memLow.peakHeapMB);
        const heapOk = memHigh.peakHeapMB <= heapCap;
        checks.push({ scope: growthScope, metric: 'peakHeap_100k_vs_1k', actual: round3(memHigh.peakHeapMB), limit: round3(heapCap), heap1k: round3(memLow.peakHeapMB), ok: heapOk });
        if (!heapOk) failures.push(`${growthScope} peakHeap=${round3(memHigh.peakHeapMB)}MB exceeded cap ${round3(heapCap)}MB`);
      }

      // D. Millisecond scaling checks (record-only warnings/markers; skipped if either cell is machineBusy)
      if (low.machineBusy || high.machineBusy) continue;
      const mLow = extractRunMetrics(low);
      const mHigh = extractRunMetrics(high);
      if (!mLow || !mHigh) continue;

      const p50Cap = Math.max(2 * mLow.p50, Math.min(5, spec.p50 / 2));
      const p50Within = mHigh.p50 <= p50Cap;
      checks.push({ scope: growthScope, metric: 'p50_100k_vs_1k', actual: round3(mHigh.p50), limit: round3(p50Cap), t1k: round3(mLow.p50), recordOnly: true, withinReference: p50Within, ok: true });
      if (!p50Within) {
        const msg = `${growthScope} P50=${round3(mHigh.p50)}ms exceeded scaling reference line ${round3(p50Cap)}ms (1k=${round3(mLow.p50)}ms) [record-only]`;
        warnings.push(msg);
        timingMarkers.push({ scope: growthScope, metric: 'p50_100k_vs_1k', actual: round3(mHigh.p50), limit: round3(p50Cap), message: msg });
      }

      if (spec.kind !== 'write-workflow') {
        const p95Cap = Math.max(2 * mLow.p95, Math.min(5, spec.p95 / 2));
        const p95Within = mHigh.p95 <= p95Cap;
        checks.push({ scope: growthScope, metric: 'p95_100k_vs_1k', actual: round3(mHigh.p95), limit: round3(p95Cap), t1k: round3(mLow.p95), recordOnly: true, withinReference: p95Within, ok: true });
        if (!p95Within) {
          const msg = `${growthScope} P95=${round3(mHigh.p95)}ms exceeded scaling reference line ${round3(p95Cap)}ms (1k=${round3(mLow.p95)}ms) [record-only]`;
          warnings.push(msg);
          timingMarkers.push({ scope: growthScope, metric: 'p95_100k_vs_1k', actual: round3(mHigh.p95), limit: round3(p95Cap), message: msg });
        }
      }

      const lowSubs = low.subMetricsRaw ?? low.subMetrics;
      const highSubs = high.subMetricsRaw ?? high.subMetrics;
      if (lowSubs && highSubs) {
        for (const [subKey, subSpec] of Object.entries(thresholds.subMetrics)) {
          const sLow = lowSubs[subKey];
          const sHigh = highSubs[subKey];
          if (!sLow || !sHigh) continue;
          const sgScope = `growth-${roles}::${op}#${subKey}`;
          if (subSpec.kind === 'bounded-read') {
            for (const q of ['p50', 'p95']) {
              const cap = Math.max(2 * sLow[q], Math.min(5, subSpec[q] / 2));
              const within = sHigh[q] <= cap;
              checks.push({ scope: sgScope, metric: `${q}_100k_vs_1k`, actual: round3(sHigh[q]), limit: round3(cap), recordOnly: true, withinReference: within, ok: true });
              if (!within) {
                const msg = `${sgScope} ${q}=${round3(sHigh[q])}ms exceeded scaling reference line ${round3(cap)}ms [record-only]`;
                warnings.push(msg);
                timingMarkers.push({ scope: sgScope, metric: `${q}_100k_vs_1k`, actual: round3(sHigh[q]), limit: round3(cap), message: msg });
              }
            }
          } else if (subSpec.kind === 'write-tx') {
            const fullCap = Math.max(2 * sLow.p50, Math.min(5, subSpec.p50 / 2));
            const within = sHigh.p50 <= fullCap;
            checks.push({ scope: sgScope, metric: 'p50_100k_vs_1k', actual: round3(sHigh.p50), limit: round3(fullCap), recordOnly: true, withinReference: within, ok: true });
            if (!within) {
              const msg = `${sgScope} P50=${round3(sHigh.p50)}ms exceeded scaling reference line ${round3(fullCap)}ms [record-only]`;
              warnings.push(msg);
              timingMarkers.push({ scope: sgScope, metric: 'p50_100k_vs_1k', actual: round3(sHigh.p50), limit: round3(fullCap), message: msg });
            }
          }
        }
      }

      if (low.writerSegments && high.writerSegments) {
        for (const txOp of WRITER_TX_OPS) {
          const wLow = low.writerSegments[txOp]?.sqlMsRaw ?? low.writerSegments[txOp]?.sqlMs;
          const wHigh = high.writerSegments[txOp]?.sqlMsRaw ?? high.writerSegments[txOp]?.sqlMs;
          if (!wLow || !wHigh) continue;
          const sqlScope = `growth-${roles}::${op}#${txOp}:sql`;
          for (const q of ['p50', 'p95']) {
            const sqlCap = Math.max(2 * wLow[q], thresholds.writeSqlGrowthFloorMs);
            const within = wHigh[q] <= sqlCap;
            checks.push({ scope: sqlScope, metric: `${q}_100k_vs_1k`, actual: round3(wHigh[q]), limit: round3(sqlCap), recordOnly: true, withinReference: within, ok: true });
            if (!within) {
              const msg = `${sqlScope} ${q}=${round3(wHigh[q])}ms exceeded 1ms-floored scaling reference line ${round3(sqlCap)}ms [record-only]`;
              warnings.push(msg);
              timingMarkers.push({ scope: sqlScope, metric: `${q}_100k_vs_1k`, actual: round3(wHigh[q]), limit: round3(sqlCap), message: msg });
            }
          }
        }
      }
    }
  }

  return {
    passed: failures.length === 0,
    failureCount: failures.length,
    warningCount: warnings.length,
    timingMarkerCount: timingMarkers.length,
    checkCount: checks.length,
    failures,
    warnings,
    timingMarkers,
    checks,
  };
}
