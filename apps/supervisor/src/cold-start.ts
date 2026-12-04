import { realpath, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { InstanceAddress, ProcessIdentity, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';
import { readProcessSnapshot } from '@rawdesk/process-platform/darwin/process-identity';
import {
  deviceInventoryRoot, inventoryKey, publishRecord, readLaunch, readRecord, saveEntry, withInventoryLock,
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

function isLive(processes: ReadonlyMap<number, ProcessIdentity>, identity: ProcessIdentity) {
  const actual = processes.get(identity.pid);
  return actual?.startedAtUnixMicros === identity.startedAtUnixMicros;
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
  const source = await directoryIdentity(officialRoot);
  const root = deviceInventoryRoot(local.instanceRoot);
  if (registration.driverId === 'agy' && registration.authMode === 'subscription') {
    await bindAgySubscription(local, source);
  }
  const key = inventoryKey([local.execution.deviceId, registration.driverId, registration.authMode, ...source]);
  return withInventoryLock(join(root, 'account-configuration', key), change);
}

export async function bindAgySubscription(local: LocalInventory, source: Awaited<ReturnType<typeof directoryIdentity>>) {
  const directory = join(deviceInventoryRoot(local.instanceRoot), 'agy-subscription', inventoryKey([local.execution.deviceId]));
  await withInventoryLock(directory, async () => {
    const file = join(directory, 'source.json');
    const selected = await readRecord<typeof source>(file);
    if (!selected) await publishRecord(file, source);
    else if (!isDeepStrictEqual(selected, source)) throw new Error('This device already has an agy subscription source');
  });
}

export type ColdMilestone =
  | { phase: 'created' }
  | { phase: 'initialized'; sourceRef: string }
  | { phase: 'sessionReady'; sourceRef: string; vendorSessionId: string }
  | { phase: 'ready'; sourceRef: string };

type ColdPhase = 'queued' | 'reserved' | ColdMilestone['phase'] | 'exited';

export type ColdLaunch = {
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

export class ColdStarts {
  private readonly directory: string;

  constructor(private readonly local: LocalInventory) {
    this.directory = join(deviceInventoryRoot(local.instanceRoot), 'agy-cold-start');
  }

  private launchFile(execution: InstanceAddress, launchId: string) {
    const key = inventoryKey([execution.deviceId, execution.instanceId, launchId]);
    return join(this.directory, 'launches', key + '.json');
  }

  private rootDirectory(launch: ColdLaunch) {
    return join(this.directory, inventoryKey([launch.execution.deviceId, 'agy', ...launch.rootIdentity]));
  }

  private instanceRoot(execution: InstanceAddress) {
    if (execution.deviceId !== this.local.execution.deviceId ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(execution.instanceId) ||
        basename(this.local.instanceRoot) !== this.local.execution.instanceId) throw new Error('Invalid cold-start instance');
    return join(dirname(this.local.instanceRoot), execution.instanceId);
  }

  read(launchId: string) {
    return readRecord<ColdLaunch>(this.launchFile(this.local.execution, launchId));
  }

  async claim(tree: TreeRef, sharedRoot: string) {
    const { execution, bootId } = this.local;
    const rootIdentity = await directoryIdentity(sharedRoot);
    const launchFile = this.launchFile(execution, tree.launchId);
    const { entry } = await publishRecord<ColdLaunch>(launchFile,
      { tree, execution, rootIdentity, phase: 'queued', bootId, evidence: [] }, true);
    if (!isDeepStrictEqual(entry.tree, tree) || !isDeepStrictEqual(entry.rootIdentity, rootIdentity)) {
      throw new Error('Cold-start launch identity differs');
    }
    const directory = this.rootDirectory(entry);
    return withInventoryLock(directory, async () => {
      let launch = (await this.read(tree.launchId))!;
      const holderFile = join(directory, 'holder.json');
      const holder = await readRecord<Pick<ColdLaunch, 'execution' | 'tree'>>(holderFile);
      if (holder) {
        const file = this.launchFile(holder.execution, holder.tree.launchId);
        const current = (await readRecord<ColdLaunch>(file))!;
        const terminal = current.phase === 'ready' || current.phase === 'exited';
        // A holder published before its reservation cannot have started a process.
        if (!terminal && current.phase !== 'queued') {
          const ended = await this.ended(current);
          if (ended) {
            const updated = { ...current, phase: ended === 'unstarted' ? 'queued' : 'exited' } as const;
            await publishRecord(file, updated);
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
    });
  }

  private async ended(launch: ColdLaunch) {
    const instanceRoot = this.instanceRoot(launch.execution);
    let tree = await readLaunch(instanceRoot, launch.tree.launchId);
    if (launch.bootId !== this.local.bootId) return tree ? 'exited' : 'unstarted';
    const processes = await snapshot(this.local);
    if (!tree && launch.supervisor && !isLive(processes, launch.supervisor)) {
      // The old supervisor could have published immediately before exiting.
      tree = await readLaunch(instanceRoot, launch.tree.launchId);
      if (!tree) return 'unstarted';
    }
    if (!tree) return;
    if (!isDeepStrictEqual(tree.tree, launch.tree) || !isDeepStrictEqual(tree.execution, launch.execution) ||
        tree.bootId !== launch.bootId) throw new Error('Cold-start inventory identity differs');
    // Once startTree published its reservation, a missing PID is inconclusive.
    // The proxy may already have created the official program.
    if (tree.agent && !isLive(processes, tree.agent)) return 'exited';
  }

  // Use the original authenticated binding when a new supervisor takes over.
  async recover(launchId: string, proof: ReconnectProof) {
    const launch = await this.read(launchId);
    if (!launch || launch.phase === 'queued' || launch.phase === 'exited') throw new Error('Cold start does not own the tree');
    const entry = await readLaunch(this.instanceRoot(launch.execution), launchId);
    if (!entry || !isDeepStrictEqual(entry.tree, launch.tree)) throw new Error('Cold-start tree identity is unresolved');
    const { execution, bootId } = this.local;
    const verified = await reconnectTree(entry, { execution, bootId, processes: await snapshot(this.local) },
      proof.binding, proof.register);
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
    return withInventoryLock(directory, async () => {
      const current = (await this.read(launchId))!;
      const previous = current.evidence.find(step => step.phase === milestone.phase);
      if (previous && isDeepStrictEqual(previous, milestone)) return current;
      const holderFile = join(directory, 'holder.json');
      const holder = await readRecord<Pick<ColdLaunch, 'execution' | 'tree'>>(holderFile);
      if (!holder || !isDeepStrictEqual(holder.execution, current.execution) || !isDeepStrictEqual(holder.tree, verified.tree) ||
          nextPhase[current.phase as keyof typeof nextPhase] !== milestone.phase ||
          ('sourceRef' in milestone && !milestone.sourceRef) ||
          (milestone.phase === 'sessionReady' && !milestone.vendorSessionId)) throw new Error('Cold-start milestone does not match its holder');
      const updated = { ...current, phase: milestone.phase, evidence: [...current.evidence, milestone] };
      await publishRecord(this.launchFile(current.execution, launchId), updated);
      if (updated.phase === 'ready') await unlink(holderFile);
      return updated;
    });
  }
}
