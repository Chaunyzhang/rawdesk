import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep, win32 } from 'node:path';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const gate = await import(new URL('../../../../../scripts/test-3f-performance.mjs', import.meta.url).href);
const caller = await import(new URL('../../../../../scripts/test-field-regressions.mjs', import.meta.url).href);
const capture = JSON.parse(readFileSync(new URL('../slice-i14/performance-quick.json', import.meta.url), 'utf8'));
const batch = () => structuredClone(capture.batches[0]);

it('accepts the captured five-read and five-delivery report at the F03 boundary', () => {
  const sample = gate.summarizeBatch(batch(), 5);
  const summary = gate.summarizeRun([sample]);
  expect(summary.medianColdMs).toBeCloseTo(258.95, 2);
  expect([sample.p50Ms, sample.maxMs].map(ms => Math.round(ms))).toEqual([66, 67]);
  // F03 checks the platform of the caller. The stored observations were captured on Darwin.
  const verify = () => caller.checkPerformance(capture, capture, 0);
  if (process.platform === capture.platform) expect(verify()).toBe(0);
  else expect(verify).toThrow(/身份/);
});

it('uses only cold and five-hot P50 for quick, including both exact limits', () => {
  const hotMs = [20, 60, 100, 110, 400];
  const measured = gate.summarizeRun([{ coldMs: 300, p50Ms: 100, hotMs, spreadMs: 380 }]);
  expect(measured).toMatchObject({ p99Ms: 400, maxMs: 400, medianSpreadMs: 380 });
  expect(measured.exceedances).toHaveLength(2);
  for (const metric of ['medianColdMs', 'medianHotP50Ms'])
    expect(gate.verdict('quick', { ...measured, [metric]: measured[metric] + 1 })).toMatchObject({ code: 2, action: 'confirm' });
  expect(gate.verdict('quick', measured)).toMatchObject({ code: 0, action: 'accept' });
});

const metrics = (cold: number, hot: number) => ({ medianColdMs: cold, medianHotP50Ms: hot });
it.each([
  // One metric can pass absolutely and the other relatively, including equality.
  { candidate: metrics(300, 150), reference: metrics(234, 125), code: 0 },
  { candidate: metrics(375, 100), reference: metrics(312.5, 50), code: 0 },
  { candidate: metrics(375.01, 100), reference: metrics(312.5, 50), code: 1 },
  { candidate: metrics(300, 150.01), reference: metrics(234, 125), code: 1 },
  { candidate: metrics(381, 65), reference: metrics(234, 65), code: 1 },
  { candidate: metrics(381, 150), reference: metrics(390, 155), code: 0 },
  { candidate: metrics(234, 65), reference: undefined, code: 2 },
  { candidate: metrics(234, 65), reference: metrics(234, NaN), code: 2 },
  { candidate: metrics(NaN, 65), reference: undefined, code: 1 },
])('compares each confirm metric against its own reference: %j', ({ candidate, reference, code }) => {
  expect(gate.verdict('confirm', candidate, reference).code).toBe(code);
});

it('compares the medians of three batches and retains all outliers in the report', () => {
  const batches = [250, 381, 382].map((coldMs, i) => ({ coldMs, p50Ms: [98, 99, 105][i], spreadMs: 0,
    hotMs: Array(20).fill([98, 99, 105][i]) }));
  const candidate = gate.summarizeRun(batches);
  expect(candidate).toMatchObject({ medianColdMs: 381, medianHotP50Ms: 99, p99Ms: 105, maxMs: 105 });
  expect(candidate.exceedances).toHaveLength(22);
  expect(gate.verdict('confirm', candidate, { ...candidate, medianSpreadMs: 500 }).code).toBe(0);
  expect(gate.verdict('slice', candidate).code).toBe(1);
});

it('rejects a missing first read, receipt, warm-up or original-message timestamp', () => {
  const raw = batch();
  raw.page.reads.pop();
  expect(() => gate.summarizeBatch(raw, 5)).toThrow(/U03/);
  for (const field of ['receipt', 'stdinWrittenMs', 'correlationId']) {
    const raw = batch();
    delete raw.hot[0][field];
    expect(() => gate.summarizeBatch(raw, 5)).toThrow(/U14/);
  }
  const noWarmup = batch();
  delete noWarmup.warmup;
  expect(() => gate.summarizeBatch(noWarmup, 5)).toThrow(/U14/);
});

it('labels malformed read and delivery collections and non-finite start times', () => {
  for (const patch of [{ reads: undefined }, { reads: [null] }, { startedMs: -Infinity }]) {
    const raw = batch();
    Object.assign(raw.page, patch);
    expect(() => gate.summarizeBatch(raw, 5)).toThrow(/^U03/);
  }
  expect(() => gate.summarizeBatch({ ...batch(), hot: null }, 5)).toThrow(/^U14/);
});

