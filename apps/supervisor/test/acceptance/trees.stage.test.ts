import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { freemem, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { registerSegment, segmentArchiver } from '@rawdesk/artifact-store/raw-segments';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import type { TreeRef } from '@rawdesk/contracts/tree';
import { holderCapacity } from '../../src/host-capacity.js';
import { saveEntry } from '../../src/inventory.js';
import { HostPool } from '../../src/host-pool.js';
import { completeMarker, nativeBuild, rowBytes, treeFixture, untilProgress } from './native-trees.js';

const world = { deviceId: 'fixture-device', instanceId: 'fixture-instance', worldId: 'fixture-world' };
const execution = { deviceId: world.deviceId, instanceId: world.instanceId };
const quota = 256 * 1024;
const treeCount = 2;

const errorName = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : error instanceof Error ? error.name : 'FailedReceipt';
};

class IncorrectOutput extends Error {}

it('pressure: keeps native control usable while the vendor pipe waits and drains all retained output', async () => {
  const hotCount = 1;
  const stop = new AbortController();
  const signal = stop.signal;
  const root = await mkdtemp(join(tmpdir(), 'rd-s3-pressure-'));
  const group = await treeFixture(join(root, 'instances', world.instanceId), world, quota, join(root, 'candidate')).catch(async error => {
    await rm(root, { recursive: true, force: true });
    throw error;
  });
  let db: ReturnType<typeof openWorldDatabase> | undefined;
  const actor = { principal: 'owner' as const, subjectId: 'fixture', source: execution, sourceGeneration: 1 };
  const archive = segmentArchiver(join(root, 'archive'));
  const integrityFailures: IncorrectOutput[] = [];
  const failures: { tree: string; phase: string; reason: string }[] = [];
  try {
    db = openWorldDatabase({ path: join(root, 'world.sqlite'), world });
    const writer = worldTransactions(db, world);
    const opened: Awaited<ReturnType<typeof group.spawnTree>>[] = [];
    for (let i = 0; i < treeCount; i++) {
      const tree = group.treeRef(i);
      try { opened.push(await group.spawnTree(tree, signal)); }
      catch (error) { failures.push({ tree: tree.treeId, phase: 'launch', reason: errorName(error) }); }
    }
    const hotTrees = opened.slice(0, hotCount);
    const rows = Math.ceil(quota / rowBytes) + 16;
    const expected = createHash('sha256');
    const row = Buffer.alloc(rowBytes, 120);
    row[row.length - 1] = 10;
    for (let count = 0; count < rows; count++) expected.update(row);
    expected.update(completeMarker);
    const expectedDigest = expected.digest('hex');

    const runPhase = async <T, R>(values: readonly T[], action: (value: T) => Promise<R>, name: string) => {
      const results = await Promise.allSettled(values.map(action));
      for (const [index, result] of results.entries()) {
        if (result.status === 'rejected') {
          if (result.reason instanceof IncorrectOutput) integrityFailures.push(result.reason);
          failures.push({ tree: String(index), phase: name, reason: result.reason instanceof Error ? result.reason.message : errorName(result.reason) });
        }
      }
      return results;
    };

    const pressured = await runPhase(hotTrees, async tree => {
      await tree.sendRows(rows);
      const reading = await untilProgress(
        () => tree.boundary(),
        value => value.pipeWait.waits > value.pipeWait.resumes,
        signal,
        { dir: tree.spool },
      );
      return reading.pipeWait.stoppedBytes;
    }, 'backpressure');

    for (const tree of opened) {
      const command = { protocolMajor: 1, commandId: tree.header().requestId, method: 'execution.stageMeasure', target: world, params: {} };
      const result = writer.commit(command, actor, tx => {
        tx.apply({
          rows: [{
            ref: { domain: 'occupancy.attempt', id: tree.round.attemptId },
            expectedVersion: 0,
            next: { version: 1, value: { state: 'inRound', binding: { round: tree.round, scope: 'world', worldId: world.worldId }, tree: tree.tree } },
          }],
        });
        return { status: 'applied', commandId: command.commandId, commitSequence: tx.commitSequence, result: {} };
      });
      if ('error' in result) throw Error(result.error.code);
    }

    const controls = await runPhase(opened, async tree => {
      const receipt = await tree.interrupt();
      if (receipt.outcome !== 'osAcknowledged') throw Error('Interrupt not acknowledged by the OS');
      return receipt;
    }, 'control');

    const confirmed = controls.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    const committedReceipts = await runPhase(confirmed, async receipt => {
      const command = { protocolMajor: 1, commandId: receipt.header.requestId, method: 'execution.stageMeasure', target: world, params: {} };
      const result = writer.commit(command, actor, tx => {
        tx.apply({
          rows: [{
            ref: { domain: 'execution.stageControlReceipt', id: command.commandId },
            expectedVersion: 0,
            next: { version: 1, value: receipt },
          }],
        });
        return { status: 'applied', commandId: command.commandId, commitSequence: tx.commitSequence, result: receipt };
      });
      if ('error' in result) throw Error(result.error.code);
      return result;
    }, 'controlCommit');

    const drained = await runPhase(hotTrees, async tree => {
      let observed: Awaited<ReturnType<typeof tree.output>> | undefined;
      let storedThrough = 0;
      let tailSeals = 0;
      const abort = new AbortController();
      const stop = AbortSignal.any([signal, abort.signal]);
      const output = tree.output(rows * rowBytes + completeMarker.length, stop).then(result => {
        observed = result;
        return result;
      });
      const drain = untilProgress(async () => {
        const sealTail = observed !== undefined && tailSeals === 0;
        if (sealTail) tailSeals++;
        let sample = await tree.boundary(sealTail);
        if (sample.gaps.length) throw new IncorrectOutput('Proxy reported a source hole during drainage');
        const pending = sample.segments.filter(segment => segment.last > storedThrough);
        for (const range of pending) {
          const file = range.first.toString(16).padStart(16, '0') + '.seg';
          const saved = await archive.store({
            scope: 'world',
            worldId: world.worldId,
            attemptId: tree.round.attemptId,
            tree: tree.tree,
            stream: 'rawOutput',
            first: range.first,
            last: range.last,
            sourceFile: join(tree.spool, file),
          });
          const command = { protocolMajor: 1, commandId: tree.header().requestId, method: 'execution.archive', target: world, params: {} };
          const result = writer.commit(command, actor, tx => ({
            status: 'applied',
            commandId: command.commandId,
            commitSequence: tx.commitSequence,
            result: registerSegment(tx, saved),
          }));
          if ('error' in result) throw Error(result.error.code);
          const position = result.result as ReturnType<typeof registerSegment>;
          storedThrough = position.contiguousThrough;
          for (const consumer of ['engine', 'archive'] as const) {
            await tree.archiveAck({ kind: 'tree.ack', tree: tree.tree, header: tree.header(), position: { ...position, consumer } });
          }
        }
        if (pending.length > 0 || sealTail) sample = await tree.boundary(false);
        return sample;
      }, sample => tailSeals === 1 && observed !== undefined && storedThrough === observed.through && sample.segments.length === 0,
      stop, { dir: tree.spool, after: output });
      try { await Promise.all([output, drain]); }
      catch (error) { abort.abort(error); await Promise.allSettled([output, drain]); throw error; }
      const result = await output;
      if (result.digest !== expectedDigest || result.bytes !== rows * rowBytes + completeMarker.length) {
        throw new IncorrectOutput('Retained output digest differs from the original');
      }
      return { tree: tree.tree.treeId, outputThrough: result.through, storedThrough, tailSeals, remainingSegments: 0 };
    }, 'drain');

    expect(failures).toEqual([]);
    expect(integrityFailures).toEqual([]);
    expect(pressured).toEqual(Array.from({ length: hotCount }, () => expect.objectContaining({ status: 'fulfilled' })));
    expect(confirmed).toHaveLength(treeCount);
    expect(committedReceipts).toHaveLength(treeCount);
    expect(drained).toEqual(Array.from({ length: hotCount }, () => expect.objectContaining({
      status: 'fulfilled',
      value: expect.objectContaining({ tailSeals: 1, remainingSegments: 0 }),
    })));
  } finally {
    stop.abort();
    try { await group.close(); }
    finally { try { await archive.close(); } finally { db?.close(); await rm(root, { recursive: true, force: true }); } }
  }
}, 10_000);

