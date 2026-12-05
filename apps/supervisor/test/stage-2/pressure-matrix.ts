// Run against a disposable wired build. The assembly owns the authenticated
// guardian/engine/host connections and the company writer. The matrix is the
// external control client and never connects using an invented peer PID.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { RejectParams } from '@rawdesk/contracts/approval';
import type { CompanyAddress, Receipt, RequestEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import type { InterruptReceipt } from '@rawdesk/contracts/intervention';
import type { RoundRef, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { connectLocal, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { controlClockMs, controlDurations, latencySummary, type ControlMarks } from '@rawdesk/diagnostics/control-timing';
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
type OpenGroup = (size: GroupSize) => Promise<PressureGroup>;
type RecordSample = (record: Record<string, unknown>) => void;

export const pressureGroups = [50, 100, 300].flatMap(trees => [10, 30].map(hotPercent => ({ trees, hotPercent })));
const formalQuotaBytes = 2 ** 30;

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

// Filling and replaying 1 GiB on each hot tree are preparation and recovery,
// independent of the timed control batch. Require durable forward progress.
async function untilSample(read: () => Promise<Sample>, accept: (sample: Sample) => boolean,
  progress: (sample: Sample) => number, label: string, timeoutMs: number, signal: AbortSignal) {
  let deadline = controlClockMs() + timeoutMs;
  let high = -1;
  let last: Sample | null = null;
  while (controlClockMs() < deadline) {
    signal.throwIfAborted();
    const sample = await beforeTimeout(read(), deadline - controlClockMs());
    if (!sample) break;
    if (accept(sample)) return sample;
    last = sample;
    const current = progress(sample);
    if (current > high) { high = current; deadline = controlClockMs() + timeoutMs; }
    await delay(Math.min(1000, timeoutMs / 4, Math.max(0, deadline - controlClockMs())), undefined, { signal });
  }
  throw new Error('No progress waiting for ' + label + ': ' + JSON.stringify(last && {
    bytes: last.identity.unconfirmedBytes, pipeWait: last.boundary.pipeWait, lastSealed: last.boundary.segments.at(-1),
    positions: last.boundary.positions }));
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
type InterruptClient = (request: Interrupt) => Promise<Receipt<InterruptReceipt>>;

async function beforeTimeout<T>(work: Promise<T>, timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
  } finally { clearTimeout(timer); }
}

async function measuredControl(command: InterruptClient, tree: Tree, timeoutMs: number, sends: number[]) {
  const round = tree.identity.activeRound!;
  const requestId = randomUUID();
  const request: Interrupt = { commandId: requestId, protocolMajor: 1, method: 'occupancy.interrupt', target: round.role, params: { round } };
  const sentMs = controlClockMs();
  sends.push(sentMs);
  const reply = await beforeTimeout(command(request), timeoutMs);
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
  const client = await connectLocal(group.endpoint);
  // LocalClient's Stage-1 static surface lists only base methods. The transport
  // dispatches the intervention catalogue via the same authenticated connection.
  const command = client.command as unknown as InterruptClient;
  assert.equal(new Set(group.trees.map(t => t.workspace)).size, size.trees);
  await group.holdConsumers();
  await Promise.all(hot.map(async tree => {
    const file = join(tree.workspace, 'start-pressure');
    await writeFile(file + '.tmp', String(quotaBytes), { flag: 'wx' });
    await rename(file + '.tmp', file);
  }));
  const stopped = await allSamples(hot, async (tree, _index, signal) => {
    const sample = await untilSample(() => group.sample(tree, signal), s => checkStopped(s, tree, quotaBytes),
      s => s.identity.unconfirmedBytes, 'pipe wait ' + tree.identity.tree.launchId, timeoutMs, signal);
    log({ kind: 'stopped', ...size, sample });
    return sample;
  });
  let copyStart = 0;
  let copyEnd = 0;
  const copying = Promise.withResolvers<void>();
  const rejection = await group.rejection();
  const company = group.baseline.database.company;
  assert.deepEqual(rejection.target, company);
  assert.equal(rejection.method, 'approvals.reject');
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
    await Promise.race([copying.promise, backup]);
    const ordinaryIds = group.trees.map(() => randomUUID());
    const ancillary = [
      { method: 'occupancy.pause', target: group.trees.at(-1)!.identity.activeRound!.role, expectedVersion: group.pauseVersion?.(group.trees.at(-1)!.identity.activeRound!.role) ?? 0, params: {}, commandId: randomUUID(), protocolMajor: 1 },
      rejection,
      ...ordinaryIds.map(commandId => ({ method: 'conversation.send', target: company, commandId, protocolMajor: 1,
        params: { conversationId: 'pressure-ordinary', messageId: commandId, body: 'pressure sample', recipients: [], workspace: group.workspaceRef } })),
    ];
    const sends: number[] = [];
    const clientsInFlight = ancillary.map(async request => {
      const send = client.command as unknown as (r: typeof request) => Promise<Receipt>;
      const sentMs = controlClockMs();
      const reply = await beforeTimeout(send(request), timeoutMs);
      const elapsedMs = controlClockMs() - sentMs;
      log({ kind: 'client', ...size, method: request.method, requestId: request.commandId, sentMs, elapsedMs,
        status: reply?.status ?? 'timeout', commitSequence: reply && 'commitSequence' in reply ? reply.commitSequence : null });
      if (reply) {
        assert.equal(reply.commandId, request.commandId);
        assert.ok('commitSequence' in reply, JSON.stringify(reply));
      }
      if (reply && request.method === 'approvals.reject' && group.verifyDecision)
        log({ kind: 'originalDecision', ...size, evidence: await group.verifyDecision() });
      return { method: request.method, ms: reply ? elapsedMs : null };
    });
    const [responses, otherResponses] = await Promise.all([Promise.allSettled(group.trees.map(async tree => {
      // Interrupt closes pending cards for this round. Observe the original
      // request's decision first while the other trees are interrupted in parallel.
      if (group.approvalRound && tree.identity.activeRound?.attemptId === group.approvalRound.attemptId)
        await clientsInFlight[1];
      const response = await measuredControl(command, tree, timeoutMs, sends);
      log({ kind: 'control', ...size, hot: tree.hot, tree: tree.identity.tree, response });
      return response;
    })), Promise.allSettled(clientsInFlight)]);
    for (const [index, result] of otherResponses.entries()) if (result.status === 'rejected')
      log({ kind: 'clientFailure', ...size, method: ancillary[index]!.method, error: result.reason?.error ?? String(result.reason) });
    const backupWindow = await backup;
    for (const [i, tree] of hot.entries()) {
      const sample = await group.sample(tree);
      log({ kind: 'held', ...size, sample });
      assert.ok(checkStopped(sample, tree, quotaBytes));
      assert.equal(sample.boundary.pipeWait.waits, stopped[i]!.boundary.pipeWait.waits);
    }
    await group.resumeConsumers();
    await allSamples(hot, async (tree, i, signal) => {
      const before = stopped[i]!;
      const goal = before.boundary.segments.at(-1)!.last + 1;
      const sample = await untilSample(() => group.sample(tree, signal), s => caughtUp(before, s),
        s => s.boundary.positions.filter(p => p.stream === 'rawOutput')
          .reduce((sum, p) => sum + Math.min(p.contiguousThrough, goal), 0), 'replay ' + tree.identity.tree.launchId, timeoutMs, signal);
      log({ kind: 'resumed', ...size, sample });
    });
    const load = await group.finishLoad();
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
    await backup.catch(() => {});
  }
}

// Compete for real synchronous writes on the company database volume. Keep
// the working set bounded while preserving the disk's measured latency.
async function withDiskPressure(group: PressureGroup, log: RecordSample, run: () => Promise<void>) {
  const dir = await mkdtemp(join(dirname(group.baseline.database.path), 'pressure-'));
  try {
    const file = await open(join(dir, 'sync'), 'wx');
    let running = true;
    const block = Buffer.alloc(256 * 1024, 0x37);
    const ready = Promise.withResolvers<void>();
    const disk = (async () => {
      let count = 0;
      let maxSyncMs = 0;
      const startedMs = controlClockMs();
      while (running) {
        const start = controlClockMs();
        await file.write(block, 0, block.length, count % 64 * block.length);
        await file.sync();
        maxSyncMs = Math.max(maxSyncMs, controlClockMs() - start);
        count++;
        ready.resolve();
      }
      log({ kind: 'disk', startedMs, endedMs: controlClockMs(), writes: count, maxSyncMs });
    })();
    try {
      await Promise.race([ready.promise, disk]);
      await run();
    } finally {
      running = false;
      try { await disk; } finally { await file.close(); }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function measurePressureGroup(size: GroupSize, open: OpenGroup, log: RecordSample, timeoutMs: number, quotaBytes = formalQuotaBytes) {
  assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0);
  const group = await open(size);
  try { await withDiskPressure(group, record => log({ ...size, ...record }), () => collectGroup(size, group, log, timeoutMs, quotaBytes)); }
  catch (error) {
    log({ kind: 'measurementFailure', ...size, error: String(error) });
    await group.close().catch(reason => log({ kind: 'teardownFailure', ...size, error: String(reason) }));
    throw error;
  }
  await group.close();
}

export async function runPressureMatrix(open: OpenGroup, log: RecordSample, timeoutMs: number) {
  const failed = [];
  for (const size of pressureGroups) {
    try {
      await measurePressureGroup(size, open, log, timeoutMs);
    } catch (error) {
      log({ kind: 'failed', ...size, error: String(error) });
      failed.push({ ...size, error: String(error) });
    }
  }
  if (failed.length) throw new Error(JSON.stringify(failed));
}

if (import.meta.main) {
  const [assembly, timeout] = process.argv.slice(2);
  if (!assembly || !timeout) throw new Error('Usage: pressure-matrix.js SLICE_10_ASSEMBLY_MODULE TIMEOUT_MS');
  const { openPressureGroup } = await import(pathToFileURL(resolve(assembly)).href);
  await runPressureMatrix(openPressureGroup, record => console.log(JSON.stringify(record)), Number(timeout));
}
