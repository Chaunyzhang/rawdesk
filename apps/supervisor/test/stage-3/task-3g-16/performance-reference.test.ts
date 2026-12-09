import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const {
  calibration, host, runPerformance, sampleReferenceBatch, summarizeBatch, summarizeRun, summarizeReferenceRun,
} = await import(new URL('../../../../../scripts/test-3f-performance.mjs', import.meta.url).href);

const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
const manifestModule = new URL('../../../src/runtime/artifact-digest.js', import.meta.url).href;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function syntheticBatch({ count, seed, coldMs, hotMs }: { count: number; seed: number; coldMs: number; hotMs: number }) {
  const worldId = `world-${seed}`;
  const pageCommand = `create-${seed}`;
  const receivedMs = 1000 + seed * 100;
  const receiptMs = receivedMs + 10;
  const reads = ['organization.listWorkers', 'inbox.list', 'conversation.read', 'occupancy.status', 'organization.read']
    .map((method, i) => ({
      method, commandId: `read-${seed}-${i}`, returnedMs: receivedMs + (i === 4 ? coldMs : 20 + i),
    }));
  const delivery = (i: number, tag: string) => {
    const messageId = `msg-${seed}-${tag}-${i}`;
    const commandId = `cmd-${seed}-${tag}-${i}`;
    const attemptId = `att-${seed}-${tag}-${i}`;
    const dReceived = 2000 + i * 50;
    const dDuration = i === 0 && tag === 'warmup' ? 120 : hotMs;
    return {
      worldId, messageId, commandId, attemptId,
      correlationId: sha(JSON.stringify([worldId, messageId])),
      receivedMs: dReceived,
      stdinWrittenMs: dReceived + dDuration,
      segments: { total: dDuration },
      receipt: {
        commandId, commitSequence: 10 + i, status: 'received',
        result: { messageId, deliveries: [{ messageId, commitSequence: 10 + i }] },
      },
    };
  };
  return {
    page: { world: { worldId }, commandId: pageCommand, startedMs: receivedMs - 5, receivedMs, receiptMs, reads },
    creation: { commandId: pageCommand, status: 'applied', commitSequence: 2, result: { world: { worldId } } },
    warmup: delivery(0, 'warmup'),
    hot: Array.from({ length: count }, (_, i) => delivery(i + 1, 'hot')),
  };
}

it('registers a post-slice healthy build in performance-health.json rather than pre-Stage-3G task-f02', () => {
  const healthPath = join(repo, 'apps/supervisor/test/stage-3/slice-i14/performance-health.json');
  const entries = JSON.parse(readFileSync(healthPath, 'utf8')) as {
    platform: string; arch: string; node: string; machine: string; revision: string; artifactDigest: string;
    source: string; samples: { coldMs: number; hotMs: number[] }[];
  }[];
  expect(entries.length).toBeGreaterThan(0);
  const current = calibration();
  expect(current).toBeDefined();
  expect(current!.revision).not.toBe('e6be721');
  expect(current!.revision).toMatch(/^[\da-f]{40}$/);
  expect(current!.artifactDigest).toMatch(/^[\da-f]{64}$/);
  expect(current!.samples.length).toBeGreaterThanOrEqual(3);
  for (const sample of current!.samples) {
    expect(sample.coldMs).toBeGreaterThan(0);
    expect(sample.hotMs.length).toBeGreaterThanOrEqual(20);
  }
});