it('capacity: counts reservations, idle transitions, resource samples and releases for all trees', async () => {
  const stop = new AbortController();
  const signal = stop.signal;
  const root = await mkdtemp(join(tmpdir(), 'rd-s3-capacity-'));
  const buildRoot = join(root, 'candidate');
  const build = nativeBuild(buildRoot);
  const instanceRoot = join(root, 'instances', world.instanceId);
  const group = await treeFixture(instanceRoot, world, quota, buildRoot).catch(async error => {
    await rm(root, { recursive: true, force: true });
    throw error;
  });
  try {
    let totalReservations = 0;
    const failures: { tree: string; phase: string; reason: string }[] = [];
    const calibration = await group.spawnTree(group.treeRef(0), signal);
    const holder = holderCapacity(instanceRoot, build.root);
    const idleTree = await holder.usage(calibration.identity);
    await group.release(calibration.tree.treeId);
    if (!idleTree) throw Error('The native helper did not observe the calibration tree');

    const pool = new HostPool({ instanceRoot, versionRoot: build.root, execution, bootId: calibration.identity.bootId }, {
      async measure() { return { available: { bytes: freemem() }, idleTree }; },
      hostSessions() { return undefined; },
    });
    const opened: Awaited<ReturnType<typeof group.spawnTree>>[] = [];
    const requested: TreeRef[] = [];
    const account = {
      accountRef: 'test-account',
      version: 1,
      registration: { execution, configRef: 'fixture-only', driverId: 'codex', authMode: 'apiKey' as const },
    };

    for (let i = 1; i <= treeCount; i++) {
      const tree = group.treeRef(i);
      requested.push(tree);
      try {
        const allocation = await pool.reserve({ tree, account, compatibilityVersion: 'fixture' });
        expect(allocation.state).toBe('reserved');
        totalReservations++;
        const startedTree = await group.spawnTree(tree, signal);
        const { identity, round, controlSocket } = startedTree;
        await saveEntry(instanceRoot, {
          tree,
          execution,
          controller: execution,
          bootId: identity.bootId,
          controlSocket,
          executableDigest: identity.executableDigest,
          proxy: identity.proxy,
          ...(identity.agent && { agent: identity.agent }),
        }, true);
        const header = startedTree.header();
        await pool.observe(tree.launchId, 'idle', {
          binding: {
            proxyHeader: header,
            expectedRound: round,
            request: { kind: 'tree.challenge', challenge: 'capacity', tree, header },
          },
        });
        opened.push(startedTree);
      } catch (error) {
        failures.push({ tree: tree.treeId, phase: 'reserve/open', reason: errorName(error) });
      }
    }

    const inventory = await pool.inventory();
    const measured: Array<{ rssBytes: number | null; handles: number | null }> = [];
    for (const { tree, identity } of opened) {
      const usage = await holder.usage(identity).catch(() => undefined);
      if (!usage) failures.push({ tree: tree.treeId, phase: 'sample', reason: 'ProcessIdentityMissing' });
      measured.push({ rssBytes: usage?.bytes ?? null, handles: usage?.fileDescriptors ?? null });
    }
    for (const tree of opened) {
      try {
        const receipt = await tree.interrupt();
        if (receipt.outcome !== 'osAcknowledged') throw Error('Interrupt not acknowledged by the OS');
      } catch (error) {
        failures.push({ tree: tree.tree.treeId, phase: 'control', reason: errorName(error) });
      }
    }
    for (const tree of requested) {
      try {
        await group.release(tree.treeId);
        if (await pool.read(tree.launchId)) await pool.release(tree);
      } catch (error) {
        failures.push({ tree: tree.treeId, phase: 'release', reason: errorName(error) });
      }
    }

    const end = await pool.inventory();
    expect(failures).toEqual([]);
    expect(totalReservations).toBe(treeCount);
    expect(opened).toHaveLength(treeCount);
    expect(inventory.filter(row => row.state === 'idle')).toHaveLength(treeCount);
    expect(inventory.filter(row => row.state === 'reserved')).toHaveLength(0);
    expect(end.every(row => row.state === 'released')).toBe(true);
    expect(measured.every(tree => tree.rssBytes !== null && tree.handles !== null)).toBe(true);
  } finally {
    stop.abort();
    try { await group.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}, 10_000);
