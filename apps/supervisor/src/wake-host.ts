import { hostSystemEnvironment, vendorDescendants } from './host-platform.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import type { WorldAddress, InstanceAddress } from '@rawdesk/contracts/base';
import type { SourceDefinition } from '@rawdesk/contracts/collaboration';
import { readLocalSource } from '@rawdesk/system-integrations/sources/local-command';
import { localIpcPath, localFailure } from '@rawdesk/device-transport/local';
import type { HostSession, StreamPosition, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { TreeRef } from '@rawdesk/contracts/tree';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import * as control from './control.js';
import type { Host } from './host-session.js';
import { publishRecord, readLaunch, readRecord, recordedIdentity } from './inventory.js';
import type { hostTrees } from './host-trees.js';
import { resolveWorkspace } from './start-tree.js';

type WaitCheckpoint = {
  tree: TreeRef; vendorSessionId: string; vendorConnectionGeneration: number; contiguousThrough: number; partialLine: string;
  host?: { driverLaunchId: string }; active?: { live: unknown }; protocolRound?: unknown; forms?: unknown[];
  children?: Record<string, { ended?: boolean }>; childPermissions?: Record<string, unknown>;
  // A turn the CLI started on its own, still waiting for the engine to adopt or decline it.
  vendorTurn?: unknown;
  reports: readonly unknown[]; extraReports?: readonly unknown[];
};

function checkpointIdle(checkpoint: WaitCheckpoint, session: HostSession, target: VendorRoundRef, positions: StreamPosition[]) {
  if (!equal(checkpoint.tree, session.tree) || (checkpoint.host && checkpoint.host.driverLaunchId !== session.driverLaunchId) ||
      checkpoint.vendorSessionId !== target.vendorSessionId || checkpoint.vendorConnectionGeneration !== target.vendorConnectionGeneration)
    throw new Error('Checkpoint belongs to another native session');
  const cursor = positions.find(p => p.stream === 'rawOutput' && p.consumer === 'driverHost');
  return !checkpoint.active?.live && !checkpoint.protocolRound && !checkpoint.forms?.length && !checkpoint.partialLine &&
    !checkpoint.reports.length && !checkpoint.extraReports?.length &&
    !Object.values(checkpoint.children ?? {}).some(entry => !entry.ended) && !Object.keys(checkpoint.childPermissions ?? {}).length &&
    !checkpoint.vendorTurn && cursor?.contiguousThrough === checkpoint.contiguousThrough;
}

export function wakeHost(instanceRoot: string, local: InstanceAddress, sockets: string, hosts: Map<string, Host>,
  release: ReturnType<typeof hostTrees>['releaseSeatTree']) {
  let generation = randomUUID();
  let clock: { wall: number; monotonic: number } | undefined;
  const checked = new WeakMap<Host, string>();
  function currentGeneration() {
    const wall = Date.now(), monotonic = performance.now();
    if (clock && (wall < clock.wall || wall - clock.wall > 65_000 ||
        Math.abs(wall - clock.wall - (monotonic - clock.monotonic)) > 1000)) generation = randomUUID();
    clock = { wall, monotonic };
    return generation;
  }
  function register(host: Host, previous?: Host) {
    const born = previous ? checked.get(previous) : currentGeneration();
    if (born) checked.set(host, born);
  }
  async function observe(world: WorldAddress, versionRoot: string) {
    const current = currentGeneration();
    for (const host of hosts.values()) {
      if (!equal(world, { deviceId: host.seat.role.deviceId, instanceId: host.seat.role.instanceId,
        worldId: host.seat.role.worldId }) || checked.get(host) === current) continue;
      if (host.closing) continue;
      const retired = () => host.closing || hosts.get(host.tree.launchId) !== host;
      const entry = await readLaunch(instanceRoot, host.tree.launchId);
      if (retired()) continue;
      if (!host.verified || !entry?.proxy || !entry.agent) return { generation: current, ready: false };
      const challenge = { kind: 'tree.challenge' as const, tree: host.tree, challenge: randomUUID(), header: { ...host.header, requestId: randomUUID() } };
      const reply = await control.challengeTree(entry.controlSocket, challenge).catch(() => undefined);
      if (retired()) continue;
      if (!reply) return { generation: current, ready: false };
      const snapshot = await processIdentity.readProcessSnapshot(versionRoot);
      if (retired()) continue;
      if (!processIdentity.verifyTreeIdentity(snapshot, recordedIdentity(entry), challenge, reply)) return { generation: current, ready: false };
      checked.set(host, current);
    }
    return { generation: current, ready: current === generation };
  }
  async function page(source: SourceDefinition, cursor: unknown, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    const actual = await resolveWorkspace(instanceRoot, local, source.workspace);
    if (actual.cwd !== cwd) throw localFailure('INSTANCE_MISMATCH');
    return readLocalSource(source, cursor, actual.cwd, env, signal);
  }
  async function releaseWait(target: VendorRoundRef, session: HostSession, versionRoot: string) {
    const { round } = target, { tree } = session;
    if (!/^[0-9a-f-]{36}$/.test(tree.launchId)) throw localFailure('INVALID_ARGUMENT');
    const checkpoint = await readRecord<WaitCheckpoint & {
      resumableSession?: string; admission?: { permit: { binding: { round: typeof round } } };
    }>(join(instanceRoot, 'trees', tree.launchId, 'driver.json'));
    if (!checkpoint || !equal(checkpoint.admission?.permit.binding.round, round) || !equal(checkpoint.tree, tree) ||
        checkpoint.vendorSessionId !== target.vendorSessionId || checkpoint.vendorConnectionGeneration !== target.vendorConnectionGeneration ||
        (checkpoint.host && checkpoint.host.driverLaunchId !== session.driverLaunchId))
      return { disposition: 'retained', forgetTree: true };
    const entry = await readLaunch(instanceRoot, tree.launchId);
    if (!entry?.proxy || !entry.agent || !equal(entry.execution, local) || !equal(entry.tree, tree)) return { disposition: 'retained', forgetTree: true };
    const processes = await processIdentity.readProcessSnapshot(versionRoot);
    const alive = (p: NonNullable<typeof entry.agent>) => processes.has(p.pid) && processIdentity.sameProcess(processes.get(p.pid)!, p);
    const file = join(instanceRoot, 'trees', tree.launchId, 'wait-release.json');
    const cut = { target, session, sourceRef: JSON.stringify([tree.launchId, 'wait-release', round.attemptId]),
      proxy: entry.proxy, agent: entry.agent, through: checkpoint.contiguousThrough };
    const host = hosts.get(tree.launchId);
    const proxyLive = alive(entry.proxy), agentLive = alive(entry.agent);
    const reusable = host?.verified && !host.closing && proxyLive && agentLive && equal(host.open.permit.binding.round, round);
    if (vendorDescendants(processes, entry.proxy, entry.agent).length) return { disposition: 'retained', forgetTree: !reusable };
    if (proxyLive || agentLive) {
      if (!reusable) return { disposition: 'retained', forgetTree: true };
      if (checkpoint.resumableSession !== target.vendorSessionId) return { disposition: 'retained' };
      const identity = await control.challengeTree(localIpcPath(join(sockets, tree.launchId), 'control.sock'), { kind: 'tree.challenge', tree,
        challenge: randomUUID(), header: { ...host.header, requestId: randomUUID() } }).catch(() => undefined);
      if (!identity || !equal(identity.activeRound, round) || !identity.agent || !processIdentity.sameProcess(identity.agent, entry.agent) ||
          !processIdentity.sameProcess(identity.proxy, entry.proxy)) return { disposition: 'retained', forgetTree: true };
      if (!checkpointIdle(checkpoint, session, target, identity.positions)) return { disposition: 'blocked' };
      await publishRecord(file, { cut, positions: identity.positions });
      if (hosts.get(tree.launchId) !== host || host.closing) return { disposition: 'blocked' };
      await release({ role: round.role, occupancyGeneration: round.occupancyGeneration, tree });
    } else if (checkpoint.resumableSession !== target.vendorSessionId || !equal((await readRecord<{ cut: typeof cut }>(file))?.cut, cut)) {
      return { disposition: 'retained', forgetTree: true };
    }
    return { disposition: 'released', sourceRef: cut.sourceRef, resume: { sourceTree: tree, vendorSessionId: target.vendorSessionId, generation: target.vendorConnectionGeneration + 1 } };
  }
  return { register, observe, page, releaseWait };
}