it('deduplicates and sorts portable names relative to Windows roots, including a drive root', () => {
  for (const root of ['D:\\', 'D:\\build\\']) {
    const files = ['apps/entry', 'apps\\entry', 'apps/z', 'apps0/a'].map(file => root + file);
    expect(gate.checkoutFileNames(root, files, win32)).toEqual(['apps/entry', 'apps/z', 'apps0/a']);
  }
});

const candidateRevision = 'c'.repeat(40);
const referenceRevision = 'a'.repeat(40);
const proxy = process.platform === 'win32' ? 'rawdesk-tree-proxy.exe' : 'rawdesk-tree-proxy';
// Precomputed portable-v2 digests of the four entries below (including bin/).
const fixtureDigest = process.platform === 'win32'
  ? '610973fb7fb7f7333ce35906f85a28b2be8c52c1d4ed6129cbb1adf7990d26bf'
  : 'a1a1b40e2e15803ec361a5b1fb31dbefd6fe9b11062777f584cfccaa361e74f2';

function packaged(root: string, name: string, revision: string) {
  const dir = join(root, name);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', 'engine.js'), 'engine\n');
  writeFileSync(join(dir, 'bin', 'driver-host.js'), 'host\n');
  writeFileSync(join(dir, 'bin', proxy), 'proxy\n', { mode: 0o700 });
  writeFileSync(join(dir, 'build-manifest.json'), JSON.stringify({ manifest: { platform: process.platform,
    arch: process.arch, sourceCommit: revision, artifactDigestFormat: 'portable-v2', executablePaths: ['bin/' + proxy],
    build: { artifactDigest: fixtureDigest } } }));
  return dir;
}

function observations(worldId: string, count: number, cold = 300, hot = 100) {
  const delivery = (i: number) => {
    const messageId = 'message-' + i, commandId = 'send-' + i;
    return { worldId, messageId, commandId, attemptId: 'round-' + i,
      correlationId: createHash('sha256').update(JSON.stringify([worldId, messageId])).digest('hex'),
      receivedMs: 1000, stdinWrittenMs: 1000 + hot, segments: { total: hot },
      receipt: { commandId, status: 'received', commitSequence: i + 2,
        result: { messageId, deliveries: [{ messageId, commitSequence: i + 2 }] } } };
  };
  return { page: { world: { worldId }, commandId: 'create', startedMs: 0, receivedMs: 1, receiptMs: 5,
    reads: ['organization.read', 'organization.listWorkers', 'inbox.list', 'conversation.read', 'occupancy.status']
      .map(method => ({ method, commandId: method, returnedMs: 1 + cold })) },
    creation: { commandId: 'create', status: 'applied', commitSequence: 1, result: { world: { worldId } } },
    warmup: delivery(0), hot: Array.from({ length: count }, (_, i) => delivery(i + 1)) };
}

