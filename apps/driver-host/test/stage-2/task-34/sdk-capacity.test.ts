import assert from 'node:assert/strict';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import type { ProcessIdentity, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { claudeDriverVersion } from '@rawdesk/driver-claude/sdk';
import * as processIdentity from '@rawdesk/process-platform/darwin/process-identity';
import { expect, it, vi } from 'vitest';
import type { SessionCheckpoint } from '../../../src/checkpoint.js';
import {
  readHostCapacity, runSdkCapacity, writeSdkCapacity, type CallbackEvidence, type CapacityGroup, type CapacityReport,
  type CapacitySession, type ExperimentBuild,
  type LiveSession, type Request,
} from '../sdk-capacity.js';
import { device, header, setup } from '../task-7/fixtures.js';
import type { HostCommand, VendorRecord, Work } from './experiment-peer.js';

const exec = promisify(execFile);
const wait = { timeout: 15_000, interval: 25 };
const peer = fileURLToPath(new URL('../../../target/test/stage-2/task-34/experiment-peer.js', import.meta.url));
const repo = new URL('../../../../../', import.meta.url);

function manage(child: ChildProcess, cleanups: (() => Promise<void>)[]) {
  const closed = once(child, 'close');
  void closed.catch(() => {});
  const exit = async () => { child.kill(); await closed; };
  cleanups.push(exit);
  return exit;
}

async function fixtureHost(root: string, launch: string, cleanups: (() => Promise<void>)[]) {
  const child = fork(peer, ['host', root, launch], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: {} });
  const exit = manage(child, cleanups);
  const pending = new Map<string, PromiseWithResolvers<unknown>>();
  child.on('message', ({ rpcId, value, error }: { rpcId: string; value: unknown; error?: string }) => {
    const request = pending.get(rpcId);
    if (error) request?.reject(new Error(error));
    else request?.resolve(value);
  });
  child.once('close', () => { for (const request of pending.values()) request.reject(new Error('Host exited')); });
  const identity = (await processIdentity.readProcessSnapshot(root)).get(child.pid!);
  assert.ok(identity);
  return { identity, exit, async call<T>(command: HostCommand) {
    const rpcId = randomUUID(), request = Promise.withResolvers<unknown>();
    pending.set(rpcId, request);
    child.send({ ...command, rpcId }, error => { if (error) request.reject(error); });
    try { return await request.promise as T; } finally { pending.delete(rpcId); }
  } };
}

async function proxyCall(directory: string, socketName: string, body: object) {
  const socket = createConnection(join(directory, socketName));
  socket.end(JSON.stringify(body) + '\n');
  let text = '';
  for await (const chunk of socket) text += chunk;
  return text;
}

