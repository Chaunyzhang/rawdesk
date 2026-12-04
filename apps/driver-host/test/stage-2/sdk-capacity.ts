import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { release } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import type { ProcessIdentity, TreeRef } from '@rawdesk/contracts/tree';
import { controlClockMs, latencySummary } from '@rawdesk/diagnostics/control-timing';
import { readProcessSamples, sameProcess } from '@rawdesk/process-platform/darwin/process-identity';
import type { SessionCheckpoint } from '../../src/checkpoint.js';

export const capacityGroups = [10, 50, 100] as const;
const resultBytes = 1024 ** 2;
const rssTargetBytes = 512 * 1024 ** 2;

type CallbackKind = 'PreToolUse' | 'canUseTool';
export type Request = {
  requestId: string;
  target: VendorRoundRef;
  kind: CallbackKind;
  startedMs: number; // Same device monotonic clock, at the original request boundary.
  deadlineAtMs: number | null; // Wall time from the effective approval deadline, when available.
};
export type Reply = {
  requestId: string;
  target: VendorRoundRef;
  host: ProcessIdentity;
  receivedMs: number; // When the vendor side received the correlated answer.
  receivedAtMs: number;
  decision: 'allow' | 'deny';
};
export type CallbackEvidence = {
  request: Request;
  replies: Reply[]; // [] preserves a missing reply. Multiple replies remain visible.
  markerCount: number | null; // Count independent tool executions, or null if unobserved.
  outcome: 'answered' | 'expired' | 'timedOut' | 'unconfirmed';
};
export type LiveSession = {
  tree: TreeRef;
  agent: ProcessIdentity;
  proxy: ProcessIdentity;
  target: VendorRoundRef;
  hostGeneration: number;
  // Device and inode of the CLI's original input and output descriptors.
  pipes: [string, string];
};
export type LoadResult = { toolResultBytes: number; callbacks: CallbackEvidence[] };
export interface CapacitySession {
  original(): Promise<LiveSession>;
  // Resolve after the MB tool result and callback observations have been collected.
  load(bytes: number): Promise<LoadResult>;
  // Resolve only when the old host has admitted this original request and it is pending.
  hold(kind: CallbackKind, expiry: 'approve' | 'expire'): Promise<Request>;
  approve(request: Request): Promise<void>;
  observe(request: Request): Promise<CallbackEvidence>;
  releaseAtSafePoint(): Promise<SessionCheckpoint>;
  // Send input on the successor; output evidence must come from the original round.
  continueOriginal(): Promise<{ live: LiveSession; output: VendorRoundRef }>;
}
export type ExperimentBuild = {
  source: 'realSdk' | 'simulatedVendor';
  driverId: string;
  compatibilityVersion: string;
  sdkVersion: string;
  cliVersion: string;
  authMode: string;
  hostBuild: string;
  sessionConfiguration: string;
};
export interface CapacityGroup {
  build: ExperimentBuild;
  versionRoot: string;
  oldHost: ProcessIdentity;
  sessions: CapacitySession[];
  startReplacement(): Promise<{
    host: ProcessIdentity;
    reattach(session: CapacitySession, state: SessionCheckpoint): Promise<void>;
  }>;
  exitOldHost(): Promise<void>;
  close(): Promise<void>;
}
export type OpenCapacityGroup = (sessions: number) => Promise<CapacityGroup>;

function sameOriginal(before: LiveSession, after: LiveSession) {
  assert.deepEqual(after.tree, before.tree);
  assert.ok(sameProcess(after.agent, before.agent), 'CLI kernel identity changed');
  assert.ok(sameProcess(after.proxy, before.proxy), 'proxy kernel identity changed');
  assert.ok(before.pipes.every(Boolean), 'missing CLI pipe identity');
  assert.deepEqual(after.pipes, before.pipes);
  assert.deepEqual(after.target, before.target);
  assert.equal(after.hostGeneration, before.hostGeneration + 1);
}

