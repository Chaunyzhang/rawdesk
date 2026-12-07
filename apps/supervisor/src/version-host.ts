import type { ResumeEvidence } from '@rawdesk/contracts/session-resume';
import { sameWorld } from '@rawdesk/contracts/devices';
import { hostSystemEnvironment, vendorDescendants } from './host-platform.js';
import { localIpcPath } from '@rawdesk/device-transport/local';
import { realpath, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual as equal, promisify } from 'node:util';
import type { WorldAddress, EngineEndpointRegistration, InstanceAddress } from '@rawdesk/contracts/base';
import type { HostSession, RoundOpenedV2, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { BuildRef } from '@rawdesk/contracts/update';
import { bootId, readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import { challengeTree } from './control.js';
import type { Host, HostPeer, OpenRound } from './host-session.js';
import { inventoryKey, publishRecord, readLaunch, readRecord } from './inventory.js';
import { versionDirectory } from './runtime/launcher.js';
import { checkpointBoundary, inspectSessionProgram, sessionVersions } from './runtime/session-version.js';
import type { vendorHosts, VendorConfig } from './vendor-hosts.js';
import { prepareVersionHost } from './version-resume.js';

type Ports = Parameters<typeof sessionVersions>[3];
type Running = Parameters<ReturnType<typeof sessionVersions>['observe']>[0];
type Version = Running['version'];
type Checkpoint = Parameters<typeof checkpointBoundary>[0] & {
  admission?: { opened?: Omit<RoundOpenedV2, 'header'>; resumeEvidence?: ResumeEvidence }; resumableSession?: string;
};
function currentOpening(checkpoint?: Checkpoint) {
  const opened = checkpoint?.admission?.opened;
  if (opened?.kind !== 'driver.roundOpenedV2') return;
  const resumeEvidence = checkpoint?.admission?.resumeEvidence;
  return { ...opened, ...(resumeEvidence !== undefined && { resumeEvidence }),
    ...(checkpoint?.host && { session: { ...opened.session, driverLaunchId: checkpoint.host.driverLaunchId } }) };
}
export type Origin = { open: Pick<OpenRound, 'tree' | 'header' | 'workspace' | 'permit'>; config: VendorConfig & { settingsVersion?: string; systemPrompt?: string }; version: Version; injectedNames?: string[]; legacySettings?: { settingsVersion: string; systemPrompt: string }; credentialNames: Record<string, string> };
const run = promisify(execFile);
const pinProgram: Ports['version'] = async (path, env) => {
  const { stdout } = await run(path, ['--version'], { env: { ...hostSystemEnvironment(), PATH: process.env.PATH, ...env }, timeout: 5000, windowsHide: true });
  return stdout.trim().split(/\s+/).find(part => /^\d+[.]/.test(part)) ?? stdout.trim();
};

export function hostRequest<T>(peer: HostPeer, method: string, reply: string, fields: object): Promise<T> {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    function clear() {
      peer.off('message', receive); peer.off('exit', lost).off('carrierChanged', lost); peer.off('disconnect', lost);
    }
    function lost() { clear(); reject(Error('Host disconnected during ' + method)); }
    function receive(packet: { method?: string; id?: string; error?: string; result?: T }) {
      if (packet.method !== reply || packet.id !== id) return;
      clear();
      if (packet.error) reject(Error(packet.error)); else resolve(packet.result!);
    }
    peer.on('message', receive); peer.once('disconnect', lost); peer.once('exit', lost).once('carrierChanged', lost);
    if (!peer.connected) return lost();
    peer.send({ ...fields, method, id }, error => { if (error) lost(); });
  });
}

