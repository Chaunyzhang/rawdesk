import * as driverDeclarationMod from './driver-declaration.js';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { InstanceAddress, ProcessIdentity, TreeRef } from '@rawdesk/contracts/tree';
import { bindSubscription, ColdStarts, directoryIdentity, type LocalInventory, type ReconnectProof, snapshot } from './cold-start.js';
import {
  deviceInventoryRoot, instanceInventoryRoot, inventoryKey, processIsLive, publishRecord, readLaunch, readRecord, withInventoryLock,
} from './inventory.js';
import { reconnectTree } from './reconnect.js';
import type { startTree } from './start-tree.js';
import * as startTreeMod from './start-tree.js';

export type HostRequest = {
  tree: TreeRef;
  account: RegisteredAccount;
  compatibilityVersion: string;
  hostBuildRoot?: string;
  executable?: string;
  sessionConfiguration?: string;
};

export type Resources = {
  bytes: number;
  threads: number;
  processes: number;
  fileDescriptors: number;
};

export type CapacityReading = {
  // Available to new launches after the control reserve and OS pressure.
  // Kernel usage already includes resident idle and hot trees.
  available: Pick<Resources, 'bytes'> & Partial<Omit<Resources, 'bytes'>>;
  // Holder-side sample for this account/configuration, including global MCP
  // and the proxy. The round increment is measured separately from residency.
  idleTree?: Resources;
  openRound?: Resources;
};

export type MeasuredHostCapacity = number | { sessions: number; cohort: string } | undefined;

export type HostAllocation = {
  capacityCohort?: string;
  movingTo?: string;
  tree: TreeRef;
  execution: InstanceAddress;
  driverId: string;
  compatibilityVersion: string;
  hostBuildRoot?: string;
  accountRef: string;
  accountVersion: number;
  configRef: string;
  authMode: RegisteredAccount['registration']['authMode'];
  bootId: string;
  supervisor?: ProcessIdentity;
  state: 'queued' | 'reserved' | 'openingRound' | 'idle' | 'hot' | 'released';
  hostLaunchId?: string;
  idleTree?: Resources;
  openRound?: Resources;
};

const resources = ['bytes', 'threads', 'processes', 'fileDescriptors'] as const;
const active = (entry: HostAllocation) => entry.state !== 'queued' && entry.state !== 'released';

export type ReservationBlock = { resource: keyof Resources; available: number; required: number; reserved: number };

export function reservationBlocker({ available, idleTree, openRound }: CapacityReading,
  entries: readonly Pick<HostAllocation, 'state' | 'openRound' | 'idleTree'>[], resume: boolean) {
  const pending = entries.filter(entry => entry.state === 'reserved' || entry.state === 'openingRound');
  for (const resource of resources) {
    const reserved = pending.reduce((sum, entry) => sum + (entry.openRound?.[resource] ?? 0) +
      (entry.state === 'reserved' ? (entry.idleTree?.[resource] ?? 0) : 0), 0);
    const room = available[resource];
    const required = (resume ? 0 : idleTree?.[resource] ?? 0) + (openRound?.[resource] ?? 0);
    if (room !== undefined && (room <= 0 || room < reserved + required))
      return { resource, available: room, required, reserved };
  }
  return undefined;
}

export function fitsHostReservation(...args: Parameters<typeof reservationBlocker>) {
  return !reservationBlocker(...args);
}

export class HostPool {
  private readonly directory: string;
  private readonly starts = new Map<string, Promise<unknown>>();
  readonly draining = new Set<string>();
  // Only replacements allocated without a matching capacity measurement participate.
  private readonly unmeasuredReplacements = new Map<string, string>();
  private readonly observedLimits = new Map<string, number>();
  readonly cold: ColdStarts;

  constructor(private readonly local: LocalInventory, private readonly capacity: {
    measure(request: HostRequest): Promise<CapacityReading>;
    // Task-34 supplies the measured sessions per host for a compatible build.
    hostSessions(driverId: string, compatibilityVersion: string, request: HostRequest): MeasuredHostCapacity | Promise<MeasuredHostCapacity>;
  }) {
    this.directory = join(deviceInventoryRoot(local.instanceRoot, local.execution.instanceId),
      'host-pool', inventoryKey([local.execution.deviceId]));
    this.cold = new ColdStarts(local);
  }

  private lock<T>(run: () => Promise<T>) {
    return withInventoryLock(this.directory, run,
      this.local.testInProcessLock ? { versionRoot: this.local.versionRoot, inProcess: true } : this.local.versionRoot);
  }

