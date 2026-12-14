import * as hostPlatform from './host-platform.js';
import * as driverDeclarationMod from './driver-declaration.js';
import { SharedTreePeer } from './shared-tree-peer.js';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { InstanceAddress, TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { modelLoginRevision, recordObservedModels } from './agent-inventory.js';
import type { ColdMilestone } from './cold-start.js';
import { holderCapacity } from './host-capacity.js';
import { HostPool, type ReservationBlock, type Resources } from './host-pool.js';
import type { HostPeer, OpenRound } from './host-session.js';
import type { startTree } from './start-tree.js';
import { fault, note } from '@rawdesk/diagnostics/log';

export interface VendorConfig {
  model?: string; officialDefaultModel?: boolean; reasoningEffort?: string; permissionMode?: string; account?: RegisteredAccount; driverVersion: string; executable: string; configDir: string; sharedRoot?: string;
}

export type TransferTree = (replacement: HostPeer, activate: () => Promise<void>) => Promise<void>;
type RecordHost = (pid: number, versionRoot: string) => Promise<() => Promise<void>>;
function sharedProcess(versionRoot: string, hostLaunchId: string, instanceId: string, overLimit: (rss: number) => void, recordHost?: RecordHost) {
  const child = hostPlatform.forkDriverHost(join(versionRoot, 'bin/driver-host.js'), ['--shared-host', hostLaunchId],
    { PATH: process.env.PATH, TMPDIR: tmpdir(), RAWDESK_INSTANCE_ID: instanceId }, versionRoot);
  const registered = recordHost?.(child.pid!, versionRoot).then(async forget => {
    if (child.exitCode !== null || child.signalCode !== null) { await forget(); throw Error('Shared host exited'); }
    child.once('exit', () => { void forget().catch(error => fault(error, { segment: 'shared-host-inventory' })); });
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

// A local allocation transition can free a slot immediately. Other holders and
// external programs are observed by the bounded timer, even if no event arrives.
export class CapacityWaiters {
  private readonly pending = new Set<() => void>();
  private revision = 0;

  get version() { return this.revision; }

  changed() {
    this.revision++;
    for (const ready of this.pending) ready();
  }

  wait(version: number, retry: number) {
    if (this.revision !== version) return Promise.resolve();
    return new Promise<void>(resolve => {
      const ready = () => {
        this.pending.delete(ready);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(ready, Math.min(1000, 100 * 2 ** Math.min(retry, 4)));
      this.pending.add(ready);
    });
  }
}

export function vendorHosts(instanceRoot: string, local: InstanceAddress, recordHost?: RecordHost) {
  const holders = new Map<string, Promise<{ pool: HostPool; capacity: ReturnType<typeof holderCapacity> }>>();
  const children = new Map<string, ReturnType<typeof sharedProcess>>();
  async function holder(versionRoot: string) {
    const boot = await processIdentity.bootId(versionRoot);
    const capacity = holderCapacity(instanceRoot, versionRoot);
    return { capacity, pool: new HostPool({ instanceRoot, versionRoot, execution: local, bootId: boot }, capacity) };
  }
  function capacityFor(versionRoot: string) {
    let existing = holders.get(versionRoot);
    if (!existing) holders.set(versionRoot, existing = holder(versionRoot).catch(error => { holders.delete(versionRoot); throw error; }));
    return existing;
  }
  const transfers = new Map<string, () => void>();
  function startShared(directory: string, id: string, pool: HostPool) {
    const shared = sharedProcess(directory, id, local.instanceId, rss => {
      void pool.markDraining(id).then(drain => {
        if (children.get(id) !== shared || !drain) return;
        note({ kind: 'process', segment: 'driver-host-pressure', callId: id, result: 'waiting-safe-point', readings: { rssBytes: rss } });
        for (const schedule of transfers.values()) schedule();
      }).catch(error => fault(error, { segment: 'driver-host-pressure' }));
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
  const waiters = new CapacityWaiters();
  async function capacityStatus(directory: string) {
    const { pool, capacity } = await capacityFor(directory);
    const [reservations, availableBytes] = await Promise.all([pool.liveReservations(), capacity.availableBytes()]);
    const sizes = reservations.flatMap(entry => entry.state === 'reserved'
      ? [entry.idleTree?.bytes, entry.openRound?.bytes] : [entry.openRound?.bytes]);
    return { availableBytes, queuedLaunchIds: [...queued],
      ...(sizes.every(size => size !== undefined) && { reservedBytes: sizes.reduce((sum, size) => sum + size, 0) }) };
  }
  async function allocate(config: VendorConfig, versionRoot: string, open: Pick<OpenRound, 'tree' | 'permit'>, challenge: TreeChallenge, cancelled: () => boolean) {
    const account = config.account;
    if (!account) return;
    const driverId = account.registration.driverId;
    const capabilities = await driverDeclarationMod.driverDeclaration(versionRoot, driverId);
    if (!capabilities.sharedHost) return;
    if (capabilities.coldStartSerialization && !config.sharedRoot)
      throw Error('Missing ' + driverId + ' shared state root in the holder profile');
    const roots = { officialRoot: config.configDir, ...(config.sharedRoot && { sharedRoot: config.sharedRoot }) };
    const { pool, capacity } = await capacityFor(versionRoot);
    const request = { tree: open.tree, account, compatibilityVersion: config.driverVersion, hostBuildRoot: versionRoot, executable: config.executable,
      sessionConfiguration: JSON.stringify({ model: config.model, officialDefaultModel: config.officialDefaultModel ?? false,
        ...(config.reasoningEffort && { reasoningEffort: config.reasoningEffort }),
        ...(config.permissionMode && { permissionMode: config.permissionMode }) }) };
    async function reserve(resume: boolean, stopped: () => boolean) {
      const launchId = open.tree.launchId;
      let reason: keyof Resources | undefined;
      let retries = 0;
      const start = performance.now();
      const onBlocked = ({ resource, available, reserved, required }: ReservationBlock) => {
        if (reason === resource) return;
        reason = resource;
        note({ kind: 'process', segment: 'host-capacity-wait', callId: launchId, result: resource,
          readings: { available, reserved, required, resume: Number(resume) } });
      };
      try {
        for (;;) {
          const version = waiters.version;
          const entry = await pool.reserve(request, resume, onBlocked);
          if (entry.state !== 'queued' || stopped()) {
            note({ kind: 'process', segment: 'host-capacity-result', callId: launchId, result: entry.state,
              durationMs: performance.now() - start, readings: { retries, resume: Number(resume) } });
            return entry;
          }
          queued.add(launchId);
          await waiters.wait(version, retries++);
          if (stopped()) return entry;
        }
      } finally { queued.delete(launchId); }
    }
    const allocation = await reserve(false, cancelled);
    async function release() {
      const released = await pool.release(open.tree);
      waiters.changed();
      return released;
    }
    if (cancelled()) { await release(); throw Error('Vendor allocation closed'); }
    if (!allocation.hostLaunchId || allocation.state === 'released') throw Error('Vendor allocation closed');
    let id = allocation.hostLaunchId;
    const existing = children.get(id);
    const shared = existing?.child.connected ? existing : startShared(versionRoot, id, pool);
    const peer = new SharedTreePeer(shared.bind(open.tree.launchId));
    peer.once('exit', () => transfers.delete(open.tree.launchId));
    try { await shared.registered; } catch (error) { await release(); throw error; }
    const loginRevision = driverId === 'agy'
      ? await modelLoginRevision(instanceRoot, account.registration.configRef).catch(() => null) : undefined;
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
      if (!capabilities.sharedEngineContinuation || moving || !transfer || !pool.draining.has(id) || !peer.connected) return;
      const previous = id, current = transfer;
      moving = move(previous, current).catch(error => fault(error, { segment: 'original-tree-recycle' })).finally(() => {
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
        let result = await pool.start(call, header, options, roots);
        if (result.cold) {
          queued.add(open.tree.launchId);
          try {
            while (result.cold && !cancelled()) {
              await delay(100);
              if (!cancelled()) result = await pool.start(call, header, options, roots);
            }
          } finally { queued.delete(open.tree.launchId); }
        }
        if (!result.identity) throw Error('Vendor tree closed during cold start');
        identity = result.identity;
        if (capabilities.coldStartSerialization && (await pool.cold.read(open.tree.launchId))?.phase === 'reserved')
          await pool.cold.advance(open.tree.launchId, { phase: 'created' }, proof);
        return identity;
      },
      models: (observed: Parameters<typeof recordObservedModels>[2]) => loginRevision === null ? Promise.resolve() :
        recordObservedModels(instanceRoot, {
          configRef: account.registration.configRef, driverId, executable: config.executable, configDir: config.configDir,
          driverVersion: config.driverVersion }, observed, { loginRevision }),
      async milestone(step: ColdMilestone) { if (capabilities.coldStartSerialization) await pool.cold.advance(open.tree.launchId, step, proof); },
      async sample(phase: 'idle' | 'hot' | 'finished', version?: string) {
        if (phase === 'finished') {
          await pool.observe(open.tree.launchId, 'idle', proof);
          waiters.changed();
          return;
        }
        if (!identity) throw Error('Missing verified tree for resource sample');
        const sample = await capacity.usage(identity).catch(error => { fault(error, { segment: 'vendor-tree-sample', category: 'vendor' }); return undefined; });
        if (phase === 'idle') idle = sample;
        else if (sample && version && idle) await capacity.record(request, version, idle, sample)
          .catch(error => fault(error, { segment: 'vendor-sample-persistence', category: 'disk' }));
        await pool.observe(open.tree.launchId, phase === 'idle' ? 'openingRound' : 'hot', proof);
        waiters.changed();
      },
      release,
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
