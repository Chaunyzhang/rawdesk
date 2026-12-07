import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, hostname, loadavg, platform, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = 'apps/supervisor/test/stage-3/slice-i14';
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const sha = data => createHash('sha256').update(data).digest('hex');
export const host = { platform: platform(), arch: arch(), node: process.version,
  machine: sha(JSON.stringify([hostname(), cpus()[0]?.model, cpus().length])).slice(0, 24) };
export const calibration = () => json(join(root, fixture, 'performance-health.json')).find(entry =>
  Object.keys(host).every(key => entry[key] === host[key]));
const percentile = (samples, p) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1];

export async function identify(directory) {
  directory = realpathSync(directory);
  const proxy = 'rawdesk-tree-proxy' + (platform() === 'win32' ? '.exe' : '');
  const packaged = existsSync(join(directory, 'bin/engine.js'));
  const entries = packaged ? ['bin/engine.js', 'bin/driver-host.js', 'bin/' + proxy] :
    ['apps/engine/target/src/main.js', 'apps/driver-host/target/src/main.js', 'apps/tree-proxy/target/release/' + proxy];
  entries.forEach((name, i) => accessSync(join(directory, name), i === 2 ? constants.X_OK : constants.R_OK));

  const manifestPath = join(directory, 'build-manifest.json');
  if (existsSync(manifestPath)) {
    const { manifest } = json(manifestPath);
    const { artifactDigest } = await import('../apps/supervisor/target/src/runtime/artifact-digest.js');
    const digest = await artifactDigest(directory, manifest);
    if (manifest.platform !== host.platform || manifest.arch !== host.arch || digest !== manifest.build.artifactDigest)
      throw Error('产物清单平台、架构或摘要不符');
    return { revision: manifest.sourceCommit, artifactDigest: digest };
  }
  // B supplies a built checkout. Hash the executable JS, contract data, SQL,
  // presets, workspace resolution and actual native proxy, excluding test outputs.
  const projects = ['apps/*', 'packages/*', 'packages/domains/*'];
  const patterns = ['pnpm-lock.yaml', 'package.json', 'presets/**/*', 'packages/contracts/schema/*.json',
    'packages/sqlite-store/migrations/*.sql', ...projects.flatMap(p => [p + '/package.json', p + '/target/src/**/*.js',
      p + '/target/generated/**/*.{js,json}'])];
  const files = globSync(patterns, { cwd: directory, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(directory.length + 1));
  const hash = createHash('sha256');
  for (const name of [...new Set([...files, ...entries])].sort()) {
    hash.update(JSON.stringify([name.replaceAll('\\', '/'), sha(readFileSync(join(directory, name)))]));
  }
  // An exported source archive carries the commit and digest recorded at build time.
  const artifactDigest = hash.digest('hex');
  const registration = join(directory, 'performance-artifact.json');
  if (!existsSync(join(directory, '.git')) && existsSync(registration)) {
    const saved = json(registration);
    const frozen = calibration();
    if (saved.artifactDigest !== artifactDigest || frozen?.artifactDigest !== artifactDigest || saved.revision !== frozen.revision) throw Error('归档工作树产物摘要不符');
    return { revision: saved.revision, artifactDigest };
  }
  const git = arg => execFileSync('git', ['-C', directory, 'rev-parse', arg], { encoding: 'utf8' }).trim();
  if (realpathSync(git('--show-toplevel')) !== directory) throw Error('候选不是已构建工作树根');
  return { revision: git('HEAD'), artifactDigest };
}

export function summarizeBatch(raw, count) {
  const { page, creation, warmup, hot } = raw;
  const required = ['conversation.read', 'inbox.list', 'occupancy.status', 'organization.listWorkers', 'organization.read'];
  if (!page?.commandId || creation?.commandId !== page.commandId || creation.status !== 'applied' ||
      !Number.isSafeInteger(creation.commitSequence) || creation.commitSequence <= 0 ||
      !page.world?.worldId || creation.result?.world?.worldId !== page.world.worldId ||
      new Set(page.reads.map(r => r.commandId)).size !== 5 || page.reads.some(r => !r.commandId) ||
      !Number.isFinite(page.receivedMs) || !(page.startedMs <= page.receivedMs && page.receivedMs <= page.receiptMs) ||
      JSON.stringify(page.reads.map(r => r.method).sort()) !== JSON.stringify(required) ||
      page.reads.some(r => !Number.isFinite(r.returnedMs) || r.returnedMs < page.receiptMs)) throw Error('U03 创建回执或五读时刻不全');
  const deliveries = [warmup, ...hot];
  if (hot.length !== count || new Set(deliveries.map(d => d?.messageId)).size !== count + 1 ||
      new Set(deliveries.map(d => d?.attemptId)).size !== count + 1) throw Error('U14 预热、热样本或轮号不全');
  for (const d of deliveries) {
    if (!d?.attemptId || !d.messageId || !d.commandId || d.worldId !== page.world.worldId ||
        d.correlationId !== sha(JSON.stringify([d.worldId, d.messageId])) ||
        !Number.isSafeInteger(d.receipt?.commitSequence) || d.receipt.commitSequence <= 0 ||
        d.receipt.result?.deliveries?.[0]?.commitSequence !== d.receipt.commitSequence ||
        d.receipt.result?.deliveries?.[0]?.messageId !== d.messageId || d.receipt?.commandId !== d.commandId || d.receipt.status !== 'received' || d.receipt.result?.messageId !== d.messageId ||
        !Number.isFinite(d.receivedMs) || !Number.isFinite(d.stdinWrittenMs) || d.stdinWrittenMs < d.receivedMs ||
        d.stdinWrittenMs - d.receivedMs !== d.segments?.total) throw Error('U14 原消息回执或接收/写入时刻不全');
  }
  const coldMs = Math.max(...page.reads.map(r => r.returnedMs)) - page.receivedMs;
  const hotMs = hot.map(d => d.stdinWrittenMs - d.receivedMs);
  const maxMs = Math.max(...hotMs);
  return { ...raw, coldMs, hotMs, eventsComplete: true, p50Ms: percentile(hotMs, 0.5), p99Ms: percentile(hotMs, 0.99),
    maxMs, spreadMs: maxMs - Math.min(...hotMs) };
}

export function summarizeRun(batches) {
  const hot = batches.flatMap(batch => batch.hotMs);
  return { medianColdMs: percentile(batches.map(b => b.coldMs), 0.5), medianHotP50Ms: percentile(batches.map(b => b.p50Ms), 0.5),
    p99Ms: percentile(hot, 0.99), maxMs: Math.max(...hot), medianSpreadMs: percentile(batches.map(b => b.spreadMs), 0.5),
    exceedances: batches.flatMap((b, batch) => [
      ...(b.coldMs > 300 ? [{ id: 'U03', batch, ms: b.coldMs }] : []),
      ...b.hotMs.flatMap((ms, index) => ms > 100 ? [{ id: 'U14', batch, index, ms }] : []),
    ]) };
}

const over = result => result.medianColdMs > 300 || result.medianHotP50Ms > 100;
export function verdict(mode, candidate, reference, health) {
  if (!health) return { code: 2, reason: '本机配置尚无冻结的健康采样', action: 'registerReference' };
  if (mode === 'confirm' && (over(reference) || reference.medianSpreadMs > health.fullSpreadMs))
    return { code: 2, reason: '同机健康对照失准', action: 'recalibrateOnce' };
  if (mode === 'quick' && (over(candidate) || candidate.medianSpreadMs > health.quickSpreadMs))
    return { code: 2, reason: '单批耗时或波动超线', action: 'confirm' };
  return over(candidate) ? { code: 1, reason: '三批中位数超线', action: 'reject' } :
    { code: 0, reason: '有效样本过线', action: 'accept' };
}

// The next slot can write its report anywhere. Keep the unresolved decision
// with the gate, keyed by machine, frozen calibration, commit and built bytes.
export function schedulingDecision(dir, key, mode, decision, output) {
  if (mode === 'slice') return decision;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, key + '.json');
  const prior = existsSync(path) ? json(path) : undefined;
  if (mode === 'quick' && prior) return { ...prior.decision, previousOutput: prior.output };
  if (decision.code === 0) {
    rmSync(path, { force: true });
    return decision;
  }
  if (decision.action === 'recalibrateOnce' && ['recalibrateOnce', 'notifyDispatcher'].includes(prior?.decision.action))
    decision = { ...decision, action: 'notifyDispatcher', previousOutput: prior.output };
  const temporary = path + '.' + process.pid;
  try {
    writeFileSync(temporary, JSON.stringify({ decision, output: resolve(output) }));
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
  return decision;
}

function sample(artifact, hotCount, temp) {
  const output = join(temp, 'batch.json');
  const result = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', fixture + '/performance.slice.test.ts'],
    { cwd: root, env: { ...process.env, RAWDESK_PERFORMANCE_BATCH: JSON.stringify({ artifact, output, hotCount }) },
      encoding: 'utf8' });
  if (result.status !== 0 || !existsSync(output)) {
    throw Error(result.error?.message ?? (result.stderr + '\n' + result.stdout).slice(-6000));
  }
  const raw = json(output);
  rmSync(output);
  return raw;
}