// Released measurements are part of the verified payload. Absence of an exact
// tested combination leaves the feature unknown, including on older builds.
export async function readChildStopMeasurement(root: string, hosts: ReadonlyMap<string, Host>, verify: Ports['verify'],
  directory: string, world: WorldAddress, session: HostSession, runtime: RoundOpenedV2['runtime']) {
  const host = hosts.get(session.tree.launchId);
  if (!host?.verified || host.closing || !equal(host.tree, session.tree) || !sameWorld(host.seat.role, world)) return;
  directory = host.versionRoot ?? directory;
  const opened = currentOpening(await readRecord<Checkpoint>(join(root, 'trees', host.tree.launchId, 'driver.json')));
  if (!opened || !equal(opened.session, session) || !equal(opened.runtime, runtime)) return;
  const manifest = await readRecord<{ manifest: { build: BuildRef } }>(join(directory, 'build-manifest.json'));
  const build = manifest?.manifest.build;
  if (!build || runtime.actualHostBuild !== build.buildId || (await realpath(join(root, versionDirectory(build)))) !== await realpath(directory)) return;
  await verify(build);
  type Sample = { runtime: typeof runtime; feature: string; state: string; sourceRef: string };
  const samples = await readRecord<Sample[]>(join(directory, 'subagent-stop-measurements.json'));
  return samples?.find(s => equal(s.runtime, runtime) && s.feature === 'subagent.independentStop' &&
    ['supported', 'unsupported'].includes(s.state) && typeof s.sourceRef === 'string' && s.sourceRef.length);
}