function callbackLatency(evidence: CallbackEvidence, owner: ProcessIdentity) {
  const { request, replies } = evidence;
  assert.ok(Number.isFinite(request.startedMs) && request.startedMs > 0);
  assert.ok(replies.length <= 1, 'duplicate response to ' + request.requestId);
  const [reply] = replies;
  if (!reply) {
    assert.ok(evidence.outcome === 'timedOut' || evidence.outcome === 'unconfirmed');
    return null;
  }
  assert.ok(sameProcess(reply.host, owner), 'callback answered by a different host');
  assert.equal(reply.requestId, request.requestId);
  assert.deepEqual(reply.target, request.target);
  const latency = reply.receivedMs - request.startedMs;
  assert.ok(Number.isFinite(latency) && latency >= 0, 'invalid callback clock');
  return latency;
}

function callbackDistribution(callbacks: CallbackEvidence[], owner: ProcessIdentity) {
  const samples: number[] = [];
  let timeouts = 0, unconfirmed = 0;
  for (const evidence of callbacks) {
    const elapsed = callbackLatency(evidence, owner);
    if (elapsed !== null) samples.push(elapsed);
    if (evidence.outcome === 'timedOut') timeouts++;
    if (evidence.outcome === 'unconfirmed') unconfirmed++;
  }
  return {
    ...latencySummary(samples, timeouts), unconfirmed,
    p50Ms: samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.5) - 1] ?? null,
  };
}

type GroupResult = {
  sessions: number;
  startedAtMs: number;
  oldHost?: ProcessIdentity;
  newHost?: ProcessIdentity;
  rss: { host: ProcessIdentity; atMs: number; rssBytes: number }[];
  peakRssBytes: number | null;
  load: { live: LiveSession; result: LoadResult }[];
  distribution?: Record<CallbackKind, ReturnType<typeof callbackDistribution>>;
  planned: CallbackEvidence[];
  continuity: { before: LiveSession; after: LiveSession; output: VendorRoundRef }[];
  issues: string[];
  // The crash scenario from coordination note 73 is not part of the planned group.
  forcedRecovery: 'notMeasured';
};

async function sampledRss(group: CapacityGroup, report: GroupResult, run: () => Promise<void>) {
  const stop = new AbortController();
  async function sampleHosts() {
    const hosts = report.newHost ? [group.oldHost, report.newHost] : [group.oldHost];
    const processes = await readProcessSamples(group.versionRoot);
    const atMs = controlClockMs();
    for (const host of hosts) {
      const sample = processes.get(host.pid);
      assert.ok(sample && sameProcess(sample, host) && sample.rssBytes !== null && sample.rssBytes > 0,
        'missing RSS for measured host PID ' + host.pid);
      report.rss.push({ host, atMs, rssBytes: sample.rssBytes });
    }
  }
  await sampleHosts();
  const monitor = (async () => {
    while (!stop.signal.aborted) {
      try { await delay(25, undefined, { signal: stop.signal }); }
      catch (error) { if (stop.signal.aborted) return; throw error; }
      await sampleHosts();
    }
  })().catch(error => { report.issues.push('RSS: ' + String(error)); });
  try {
    await run();
    await sampleHosts();
  } finally {
    stop.abort();
    await monitor;
    report.peakRssBytes = report.rss.reduce((peak, sample) => Math.max(peak, sample.rssBytes), 0);
  }
}

