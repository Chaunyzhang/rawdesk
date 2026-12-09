import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, globSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, hostname, loadavg, platform, tmpdir } from 'node:os';
import path, { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

export function checkoutFileNames(directory, absolutePaths, paths = path) {
  const names = absolutePaths.map(file => paths.relative(directory, file).split(paths.sep).join('/'));
  return [...new Set(names)].sort();
}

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
  // workspace resolution and actual native proxy, excluding test outputs.
  const projects = ['apps/*', 'packages/*', 'packages/domains/*'];
  const patterns = ['pnpm-lock.yaml', 'package.json', 'apps/supervisor/config/**/*', 'packages/contracts/schema/*.json',
    'packages/sqlite-store/migrations/*.sql', ...projects.flatMap(p => [p + '/package.json', p + '/target/src/**/*.js',
      p + '/target/generated/**/*.{js,json}'])];
  const files = globSync(patterns, { cwd: directory, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  const hash = createHash('sha256');
  for (const name of checkoutFileNames(directory, [...files, ...entries.map(name => join(directory, name))])) {
    hash.update(JSON.stringify([name, sha(readFileSync(join(directory, name)))]));
  }
  const artifactDigest = hash.digest('hex');
  const git = arg => execFileSync('git', ['-C', directory, 'rev-parse', arg], { encoding: 'utf8' }).trim();
  if (realpathSync(git('--show-toplevel')) !== directory) throw Error('候选不是已构建工作树根');
  return { revision: git('HEAD'), artifactDigest };
}

export function summarizeBatch(raw, count) {
  const { page, creation, warmup, hot } = raw ?? {};
  const required = ['conversation.read', 'inbox.list', 'occupancy.status', 'organization.listWorkers', 'organization.read'];
  if (!page?.commandId || creation?.commandId !== page.commandId || creation.status !== 'applied' ||
      !Number.isSafeInteger(creation.commitSequence) || creation.commitSequence <= 0 ||
      !page.world?.worldId || creation.result?.world?.worldId !== page.world.worldId ||
      !Array.isArray(page.reads) || page.reads.some(r => !r?.commandId) || new Set(page.reads.map(r => r.commandId)).size !== 5 ||
      ![page.startedMs, page.receivedMs, page.receiptMs].every(Number.isFinite) || !(page.startedMs <= page.receivedMs && page.receivedMs <= page.receiptMs) ||
      JSON.stringify(page.reads.map(r => r.method).sort()) !== JSON.stringify(required) ||
      page.reads.some(r => !Number.isFinite(r.returnedMs) || r.returnedMs < page.receiptMs)) throw Error('U03 创建回执或五读时刻不全');
  if (!Array.isArray(hot)) throw Error('U14 热样本缺失');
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

export function verdict(mode, candidate, reference) {
  const hasReadings = run => [run?.medianColdMs, run?.medianHotP50Ms].every(ms => Number.isFinite(ms) && ms >= 0);
  if (!hasReadings(candidate))
    return { code: 1, reason: '候选测速证据缺失', action: 'evidenceError' };
  if (mode === 'confirm' && !hasReadings(reference))
    return { code: 2, reason: '健康对照证据缺失或身份不符', action: 'verifyReference' };
  const coldLimit = mode === 'confirm' ? Math.max(300, reference.medianColdMs * 1.2) : 300;
  const hotLimit = mode === 'confirm' ? Math.max(100, reference.medianHotP50Ms * 1.2) : 100;
  if (candidate.medianColdMs <= coldLimit && candidate.medianHotP50Ms <= hotLimit)
    return { code: 0, reason: '有效样本过线', action: 'accept' };
  if (mode === 'quick') return { code: 2, reason: '单批业务耗时超线', action: 'confirm' };
  return { code: 1, reason: mode === 'confirm' ? '同一指标超业务线且超过对照的 1.2 倍' : '三批中位数超线', action: 'reject' };
}

export function sampleBatch(artifact, hotCount, temp, runnerRoot = root) {
  const output = join(temp, 'batch.json');
  const result = spawnSync(process.execPath, [join(runnerRoot, 'node_modules/vitest/vitest.mjs'), 'run', fixture + '/performance.slice.test.ts'],
    { cwd: runnerRoot, env: { ...process.env, RAWDESK_PERFORMANCE_BATCH: JSON.stringify({ artifact, output, hotCount }) },
      encoding: 'utf8' });
  try {
    if (result.status !== 0 || !existsSync(output))
      throw Error(result.error?.message ?? (result.stderr + '\n' + result.stdout).slice(-6000));
    return json(output);
  } finally { rmSync(output, { force: true }); }
}

function sample(artifact, hotCount, temp) {
  return sampleBatch(artifact, hotCount, temp, root);
}

// Execute reference tree batch sampling and validation inside the reference tree itself
// so cross-protocol changes in the candidate do not reject a healthy prior slice-end tree.
export async function sampleReferenceBatch(referenceDir, hotCount, temp) {
  const refRoot = realpathSync(resolve(referenceDir));
  const scriptPath = join(refRoot, 'scripts/test-3f-performance.mjs');
  const vitestPath = join(refRoot, 'node_modules/vitest/vitest.mjs');
  if (!existsSync(scriptPath) || !existsSync(vitestPath))
    throw Error('健康对照须为自带测速脚本与 vitest 的构建树');
  const batchOut = join(temp, 'ref-summarized-batch.json');
  const rawTemp = mkdtempSync(join(temp, 'ref-raw-'));
  const runner = `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { spawnSync } from 'node:child_process';
    const [refRoot, scriptUrl, vitestPath, rawTemp, batchOut, hotCountText] = process.argv.slice(1);
    const hotCount = Number(hotCountText);
    const refMod = await import(scriptUrl);
    let batch;
    if (typeof refMod.sampleBatch === 'function') {
      batch = await refMod.sampleBatch(refRoot, hotCount, rawTemp, refRoot);
    } else {
      const fixtureTest = 'apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts';
      const rawOut = join(rawTemp, 'raw-batch.json');
      const r = spawnSync(process.execPath, [vitestPath, 'run', fixtureTest], {
        cwd: refRoot,
        env: { ...process.env, RAWDESK_PERFORMANCE_BATCH: JSON.stringify({ artifact: refRoot, output: rawOut, hotCount }) },
        encoding: 'utf8',
      });
      if (r.status !== 0) throw Error(r.error?.message ?? (r.stderr + '\\n' + r.stdout).slice(-6000));
      const { readFileSync } = await import('node:fs');
      batch = JSON.parse(readFileSync(rawOut, 'utf8'));
    }
    const summarized = typeof refMod.summarizeBatch === 'function' ? await refMod.summarizeBatch(batch, hotCount) : batch;
    writeFileSync(batchOut, JSON.stringify(summarized));
  `;
  try {
    const result = spawnSync(process.execPath, [
      '--input-type=module', '-e', runner,
      refRoot, pathToFileURL(scriptPath).href, vitestPath, rawTemp, batchOut, String(hotCount),
    ], { cwd: refRoot, encoding: 'utf8' });
    if (result.status !== 0 || !existsSync(batchOut))
      throw Error(result.error?.message ?? (result.stderr + '\n' + result.stdout).slice(-6000));
    return json(batchOut);
  } finally {
    rmSync(batchOut, { force: true });
    rmSync(rawTemp, { recursive: true, force: true });
  }
}

export async function summarizeReferenceRun(referenceDir, batches) {
  const refRoot = realpathSync(resolve(referenceDir));
  const scriptPath = join(refRoot, 'scripts/test-3f-performance.mjs');
  if (!existsSync(scriptPath)) throw Error('健康对照须为自带测速脚本的构建树');
  const temp = mkdtempSync(join(tmpdir(), 'rd-f11-sum-'));
  const inPath = join(temp, 'batches.json');
  const outPath = join(temp, 'summary.json');
  writeFileSync(inPath, JSON.stringify(batches));
  const runner = `
    import { readFileSync, writeFileSync } from 'node:fs';
    const [scriptUrl, inPath, outPath] = process.argv.slice(1);
    const batches = JSON.parse(readFileSync(inPath, 'utf8'));
    const refMod = await import(scriptUrl);
    if (typeof refMod.summarizeRun !== 'function') process.exit(0);
    const summary = await refMod.summarizeRun(batches);
    writeFileSync(outPath, JSON.stringify(summary));
  `;
  try {
    const result = spawnSync(process.execPath, [
      '--input-type=module', '-e', runner, pathToFileURL(scriptPath).href, inPath, outPath,
    ], { cwd: refRoot, encoding: 'utf8' });
    if (result.status !== 0)
      throw Error(result.error?.message ?? (result.stderr + '\n' + result.stdout).slice(-6000));
    return existsSync(outPath) ? json(outPath) : summarizeRun(batches);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export function checkBatchWorlds(batches, requireAll = true) {
  const worlds = batches.map(b => b.page?.world?.worldId).filter(Boolean);
  if ((requireAll && worlds.length !== batches.length) || new Set(worlds).size !== worlds.length)
    throw Error('U03 批次重复使用了同一世界');
}

export async function runPerformance({ mode, revision, artifact, output, reference }, readBatch = sample, readCalibration = calibration) {
  if (!output || existsSync(output)) throw Error('请指定新的测速输出路径');
  const started = performance.now();
  const report = { mode, revision, ...host, startedAt: new Date().toISOString(), loadAverage: loadavg(),
    clock: 'host monotonic (Node/libuv and native tree proxy)', batches: [] };
  const temp = mkdtempSync(join(tmpdir(), 'rd-f11-'));
  let code = 1;
  try {
    if (!['quick', 'confirm', 'slice'].includes(mode) || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(revision) ||
        !artifact || (reference && mode !== 'confirm')) throw Error('测速参数无效');
    const candidate = await identify(artifact);
    if (revision !== candidate.revision) throw Error('请求提交与候选产物不符');
    report.artifactDigest = candidate.artifactDigest;
    report.calibration = null;
    try { report.calibration = readCalibration() ?? null; }
    catch (err) { report.calibrationError = String(err.message); }
    // An unusable reference leaves confirm pending. Still collect and validate
    // every candidate batch so a missing candidate receipt always fails.
    async function withReference(operation) {
      const result = report.reference;
      if (!result || result.error) return;
      try { await operation(result); }
      catch (err) { result.error = String(err.message); }
    }
    const ownReferenceTree = readBatch === sample;
    if (mode === 'confirm') {
      report.reference = { batches: [] };
      await withReference(async result => {
        if (!reference) throw Error('未提供健康对照产物');
        if (ownReferenceTree) {
          const refRoot = realpathSync(resolve(reference));
          if (!existsSync(join(refRoot, 'scripts/test-3f-performance.mjs')) ||
              !existsSync(join(refRoot, 'node_modules/vitest/vitest.mjs')))
            throw Error('健康对照须为自带测速脚本与 vitest 的构建树');
        }
        Object.assign(result, await identify(reference));
        if (result.revision !== report.calibration?.revision || result.artifactDigest !== report.calibration?.artifactDigest)
          throw Error('健康对照须匹配本机预先登记的提交及产物摘要');
      });
    }

    const count = mode === 'quick' ? 5 : 20;
    function measure(dir, result) {
      const startedAt = new Date().toISOString();
      const loadAverage = loadavg();
      const raw = readBatch(resolve(dir), count, temp);
      result.batches.push({ ...summarizeBatch(raw, count), startedAt, loadAverage });
    }
    async function measureReference(dir, result) {
      if (!ownReferenceTree) return measure(dir, result);
      const startedAt = new Date().toISOString();
      const loadAverage = loadavg();
      const summarized = await sampleReferenceBatch(dir, count, temp);
      result.batches.push({ ...summarized, startedAt, loadAverage });
    }
    for (let i = 0; i < (mode === 'quick' ? 1 : 3); i++) {
      measure(artifact, report);
      await withReference(result => measureReference(reference, result));
    }

    async function finish(dir, result, summarize = summarizeRun, requireAllWorlds = true) {
      checkBatchWorlds(result.batches, requireAllWorlds);
      const after = await identify(dir);
      if (after.revision !== result.revision || after.artifactDigest !== result.artifactDigest)
        throw Error('采样期间产物身份发生变化');
      result.summary = await summarize(result.batches);
    }
    await finish(artifact, report, summarizeRun, true);
    await withReference(result => finish(reference, result,
      ownReferenceTree ? batches => summarizeReferenceRun(reference, batches) : summarizeRun, !ownReferenceTree));
    const decision = verdict(mode, report.summary, report.reference?.summary);
    code = decision.code;
    Object.assign(report, decision);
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
