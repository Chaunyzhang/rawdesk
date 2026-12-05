import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { platformLayout, type CompanyAddress, type InstanceAddress } from '@rawdesk/contracts/base';
import type { LiveControlReadings, TreeControlEvidence } from '@rawdesk/contracts/intervention';
import type { TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';
import type { ProxyWatermark, WriterIdentity } from '@rawdesk/contracts/update';
import { localIpcPath, localFailure } from '@rawdesk/device-transport/local';
import { readProcessSamples } from '@rawdesk/process-platform/process-identity';
import type { createWorktreeHolder } from '@rawdesk/system-integrations/git/worktree';
import {
  challengeTree, commitControlReceipt, controlReadings, readPressureSample, interruptTree, sampleProcessMemory, stopTree,
} from './control.js';
import type { DispatchHandler } from './host-dispatch.js';
import { RetainedHost } from './host-reconnect.js';
import type { OpenRound, WorkerSeat, Host } from './host-session.js';
import { readInventory } from './inventory.js';
import { releaseRegisteredTree } from './release-tree.js';
import type { WriterCall } from './runtime/engine-control.js';
import type { startSupervisor } from './start.js';

export function hostTrees(deps: {
  instanceRoot: string; versionRoot: string; local: InstanceAddress; sockets: string;
  hosts: Map<string, Host>; resolvingSeats: Set<WorkerSeat>; supervisor: Awaited<ReturnType<typeof startSupervisor>>;
  markControl?: Parameters<typeof interruptTree>[2];
  worktrees: ReturnType<typeof createWorktreeHolder>; writers: Map<string, WriterIdentity>;
  transfers: Map<string, PromiseWithResolvers<WriterIdentity>>; writerCall: WriterCall;
}) {
  const { instanceRoot, versionRoot, local, sockets, hosts, resolvingSeats, supervisor, worktrees, writers, transfers, writerCall } = deps;
  async function closeWorker({ trees, ...seat }: WorkerSeat & { trees: TreeRef[] }) {
    for (const pending of resolvingSeats) {
      if (isDeepStrictEqual(pending, seat)) resolvingSeats.delete(pending);
    }
    const owned = [...hosts.values()].filter(host => isDeepStrictEqual(host.seat, seat));
    await releaseTrees(seat, trees, owned);
  }

  async function releaseSeatTree({ tree, ...seat }: WorkerSeat & { tree: TreeRef }) {
    const host = hosts.get(tree.launchId);
    if (host && (!isDeepStrictEqual(host.seat, seat) || !isDeepStrictEqual(host.tree, tree))) throw localFailure('INSTANCE_MISMATCH');
    await releaseTrees(seat, [tree], host ? [host] : []);
  }

  async function releaseTrees(seat: WorkerSeat, trees: TreeRef[], owned: Host[]) {
    for (const host of owned) host.closing = true;
    await Promise.allSettled(owned.map(host => host.start));
    const workerTrees = [...trees, ...owned.map(host => host.tree)];
    const inventory = await readInventory(instanceRoot);
    for (const entry of inventory) {
      if (!entry.proxy || !isDeepStrictEqual(entry.execution, local) ||
          !workerTrees.some(tree => isDeepStrictEqual(tree, entry.tree))) continue;
      await releaseRegisteredTree(versionRoot, entry, seat, owned.some(host => isDeepStrictEqual(host.tree, entry.tree)));
    }
    for (const { child, vendor } of owned) {
      if (vendor) await vendor.release();
      if (child instanceof RetainedHost) await child.terminate(versionRoot);
      else if (child.connected && child.kill) {
        const exited = once(child, 'exit');
        if (child.kill('SIGTERM')) await exited;
      }
    }
  }
  type HolderCall = { [K in keyof typeof worktrees]: { method: K; argument: Parameters<typeof worktrees[K]>[0] } }[keyof typeof worktrees]
    | { method: 'releaseTree'; argument: WorkerSeat & { tree: TreeRef } }
    | { method: 'closeWorker'; argument: WorkerSeat & { trees: TreeRef[] } };
  async function holderCall(call: HolderCall) {
    switch (call.method) {
      case 'releaseTree': return releaseSeatTree(call.argument);
      case 'closeWorker': return closeWorker(call.argument);
      case 'resolve': return worktrees.resolve(call.argument);
      case 'identify': return worktrees.identify(call.argument);
      case 'create': return worktrees.create(call.argument);
      case 'release': return worktrees.release(call.argument);
      default: throw localFailure('INVALID_ARGUMENT');
    }
  }

  function currentTreeIdentity(host: Host, requestId: string) {
    return challengeTree(localIpcPath(join(sockets, host.tree.launchId), 'control.sock'), { kind: 'tree.challenge', tree: host.tree,
      challenge: randomUUID(), header: { ...host.header, requestId } }).catch(error => {
      if (!host.child.connected || hosts.get(host.tree.launchId) !== host) return;
      throw error;
    });
  }

  function consumerPositions(identity: TreeIdentityReport) {
    const positions = [...identity.positions];
    const mcp = join(instanceRoot, 'trees', identity.tree.launchId, 'spool/mcp/position.json');
    if (existsSync(mcp)) {
      const saved = JSON.parse(readFileSync(mcp, 'utf8')) as ProxyWatermark;
      if (!isDeepStrictEqual(saved.tree, identity.tree)) throw new Error('MCP checkpoint belongs to another tree');
      positions.push(...saved.positions.filter(p => p.stream === 'mcpRequest' && p.consumer !== 'driverHost'));
    }
    return positions;
  }

  type TreeControl = { action: 'read' | 'interrupt' | 'stop' | 'pressure'; tree: TreeRef; round: OpenRound['permit']['binding']['round']; requestId: string };
  async function controlOriginalTree(request: TreeControl, engineLaunchId: string): Promise<LiveControlReadings | TreeControlEvidence | Awaited<ReturnType<typeof readPressureSample>> | null> {
    const { action, tree, round, requestId } = request;
    const companyId = round.role.companyId;
    if (supervisor.endpointFor(companyId)?.engineLaunchId !== engineLaunchId ||
        round.role.deviceId !== local.deviceId || round.role.instanceId !== local.instanceId) throw localFailure('ACCESS_DENIED');
    const host = hosts.get(tree.launchId);
    if (!host?.verified || !isDeepStrictEqual(host.tree, tree) || !isDeepStrictEqual(host.open.permit.binding.round, round)) {
      if (action === 'read') return null;
      throw localFailure('WRITE_CONFLICT');
    }
    if (action === 'pressure') {
      const sample = await readPressureSample(join(sockets, tree.launchId), { kind: 'tree.challenge', tree, challenge: randomUUID(),
        header: { ...host.header, requestId } });
      if (!isDeepStrictEqual(sample.identity.activeRound, round)) throw localFailure('WRITE_CONFLICT');
      return sample;
    }
    if (action === 'read') {
      const identity = await currentTreeIdentity(host, requestId);
      if (!identity || !isDeepStrictEqual(identity.activeRound, round)) return null;
      return { tree, unconfirmedBytes: identity.unconfirmedBytes, positions: consumerPositions(identity),
        processes: await sampleProcessMemory(versionRoot, { supervisor: process.pid, engine: supervisor.children.get(engineLaunchId)?.pid,
          driverHost: host.child.pid, proxy: identity.proxy.pid, cli: identity.agent?.pid }) };
    }
    // A reused tree can have a different binding from the current engine-to-host link.
    const header = { ...host.header, requestId };
    const socket = localIpcPath(join(sockets, tree.launchId), 'control.sock');
    if (action === 'stop') return stopTree(socket, { kind: 'tree.stop', header, tree, round });
    if (action !== 'interrupt') throw localFailure('INVALID_ARGUMENT');
    const evidence = await interruptTree(socket, { kind: 'tree.interrupt', header, tree, round }, deps.markControl);
    try {
      const { commitMs } = await commitControlReceipt(evidence.receipt, async receipt => {
        const writer = await (transfers.get(companyId)?.promise ?? writers.get(companyId));
        if (!writer) throw localFailure('HOST_OFFLINE');
        await writerCall(writer, 'treeControlReceipt', { ...evidence, receipt });
      }, deps.markControl);
      return { ...evidence, receipt: { ...evidence.receipt, persisted: true }, commitMs };
    } catch {
      // The original OS response can still be returned if its company commit was not confirmed.
      return evidence;
    }
  }

  async function treePositions(company: CompanyAddress): Promise<ProxyWatermark[]> {
    const readings = await Promise.all([...hosts.values()].filter(host => host.verified && host.seat.role.companyId === company.companyId).map(async host => {
      const reply = await currentTreeIdentity(host, randomUUID());
      if (!reply) return;
      return { tree: reply.tree, positions: consumerPositions(reply) };
    }));
    return readings.filter((reading): reading is ProxyWatermark => reading !== undefined);
  }
  async function spaceFor(company: CompanyAddress) {
    const database = platformLayout().companyDatabase(instanceRoot, company.companyId);
    const size = statSync(database).size;
    const config = join(instanceRoot, 'execution.json');
    const capacity = existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')).treeUnconfirmedBytes : undefined;
    const entries = (await readInventory(instanceRoot)).filter(entry => hosts.get(entry.tree.launchId)?.seat.role.companyId === company.companyId);
    let snapshot: ReturnType<typeof readProcessSamples> | undefined;
    const proxies = await Promise.all(entries.map(async entry => {
      const directory = join(instanceRoot, 'trees', entry.tree.launchId, 'spool');
      return { directory, treeId: entry.tree.treeId, capacityBytes: capacity ?? 1024 ** 3,
        unconfirmedBytes: (await controlReadings(directory, entry, snapshot ??= readProcessSamples(versionRoot))).unconfirmedSegmentBytes,
        additionalBytes: 0 };
    }));
    return { temporaryDirectory: instanceRoot, walGrowthBytes: size, assets: [], proxies };
  }
  const holder: DispatchHandler = async (request, socket) => {
    try {
      const value = await holderCall(request);
      socket.end(JSON.stringify({ value }) + '\n');
    } catch (reason) {
      const error = reason as { code?: string; retry?: string; location?: string };
      socket.end(JSON.stringify({ error: error.location ? { code: error.code, location: error.location, retry: error.retry }
        : localFailure('EFFECT_UNKNOWN').error }) + '\n');
    }
  };
  const treeControl: DispatchHandler = async (request, socket, engineLaunchId) => {
    try {
      const value = await controlOriginalTree(request, engineLaunchId);
      socket.end(JSON.stringify({ value }) + '\n');
    } catch (reason) {
      socket.end(JSON.stringify({ error: (reason as { error?: unknown })?.error ?? localFailure('EFFECT_UNKNOWN').error }) + '\n');
    }
  };
  return { holder, treeControl, releaseSeatTree, treePositions, spaceFor };
}