async function plannedRecovery(group: CapacityGroup, report: GroupResult, originals: LiveSession[]) {
  const [hooks, permissions] = group.sessions;
  assert.ok(hooks && permissions);
  const [hook, permission] = await Promise.all([hooks.hold('PreToolUse', 'approve'), permissions.hold('canUseTool', 'approve')]);
  const replacement = await group.startReplacement();
  report.newHost = replacement.host;
  assert.ok(!sameProcess(group.oldHost, replacement.host));

  async function transfer(session: CapacitySession) {
    const state = await session.releaseAtSafePoint();
    await replacement.reattach(session, state);
  }
  let hooksMoved = false;
  const hookTransfer = transfer(hooks).then(() => { hooksMoved = true; });
  // The group owns cleanup if a check fails while this callback is still held.
  void hookTransfer.catch(() => {});
  await Promise.all(group.sessions.slice(1).map(transfer));
  assert.equal(hooksMoved, false, 'old host released a pending PreToolUse');
  const late = await hooks.hold('PreToolUse', 'expire');
  assert.notEqual(late.requestId, hook.requestId);
  await Promise.all([hooks.approve(hook), permissions.approve(permission)]);
  const expected = [
    { session: hooks, original: originals[0], request: hook, host: group.oldHost, kind: 'PreToolUse', outcome: 'answered' },
    { session: permissions, original: originals[1], request: permission, host: replacement.host, kind: 'canUseTool', outcome: 'answered' },
    { session: hooks, original: originals[0], request: late, host: group.oldHost, kind: 'PreToolUse', outcome: 'expired' },
  ] as const;
  for (const { session, original, request, host, kind, outcome } of expected) {
    const evidence = await session.observe(request);
    report.planned.push(evidence);
    assert.equal(request.kind, kind);
    assert.deepEqual(request.target, original?.target);
    assert.deepEqual(evidence.request, request);
    assert.notEqual(callbackLatency(evidence, host), null);
    assert.equal(evidence.outcome, outcome);
    assert.equal(evidence.replies[0]?.decision, outcome === 'expired' ? 'deny' : 'allow');
    assert.equal(evidence.markerCount, outcome === 'expired' ? 0 : 1);
    if (outcome === 'expired') {
      assert.ok(request.deadlineAtMs !== null && evidence.replies[0]!.receivedAtMs >= request.deadlineAtMs,
        'expiry denial did not follow the recorded approval deadline');
    }
  }
  await hookTransfer;
}

async function collectGroup(group: CapacityGroup, report: GroupResult) {
  assert.equal(group.sessions.length, report.sessions);
  report.oldHost = group.oldHost;
  const originals = await Promise.all(group.sessions.map(session => session.original()));
  for (const key of ['agent', 'proxy'] as const) {
    assert.equal(new Set(originals.map(session => session[key].pid)).size, report.sessions);
    assert.ok(originals.every(session => !sameProcess(session[key], group.oldHost)));
  }
  assert.equal(new Set(originals.map(session => session.target.vendorSessionId)).size, report.sessions);
  await sampledRss(group, report, async () => {
    const loads = await Promise.allSettled(group.sessions.map(async (session, index) => {
      const live = originals[index]!;
      const result = await session.load(resultBytes);
      report.load.push({ live, result });
      assert.ok(result.toolResultBytes >= resultBytes, 'missing MB-scale tool result');
      assert.ok(result.callbacks.length > 0, 'no callbacks under load');
      const ids = new Set<string>();
      for (const evidence of result.callbacks) {
        assert.deepEqual(evidence.request.target, live.target);
        assert.ok(!ids.has(evidence.request.requestId), 'duplicate callback observation');
        ids.add(evidence.request.requestId);
      }
    }));
    for (const load of loads) if (load.status === 'rejected') report.issues.push(String(load.reason));
    const callbacks = report.load.flatMap(load => load.result.callbacks);
    report.distribution = {
      PreToolUse: callbackDistribution(callbacks.filter(item => item.request.kind === 'PreToolUse'), group.oldHost),
      canUseTool: callbackDistribution(callbacks.filter(item => item.request.kind === 'canUseTool'), group.oldHost),
    };
    for (const [kind, distribution] of Object.entries(report.distribution)) {
      if (!distribution.samples || distribution.timeouts || distribution.unconfirmed)
        report.issues.push(kind + ': missing, timed-out or unconfirmed callbacks under load');
    }
    await plannedRecovery(group, report, originals);
  });
  await group.exitOldHost();
  const former = (await readProcessSamples(group.versionRoot)).get(group.oldHost.pid);
  assert.ok(!former || !sameProcess(former, group.oldHost), 'old host is still alive');
  const continued = await Promise.allSettled(group.sessions.map(async (session, index) => {
    const before = originals[index]!;
    const { live: after, output } = await session.continueOriginal();
    report.continuity.push({ before, after, output });
    sameOriginal(before, after);
    assert.deepEqual(output, before.target, 'no later output on the original round');
  }));
  for (const item of continued) if (item.status === 'rejected') report.issues.push(String(item.reason));
  if ((report.peakRssBytes ?? Infinity) > rssTargetBytes) report.issues.push('host RSS exceeded 512 MiB');
}

