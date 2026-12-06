import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { ProcessIdentity, RoundRef, TreeChallenge, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { readProcessSnapshot } from '@rawdesk/process-platform/darwin/process-identity';
import { ColdStarts, directoryIdentity, withAccountConfiguration, type LocalInventory } from '../../../src/cold-start.js';
import { replyHeader } from '../../../src/control.js';
import { holderCapacity } from '../../../src/host-capacity.js';
import { HostPool } from '../../../src/host-pool.js';
import { deviceInventoryRoot, inventoryKey, processIsLive, readInventory, readLaunch, readRecord,
  reserveLaunch, saveEntry } from '../../../src/inventory.js';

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

const tree = (launchId: string) => ({ launchId, treeId: 'tree-' + launchId, treeGeneration: 1 });
const usage = (bytes: number) => ({ bytes, threads: 1, processes: 1, fileDescriptors: 1 });
const ownProcess = (pid: number) => ({ pid, startedAtUnixMicros: 9, processGroupId: pid, parentPid: 1 });

async function fixture(run: (root: string, a: LocalInventory, b: LocalInventory, processes: Map<number, ProcessIdentity>) => Promise<void>) {
  // Keep the fixture socket below macOS's 104-byte limit.
  const root = await mkdtemp(join(tmpdir(), 'rd22-'));
  const processes = new Map([[process.pid, ownProcess(process.pid)]]);
  const local = (instanceId: string): LocalInventory => ({
    execution: { deviceId: 'device', instanceId }, instanceRoot: join(root, 'instances', instanceId),
    versionRoot: root, bootId: 'boot', processes: async () => processes,
  });
  try {
    await mkdir(join(root, 'bin'));
    await copyFile(nativeProgram(), nativeProgram(root));
    await run(root, local('a'), local('b'), processes);
  } finally { await rm(root, { recursive: true, force: true }); }
}

function account(local: LocalInventory, driverId: string, accountRef: string,
  authMode: RegisteredAccount['registration']['authMode'] = 'subscription'): RegisteredAccount {
  return { version: 1, accountRef, registration: { driverId, configRef: accountRef,
    execution: local.execution, authMode } };
}

async function coldHolder(local: LocalInventory, sharedRoot: string) {
  const key = inventoryKey([local.execution.deviceId, 'agy', ...await directoryIdentity(sharedRoot)]);
  return readRecord(join(deviceInventoryRoot(local.instanceRoot, local.execution.instanceId), 'agy-cold-start', key, 'holder.json'));
}

it('reserves one slot per launch, shares only compatible hosts and queues only new trees', () =>
  fixture(async (root, a, b) => {
    let available = 1_100;
    let limit = 2;
    const capacity = {
      measure: async () => ({ available: { bytes: available, threads: 100, processes: 100, fileDescriptors: 100 },
        idleTree: usage(400), openRound: usage(120) }),
      hostSessions: () => limit,
    };
    const first = new HostPool(a, capacity);
    const other = new HostPool(b, capacity);
    const request = (id: string, compatibilityVersion = '1', local = a) =>
      ({ tree: tree(id), account: account(local, 'codex', 'original'), compatibilityVersion });
    const [one, replay] = await Promise.all([first.reserve(request('one')), first.reserve(request('one'))]);
    expect(one).toEqual(replay);
    const two = await first.reserve(request('two'));
    expect(two.hostLaunchId).toBe(one.hostLaunchId);
    expect(two.tree).not.toEqual(one.tree); // One official vendor process per tree.
    expect((await other.reserve(request('remote', '1', b))).state).toBe('queued');
    expect((await first.reserve(request('three'))).state).toBe('queued');
    expect(await first.reserve(request('one'))).toEqual(one);
    await expect(first.reserve(request('one', '2'))).rejects.toThrow('allocation differs');

    available = 4_000;
    const three = await first.reserve(request('three'));
    expect(three.state).toBe('reserved');
    expect(three.hostLaunchId).not.toBe(one.hostLaunchId); // Measured host capacity is two.
    const remote = await other.reserve(request('remote', '1', b));
    const incompatible = await first.reserve(request('new-build', '2'));
    expect(new Set([one.hostLaunchId, three.hostLaunchId, remote.hostLaunchId, incompatible.hostLaunchId]).size).toBe(4);
    limit = 1;
    const restarted = new HostPool(a, capacity);
    expect(await restarted.reserve(request('two'))).toEqual(two); // Capacity changes only affect new seats.

    const oldLaunch = tree('stage-1');
    const controlSocket = join(root, 'legacy.sock');
    const legacy = await reserveLaunch(a.instanceRoot, { tree: oldLaunch, execution: a.execution,
      controller: a.execution, bootId: a.bootId, controlSocket }, process.execPath);
    expect(await readInventory(a.instanceRoot)).toEqual([legacy.entry]);
    expect(await reserveLaunch(a.instanceRoot, { tree: oldLaunch, execution: a.execution,
      controller: a.execution, bootId: a.bootId, controlSocket }, process.execPath)).toEqual({ created: false, entry: legacy.entry });
  }));

it('counts incoming moves against the measured limit until confirmed or cancelled', () =>
  fixture(async (_root, local) => {
    const pool = new HostPool(local, { hostSessions: () => 2,
      measure: async () => ({ available: { bytes: 100, processes: 100, fileDescriptors: 100 } }) });
    const request = (id: string) => ({ tree: tree(id), account: account(local, 'claude', 'original'), compatibilityVersion: '1' });
    const a = request('a'), b = request('b');
    const old = (await pool.reserve(a)).hostLaunchId!;
    expect((await pool.reserve(b)).hostLaunchId).toBe(old);
    expect(await pool.markDraining(old)).toBe(true);
    const moving = await pool.reserveMove(a, old);
    expect((await pool.reserve(request('outside'))).hostLaunchId).toBe(moving);
    const second = await pool.reserveMove(b, old);
    expect(second).not.toBe(moving);
    await expect(pool.moveSession(b.tree, old, moving)).rejects.toThrow('changed');
    await pool.moveSession(a.tree, old, moving);
    await pool.moveSession(b.tree, old, second, true);
    expect((await pool.read('b'))?.movingTo).toBeUndefined();
    expect((await pool.read('a'))?.hostLaunchId).toBe(moving);
  }));

it('splits repeatedly overloaded unmeasured replacements and retains an isolated session', () =>
  fixture(async (_root, local) => {
    const pool = new HostPool(local, { hostSessions: () => undefined,
      measure: async () => ({ available: { bytes: 100, processes: 100, fileDescriptors: 100 } }) });
    const request = (id: string, compatibilityVersion = '1') => ({ tree: tree(id),
      account: account(local, 'claude', 'original'), compatibilityVersion });
    const seats = Array.from({ length: 6 }, (_, i) => request('seat-' + i));
    const original = (await pool.reserve(seats[0]!)).hostLaunchId!;
    for (const seat of seats.slice(1)) expect((await pool.reserve(seat)).hostLaunchId).toBe(original);
    async function migrate(from: string, requests: typeof seats) {
      expect(await pool.markDraining(from)).toBe(true);
      const hosts = await Promise.all(requests.map(seat => pool.reserveMove(seat, from)));
      for (const [i, seat] of requests.entries()) await pool.moveSession(seat.tree, from, hosts[i]!);
      return hosts;
    }
    const first = await migrate(original, seats);
    expect(new Set(first).size).toBe(1);
    const split = await migrate(first[0]!, seats);
    const counts = new Set(split);
    expect([...counts].map(id => split.filter(host => host === id).length)).toEqual([3, 3]);
    const extra = (await pool.reserve(request('new'))).hostLaunchId!;
    expect(counts.has(extra)).toBe(false);
    const smaller = await migrate(split[0]!, seats.filter((_, i) => split[i] === split[0]));
    expect(new Set(smaller).size).toBe(3);
    expect(smaller).not.toContain(extra);
    expect(await pool.markDraining(smaller[0]!)).toBe(false);
    expect((await pool.reserve(request('another'))).hostLaunchId).not.toBe(smaller[0]);
    const other = (await pool.reserve(request('other', '2'))).hostLaunchId;
    expect((await pool.reserve(request('other-again', '2'))).hostLaunchId).toBe(other);
  }));

it('uses only matching installed SDK capacity evidence in the existing allocator', () =>
  fixture(async (root, local) => {
    // Synthetic reader evidence, isolated from published release measurements.
    const build = { source: 'realSdk', driverId: 'claude', compatibilityVersion: '1', sdkVersion: '2.0',
      cliVersion: '3.0', authMode: 'subscription', hostBuild: 'fixture', sessionConfiguration: 'model-a' };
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

it('recovers an initializing holder across supervisor processes and only unlocks after verified cache readiness', () =>
  fixture(async (root, a, b, processes) => {
    const official = join(root, 'official');
    const alias = join(root, 'alias');
    await mkdir(official);
    await symlink(official, alias);
    const first = tree('first');
    const second = tree('second');
    const controller = { deviceId: 'company', instanceId: 'owner' };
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
      const request = { kind: 'tree.challenge', tree: first, challenge: 'company', header: { protocolMajor: 1,
        sender: controller, receiver: a.execution, engineLaunchId: 'engine', connectionGeneration: 1, requestId: 'req' } } as const;
      const proof = { binding: { request, proxyHeader: request.header } };
      const input = JSON.stringify({ ...a, official, first, proof, proxy, agent, controlSocket, controller, bootId });
      const module = fileURLToPath(new URL('../../../target/src/cold-start.js', import.meta.url));
      const inventory = fileURLToPath(new URL('../../../target/src/inventory.js', import.meta.url));
      const script = `
        const options = JSON.parse(process.argv[1]);
        const { ColdStarts } = await import(process.argv[2]);
        const { saveEntry } = await import(process.argv[3]);
        const supervisor = { pid: process.pid, startedAtUnixMicros: 8, processGroupId: process.pid, parentPid: 1 };
        const processes = async () => new Map([supervisor, options.proxy, options.agent].map(p => [p.pid, p]));
        const cold = new ColdStarts({ ...options, processes });
        const claim = await cold.claim(options.first, options.official);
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
      const queued = await other.claim(second, alias);
      expect(queued).toMatchObject({ kind: 'queued', holder: { tree: first, phase: 'initialized' } });
      expect(await restarted.claim(first, alias)).toMatchObject({ kind: 'existing', launch: { phase: 'initialized' } });
      await expect(restarted.claim({ ...first, treeGeneration: 2 }, official)).rejects.toThrow('identity differs');

      wrongChallenge = true;
      await expect(restarted.recover(first.launchId, proof)).rejects.toThrow('does not match the challenge');
      wrongChallenge = false;
      processes.set(proxy.pid, { ...proxy, startedAtUnixMicros: proxy.startedAtUnixMicros + 1 });
      await expect(restarted.recover(first.launchId, proof)).rejects.toThrow('Original proxy is offline');
      expect((await other.claim(second, official)).kind).toBe('queued'); // The original agent is still alive.
      processes.set(proxy.pid, proxy);
      expect(await restarted.recover(first.launchId, proof)).toMatchObject({ proxy, agent });
      await expect(restarted.advance(first.launchId, { phase: 'ready', sourceRef: 'cache' }, proof)).rejects.toThrow('milestone');
      await restarted.advance(first.launchId, { phase: 'sessionReady', sourceRef: 'response-2', vendorSessionId: 'session-one' }, proof);
      expect((await other.claim(second, official)).kind).toBe('queued');
      await restarted.advance(first.launchId, { phase: 'ready', sourceRef: 'verified-cache' }, proof);
      expect(await restarted.read(first.launchId)).toMatchObject({ phase: 'ready', evidence: [
        { phase: 'created' }, { phase: 'initialized', sourceRef: 'response-1' },
        { phase: 'sessionReady', sourceRef: 'response-2', vendorSessionId: 'session-one' },
        { phase: 'ready', sourceRef: 'verified-cache' },
      ] });
      expect((await other.claim(second, alias)).kind).toBe('start'); // The first agent remains live.
      expect((await restarted.claim(first, official)).kind).toBe('existing');
      expect(challenges).toBeGreaterThan(4);
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }), 20_000);

it('releases a failed cold start only when the recorded vendor process is gone, even if its PID is reused', () =>
  fixture(async (root, a, b, processes) => {
    const cold = new ColdStarts(a);
    const other = new ColdStarts(b);
    const first = tree('first');
    expect((await cold.claim(first, root)).kind).toBe('start');
    expect((await other.claim(tree('second'), root)).kind).toBe('queued');
    const proxy = ownProcess(203);
    const agent = { ...ownProcess(204), parentPid: proxy.pid };
    processes.set(proxy.pid, proxy);
    processes.set(agent.pid, agent);
    const row = { tree: first, execution: a.execution, controller: a.execution, proxy,
      bootId: a.bootId, controlSocket: join(root, 'unused.sock'), executableDigest: 'digest' };
    await saveEntry(a.instanceRoot, row, true);
    processes.delete(proxy.pid);
    expect((await other.claim(tree('second'), root)).kind).toBe('queued');
    await saveEntry(a.instanceRoot, { ...row, agent }, false);
    expect((await other.claim(tree('second'), root)).kind).toBe('queued');
    processes.set(agent.pid, { ...agent, startedAtUnixMicros: 100 });
    expect((await cold.claim(first, root)).kind).toBe('existing');
    expect((await cold.read(first.launchId))?.phase).toBe('exited');
    expect(await coldHolder(a, root)).toBeUndefined();
    expect((await other.claim(tree('second'), root)).kind).toBe('start');
  }));

it('serializes official configuration aliases across instances and binds a single agy subscription source', () =>
  fixture(async (root, a, b) => {
    const official = join(root, 'official');
    const alias = join(root, 'alias');
    const separate = join(root, 'separate');
    await mkdir(official);
    await mkdir(separate);
    await symlink(official, alias);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = withAccountConfiguration(a, account(a, 'agy', 'a-ref'), official, async () => {
      order.push('a-start');
      entered.resolve();
      await finish.promise;
      order.push('a-finish');
    });
    await entered.promise;
    const second = withAccountConfiguration(b, account(b, 'agy', 'b-ref', 'apiKey'), alias, async () => { order.push('b-start'); });
    try {
      await expect(withAccountConfiguration(b, account(b, 'agy', 'other'), separate, async () => {}))
        .rejects.toThrow('already has an agy subscription source');
      expect(await Promise.race([second.then(() => 'entered'), delay(150, 'waiting')])).toBe('waiting');
      expect(order).toEqual(['a-start']);
    } finally {
      finish.resolve();
      await Promise.all([first, second]);
    }
    expect(order).toEqual(['a-start', 'a-finish', 'b-start']);
  }));

it('uses the registered instance alias for the common device directory and rejects a custom real path', () =>
  fixture(async (root, a, b) => {
    const custom = join(root, 'custom-development');
    await mkdir(custom);
    await mkdir(join(root, 'instances'));
    await symlink(custom, b.instanceRoot);
    const unregistered = { ...b, instanceRoot: custom };
    const capacity = { measure: async () => ({ available: usage(0), idleTree: usage(0), openRound: usage(0) }),
      hostSessions: () => undefined };
    expect(() => new HostPool(unregistered, capacity)).toThrow('INSTANCE_MISMATCH');
    expect(() => new ColdStarts(unregistered)).toThrow('INSTANCE_MISMATCH');
    await expect(withAccountConfiguration(unregistered, account(b, 'codex', 'custom'), root, async () => {}))
      .rejects.toThrow('INSTANCE_MISMATCH');

    expect(deviceInventoryRoot(b.instanceRoot, b.execution.instanceId)).toBe(deviceInventoryRoot(a.instanceRoot, a.execution.instanceId));
    const bPool = new HostPool(b, capacity);
    const queued = await bPool.reserve({ tree: tree('custom'), account: account(b, 'codex', 'custom'), compatibilityVersion: '1' });
    expect(queued.state).toBe('queued');
    expect(await new HostPool(a, capacity).inventory()).toEqual([queued]);
  }));

const execute = promisify(execFile);
const controller = { deviceId: 'company', instanceId: 'owner' };
function startRequest(local: LocalInventory, ref: TreeRef, requestId = ref.launchId): TreeChallenge {
  return { kind: 'tree.challenge', tree: ref, challenge: 'request-' + requestId, header: {
    protocolMajor: 1, sender: controller, receiver: local.execution, engineLaunchId: 'engine', connectionGeneration: 1, requestId,
  } };
}

async function waitFor<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(20);
  }
  throw new Error('Disposable process did not reach the expected state');
}

async function withNativeTrees(root: string, a: LocalInventory, b: LocalInventory,
  run: (a: LocalInventory, b: LocalInventory, fixture: ReturnType<typeof nativeLaunches>) => Promise<void>) {
  const identityTool = join(root, 'bin/process-identity');
  await execute('/usr/bin/xcrun', ['clang', '-std=c17', fileURLToPath(
    new URL('../../../../../packages/process-platform/native/macos/process-identity.c', import.meta.url)),
    '-lproc', '-o', identityTool]);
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
  const stop = async (identity: ProcessIdentity) => {
    if (!processIsLive(await processes(), identity)) return;
    try { process.kill(identity.pid); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    await waitFor(async () => !processIsLive(await processes(), identity) ? true : undefined);
  };
  return {
    launch(local: LocalInventory, ref: TreeRef, earlyExit = false) {
      const request = startRequest(local, ref);
      const round: RoundRef = { attemptId: ref.launchId + '-attempt', roundId: ref.launchId + '-round',
        sessionId: ref.launchId + '-chat', occupancyGeneration: 1, role: { ...controller, companyId: 'office', roleId: 'worker' } };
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
            if (proxy) proxies.set(pid, proxy);
            const ready = await waitFor(() => readySnapshot().catch(error => {
              if (error.code !== 'ENOENT') throw error;
              return undefined;
            }));
            if (ready.agent) agents.set(ready.agent.pid, ready.agent);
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

const room = { bytes: 4_000, threads: 100, processes: 100, fileDescriptors: 100 };
const generousCapacity = {
  measure: async () => ({ available: room, idleTree: usage(400), openRound: usage(120) }),
  hostSessions: () => 2,
};
const hostRequest = (local: LocalInventory, id: string, driver = 'codex') =>
  ({ tree: tree(id), account: account(local, driver, driver + '-ref'), compatibilityVersion: '1' });

it('starts independent Codex trees in a shared host, replays one startup, and accounts for hot, idle and released trees', () =>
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

it.each(['threads', 'processes', 'fileDescriptors'] as const)('queues a new launch when %s headroom is used up', dimension =>
  fixture(async (_root, a) => {
    let available = { ...room, [dimension]: 3 };
    const pool = new HostPool(a, { ...generousCapacity, measure: async () => ({
      available, idleTree: usage(100), openRound: usage(100),
    }) });
    const first = hostRequest(a, 'reserving');
    const second = hostRequest(a, 'waiting');
    expect((await pool.reserve(first)).state).toBe('reserved');
    expect((await pool.reserve(second)).state).toBe('queued');
    available = { ...room, [dimension]: 4 };
    expect((await pool.reserve(second)).state).toBe('reserved');
  }));

it('returns a failed agy startup before inventory publication and serializes remaining official launches across instances', () =>
  fixture((root, a, b) => withNativeTrees(root, a, b, async (local, remote, native) => {
    const officialRoot = join(root, 'official');
    const different = join(root, 'different');
    const alias = join(root, 'alias');
    await mkdir(officialRoot);
    await mkdir(different);
    await symlink(officialRoot, alias);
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

it.each(['start failure', 'recover after restart'] as const)('authenticates an early agent exit before freeing its cold hold during %s', path =>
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
      expect((await pool.cold.claim(one.tree, root)).kind).toBe('start');
      // Model a supervisor stopping before its post-start error handler ran.
      const { startTree } = await import('../../../src/start-tree.js');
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

it('returns an abandoned reservation across instances after a same-boot supervisor restart and keeps an unresolved tree', () =>
  fixture(async (root, a, b, processes) => {
    const module = fileURLToPath(new URL('../../../target/src/host-pool.js', import.meta.url));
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
