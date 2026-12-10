import { cachedProgram } from '../support/approval-programs.js';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, watch } from 'node:fs';
import { copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { release } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, onTestFailed, vi } from 'vitest';
import type { ProcessIdentity, RoundRef, TreeChallenge, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';
import { readProcessSnapshot } from '@rawdesk/process-platform/darwin/process-identity';
import { ColdStarts, type LocalInventory } from '../../src/cold-start.js';
import { replyHeader } from '../../src/control.js';
import { holderCapacity } from '../../src/host-capacity.js';
import { HostPool } from '../../src/host-pool.js';
import { processIsLive, readInventory, readLaunch, saveEntry } from '../../src/inventory.js';
import { tree, usage, ownProcess, fixture, account, coldHolder, room, generousCapacity, hostRequest } from './allocation-fixture.js';

// kern.bootsessionuuid is denied under the test sandbox. Leave process launch,
// the native PID/start-time sampler and Unix socket exchanges real.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execute = promisify(actual.execFile);
  const stub = (file: string, ...args: unknown[]) => Reflect.apply(actual.execFile, undefined, [file, ...args]);
  Object.defineProperty(stub, promisify.custom, {
    value: (file: string, ...args: unknown[]) => file === '/usr/sbin/sysctl' && (args[0] as string[])?.[1] === 'kern.bootsessionuuid'
      ? Promise.resolve({ stdout: 'boot\n', stderr: '' }) : Reflect.apply(execute, undefined, [file, ...args]),
  });
  return { ...actual, execFile: stub };
});

const execute = promisify(execFile);
const controller = { deviceId: 'world', instanceId: 'owner' };
function startRequest(local: LocalInventory, ref: TreeRef, requestId = ref.launchId): TreeChallenge {
  return { kind: 'tree.challenge', tree: ref, challenge: 'request-' + requestId, header: {
    protocolMajor: 1, sender: controller, receiver: local.execution, engineLaunchId: 'engine', connectionGeneration: 1, requestId,
  } };
}

async function waitOnDir<T>(dir: string, read: () => Promise<T | undefined>, label = dir): Promise<T> {
  const initial = await read();
  if (initial !== undefined) return initial;
  return await new Promise<T>((resolve, reject) => {
    let checking = false;
    let queued = false;
    let settled = false;
    try {
      onTestFailed(() => {
        if (!settled) console.error('waitOnDir failed while waiting for:', label);
      });
    } catch {}
    const finish = (fn: () => void) => {
      settled = true;
      watcher.close();
      fn();
    };
    const check = async () => {
      if (checking) { queued = true; return; }
      checking = true;
      try {
        do {
          queued = false;
          const value = await read();
          if (value !== undefined) { finish(() => resolve(value)); return; }
        } while (queued);
      } catch (err) {
        finish(() => reject(err));
      } finally {
        checking = false;
      }
    };
    const watcher = watch(dir, { persistent: false }, () => { void check(); });
    watcher.on('error', err => finish(() => reject(err)));
    void check();
  });
}

async function withNativeTrees(root: string, a: LocalInventory, b: LocalInventory,
  run: (a: LocalInventory, b: LocalInventory, fixture: ReturnType<typeof nativeLaunches>) => Promise<void>) {
  const identityTool = join(root, 'bin/process-identity');
  await mkdir(join(root, 'bin'), { recursive: true });
  await copyFile(cachedProgram(fileURLToPath(new URL('../../../../', import.meta.url)), 'process-identity'), identityTool);
  const { stdout } = await execute('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']);
  const bootId = stdout.trim();
  const processes = () => readProcessSnapshot(root);
  const fixture = nativeLaunches(root, identityTool, bootId, processes);
  try { await run({ ...a, bootId, processes }, { ...b, bootId, processes }, fixture); }
  finally { await fixture.stopAll(); }
}

