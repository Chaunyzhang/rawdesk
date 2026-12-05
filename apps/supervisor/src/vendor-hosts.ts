import { SharedTreePeer } from './shared-tree-peer.js';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { InstanceAddress, TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import type { ColdMilestone } from './cold-start.js';
import { holderCapacity } from './host-capacity.js';
import { HostPool, type Resources } from './host-pool.js';
import type { HostPeer, OpenRound } from './host-session.js';
import type { startTree } from './start-tree.js';

export interface VendorConfig {
  model?: string; officialDefaultModel?: boolean; account?: RegisteredAccount; driverVersion: string; executable: string; configDir: string; sharedRoot?: string;
}

export type TransferTree = (replacement: HostPeer, activate: () => Promise<void>) => Promise<void>;
type RecordHost = (pid: number, versionRoot: string) => Promise<() => Promise<void>>;
function sharedProcess(versionRoot: string, hostLaunchId: string, instanceId: string, overLimit: (rss: number) => void, recordHost?: RecordHost) {
  const child = fork(join(versionRoot, 'bin/driver-host.js'), ['--shared-host', hostLaunchId], {
    cwd: versionRoot, detached: true, execArgv: [], env: { PATH: process.env.PATH, TMPDIR: tmpdir(), RAWDESK_INSTANCE_ID: instanceId },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const registered = recordHost?.(child.pid!, versionRoot).then(async forget => {
    if (child.exitCode !== null || child.signalCode !== null) { await forget(); throw Error('Shared host exited'); }
    child.once('exit', () => { void forget().catch(error => console.error('Shared host inventory', error)); });
  }).catch(async error => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    throw error;
  });
  const sessions = new Map<string, TreePeer>();
  function closed(id: string) {
    const peer = sessions.get(id);
    if (!peer) return;
    sessions.delete(id);
    peer.emit('exit');
    if (!sessions.size && child.connected) child.disconnect();
  }
  child.on('message', (packet: { treeId: string; closed?: boolean; message: object; hostLaunchId?: string; rssBytes?: number }) => {
    if (packet.hostLaunchId === hostLaunchId && packet.rssBytes && packet.rssBytes > 512 * 1024 ** 2) {
      overLimit(packet.rssBytes); return;
    }
    if (packet.closed) closed(packet.treeId);
    else sessions.get(packet.treeId)?.emit('message', packet.message);
  });
  child.once('disconnect', () => { for (const peer of sessions.values()) peer.emit('disconnect'); });
  child.on('exit', () => { for (const key of sessions.keys()) closed(key); });
  child.on('error', () => { for (const key of sessions.keys()) closed(key); });
  class TreePeer extends EventEmitter implements HostPeer {
    get pid() { return child.pid; }
    get connected() { return child.connected && sessions.get(this.id) === this; }
    constructor(readonly id: string) { super(); }
    send(message: object, done?: (error: Error | null) => void) { return child.send({ treeId: this.id, message }, done); }
    disconnect() {
      if (!this.connected) return;
      sessions.delete(this.id);
      this.emit('disconnect');
      if (!sessions.size && child.connected) child.disconnect();
    }
    unref() { child.unref(); }
    kill() { if (!this.connected) return false; this.send({ method: 'releaseSession' }); return true; }
  }
  return { child, registered, bind(id: string) { const peer = new TreePeer(id); sessions.set(id, peer); return peer; } };
}

export function vendorHosts(instanceRoot: string, local: InstanceAddress, recordHost?: RecordHost) {
  const holders = new Map<string, Promise<{ bootId: string; pool: HostPool; capacity: ReturnType<typeof holderCapacity> }>>();
  const children = new Map<string, ReturnType<typeof sharedProcess>>();
  async function holder(versionRoot: string) {
    const boot = await promisify(execFile)('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']);
    const capacity = holderCapacity(instanceRoot, versionRoot);
    const bootId = boot.stdout.trim();
    return { capacity, bootId, pool: new HostPool({ instanceRoot, versionRoot, execution: local, bootId }, capacity) };
  }
  function capacityFor(versionRoot: string) {
    let existing = holders.get(versionRoot);
    if (!existing) holders.set(versionRoot, existing = holder(versionRoot).catch(error => { holders.delete(versionRoot); throw error; }));
    return existing;
  }
  const transfers = new Map<string, () => void>();
  const recoverable = new Map<string, Promise<{ sharedSessionRecovery?: boolean; sharedEngineContinuation?: boolean }>>();
  function sharedCapabilities(directory: string) {
    let probe = recoverable.get(directory);
    if (!probe) {
      probe = promisify(execFile)(process.execPath, [join(directory, 'bin/driver-host.js'), '--session-version', 'claude'],
        { env: {}, timeout: 5000 }).then(({ stdout }) => JSON.parse(stdout)).catch(() => ({}));
      recoverable.set(directory, probe);
    }
    return probe;
  }
  function startShared(directory: string, id: string, pool: HostPool) {
    const shared = sharedProcess(directory, id, local.instanceId, rss => {
      void pool.markDraining(id).then(drain => {
        if (children.get(id) !== shared || !drain) return;
        console.warn('Driver host waiting for safe points', id, rss);
        for (const schedule of transfers.values()) schedule();
      }).catch(error => console.error('Driver host pressure observation', error));
    }, recordHost);
    children.set(id, shared);
    shared.child.once('exit', () => {
      if (children.get(id) !== shared) return;
      children.delete(id);
      pool.forgetHost(id);
    });
    return shared;
  }
  const queued = new Set<string>();
  async function capacityStatus(directory: string) {
    const { pool, capacity, bootId } = await capacityFor(directory);
    const reservations = (await pool.inventory()).filter(entry => entry.bootId === bootId &&
      isDeepStrictEqual(entry.execution, local) && (entry.state === 'openingRound' || entry.state === 'reserved'));
    const sizes = reservations.flatMap(entry => entry.state === 'reserved'
      ? [entry.idleTree?.bytes, entry.openRound?.bytes] : [entry.openRound?.bytes]);
    return { availableBytes: capacity.availableBytes(), queuedLaunchIds: [...queued],
      ...(sizes.every(size => size !== undefined) && { reservedBytes: sizes.reduce((sum, size) => sum + size, 0) }) };
  }
  async function allocate(config: VendorConfig, versionRoot: string, open: Pick<OpenRound, 'tree' | 'permit'>, challenge: TreeChallenge, cancelled: () => boolean) {
    const account = config.account;
    if (!account || !['claude', 'codex', 'agy'].includes(account.registration.driverId)) return;
    // An app-data-dir alone does not identify agy's shared initialization cache.
    if (account.registration.driverId === 'agy' && !config.sharedRoot) throw Error('Missing agy shared state root in the holder profile');
    const capabilities = account.registration.driverId === 'claude' ? await sharedCapabilities(versionRoot) : undefined;
    if (capabilities && !capabilities.sharedSessionRecovery) return;
    const agy = account.registration.driverId === 'agy' ? { officialRoot: config.configDir, sharedRoot: config.sharedRoot! } : undefined;
    const { pool, capacity } = await capacityFor(versionRoot);
    const request = { tree: open.tree, account, compatibilityVersion: config.driverVersion, hostBuildRoot: versionRoot, executable: config.executable,
      sessionConfiguration: JSON.stringify({ model: config.model, officialDefaultModel: config.officialDefaultModel ?? false }) };
    async function reserve(resume: boolean, stopped: () => boolean) {
      const launchId = open.tree.launchId;
      try {
        let entry = await pool.reserve(request, resume);
        while (entry.state === 'queued' && !stopped()) {
          queued.add(launchId);
          await delay(100);
          if (!stopped()) entry = await pool.reserve(request, resume);
        }
        return entry;
      } finally { queued.delete(launchId); }
    }
    const allocation = await reserve(false, cancelled);
    if (cancelled()) { await pool.release(open.tree); throw Error('Vendor allocation closed'); }
    if (!allocation.hostLaunchId || allocation.state === 'released') throw Error('Vendor allocation closed');
    let id = allocation.hostLaunchId;
    const existing = children.get(id);
    const shared = existing?.child.connected ? existing : startShared(versionRoot, id, pool);
    const peer = new SharedTreePeer(shared.bind(open.tree.launchId));
    peer.once('exit', () => transfers.delete(open.tree.launchId));
    try { await shared.registered; } catch (error) { await pool.release(open.tree); throw error; }
    let identity: TreeIdentityReport | undefined, idle: Resources | undefined;
    const proof = { binding: { request: challenge, expectedRound: open.permit.binding.round, proxyHeader: challenge.header } };
    let moving: Promise<void> | undefined;
    let transfer: TransferTree | undefined;
    async function move(previous: string, migrate: TransferTree) {
      const replacement = await pool.reserveMove(request, previous);
      let target: HostPeer | undefined;
      try {
        const existing = children.get(replacement);
        const next = existing?.child.connected ? existing : startShared(versionRoot, replacement, pool);
        target = next.bind(open.tree.launchId);
        await next.registered;
        const carrier = target;
        await migrate(carrier, async () => {
          await pool.moveSession(request.tree, previous, replacement);
          peer.move(carrier);
          id = replacement;
        });
      } catch (error) {
        if (id === previous) {
          target?.kill?.('SIGTERM');
          await pool.moveSession(request.tree, previous, replacement, true);
        }
        throw error;
      }
    }
    function schedule() {
      if (!capabilities?.sharedEngineContinuation || moving || !transfer || !pool.draining.has(id) || !peer.connected) return;
      const previous = id, current = transfer;
      moving = move(previous, current).catch(error => console.error('Original tree recycle', error)).finally(() => {
        moving = undefined;
        if (previous !== id || transfer !== current) schedule();
      });
    }
    return { peer, get hostLaunchId() { return id; },
      async beforeOpen() {
        // A hot open replaces the round socket. Let a transfer already using it finish.
        transfer = undefined;
        await moving;
      },
      onRecycle(callback: TransferTree) {
        transfer = callback;
        transfers.set(open.tree.launchId, schedule);
        schedule();
      },
      async resume(next: Pick<OpenRound, 'permit'>, nextChallenge: TreeChallenge, stopped: () => boolean) {
        const entry = await reserve(true, stopped);
        if (stopped() || entry.state === 'released') throw Error('Vendor session closed before resume');
        proof.binding = { request: nextChallenge, expectedRound: next.permit.binding.round, proxyHeader: challenge.header };
      },
      async start(call: TreeChallenge, header: TreeChallenge['header'], options: Parameters<typeof startTree>[2]) {
        let result = await pool.start(call, header, options, agy);
        if (result.cold) {
          queued.add(open.tree.launchId);
          try {
            while (result.cold && !cancelled()) {
              await delay(100);
              if (!cancelled()) result = await pool.start(call, header, options, agy);
            }
          } finally { queued.delete(open.tree.launchId); }
        }
        if (!result.identity) throw Error('Vendor tree closed during cold start');
        identity = result.identity;
        if (agy && (await pool.cold.read(open.tree.launchId))?.phase === 'reserved')
          await pool.cold.advance(open.tree.launchId, { phase: 'created' }, proof);
        return identity;
      },
      async milestone(step: ColdMilestone) { if (agy) await pool.cold.advance(open.tree.launchId, step, proof); },
      async sample(phase: 'idle' | 'hot' | 'finished', version?: string) {
        if (phase === 'finished') { await pool.observe(open.tree.launchId, 'idle', proof); return; }
        if (!identity) throw Error('Missing verified tree for resource sample');
        const sample = await capacity.usage(identity).catch(error => { console.error('Vendor tree sample', String(error)); return undefined; });
        if (phase === 'idle') idle = sample;
        else if (sample && version && idle) await capacity.record(request, version, idle, sample)
          .catch(error => console.error('Vendor sample persistence', String(error)));
        await pool.observe(open.tree.launchId, phase === 'idle' ? 'openingRound' : 'hot', proof);
      },
      release: () => pool.release(open.tree),
    };
  }
  function detach() {
    for (const { child } of children.values()) {
      if (child.connected) child.disconnect();
      child.unref();
    }
  }
  return Object.assign(allocate, { capacityFor, capacityStatus, detach });
}

export type VendorAllocation = NonNullable<Awaited<ReturnType<ReturnType<typeof vendorHosts>>>>;