async function withBuilds(test: (candidate: string, reference: string, output: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'f11-identity-'));
  try {
    await test(packaged(dir, 'candidate', candidateRevision), packaged(dir, 'reference', referenceRevision), join(dir, 'report.json'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const registered = () => ({ revision: referenceRevision, artifactDigest: fixtureDigest });

it('verifies a packaged manifest, catches altered bytes, and preserves an existing report', async () => {
  await withBuilds(async (candidate, reference, output) => {
    expect(await gate.identify(reference + sep)).toEqual(registered());
    writeFileSync(join(reference, 'bin', 'driver-host.js'), 'changed\n');
    await expect(gate.identify(reference)).rejects.toThrow(/摘要/);
    writeFileSync(output, 'earlier report');
    await expect(gate.runPerformance({ mode: 'quick', revision: candidateRevision, artifact: candidate, output },
      () => { throw Error('unexpected sampling'); })).rejects.toThrow(/新.*路径/);
    expect(readFileSync(output, 'utf8')).toBe('earlier report');
  });
});

it.each([
  { name: 'quick boundary', mode: 'quick', candidateCold: 300, referenceCold: 234, code: 0 },
  { name: 'quick over', mode: 'quick', candidateCold: 301, referenceCold: 234, code: 2 },
  { name: 'confirmed regression', mode: 'confirm', candidateCold: 381, referenceCold: 234, code: 1 },
  { name: 'loaded reference', mode: 'confirm', candidateCold: 390, referenceCold: 410, code: 0 },
  { name: 'independent slice', mode: 'slice', candidateCold: 381, referenceCold: 234, code: 1 },
])('writes the raw batches and exit decision for $name', async ({ mode, candidateCold, referenceCold, code }) => {
  await withBuilds(async (candidate, reference, output) => {
    const calls: string[] = [];
    const options = { mode, revision: candidateRevision, artifact: candidate, output, ...(mode === 'confirm' && { reference }) };
    const result = await gate.runPerformance(options, (dir: string, count: number) => {
      calls.push(basename(dir));
      expect(count).toBe(mode === 'quick' ? 5 : 20);
      return observations('world-' + calls.length, count, dir === candidate ? candidateCold : referenceCold);
    }, registered);
    expect(calls).toEqual(mode === 'quick' ? ['candidate'] : mode === 'slice' ? Array(3).fill('candidate') :
      ['candidate', 'reference', 'candidate', 'reference', 'candidate', 'reference']);
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(result).toBe(code);
    expect(report).toMatchObject({ mode, code, status: ['passed', 'failed', 'pending'][code], revision: candidateRevision,
      artifactDigest: fixtureDigest, summary: { medianColdMs: candidateCold, medianHotP50Ms: 100 } });
    expect(caller.checkPerformance(report, options, result)).toBe(code);
  });
});

it.each([
  ['no reference', 2, 3, 0], ['wrong identity', 2, 3, 0], ['invalid reference batch', 2, 3, 1],
  ['both missing evidence', 1, 2, 1], ['repeated world', 1, 3, 3], ['candidate changed', 1, 3, 3],
  ['reference changed', 2, 3, 3],
] as const)('retains evidence and returns the correct exit code for %s', async (fault, code, candidateBatches, referenceBatches) => {
  await withBuilds(async (candidate, reference, output) => {
    let candidates = 0, references = 0;
    const options = { mode: 'confirm', revision: candidateRevision, artifact: candidate, output,
      ...(fault !== 'no reference' && { reference: fault === 'wrong identity' ? candidate : reference }) };
    const result = await gate.runPerformance(options, (dir: string, count: number) => {
      const isCandidate = dir === candidate;
      const i = isCandidate ? ++candidates : ++references;
      const world = fault === 'repeated world' && isCandidate ? 'same' : basename(dir) + i;
      const raw = observations(world, count);
      if ((!isCandidate && fault === 'invalid reference batch') || (fault === 'both missing evidence' && (!isCandidate || i === 2)))
        raw.hot.pop();
      if (i === 3 && ((isCandidate && fault === 'candidate changed') || (!isCandidate && fault === 'reference changed'))) {
        const path = join(dir, 'build-manifest.json');
        const manifest = JSON.parse(readFileSync(path, 'utf8'));
        manifest.manifest.sourceCommit = 'b'.repeat(40);
        writeFileSync(path, JSON.stringify(manifest));
      }
      return raw;
    }, registered);
    expect([candidates, references]).toEqual([candidateBatches, referenceBatches]);
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(result).toBe(code);
    expect(report).toMatchObject({ code, status: code === 2 ? 'pending' : 'failed',
      action: code === 2 ? 'verifyReference' : 'evidenceError' });
    if (code === 2) {
      expect(report.batches).toHaveLength(3);
      expect(report.reference.error).toBeTruthy();
      expect(caller.checkPerformance(report, options, result)).toBe(2);
    } else {
      expect(report.reason).toMatch(fault === 'both missing evidence' ? /U14/ : fault === 'repeated world' ? /重复/ : /身份发生变化/);
    }
  });
});

it('records the first create across open readers and releases every probe listener', () => {
  const original = () => new EventEmitter();
  const readline = { createInterface: original };
  const writeFileSync = vi.fn();
  const modules = new Map<string, object>([
    ['node:readline', readline], ['node:fs', { writeFileSync }],
    ['node:module', { syncBuiltinESMExports() {} }], ['node:worker_threads', { isMainThread: true }],
  ]);
  const source = readFileSync(new URL('../slice-i14/performance-receive.cjs', import.meta.url), 'utf8');
  runInNewContext(source, { require: (name: string) => modules.get(name), process });
  const first = readline.createInterface(), second = readline.createInterface();
  const command = JSON.stringify({ kind: 'command', request: { method: 'organization.create', commandId: 'original' } });
  first.emit('line', 'invalid "organization.create"');
  first.emit('line', JSON.stringify({ kind: 'reply', request: { method: 'organization.create' } }));
  expect(writeFileSync).not.toHaveBeenCalled();
  second.emit('line', command);
  first.emit('line', command);
  expect(writeFileSync).toHaveBeenCalledTimes(1);
  expect(JSON.parse(writeFileSync.mock.calls[0]![1])).toMatchObject({ commandId: 'original', receivedMs: expect.any(Number) });
  expect([first.listenerCount('line'), second.listenerCount('line')]).toEqual([0, 0]);
  expect(readline.createInterface).toBe(original);
});
