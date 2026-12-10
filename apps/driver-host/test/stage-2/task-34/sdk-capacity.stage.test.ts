import { fixtureGroup, build } from '../task-wire/capacity-assembly.js';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import type { ProcessIdentity } from '@rawdesk/contracts/tree';
import { claudeDriverVersion } from '@rawdesk/driver-claude/sdk';
import * as processIdentity from '@rawdesk/process-platform/darwin/process-identity';
import { expect, it, vi } from 'vitest';
import {
  readHostCapacity, runSdkCapacity, writeSdkCapacity, type CallbackEvidence, type CapacityGroup, type CapacityReport,
  type CapacitySession, type ExperimentBuild,
  type LiveSession, type Request,
} from '../sdk-capacity.js';
import { setup } from '../task-7/fixtures.js';

const repo = new URL('../../../../../', import.meta.url);

// Stage-2 shipped on macOS. These two live groups use the prebuilt libproc sampler and Unix-domain sockets.
it.runIf(process.platform === 'darwin').each([2, 3])('recovers %i SDK sessions with serialized simulated vendor input', async size => {
  const root = await mkdtemp(join(tmpdir(), 's34-'));
  const cleanups: (() => Promise<void>)[] = [];
  try {
    await mkdir(join(root, 'bin'));
    const { cachedProgram } = await import(new URL('../../../../supervisor/test/stage-3/slice-7/approval-programs.ts', import.meta.url).href);
    await copyFile(cachedProgram(fileURLToPath(repo), 'process-identity'), join(root, 'bin/process-identity'));
    const report = await runSdkCapacity(build, () => fixtureGroup(root, cleanups, size), [size]);
    const [group] = report.groups;
    expect(group?.issues).toEqual([]);
    expect(group?.load.map(item => item.result.toolResultBytes)).toEqual(Array(size).fill(1024 ** 2));
    for (const stats of Object.values(group!.distribution!)) {
      expect(stats).toMatchObject({ samples: size, timeouts: 0, unconfirmed: 0, expired: 0 });
      expect(stats.p99Ms).toBeGreaterThan(0);
      expect(stats.maxMs).toBe(stats.p99Ms);
    }
    const { rss, oldHost, newHost, planned, continuity } = group!;
    expect(new Set(rss.map(sample => sample.host.pid))).toEqual(new Set([oldHost!.pid, newHost!.pid]));
    expect(rss.every(sample => sample.rssBytes > 0 && sample.atMs > 0)).toBe(true);
    expect(planned.map(item => [item.outcome, item.markerCount, item.replies[0]?.host.pid])).toEqual([
      ['answered', 1, oldHost!.pid], ['answered', 1, newHost!.pid], ['expired', 0, oldHost!.pid],
    ]);
    expect(planned[2]?.request.target).toEqual(continuity.find(entry =>
      entry.before.tree.treeId === (size === 3 ? 'seat-2' : 'seat-0'))?.before.target);
    expect(continuity).toHaveLength(size);
    expect(rss.at(-1)?.host.pid).toBe(newHost!.pid);
    expect(rss.at(-2)?.host.pid).toBe(newHost!.pid);
    expect(group!.forcedRecovery).toBe('notMeasured');

    const path = join(root, 'capacity.json');
    await writeSdkCapacity(path, report);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(report);
    expect(await readHostCapacity(path, { ...build, source: 'realSdk' })).toBeUndefined();
  } finally {
    try { for (const close of cleanups.splice(0).reverse()) await close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}, 240_000);

const limit = 512 * 1024 ** 2;
// This build label exercises the live-data reader with synthetic test records.
const readerBuild: ExperimentBuild = { ...build, source: 'realSdk', hostBuild: 'synthetic reader proof' };

function observed(request: Request, host: ProcessIdentity, outcome: CallbackEvidence['outcome'], elapsed: number): CallbackEvidence {
  const expired = outcome === 'expired';
  return { request, outcome, markerCount: expired ? 0 : 1,
    replies: [{ requestId: request.requestId, target: request.target, host, receivedMs: request.startedMs + elapsed,
      receivedAtMs: 100, decision: expired ? 'deny' : 'allow' }] };
}

function memoryGroup(size: number, groupBuild = readerBuild, rssBytes = limit): {
  group: CapacityGroup;
  processes: Awaited<ReturnType<typeof processIdentity.readProcessSamples>>;
} {
  const processes: Awaited<ReturnType<typeof processIdentity.readProcessSamples>> = new Map();
  function add(pid: number) {
    const identity = { pid, parentPid: 1, processGroupId: pid, startedAtUnixMicros: pid };
    processes.set(pid, { ...identity, rssBytes });
    return identity;
  }
  const oldHost = add(1), newHost = add(2);
  const sessions = Array.from({ length: size }, (_, index): CapacitySession => {
    const name = 'seat-' + index;
    const { tree, round } = setup(name, claudeDriverVersion);
    const target: VendorRoundRef = { round, vendorSessionId: name, vendorConnectionGeneration: 1 };
    const live: LiveSession = { tree, agent: add(10 + index * 2), proxy: add(11 + index * 2),
      target, pipes: [name + '/in', name + '/out'], hostGeneration: 1 };
    const makeRequest = (requestId: string, kind: Request['kind']): Request => ({ requestId, target, kind, startedMs: 1, deadlineAtMs: 99 });
    let gate: PromiseWithResolvers<void> | undefined;
    return {
      async original() { return live; },
      async load(bytes) {
        return { toolResultBytes: bytes, callbacks: [
          observed(makeRequest(name + '/load-hook', 'PreToolUse'), oldHost, 'answered', 5),
          observed(makeRequest(name + '/load-permission', 'canUseTool'), oldHost, 'answered', 6),
        ] };
      },
      async hold(kind, expiry) {
        if (kind === 'PreToolUse') gate = Promise.withResolvers<void>();
        return makeRequest(name + '/' + expiry, kind);
      },
      async approve(request) { if (request.kind === 'PreToolUse') gate?.resolve(); },
      async observe(request) {
        const expires = request.requestId.endsWith('/expire');
        if (expires) gate?.resolve();
        return observed(request, request.kind === 'canUseTool' ? newHost : oldHost, expires ? 'expired' : 'answered', 2);
      },
      async releaseAtSafePoint() {
        await gate?.promise;
        return { tree, vendorSessionId: name, vendorConnectionGeneration: 1, contiguousThrough: 1, partialLine: '', reports: [],
          active: { live: { target, consumptionId: name, pendingRequests: [] }, openRequestId: name, promptId: name,
            messageIds: [name], accepted: true, consumed: true, model: 'fixture', accountRef: 'fixture', usage: {} } };
      },
      async continueOriginal() { return { live: { ...live, hostGeneration: 2 }, output: target }; },
    };
  });
  return { processes, group: {
    build: groupBuild, versionRoot: 'memory-' + size, oldHost, sessions,
    async startReplacement() { return { host: newHost, async reattach() {} }; },
    async exitOldHost() { processes.delete(oldHost.pid); },
    async close() {},
  } };
}

it('counts expired, timed-out and unconfirmed callbacks without including their late replies in latency percentiles', async () => {
  const { group, processes } = memoryGroup(2, build);
  const session = group.sessions[0]!;
  const originalLoad = session.load;
  session.load = async bytes => {
    const result = await originalLoad(bytes);
    const hook = result.callbacks[0]!.request;
    for (const outcome of ['expired', 'timedOut', 'unconfirmed'] as const) {
      result.callbacks.push(observed({ ...hook, requestId: outcome }, group.oldHost, outcome, 10_000));
    }
    result.callbacks.push({ request: { ...hook, requestId: 'expired-without-vendor-reply' },
      replies: [], markerCount: null, outcome: 'expired' });
    return result;
  };
  const probe = vi.spyOn(processIdentity, 'readProcessSamples').mockImplementation(async () => new Map(processes));
  try {
    const [result] = (await runSdkCapacity(build, async () => group, [2])).groups;
    expect(result?.distribution?.PreToolUse).toEqual({
      samples: 2, expired: 2, timeouts: 1, unconfirmed: 1, p50Ms: 5, p99Ms: 5, maxMs: 5,
    });
    expect(result?.distribution?.canUseTool).toMatchObject({ samples: 2, expired: 0, timeouts: 0, unconfirmed: 0 });
    expect(result?.issues).toEqual([expect.stringContaining('expired callbacks under load')]);
  } finally { probe.mockRestore(); }
});

it('reads the largest complete qualifying group and ignores unknown versions and groups with failed evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 's34-read-'));
  let processes: Awaited<ReturnType<typeof processIdentity.readProcessSamples>>;
  const probe = vi.spyOn(processIdentity, 'readProcessSamples').mockImplementation(async () => new Map(processes));
  try {
    const report = await runSdkCapacity(readerBuild, async size => {
      const fixture = memoryGroup(size, readerBuild, size === 100 ? limit + 1 : limit);
      processes = fixture.processes;
      return fixture.group;
    });
    const path = join(root, 'report.json');
    async function capacity(candidate: unknown) {
      await writeFile(path, JSON.stringify(candidate));
      return readHostCapacity(path, readerBuild);
    }
    const [ten, fifty, hundred] = report.groups as [CapacityReport['groups'][number], CapacityReport['groups'][number], CapacityReport['groups'][number]];
    expect(hundred.issues).toContain('host RSS exceeded 512 MiB');
    expect(await capacity(report)).toBe(50);
    expect(await capacity({ ...report, schemaVersion: 2 })).toBeUndefined();
    expect(await capacity({ ...report, groups: [ten, fifty] })).toBeUndefined();
    expect(await capacity({ ...report, groups: [ten, fifty, hundred, { ...fifty, issues: ['failed on same size'] }] })).toBe(10);
    expect(await capacity({ ...report, groups: [ten, { ...fifty, distribution: undefined }, hundred] })).toBe(10);
    for (const fault of [{ samples: 0 }, { expired: 1 }, { timeouts: 1 }, { unconfirmed: 1 }]) {
      expect(await capacity({ ...report, groups: [ten, { ...fifty, distribution: { ...fifty.distribution,
        PreToolUse: { ...fifty.distribution!.PreToolUse, ...fault },
      } }, hundred] })).toBe(10);
    }
    const badMarker = fifty.planned.map(item => item.outcome === 'expired' ? { ...item, markerCount: 1 } : item);
    expect(await capacity({ ...report, groups: [ten, { ...fifty, planned: badMarker }, hundred] })).toBe(10);
    // Clear the issue text to verify that the reader checks the recorded number independently.
    const oversized = { ...hundred, issues: [] };
    expect(await capacity({ ...report, groups: [ten, fifty, oversized] })).toBe(50);
    expect(await capacity({ ...report, groups: [{ ...ten, issues: ['failed'] }, { ...fifty, issues: ['failed'] },
      oversized, { ...ten, sessions: 0, load: [], continuity: [] }] })).toBeUndefined();
  } finally {
    probe.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('retains all three failed primary groups and reads the successful smaller group', async () => {
  const root = await mkdtemp(join(tmpdir(), 's34-fallback-'));
  const sizes: number[] = [];
  let processes: Awaited<ReturnType<typeof processIdentity.readProcessSamples>>;
  const probe = vi.spyOn(processIdentity, 'readProcessSamples').mockImplementation(async () => new Map(processes));
  try {
    const open = async (size: number) => {
      sizes.push(size);
      const fixture = memoryGroup(size, readerBuild, size < 10 ? limit : limit + 1);
      processes = fixture.processes;
      return fixture.group;
    };
    const report = await runSdkCapacity(readerBuild, open, undefined, [2]);
    expect(sizes).toEqual([10, 50, 100, 2]);
    expect(report.groups.map(group => [group.sessions, group.issues])).toEqual([
      [10, ['host RSS exceeded 512 MiB']], [50, ['host RSS exceeded 512 MiB']], [100, ['host RSS exceeded 512 MiB']], [2, []],
    ]);
    const path = join(root, 'report.json');
    await writeSdkCapacity(path, report);
    expect(await readHostCapacity(path, readerBuild)).toBe(2);

    await expect(runSdkCapacity(readerBuild, open, [4, 8], [4])).rejects.toThrow();
    await expect(runSdkCapacity(readerBuild, open, [4, 4], [2])).rejects.toThrow('duplicate primary');
    await expect(runSdkCapacity(readerBuild, open, [4], [2, 2])).rejects.toThrow('duplicate fallback');
    const custom = await runSdkCapacity(readerBuild, open, [12], [11]);
    expect(custom.groups.map(group => group.sessions)).toEqual([12, 11]);
    const alreadyFits = await runSdkCapacity(readerBuild, open, [4], [2]);
    expect(alreadyFits.groups.map(group => group.sessions)).toEqual([4]);
  } finally {
    probe.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('serializes RSS scans around phase boundaries and records high RSS even if recovery fails', async () => {
  vi.useFakeTimers();
  const { group, processes } = memoryGroup(2, build, limit + 1);
  const loading = Promise.withResolvers<void>();
  const sampling = Promise.withResolvers<void>();
  const unblockProbe = Promise.withResolvers<void>();
  const load = group.sessions[0]!.load;
  group.sessions[0]!.load = async bytes => { await loading.promise; return load(bytes); };
  group.startReplacement = async () => { throw new Error('fixture recovery failure'); };

  let scans = 0, active = 0, maxActive = 0;
  const probe = vi.spyOn(processIdentity, 'readProcessSamples').mockImplementation(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      scans++;
      if (scans === 2) {
        sampling.resolve();
        await unblockProbe.promise;
      }
      return new Map(processes);
    } finally { active--; }
  });
  const run = runSdkCapacity(build, async () => group, [2]);
  try {
    await vi.advanceTimersByTimeAsync(249);
    expect(scans).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await sampling.promise;
    expect(scans).toBe(2);
    loading.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(scans).toBe(2);
    unblockProbe.resolve();
    await vi.runAllTimersAsync();
    const [result] = (await run).groups;
    expect(maxActive).toBe(1);
    expect(result?.peakRssBytes).toBe(limit + 1);
    expect(result?.issues).toEqual(['host RSS exceeded 512 MiB', 'Error: fixture recovery failure']);
    const times = result!.rss.map(sample => sample.atMs);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  } finally {
    loading.resolve();
    unblockProbe.resolve();
    try { await run; } finally {
      probe.mockRestore();
      vi.useRealTimers();
    }
  }
});

it.each(['agent', 'proxy'] as const)('rejects a vanished original %s after the old host exits', async kind => {
  const { group, processes } = memoryGroup(2, build);
  const missing = (await group.sessions[0]!.original())[kind];
  const exit = group.exitOldHost;
  group.exitOldHost = async () => {
    await exit();
    processes.delete(missing.pid);
  };
  const probe = vi.spyOn(processIdentity, 'readProcessSamples').mockImplementation(async () => new Map(processes));
  try {
    const [result] = (await runSdkCapacity(build, async () => group, [2])).groups;
    expect(result?.issues).toEqual([expect.stringContaining('original process is no longer live: ' + missing.pid)]);
    expect(result?.continuity).toEqual([]);
  } finally { probe.mockRestore(); }
});

it('reserves writable report output before invoking the load and preserves an existing report', async () => {
  const root = await mkdtemp(join(tmpdir(), 's34-output-'));
  try {
    const path = join(root, 'capacity.json');
    const report: CapacityReport = { schemaVersion: 1, build, os: process.platform, osRelease: release(), arch: process.arch, groups: [] };
    const run = vi.fn(async () => report);
    await writeFile(path, 'existing report');
    await expect(writeSdkCapacity(path, run)).rejects.toMatchObject({ code: 'EEXIST' });
    await expect(writeSdkCapacity(join(root, 'missing-directory', 'report.json'), run)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(run).not.toHaveBeenCalled();
    expect(await readFile(path, 'utf8')).toBe('existing report');

    const fresh = join(root, 'fresh.json');
    await expect(writeSdkCapacity(fresh, async () => { throw Error('sample failed'); })).rejects.toThrow('sample failed');
    await expect(readFile(fresh)).rejects.toMatchObject({ code: 'ENOENT' });
    run.mockImplementationOnce(async () => {
      expect(await readFile(fresh, 'utf8')).toBe('');
      expect(await readHostCapacity(fresh, readerBuild)).toBeUndefined();
      return report;
    });
    await expect(writeSdkCapacity(fresh, run)).resolves.toEqual(report);
    expect(run).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await readFile(fresh, 'utf8'))).toEqual(report);
  } finally { await rm(root, { recursive: true, force: true }); }
});