async function lines(directory: string, leaf: string) {
  try { return (await readFile(join(directory, leaf), 'utf8')).trim().split('\n').filter(Boolean); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

type Status = {
  requests: Record<string, Pick<Request, 'deadlineAtMs' | 'target'>>;
  resultBytes: number;
  output?: VendorRoundRef;
};

const build: ExperimentBuild = { source: 'simulatedVendor', driverId: 'driver', compatibilityVersion: claudeDriverVersion,
  sdkVersion: claudeDriverVersion, cliVersion: 'fixture', authMode: 'none', hostBuild: 'fixture',
  sessionConfiguration: 'synthetic Read tool and 1 MiB tool result' };

async function fixtureGroup(root: string, cleanups: (() => Promise<void>)[], size: number) {
  const old = await fixtureHost(root, 'old', cleanups);
  const hosts = new Map<number, ProcessIdentity>([[old.identity.pid, old.identity]]);
  let next: Awaited<ReturnType<typeof fixtureHost>> | undefined;
  const attach = new Map<CapacitySession, (replacement: NonNullable<typeof next>, state: SessionCheckpoint) => Promise<void>>();
  async function session(name: string): Promise<CapacitySession> {
    const directory = join(root, name);
    await mkdir(directory);
    const { tree, round } = setup(name, claudeDriverVersion);
    const proxy = fork(peer, ['proxy', directory, root, name], {
      execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: {},
    });
    manage(proxy, cleanups);
    await vi.waitFor(() => access(join(directory, 'ready')), wait);
    const identity = () => proxyCall(directory, 'control.sock', { kind: 'tree.challenge', header: header(randomUUID()),
      tree, challenge: randomUUID() }).then(text => JSON.parse(text) as TreeIdentityReport);
    const inventory = await identity();
    let host = old, generation = 1;
    await host.call({ method: 'bind', name, generation, identity: inventory });
    let target: VendorRoundRef;
    const records = async () => (await lines(directory, 'vendor')).map(row => JSON.parse(row) as VendorRecord);
    const status = () => host.call<Status>({ method: 'status', name });
    const send = (work: Work) => host.call({ method: 'work', name, work, target });
    const live = async (when: 'original' | 'continued'): Promise<LiveSession> => {
      const entry = (await records()).find(row => row.kind === when);
      assert.ok(entry && 'sessionId' in entry);
      const current = await identity();
      assert.ok(current.agent && current.activeRound);
      assert.equal(entry.pid, current.agent.pid);
      return { tree: current.tree, agent: current.agent, proxy: current.proxy, pipes: entry.pipes, hostGeneration: generation,
        target: { round: current.activeRound, vendorSessionId: entry.sessionId, vendorConnectionGeneration: 1 } };
    };
    async function request(id: string, kind: Request['kind'], facts?: Status['requests'][string]): Promise<Request> {
      const entry = await vi.waitFor(async () => {
        const original = (await records()).find(row => row.kind === 'request' && row.id === id);
        assert.ok(original?.kind === 'request');
        return original;
      }, wait);
      return { requestId: id, target: facts?.target ?? target, kind, startedMs: entry.startedMs, deadlineAtMs: facts?.deadlineAtMs ?? null };
    }
    async function observe(original: Request): Promise<CallbackEvidence> {
      const replies = await vi.waitFor(async () => {
        const receipts = (await records()).filter(row => row.kind === 'reply' && row.id === original.requestId);
        const writers = (await lines(directory, 'writers')).map(line => JSON.parse(line) as { id: string; pid: number })
          .filter(row => row.id === original.requestId);
        assert.ok(receipts.length > 0);
        assert.equal(receipts.length, writers.length);
        return receipts.map((row, index) => {
          assert.ok(row.kind === 'reply');
          const owner = hosts.get(writers[index]!.pid);
          assert.ok(owner);
          return { requestId: row.id, target: original.target, host: owner, receivedMs: row.receivedMs, receivedAtMs: row.receivedAtMs, decision: row.decision };
        });
      }, wait);
      const expired = original.requestId.startsWith('expire-') && await vi.waitFor(async () => {
        assert.ok((await lines(directory, 'expired')).includes(original.requestId));
        return true;
      }, wait);
      const markerCount = (await lines(directory, 'execution-markers')).filter(id => id === original.requestId).length;
      return { request: original, replies, markerCount, outcome: expired ? 'expired' : 'answered' };
    }
    const capacitySession: CapacitySession = {
      async original() {
        const original = await vi.waitFor(() => live('original'), wait);
        target = original.target;
        return original;
      },
      async load(bytes) {
        await send({ kind: 'load', bytes });
        const [hook, permission] = await Promise.all([request('load-hook', 'PreToolUse'), request('load-permission', 'canUseTool')]);
        const [result, h, c] = await Promise.all([
          vi.waitFor(async () => { const result = await status(); assert.ok(result.resultBytes > 0); return result; }, wait),
          observe(hook), observe(permission),
        ]);
        return { toolResultBytes: result.resultBytes, callbacks: [h, c] };
      },
      async hold(kind, expiry) {
        const id = expiry + '-' + randomUUID();
        await send({ id, kind: kind === 'PreToolUse' ? 'hook' : 'permission' });
        const facts = await vi.waitFor(async () => {
          const facts = (await status()).requests[id];
          assert.ok(facts);
          return facts;
        }, wait);
        return request(id, kind, facts);
      },
      async approve(original) { await host.call({ method: 'approve', name, id: original.requestId }); },
      observe,
      releaseAtSafePoint: () => host.call({ method: 'release', name }),
      async continueOriginal() {
        await send({ kind: 'continue' });
        const output = await vi.waitFor(async () => { const current = await status(); assert.ok(current.output); return current.output; }, wait);
        return { live: await live('continued'), output };
      },
    };
    attach.set(capacitySession, async (replacement, state) => {
      assert.deepEqual(state.tree, tree);
      assert.deepEqual(state.active?.live.target, target);
      assert.equal(state.host?.generation, generation);
      const bind = await proxyCall(directory, 'host.sock', { header: header(randomUUID()), tree,
        hostPid: replacement.identity.pid, hostGeneration: generation + 1 });
      assert.equal(bind, 'ok');
      await replacement.call({ method: 'bind', name, generation: generation + 1, identity: inventory });
      generation++;
      host = replacement;
    });
    return capacitySession;
  }

  const sessions: CapacitySession[] = [];
  for (let index = 0; index < size; index++) sessions.push(await session('seat-' + index));
  return {
    build, versionRoot: root, oldHost: old.identity, sessions,
    async startReplacement() {
      next = await fixtureHost(root, 'new', cleanups);
      hosts.set(next.identity.pid, next.identity);
      return { host: next.identity, reattach: (item: CapacitySession, state: SessionCheckpoint) => attach.get(item)!(next!, state) };
    },
    exitOldHost: old.exit,
    // A successful measurement exits only the old SDK process. The supervisor
    // fixture closes the proxy and its simulated CLI when the group is done.
    async close() { for (const close of cleanups.splice(0).reverse()) await close(); },
  };
}

it.each([2, 3])('recovers %i SDK sessions with serialized simulated vendor input', async size => {
  const root = await mkdtemp(join(tmpdir(), 's34-'));
  const cleanups: (() => Promise<void>)[] = [];
  try {
    await mkdir(join(root, 'bin'));
    const probe = fileURLToPath(new URL('packages/process-platform/native/macos/process-identity.c', repo));
    await exec('/usr/bin/xcrun', ['clang', probe, '-lproc', '-o', join(root, 'bin/process-identity')]);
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
  const { group, processes } = memoryGroup(2, build, limit + 1);
  const loading = Promise.withResolvers<void>();
  const sampling = Promise.withResolvers<number>();
  const unblockProbe = Promise.withResolvers<void>();
  const load = group.sessions[0]!.load;
  group.sessions[0]!.load = async bytes => { await loading.promise; return load(bytes); };
  group.startReplacement = async () => { throw new Error('fixture recovery failure'); };

  let scans = 0, active = 0, maxActive = 0, firstAt = 0;
  const probe = vi.spyOn(processIdentity, 'readProcessSamples').mockImplementation(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      scans++;
      if (scans === 1) firstAt = performance.now();
      if (scans === 2) {
        sampling.resolve(performance.now() - firstAt);
        await unblockProbe.promise;
      }
      return new Map(processes);
    } finally { active--; }
  });
  const run = runSdkCapacity(build, async () => group, [2]);
  try {
    expect(await sampling.promise).toBeGreaterThanOrEqual(200);
    loading.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(scans).toBe(2);
    unblockProbe.resolve();
    const [result] = (await run).groups;
    expect(maxActive).toBe(1);
    expect(result?.peakRssBytes).toBe(limit + 1);
    expect(result?.issues).toEqual(['host RSS exceeded 512 MiB', 'Error: fixture recovery failure']);
    const times = result!.rss.map(sample => sample.atMs);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  } finally {
    loading.resolve();
    unblockProbe.resolve();
    try { await run; } finally { probe.mockRestore(); }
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