  private publish(file: string, entry: HostAllocation) {
    return publishRecord(file, entry, false, Boolean(this.local.testInProcessLock));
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

  async liveReservations() {
    const candidates = (await this.inventory()).filter(entry => entry.bootId === this.local.bootId &&
      isDeepStrictEqual(entry.execution, this.local.execution) && (entry.state === 'openingRound' || entry.state === 'reserved'));
    return candidates.length ? (await this.reconcile(candidates, false)).entries : [];
  }

  private async reconcile(entries: HostAllocation[], release: boolean) {
    const origins = await Promise.all(entries.filter(active).map(async allocation => {
      const root = instanceInventoryRoot(this.local.instanceRoot, this.local.execution, allocation.execution);
      const entry = await readLaunch(root, allocation.tree.launchId);
      return { allocation, entry, root };
    }));
    // Only use absence to retire identities read before this kernel sample.
    const processes = await snapshot(this.local);
    const remaining: HostAllocation[] = [];
    for (const { allocation, entry, root } of origins) {
      if (entry && (!isDeepStrictEqual(entry.tree, allocation.tree) ||
          !isDeepStrictEqual(entry.execution, allocation.execution) || entry.bootId !== allocation.bootId)) {
        throw new Error('Host allocation inventory identity differs');
      }
      const exited = entry?.proxy && entry.agent &&
        !processIsLive(processes, entry.proxy) && !processIsLive(processes, entry.agent);
      const abandoned = !entry && allocation.supervisor && !processIsLive(processes, allocation.supervisor) &&
        !await readLaunch(root, allocation.tree.launchId);
      if (allocation.bootId !== this.local.bootId || exited || abandoned) {
        if (release) await this.publish(this.file(allocation.execution, allocation.tree.launchId), { ...allocation, state: 'released' });
      } else {
        remaining.push(allocation);
      }
    }
    return { entries: remaining, supervisor: processes.get(process.pid) };
  }

  private buildKey(request: HostRequest) {
    return JSON.stringify([request.account.registration.driverId, request.compatibilityVersion, request.hostBuildRoot]);
  }

  async markDraining(id: string) {
    if (this.draining.has(id)) return false;
    const build = this.unmeasuredReplacements.get(id);
    if (build === undefined) {
      this.draining.add(id);
      return true;
    }
    return this.lock(async () => {
      // Include incoming reservations under the same lock as reserveMove.
      const entries = await this.inventory();
      if (this.draining.has(id) || this.unmeasuredReplacements.get(id) !== build) return false;
      const slots = entries.filter(entry => active(entry) && isDeepStrictEqual(entry.execution, this.local.execution) &&
        (entry.hostLaunchId === id || entry.movingTo === id)).length;
      if (!slots) return false;
      const limit = Math.max(1, Math.floor(slots / 2));
      this.observedLimits.set(build, Math.min(this.observedLimits.get(build) ?? Infinity, limit));
      // Moving an already isolated session again cannot split the load.
      if (slots === 1) return false;
      this.draining.add(id);
      return true;
    });
  }

  forgetHost(id: string) {
    this.draining.delete(id);
    this.unmeasuredReplacements.delete(id);
  }

  private selectHost(entries: HostAllocation[], request: HostRequest, measured: MeasuredHostCapacity, cohort?: string, exclude?: string) {
    const limit = typeof measured === 'object' ? measured.sessions : measured ?? this.observedLimits.get(this.buildKey(request));
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw Error('Invalid measured host capacity');
    const counts = new Map<string, number>();
    for (const entry of entries) {
      if (!active(entry) || !isDeepStrictEqual(entry.execution, this.local.execution) ||
          entry.driverId !== request.account.registration.driverId || entry.compatibilityVersion !== request.compatibilityVersion ||
          entry.hostBuildRoot !== request.hostBuildRoot || entry.capacityCohort !== cohort) continue;
      for (const id of [entry.hostLaunchId, entry.movingTo]) {
        if (id && id !== exclude && !this.draining.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    return [...counts].find(([, count]) => limit === undefined || count < limit)?.[0] ?? randomUUID();
  }

  async reserve(request: HostRequest, resume = false, onBlocked?: (block: ReservationBlock) => void): Promise<HostAllocation> {
    const { execution, bootId } = this.local;
    const { registration, version: accountVersion, accountRef } = request.account;
    const { authMode, configRef, driverId } = registration;
    const { tree, compatibilityVersion } = request;
    if (!isDeepStrictEqual(execution, registration.execution)) throw new Error('Account belongs to a different execution instance');
    const identity = { tree, execution, driverId, compatibilityVersion, ...(request.hostBuildRoot && { hostBuildRoot: request.hostBuildRoot }), accountRef, accountVersion, configRef, authMode };
    const measured = await this.capacity.hostSessions(driverId, compatibilityVersion, request);
    return this.lock(async () => {
      const file = this.file(execution, tree.launchId);
      const { entries, supervisor } = await this.reconcile(await this.inventory(), true);
      const previous = await this.read(tree.launchId);
      if (previous) {
        const { state, bootId: _boot, supervisor: _supervisor, idleTree: _idle, openRound: _round,
          hostLaunchId: _host, movingTo: _move, capacityCohort: _cohort, ...oldIdentity } = previous;
        // An existing pre-build-cohort allocation can reattach only to its own tree.
        if (!oldIdentity.hostBuildRoot && request.hostBuildRoot) delete (identity as Partial<typeof identity>).hostBuildRoot;
        if (!isDeepStrictEqual(identity, oldIdentity)) throw new Error('Existing host allocation differs');
        if (state !== 'queued' && !(resume && state === 'idle')) return previous;
      }

      const reading = await this.capacity.measure(request);
      const { idleTree, openRound } = reading;
      const block = reservationBlocker(reading, entries, resume);
      if (block) onBlocked?.(block);
      const fits = !block;
      if (resume && previous && active(previous)) {
        if (!fits) return { ...previous, state: 'queued' };
        const opening = { ...previous, ...(openRound && { openRound }), state: 'openingRound' } as const;
        await this.publish(file, opening);
        return opening;
      }
      if (!fits) {
        // Polling must recheck capacity, but an identical queued reservation is already durable.
        const queued = { ...identity, bootId, state: 'queued' } as const;
        if (previous && isDeepStrictEqual(previous, queued)) return previous;
        await this.publish(file, queued);
        return queued;
      }

      const cohort = typeof measured === 'object' ? measured.cohort : undefined;
      const hostLaunchId = this.selectHost(entries, request, measured, cohort);
      if (!supervisor) throw new Error('Cannot establish supervisor process identity');
      const allocation = { ...identity, bootId, supervisor, state: 'reserved', ...(cohort && { capacityCohort: cohort }), hostLaunchId,
        ...(idleTree && { idleTree }), ...(openRound && { openRound }) } as const;
      await this.publish(file, allocation);
      return allocation;
    });
  }

  // The assembly uses hostLaunchId to obtain the compatible Task-7 host and
  // binds a distinct session to each allocated tree. Only the vendor tree forks
  // here, including a separate official app-server for each Codex session.
  async start(request: Parameters<typeof startTree>[0], expected: Parameters<typeof startTree>[1],
    host: Omit<Parameters<typeof startTree>[2], 'instanceRoot' | 'versionRoot'>,
    roots?: { officialRoot: string; sharedRoot?: string }) {
    const id = request.tree.launchId;
    const previous = this.starts.get(id);
    // Serialize setup and cleanup as well as spawn. Each caller still gets the
    // challenge receipt correlated to its own header from startTree.
    const pending = (previous?.catch(() => {}) ?? Promise.resolve()).then(() => this.startAllocated(request, expected, host, roots));
    this.starts.set(id, pending);
    try { return await pending; }
    finally { if (this.starts.get(id) === pending) this.starts.delete(id); }
  }

  private async startAllocated(request: Parameters<typeof startTree>[0], expected: Parameters<typeof startTree>[1],
    host: Omit<Parameters<typeof startTree>[2], 'instanceRoot' | 'versionRoot'>,
    roots?: { officialRoot: string; sharedRoot?: string }) {
    const launchId = request.tree.launchId;
    const allocation = await this.read(launchId);
    if (!allocation || !active(allocation) || allocation.bootId !== this.local.bootId ||
        !isDeepStrictEqual(allocation.tree, request.tree) || !isDeepStrictEqual(allocation.execution, expected.receiver) ||
        !isDeepStrictEqual(request.header, expected) || expected.protocolMajor !== 1) {
      throw new Error('Vendor tree has no matching allocation');
    }
    if (!await readLaunch(this.local.instanceRoot, launchId) &&
        (allocation.supervisor?.pid !== process.pid || !processIsLive(await snapshot(this.local), allocation.supervisor))) {
      throw new Error('Unstarted allocation belongs to another supervisor');
    }

    let claimedCold = false;
    try {
      const policy = await driverDeclarationMod.driverDeclaration(allocation.hostBuildRoot ?? this.local.versionRoot, allocation.driverId);
      if (policy.singleDeviceSubscription && allocation.authMode === 'subscription') {
        if (!roots) throw Error('Missing official login root for ' + allocation.driverId);
        await bindSubscription(this.local, allocation.driverId, await directoryIdentity(roots.officialRoot));
      }
      if (policy.coldStartSerialization) {
        if (!roots?.sharedRoot) throw Error('Missing shared state root for ' + allocation.driverId);
        const claim = await this.cold.claim(request.tree, roots.sharedRoot, allocation.driverId);
        if (claim.kind === 'queued') return { allocation, cold: claim };
        if (claim.launch.phase === 'exited') throw new Error('The original cold-start process exited');
        claimedCold = true;
      }
      const identity = await startTreeMod.startTree(request, expected, { ...host,
        instanceRoot: this.local.instanceRoot, versionRoot: this.local.versionRoot });
      return { allocation, identity };
    } catch (error) {
      try {
        if (claimedCold) await this.cold.failedStart(launchId, host.proxyHeader);
      } finally {
        await this.returnUnstarted(allocation);
      }
      throw error;
    }
  }

  private async returnUnstarted(allocation: HostAllocation) {
    await this.lock(async () => {
      const launchId = allocation.tree.launchId;
      const current = await this.read(launchId);
      if (current?.state !== 'reserved' || !isDeepStrictEqual(current, allocation) ||
          await readLaunch(this.local.instanceRoot, launchId)) return;
      const { hostLaunchId: _host, idleTree: _idle, openRound: _round, supervisor: _supervisor, ...unstarted } = current;
      await this.publish(this.file(allocation.execution, launchId), { ...unstarted, state: 'queued' });
    });
  }

  async observe(launchId: string, state: 'openingRound' | 'idle' | 'hot', proof: ReconnectProof) {
    const entry = await readLaunch(this.local.instanceRoot, launchId);
    if (!entry) throw new Error('Unrecorded vendor tree');
    const { execution, bootId } = this.local;
    const verified = await reconnectTree(entry, { execution, bootId, processes: await snapshot(this.local) },
      proof.binding, proof.register);
    // activeRound on the proxy can still name the last verified round after
    // its terminal report. The trusted caller supplies the lifecycle state.
    if (!verified.agent || (state === 'hot' && !verified.activeRound)) {
      throw new Error('Vendor tree does not match its observed state');
    }
    return this.lock(async () => {
      const allocation = await this.read(launchId);
      if (!allocation || !active(allocation) || allocation.bootId !== bootId ||
          !isDeepStrictEqual(allocation.tree, verified.tree)) throw new Error('Vendor tree has no matching allocation');
      const updated = { ...allocation, state };
      await this.publish(this.file(execution, launchId), updated);
      return updated;
    });
  }

  async reserveMove(request: HostRequest, previous: string) {
    const measured = await this.capacity.hostSessions(request.account.registration.driverId, request.compatibilityVersion, request);
    return this.lock(async () => {
      const entry = await this.read(request.tree.launchId);
      if (!entry || !active(entry) || entry.hostLaunchId !== previous || !isDeepStrictEqual(entry.tree, request.tree))
        throw Error('Host allocation changed before recycle');
      // A running CLI can outlive an in-place replacement of its executable.
      // Only pack trees together when the measurement still names this cohort.
      const cohort = typeof measured === 'object' ? measured.cohort : undefined;
      const replacement = entry.movingTo ?? (entry.capacityCohort === cohort
        ? this.selectHost(await this.inventory(), request, measured, cohort, previous) : randomUUID());
      await this.publish(this.file(entry.execution, entry.tree.launchId), { ...entry, movingTo: replacement });
      if (measured === undefined && entry.capacityCohort === undefined) this.unmeasuredReplacements.set(replacement, this.buildKey(request));
      return replacement;
    });
  }

  async moveSession(tree: TreeRef, previous: string, replacement: string, cancel = false) {
    await this.lock(async () => {
      const entry = await this.read(tree.launchId);
      if (!entry || !active(entry) || entry.hostLaunchId !== previous || entry.movingTo !== replacement || !isDeepStrictEqual(entry.tree, tree)) {
        if (cancel) return;
        throw Error('Host allocation changed during recycle');
      }
      const { movingTo: _move, ...rest } = entry;
      await this.publish(this.file(entry.execution, tree.launchId), { ...rest, hostLaunchId: cancel ? previous : replacement });
    });
  }

  async release(tree: TreeRef) {
    return this.lock(async () => {
      const allocation = await this.read(tree.launchId);
      if (!allocation || !isDeepStrictEqual(allocation.tree, tree)) throw new Error('Unknown host allocation');
      const { movingTo: _move, ...rest } = allocation;
      const released = { ...rest, state: 'released' } as const;
      await this.publish(this.file(allocation.execution, tree.launchId), released);
      return released;
    });
  }
}
