import assert from 'node:assert/strict';
import { open as openFile, readFile } from 'node:fs/promises';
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
const rssSampleIntervalMs = 250;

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
    assert.notEqual(evidence.outcome, 'answered', 'missing reply to ' + request.requestId);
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
  let timeouts = 0, unconfirmed = 0, expired = 0;
  for (const evidence of callbacks) {
    const elapsed = callbackLatency(evidence, owner);
    if (evidence.outcome === 'answered' && elapsed !== null) samples.push(elapsed);
    if (evidence.outcome === 'timedOut') timeouts++;
    if (evidence.outcome === 'unconfirmed') unconfirmed++;
    if (evidence.outcome === 'expired') expired++;
  }
  return {
    ...latencySummary(samples, timeouts), unconfirmed, expired,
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

type ProcessSamples = Awaited<ReturnType<typeof readProcessSamples>>;

async function sampledRss(group: CapacityGroup, report: GroupResult, phaseHosts: () => ProcessIdentity[],
  run: (initial: ProcessSamples) => Promise<void>) {
  const stop = new AbortController();
  async function sampleHosts() {
    const hosts = phaseHosts();
    const processes = await readProcessSamples(group.versionRoot);
    const atMs = controlClockMs();
    for (const host of hosts) {
      const sample = processes.get(host.pid);
      assert.ok(sample && sameProcess(sample, host) && sample.rssBytes !== null && sample.rssBytes > 0,
        'missing RSS for measured host PID ' + host.pid);
      report.rss.push({ host, atMs, rssBytes: sample.rssBytes });
    }
    return processes;
  }
  const initial = await sampleHosts();
  const samplingError = (error: unknown) => { report.issues.push('RSS: ' + String(error)); };
  const monitor = (async () => {
    while (!stop.signal.aborted) {
      try { await delay(rssSampleIntervalMs, undefined, { signal: stop.signal }); }
      catch (error) { if (stop.signal.aborted) return; throw error; }
      await sampleHosts();
    }
  })().catch(samplingError);
  try {
    await run(initial);
  } finally {
    stop.abort();
    await monitor;
    await sampleHosts().catch(samplingError);
  }
}

async function plannedRecovery(group: CapacityGroup, report: GroupResult, originals: LiveSession[]) {
  const [hooks, permissions, idle] = group.sessions;
  assert.ok(hooks && permissions);
  const [hook, permission] = await Promise.all([hooks.hold('PreToolUse', 'approve'), permissions.hold('canUseTool', 'approve')]);
  const replacement = await group.startReplacement();
  report.newHost = replacement.host;
  assert.ok(!sameProcess(group.oldHost, replacement.host));

  async function transfer(session: CapacitySession, pendingHook?: Request) {
    const state = await session.releaseAtSafePoint();
    if (pendingHook) {
      assert.deepEqual(state.active?.live.target, pendingHook.target);
      assert.ok(!state.active?.live.pendingRequests.some(item => item.vendorRequestId === pendingHook.requestId),
        'old host released a pending PreToolUse');
    }
    await replacement.reattach(session, state);
  }

  async function record(session: CapacitySession, original: LiveSession, request: Request, host: ProcessIdentity,
    kind: CallbackKind, outcome: 'answered' | 'expired') {
    const evidence = await session.observe(request);
    report.planned.push(evidence);
    assert.equal(request.kind, kind);
    assert.deepEqual(request.target, original.target);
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

  let hookSettled = false;
  const hookTransfer = idle && transfer(hooks, hook).finally(() => { hookSettled = true; });
  const rest = Promise.all(group.sessions.slice(3).map(session => transfer(session)));
  // Cleanup may reject blocked transfers after an earlier check has failed.
  void hookTransfer?.catch(() => {});
  void rest.catch(() => {});
  await transfer(permissions);
  if (hookSettled) {
    await hookTransfer; // Preserve the original failure if release already rejected.
    throw new Error('old host released a pending PreToolUse');
  }

  const originalHook = () => record(hooks, originals[0]!, hook, group.oldHost, 'PreToolUse', 'answered');
  if (!idle) {
    // Two-session proof: finish the first callback before sending more input on its CLI.
    await hooks.approve(hook);
    await originalHook();
  }
  const lateSession = idle ?? hooks;
  const late = await lateSession.hold('PreToolUse', 'expire');
  assert.notEqual(late.requestId, hook.requestId);
  const lateTransfer = transfer(lateSession, late);
  void lateTransfer.catch(() => {});

  await Promise.all([idle ? hooks.approve(hook) : undefined, permissions.approve(permission)]);
  if (idle) await originalHook();
  await record(permissions, originals[1]!, permission, replacement.host, 'canUseTool', 'answered');
  await record(lateSession, originals[idle ? 2 : 0]!, late, group.oldHost, 'PreToolUse', 'expired');
  await Promise.all([hookTransfer, lateTransfer, rest]);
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
  try {
    await sampledRss(group, report, () => [group.oldHost], async () => {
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
      for (const [kind, stats] of Object.entries(report.distribution)) {
        if (!stats.samples || stats.timeouts || stats.unconfirmed || stats.expired)
          report.issues.push(kind + ': missing, timed-out, unconfirmed or expired callbacks under load');
      }
    });
    await sampledRss(group, report, () => report.newHost ? [group.oldHost, report.newHost] : [group.oldHost],
      () => plannedRecovery(group, report, originals));

    const newHost = report.newHost!;
    await group.exitOldHost();
    await sampledRss(group, report, () => [newHost], async processes => {
      const former = processes.get(group.oldHost.pid);
      assert.ok(!former || !sameProcess(former, group.oldHost), 'old host is still alive');
      for (const { agent, proxy } of originals) {
        for (const original of [agent, proxy]) {
          const current = processes.get(original.pid);
          assert.ok(current && sameProcess(current, original), 'original process is no longer live: ' + original.pid);
        }
      }
      const continued = await Promise.allSettled(group.sessions.map(async (session, index) => {
        const before = originals[index]!;
        const { live: after, output } = await session.continueOriginal();
        report.continuity.push({ before, after, output });
        sameOriginal(before, after);
        assert.deepEqual(output, before.target, 'no later output on the original round');
      }));
      for (const item of continued) if (item.status === 'rejected') report.issues.push(String(item.reason));
    });
  } finally {
    if (report.rss.length) {
      report.peakRssBytes = report.rss.reduce((peak, sample) => Math.max(peak, sample.rssBytes), 0);
      if (report.peakRssBytes > rssTargetBytes) report.issues.push('host RSS exceeded 512 MiB');
    }
  }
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
  const smallest = Math.min(...sizes);
  assert.ok(smaller.every(size => Number.isSafeInteger(size) && size >= 2 && size < smallest));
  assert.equal(new Set(sizes).size, sizes.length, 'duplicate primary group size');
  assert.equal(new Set(smaller).size, smaller.length, 'duplicate fallback group size');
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

export function writeSdkCapacity(path: string, report: CapacityReport): Promise<void>;
export function writeSdkCapacity(path: string, run: () => Promise<CapacityReport>): Promise<CapacityReport>;
export async function writeSdkCapacity(path: string, report: CapacityReport | (() => Promise<CapacityReport>)): Promise<CapacityReport | void> {
  const file = await openFile(path, 'wx', 0o600);
  try {
    const result = typeof report === 'function' ? await report() : report;
    await file.writeFile(JSON.stringify(result, null, 2) + '\n');
    if (typeof report === 'function') return result;
  } finally { await file.close(); }
}

function eligible(group: GroupResult) {
  if (!Array.isArray(group.issues) || group.issues.length ||
      typeof group.peakRssBytes !== 'number' || !(group.peakRssBytes > 0 && group.peakRssBytes <= rssTargetBytes) ||
      !Array.isArray(group.load) || group.load.length !== group.sessions ||
      !Array.isArray(group.continuity) || group.continuity.length !== group.sessions ||
      !Array.isArray(group.planned) || group.planned.length !== 3) return false;

  for (const kind of ['PreToolUse', 'canUseTool'] as const) {
    const stats = group.distribution?.[kind];
    if (!stats || !Number.isSafeInteger(stats.samples) || stats.samples <= 0 ||
        stats.timeouts !== 0 || stats.unconfirmed !== 0 || stats.expired !== 0) return false;
  }
  return group.planned.filter(item => item?.request?.kind === 'PreToolUse' &&
      item.outcome === 'answered' && item.markerCount === 1).length === 1 &&
    group.planned.filter(item => item?.request?.kind === 'canUseTool' &&
      item.outcome === 'answered' && item.markerCount === 1).length === 1 &&
    group.planned.filter(item => item?.request?.kind === 'PreToolUse' &&
      item.outcome === 'expired' && item.markerCount === 0).length === 1;
}

// Adapt the persisted evidence to Task-22's hostSessions(driverId, compatibilityVersion).
// A partial matrix, another build or local fixture supplies no allocation value.
export async function readHostCapacity(path: string, build: ExperimentBuild) {
  const raw: string | undefined = await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  let report: CapacityReport;
  try { report = JSON.parse(raw); }
  catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
  if (report?.schemaVersion !== 1 || build.source !== 'realSdk' || !isDeepStrictEqual(report.build, build) ||
      report.os !== process.platform || report.osRelease !== release() || report.arch !== process.arch ||
      !Array.isArray(report.groups)) return undefined;

  const usable = new Map<number, boolean>();
  for (const group of report.groups) {
    if (!Number.isSafeInteger(group?.sessions) || group.sessions < 2) continue;
    usable.set(group.sessions, (usable.get(group.sessions) ?? true) && eligible(group));
  }
  if (!capacityGroups.every(size => usable.has(size))) return undefined;
  const sizes = [...usable].filter(([, passes]) => passes).map(([size]) => size);
  return sizes.length ? Math.max(...sizes) : undefined;
}

if (import.meta.main) {
  const [assembly, output, ...fallback] = process.argv.slice(2);
  if (!assembly || !output) throw new Error('Usage: sdk-capacity.js SLICE_10_ASSEMBLY_MODULE OUTPUT_JSON [SMALLER_GROUP ...]');
  const report = await writeSdkCapacity(output, async () => {
    const { build, openCapacityGroup } = await import(pathToFileURL(resolve(assembly)).href) as {
      build: ExperimentBuild;
      openCapacityGroup: OpenCapacityGroup;
    };
    return runSdkCapacity(build, openCapacityGroup, capacityGroups, fallback.map(Number));
  });
  for (const group of report.groups) console.log(JSON.stringify({
    sessions: group.sessions, peakRssBytes: group.peakRssBytes, distribution: group.distribution, issues: group.issues,
  }));
  if (report.groups.every(group => group.issues.length)) process.exitCode = 1;
}
