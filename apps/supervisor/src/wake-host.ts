import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify, isDeepStrictEqual as equal } from 'node:util';
import type { CompanyAddress, InstanceAddress } from '@rawdesk/contracts/base';
import type { SourceDefinition } from '@rawdesk/contracts/collaboration';
import { readLocalSource } from '@rawdesk/system-integrations/sources/local-command';
import { localFailure } from '@rawdesk/device-transport/local';
import type { HostSession, VendorRoundRef } from '@rawdesk/contracts/driver';
import { readProcessSnapshot, sameProcess, verifyTreeIdentity } from '@rawdesk/process-platform/darwin/process-identity';
import { challengeTree } from './control.js';
import type { Host } from './host-session.js';
import { publishRecord, readLaunch, readRecord, recordedIdentity } from './inventory.js';
import { checkpointBoundary } from './runtime/session-version.js';
import type { hostTrees } from './host-trees.js';
import { resolveWorkspace } from './start-tree.js';

export function wakeHost(instanceRoot: string, local: InstanceAddress, sockets: string, hosts: Map<string, Host>,
  release: ReturnType<typeof hostTrees>['releaseSeatTree']) {
  let generation = randomUUID();
  let clock: { wall: number; monotonic: number } | undefined;
  const checked = new WeakMap<Host, string>();
  const builds = new Map<string, Record<string, number>>();
  async function observe(company: CompanyAddress, versionRoot: string) {
    const wall = Date.now(), monotonic = performance.now();
    if (clock && (wall < clock.wall || wall - clock.wall > 65_000 ||
        Math.abs(wall - clock.wall - (monotonic - clock.monotonic)) > 1000)) generation = randomUUID();
    clock = { wall, monotonic };
    const current = generation;
    for (const host of hosts.values()) {
      if (!equal(company, { deviceId: host.seat.role.deviceId, instanceId: host.seat.role.instanceId,
        companyId: host.seat.role.companyId }) || checked.get(host) === current) continue;
      if (!host.verified || host.closing) return { generation: current, ready: false };
      const entry = await readLaunch(instanceRoot, host.tree.launchId);
      if (!entry?.proxy || !entry.agent) return { generation: current, ready: false };
      const challenge = { kind: 'tree.challenge' as const, tree: host.tree, challenge: randomUUID(), header: { ...host.header, requestId: randomUUID() } };
      const reply = await challengeTree(entry.controlSocket, challenge);
      const snapshot = await readProcessSnapshot(versionRoot);
      if (!verifyTreeIdentity(snapshot, recordedIdentity(entry), challenge, reply) || hosts.get(host.tree.launchId) !== host) return { generation: current, ready: false };
      checked.set(host, current);
    }
    let commands = builds.get(versionRoot);
    if (!commands) {
      // Query the installed binary for this build. An older host has no occurrence encoder.
      try {
        const { stdout } = await promisify(execFile)(process.execPath, [join(versionRoot, 'bin/driver-host.js'), '--open-commands'],
          { env: { PATH: process.env.PATH }, encoding: 'utf8' });
        commands = JSON.parse(stdout) as Record<string, number>;
      } catch { commands = {}; }
      builds.set(versionRoot, commands);
    }
    return { generation: current, ready: current === generation, commandVersions: commands };
  }
  async function page(source: SourceDefinition, cursor: unknown, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    const actual = await resolveWorkspace(instanceRoot, local, source.workspace);
    if (actual.cwd !== cwd) throw localFailure('INSTANCE_MISMATCH');
    return readLocalSource(source, cursor, actual.cwd, env, signal);
  }
  async function releaseWait(target: VendorRoundRef, session: HostSession, versionRoot: string) {
    const { round } = target, { tree } = session;
    if (!/^[0-9a-f-]{36}$/.test(tree.launchId)) throw localFailure('INVALID_ARGUMENT');
    const checkpoint = await readRecord<Parameters<typeof checkpointBoundary>[0] & {
      resumableSession?: string; admission?: { permit: { binding: { round: typeof round } } };
    }>(join(instanceRoot, 'trees', tree.launchId, 'driver.json'));
    if (!checkpoint || !equal(checkpoint.admission?.permit.binding.round, round) || !equal(checkpoint.tree, tree) ||
        checkpoint.vendorSessionId !== target.vendorSessionId || checkpoint.vendorConnectionGeneration !== target.vendorConnectionGeneration)
      return { disposition: 'blocked' };
    const entry = await readLaunch(instanceRoot, tree.launchId);
    if (!entry?.proxy || !entry.agent || !equal(entry.execution, local) || !equal(entry.tree, tree)) return { disposition: 'blocked' };
    const processes = await readProcessSnapshot(versionRoot);
    const alive = (p: NonNullable<typeof entry.agent>) => processes.has(p.pid) && sameProcess(processes.get(p.pid)!, p);
    const file = join(instanceRoot, 'trees', tree.launchId, 'wait-release.json');
    const cut = { target, session, sourceRef: JSON.stringify([tree.launchId, 'wait-release', round.attemptId]),
      proxy: entry.proxy, agent: entry.agent, through: checkpoint.contiguousThrough };
    const host = hosts.get(tree.launchId);
    if ([...processes.values()].some(p => p.parentPid === entry.agent!.pid ||
        (p.processGroupId === entry.agent!.processGroupId && p.pid !== entry.agent!.pid))) return { disposition: 'blocked' };
    if (alive(entry.proxy) || alive(entry.agent)) {
      if (!host?.verified || host.closing || !equal(host.open.permit.binding.round, round) ||
          !alive(entry.proxy) || !alive(entry.agent)) return { disposition: 'blocked' };
      const identity = await challengeTree(join(sockets, tree.launchId, 'control.sock'), { kind: 'tree.challenge', tree,
        challenge: randomUUID(), header: { ...host.header, requestId: randomUUID() } });
      if (!equal(identity.activeRound, round) || !identity.agent || !sameProcess(identity.agent, entry.agent) ||
          !sameProcess(identity.proxy, entry.proxy) || checkpointBoundary(checkpoint, session, target, identity.positions, []).state !== 'active')
        return { disposition: 'blocked' };
      if (checkpoint.resumableSession !== target.vendorSessionId) return { disposition: 'retained' };
      await publishRecord(file, { cut, positions: identity.positions });
      if (hosts.get(tree.launchId) !== host || host.closing) return { disposition: 'blocked' };
      await release({ role: round.role, occupancyGeneration: round.occupancyGeneration, tree });
    } else if (!equal((await readRecord<{ cut: typeof cut }>(file))?.cut, cut)) {
      return { disposition: 'blocked' };
    }
    return { disposition: 'released', sourceRef: cut.sourceRef, resume: { vendorSessionId: target.vendorSessionId, generation: target.vendorConnectionGeneration + 1 } };
  }
  return { observe, page, releaseWait };
}