export type CapacityReport = {
  schemaVersion: 1;
  build: ExperimentBuild;
  os: NodeJS.Platform;
  osRelease: string;
  arch: string;
  groups: GroupResult[];
};

export async function runSdkCapacity(
  build: ExperimentBuild,
  open: OpenCapacityGroup,
  sizes: readonly number[] = capacityGroups,
  smaller: readonly number[] = [],
): Promise<CapacityReport> {
  assert.ok(sizes.length && sizes.every(size => Number.isSafeInteger(size) && size >= 2));
  assert.ok(smaller.every(size => Number.isSafeInteger(size) && size >= 2 && size < capacityGroups[0]));
  const groups: GroupResult[] = [];
  async function run(sessions: number) {
    const report: GroupResult = {
      sessions, startedAtMs: Date.now(), rss: [], peakRssBytes: null, load: [], planned: [], continuity: [],
      issues: [], forcedRecovery: 'notMeasured',
    };
    groups.push(report);
    try {
      const group = await open(sessions);
      try {
        assert.deepEqual(group.build, build, 'different build in the same capacity matrix');
        await collectGroup(group, report);
      }
      finally { await group.close(); }
    } catch (error) { report.issues.push(String(error)); }
  }
  for (const size of sizes) await run(size);
  if (groups.every(group => group.issues.length)) for (const size of smaller) await run(size);
  return { schemaVersion: 1, build, os: process.platform, osRelease: release(), arch: process.arch, groups };
}

export async function writeSdkCapacity(path: string, report: CapacityReport) {
  await writeFile(path, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

// Adapt the persisted evidence to Task-22's hostSessions(driverId, compatibilityVersion).
// A partial matrix, another build or local fixture supplies no allocation value.
export async function readHostCapacity(path: string, build: ExperimentBuild) {
  const raw: string | undefined = await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  const report = JSON.parse(raw) as CapacityReport;
  assert.equal(report.schemaVersion, 1);
  if (build.source !== 'realSdk' || !isDeepStrictEqual(report.build, build) ||
      report.os !== process.platform || report.osRelease !== release() || report.arch !== process.arch ||
      !capacityGroups.every(size => report.groups.some(group => group.sessions === size))) return undefined;
  const sizes = report.groups.filter(group => group.issues.length === 0 &&
    group.peakRssBytes !== null && group.peakRssBytes > 0 && group.peakRssBytes <= rssTargetBytes &&
    group.load.length === group.sessions && group.planned.length === 3 && group.continuity.length === group.sessions)
    .map(group => group.sessions);
  return sizes.length ? Math.max(...sizes) : undefined;
}

if (import.meta.main) {
  const [assembly, output, ...fallback] = process.argv.slice(2);
  if (!assembly || !output) throw new Error('Usage: sdk-capacity.js SLICE_10_ASSEMBLY_MODULE OUTPUT_JSON [SMALLER_GROUP ...]');
  const { build, openCapacityGroup } = await import(pathToFileURL(resolve(assembly)).href) as {
    build: ExperimentBuild;
    openCapacityGroup: OpenCapacityGroup;
  };
  const report = await runSdkCapacity(build, openCapacityGroup, capacityGroups, fallback.map(Number));
  await writeSdkCapacity(output, report);
  for (const group of report.groups) console.log(JSON.stringify({
    sessions: group.sessions, peakRssBytes: group.peakRssBytes, distribution: group.distribution, issues: group.issues,
  }));
  if (report.groups.every(group => group.issues.length)) process.exitCode = 1;
}
