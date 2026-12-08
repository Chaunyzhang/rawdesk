import { executorBuildVerifier } from './runtime/launcher.js';
import { validPeerToolPacket } from '@rawdesk/system-integrations/git/managed-tools';
import { segmentArchiver } from '@rawdesk/artifact-store/raw-segments';
import { join } from 'node:path';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import type { TreeChallenge } from '@rawdesk/contracts/tree';
import { peerStreams, receiveSegment } from './peer-streams.js';
import { executorSessionRpc } from './peer-rpc.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { WorldAddress, InstanceAddress, InstanceConfiguration } from '@rawdesk/contracts/base';
import { sameWorld, sameInstance } from '@rawdesk/contracts/devices';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { getValidator as driverValidator } from '@rawdesk/contracts/driver/validate';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import type { AuthenticatedExecutionLink } from '@rawdesk/contracts/devices/execution';
import type { LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { peerExecutor, type PeerLaunch, type PeerOpenContext } from './peer-executor.js';
import { officialPeerHost } from './peer-host.js';
import type { startPairing, PairOptions } from './pairing.js';
import type { DispatchHandler } from './host-dispatch.js';

type Pairing = Awaited<ReturnType<typeof startPairing>>;
type Writer = (world: WorldAddress, engineLaunchId: string, value: object, signal: AbortSignal) => Promise<unknown>;
const validLaunch = roundValidator('#/definitions/RemoteLaunchPermit') as (value: unknown) => value is PeerLaunch;
const validTree = roundValidator('#/definitions/TreeRef') as (value: unknown) => value is PeerLaunch['tree'];
const validRole = baseValidator('#/definitions/RoleAddress');
const validAccount = harnessValidator('#/definitions/RegisteredAccount');
const validSession = driverValidator('#/definitions/VendorRoundRef');

const executorOps: LanPorts['operations'] = {
  'execution.resumeStreams': { kind: 'command', version: 1 },
  'execution.approval': { kind: 'command', version: 1 },
  'execution.control': { kind: 'command', version: 1 },
  'execution.describe': { kind: 'query', version: 1 }, 'execution.openRound': { kind: 'command', version: 1 },
  'execution.lookup': { kind: 'query', version: 1 }, 'execution.release': { kind: 'command', version: 1 },
  'execution.accountProbe': { kind: 'query', version: 1 }
};
const peerRpcOperations = {
  'execution.rpc': { kind: 'command', version: 1 },
  'execution.rpcLookup': { kind: 'query', version: 1 },
  'execution.rpcLink': { kind: 'query', version: 1 },
} satisfies LanPorts['operations'];
type RpcWriter = {
  current(world: WorldAddress): string | undefined;
  call(world: WorldAddress, engineLaunchId: string, action: PeerRpcAction, value?: object): Promise<unknown>;
};
const worldOps: LanPorts['operations'] = { 'execution.managedTool': { kind: 'command', version: 1 }, 'execution.segment': { kind: 'chunk', version: 1 }, 'execution.roundCallback': { kind: 'command', version: 1 }, ...peerRpcOperations };
export function peerRoundRoute(endpoint: LocalEndpoint, versionRoot: string, pairing: () => Pick<Pairing, 'live' | 'request'> & Partial<Pick<Pairing, 'onLink' | 'chunk'>>) {
  let writer: Writer | undefined;
  let rpcWriter: RpcWriter | undefined;
  let rpc: ReturnType<typeof executorSessionRpc> | undefined;
  let activeWriter: ((id: string) => { engineLaunchId: string } | undefined) | undefined;
  const archiveRoot = join(endpoint.instanceRoot, 'archive');
  let archiver = segmentArchiver(archiveRoot);
  const shutdown = new AbortController();
  type Subject = Parameters<NonNullable<PairOptions['chunksReady']>>[0];
  const executors = new Map<string, Subject>();
  const observed = new WeakSet<AbortSignal>();
  function observeLink(live: NonNullable<ReturnType<Pairing['live']>>, local: InstanceAddress) {
    if (live.peer.mode !== 'executor' || observed.has(live.signal)) return;
    observed.add(live.signal);
    live.signal.addEventListener('abort', () => {
      for (const world of live.peer.allowedWorlds ?? []) {
        if (!sameInstance(world, local)) continue;
        const engine = activeWriter?.(world.worldId)?.engineLaunchId;
        if (engine) void writer?.(world, engine, { method: 'peerDisconnected', peer: { engineLaunchId: engine,
          execution: live.peer.address, connectionGeneration: live.connectionGeneration } }, shutdown.signal).catch(() => {});
      }
    }, { once: true });
  }
  type RemoteAttempt = { execution: InstanceAddress; connectionGeneration: number };
  async function writerReady(identity: WriterIdentity, list: (writer: WriterIdentity) => Promise<unknown>) {
    if (!writer) return;
    const { world, engineLaunchId } = identity;
    const { remoteAttempts: pending = [] } = await list(identity) as { remoteAttempts?: RemoteAttempt[] };
    if (!pending.length && !executors.size) return;
    const route = pairing();
    for (const attempt of pending) {
      const live = route.live(attempt.execution);
      if (live) observeLink(live, world);
      else await writer(world, engineLaunchId, { method: 'peerDisconnected', peer: { engineLaunchId, ...attempt } }, shutdown.signal);
    }
    await Promise.allSettled([...executors.values()].map(async subject => {
      const live = route.live(subject.peer.address);
      if (!live || !live.commandVersions['execution.resumeStreams'] || !live.peer.allowedWorlds?.some(allowed => sameWorld(allowed, world))) return;
      await route.request(live.peer, live.connectionGeneration, 'command', { protocolMajor: 1, commandId: randomUUID(),
        method: 'execution.resumeStreams', target: live.peer.address, params: { engineLaunchId } }, AbortSignal.any([live.signal, shutdown.signal, AbortSignal.timeout(30_000)]));
    }));
  }
  let runtime: ReturnType<typeof officialPeerHost> | undefined;
  function options(config: InstanceConfiguration): PairOptions {
    const { address: local, mode } = config;
    if (mode === 'executor') rpc = executorSessionRpc(endpoint.instanceRoot, local, versionRoot, () => {
      const route = pairing();
      return { ...route, onLink: route.onLink ?? (() => () => {}) };
    });
    const host = mode === 'executor' ? officialPeerHost(endpoint.instanceRoot, local, versionRoot, socketDirectory(endpoint), rpc, executorBuildVerifier(endpoint.instanceRoot)) : undefined;
    runtime = host;
    const executor = host && peerExecutor(endpoint.instanceRoot, local, host.run, host);
    const operations = host ? executorOps : worldOps;
    const channels = new Map<string, { subject: Subject; signal: AbortSignal }>();
    const started = new Map<string, { channel: AbortSignal; stop: AbortController; engine: string; finished: Promise<void>; retry: boolean }>();
    function callback(subject: Subject, launch: PeerLaunch, signal: AbortSignal, method: string, params: unknown) {
      const world = { ...subject.peer.address, worldId: subject.peer.worldId! };
      return pairing().request(subject.peer, subject.connectionGeneration, 'command', { protocolMajor: 1, commandId: randomUUID(),
        method: method === 'managedTool' ? 'execution.managedTool' : 'execution.roundCallback', target: world, params: { launch, method, params } }, signal);
    }
    async function startStreams(launch: PeerLaunch, recovering: boolean, engine?: string) {
      const world = { ...launch.header.sender, worldId: launch.permit.binding.round.role.worldId };
      const channel = channels.get(JSON.stringify([world.deviceId, world.instanceId, world.worldId]));
      if (!channel || !host) return;
      const { subject, signal } = channel;
      const route = pairing(), live = route.live(world);
      if (!route.chunk || !live?.commandVersions['execution.segment'] || signal.aborted || live.connectionGeneration !== subject.connectionGeneration) return;
      const id = launch.tree.launchId;
      const prior = started.get(id);
      if (prior?.channel === signal && (!engine || engine === prior.engine) && !prior.retry) return;
      prior?.stop.abort();
      const done = Promise.withResolvers<void>();
      const readers = { retry: false, finished: done.promise, channel: signal, stop: new AbortController(), engine: engine ?? launch.header.engineLaunchId };
      started.set(id, readers);
      const data = AbortSignal.any([signal, live.signal, readers.stop.signal]);
      const report = (method: string, params: unknown) => callback(subject, launch, data, method, params);
      let archiving = false;
      try {
        await prior?.finished;
        data.throwIfAborted();
        const resumed = recovering ? await report('resume', {}) as { request: TreeChallenge; active: boolean } : undefined;
        const request = resumed?.request;
        const h = request?.header ?? launch.header;
        data.throwIfAborted();
        if (engine && h.engineLaunchId !== engine) throw localFailure('HOST_OFFLINE');
        const link = { world, execution: local, engineLaunchId: h.engineLaunchId, connectionGeneration: subject.connectionGeneration,
          commandVersions: { ...live.commandVersions, 'execution.archiveAck': live.commandVersions['execution.segment'] } };
        readers.engine = h.engineLaunchId;
        const archive = (offline = false) => {
          data.throwIfAborted();
          archiving = true;
          host.archive(id, peerStreams(endpoint.instanceRoot, join(socketDirectory(endpoint), id), launch, link, data,
            (segment, bytes, stop) => route.chunk!(live.peer, subject.connectionGeneration, { protocolMajor: 1,
              commandId: segment.header.requestId, method: segment.kind, target: world, params: { segment } }, bytes, stop), offline));
        };
        if (request) {
          try { readers.retry = await host.resume(launch, link, request, resumed!.active, report, data, archive) === false; }
          catch (error) {
            data.throwIfAborted();
            await report('recoveryUnknown', {});
            throw error;
          }
        } else archive();
      } catch (error) {
        readers.retry = true;
        if (!archiving) { readers.stop.abort(); if (started.get(id) === readers) started.delete(id); }
        throw error;
      } finally { done.resolve(); }
    }
    return { chunksReady(subject, closed) {
      if (!host || !executor) {
        const key = JSON.stringify(subject.peer.address);
        executors.set(key, subject);
        const live = pairing().live(subject.peer.address);
        if (live) observeLink(live, local);
        closed.addEventListener('abort', () => { if (executors.get(key) === subject) executors.delete(key); }, { once: true });
        return;
      }
      if (subject.peer.mode !== 'world' || !subject.peer.worldId) return;
      const world = { ...subject.peer.address, worldId: subject.peer.worldId };
      const signal = AbortSignal.any([shutdown.signal, closed]);
      channels.set(JSON.stringify([world.deviceId, world.instanceId, world.worldId]), { subject, signal });
      void executor.originals(world).then(list => Promise.allSettled(list.map(launch => startStreams(launch, true)))).catch(() => {});
    }, ...(host && executor && { async metrics(world?: WorldAddress) {
      const sample = await host.metrics(world);
      return { ...sample, queuedLaunchIds: [...new Set([...sample.queuedLaunchIds, ...executor.pending()])] };
    } }), ...(rpc && { sessionRpc: rpc.local }), remote: { operations, async *deliver(_kind, wire, hello, signal, bytes) {
      const route = pairing();
      const live = route.live(hello.source.address);
      if (!live || !equal(live.peer, hello.source) || live.connectionGeneration !== hello.connectionGeneration) throw localFailure('HOST_OFFLINE');
      const p = wire.params as Record<string, any>;
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw localFailure('INVALID_ARGUMENT');
      if (!host || !executor) {
        if (Object.hasOwn(peerRpcOperations, wire.method)) {
          const world = wire.target as WorldAddress;
          if (!rpcWriter || !world.worldId || !sameInstance(world, local) || live.peer.mode !== 'executor' ||
              !live.peer.allowedWorlds?.some(allowed => sameWorld(allowed, world)))
            throw localFailure('ACCESS_DENIED', wire.commandId);
          const engineLaunchId = rpcWriter.current(world);
          if (!engineLaunchId) throw localFailure('HOST_OFFLINE', wire.commandId);
          if (wire.method === 'execution.rpcLink') {
            try { await rpcWriter.call(world, engineLaunchId, 'peerRpcLink'); }
            catch (reason) {
              if ((reason as { error?: { code?: string } })?.error?.code === 'INVALID_ARGUMENT')
                throw localFailure('PROTOCOL_UNSUPPORTED', wire.commandId);
              throw reason;
            }
            yield { engineLaunchId };
            return;
          }
          const link = { world, execution: live.peer.address, engineLaunchId, trustVersion: live.trustVersion,
            subject: { peer: live.peer, connectionGeneration: live.connectionGeneration }, connectionGeneration: live.connectionGeneration,
            commandVersions: Object.fromEntries(Object.entries(peerRpcOperations).map(([key, op]) => [key, op.version])) };
          if (p.frame?.originalRequestId !== wire.commandId) throw localFailure('INVALID_ARGUMENT', wire.commandId);
          yield await rpcWriter.call(world, engineLaunchId, wire.method === 'execution.rpc' ? 'peerRpc' : 'peerRpcLookup', { frame: p.frame, link });
          return;
        }
        const { launch, method, params } = p;
        if (!writer || live.peer.mode !== 'executor') throw localFailure('ACCESS_DENIED');
        const world = wire.target as WorldAddress;
        if (!sameInstance(world, local)) throw localFailure('ACCESS_DENIED');
        const engineLaunchId = activeWriter?.(world.worldId)?.engineLaunchId;
        if (!engineLaunchId) throw localFailure('HOST_OFFLINE');
        const peer = { world, execution: live.peer.address, engineLaunchId, subject: { peer: live.peer, connectionGeneration: live.connectionGeneration },
          trustVersion: live.trustVersion, connectionGeneration: live.connectionGeneration, commandVersions: live.commandVersions };
        const commit = (value: object) => writer!(world, engineLaunchId, value, signal);
        if (wire.method === 'execution.segment' && bytes) {
          const segment = p.segment;
          if (!segment || wire.commandId !== segment.header?.requestId) throw localFailure('INVALID_ARGUMENT');
          if (archiver.failed) archiver = segmentArchiver(archiveRoot);
          yield await receiveSegment(endpoint.instanceRoot, { ...peer, commandVersions: { 'execution.segment': 1 } }, segment, bytes,
            archived => commit({ method: 'archiveSegment', peer, params: { segment, archived } }), signal, archiver);
          return;
        }
        if (wire.method === 'execution.managedTool') {
          if (method !== 'managedTool' || !validPeerToolPacket(params) || !validLaunch(launch)) throw localFailure('INVALID_ARGUMENT');
          if (!rpcWriter || !sameWorld(launch.permit.binding.round.role, world) ||
              !sameInstance(launch.permit.binding.execution, peer.execution) || rpcWriter.current(world) !== engineLaunchId)
            throw localFailure('ACCESS_DENIED');
          yield await rpcWriter.call(world, engineLaunchId, 'peerManagedTool', { peer, launch, value: params });
          return;
        }
        if (wire.method !== 'execution.roundCallback' || !validLaunch(launch) || typeof method !== 'string' || !params || typeof params !== 'object' ||
            !['credentials', 'confirm', 'consume', 'report', 'failed', 'issuedIntervention', 'resume', 'reconnectCheckpoint', 'reconnectReport', 'retainedReport', 'recoveryUnknown'].includes(method) ||
            (method === 'failed' && typeof params.uncertain !== 'boolean')) throw localFailure('INVALID_ARGUMENT');
        if (!sameWorld(launch.permit.binding.round.role, world) || !sameInstance(launch.permit.binding.execution, live.peer.address))
          throw localFailure('ACCESS_DENIED');
        yield await commit({ launch, peer, method, params });
        return;
      }
      if (hello.source.mode !== 'world' || !hello.source.worldId) throw localFailure('ACCESS_DENIED');
      const world = { ...hello.source.address, worldId: hello.source.worldId };
      if (typeof p.engineLaunchId !== 'string' || !p.engineLaunchId) throw localFailure('INVALID_ARGUMENT');
      const link: AuthenticatedExecutionLink = { world, execution: local, engineLaunchId: p.engineLaunchId,
        connectionGeneration: live.connectionGeneration, commandVersions: Object.fromEntries(Object.entries(operations).map(([key, op]) => [key, op.version])) };
      // Retire the tree that last held a resumed vendor session, at open or when a refused open is looked up again.
      const retireSource = async (source: PeerLaunch, resume: NonNullable<PeerOpenContext['resume']>) => {
        const id = source.tree.launchId;
        // An exited tree has no proxy to seal its capture. Send what its spool still holds.
        const flushOffline = () => peerStreams(endpoint.instanceRoot, join(socketDirectory(endpoint), id), source,
          { ...link, commandVersions: { ...live.commandVersions, 'execution.archiveAck': live.commandVersions['execution.segment']! } },
          live.signal, (segment, bytes, stop) => route.chunk!(live.peer, live.connectionGeneration, { protocolMajor: 1,
            commandId: segment.header.requestId, method: segment.kind, target: world, params: { segment } }, bytes, stop), true).flush();
        await host.retireSource(source, resume, flushOffline);
        started.get(id)?.stop.abort();
        started.delete(id);
      };
      switch (wire.method) {
        case 'execution.resumeStreams':
          void Promise.allSettled((await executor.originals(world)).map(launch => startStreams(launch, true, p.engineLaunchId)));
          yield {}; return;
        case 'execution.approval':
          yield await host.approval(world, live.connectionGeneration, p.engineLaunchId, p); return;
        case 'execution.control': {
          if (!validTree(p.tree)) throw localFailure('INVALID_ARGUMENT');
          const original = await executor.admitted(world, p.tree.launchId);
          if (!original) throw localFailure('ACCESS_DENIED');
          yield await host.control(original, link, p, signal); return;
        }
        case 'execution.describe': yield await host.describe(p.account, p.model); return;
        case 'execution.lookup':
          if (!validLaunch(p.original)) throw localFailure('INVALID_ARGUMENT');
          yield await executor.lookup(link, p.original, true, retireSource); return;
        case 'execution.release':
          if (!validRole(p.seat?.role) || !Number.isSafeInteger(p.seat.occupancyGeneration) ||
              !Array.isArray(p.seat.trees) || !p.seat.trees.every((tree: unknown) => validTree(tree))) throw localFailure('INVALID_ARGUMENT');
          yield await executor.release(link, p.seat, async launch => {
            await host.retire(launch);
            started.get(launch.tree.launchId)?.stop.abort();
            started.delete(launch.tree.launchId);
          }); return;
        case 'execution.accountProbe':
          if (!validTree(p.probe?.tree) || !validSession(p.probe.session) || !validAccount(p.probe.account))
            throw localFailure('INVALID_ARGUMENT');
          if (!await executor.ownsProbe(world, p.probe.tree, p.probe.session.round, p.probe.account)) throw localFailure('ACCESS_DENIED');
          yield await host.probe(p.probe, world, signal); return;
        case 'execution.openRound': {
          const subject = { peer: live.peer, connectionGeneration: live.connectionGeneration };
          yield await executor.open(link, p.frame, p.context, live.signal, async (method, params) => {
            const result = await callback(subject, p.frame.launch, live.signal, method, params);
            if (method === 'consume' && result === 'consumed') void startStreams(p.frame.launch, false).catch(() => {});
            return result;
          }, retireSource);
          return;
        }
        default: throw localFailure('PROTOCOL_UNSUPPORTED');
      }
    } } };
  }
  function worldDispatch(bind: Writer, local: InstanceAddress, endpointFor: (id: string) => { engineLaunchId: string } | undefined): DispatchHandler {
    writer = bind; activeWriter = endpointFor;
    return async (p, socket, engineLaunchId) => {
      const stop = new AbortController();
      socket.once('close', () => stop.abort());
      try {
        const world = p.link?.world ?? p.world;
        const execution = p.link?.execution ?? p.execution;
        if (!world || !execution || !sameInstance(world, local) || endpointFor(world.worldId)?.engineLaunchId !== engineLaunchId)
          throw localFailure('ACCESS_DENIED');
        const route = pairing(), live = route.live(execution);
        if (!live || live.peer.mode !== 'executor' || (p.link && (p.link.connectionGeneration !== live.connectionGeneration ||
            p.link.trustVersion !== live.trustVersion || p.link.engineLaunchId !== engineLaunchId))) throw localFailure('HOST_OFFLINE');
        observeLink(live, local);
        const methods = { approval: 'execution.approval', control: 'execution.control', connect: 'execution.describe', open: 'execution.openRound', lookup: 'execution.lookup',
          release: 'execution.release', accountProbe: 'execution.accountProbe' };
        if (!Object.hasOwn(methods, p.method)) throw localFailure('PROTOCOL_UNSUPPORTED');
        const method = methods[p.method as keyof typeof methods];
        const args = p.method === 'approval' ? p.query : p.method === 'control' ? { tree: p.tree, round: p.round, action: p.action, requestId: p.requestId, frame: p.frame, session: p.session, runtime: p.runtime } : p.method === 'connect' ? { account: p.account, model: p.model } : p.method === 'open' ? { frame: p.frame, context: p.context } :
          p.method === 'lookup' ? { original: p.original } : p.method === 'release' ? { seat: p.seat } : { probe: p.probe };
        const result = p.method === 'connect' && !p.account ? {} : await route.request(live.peer, live.connectionGeneration,
          executorOps[method]!.kind === 'query' ? 'query' : 'command', { protocolMajor: 1, commandId: randomUUID(), target: execution, method,
            params: { ...args, engineLaunchId } }, p.method === 'approval' ? AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]) : stop.signal);
        const value = p.method === 'approval' ? { ...(result as object), peer: { world, execution, engineLaunchId,
          connectionGeneration: live.connectionGeneration, trustVersion: live.trustVersion, subject: { peer: live.peer, connectionGeneration: live.connectionGeneration } } } : p.method === 'connect' ? { ...(result as object), accountRef: p.accountRef, world, execution, engineLaunchId,
          connectionGeneration: live.connectionGeneration, trustVersion: live.trustVersion, commandVersions: live.commandVersions,
          subject: { peer: live.peer, connectionGeneration: live.connectionGeneration } } : result;
        socket.end(JSON.stringify({ value }) + '\n');
      } catch (error) { if (!socket.destroyed) socket.end(JSON.stringify({ error: (error as any)?.error ?? localFailure('EFFECT_UNKNOWN').error }) + '\n'); }
    };
  }
  function reconnect(local: { reattach(writer: WriterIdentity): Promise<void>; reconnectHosts(): Promise<void> },
    writers: ReadonlyMap<string, WriterIdentity>, list: (writer: WriterIdentity) => Promise<unknown> = async () => ({})) {
    return { async reattach(writer: WriterIdentity) {
      await Promise.all([local.reattach(writer), writerReady(writer, list)]);
    }, async reconnectHosts() {
      await Promise.all([local.reconnectHosts(), ...[...writers.values()].map(w => writerReady(w, list))]);
    } };
  }
  return { options, worldDispatch, reconnect, rpcWriter(bind: RpcWriter) { rpcWriter = bind; },
    start() { if (rpc && pairing().onLink) rpc.start(); },
    close() { shutdown.abort(); rpc?.close(); runtime?.detach(); return archiver.close(); } };
}

export type PeerRpcAction = 'peerManagedTool' | 'peerRpc' | 'peerRpcLookup' | 'peerRpcLink';

export function activePeerRpcWriter(writers: ReadonlyMap<string, WriterIdentity>, transfers: ReadonlyMap<string, unknown>,
  endpointFor: (worldId: string) => { engineLaunchId: string } | undefined,
  writerCall: (writer: WriterIdentity, action: PeerRpcAction, value?: unknown) => Promise<unknown>) {
  function active({ worldId }: WorldAddress) {
    if (transfers.has(worldId)) return;
    const writer = writers.get(worldId);
    if (writer && endpointFor(worldId)?.engineLaunchId === writer.engineLaunchId) return writer;
  }
  return {
    current(world: WorldAddress) { return active(world)?.engineLaunchId; },
    call(world: WorldAddress, launch: string, action: PeerRpcAction, value?: object) {
      const writer = active(world);
      if (!writer || writer.engineLaunchId !== launch) throw localFailure('HOST_OFFLINE');
      return writerCall(writer, action, value);
    },
  };
}
