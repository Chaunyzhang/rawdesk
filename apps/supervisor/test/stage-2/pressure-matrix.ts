// Run against a disposable wired build. The assembly owns the authenticated
// guardian/engine/host connections and the company writer. The matrix is the
// external control client and never connects using an invented peer PID.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { RejectParams } from '@rawdesk/contracts/approval';
import { macOSLayout } from '@rawdesk/contracts/base';
import { reapFixtureProcesses, witnessFixtureFamily } from './task-wire/fixture-processes.js';
import type { CompanyAddress, Receipt, RequestEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import type { InterruptReceipt } from '@rawdesk/contracts/intervention';
import type { RoundRef, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { controlClockMs, controlDurations, latencySummary, type ControlMarks } from '@rawdesk/diagnostics/control-timing';
import { externalPressureClient, type ClientResponse, type TimedCommand } from './task-35/pressure-client.js';
import { prepareBaseline, type BaselinePreparation } from '@rawdesk/sqlite-store/backup/snapshot';
import type { readPressureSample } from '../../src/control.js';

type Sample = Awaited<ReturnType<typeof readPressureSample>>;
type Tree = { identity: TreeIdentityReport; hot: boolean; workspace: string };
type GroupSize = { trees: number; hotPercent: number };
type WriteSample = { requestId: string; queuedMs: number; startedMs: number; committedMs: number };
type ProcessSample = { process: 'supervisor' | 'engine' | 'driverHost'; pid: number;
  maxStallMs: number; maxRssBytes: number; samples: number };

// Supplied by Slice-10 wiring. All times except the proxy-relative pipeWait
// marks use controlClockMs() on the same Mac. close() also releases held readers.
export interface PressureGroup {
  endpoint: LocalEndpoint;
  proxyExecutable: string;
  trees: Tree[];
  databaseSettings: { journalMode: string; synchronous: number; fullfsync: number };
  baseline: BaselinePreparation;
  workspaceRef: WorkspaceRef;
  // Prepared by the trusted owner of the disposable instance for a test card.
  approvalRound?: RoundRef;
  pauseVersion?(role: RoundRef['role']): number;
  verifyDecision?(): Promise<unknown>;
  rejection(): Promise<RequestEnvelope<'approvals.reject', CompanyAddress, RejectParams>>;
  updateId: string; // An unpublished backup ticket for this disposable company.
  holdConsumers(): Promise<void>;
  sample(tree: Tree, signal?: AbortSignal): Promise<Sample>;
  resumeConsumers(): Promise<void>;
  controlMarks(requestId: string): Promise<ControlMarks>;
  finishLoad(): Promise<{ ordinary: WriteSample[]; processes: ProcessSample[];
    proxyRss: { pid: number; rssBytes: number | null }[]; oldestOrdinaryMs: number }>;
  close(): Promise<void>;
}
type OpenGroup = (size: GroupSize, options?: { treeUnconfirmedBytes?: number; progress?(stage: string): void }) => Promise<PressureGroup>;
type RecordSample = (record: Record<string, unknown>) => void;

export const pressureGroups = [10, 30].map(hotPercent => ({ trees: 50, hotPercent }));
export const matrixQuotaBytes = 32 * 1024 ** 2;

export function backupOverlap(window: { startedMs: number; endedMs: number }, sends: readonly number[]) {
  const inside = sends.filter(ms => ms >= window.startedMs && ms < window.endedMs).length;
  return { inside, outside: sends.length - inside, overlapsBatch: inside > 0 && sends.every(ms => ms >= window.startedMs) };
}

type Latency = ReturnType<typeof latencySummary>;

export function performanceViolations(size: GroupSize, readings: {
  local: Latency; commit: Latency; ordinary: Latency; processes: readonly Pick<ProcessSample, 'maxStallMs'>[];
}) {
  if (size.trees !== 300 || size.hotPercent !== 30) return [];
  const violations: string[] = [];
  if ((readings.local.p99Ms ?? Infinity) > 100) violations.push('local P99 > 100 ms');
  if ((readings.commit.p99Ms ?? Infinity) > 50) violations.push('critical commit P99 > 50 ms');
  if ((readings.ordinary.p99Ms ?? Infinity) > 200) violations.push('ordinary commit P99 > 200 ms');
  if (readings.processes.some(p => p.maxStallMs > 50)) violations.push('main thread stall > 50 ms');
  return violations;
}

export function vendorEvidence(vendor: Latency, terminal: Latency) {
  const reply = vendor.samples ? 'vendor reply observed' : 'no vendor reply observed';
  const round = terminal.samples ? 'original-round terminal observed' : 'no original-round terminal observed';
  return reply + ', ' + round;
}

export function checkStopped(sample: Sample, tree: Pick<Tree, 'identity'>, quota: number) {
  const { identity, boundary } = sample;
  assert.deepEqual(identity.tree, tree.identity.tree);
  assert.deepEqual(boundary.tree, identity.tree);
  assert.deepEqual(identity.activeRound, tree.identity.activeRound);
  assert.equal(boundary.quotaBytes, quota);
  const wait = boundary.pipeWait;
  return wait.waits === wait.resumes + 1 && wait.stoppedUs !== null && wait.stoppedBytes !== null &&
    wait.stoppedBytes === identity.unconfirmedBytes && identity.unconfirmedBytes <= quota &&
    boundary.segments.length > 0;
}

export function caughtUp(before: Sample, after: Sample) {
  assert.deepEqual(after.identity.tree, before.identity.tree);
  assert.deepEqual(after.boundary.tree, before.identity.tree);
  assert.deepEqual(after.identity.activeRound, before.identity.activeRound);
  const wait = after.boundary.pipeWait;
  const last = before.boundary.segments.at(-1)!.last;
  const positions = after.boundary.positions.filter(p => p.stream === 'rawOutput');
  return wait.resumes >= before.boundary.pipeWait.waits && wait.resumedUs !== null &&
    wait.resumedUs >= before.boundary.pipeWait.stoppedUs! && after.boundary.gaps.length === 0 &&
    ['driverHost', 'archive', 'engine'].every(consumer =>
      positions.some(p => p.consumer === consumer && p.contiguousThrough > last && p.gaps.length === 0));
}

// A fast reader cannot extend a stalled reader's deadline. A reader that
// has reached the required prefix no longer participates in the minimum.
export function sampleDeadline(marks: Map<string, { high: number; at: number }>,
  pending: Record<string, number>, now: number, timeoutMs: number) {
  for (const key of marks.keys()) if (!(key in pending)) marks.delete(key);
  for (const [key, value] of Object.entries(pending)) {
    const mark = marks.get(key);
    if (!mark || value > mark.high) marks.set(key, { high: value, at: now });
  }
  return Math.min(...Array.from(marks.values(), mark => mark.at + timeoutMs));
}

// Filling and replaying the configured quota on each hot tree are preparation and recovery,
// independent of the timed control batch. Require durable forward progress.
export async function untilSample(read: () => Promise<Sample>, accept: (sample: Sample) => boolean,
  progress: (sample: Sample) => Record<string, number>, label: string, timeoutMs: number, signal: AbortSignal,
  report: RecordSample) {
  const start = controlClockMs();
  const marks = new Map<string, { high: number; at: number }>();
  let deadline = start + timeoutMs;
  let nextReport = start;
  let last: Sample | undefined;
  const describe = () => ({ wait: label, bytes: last?.identity.unconfirmedBytes, pipeWait: last?.boundary.pipeWait,
    lastSealed: last?.boundary.segments.at(-1), positions: last?.boundary.positions, progress: Object.fromEntries(marks) });
  while (controlClockMs() < deadline) {
    signal.throwIfAborted();
    const sample = await beforeTimeout(read().catch(error => {
      report({ kind: 'sampleFailure', error: String(error), ...describe() });
      throw error;
    }), deadline - controlClockMs());
    if (!sample) break;
    if (accept(sample)) return sample;
    last = sample;
    const now = controlClockMs();
    deadline = sampleDeadline(marks, progress(sample), now, timeoutMs);
    if (now >= nextReport) {
      report({ kind: 'progress', elapsedMs: now - start, ...describe() });
      nextReport = now + 15000;
    }
    await delay(Math.min(1000, timeoutMs / 4, Math.max(0, deadline - now)), undefined, { signal });
  }
  throw new Error('No progress waiting for ' + label + ': ' + JSON.stringify(describe()));
}

async function stage<T>(wait: string, work: () => Promise<T>, timeoutMs: number, log: RecordSample) {
  const start = controlClockMs();
  log({ kind: 'phase', wait, startedMs: start });
  const timer = setInterval(() => log({ kind: 'waiting', wait, elapsedMs: controlClockMs() - start }), 15000);
  try {
    const result = await beforeTimeout(work().then(value => ({ value })), timeoutMs);
    if (!result) throw Error('Timed out waiting for ' + wait);
    return result.value;
  } finally { clearInterval(timer); }
}

async function allSamples<T>(trees: Tree[], read: (tree: Tree, index: number, signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const requests = trees.map((tree, i) => read(tree, i, controller.signal));
  try { return await Promise.all(requests); }
  catch (error) {
    controller.abort();
    await Promise.allSettled(requests);
    throw error;
  }
}

type Interrupt = RequestEnvelope<'occupancy.interrupt', RoundRef['role'], { round: RoundRef }>;
function clientReply(result: ClientResponse) {
  if (result.error) throw result.error;
  return result.reply;
}

async function beforeTimeout<T>(work: Promise<T>, timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
  } finally { clearTimeout(timer); }
}

async function measuredControl(command: TimedCommand, tree: Tree, timeoutMs: number, sends: number[]) {
  const round = tree.identity.activeRound!;
  const requestId = randomUUID();
  const request: Interrupt = { commandId: requestId, protocolMajor: 1, method: 'occupancy.interrupt', target: round.role, params: { round } };
  const resultAtClient = await command(request, timeoutMs);
  const { sentMs } = resultAtClient;
  sends.push(sentMs);
  const reply = clientReply(resultAtClient) as Receipt<InterruptReceipt> | null;
  if (!reply) return { requestId, sentMs, outcome: 'timeout' } as const;
  if ('error' in reply) throw new Error(JSON.stringify(reply.error));
  assert.equal(reply.commandId, requestId);
  const { result } = reply;
  assert.equal(result.commandId, requestId);
  assert.deepEqual(result.round, round);
  const receipt = result.treeControl?.receipt;
  assert.equal(receipt?.header.requestId, requestId);
  assert.deepEqual(receipt.tree, tree.identity.tree);
  assert.deepEqual(receipt.round, round);
  assert.equal(receipt.outcome, 'osAcknowledged');
  assert.equal(receipt.persisted, true);
  return { requestId, sentMs, outcome: 'committed', reply } as const;
}

async function fileDigest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function collectGroup(size: GroupSize, group: PressureGroup, log: RecordSample, timeoutMs: number, quotaBytes: number) {
  assert.equal(group.trees.length, size.trees);
  const hot = group.trees.filter(t => t.hot);
  assert.equal(hot.length, size.trees * size.hotPercent / 100);
  const digest = await fileDigest(group.proxyExecutable);
  assert.equal(new Set(group.trees.map(t => t.identity.proxy.pid)).size, size.trees);
  for (const { identity } of group.trees) {
    assert.ok(identity.agent && identity.activeRound);
    assert.equal(identity.executableDigest, digest);
  }
  assert.equal(group.databaseSettings.journalMode.toLowerCase(), 'wal');
  assert.equal(group.databaseSettings.synchronous, 2);
  assert.equal(group.databaseSettings.fullfsync, 1);
  assert.equal(new Set(group.trees.map(t => t.workspace)).size, size.trees);
  await stage('hold consumers', () => group.holdConsumers(), timeoutMs, log);
  await Promise.all(hot.map(async tree => {
    const file = join(tree.workspace, 'start-pressure');
    await writeFile(file + '.tmp', String(quotaBytes), { flag: 'wx' });
    await rename(file + '.tmp', file);
  }));
  const stopped = await allSamples(hot, async (tree, _index, signal) => {
    const sample = await untilSample(() => group.sample(tree, signal), s => checkStopped(s, tree, quotaBytes),
      s => ({ bytes: s.identity.unconfirmedBytes }), 'pipe wait ' + tree.identity.tree.launchId, timeoutMs, signal, log);
    log({ kind: 'stopped', ...size, sample });
    return sample;
  });
  let copyStart = 0;
  let copyEnd = 0;
  const copying = Promise.withResolvers<void>();
  const rejection = await stage('original approval ' + group.trees[0]!.identity.tree.launchId, () => group.rejection(), timeoutMs, log);
  const company = group.baseline.database.company;
  assert.deepEqual(rejection.target, company);
  assert.equal(rejection.method, 'approvals.reject');
  const controlClient = await stage('start external control client', () => externalPressureClient(group.endpoint), timeoutMs, log);
  const command = controlClient.send;
  const backup = prepareBaseline({ ...group.baseline, onDatabaseCopy(phase) {
    if (phase === 'started') {
      copyStart = controlClockMs();
      copying.resolve();
    } else copyEnd = controlClockMs();
    group.baseline.onDatabaseCopy?.(phase);
  } }, group.updateId).then(result => {
    assert.equal(result.state, 'published');
    assert.ok(copyStart && copyEnd);
    return { startedMs: copyStart, endedMs: copyEnd, commitSequence: result.baseline.manifest.commitSequence };
  });
  // Join on all exits so a failed control never tears down an in-flight backup.
  try {
    await stage('SQLite backup copy start', () => Promise.race([copying.promise, backup]), timeoutMs, log);
    const ordinaryIds = group.trees.map(() => randomUUID());
    const ancillary = [
      { method: 'occupancy.pause', target: group.trees.at(-1)!.identity.activeRound!.role, expectedVersion: group.pauseVersion?.(group.trees.at(-1)!.identity.activeRound!.role) ?? 0, params: {}, commandId: randomUUID(), protocolMajor: 1 },
      rejection,
      ...ordinaryIds.map(commandId => ({ method: 'conversation.send', target: company, commandId, protocolMajor: 1,
        params: { conversationId: 'pressure-ordinary', messageId: commandId, body: 'pressure sample', recipients: [], workspace: group.workspaceRef } })),
    ];
    const sends: number[] = [];
    const clientsInFlight = ancillary.map(async request => {
      const response = await command(request, timeoutMs);
      const { sentMs, elapsedMs } = response;
      const reply = clientReply(response);
      log({ kind: 'client', ...size, method: request.method, requestId: request.commandId, sentMs, elapsedMs,
        status: reply?.status ?? 'timeout', commitSequence: reply && 'commitSequence' in reply ? reply.commitSequence : null });
      if (reply) {
        assert.equal(reply.commandId, request.commandId);
        assert.ok('commitSequence' in reply, JSON.stringify(reply));
      }
      if (reply && request.method === 'approvals.reject' && group.verifyDecision)
        log({ kind: 'originalDecision', ...size, evidence: await stage('vendor approval decision ' + group.trees[0]!.identity.tree.launchId, () => group.verifyDecision!(), timeoutMs, log) });
      return { method: request.method, ms: reply ? elapsedMs : null };
    });
    const pendingTrees = new Set(group.trees.map(t => t.identity.tree.launchId));
    const waiting = setInterval(() => log({ kind: 'waiting', wait: 'interrupt receipts', treesPending: [...pendingTrees] }), 15000);
    const [responses, otherResponses] = await Promise.all([Promise.allSettled(group.trees.map(async tree => {
      try {
        // Interrupt closes pending cards for this round. Observe the original
        // request's decision first while the other trees are interrupted in parallel.
        if (group.approvalRound && tree.identity.activeRound?.attemptId === group.approvalRound.attemptId)
          await clientsInFlight[1];
        const response = await measuredControl(command, tree, timeoutMs, sends);
        log({ kind: 'control', ...size, hot: tree.hot, tree: tree.identity.tree, endedMs: controlClockMs(), response });
        return response;
      } catch (error) {
        log({ kind: 'controlFailure', wait: 'interrupt ' + tree.identity.tree.launchId, error: (error as { error?: unknown })?.error ?? String(error) });
        throw error;
      } finally { pendingTrees.delete(tree.identity.tree.launchId); }
    })), Promise.allSettled(clientsInFlight)]).finally(() => clearInterval(waiting));
    for (const [index, result] of otherResponses.entries()) if (result.status === 'rejected')
      log({ kind: 'clientFailure', ...size, method: ancillary[index]!.method, error: result.reason?.error ?? String(result.reason) });
    const backupWindow = await stage('publish backup', () => backup, timeoutMs, log);
    await allSamples(hot, async (tree, i, signal) => {
      const sample = await stage('verify held ' + tree.identity.tree.launchId, () => group.sample(tree, signal), timeoutMs, log);
      log({ kind: 'held', ...size, sample });
      assert.ok(checkStopped(sample, tree, quotaBytes));
      assert.equal(sample.boundary.pipeWait.waits, stopped[i]!.boundary.pipeWait.waits);
    });
    await stage('resume consumers', () => group.resumeConsumers(), timeoutMs, log);
    await allSamples(hot, async (tree, i, signal) => {
      const before = stopped[i]!;
      const goal = before.boundary.segments.at(-1)!.last + 1;
      const sample = await untilSample(() => group.sample(tree, signal), s => caughtUp(before, s),
        s => {
          const pending: Record<string, number> = {};
          for (const consumer of ['archive', 'engine', 'driverHost']) {
            const position = s.boundary.positions.find(p => p.stream === 'rawOutput' && p.consumer === consumer);
            if (!position || position.contiguousThrough < goal || position.gaps.length)
              pending[consumer] = position?.contiguousThrough ?? -1;
          }
          return Object.keys(pending).length ? pending : { resume: s.boundary.pipeWait.resumes };
        }, 'replay ' + tree.identity.tree.launchId, timeoutMs, signal, log);
      log({ kind: 'resumed', ...size, sample });
    });
    const load = await stage('finish load samples', () => group.finishLoad(), timeoutMs, log);
    log({ kind: 'load', ...size, digest, databaseSettings: group.databaseSettings, backupWindow, ...load });
    const violations: string[] = [];
    const overlap = backupOverlap(backupWindow, sends);
    if (!overlap.overlapsBatch) violations.push('SQLite copy must start before the batch and overlap at least one interrupt send');
    type Stage = keyof ReturnType<typeof controlDurations>;
    const durations: ReturnType<typeof controlDurations>[] = [];
    const late: Record<Stage, number> = { entryMs: 0, localMs: 0, receiptToQueueMs: 0, commitMs: 0, durableMs: 0, vendorMs: 0, terminalMs: 0 };
    let timeouts = 0;
    for (const [i, result] of responses.entries()) {
      if (result.status === 'rejected') {
        violations.push('control for ' + group.trees[i]!.identity.tree.launchId + ': ' + String(result.reason));
        continue;
      }
      const response = result.value;
      if (response.outcome === 'timeout') timeouts++;
      const marks = await group.controlMarks(response.requestId);
      const duration = controlDurations(response.requestId, group.trees[i]!.identity.activeRound!.attemptId, response.sentMs, marks);
      log({ kind: 'timing', ...size, sentMs: response.sentMs, marks, duration });
      if (response.outcome === 'committed' && duration.commitMs === null)
        violations.push(response.requestId + ' has a receipt but no durable timing');
      for (const [field, at] of [['entryMs', marks.enteredMs], ['localMs', marks.osReceiptMs], ['receiptToQueueMs', marks.commitQueuedMs],
        ['commitMs', marks.committedMs], ['durableMs', marks.committedMs]] as const) {
        if ((at === null && response.outcome === 'timeout') || (at !== null && at > response.sentMs + timeoutMs)) late[field]++;
      }
      durations.push(duration);
    }
    const stages = (field: keyof (typeof durations)[number]) =>
      latencySummary(durations.flatMap(d => d[field] === null ? [] : [d[field]]), late[field]);
    const clients = otherResponses.flatMap(result => {
      if (result.status === 'fulfilled') return [result.value];
      violations.push(String(result.reason));
      return [];
    });
    function clientSummary(method: string) {
      const results = clients.filter(r => r.method === method);
      return latencySummary(results.flatMap(r => r.ms === null ? [] : [r.ms]), results.filter(r => r.ms === null).length);
    }
    const pause = clientSummary('occupancy.pause');
    const approval = clientSummary('approvals.reject');
    const ordinaryClient = clientSummary('conversation.send');
    const ids = new Set<string>(ordinaryIds);
    const writes = load.ordinary.filter(s => ids.has(s.requestId));
    if (new Set(writes.map(s => s.requestId)).size < ordinaryClient.samples) violations.push('ordinary commit marks missing');
    const ordinary = latencySummary(writes.map(s => s.committedMs - s.queuedMs));
    const ages = latencySummary(writes.map(s => s.startedMs - s.queuedMs));
    assert.ok(Number.isFinite(load.oldestOrdinaryMs) && load.oldestOrdinaryMs >= 0);
    if (!ordinary.samples) violations.push('no ordinary commits');
    assert.ok(load.processes.every(s => s.samples > 0 && s.maxRssBytes > 0));
    for (const name of ['engine', 'supervisor', 'driverHost']) assert.ok(load.processes.some(s => s.process === name));
    for (const tree of group.trees) assert.ok(load.proxyRss.some(s => s.pid === tree.identity.proxy.pid && s.rssBytes !== null && s.rssBytes > 0));
    const vendor = stages('vendorMs');
    const terminal = stages('terminalMs');
    const summary = { kind: 'summary', ...size, digest, quotaBytes, timeoutMs, timeouts, backupOverlap: overlap, pause, approval, ordinaryClient,
      entry: stages('entryMs'), local: stages('localMs'), receiptToQueue: stages('receiptToQueueMs'), commit: stages('commitMs'),
      durable: stages('durableMs'), vendor, terminal, vendorEvidence: vendorEvidence(vendor, terminal),
      ordinary, oldestOrdinaryMs: Math.max(load.oldestOrdinaryMs, ages.maxMs ?? 0),
      processes: load.processes, proxyRss: load.proxyRss };
    log(summary);

    if (timeouts || pause.timeouts || approval.timeouts || ordinaryClient.timeouts) violations.push('control timeout');
    violations.push(...performanceViolations(size, summary));
    if (violations.length) throw new Error(violations.join(', '));
  } finally {
    try { await beforeTimeout(backup.catch(() => {}), timeoutMs); }
    finally { await controlClient.close(); }
  }
}

// Compete for real synchronous writes on the company database volume. Keep
// the working set bounded while preserving the disk's measured latency.
async function withDiskPressure(group: PressureGroup, log: RecordSample, run: () => Promise<void>) {
  const dir = await mkdtemp(join(dirname(group.baseline.database.path), 'pressure-'));
  try {
    const file = await open(join(dir, 'sync'), 'wx');
    let running = true;
    let operation = 'first disk write', issued = controlClockMs();
    const block = Buffer.alloc(256 * 1024, 0x37);
    const ready = Promise.withResolvers<void>();
    const disk = (async () => {
      let count = 0;
      let maxSyncMs = 0;
      const startedMs = controlClockMs();
      while (running) {
        const start = controlClockMs();
        operation = 'write'; issued = start;
        await file.write(block, 0, block.length, count % 64 * block.length);
        operation = 'sync'; issued = controlClockMs();
        await file.sync();
        maxSyncMs = Math.max(maxSyncMs, controlClockMs() - start);
        count++;
        ready.resolve();
      }
      log({ kind: 'disk', startedMs, endedMs: controlClockMs(), writes: count, maxSyncMs });
    })();
    const heartbeat = setInterval(() => {
      const elapsedMs = controlClockMs() - issued;
      if (elapsedMs >= 15000) log({ kind: 'waiting', wait: 'pressure disk ' + operation, elapsedMs });
    }, 15000);
    try {
      await Promise.race([ready.promise, disk]);
      await run();
    } finally {
      running = false;
      try { await disk; } finally { clearInterval(heartbeat); await file.close(); }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function measurePressureGroup(size: GroupSize, open: OpenGroup, log: RecordSample, timeoutMs: number, quotaBytes = 2 ** 30) {
  assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0);
  const report: RecordSample = record => log({ ...size, atMs: controlClockMs(), ...record });
  report({ kind: 'groupStart', quotaBytes });
  const group = await open(size, { treeUnconfirmedBytes: quotaBytes, progress: wait => report({ kind: 'phase', wait, startedMs: controlClockMs() }) });
  try { await withDiskPressure(group, record => log({ ...size, ...record }), () => collectGroup(size, group, report, timeoutMs, quotaBytes)); }
  catch (error) {
    log({ kind: 'measurementFailure', ...size, error: String(error) });
    report({ kind: 'phase', wait: 'close pressure group after failure' });
    await group.close().catch(reason => log({ kind: 'teardownFailure', ...size, error: String(reason) }));
    throw error;
  }
  report({ kind: 'phase', wait: 'close pressure group' });
  await group.close();
  report({ kind: 'closed' });
}

export async function runPressureMatrix(open: OpenGroup, log: RecordSample, timeoutMs: number) {
  const failed = [];
  for (const size of pressureGroups) {
    try {
      await measurePressureGroup(size, open, log, timeoutMs, matrixQuotaBytes);
    } catch (error) {
      log({ kind: 'failed', ...size, error: String(error) });
      failed.push({ ...size, error: String(error) });
    }
  }
  if (failed.length) throw new Error(JSON.stringify(failed));
}

async function* fixtureRoots(parent: string) {
  for (const home of await readdir(parent)) {
    const instances = join(parent, home, macOSLayout.instancesFromHome);
    const ids = await readdir(instances).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    for (const instanceId of ids) yield { instanceRoot: join(instances, instanceId), instanceId };
  }
}

// The observer lives outside the measured process, so a stuck syscall or a
// blocked event loop cannot suppress diagnostics or prevent PID-based cleanup.
export async function supervisePressureGroup(assembly: string, size: GroupSize, timeoutMs: number, proof?: string) {
  const parent = await mkdtemp(join(process.env.RAWDESK_TEST_PRESSURE_PARENT ?? tmpdir(), 'rd-matrix-'));
  try {
    const args = proof ? ['--single-worker'] : [assembly, String(timeoutMs), '--worker', String(size.trees), String(size.hotPercent)];
    const child = fork(proof ?? fileURLToPath(import.meta.url), args, {
      env: { ...process.env, RAWDESK_TEST_PRESSURE_PARENT: parent }, detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    let latest = 'start group', last = Date.now();
    let terminating: Promise<void> | undefined;
    function terminate() {
      terminating ??= (async () => {
        if (!child.kill('SIGSTOP')) return;
        try {
          for await (const { instanceRoot } of fixtureRoots(parent)) await witnessFixtureFamily(instanceRoot, child.pid!);
        } finally { child.kill('SIGKILL'); }
      })();
      void terminating.catch(error => console.error('Pressure fixture identity snapshot', error));
    }
    const stop = () => { process.exitCode = 130; terminate(); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const watchdog = setTimeout(terminate, timeoutMs);
    const samples = new Map<string, string>();
    child.on('message', (message: { wait: string; value?: string; waiting?: boolean }) => {
      latest = message.wait;
      if (message.waiting || terminating) return;
      if (message.value !== undefined) {
        if (samples.get(latest) === message.value) return;
        samples.set(latest, message.value);
      }
      last = Date.now();
      watchdog.refresh();
    });
    const owner = process.ppid;
    const timer = setInterval(() => {
      if (owner !== process.ppid) stop();
      console.error('Pressure group', size.trees, size.hotPercent, latest, 'last progress ms', Date.now() - last);
    }, Math.min(15000, timeoutMs));
    try {
      const [code, signal] = await once(child, 'exit');
      if (code !== 0) throw Error('Pressure group ' + JSON.stringify(size) + ' at ' + latest + ' exit ' + (signal ?? code));
    } finally {
      clearInterval(timer);
      clearTimeout(watchdog);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      await terminating;
    }
  } finally {
    for await (const endpoint of fixtureRoots(parent)) {
      await reapFixtureProcesses(endpoint.instanceRoot);
      await rm(socketDirectory(endpoint), { recursive: true, force: true });
    }
    await rm(parent, { recursive: true, force: true });
  }
}

export function selectedPressureGroups(mode: string | undefined, size: GroupSize) {
  if (mode === undefined) return pressureGroups;
  const group = pressureGroups.find(group => group.trees === size.trees && group.hotPercent === size.hotPercent);
  if (mode !== '--group' || !group) throw Error('Unknown pressure group ' + JSON.stringify(size));
  return [group];
}

if (import.meta.main) {
  const [assembly, timeout, mode, trees, hotPercent] = process.argv.slice(2);
  if (!assembly || !timeout || !(Number(timeout) > 0)) throw Error('Usage: pressure-matrix.js ASSEMBLY TIMEOUT_MS [--group TREES HOT_PERCENT]');
  const size = { trees: Number(trees), hotPercent: Number(hotPercent) };
  if (mode === '--worker') {
    const { openPressureGroup } = await import(pathToFileURL(resolve(assembly)).href);
    await measurePressureGroup(size, openPressureGroup, record => {
      console.log(JSON.stringify(record));
      process.send?.({ wait: record.treesPending ? String(record.wait) + ' ' + record.treesPending : record.wait ?? record.kind,
        waiting: record.kind === 'waiting',
        ...(record.kind === 'progress' && { value: JSON.stringify(record.progress) }) });
    }, Number(timeout), matrixQuotaBytes);
  } else {
    const failed = [];
    for (const group of selectedPressureGroups(mode, size)) {
      const started = performance.now();
      try { await supervisePressureGroup(assembly, group, Number(timeout)); }
      catch (error) { console.error(JSON.stringify({ kind: 'failed', ...group, error: String(error) })); failed.push(group); if (process.exitCode === 130) break; }
      finally { console.log(JSON.stringify({ kind: 'groupEnd', ...group, quotaBytes: matrixQuotaBytes, elapsedMs: performance.now() - started, passed: !failed.includes(group) })); }
    }
    if (failed.length) throw Error('Failed pressure groups ' + JSON.stringify(failed));
  }
}
