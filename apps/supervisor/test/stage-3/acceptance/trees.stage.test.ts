import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { freemem, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { registerSegment, segmentArchiver } from '@rawdesk/artifact-store/raw-segments';
import { controlClockMs, latencySummary } from '@rawdesk/diagnostics/control-timing';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import type { TreeRef } from '@rawdesk/contracts/tree';
import { holderCapacity } from '../../../src/host-capacity.js';
import { saveEntry } from '../../../src/inventory.js';
import { HostPool } from '../../../src/host-pool.js';
import { completeMarker, nativeBuild, rowBytes, treeFixture, untilProgress } from './native-trees.js';

const company = { deviceId: 'fixture-device', instanceId: 'fixture-instance', companyId: 'fixture-company' };
const execution = { deviceId: company.deviceId, instanceId: company.instanceId };
const smoke = process.env.RAWDESK_S3_SAMPLE === 'small';
const quota = smoke ? 256 * 1024 : 32 * 1024 * 1024;
const size = (fallback: number) => {
  const selected = Number(process.env.RAWDESK_S3_TREES ?? (smoke ? 2 : fallback));
  if (!Number.isSafeInteger(selected) || selected < 1) throw Error('Expected a positive whole tree count');
  return selected;
};
const summary = (samples: number[]) => latencySummary(samples);
const errorName = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : error instanceof Error ? error.name : 'FailedReceipt';
};
class IncorrectOutput extends Error {}