export function versionHost(root: string, local: InstanceAddress, sockets: string, hosts: Map<string, Host>,
  allocate: ReturnType<typeof vendorHosts>, verify: Ports['verify'], registerWakeHost: (host: Host) => void) {
  const path = (id: string, name: string) => {
    if (!/^[\da-f-]{36}$/.test(id)) throw Error('Invalid version host launch');
    return join(root, 'trees', id, name);
  };
  const declaration = async (directory: string, driverId: string) => {
    const { stdout } = await run(process.execPath, [join(directory, 'bin/driver-host.js'), '--session-version', driverId],
      { env: hostSystemEnvironment(), timeout: 5000, windowsHide: true });
    return JSON.parse(stdout) as { build?: BuildRef; actualHostBuild?: string; actualDriverVersion?: string; nativeResumeSetup?: boolean; readOnlyMcpAddress?: boolean; environment: NodeJS.ProcessEnv };
  };
  const discovered = new Map<string, { fingerprint: string; version: Version }>();
  async function selected(directory: string, config: VendorConfig) {
    if (!config.account) return;
    const manifest = await readRecord<{ manifest: { build: BuildRef } }>(join(directory, 'build-manifest.json'));
    if (!manifest) return;
    const build = manifest.manifest.build;
    if (join(root, versionDirectory(build)) !== directory) return;
    const program = await realpath(config.executable);
    const info = await stat(program, { bigint: true });
    const key = JSON.stringify([directory, config.account.registration.driverId, config.executable]);
    const fingerprint = JSON.stringify([build, program, info.dev.toString(), info.ino.toString(), info.size.toString(), info.ctimeNs.toString()]);
    const cached = discovered.get(key);
    if (cached?.fingerprint === fingerprint) return cached.version;
    await verify(build);
    const declared = await declaration(directory, config.account.registration.driverId);
    if (!equal(declared.build, build) || !declared.actualDriverVersion) return;
    const version = { build, driverVersion: declared.actualDriverVersion,
      executable: await inspectSessionProgram(program, pinProgram, declared.environment) };
    discovered.set(key, { fingerprint, version });
    return version;
  }
  async function register(directory: string, open: OpenRound, config: VendorConfig, credentialNames: Record<string,string>, pinnedProgram?: string, legacySettings?: Origin['legacySettings']) {
    const prior = await readRecord<Origin>(path(open.tree.launchId, 'session-origin.json'));
    if (prior) return prior.version.executable.path;
    const version = await selected(directory, pinnedProgram ? { ...config, executable: pinnedProgram } : config);
    if (version) {
      const { tree, header, workspace, permit } = open;
      await publishRecord(path(tree.launchId, 'session-origin.json'), { open: { tree, header, workspace, permit }, config, credentialNames, version, ...(legacySettings && { legacySettings }) }, true);
      return version.executable.path;
    }
  }
  const origin = (id: string) => readRecord<Origin>(path(id, 'session-origin.json'));
  async function offers(world: WorldAddress, directory: string, roles: readonly string[]) {
    const result = [];
    for (const host of hosts.values()) {
      if (!roles.includes(host.seat.role.roleId) || host.seat.role.worldId !== world.worldId || !host.verified || host.closing) continue;
      const id = host.tree.launchId, saved = await origin(id);
      if (!saved) continue;
      const checkpoint = await readRecord<Checkpoint>(path(id, 'driver.json'));
      const opened = currentOpening(checkpoint);
      if (opened?.kind !== 'driver.roundOpenedV2' || !equal(opened.session.tree, host.tree) ||
          checkpoint?.resumableSession !== opened.target.vendorSessionId || !equal(opened.target.round, host.open.permit.binding.round)) continue;
      const candidate = await selected(directory, saved.config).catch(() => undefined);
      if (!candidate) continue;
      const entry = await readLaunch(root, id);
      if (!entry?.agent || !entry.proxy || opened.runtime.actualHostBuild !== saved.version.build.buildId ||
          opened.runtime.actualExecutableVersion !== saved.version.executable.version || opened.runtime.actualDriverVersion !== saved.version.driverVersion) continue;
      const original: Running = { version: saved.version, session: opened.session, vendorSessionId: opened.target.vendorSessionId,
        generation: opened.target.vendorConnectionGeneration, runtime: opened.runtime,
        ...(opened.resumeEvidence !== undefined && { resumeEvidence: opened.resumeEvidence }), agent: entry.agent, bootId: entry.bootId };
      const mode = equal(candidate, saved.version) ? 'idle' : 'upgrade';
      result.push({ handoffId: inventoryKey([id, opened.target.round.attemptId, JSON.stringify(candidate)]), mode, original, candidate, target: opened.target });
    }
    return result;
  }
  async function control(directory: string, world: WorldAddress, enginePid: number, registration: EngineEndpointRegistration, request: {
    systemPrompt?: string; environment?: Record<string, string>; method: 'probe' | 'observe' | 'release' | 'restore'; original: Running; target: VendorRoundRef; version?: Version;
    release?: Parameters<ReturnType<typeof sessionVersions>['release']>[0];
    restore?: Parameters<ReturnType<typeof sessionVersions>['restore']>[0];
  }) {
    const { original, target } = request, id = original.session.tree.launchId;
    if (!equal(target.round.role, { ...world, roleId: target.round.role.roleId }) || !equal(original.runtime.execution, local)) throw Error('Wrong version holder');
    const saved = await origin(id);
    if (!saved || !equal(saved.open.permit.binding.round.role, target.round.role) || !equal(saved.version, original.version)) throw Error('Missing original launch');
    const { pool } = await allocate.capacityFor(directory);
    const host = hosts.get(id);
    const identity = async () => {
      if (!host || !host.verified || host.closing || !equal(host.tree, original.session.tree)) throw Error('Original host unavailable');
      return challengeTree(localIpcPath(join(sockets, id), 'control.sock'), { kind: 'tree.challenge', tree: host.tree, challenge: randomUUID(),
        header: { ...host.header, requestId: randomUUID() } });
    };
    const inspect: Ports['inspect'] = async session => {
      const checkpoint = await readRecord<Checkpoint>(path(id, 'driver.json'));
      if (!checkpoint || !equal(session, original.session)) throw Error('Missing original checkpoint');
      const opened = currentOpening(checkpoint);
      if (opened?.kind !== 'driver.roundOpenedV2' || !equal(opened.session, session)) throw Error('Missing original runtime');
      const [proof, processes] = await Promise.all([identity(), readProcessSnapshot(directory)]);
      if (!proof.agent || !sameProcess(proof.agent, original.agent)) throw Error('Original process identity changed');
      const resources = vendorDescendants(processes, proof.proxy, proof.agent).map(process => ({
          kind: 'unknownWrite' as const, target, state: 'unconfirmed' as const, requestId: String(process.pid),
          sourceRef: JSON.stringify([id, process.pid, process.startedAtUnixMicros]) }));
      return { checkpoint, positions: proof.positions, resources, runtime: opened.runtime,
        ...(opened.resumeEvidence !== undefined && { resumeEvidence: opened.resumeEvidence }), loadedProgram: saved.version.executable,
        resume: checkpoint.resumableSession === target.vendorSessionId ? { state: 'supported', sourceRef: opened.sourceRef } : { state: 'unknown' } };
    };
    const service = sessionVersions(root, directory, pool, {
      verify, version: pinProgram, inspect,
      bootId: () => bootId(directory),
      async probe(ctx, version, runtime) {
        const driver = await declaration(ctx.versionRoot, runtime.driverId);
        return { compatible: driver.nativeResumeSetup === true && driver.readOnlyMcpAddress === true && equal(driver.build, version.build), sourceRef: JSON.stringify([version.build, version.executable.digest]),
          ...(driver.actualHostBuild && { actualHostBuild: driver.actualHostBuild }), ...(driver.actualDriverVersion && { actualDriverVersion: driver.actualDriverVersion }),
          actualExecutableVersion: ctx.executable.version };
      },
      async seal(cut) {
        const observed = await inspect(original.session);
        const status = checkpointBoundary(observed.checkpoint, original.session, target, observed.positions, observed.resources);
        const blocked = { state: 'blocked' as const, blockers: status.blockers, reason: 'checkpointChanged' };
        if (status.state !== 'active' || !equal(status.positions, cut.positions) || !equal(observed.runtime, original.runtime) ||
            !equal(observed.resumeEvidence, original.resumeEvidence) || !host) return blocked;
        const sealed = await hostRequest<boolean>(host.child, 'sealSession', 'sessionSealed', { target, positions: status.positions, through: observed.checkpoint.contiguousThrough });
        return sealed ? { state: 'sealed', sourceRef: inventoryKey([id, cut.handoffId, JSON.stringify(cut.positions)]), status } : blocked;
      },
      connect: (ctx, claim) => prepareVersionHost({ root, local, sockets, hosts, allocate, registerWakeHost, saved, enginePid, ctx, claim, target, registration, ...(request.systemPrompt !== undefined && { systemPrompt: request.systemPrompt }), environment: request.environment ?? {}, version: request.restore!.claim.version }),
    });
    switch (request.method) {
      case 'observe': return service.observe(original, target);
      case 'probe': return service.probe(request.version!, original);
      case 'release': {
        if (!equal(original, request.release?.original) || !equal(target, request.release?.target)) throw Error('Release identity changed');
        const receipt = await service.release(request.release!);
        if (receipt.state === 'released' && host && hosts.get(id) === host) {
          host.closing = true; host.child.kill?.('SIGTERM'); hosts.delete(id);
        }
        return receipt;
      }
      case 'restore': {
        if (!equal(original, request.restore?.original) || !equal(target, request.restore?.target)) throw Error('Restore identity changed');
        const result = await service.restore(request.restore!);
        const launchId = request.restore!.claim.tree.launchId;
        const candidate = hosts.get(launchId);
        if (result.state === 'vacant' && candidate && equal(candidate.tree, request.restore!.claim.tree)) {
          candidate.closing = true;
          candidate.child.kill?.('SIGTERM');
          hosts.delete(launchId);
        }
        if (result.state === 'restored') {
          const prepared = await origin(launchId);
          return { ...result, injectedNames: prepared?.injectedNames ?? [] };
        }
        return result;
      }
    }
  }
  async function replacement(tree: OpenRound['tree'], open: OpenRound) {
    const saved = await origin(tree.launchId);
    if (!saved || !equal(tree, saved.open.tree) || !equal(open.permit.binding.round.role, saved.open.permit.binding.round.role) ||
        open.permit.binding.accountRef !== saved.open.permit.binding.accountRef) throw Error('Prepared launch does not own this seat');
    await verify(saved.version.build);
    return { directory: join(root, versionDirectory(saved.version.build)), executable: saved.version.executable.path, legacySettings: saved.legacySettings };
  }
  return { register, replacement, offers, control, childStopMeasurement: (directory: string, world: WorldAddress, session: HostSession, runtime: RoundOpenedV2['runtime']) =>
    readChildStopMeasurement(root, hosts, verify, directory, world, session, runtime).catch(() => undefined) };
}
