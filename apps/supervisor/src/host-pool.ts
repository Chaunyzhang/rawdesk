import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { InstanceAddress, TreeRef } from '@rawdesk/contracts/tree';
import { bindAgySubscription, ColdStarts, directoryIdentity, type LocalInventory, type ReconnectProof, snapshot } from './cold-start.js';
import { deviceInventoryRoot, inventoryKey, publishRecord, readLaunch, readRecord, withInventoryLock } from './inventory.js';
import { reconnectTree } from './reconnect.js';
import { startTree } from './start-tree.js';

export type HostRequest = {
  tree: TreeRef;
  account: RegisteredAccount;
  compatibilityVersion: string;
};

type Resources = {
  bytes: number;
  threads: number;
  processes: number;
  fileDescriptors: number;
};

export type CapacityReading = {
  // Available to new launches after the control reserve and OS pressure.
  // Kernel usage already includes resident idle and hot trees.
  available: Resources;
  // Holder-side sample for this account/configuration, including global MCP
  // and the proxy. The round increment is measured separately from residency.
  idleTree: Resources;
  openRound: Resources;
};

export type HostAllocation = {
  tree: TreeRef;
  execution: InstanceAddress;
  driverId: string;
  compatibilityVersion: string;
  accountRef: string;
  accountVersion: number;
  configRef: string;
  authMode: RegisteredAccount['registration']['authMode'];
  bootId: string;
  state: 'queued' | 'reserved' | 'openingRound' | 'idle' | 'hot' | 'released';
  hostLaunchId?: string;
  idleTree?: Resources;
  openRound?: Resources;
};

const resources = ['bytes', 'threads', 'processes', 'fileDescriptors'] as const;
const active = (entry: HostAllocation) => entry.state !== 'queued' && entry.state !== 'released';

export class HostPool {
  private readonly directory: string;
  private readonly starts = new Map<string, ReturnType<typeof startTree>>();
  readonly cold: ColdStarts;

  constructor(private readonly local: LocalInventory, private readonly capacity: {
    measure(request: HostRequest): Promise<CapacityReading>;
    // Task-34 supplies the measured sessions per host for a compatible build.
    hostSessions(driverId: string, compatibilityVersion: string): number | undefined;
  }) {
    this.directory = join(deviceInventoryRoot(local.instanceRoot), 'host-pool', inventoryKey([local.execution.deviceId]));
    this.cold = new ColdStarts(local);
  }

  private file(execution: InstanceAddress, launchId: string) {
    return join(this.directory, inventoryKey([execution.instanceId, launchId]) + '.json');
  }

  read(launchId: string) {
    return readRecord<HostAllocation>(this.file(this.local.execution, launchId));
  }