it('pressure: keeps native control usable while the vendor pipe waits and drains the retained output', async () => {
  const trees = size(50);
  const hotPercent = Number(process.env.RAWDESK_S3_HOT_PERCENT ?? 30);
  if (!Number.isFinite(hotPercent) || hotPercent <= 0 || hotPercent > 100) throw Error('Expected a hot percentage in (0, 100]');
  const hot = Math.ceil(trees * hotPercent / 100);
  const signal = AbortSignal.timeout(smoke ? 12_000 : 9 * 60_000);
  const root = await mkdtemp(join(tmpdir(), 'rd-s3-22-pressure-'));
  const group = await treeFixture(join(root, 'instances', company.instanceId), company, quota).catch(async error => {
    await rm(root, { recursive: true, force: true });
    throw error;
  });
  let db: ReturnType<typeof openCompanyDatabase> | undefined;
  const actor = { principal: 'owner' as const, subjectId: 'fixture', source: execution, sourceGeneration: 1 };
  const archive = segmentArchiver(join(root, 'archive'));
  const windowStart = controlClockMs();
  const integrityFailures: IncorrectOutput[] = [];
  const controlMs: number[] = [], commitMs: number[] = [], failures: { tree: string; phase: string; reason: string }[] = [];
  try {
    db = openCompanyDatabase({ path: join(root, 'company.sqlite'), company });
    const writer = companyTransactions(db, company);
    const opened: Awaited<ReturnType<typeof group.spawnTree>>[] = [];
    for (let i = 0; i < trees; i++) {
      const tree = group.treeRef(i);
      try { opened.push(await group.spawnTree(tree, signal)); }
      catch (error) { failures.push({ tree: tree.treeId, phase: 'launch', reason: errorName(error) }); }
    }
    const hotTrees = opened.slice(0, hot);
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
          if (smoke) console.error(name, result.reason);
          if (result.reason instanceof IncorrectOutput) integrityFailures.push(result.reason);
          failures.push({ tree: String(index), phase: name, reason: errorName(result.reason) });
        }
      }
      return results;
    };
    const pressured = await runPhase(hotTrees, async tree => {
      await tree.sendRows(rows);
      const reading = await untilProgress(() => tree.boundary(), value => value.pipeWait.waits > value.pipeWait.resumes, signal);
      return reading.pipeWait.stoppedBytes;
    }, 'backpressure');
    // Seed archive ownership before exercising control. Even a failed interrupt
    // must leave the original attempt available to the independent archive reader.
    for (const tree of opened) {
      const command = { protocolMajor: 1, commandId: tree.header().requestId, method: 'execution.stageMeasure', target: company, params: {} };
      const result = writer.commit(command, actor, tx => {
        tx.apply({ rows: [{ ref: { domain: 'occupancy.attempt', id: tree.round.attemptId }, expectedVersion: 0,
          next: { version: 1, value: { state: 'inRound', binding: { round: tree.round, scope: 'company', companyId: company.companyId }, tree: tree.tree } } }] });
        return { status: 'applied', commandId: command.commandId, commitSequence: tx.commitSequence, result: {} };
      });
      if ('error' in result) throw Error(result.error.code);
    }
    const controls = await runPhase(opened, async tree => {
      const started = controlClockMs();
      const receipt = await tree.interrupt();
      if (receipt.outcome !== 'osAcknowledged') throw Error('Interrupt not acknowledged by the OS');
      controlMs.push(controlClockMs() - started);
      return receipt;
    }, 'control');
    // All socket measurements have finished before the first synchronous fsync.
    const confirmed = controls.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    await runPhase(confirmed, async receipt => {
      const command = { protocolMajor: 1, commandId: receipt.header.requestId, method: 'execution.stageMeasure', target: company, params: {} };
      const started = controlClockMs();
      const result = writer.commit(command, actor, tx => {
        tx.apply({ rows: [{ ref: { domain: 'execution.stageControlReceipt', id: command.commandId }, expectedVersion: 0,
          next: { version: 1, value: receipt } }] });
        return { status: 'applied', commandId: command.commandId, commitSequence: tx.commitSequence, result: receipt };
      });
      if ('error' in result) throw Error(result.error.code);
      commitMs.push(controlClockMs() - started);
    }, 'controlCommit');
    const drained = await runPhase(hotTrees, async tree => {
      let observed: Awaited<ReturnType<typeof tree.output>> | undefined, storedThrough = 0, tailSeals = 0;
      const abort = new AbortController();
      const stop = AbortSignal.any([signal, abort.signal]);
      const output = tree.output(rows * rowBytes + completeMarker.length, stop).then(result => { observed = result; return result; });
      const drain = untilProgress(async () => {
        const sealTail = observed !== undefined && tailSeals === 0;
        if (sealTail) tailSeals++;
        const sample = await tree.boundary(sealTail);
        if (sample.gaps.length) throw new IncorrectOutput('Proxy reported a source hole during drainage');
        for (const range of sample.segments.filter(segment => segment.last > storedThrough)) {
          const file = range.first.toString(16).padStart(16, '0') + '.seg';
          const saved = await archive.store({ scope: 'company', companyId: company.companyId, attemptId: tree.round.attemptId,
            tree: tree.tree, stream: 'rawOutput', first: range.first, last: range.last, sourceFile: join(tree.spool, file) });
          const command = { protocolMajor: 1, commandId: tree.header().requestId, method: 'execution.archive', target: company, params: {} };
          const result = writer.commit(command, actor, tx => ({ status: 'applied', commandId: command.commandId,
            commitSequence: tx.commitSequence, result: registerSegment(tx, saved) }));
          if ('error' in result) throw Error(result.error.code);
          const position = result.result as ReturnType<typeof registerSegment>;
          storedThrough = position.contiguousThrough;
          for (const consumer of ['engine', 'archive'] as const)
            await tree.archiveAck({ kind: 'tree.ack', tree: tree.tree, header: tree.header(), position: { ...position, consumer } });
        }
        return sample;
      }, sample => tailSeals === 1 && observed !== undefined && storedThrough === observed.through && sample.segments.length === 0, stop);
      try { await Promise.all([output, drain]); }
      catch (error) { abort.abort(error); await Promise.allSettled([output, drain]); throw error; }
      const result = await output;
      if (result.digest !== expectedDigest || result.bytes !== rows * rowBytes + completeMarker.length)
        throw new IncorrectOutput('Retained output digest differs from the original');
      return { tree: tree.tree.treeId, outputThrough: result.through, storedThrough, bytes: result.bytes, tailSeals, remainingSegments: 0 };
    }, 'drain');
    console.log(JSON.stringify({ phase: 'pressure', trees, launched: opened.length, hotTrees: hot, quotaBytes: quota,
      sampleWindowMs: controlClockMs() - windowStart,
      control: summary(controlMs), controlCommit: summary(commitMs), failureCount: failures.length, failures,
      stoppedBytes: pressured.map(result => result.status === 'fulfilled' ? result.value : null),
      drained: drained.flatMap(result => result.status === 'fulfilled' ? [result.value] : []) }));
    if (smoke) {
      expect(failures).toEqual([]);
      expect(controlMs).toHaveLength(trees);
      expect(commitMs).toHaveLength(trees);
      expect(db.prepare("SELECT id FROM current_rows WHERE domain='execution.stageControlReceipt'").all()).toHaveLength(trees);
      expect(drained).toEqual(Array.from({ length: hot }, () => expect.objectContaining({
        status: 'fulfilled', value: expect.objectContaining({ tailSeals: 1, remainingSegments: 0 }),
      })));
    }
    expect(integrityFailures).toEqual([]);
    expect(drained.some(result => result.status === 'fulfilled')).toBe(true);
  } finally {
    try { await group.close(); }
    finally { try { await archive.close(); } finally { db?.close(); await rm(root, { recursive: true, force: true }); } }
  }
}, smoke ? 15_000 : 10 * 60_000);