export async function runPerformance({ mode, revision, artifact, output, reference }, readBatch = sample, stateDir = join(root, 'apps/supervisor/target/test/3f-performance')) {
  if (!output || existsSync(output)) throw Error('请指定新的测速输出路径');
  const started = performance.now();
  const report = { mode, revision, ...host, startedAt: new Date().toISOString(), loadAverage: loadavg(),
    clock: 'host monotonic (Node/libuv and native tree proxy)', batches: [] };
  const temp = mkdtempSync(join(tmpdir(), 'rd-f11-'));
  let code = 1;
  try {
    if (!['quick', 'confirm', 'slice'].includes(mode) || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(revision) ||
        !artifact || (mode === 'confirm') !== Boolean(reference)) throw Error('测速参数无效');
    const candidate = await identify(artifact);
    if (revision !== candidate.revision) throw Error('请求提交与候选产物不符');
    report.artifactDigest = candidate.artifactDigest;
    const health = calibration();
    report.calibration = health ?? null;
    if (reference) {
      const identity = await identify(reference);
      if (!health || identity.revision !== health.revision || identity.artifactDigest !== health.artifactDigest)
        throw Error('健康对照须匹配本机预先登记的提交及产物摘要');
      report.reference = { ...identity, batches: [] };
    }
    const targets = [[artifact, report], ...(reference ? [[reference, report.reference]] : [])];
    for (let i = 0; i < (mode === 'quick' ? 1 : 3); i++) {
      for (const [dir, result] of targets) {
        const count = mode === 'quick' ? 5 : 20;
        const raw = readBatch(resolve(dir), count, temp);
        result.batches.push(summarizeBatch(raw, count));
      }
    }
    for (const [dir, result] of targets) {
      if (new Set(result.batches.map(b => b.page.world.worldId)).size !== result.batches.length)
        throw Error('U03 批次重复使用了同一世界');
      const after = await identify(dir);
      if (after.revision !== result.revision || after.artifactDigest !== result.artifactDigest)
        throw Error('采样期间产物身份发生变化');
      result.summary = summarizeRun(result.batches);
    }
    const decision = verdict(mode, report.summary, report.reference?.summary, health);
    const key = sha(JSON.stringify([host, candidate, health]));
    const disposition = schedulingDecision(stateDir, key, mode, decision, output);
    code = disposition.code;
    Object.assign(report, disposition);
  } catch (err) {
    code = 1;
    Object.assign(report, { code, reason: String(err.message), action: 'evidenceError' });
  } finally { rmSync(temp, { recursive: true, force: true }); }
  Object.assign(report, { endedAt: new Date().toISOString(), durationMs: performance.now() - started,
    status: ['passed', 'failed', 'pending'][code] });
  writeFileSync(output, JSON.stringify(report) + '\n', { flag: 'wx' });
  console.log('U03/U14', report.status, report.action, output);
  return code;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: Object.fromEntries(
    ['mode', 'revision', 'artifact', 'output', 'reference'].map(name => [name, { type: 'string' }])) });
  process.exitCode = await runPerformance(values);
}
