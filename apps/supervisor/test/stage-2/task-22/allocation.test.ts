import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { ProcessIdentity, TreeChallenge } from '@rawdesk/contracts/tree';
import { ColdStarts, withAccountConfiguration, type LocalInventory } from '../../../src/cold-start.js';
import { replyHeader } from '../../../src/control.js';
import { HostPool } from '../../../src/host-pool.js';
import { readInventory, reserveLaunch, saveEntry } from '../../../src/inventory.js';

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
  try { await run(root, local('a'), local('b'), processes); }
  finally { await rm(root, { recursive: true, force: true }); }
}

function account(local: LocalInventory, driverId: string, accountRef: string): RegisteredAccount {
  return { version: 1, accountRef, registration: { driverId, configRef: accountRef,
    execution: local.execution, authMode: 'subscription' } };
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
    expect((await other.claim(tree('second'), root)).kind).toBe('start');
    expect((await cold.read(first.launchId))?.phase).toBe('exited');
    expect((await cold.claim(first, root)).kind).toBe('existing');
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
    const second = withAccountConfiguration(b, account(b, 'agy', 'b-ref'), alias, async () => { order.push('b-start'); });
    try {
      await expect(withAccountConfiguration(b, account(b, 'agy', 'other'), separate, async () => {}))
        .rejects.toThrow('already has an agy subscription source');
      expect(order).toEqual(['a-start']);
    } finally {
      finish.resolve();
      await Promise.all([first, second]);
    }
    expect(order).toEqual(['a-start', 'a-finish', 'b-start']);
  }));
