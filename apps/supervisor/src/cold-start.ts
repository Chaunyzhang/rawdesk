import { driverDeclaration } from './driver-declaration.js';
import { randomUUID } from 'node:crypto';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { realpath, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { FrameHeader, InstanceAddress, ProcessIdentity, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';
import { readProcessSnapshot, verifyTreeIdentity } from '@rawdesk/process-platform/process-identity';
import { challengeTree } from './control.js';
import {
  deviceInventoryRoot, instanceInventoryRoot, inventoryKey, processIsLive, publishRecord, readLaunch, readRecord,
  recordedIdentity, saveEntry, type InventoryEntry, withInventoryLock,
} from './inventory.js';
import { reconnectTree } from './reconnect.js';

export type LocalInventory = {
  instanceRoot: string;
  versionRoot: string;
  execution: InstanceAddress;
  bootId: string;
  processes?(): Promise<ReadonlyMap<number, ProcessIdentity>>;
};

export type ReconnectProof = {
  binding: Parameters<typeof reconnectTree>[2];
  register?: Parameters<typeof reconnectTree>[3];
};

export function snapshot(local: LocalInventory) {
  return local.processes?.() ?? readProcessSnapshot(local.versionRoot);
}

export async function directoryIdentity(path: string) {
  const directory = await stat(await realpath(path), { bigint: true });
  if (!directory.isDirectory()) throw new Error('Expected an official directory');
  return [String(directory.dev), String(directory.ino)] as const;
}

// The resolver supplies the official login directory from H-39. Only its
// directory identity is consulted here. The operation uses the official program.
export async function withAccountConfiguration<T>(local: LocalInventory, account: RegisteredAccount,
  officialRoot: string, change: () => Promise<T>) {
  const { registration } = account;
  if (!isDeepStrictEqual(registration.execution, local.execution)) throw new Error('Account belongs to a different execution instance');
  const root = deviceInventoryRoot(local.instanceRoot, local.execution.instanceId);
  const source = await directoryIdentity(officialRoot);
  if (registration.authMode === 'subscription' && (await driverDeclaration(local.versionRoot, registration.driverId)).singleDeviceSubscription) {
    await bindSubscription(local, registration.driverId, source);
  }
  const key = inventoryKey([local.execution.deviceId, registration.driverId, ...source]);
  return withInventoryLock(join(root, 'account-configuration', key), change, local.versionRoot);
}

export function subscriptionDirectory(instanceRoot: string, execution: InstanceAddress, driverId: string) {
  return join(deviceInventoryRoot(instanceRoot, execution.instanceId),
    encodeURIComponent(driverId) + '-subscription', inventoryKey([execution.deviceId]));
}

export async function bindSubscription(local: LocalInventory, driverId: string, source: Awaited<ReturnType<typeof directoryIdentity>>) {
  const directory = subscriptionDirectory(local.instanceRoot, local.execution, driverId);
  await withInventoryLock(directory, async () => {
    const file = join(directory, 'source.json');
    const selected = await readRecord<typeof source>(file);
    if (!selected) await publishRecord(file, source);
    else if (!isDeepStrictEqual(selected, source)) throw new Error('This device already has an ' + driverId + ' subscription source');
  }, local.versionRoot);
}

export type ColdMilestone =
  | { phase: 'created' }
  | { phase: 'initialized'; sourceRef: string }
  | { phase: 'sessionReady'; sourceRef: string; vendorSessionId: string }
  | { phase: 'ready'; sourceRef: string };

type ColdPhase = 'queued' | 'reserved' | ColdMilestone['phase'] | 'exited';
type Holder = Pick<ColdLaunch, 'execution' | 'tree'>;

export type ColdLaunch = {
  driverId: string;
  tree: TreeRef;
  execution: InstanceAddress;
  rootIdentity: readonly [string, string];
  phase: ColdPhase;
  bootId: string;
  supervisor?: ProcessIdentity;
  evidence: ColdMilestone[];
};

const nextPhase = {
  reserved: 'created', created: 'initialized', initialized: 'sessionReady', sessionReady: 'ready',
} as const;

const releaseWaiters = new Map<string, Set<() => void>>();

function notifyReleased(directory: string) {
  const waiters = releaseWaiters.get(directory);
  if (!waiters) return;
  for (const wake of [...waiters]) wake();
}

export class ColdStarts {
  private readonly directory: string;

  constructor(private readonly local: LocalInventory) {
    this.directory = join(deviceInventoryRoot(local.instanceRoot, local.execution.instanceId), 'agy-cold-start');
  }

  private launchFile(execution: InstanceAddress, launchId: string) {
    const key = inventoryKey([execution.deviceId, execution.instanceId, launchId]);
    return join(this.directory, 'launches', key + '.json');
  }

  private rootDirectory(launch: ColdLaunch) {
    return join(this.directory, inventoryKey([launch.execution.deviceId, launch.driverId, ...launch.rootIdentity]));
  }

  private instanceRoot(execution: InstanceAddress) {
    return instanceInventoryRoot(this.local.instanceRoot, this.local.execution, execution);
  }

  read(launchId: string) {
    return readRecord<ColdLaunch>(this.launchFile(this.local.execution, launchId));
  }

  async claim(tree: TreeRef, sharedRoot: string, driverId: string) {
    const { execution, bootId } = this.local;
    const rootIdentity = await directoryIdentity(sharedRoot);
    const launchFile = this.launchFile(execution, tree.launchId);
    const { entry } = await publishRecord<ColdLaunch>(launchFile,
      { tree, execution, driverId, rootIdentity, phase: 'queued', bootId, evidence: [] }, true);
    if (entry.driverId !== driverId || !isDeepStrictEqual(entry.tree, tree) || !isDeepStrictEqual(entry.rootIdentity, rootIdentity)) {
      throw new Error('Cold-start launch identity differs');
    }
    const directory = this.rootDirectory(entry);
    let released = false;
    const outcome = await withInventoryLock(directory, async () => {
      let launch = (await this.read(tree.launchId))!;
      const holderFile = join(directory, 'holder.json');
      const holder = await readRecord<Holder>(holderFile);
      if (holder) {
        const file = this.launchFile(holder.execution, holder.tree.launchId);
        const current = (await readRecord<ColdLaunch>(file))!;
        const terminal = current.phase === 'ready' || current.phase === 'exited';
        // A holder published before its reservation cannot have started a process.
        if (terminal || current.phase === 'queued') {
          await unlink(holderFile);
          released = true;
        } else {
          const ended = await this.ended(current);
          if (ended) {
            const updated = { ...current, phase: ended === 'unstarted' ? 'queued' : 'exited' } as const;
            await publishRecord(file, updated);
            await unlink(holderFile);
            released = true;
            if (file === launchFile) launch = updated;
          } else if (file === launchFile) {
            return { kind: 'existing', launch } as const;
          } else if (launch.phase === 'queued') {
            return { kind: 'queued', launch, holder: current } as const;
          }
        }
      }
      if (launch.phase !== 'queued') return { kind: 'existing', launch } as const;
      const supervisor = (await snapshot(this.local)).get(process.pid);
      if (!supervisor) throw new Error('Cannot establish supervisor process identity');
      const reserved = { ...launch, bootId, supervisor, phase: 'reserved' } as const;
      await publishRecord(holderFile, { execution, tree });
      await publishRecord(launchFile, reserved);
      return { kind: 'start', launch: reserved } as const;
    }, this.local.versionRoot);
    if (released && outcome.kind !== 'start') notifyReleased(directory);
    return outcome;
  }

  private async ended(launch: ColdLaunch) {
    const instanceRoot = this.instanceRoot(launch.execution);
    let tree = await readLaunch(instanceRoot, launch.tree.launchId);
    if (launch.bootId !== this.local.bootId) return tree ? 'exited' : 'unstarted';
    const processes = await snapshot(this.local);
    if (!tree && launch.supervisor && !processIsLive(processes, launch.supervisor)) {
      // The old supervisor could have published immediately before exiting.
      tree = await readLaunch(instanceRoot, launch.tree.launchId);
      if (!tree) return 'unstarted';
      // Its newly recorded processes were not covered by the earlier snapshot.
      return;
    }
    if (!tree) return;
    if (!isDeepStrictEqual(tree.tree, launch.tree) || !isDeepStrictEqual(tree.execution, launch.execution) ||
        tree.bootId !== launch.bootId) throw new Error('Cold-start inventory identity differs');
    // Once startTree published its reservation, a missing PID is inconclusive.
    // The proxy may already have created the official program.
    if (tree.agent && !processIsLive(processes, tree.agent)) return 'exited';
  }

  async failedStart(launchId: string, proxyHeader: (id: string) => FrameHeader) {
    const launch = await this.read(launchId);
    if (!launch || launch.phase !== 'reserved') return;
    const entry = await readLaunch(this.local.instanceRoot, launchId);
    if (entry) {
      await this.recordEarlyExit(launch, entry, proxyHeader(randomUUID()));
      return;
    }
    await this.finishHolder(launch, async current => {
      // startTree publishes before it forks. Check again while holding the lock.
      if (current.phase !== 'reserved' || current.supervisor?.pid !== process.pid ||
          await readLaunch(this.local.instanceRoot, launchId)) return;
      return { ...current, phase: 'queued' };
    });
  }

  private async finishHolder(launch: ColdLaunch, finish: (current: ColdLaunch) => Promise<ColdLaunch | undefined>) {
    const directory = this.rootDirectory(launch);
    let released = false;
    await withInventoryLock(directory, async () => {
      const holderFile = join(directory, 'holder.json');
      const holder = await readRecord<Holder>(holderFile);
      if (!holder || !isDeepStrictEqual(holder.execution, launch.execution) || !isDeepStrictEqual(holder.tree, launch.tree)) return;
      const current = (await this.read(launch.tree.launchId))!;
      const updated = await finish(current);
      if (!updated) return;
      await publishRecord(this.launchFile(launch.execution, launch.tree.launchId), updated);
      await unlink(holderFile);
      released = true;
    }, this.local.versionRoot);
    if (released) notifyReleased(directory);
  }

  private async recordEarlyExit(launch: ColdLaunch, entry: InventoryEntry, header: FrameHeader) {
    const proxy = entry.proxy;
    if (!proxy || entry.agent || entry.bootId !== this.local.bootId || entry.bootId !== launch.bootId ||
        !isDeepStrictEqual(entry.tree, launch.tree) ||
        !isDeepStrictEqual(entry.execution, launch.execution) || !isDeepStrictEqual(header.receiver, entry.execution) ||
        header.protocolMajor !== 1 || !processIsLive(await snapshot(this.local), proxy)) return;

    // A proxy may have captured its child before startTree could save it. Verify
    // the proxy alone for this exit proof. Never use this report to recover I/O.
    const request = { kind: 'tree.challenge', tree: entry.tree, challenge: randomUUID(), header } as const;
    const response = await challengeTree(entry.controlSocket, request).catch(() => undefined);
    if (!response?.agent) return;
    const { agent, ...proxyReport } = response;
    const processes = await snapshot(this.local);
    if (!verifyTreeIdentity(processes, recordedIdentity(entry), request, proxyReport) ||
        agent.parentPid !== proxy.pid || processIsLive(processes, agent)) return;

    await this.finishHolder(launch, async current => {
      if (current.phase === 'queued' || current.phase === 'ready' || current.phase === 'exited') return;
      const latest = await readLaunch(this.local.instanceRoot, entry.tree.launchId);
      if (!latest || !isDeepStrictEqual({ ...latest, agent: undefined }, { ...entry, agent: undefined }) ||
          (latest.agent && !isDeepStrictEqual(latest.agent, agent))) return;
      await saveEntry(this.local.instanceRoot, { ...latest, agent }, false);
      return { ...current, phase: 'exited' };
    });
  }

  // Use the original authenticated binding when a new supervisor takes over.
  async recover(launchId: string, proof: ReconnectProof) {
    const launch = await this.read(launchId);
    if (!launch || launch.phase === 'queued' || launch.phase === 'exited') throw new Error('Cold start does not own the tree');
    const entry = await readLaunch(this.instanceRoot(launch.execution), launchId);
    if (!entry || !isDeepStrictEqual(entry.tree, launch.tree)) throw new Error('Cold-start tree identity is unresolved');
    const { execution, bootId } = this.local;
    let earlyExitHeader: FrameHeader | undefined;
    const verified = await reconnectTree(entry, { execution, bootId, processes: await snapshot(this.local) }, proof.binding,
      async (original, header) => {
        await proof.register?.(original, header);
        earlyExitHeader = header;
      }).catch(async error => {
      if (earlyExitHeader) await this.recordEarlyExit(launch, entry, { ...earlyExitHeader, requestId: randomUUID() });
      throw error;
    });
    if (!verified.agent) throw new Error('Cannot establish official process identity');
    if (!entry.agent) await saveEntry(this.local.instanceRoot, { ...entry, agent: verified.agent }, false);
    return verified;
  }

  // initialize, session/new and cache evidence come from the trusted protocol
  // endpoint for this launch. A failed or unverified step leaves its holder in place.
  async advance(launchId: string, milestone: ColdMilestone, proof: ReconnectProof): Promise<ColdLaunch> {
    const verified: TreeIdentityReport = await this.recover(launchId, proof);
    const launch = (await this.read(launchId))!;
    const directory = this.rootDirectory(launch);
    const updated = await withInventoryLock(directory, async () => {
      const current = (await this.read(launchId))!;
      const previous = current.evidence.find(step => step.phase === milestone.phase);
      if (previous && isDeepStrictEqual(previous, milestone)) return current;
      const holderFile = join(directory, 'holder.json');
      const holder = await readRecord<Holder>(holderFile);
      if (!holder || !isDeepStrictEqual(holder.execution, current.execution) || !isDeepStrictEqual(holder.tree, verified.tree) ||
          nextPhase[current.phase as keyof typeof nextPhase] !== milestone.phase ||
          ('sourceRef' in milestone && !milestone.sourceRef) ||
          (milestone.phase === 'sessionReady' && !milestone.vendorSessionId)) throw new Error('Cold-start milestone does not match its holder');
      const updated = { ...current, phase: milestone.phase, evidence: [...current.evidence, milestone] };
      await publishRecord(this.launchFile(current.execution, launchId), updated);
      if (updated.phase === 'ready') await unlink(holderFile);
      return updated;
    }, this.local.versionRoot);
    if (updated.phase === 'ready') notifyReleased(directory);
    return updated;
  }

  private waitForHolder(directory: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      let done = false;
      let watcher: FSWatcher | undefined;
      const wake = () => finish();
      const onAbort = () => finish(signal!.reason);
      let waiters = releaseWaiters.get(directory);
      if (!waiters) releaseWaiters.set(directory, waiters = new Set());
      waiters.add(wake);
      const recheck = setInterval(wake, 200).unref();
      function finish(error?: unknown) {
        if (done) return;
        done = true;
        clearInterval(recheck);
        watcher?.close();
        waiters!.delete(wake);
        if (!waiters!.size) releaseWaiters.delete(directory);
        signal?.removeEventListener('abort', onAbort);
        if (error !== undefined) reject(error);
        else resolve();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        watcher = watch(directory, { persistent: false }, wake);
        watcher.on('error', () => { watcher?.close(); watcher = undefined; });
      } catch { /* Periodic recheck handles dead holders even without directory watch. */ }
      if (!existsSync(join(directory, 'holder.json'))) wake();
    });
  }

  private async releaseProbe(tree: TreeRef, directory: string, launchFile: string) {
    await withInventoryLock(directory, async () => {
      const holderFile = join(directory, 'holder.json');
      const holder = await readRecord<Holder>(holderFile);
      if (holder && isDeepStrictEqual(holder.execution, this.local.execution) && isDeepStrictEqual(holder.tree, tree)) {
        await unlink(holderFile).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
      }
      await unlink(launchFile).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }, this.local.versionRoot);
    notifyReleased(directory);
  }

  // Model discovery probes on agy must serialize against managed cold starts on the same shared state root.
  // Waiting on an active holder uses no timeout and exits cleanly when the scan signal aborts.
  async withProbe<T>(sharedRoot: string, driverId: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const tree: TreeRef = { launchId: 'probe-' + randomUUID(), treeId: 'model-probe', treeGeneration: 1 };
    const launchFile = this.launchFile(this.local.execution, tree.launchId);
    let directory: string | undefined;
    let acquired = false;
    let created = false;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const result = await this.claim(tree, sharedRoot, driverId);
        created = true;
        directory ??= this.rootDirectory(result.launch);
        if (result.kind === 'start') {
          acquired = true;
          break;
        }
        if (result.kind === 'existing') throw new Error('Unexpected cold-start probe state: ' + result.launch.phase);
        await this.waitForHolder(directory, signal);
      }
      signal?.throwIfAborted();
      return await run();
    } finally {
      if (acquired && directory) {
        await this.releaseProbe(tree, directory, launchFile);
      } else if (created && directory) {
        await withInventoryLock(directory, async () => {
          const current = await readRecord<ColdLaunch>(launchFile);
          if (current?.phase === 'queued') {
            await unlink(launchFile).catch(error => {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            });
          }
        }, this.local.versionRoot).catch(() => {});
      }
    }
  }
}
