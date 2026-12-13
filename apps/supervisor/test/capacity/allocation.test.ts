import { mkdir, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ColdStarts, withAccountConfiguration } from '../../src/cold-start.js';
import { HostPool } from '../../src/host-pool.js';
import { deviceInventoryRoot, inventoryKey, readInventory, reserveLaunch, saveEntry } from '../../src/inventory.js';
import { tree, usage, ownProcess, fixture, account, coldHolder, room, generousCapacity, hostRequest } from './allocation-fixture.js';

const unitFixture = (run: Parameters<typeof fixture>[0]) => fixture(run, { testInProcessLock: true });

it('reserves one slot per launch, shares only compatible hosts and queues only new trees', () =>
  unitFixture(async (root, a, b) => {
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
    const record = join(deviceInventoryRoot(a.instanceRoot, a.execution.instanceId), 'host-pool',
      inventoryKey([a.execution.deviceId]), inventoryKey([a.execution.instanceId, 'three']) + '.json');
    const before = await stat(record, { bigint: true });
    expect((await first.reserve(request('three'))).state).toBe('queued');
    expect((await stat(record, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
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
  unitFixture(async (_root, local) => {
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
  unitFixture(async (_root, local) => {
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

it('releases a failed cold start only when the recorded vendor process is gone, even if its PID is reused', () =>
  unitFixture(async (root, a, b, processes) => {
    const cold = new ColdStarts(a);
    const other = new ColdStarts(b);
    const first = tree('first');
    expect((await cold.claim(first, root, 'agy')).kind).toBe('start');
    expect((await other.claim(tree('second'), root, 'agy')).kind).toBe('queued');
    const proxy = ownProcess(203);
    const agent = { ...ownProcess(204), parentPid: proxy.pid };
    processes.set(proxy.pid, proxy);
    processes.set(agent.pid, agent);
    const row = { tree: first, execution: a.execution, controller: a.execution, proxy,
      bootId: a.bootId, controlSocket: join(root, 'unused.sock'), executableDigest: 'digest' };
    await saveEntry(a.instanceRoot, row, true);
    processes.delete(proxy.pid);
    expect((await other.claim(tree('second'), root, 'agy')).kind).toBe('queued');
    await saveEntry(a.instanceRoot, { ...row, agent }, false);
    expect((await other.claim(tree('second'), root, 'agy')).kind).toBe('queued');
    processes.set(agent.pid, { ...agent, startedAtUnixMicros: 100 });
    expect((await cold.claim(first, root, 'agy')).kind).toBe('existing');
    expect((await cold.read(first.launchId))?.phase).toBe('exited');
    expect(await coldHolder(a, root)).toBeUndefined();
    expect((await other.claim(tree('second'), root, 'agy')).kind).toBe('start');
  }));

it('serializes official configuration aliases across instances and binds a single agy subscription source', () =>
  unitFixture(async (root, a, b) => {
    const official = join(root, 'official');
    const alias = join(root, 'alias');
    const separate = join(root, 'separate');
    await mkdir(official);
    await mkdir(separate);
    await symlink(official, alias, process.platform === 'win32' ? 'junction' : 'dir');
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
      await withAccountConfiguration(b, account(b, 'codex', 'unrelated'), separate, async () => {});
      expect(order).toEqual(['a-start']);
    } finally {
      finish.resolve();
      await Promise.all([first, second]);
    }
    expect(order).toEqual(['a-start', 'a-finish', 'b-start']);
  }));

it('uses the registered instance alias for the common device directory and rejects a custom real path', () =>
  unitFixture(async (root, a, b) => {
    const custom = join(root, 'custom-development');
    await mkdir(custom);
    await mkdir(join(root, 'instances'));
    await symlink(custom, b.instanceRoot, process.platform === 'win32' ? 'junction' : 'dir');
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

it.each(['threads', 'processes', 'fileDescriptors'] as const)('queues a new launch when %s headroom is used up', dimension =>
  unitFixture(async (_root, a) => {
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

it('leaves testInProcessLock unset by default in allocation fixture so slices exercise kernel locks', () =>
  fixture(async (_root, a, b) => {
    expect(a.testInProcessLock).toBeUndefined();
    expect(b.testInProcessLock).toBeUndefined();
  }));
