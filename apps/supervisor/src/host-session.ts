import { transferLiveTree } from './host-recycle.js';
import { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { type EventEmitter, once } from 'node:events';
import { rmSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { EngineEndpointRegistration, InstanceAddress, WorldAddress } from '@rawdesk/contracts/base';
import { sameWorld } from '@rawdesk/contracts/devices';
import type { DriverHandshake, HostSession as DriverHostSession, RoundOpenedV2 } from '@rawdesk/contracts/driver';
import type { OpenRound, SendEvidence } from '@rawdesk/contracts/harness';
import type { TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import type { BuildRef, ProxyWatermark, WriterIdentity } from '@rawdesk/contracts/update';
import { localIpcPath, localFailure } from '@rawdesk/device-transport/local';
import type { openDevInstance } from './dev-instance.js';
import { attachDriver } from './host-reconnect.js';
import { hostStreams } from './host-streams.js';
import { sameSeat, type hostTools } from './host-tools.js';
import type { hostTrees } from './host-trees.js';
import { readRecord } from './inventory.js';
import type { WriterCall } from './runtime/engine-control.js';
import { versionDirectory } from './runtime/launcher.js';
import type { resolveWorkspace } from './start-tree.js';

export type { OpenRound };
type OriginalOpen = { tree: OpenRound['tree']; permit: OpenRound['permit']; requestId: string; digest: string };

export async function readOriginalAdmission(root: string, original: OriginalOpen) {
  const saved = await readRecord<{ tree: OpenRound['tree']; host?: { driverLaunchId: string };
    admission?: { permit: OpenRound['permit']; requestId: string; digest: string; receipt: SendEvidence } }>(
    join(root, 'trees', original.tree.launchId, 'driver.json'));
  const entry = saved?.admission;
  if (entry && isDeepStrictEqual(saved.tree, original.tree) && isDeepStrictEqual(entry.permit, original.permit) &&
      entry.requestId === original.requestId && entry.digest === original.digest &&
      entry.receipt?.sourceRef && (entry.receipt.state === 'notSent' ? entry.receipt.sourceRef === entry.requestId :
        entry.receipt.state === 'possiblySent' || entry.receipt.state === 'vendorAccepted'))
    return { receipt: entry.receipt, driverLaunchId: saved.host?.driverLaunchId };
}

export type WorkerSeat = Pick<OpenRound['permit']['binding']['round'], 'role' | 'occupancyGeneration'>;
export interface HostPeer extends EventEmitter {
  pid?: number | undefined; connected: boolean;
  send(message: object, done?: (error: Error | null) => void): unknown;
  disconnect(): void;
  kill?(signal: NodeJS.Signals): boolean;
  unref?(): void;
  channel?: { unref(): void } | null | undefined;
}
export interface Host {
  observation?: unknown;
  versionRoot?: string;
  vendor?: import('./vendor-hosts.js').VendorAllocation;
  child: HostPeer; socket?: Socket; header: OpenRound['header']; seat: WorkerSeat;
  tree: OpenRound['tree']; registration: EngineEndpointRegistration; generation: number; verified: boolean;
  open: Pick<OpenRound, 'permit' | 'tree' | 'header'>; environment: NodeJS.ProcessEnv; credentialNames: Record<string, string>;
  superseded?: () => void;
  start?: Promise<unknown>; closing?: boolean; finish?: () => Promise<unknown>;
  handoff?: { identity?: TreeIdentityReport; writer: WriterIdentity; challenge: DriverHandshake; proxy: ProxyWatermark;
    link: { local: InstanceAddress; peer: InstanceAddress; engineLaunchId: string; connectionGeneration: number } };
}

export function hostObservationRequest(host: Host) {
  return { round: host.open.permit.binding.round, tree: host.tree, connectionGeneration: host.generation,
    engineLaunchId: host.registration.engineLaunchId };
}

export type OriginalDispatch = {
  meterSource?: { tree: OpenRound['tree']; checkpoint: string };
  resume?: { vendorSessionId: string; generation: number };
  lines: AsyncIterator<string>; workspace: Awaited<ReturnType<typeof resolveWorkspace>>; config: object;
  enginePid?: number; ownership?: import('@rawdesk/contracts/devices/execution').TreeOwnership; challenge: TreeChallenge; wrapperPath: string;
};

export type HostMessage = { method: string; id: string; params: Record<string, unknown> };
export interface HostSession {
  current: Host;
  previous: Host | undefined;
  original: OriginalDispatch | undefined;
  versionRoot: string;
  dir: string;
  send(message: object): void;
  opened(): void;
  opening?(): boolean;
  beginOpenFailure?(): void;
  handedOver(): boolean;
  reportLoss(reason: string, observation: unknown, source: ReturnType<typeof hostObservationRequest>): Promise<unknown>;
  releaseOpen(): Promise<void>;
  takeReaders(): void;
  finish(): Promise<void>;
}
export type HostMessageHandler = (session: HostSession, message: HostMessage) => void | Promise<void>;

export function hostSessions(deps: {
  instanceRoot: string; sockets: string; local: InstanceAddress; hosts: Map<string, Host>;
  writers: Map<string, WriterIdentity>; transfers: Map<string, PromiseWithResolvers<WriterIdentity>>;
  development: ReturnType<typeof openDevInstance> | undefined; stopping(): boolean;
  writerCall: WriterCall; tools: ReturnType<typeof hostTools>;
  releaseSeatTree: ReturnType<typeof hostTrees>['releaseSeatTree']; retire(launchId: string): void;
  messages: ReadonlyMap<string, HostMessageHandler>; onError(error: unknown): void;
}) {
  const { instanceRoot, sockets, local, hosts, writers, transfers, development, stopping,
    writerCall, tools, releaseSeatTree, retire, messages, onError } = deps;
  return async function serveHost(current: Host, previous: Host | undefined, versionRoot: string, original?: OriginalDispatch) {
    const { child: host, socket, tree: { launchId }, seat: { role }, open, registration } = current;
    const dir = join(sockets, launchId);
    const bridgeSocket = localIpcPath(dir, 'git.sock');
    const send = (message: object) => socket?.write(JSON.stringify(message) + '\n');
    const done = Promise.withResolvers<void>();
    previous?.superseded?.();
    current.superseded = done.resolve;
    hosts.set(launchId, current);
    const handedOver = () => {
      const writer = writers.get(role.worldId);
      return !!current.handoff || transfers.has(role.worldId) || (writer !== undefined && writer.engineLaunchId !== registration.engineLaunchId);
    };
    let reportedGeneration: number | undefined;
    async function reportLoss(reason: string, observation: unknown, source = hostObservationRequest(current)) {
      reportedGeneration = source.connectionGeneration;
      const original = observation ?? await currentCall('registerHostObservation', source);
      if (original) return currentCall('markUnconfirmed', { observation: original, reason });
    }
    const disconnected = () => {
      if (reportedGeneration !== current.generation && !current.closing && hosts.get(launchId) === current && handedOver())
        void reportLoss('已与接回的宿主失去连接', current.observation).catch(onError);
    };
    let opening = !!original;
    let failingOpen = false;
    let failedRelease: Promise<void> | undefined;
    const releaseOpen = () => failedRelease ??= releaseSeatTree({ ...current.seat, tree: current.tree }).catch(onError);
    const closed = () => {
      done.resolve();
      disconnected();
      if (failingOpen) return;
      if (opening && !current.closing && !socket?.writableEnded && hosts.get(launchId) === current) void releaseOpen();
      if (failedRelease) void failedRelease.then(() => socket?.end());
      else socket?.end();
    };
    // A reused host already has an exit listener which removes the registration.
    host.prependOnceListener('exit', closed);
    host.once('disconnect', disconnected);
    host.once('error', closed);
    if (development && !previous && host instanceof ChildProcess) {
      // The seat is visible to closeWorker while the detached child's identity is being saved.
      try {
        const recording = development.recordHost(host.pid!, versionRoot);
        current.start = recording;
        const forget = await recording;
        if (host.exitCode !== null || host.signalCode !== null) {
          await forget();
          throw localFailure('HOST_OFFLINE');
        }
        host.once('exit', () => { void forget().catch(onError); });
        if (stopping() || current.closing) throw localFailure('HOST_OFFLINE');
      } catch (error) {
        host.kill('SIGKILL');
        if (hosts.get(launchId) === current) hosts.delete(launchId);
        throw error;
      }
    }
    // The next round on the same seat inherits the calls of the last one, including its background subagents'.
    if (previous && sameSeat(previous.open.permit.binding.round, open.permit.binding.round)) tools.adopt(previous, current);
    if (!previous) {
      const bridge = createServer(peer => {
        peer.on('error', () => peer.destroy());
        const active = hosts.get(launchId);
        if (!active) { peer.destroy(); return; }
        void tools.serveTool(peer, active).catch(error => peer.end(JSON.stringify({ exitCode: 1,
          reason: error instanceof Error ? error.message : '受管工具无法核对原动作。' }) + '\n'));
      });
      if (!original && process.platform !== 'win32') rmSync(bridgeSocket, { force: true });
      bridge.listen(bridgeSocket);
      await once(bridge, 'listening');
      bridge.unref();
      host.once('exit', () => {
        bridge.close();
        tools.forgetHost(host);
        if (hosts.get(launchId)?.child === host) hosts.delete(launchId);
        retire(current.header.engineLaunchId);
      });
    }
    async function currentCall<T>(action: string, value: unknown): Promise<T> {
      const worldId = role.worldId;
      const writer = await (transfers.get(worldId)?.promise ?? writers.get(worldId));
      if (!writer) throw localFailure('HOST_OFFLINE');
      return writerCall(writer, action, value) as Promise<T>;
    }
    const streams = hostStreams({ current, hosts, instanceRoot, dir, local, send, currentCall, onError });
    const session: HostSession = {
      current, previous, original, versionRoot, dir, send, handedOver, reportLoss, releaseOpen, opening: () => opening,
      beginOpenFailure: () => { failingOpen = true; },
      opened() {
        opening = false;
        if (original) current.vendor?.onRecycle(transferLiveTree(current, original, {
          directory: versionRoot, root: instanceRoot, sockets, local, writerCall, reportLoss,
          writer: () => writers.get(role.worldId), owns: () => hosts.get(launchId) === current && !current.closing && !stopping(),
        }));
      }, takeReaders: streams.takeReaders, finish: streams.finish,
    };
    const forward = async (message: HostMessage) => {
      if (hosts.get(launchId) !== current || current.closing) return;
      await messages.get(message.method)?.(session, message);
    };
    host.on('message', forward);
    function unlisten() {
      streams.unlisten();
      host.off('message', forward);
      host.off('exit', closed);
      host.off('disconnect', disconnected);
      host.off('error', closed);
    }
    if (!original || !socket) {
      void done.promise.then(unlisten);
      try { await attachDriver(local, current); } catch (error) { done.resolve(); host.disconnect(); throw error; }
      return;
    }
    try {
      const { challenge, config, workspace, lines, wrapperPath } = original;
      host.send({
        method: 'open', open, challenge, registration, config, wrapperPath, credentialNames: current.credentialNames,
        ...(original.meterSource && { meterSource: original.meterSource }), ...(original.resume && { resume: original.resume }),
        ...workspace, sockets: dir, checkpoint: join(instanceRoot, 'trees', launchId, 'driver.json')
      });
      for (; ;) {
        const line = await lines.next();
        if (line.done) break;
        const reply = JSON.parse(line.value);
        if (reply.method === 'sealed') {
          streams.sealed(reply);
        } else if (host.connected) host.send(reply);
      }
      if (current.verified && host.connected && hosts.get(launchId) === current) {
        // The host can outlive this engine. Its original checkpoint and outstanding
        // requests still need this IPC handler when the supervisor registers a writer.
        if (!current.handoff) host.send({ method: 'disconnect' });
        host.unref?.();
        host.channel?.unref();
        await done.promise;
      }
    } finally { unlisten(); }
    if (host.connected && hosts.get(launchId)?.socket === socket) host.send({ method: 'disconnect' });
    host.unref?.();
    host.channel?.unref();
  };
}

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
// tested combination leaves the feature unknown.
export async function readChildStopMeasurement(root: string, hosts: ReadonlyMap<string, Host>,
  verify: (build: BuildRef) => Promise<unknown>, directory: string, world: WorldAddress,
  session: DriverHostSession, runtime: RoundOpenedV2['runtime']) {
  const host = hosts.get(session.tree.launchId);
  if (!host?.verified || host.closing || !isDeepStrictEqual(host.tree, session.tree) || !sameWorld(host.seat.role, world)) return;
  directory = host.versionRoot ?? directory;
  type Checkpoint = { host?: { driverLaunchId: string }; admission?: { opened?: Omit<RoundOpenedV2, 'header'> } };
  const saved = await readRecord<Checkpoint>(join(root, 'trees', host.tree.launchId, 'driver.json'));
  const raw = saved?.admission?.opened;
  const opened = raw?.kind === 'driver.roundOpenedV2'
    ? { ...raw, ...(saved?.host && { session: { ...raw.session, driverLaunchId: saved.host.driverLaunchId } }) }
    : undefined;
  if (!opened || !isDeepStrictEqual(opened.session, session) || !isDeepStrictEqual(opened.runtime, runtime)) return;
  const manifest = await readRecord<{ manifest: { build: BuildRef } }>(join(directory, 'build-manifest.json'));
  const build = manifest?.manifest.build;
  if (!build || runtime.actualHostBuild !== build.buildId || (await realpath(join(root, versionDirectory(build)))) !== await realpath(directory)) return;
  await verify(build);
  type Sample = { runtime: typeof runtime; feature: string; state: string; sourceRef: string };
  const samples = await readRecord<Sample[]>(join(directory, 'subagent-stop-measurements.json'));
  return samples?.find(s => isDeepStrictEqual(s.runtime, runtime) && s.feature === 'subagent.independentStop' &&
    ['supported', 'unsupported'].includes(s.state) && typeof s.sourceRef === 'string' && s.sourceRef.length);
}