it('drives confirm reference batches and summaries through the reference tree own cwd, script and vitest without breaking mock readBatch', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rd-g16-perf-ref-')));
  const refRoot = join(dir, 'reference-tree');
  const candRoot = join(dir, 'candidate-pkg');
  try {
    mkdirSync(join(refRoot, 'scripts'), { recursive: true });
    mkdirSync(join(refRoot, 'node_modules/vitest'), { recursive: true });
    const markerFile = join(refRoot, 'observed-run.json');
    const stubVitest = join(refRoot, 'node_modules/vitest/vitest.mjs');
    writeFileSync(stubVitest, `import { writeFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      const env = JSON.parse(process.env.RAWDESK_PERFORMANCE_BATCH || '{}');
      writeFileSync(env.output, JSON.stringify({ args, cwd: process.cwd(), marker: 'ref-vitest', customSchema: true }));
    `);
    writeFileSync(join(refRoot, 'scripts/test-3f-performance.mjs'), `import { readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { spawnSync } from 'node:child_process';
      export function sampleBatch(artifact, hotCount, temp, runnerRoot) {
        const output = join(temp, 'out.json');
        const vitest = join(runnerRoot, 'node_modules/vitest/vitest.mjs');
        const run = spawnSync(process.execPath, [vitest, 'run', 'ref-fixture.slice.test.ts'], {
          cwd: runnerRoot,
          env: { ...process.env, RAWDESK_PERFORMANCE_BATCH: JSON.stringify({ artifact, output, hotCount }) },
          encoding: 'utf8',
        });
        if (run.status !== 0) throw Error(run.stderr || run.stdout);
        return JSON.parse(readFileSync(output, 'utf8'));
      }
      export function summarizeBatch(raw, count) {
        if (!raw.customSchema || raw.cwd !== ${JSON.stringify(refRoot)}) throw Error('unexpected candidate raw coupling');
        writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ cwd: raw.cwd, args: raw.args, count }));
        // Intentionally omit candidate U03/U14 raw fields to verify zero candidate schema coupling.
        return { coldMs: 210, hotMs: [40, 42, 44], p50Ms: 42, p99Ms: 44, maxMs: 44, spreadMs: 4 };
      }
      export function summarizeRun(batches) {
        return { medianColdMs: batches[0].coldMs, medianHotP50Ms: batches[0].p50Ms, p99Ms: 44, maxMs: 44, medianSpreadMs: 4,
          exceedances: [], viaReferenceRun: true };
      }
    `);

    const batch = await sampleReferenceBatch(refRoot, 3, dir);
    expect(batch).toMatchObject({ coldMs: 210, p50Ms: 42 });
    const observed = JSON.parse(readFileSync(markerFile, 'utf8'));
    expect(observed).toMatchObject({ cwd: refRoot, args: ['run', 'ref-fixture.slice.test.ts'], count: 3 });
    const runSummary = await summarizeReferenceRun(refRoot, [batch, batch, batch]);
    expect(runSummary).toMatchObject({ medianColdMs: 210, medianHotP50Ms: 42, viaReferenceRun: true });

    const brokenRef = join(dir, 'broken-ref');
    mkdirSync(brokenRef, { recursive: true });
    await expect(sampleReferenceBatch(brokenRef, 3, dir)).rejects.toThrow(/自带测速脚本/);

    const proxyName = 'rawdesk-tree-proxy' + (process.platform === 'win32' ? '.exe' : '');
    const files = { 'bin/engine.js': 'engine', 'bin/driver-host.js': 'host', ['bin/' + proxyName]: 'proxy' };
    for (const root of [candRoot, brokenRef]) {
      mkdirSync(join(root, 'bin'), { recursive: true });
      for (const [rel, body] of Object.entries(files)) {
        const target = join(root, rel);
        writeFileSync(target, body);
        if (rel.startsWith('bin/' + proxyName)) chmodSync(target, 0o755);
      }
    }
    const { artifactDigest } = await import(manifestModule);
    for (const [root, revision] of [[candRoot, 'c'.repeat(40)], [brokenRef, 'r'.repeat(40)]] as const) {
      const manifest: Record<string, unknown> = {
        format: 1, buildId: 'test', sourceCommit: revision, platform: host.platform, arch: host.arch,
        runtime: { node: process.version, abi: process.versions.modules },
        files: Object.keys(files).sort().map(p => ({ path: p, executable: p.endsWith(proxyName) })),
      };
      manifest.build = { buildId: 'test', artifactDigest: await artifactDigest(root, manifest) };
      writeFileSync(join(root, 'build-manifest.json'), JSON.stringify({ manifest }));
    }
    const refDigest = JSON.parse(readFileSync(join(brokenRef, 'build-manifest.json'), 'utf8')).manifest.build.artifactDigest;
    const refCal = { ...host, revision: 'r'.repeat(40), artifactDigest: refDigest };
    let seq = 0;
    const output = join(dir, 'confirm-mock.json');
    const code = await runPerformance({ mode: 'confirm', revision: 'c'.repeat(40), artifact: candRoot, reference: brokenRef, output },
      (_dir: unknown, count: number) => syntheticBatch({ count, seed: ++seq, coldMs: 180, hotMs: 45 }),
      () => refCal);
    expect(code).toBe(0);
    expect(summarizeRun([summarizeBatch(syntheticBatch({ count: 2, seed: 99, coldMs: 120, hotMs: 30 }), 2)]).medianColdMs).toBe(120);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