function nativeLaunches(root: string, identityTool: string, bootId: string,
  processes: () => Promise<ReadonlyMap<number, ProcessIdentity>>) {
  const proxies = new Map<number, ProcessIdentity>();
  const agents = new Map<number, ProcessIdentity>();
  const stopFiles = new Map<number, string>();
  const stop = async (identity: ProcessIdentity) => {
    if (!processIsLive(await processes(), identity)) return;
    try { process.kill(identity.pid); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    const marker = stopFiles.get(identity.pid);
    if (marker && !existsSync(marker)) {
      await waitOnDir(root, async () => (existsSync(marker) || !processIsLive(await processes(), identity)) ? true : undefined, 'marker or dead process ' + identity.pid);
    }
    while (processIsLive(await processes(), identity)) {
      await new Promise<void>(resolve => { setTimeout(resolve, 25).unref(); }); // test-rules: allow 外部状态轮询：等待内核进程表确认已停进程退出
    }
  };
  return {
    launch(local: LocalInventory, ref: TreeRef, earlyExit = false) {
      const request = startRequest(local, ref);
      const round: RoundRef = { attemptId: ref.launchId + '-attempt', roundId: ref.launchId + '-round',
        sessionId: ref.launchId + '-chat', occupancyGeneration: 1, role: { ...controller, worldId: 'office', roleId: 'worker' } };
      const controlSocket = join(root, ref.launchId + '.sock');
      const readyFile = join(root, ref.launchId + '.ready');
      const readySnapshot = async () => JSON.parse(await readFile(readyFile, 'utf8')) as Pick<TreeIdentityReport, 'agent' | 'proxy'>;
      return {
        request, round, readySnapshot,
        host: {
          executable: process.execPath, args: [fileURLToPath(new URL('./vendor-proxy.cjs', import.meta.url)),
            JSON.stringify({ controlSocket, readyFile, identityTool, tree: ref, round, bootId, earlyExit })],
          controlSocket, environment: {},
          proxyHeader: (requestId: string) => ({ ...request.header, requestId }),
          ready: async (pid: number) => {
            const proxy = (await processes()).get(pid);
            if (proxy) { proxies.set(pid, proxy); stopFiles.set(pid, readyFile + '.stopped'); }
            const ready = await waitOnDir(root, async () => {
              try { return await readySnapshot(); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
                if (proxy && !processIsLive(await processes(), proxy)) throw Error('Disposable process exited before writing ready file');
                return undefined;
              }
            }, 'proxy ready file ' + ref.launchId);
            if (ready.agent) { agents.set(ready.agent.pid, ready.agent); stopFiles.set(ready.agent.pid, readyFile + '.stopped'); }
          },
        },
        proof: { binding: { request, expectedRound: round, proxyHeader: request.header } },
      };
    },
    async stopAll() {
      await Promise.all([...proxies.values()].map(stop));
      await Promise.all([...agents.values()].map(stop));
    },
    stop,
  };
}

// Stage-2 shipped on macOS. These launch fixtures rely on Darwin probes, Unix executables and socket paths.
const macTest = it.runIf(process.platform === 'darwin');

macTest('uses only matching installed SDK capacity evidence in the existing allocator', () =>
  fixture(async (root, local) => {
    // Synthetic reader evidence, isolated from published release measurements.
    const build = { source: 'realSdk', driverId: 'claude', compatibilityVersion: '1', sdkVersion: '2.0',
      cliVersion: '3.0', authMode: 'subscription', hostBuild: 'fixture', sessionConfiguration: 'model-a' };
    await mkdir(join(root, 'bin'), { recursive: true });
    const countProbe = (name: string) => 'require("node:fs").appendFileSync(' + JSON.stringify(join(root, name)) + ',"1");';
    await writeFile(join(root, 'bin/driver-host.js'), countProbe('host-probes') + 'console.log(JSON.stringify({actualHostBuild:"fixture",actualDriverVersion:"1",sdkVersion:"2.0"}))');
    const executable = join(root, 'bin/cli');
    const cli = (version: string) => '#!/usr/bin/env node\n' + countProbe('cli-probes') + 'console.log(' + JSON.stringify(version) + ')\n';
    await writeFile(executable, cli('fixture 3.0'), { mode: 0o700 });
    const stats = { samples: 1, timeouts: 0, unconfirmed: 0, expired: 0 };
    const groups = [2, 10, 50, 100].map(sessions => ({ sessions, issues: sessions > 2 ? ['over RSS target'] : [],
      peakRssBytes: 123456, load: Array(sessions).fill({}), continuity: Array(sessions).fill({}),
      distribution: { PreToolUse: stats, canUseTool: stats },
      planned: [{ request: { kind: 'PreToolUse' }, outcome: 'answered', markerCount: 1 },
        { request: { kind: 'canUseTool' }, outcome: 'answered', markerCount: 1 },
        { request: { kind: 'PreToolUse' }, outcome: 'expired', markerCount: 0 }] }));
    await writeFile(join(root, 'sdk-capacity.json'), JSON.stringify({ schemaVersion: 1, os: process.platform,
      osRelease: release(), arch: process.arch, build, groups }));
    const pool = new HostPool(local, { ...holderCapacity(root, root),
      measure: async () => ({ available: { bytes: 10000, processes: 50, fileDescriptors: 1000 } }) });
    const reserve = (id: string, model = 'model-a') => pool.reserve({ tree: tree(id), account: account(local, 'claude', 'test'),
      compatibilityVersion: '1', hostBuildRoot: root, sessionConfiguration: model, executable });
    const one = await reserve('one'), two = await reserve('two'), three = await reserve('three');
    expect(one.capacityCohort).toBe(JSON.stringify(build));
    expect(two.hostLaunchId).toBe(one.hostLaunchId);
    expect(three.hostLaunchId).not.toBe(one.hostLaunchId);
    const other = await reserve('other', 'model-b');
    expect(other.capacityCohort).toBeUndefined();
    expect(other.hostLaunchId).not.toBe(three.hostLaunchId);
    expect(await readFile(join(root, 'cli-probes'), 'utf8')).toBe('1');
    await writeFile(executable, cli('fixture 4.10'));
    expect((await reserve('changed-program')).capacityCohort).toBeUndefined();
    expect(await readFile(join(root, 'cli-probes'), 'utf8')).toBe('11');
    expect(await readFile(join(root, 'host-probes'), 'utf8')).toBe('1');
  }));

macTest('recovers an initializing holder across supervisor processes and only unlocks after verified cache readiness', () =>
  fixture(async (root, a, b, processes) => {
    const official = join(root, 'official');
    const alias = join(root, 'alias');
    await mkdir(official);
    await symlink(official, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const first = tree('first');
    const second = tree('second');
    const controller = { deviceId: 'world', instanceId: 'owner' };
    const proxy = ownProcess(201);
    const agent = { ...ownProcess(202), processGroupId: proxy.pid, parentPid: proxy.pid };
    processes.set(proxy.pid, proxy);
    processes.set(agent.pid, agent);
    const bootId = 'boot';
    const controlSocket = join(root, 'p.sock');
    let challenges = 0;
    let wrongChallenge = false;
    const server = createServer(socket => {
      createInterface({ input: socket }).once('line', line => {
        const challenge: TreeChallenge = JSON.parse(line);
        challenges++;
        socket.end(JSON.stringify({ kind: 'tree.identity', tree: challenge.tree, bootId, proxy, agent,
          challenge: wrongChallenge ? 'different' : challenge.challenge, executableDigest: 'digest',
          header: replyHeader(challenge.header), positions: [], fileDescriptorLimit: 1024, unconfirmedBytes: 0 }) + '\n');
      });
    });
    try {
      server.listen(controlSocket);
      await once(server, 'listening');
      const request = { kind: 'tree.challenge', tree: first, challenge: 'world', header: { protocolMajor: 1,
        sender: controller, receiver: a.execution, engineLaunchId: 'engine', connectionGeneration: 1, requestId: 'req' } } as const;
      const proof = { binding: { request, proxyHeader: request.header } };
      const input = JSON.stringify({ ...a, official, first, proof, proxy, agent, controlSocket, controller, bootId });
      const module = fileURLToPath(new URL('../../target/src/cold-start.js', import.meta.url));
      const inventory = fileURLToPath(new URL('../../target/src/inventory.js', import.meta.url));
      const script = `
        const options = JSON.parse(process.argv[1]);
        const { ColdStarts } = await import(process.argv[2]);
        const { saveEntry } = await import(process.argv[3]);
        const supervisor = { pid: process.pid, startedAtUnixMicros: 8, processGroupId: process.pid, parentPid: 1 };
        const processes = async () => new Map([supervisor, options.proxy, options.agent].map(p => [p.pid, p]));
        const cold = new ColdStarts({ ...options, processes });
        const claim = await cold.claim(options.first, options.official, 'agy');
        if (claim.kind !== 'start') throw Error('Expected a fresh reservation');
        const { first: tree, execution, proxy, agent, controlSocket, controller, bootId } = options;
        await saveEntry(options.instanceRoot, { tree, execution, proxy, agent, controlSocket, controller, bootId, executableDigest: 'digest' }, true);
        await cold.advance(tree.launchId, { phase: 'created' }, options.proof);
        await cold.advance(tree.launchId, { phase: 'initialized', sourceRef: 'response-1' }, options.proof);
      `;
      // The original supervisor process exits with the persisted holder still initializing.
      await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, input, module, inventory]);
      const other = new ColdStarts(b);
      const restarted = new ColdStarts(a);
      const queued = await other.claim(second, alias, 'agy');
      expect(queued).toMatchObject({ kind: 'queued', holder: { tree: first, phase: 'initialized' } });
      expect(await restarted.claim(first, alias, 'agy')).toMatchObject({ kind: 'existing', launch: { phase: 'initialized' } });
      await expect(restarted.claim({ ...first, treeGeneration: 2 }, official, 'agy')).rejects.toThrow('identity differs');

      wrongChallenge = true;
      await expect(restarted.recover(first.launchId, proof)).rejects.toThrow('does not match the challenge');
      wrongChallenge = false;
      processes.set(proxy.pid, { ...proxy, startedAtUnixMicros: proxy.startedAtUnixMicros + 1 });
      await expect(restarted.recover(first.launchId, proof)).rejects.toThrow('Original proxy is offline');
      expect((await other.claim(second, official, 'agy')).kind).toBe('queued'); // The original agent is still alive.
      processes.set(proxy.pid, proxy);
      expect(await restarted.recover(first.launchId, proof)).toMatchObject({ proxy, agent });
      await expect(restarted.advance(first.launchId, { phase: 'ready', sourceRef: 'cache' }, proof)).rejects.toThrow('milestone');
      await restarted.advance(first.launchId, { phase: 'sessionReady', sourceRef: 'response-2', vendorSessionId: 'session-one' }, proof);
      expect((await other.claim(second, official, 'agy')).kind).toBe('queued');
      await restarted.advance(first.launchId, { phase: 'ready', sourceRef: 'verified-cache' }, proof);
      expect(await restarted.read(first.launchId)).toMatchObject({ phase: 'ready', evidence: [
        { phase: 'created' }, { phase: 'initialized', sourceRef: 'response-1' },
        { phase: 'sessionReady', sourceRef: 'response-2', vendorSessionId: 'session-one' },
        { phase: 'ready', sourceRef: 'verified-cache' },
      ] });
      expect((await other.claim(second, alias, 'agy')).kind).toBe('start'); // The first agent remains live.
      expect((await restarted.claim(first, official, 'agy')).kind).toBe('existing');
      expect(challenges).toBeGreaterThan(4);
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }), 20_000);

macTest('starts independent Codex trees in a shared host, replays one startup, and accounts for hot, idle and released trees', () =>
  fixture((root, a, b) => withNativeTrees(root, a, b, async (local, _remote, native) => {
    let available = room;
    const pool = new HostPool(local, {
      ...generousCapacity, measure: async () => ({ available, idleTree: usage(400), openRound: usage(120) }),
    });
    const one = hostRequest(local, 'one');
    const two = hostRequest(local, 'two');
    const waiting = hostRequest(local, 'waiting');
    const first = await pool.reserve(one);
    const second = await pool.reserve(two);
    expect(first.hostLaunchId).toBe(second.hostLaunchId);
    const p1 = native.launch(local, one.tree);
    const p2 = native.launch(local, two.tree);
    const replay = startRequest(local, one.tree, 'replay');
    const [started, repeated, independent] = await Promise.all([
      pool.start(p1.request, p1.request.header, p1.host),
      pool.start(replay, replay.header, p1.host),
      pool.start(p2.request, p2.request.header, p2.host),
    ]);
    const pid = started.identity?.agent?.pid;
    expect(pid).toEqual(expect.any(Number));
    expect(repeated.identity).toMatchObject({ agent: { pid }, header: { requestId: 'replay' }, challenge: replay.challenge });
    expect(independent.identity?.agent?.pid).toEqual(expect.any(Number));
    expect(independent.identity?.agent?.pid).not.toBe(pid);
    expect(await readInventory(local.instanceRoot)).toHaveLength(2);

    await expect(pool.observe(two.tree.launchId, 'hot', p1.proof)).rejects.toThrow('Reconnect binding differs');
    expect((await pool.observe(two.tree.launchId, 'hot', p2.proof)).state).toBe('hot');
    available = { ...room, bytes: 650 };
    expect((await pool.reserve(waiting)).state).toBe('queued'); // 520 + 520.
    expect((await pool.observe(one.tree.launchId, 'openingRound', p1.proof)).state).toBe('openingRound');
    available = { ...room, bytes: 600 };
    expect((await pool.reserve(waiting)).state).toBe('queued'); // The 120-byte increment still counts.
    available = { ...room, bytes: 650 };
    const opening = await pool.reserve(waiting); // 520 + 120, without another 400.
    expect(opening.state).toBe('reserved');
    expect(opening.hostLaunchId).not.toBe(first.hostLaunchId);
    expect((await pool.release(waiting.tree)).state).toBe('released');

    expect((await pool.observe(one.tree.launchId, 'hot', p1.proof)).state).toBe('hot');
    // The proxy retains the last round after its terminal report.
    expect((await pool.observe(one.tree.launchId, 'idle', p1.proof)).state).toBe('idle');
    available = usage(0);
    const afterRelease = hostRequest(local, 'another');
    expect((await pool.reserve(afterRelease)).state).toBe('queued');
    expect((await pool.reserve(one)).state).toBe('idle');
    expect((await pool.reserve(two)).state).toBe('hot');

    await native.stop(independent.identity!.proxy);
    expect((await pool.release(two.tree)).state).toBe('released');
    available = { ...room, bytes: 520 };
    const another = await pool.reserve(afterRelease);
    expect(another.state).toBe('reserved');
    expect(another.hostLaunchId).toBe(first.hostLaunchId);
    expect((await pool.reserve(two)).state).toBe('released');
  })), 35_000);

macTest('returns a failed agy startup before inventory publication and serializes remaining official launches across instances', () =>
  fixture((root, a, b) => withNativeTrees(root, a, b, async (local, remote, native) => {
    const officialRoot = join(root, 'official');
    const different = join(root, 'different');
    const alias = join(root, 'alias');
    await mkdir(officialRoot);
    await mkdir(different);
    await symlink(officialRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const pool = new HostPool(local, generousCapacity);
    const other = new HostPool(remote, generousCapacity);
    const one = hostRequest(local, 'failure', 'agy');
    const two = hostRequest(remote, 'second', 'agy');
    const three = hostRequest(local, 'third', 'agy');
    await pool.reserve(one);
    const p1 = native.launch(local, one.tree);
    const p2 = native.launch(remote, two.tree);
    const p3 = native.launch(local, three.tree);
    const options = { officialRoot, sharedRoot: officialRoot };
    await expect(pool.start(p1.request, p1.request.header, { ...p1.host, executable: join(root, 'missing') }, options))
      .rejects.toThrow('ENOENT');
    expect(await readLaunch(local.instanceRoot, one.tree.launchId)).toBeUndefined();
    expect(await pool.read(one.tree.launchId)).toMatchObject({ state: 'queued' });
    expect((await pool.cold.read(one.tree.launchId))?.phase).toBe('queued');
    expect(await coldHolder(local, officialRoot)).toBeUndefined();
    await other.reserve(two);
    expect((await other.start(p2.request, p2.request.header, p2.host, { officialRoot: alias, sharedRoot: alias })).identity?.agent)
      .toBeDefined();
    await pool.reserve(three);
    await expect(pool.start(p3.request, p3.request.header, p3.host, { ...options, officialRoot: different }))
      .rejects.toThrow('already has an agy subscription source');
    expect((await pool.read(three.tree.launchId))?.state).toBe('queued');
    await pool.reserve(three);
    const parked = await pool.start(p3.request, p3.request.header, p3.host, options);
    expect(parked.cold).toMatchObject({ kind: 'queued', holder: { tree: two.tree } });
    expect(await readLaunch(local.instanceRoot, three.tree.launchId)).toBeUndefined();
    await other.cold.advance(two.tree.launchId, { phase: 'created' }, p2.proof);
    await other.cold.advance(two.tree.launchId, { phase: 'initialized', sourceRef: 'initialize-reply' }, p2.proof);
    await other.cold.advance(two.tree.launchId, { phase: 'sessionReady', sourceRef: 'session-new-reply', vendorSessionId: 'original' }, p2.proof);
    await other.cold.advance(two.tree.launchId, { phase: 'ready', sourceRef: 'cache-observed' }, p2.proof);
    expect((await pool.start(p3.request, p3.request.header, p3.host, options)).identity?.agent).toBeDefined();
  })), 35_000);

macTest.each(['start failure', 'recover after restart'] as const)('authenticates an early agent exit before freeing its cold hold during %s', path =>
  fixture((root, a, b) => withNativeTrees(root, a, b, async (local, remote, native) => {
    const pool = new HostPool(local, generousCapacity);
    const other = new HostPool(remote, generousCapacity);
    const one = hostRequest(local, 'early', 'agy');
    const two = hostRequest(remote, 'next', 'agy');
    const p1 = native.launch(local, one.tree, true);
    const p2 = native.launch(remote, two.tree);
    const options = { officialRoot: root, sharedRoot: root };
    if (path === 'start failure') {
      await pool.reserve(one);
      await expect(pool.start(p1.request, p1.request.header, p1.host, options)).rejects.toThrow('Proxy challenge or kernel');
      expect((await pool.read(one.tree.launchId))?.state).toBe('reserved'); // The proxy is still alive.
    } else {
      expect((await pool.cold.claim(one.tree, root, 'agy')).kind).toBe('start');
      // Model a supervisor stopping before its post-start error handler ran.
      const { startTree } = await import('../../src/start-tree.js');
      await expect(startTree(p1.request, p1.request.header, { ...p1.host, instanceRoot: local.instanceRoot,
        versionRoot: local.versionRoot })).rejects.toThrow('Proxy challenge or kernel');
      expect((await readLaunch(local.instanceRoot, one.tree.launchId))?.agent).toBeUndefined();
      const restarted = new HostPool(local, generousCapacity);
      const wrong = { binding: { ...p1.proof.binding, proxyHeader: { ...p1.request.header, engineLaunchId: 'wrong' } } };
      await expect(restarted.cold.recover(one.tree.launchId, wrong)).rejects.toThrow('Reconnect binding differs');
      expect((await restarted.cold.read(one.tree.launchId))?.phase).toBe('reserved');
      await expect(restarted.cold.recover(one.tree.launchId, p1.proof)).rejects.toThrow('could not be confirmed');
    }
    const recorded = await readLaunch(local.instanceRoot, one.tree.launchId);
    expect(recorded?.agent).toEqual((await p1.readySnapshot()).agent);
    expect(recorded?.agent?.processGroupId).not.toBe(recorded?.proxy?.processGroupId);
    expect((await pool.cold.read(one.tree.launchId))?.phase).toBe('exited');
    expect(await coldHolder(local, root)).toBeUndefined();

    await other.reserve(two);
    expect((await other.start(p2.request, p2.request.header, p2.host, options)).identity?.agent).toBeDefined();
    if (path === 'start failure') {
      await native.stop(recorded!.proxy!);
      const restarted = new HostPool(local, generousCapacity);
      expect((await restarted.reserve(one)).state).toBe('released');
    }
  })), 35_000);

macTest('returns an abandoned reservation across instances after a same-boot supervisor restart and keeps an unresolved tree', () =>
  fixture(async (root, a, b, processes) => {
    const module = fileURLToPath(new URL('../../target/src/host-pool.js', import.meta.url));
    const script = `
      const { HostPool } = await import(process.argv[2]);
      const identity = { pid: process.pid, startedAtUnixMicros: 8, processGroupId: process.pid, parentPid: 1 };
      const local = { ...JSON.parse(process.argv[1]), processes: async () => new Map([[process.pid, identity]]) };
      const usage = (bytes, count = 1) => ({ bytes, threads: count, processes: count, fileDescriptors: count });
      const pool = new HostPool(local, { hostSessions: () => 2, measure: async () => ({
        available: usage(4000, 100), idleTree: usage(400), openRound: usage(120),
      }) });
      for (const request of JSON.parse(process.argv[3])) {
        if ((await pool.reserve(request)).state !== 'reserved') throw new Error('Missing test reservation');
      }
    `;
    const abandoned = hostRequest(a, 'abandoned');
    const unresolved = hostRequest(a, 'unresolved');
    await execute(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(a), module,
      JSON.stringify([abandoned, unresolved])]);

    const restarted = new HostPool(a, generousCapacity);
    const old = await restarted.read(abandoned.tree.launchId);
    expect(old?.supervisor?.pid).not.toBe(process.pid);
    processes.set(old!.supervisor!.pid, { ...old!.supervisor!, startedAtUnixMicros: 123 }); // Actual old supervisor is gone.
    // Publish between the initial inventory read and the kernel sample. The
    // second inventory check must retain this launch without recorded PIDs.
    const other = new HostPool({ ...b, processes: async () => {
      await saveEntry(a.instanceRoot, { tree: unresolved.tree, execution: a.execution, controller, bootId: a.bootId,
        controlSocket: join(root, 'unresolved.sock'), executableDigest: 'pending' }, true);
      return processes;
    } }, { ...generousCapacity,
      measure: async () => ({ available: { ...room, bytes: 1040 }, idleTree: usage(400), openRound: usage(120) }),
    });
    const next = await other.reserve(hostRequest(b, 'next'));
    expect(next.state).toBe('reserved'); // Room for two of the three allocations.
    expect(await restarted.reserve(abandoned)).toMatchObject({ state: 'released', hostLaunchId: old!.hostLaunchId });
    expect((await restarted.reserve(unresolved)).state).toBe('reserved');
  }));