  async inventory() {
    const names = await readdir(this.directory).catch(error => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    const entries = await Promise.all(names.filter(name => name.endsWith('.json')).map(name =>
      readRecord<HostAllocation>(join(this.directory, name))));
    return entries.filter(entry => entry !== undefined);
  }

  async reserve(request: HostRequest): Promise<HostAllocation> {
    const { execution, bootId } = this.local;
    const { registration, version: accountVersion, accountRef } = request.account;
    const { authMode, configRef, driverId } = registration;
    const { tree, compatibilityVersion } = request;
    if (!isDeepStrictEqual(execution, registration.execution)) throw new Error('Account belongs to a different execution instance');
    const identity = { tree, execution, driverId, compatibilityVersion, accountRef, accountVersion, configRef, authMode };
    return withInventoryLock(this.directory, async () => {
      const file = this.file(execution, tree.launchId);
      const previous = await this.read(tree.launchId);
      if (previous) {
        const { state, bootId: originalBoot, idleTree: _idle, openRound: _round, hostLaunchId: _host, ...oldIdentity } = previous;
        if (!isDeepStrictEqual(identity, oldIdentity)) throw new Error('Existing host allocation differs');
        if (originalBoot !== bootId && state !== 'released' && state !== 'queued') {
          const released = { ...previous, state: 'released' } as const;
          await publishRecord(file, released);
          return released;
        }
        if (state !== 'queued') return previous;
      }

      const entries = (await this.inventory()).filter(entry => entry.bootId === bootId && active(entry));
      const { available, idleTree, openRound } = await this.capacity.measure(request);
      const pending = entries.filter(entry => entry.state === 'reserved' || entry.state === 'openingRound');
      const fits = resources.every(resource => {
        const reserved = pending.reduce((sum, entry) => sum + entry.openRound![resource] +
          (entry.state === 'reserved' ? entry.idleTree![resource] : 0), 0);
        return available[resource] >= reserved + idleTree[resource] + openRound[resource];
      });
      if (!fits) {
        const queued = { ...identity, bootId, state: 'queued' } as const;
        await publishRecord(file, queued);
        return queued;
      }

      const hostCounts = new Map<string, number>();
      for (const entry of entries) {
        if (isDeepStrictEqual(entry.execution, execution) && entry.driverId === driverId &&
            entry.compatibilityVersion === compatibilityVersion) {
          const id = entry.hostLaunchId!;
          hostCounts.set(id, (hostCounts.get(id) ?? 0) + 1);
        }
      }
      const limit = this.capacity.hostSessions(driverId, compatibilityVersion);
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('Invalid measured host capacity');
      const host = [...hostCounts].find(([, sessions]) => limit === undefined || sessions < limit);
      const allocation = { ...identity, bootId, state: 'reserved', hostLaunchId: host?.[0] ?? randomUUID(), idleTree, openRound } as const;
      await publishRecord(file, allocation);
      return allocation;
    });
  }

  // The assembly uses hostLaunchId to obtain the compatible Task-7 host and
  // binds a distinct session to each allocated tree. Only the vendor tree forks
  // here, including a separate official app-server for each Codex session.
  async start(request: Parameters<typeof startTree>[0], expected: Parameters<typeof startTree>[1],
    host: Omit<Parameters<typeof startTree>[2], 'instanceRoot' | 'versionRoot'>,
    agy?: { officialRoot: string; sharedRoot: string }) {
    const launchId = request.tree.launchId;
    const allocation = await this.read(launchId);
    if (!allocation || !active(allocation) || allocation.bootId !== this.local.bootId ||
        !isDeepStrictEqual(allocation.tree, request.tree) || !isDeepStrictEqual(allocation.execution, expected.receiver) ||
        !isDeepStrictEqual(request.header, expected) || expected.protocolMajor !== 1) {
      throw new Error('Vendor tree has no matching allocation');
    }

    if (allocation.driverId === 'agy') {
      if (!agy) throw new Error('agy requires the official login and effective shared state roots');
      if (allocation.authMode === 'subscription') await bindAgySubscription(this.local, await directoryIdentity(agy.officialRoot));
      const claim = await this.cold.claim(request.tree, agy.sharedRoot);
      if (claim.kind === 'queued') return { allocation, cold: claim };
      if (claim.launch.phase === 'exited') throw new Error('The original cold-start process exited');
    }
    const start = () => startTree(request, expected, { ...host,
      instanceRoot: this.local.instanceRoot, versionRoot: this.local.versionRoot });
    const starting = this.starts.get(launchId);
    // After the original spawn, startTree challenges that inventory entry with
    // this caller's header and returns its own correlated receipt.
    if (starting) {
      await starting;
      return { allocation, identity: await start() };
    }
    const pending = start();
    this.starts.set(launchId, pending);
    try { return { allocation, identity: await pending }; }
    finally { this.starts.delete(launchId); }
  }

  async observe(launchId: string, state: 'openingRound' | 'idle' | 'hot', proof: ReconnectProof) {
    const entry = await readLaunch(this.local.instanceRoot, launchId);
    if (!entry) throw new Error('Unrecorded vendor tree');
    const { execution, bootId } = this.local;
    const verified = await reconnectTree(entry, { execution, bootId, processes: await snapshot(this.local) },
      proof.binding, proof.register);
    if (!verified.agent || (state === 'idle' && verified.activeRound) || (state === 'hot' && !verified.activeRound)) {
      throw new Error('Vendor tree does not match its observed state');
    }
    return withInventoryLock(this.directory, async () => {
      const allocation = await this.read(launchId);
      if (!allocation || !active(allocation) || allocation.bootId !== bootId ||
          !isDeepStrictEqual(allocation.tree, verified.tree)) throw new Error('Vendor tree has no matching allocation');
      const updated = { ...allocation, state };
      await publishRecord(this.file(execution, launchId), updated);
      return updated;
    });
  }

  // The safe-round-boundary owner calls this once the tree's release is confirmed.
  async release(tree: TreeRef) {
    return withInventoryLock(this.directory, async () => {
      const allocation = await this.read(tree.launchId);
      if (!allocation || !isDeepStrictEqual(allocation.tree, tree)) throw new Error('Unknown host allocation');
      const released = { ...allocation, state: 'released' } as const;
      await publishRecord(this.file(allocation.execution, tree.launchId), released);
      return released;
    });
  }
}