it('capacity: measures test trees and counts reservations, queued launch requests and release on the native host', async () => {
  const trees = size(20);
  const signal = AbortSignal.timeout(smoke ? 12_000 : 8 * 60_000);
  const build = nativeBuild();
  const root = await mkdtemp(join(tmpdir(), 'rd-s3-22-capacity-'));
  const instanceRoot = join(root, 'instances', company.instanceId);
  const group = await treeFixture(instanceRoot, company, quota).catch(async error => {
    await rm(root, { recursive: true, force: true });
    throw error;
  });
  try {
    const windowStartedMs = controlClockMs();
    const openingMs: number[] = [], releaseMs: number[] = [], controlMs: number[] = [];
    let totalReservations = 0, peakReservedBytes = 0;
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
    const account = { accountRef: 'test-account', version: 1,
      registration: { execution, configRef: 'fixture-only', driverId: 'codex', authMode: 'apiKey' as const } };
    for (let i = 1; i <= trees; i++) {
      const tree = group.treeRef(i);
      requested.push(tree);
      try {
        const started = controlClockMs();
        const allocation = await pool.reserve({ tree, account, compatibilityVersion: 'fixture' });
        if (allocation.state === 'queued') continue;
        if (allocation.state !== 'reserved') throw Error('Fresh tree did not receive a reservation');
        totalReservations++;
        peakReservedBytes = Math.max(peakReservedBytes, (await pool.liveReservations())
          .reduce((bytes, row) => bytes + (row.idleTree?.bytes ?? 0), 0));
        const startedTree = await group.spawnTree(tree, signal);
        const { identity, round, controlSocket } = startedTree;
        await saveEntry(instanceRoot, { tree, execution, controller: execution, bootId: identity.bootId,
          controlSocket, executableDigest: identity.executableDigest, proxy: identity.proxy, ...(identity.agent && { agent: identity.agent }) }, true);
        const header = startedTree.header();
        await pool.observe(tree.launchId, 'idle', { binding: { proxyHeader: header, expectedRound: round,
          request: { kind: 'tree.challenge', challenge: 'capacity', tree, header } } });
        opened.push(startedTree);
        openingMs.push(controlClockMs() - started);
      } catch (error) { failures.push({ tree: tree.treeId, phase: 'reserve/open', reason: errorName(error) }); }
    }
    const inventory = await pool.inventory();
    const measured = [];
    for (const { tree, identity } of opened) {
      const usage = await holder.usage(identity).catch(() => undefined);
      if (!usage) failures.push({ tree: tree.treeId, phase: 'sample', reason: 'ProcessIdentityMissing' });
      measured.push({ tree: tree.treeId, rssBytes: usage?.bytes ?? null, handles: usage?.fileDescriptors ?? null });
    }
    for (const tree of opened) {
      try {
        const started = controlClockMs();
        const receipt = await tree.interrupt();
        if (receipt.outcome !== 'osAcknowledged') throw Error('Interrupt not acknowledged by the OS');
        controlMs.push(controlClockMs() - started);
      } catch (error) { failures.push({ tree: tree.tree.treeId, phase: 'control', reason: errorName(error) }); }
    }
    for (const tree of requested) {
      try {
        const started = controlClockMs();
        await group.release(tree.treeId);
        if (await pool.read(tree.launchId)) await pool.release(tree);
        releaseMs.push(controlClockMs() - started);
      } catch (error) { failures.push({ tree: tree.treeId, phase: 'release', reason: errorName(error) }); }
    }
    const idle = inventory.filter(row => row.state === 'idle').length;
    const reserved = inventory.filter(row => row.state === 'reserved');
    const end = await pool.inventory();
    console.log(JSON.stringify({ phase: 'capacity', trees, launched: opened.length, sampleWindowMs: controlClockMs() - windowStartedMs,
      peakOpen: opened.length, idleTree, measured, queued: inventory.filter(row => row.state === 'queued').length,
      totalReservations, peakReservedBytes, idle, reserved: reserved.length,
      reservedBytes: reserved.reduce((bytes, row) => bytes + (row.idleTree?.bytes ?? 0), 0),
      released: end.filter(row => row.state === 'released').length, open: summary(openingMs), control: summary(controlMs), release: summary(releaseMs),
      failureCount: failures.length, failures }));
    if (smoke) {
      expect(failures).toEqual([]);
      expect(totalReservations).toBe(opened.length);
      expect(idle).toBe(opened.length);
      expect(reserved).toHaveLength(0);
      expect(controlMs).toHaveLength(opened.length);
      expect(end.filter(row => row.state !== 'released')).toEqual([]);
    }
    expect(measured.some(tree => tree.rssBytes !== null && tree.handles !== null)).toBe(true);
  } finally {
    try { await group.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}, smoke ? 15_000 : 10 * 60_000);
