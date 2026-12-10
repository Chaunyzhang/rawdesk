import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { freemem, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { registerSegment, segmentArchiver } from '@rawdesk/artifact-store/raw-segments';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { holderCapacity } from '../../../target/src/host-capacity.js';
import { saveEntry } from '../../../target/src/inventory.js';
import { HostPool } from '../../../target/src/host-pool.js';
import { completeMarker, nativeBuild, rowBytes, treeFixture, untilProgress } from '../../../target/test/stage-3/acceptance/native-trees.js';

const world = { deviceId: 'fixture-device', instanceId: 'fixture-instance', worldId: 'fixture-world' };
const execution = { deviceId: world.deviceId, instanceId: world.instanceId };

const { values } = parseArgs({
  options: {
    phase: { type: 'string', default: 'all' },
    trees: { type: 'string' },
    'hot-percent': { type: 'string', default: '30' },
    'native-build': { type: 'string' },
    quota: { type: 'string' },
  },
});

if (values['native-build']) process.env.RAWDESK_S3_NATIVE_BUILD = values['native-build'];

const countFor = fallback => {
  const n = Number(values.trees ?? process.env.RAWDESK_S3_TREES ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1) throw Error('Expected a positive whole tree count');
  return n;
};

async function measurePressure() {
  const trees = countFor(50);
  const quota = Number(values.quota ?? 32 * 1024 * 1024);
  const hotPercent = Number(values['hot-percent']);
  const hot = Math.ceil(trees * hotPercent / 100);
  const signal = AbortSignal.timeout(9 * 60_000);
  const root = await mkdtemp(join(tmpdir(), 'rd-s3-measure-pressure-'));
  const group = await treeFixture(join(root, 'instances', world.instanceId), world, quota, join(root, 'candidate'));
  const build = nativeBuild(join(root, 'candidate'));
  const holder = holderCapacity(join(root, 'instances', world.instanceId), build.root);
  const archive = segmentArchiver(join(root, 'archive'));
  const db = openWorldDatabase({ path: join(root, 'world.sqlite'), world });
  const writer = worldTransactions(db, world);
  const actor = { principal: 'owner', subjectId: 'fixture', source: execution, sourceGeneration: 1 };
  try {
    const opened = [];
    for (let i = 0; i < trees; i++) opened.push(await group.spawnTree(group.treeRef(i), signal));
    const hotTrees = opened.slice(0, hot);
    const rows = Math.ceil(quota / rowBytes) + 16;
    const row = Buffer.alloc(rowBytes, 120);
    row[row.length - 1] = 10;
    const expected = createHash('sha256');
    for (let i = 0; i < rows; i++) expected.update(row);
    expected.update(completeMarker);
    const expectedDigest = expected.digest('hex');

    await Promise.all(hotTrees.map(async tree => {
      await tree.sendRows(rows);
      await untilProgress(() => tree.boundary(), value => value.pipeWait.waits > value.pipeWait.resumes, signal, { dir: tree.spool });
    }));
    for (const tree of opened) {
      const cmd = { protocolMajor: 1, commandId: tree.header().requestId, method: 'execution.stageMeasure', target: world, params: {} };
      const res = writer.commit(cmd, actor, tx => {
        tx.apply({ rows: [{ ref: { domain: 'occupancy.attempt', id: tree.round.attemptId }, expectedVersion: 0,
          next: { version: 1, value: { state: 'inRound', binding: { round: tree.round, scope: 'world', worldId: world.worldId }, tree: tree.tree } } }] });
        return { status: 'applied', commandId: cmd.commandId, commitSequence: tx.commitSequence, result: {} };
      });
      if ('error' in res) throw Error(res.error.code);
    }
    const samples = await Promise.all(opened.map(async tree => ({
      treeId: tree.tree.treeId,
      usage: await holder.usage(tree.identity).catch(() => undefined),
    })));
    await Promise.all(opened.map(async tree => {
      const receipt = await tree.interrupt();
      if (receipt.outcome !== 'osAcknowledged') throw Error('Interrupt not acknowledged: ' + tree.tree.treeId);
    }));
    await Promise.all(hotTrees.map(async tree => {
      let observed, storedThrough = 0, tailSeals = 0;
      const abort = new AbortController();
      const stop = AbortSignal.any([signal, abort.signal]);
      const output = tree.output(rows * rowBytes + completeMarker.length, stop).then(r => { observed = r; return r; });
      const drain = untilProgress(async () => {
        const sealTail = observed !== undefined && tailSeals === 0;
        if (sealTail) tailSeals++;
        let sample = await tree.boundary(sealTail);
        if (sample.gaps.length) throw Error('Source gap on ' + tree.tree.treeId);
        const pending = sample.segments.filter(s => s.last > storedThrough);
        for (const range of pending) {
          const saved = await archive.store({ scope: 'world', worldId: world.worldId, attemptId: tree.round.attemptId,
            tree: tree.tree, stream: 'rawOutput', first: range.first, last: range.last,
            sourceFile: join(tree.spool, range.first.toString(16).padStart(16, '0') + '.seg') });
          const cmd = { protocolMajor: 1, commandId: tree.header().requestId, method: 'execution.archive', target: world, params: {} };
          const res = writer.commit(cmd, actor, tx => ({ status: 'applied', commandId: cmd.commandId,
            commitSequence: tx.commitSequence, result: registerSegment(tx, saved) }));
          if ('error' in res) throw Error(res.error.code);
          const pos = res.result;
          storedThrough = pos.contiguousThrough;
          for (const consumer of ['engine', 'archive'])
            await tree.archiveAck({ kind: 'tree.ack', tree: tree.tree, header: tree.header(), position: { ...pos, consumer } });
        }
        if (pending.length > 0 || sealTail) sample = await tree.boundary(false);
        return sample;
      }, sample => tailSeals === 1 && observed !== undefined && storedThrough === observed.through && sample.segments.length === 0,
      stop, { dir: tree.spool, after: output });
      try { await Promise.all([output, drain]); } catch (err) { abort.abort(err); await Promise.allSettled([output, drain]); throw err; }
      const result = await output;
      if (result.digest !== expectedDigest || result.bytes !== rows * rowBytes + completeMarker.length) {
        throw Error('Digest mismatch on ' + tree.tree.treeId);
      }
    }));
    const missingSamples = samples.filter(s => !s.usage || typeof s.usage.bytes !== 'number' || typeof s.usage.fileDescriptors !== 'number');
    console.log(JSON.stringify({
      phase: 'pressure', trees, hotTrees: hot, quotaBytes: quota,
      totalRssBytes: samples.reduce((n, s) => n + (s.usage?.bytes ?? 0), 0),
      maxFds: Math.max(...samples.map(s => s.usage?.fileDescriptors ?? 0)),
      missingSamples: missingSamples.length,
    }));
    if (missingSamples.length) throw Error('Missing RSS/FD samples for ' + missingSamples.length + ' trees');
  } finally {
    try { await group.close(); }
    finally { try { await archive.close(); } finally { db.close(); await rm(root, { recursive: true, force: true }); } }
  }
}

async function measureCapacity() {
  const trees = countFor(20);
  const quota = Number(values.quota ?? 32 * 1024 * 1024);
  const signal = AbortSignal.timeout(8 * 60_000);
  const root = await mkdtemp(join(tmpdir(), 'rd-s3-measure-capacity-'));
  const buildRoot = join(root, 'candidate');
  const build = nativeBuild(buildRoot);
  const instanceRoot = join(root, 'instances', world.instanceId);
  const group = await treeFixture(instanceRoot, world, quota, buildRoot);
  try {
    const calibration = await group.spawnTree(group.treeRef(0), signal);
    const holder = holderCapacity(instanceRoot, build.root);
    const idleTree = await holder.usage(calibration.identity);
    await group.release(calibration.tree.treeId);
    if (!idleTree) throw Error('Missing calibration tree resource sample');
    const pool = new HostPool({ instanceRoot, versionRoot: build.root, execution, bootId: calibration.identity.bootId }, {
      async measure() { return { available: { bytes: freemem() }, idleTree }; },
      hostSessions() { return undefined; },
    });
    const account = { accountRef: 'test-account', version: 1,
      registration: { execution, configRef: 'fixture-only', driverId: 'codex', authMode: 'apiKey' } };
    const opened = [], requested = [];
    for (let i = 1; i <= trees; i++) {
      const tree = group.treeRef(i);
      requested.push(tree);
      const allocation = await pool.reserve({ tree, account, compatibilityVersion: 'fixture' });
      if (allocation.state !== 'reserved') continue;
      const started = await group.spawnTree(tree, signal);
      const { identity, round, controlSocket } = started;
      await saveEntry(instanceRoot, { tree, execution, controller: execution, bootId: identity.bootId,
        controlSocket, executableDigest: identity.executableDigest, proxy: identity.proxy, ...(identity.agent && { agent: identity.agent }) }, true);
      const header = started.header();
      await pool.observe(tree.launchId, 'idle', { binding: { proxyHeader: header, expectedRound: round,
        request: { kind: 'tree.challenge', challenge: 'capacity', tree, header } } });
      opened.push(started);
    }
    const usages = await Promise.all(opened.map(async t => holder.usage(t.identity).catch(() => undefined)));
    for (const t of requested) {
      await group.release(t.treeId);
      if (await pool.read(t.launchId)) await pool.release(t);
    }
    const end = await pool.inventory();
    console.log(JSON.stringify({
      phase: 'capacity', trees, opened: opened.length, idleTree,
      totalRssBytes: usages.reduce((n, u) => n + (u?.bytes ?? 0), 0),
      maxFds: Math.max(0, ...usages.map(u => u?.fileDescriptors ?? 0)),
      unreleased: end.filter(r => r.state !== 'released').length,
    }));
    if (usages.some(u => !u || typeof u.bytes !== 'number' || typeof u.fileDescriptors !== 'number')) {
      throw Error('Missing RSS or FD sample on an opened tree');
    }
    if (end.some(r => r.state !== 'released')) throw Error('Unreleased reservations remain after capacity scale test');
  } finally {
    try { await group.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

if (values.phase === 'pressure' || values.phase === 'all') await measurePressure();
if (values.phase === 'capacity' || values.phase === 'all') await measureCapacity();
