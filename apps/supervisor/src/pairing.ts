import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import type { WorldAddress, InstanceAddress, InstanceConfiguration, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { sameInstance, type DeviceCapabilities, type DeviceObservation, type PeerIdentity, type StatusParams } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { deviceRoutes, deviceSnapshot, type RegisteredPeer } from '@rawdesk/devices/routes';
import { createLanNode, type Exchange, type LanPorts } from '@rawdesk/device-transport/lan';
import { pairAddress, spkiFingerprint, type DeviceIdentityPort, type DialStream } from '@rawdesk/device-transport/pair-channel';
import { localFailure, type LocalEndpoint } from '@rawdesk/device-transport/local';
import {
  listPortsMethod, previewBinding, previewOperations, readListenerSnapshot,
  servePortPreview, type portPreviewHost, type PreviewChannel, type PreviewExchange,
} from '@rawdesk/device-transport/port-preview';
import { openDeviceTrust } from './device-trust.js';
import { readInventory } from './inventory.js';
import { cleanDeviceName, deviceNames, type DeviceNames } from './device-name.js';
import { announcePairing } from './pairing-discovery.js';
import { pairingCodes } from './pairing-code.js';

function configFile<T>(root: string, name: string): T | undefined {
  try { return JSON.parse(readFileSync(join(root, name), 'utf8')); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}
export function instanceConfiguration(endpoint: LocalEndpoint, address: InstanceAddress,
  env: Record<string, string | undefined> = process.env): InstanceConfiguration {
  const config = configFile<InstanceConfiguration>(endpoint.instanceRoot, 'instance-config.json') ??
    { address, kind: address.instanceId === 'prod' ? 'production' : 'test', mode: 'world' };
  if (!baseValidator('#/definitions/InstanceConfiguration')(config) || !equal(config.address, address) ||
    (env.RAWDESK_INSTANCE_MODE !== undefined && env.RAWDESK_INSTANCE_MODE !== config.mode))
    throw localFailure('INSTANCE_MISMATCH');
  return config;
}

export async function runInstanceMode(config: InstanceConfiguration, world: () => Promise<void>, executor: () => Promise<void>) {
  await (config.mode === 'executor' ? executor() : world());
}

interface PairSettings {
  host: string; port: number; loopback?: boolean; announce?: boolean; worldId?: string; allowedWorlds?: WorldAddress[];
}
export interface PairOptions {
  identity?: DeviceIdentityPort; settings?: PairSettings; dial?: DialStream;
  metrics?(world?: WorldAddress): Promise<Pick<DeviceObservation, 'availableMemoryBytes' | 'activeSessions' | 'reservedBytes' | 'queuedLaunchIds' | 'logins'>>;
  sessionRpc?(request: WireCommandEnvelope, source: InstanceAddress, signal: AbortSignal): Promise<unknown>;
  chunksReady?: LanPorts['chunksReady'];
  remote?: Pick<LanPorts, 'operations' | 'deliver'>;
  worldRemote?: Pick<LanPorts, 'operations' | 'deliver'>;
  requiredPeerOperations?(peer: PeerIdentity, required: readonly string[]): readonly string[];
  bindListener?: (listener: ReturnType<typeof createLanNode>, host: string, port: number) => Promise<number>
  names?: DeviceNames;
}
type Snapshot = { peers: RegisteredPeer[]; watermark: number };
const reads = ['devices.status', 'devices.capabilities'];
const changes = ['owner.challenge', 'devices.pair', 'devices.unpair'];
const valid = getValidator();
const validObservation = getValidator('#/definitions/DeviceObservation');
const validPeer = getValidator('#/definitions/PeerIdentity');
const workspaceOperations = [
  'workspaces.routeRead', 'workspaces.routeWrite', 'workspaces.copyOpen', 'workspaces.copyBlock',
  'workspaces.copyStatus', 'workspaces.copyFinish', 'workspaces.copyApply',
] as const;
export const executorDeliveryOperations = ['execution.deliveryManifest', 'execution.deliveryBlock', 'execution.deliveryReceived'] as const;
const worldExecutionOperations = [
  'execution.managedTool', 'execution.segment', 'execution.roundCallback',
  'execution.rpc', 'execution.rpcLookup', 'execution.rpcLink',
] as const;
const executorExecutionOperations = [
  'execution.resumeStreams', 'execution.approval', 'execution.control', 'execution.describe',
  'execution.openRound', 'execution.lookup', 'execution.release', 'execution.accountProbe',
] as const;

export async function startPairing(endpoint: LocalEndpoint, config: InstanceConfiguration, options: PairOptions = {},
  previewHost?: ReturnType<typeof portPreviewHost>) {
  const { address, mode } = config;
  const device = mode === 'executor' ? openDeviceTrust(endpoint) : undefined;
  const settings = options.settings ?? configFile<PairSettings>(endpoint.instanceRoot, 'pairing.json');
  const namesStartup = new AbortController();
  const routes = deviceRoutes(), codes = pairingCodes(),
    names = options.names ?? deviceNames(endpoint.instanceRoot, { signal: namesStartup.signal });
  const pending = new Map<string, Exchange>();
  let node: ReturnType<typeof createLanNode> | undefined, self: PeerIdentity | undefined, port: number | undefined;
  let discovery: Awaited<ReturnType<typeof announcePairing>> | undefined;
  let worldIds: (() => string[]) | undefined;
  let writerCall: ((id: string, value: object) => Promise<any>) | undefined;
  function worldCall(value: object, id = settings?.worldId) {
    if (!id || !writerCall) throw localFailure('HOST_OFFLINE');
    return writerCall(id, value);
  }
  let observationsCommitted = Promise.resolve();
  function publish(item: DeviceObservation, displayOnly = false) {
    if (device) return Promise.resolve();
    const update = observationsCommitted.then(() => worldCall({ action: 'changed', observation: item, ...(displayOnly && { displayOnly: true }) }));
    observationsCommitted = update.catch(() => { });
    return update;
  }
  // A peer that answers devices.name reports its name once the link is up. Older peers do not, and keep none.
  // Name updates are display-only and must not trigger artifact/mail link resets.
  async function learnName(peer: PeerIdentity, binding: { connectionGeneration: number; trustVersion: number }) {
    const link = node?.control(peer);
    if (!node || !link || link.connectionGeneration !== binding.connectionGeneration ||
        link.trustVersion !== binding.trustVersion || link.commandVersions['devices.name'] !== 1) return;
    const reply = await node.request(peer, 'query', { protocolMajor: 1, commandId: randomUUID(), method: 'devices.name',
      target: peer.address, params: {} }, undefined, undefined, binding.connectionGeneration) as { name?: unknown } | undefined;
    const name = cleanDeviceName(reply?.name);
    const item = name && routes.named(peer, binding.connectionGeneration, binding.trustVersion, name);
    if (!item) return;
    notify();
    await publish(item, true);
  }
  async function snapshot(id?: string): Promise<Snapshot> {
    if (device) return device.snapshot();
    await observationsCommitted;
    if (id) return worldCall({ action: 'snapshot' }, id);
    const ids = worldIds?.() ?? (settings?.worldId ? [settings.worldId] : []);
    const pages: Snapshot[] = await Promise.all(ids.map(worldId => worldCall({ action: 'snapshot' }, worldId)));
    return { peers: pages.flatMap(page => page.peers), watermark: pages.reduce((sum, page) => sum + page.watermark, 0) };
  }
  const operations = {
    'devices.status': { kind: 'query', version: 1 }, 'devices.capabilities': { kind: 'query', version: 1 },
    'devices.name': { kind: 'query', version: 1 },
    'pairing.probe': { kind: 'query', version: 1 }, 'pairing.watchStatus': { kind: 'subscription', version: 1 }
  } as const;
  const worldRemote = mode === 'world' ? options.worldRemote : undefined;
  const available = { ...options.remote?.operations, ...worldRemote?.operations, ...operations };
  const versions = Object.fromEntries(Object.entries(available).map(([k, op]) => [k, op.version]));
  function capabilities(): DeviceCapabilities {
    return {
      address, nativeVmEmbedding: false, observedAtMs: Date.now(), commandVersions: node ? versions : {},
      reason: node ? 'selfManagedVm' : 'pairingUnconfigured'
    };
  }
  const linkListeners = new Set<(peer: PeerIdentity, generation: number, online: boolean) => void>();
  const listeners = new Set<() => void>();
  const notify = () => { for (const fn of listeners) fn(); };
  async function read(wire: WireCommandEnvelope, remote?: PeerIdentity, worldId?: string, signal?: AbortSignal) {
    if (!valid(wire)) throw localFailure('INVALID_ARGUMENT');
    if (device && wire.target.worldId !== undefined) throw localFailure('INSTANCE_MISMATCH', wire.commandId);
    const params = wire.params as StatusParams;
    if (remote && params.peer && !sameInstance(params.peer, remote.address)) throw localFailure('ACCESS_DENIED');
    if (wire.method === 'devices.capabilities' && (!params.peer || sameInstance(params.peer, address))) return capabilities();
    const { peers, watermark } = await snapshot(wire.target.worldId ?? worldId ?? (remote ? settings?.worldId : undefined));
    if (wire.method === 'devices.capabilities') {
      const row = peers.find(item => item.paired && sameInstance(item.peer.address, params.peer!));
      if (!row || !node || remote) throw localFailure('HOST_OFFLINE', wire.commandId);
      return node.request(row.peer, 'query', { ...wire, target: row.peer.address, params: {} }, undefined, signal);
    }
    // A persisted online sample from a previous guardian is no evidence of a live socket in this one.
    const live = routes.observations().map(({ name, ...item }) => remote || name === undefined ? item : { ...item, name });
    return deviceSnapshot(wire.target, params, remote ? peers.filter(p => sameInstance(p.peer.address, remote.address)) : peers,
      watermark, !device && (wire.target.worldId ?? worldId ?? settings?.worldId) !== settings?.worldId ? [] : live);
  }
  const ports: LanPorts = {
    async read(peer) {
      if (!device) return worldCall({ action: 'read', peer });
      const row = device.read(peer);
      return row && { ...row.subject, paired: row.paired, version: row.version };
    },
    reconnect: (subject, world) => device ? device.reconnect(subject, world) : worldCall({ action: 'reconnect', subject, world }),
    require: (subject, world, binding) => device ? device.requirePeer(subject, world, binding) : worldCall({ action: 'require', subject, world, binding }),
    async exchange(code, subject) {
      const exchange = device ? device.exchange(code, subject) : codes.exchange(code, subject);
      if (!device) await worldCall({ action: 'observe', exchange });
      pending.set(exchange.pairingId, exchange);
      return exchange;
    },
    async observe(exchange) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(exchange.pairingId)) throw localFailure('INVALID_ARGUMENT');
      if (device) device.observe({ ...exchange, pairingId: exchange.pairingId as ReturnType<typeof randomUUID> }); else await worldCall({ action: 'observe', exchange });
      pending.set(exchange.pairingId, exchange);
    },
    async disconnect(peer, pairingId) {
      pending.delete(pairingId);
      if (device) device.disconnect(peer, pairingId); else await worldCall({ action: 'disconnect', peer, pairingId });
    },
    ...(options.chunksReady && { chunksReady: options.chunksReady }),
    changed(subject, binding, online) {
      const item = routes.observed(subject.peer, binding.connectionGeneration, binding.trustVersion, online ? 'online' : 'offline');
      notify();
      for (const notifyLink of linkListeners) notifyLink(subject.peer, binding.connectionGeneration, online);
      if (item) void publish(item).catch(() => { });
      if (online) void learnName(subject.peer, binding).catch(() => { });
    },
    operations: available,
    requiredPeerOperations(peer) {
      const required: string[] = [];
      if (peer.mode === 'world' && worldRemote) required.push(...Object.keys(worldRemote.operations));
      if (Object.hasOwn(available, 'workspaces.routeRead')) required.push(...workspaceOperations);
      if (Object.hasOwn(available, listPortsMethod)) required.push(...Object.keys(previewOperations));
      if (mode === 'world' && peer.mode === 'executor' && Object.hasOwn(available, 'execution.roundCallback'))
        required.push(...executorExecutionOperations);
      if (mode === 'executor' && peer.mode === 'world' && Object.hasOwn(available, 'execution.openRound'))
        required.push(...worldExecutionOperations);
      return options.requiredPeerOperations ? options.requiredPeerOperations(peer, required) : required;
    },
    async *deliver(kind, wire, hello, signal, bytes) {
      if (worldRemote && Object.hasOwn(worldRemote.operations, wire.method) && !Object.hasOwn(operations, wire.method)) {
        yield* worldRemote.deliver(kind, wire, hello, signal, bytes);
        return;
      }
      if (!Object.hasOwn(operations, wire.method) && options.remote) {
        yield* options.remote.deliver(kind, wire, hello, signal, bytes);
        return;
      }
      if (wire.method === 'pairing.probe') {
        if (Object.keys(wire.params).length) throw localFailure('INVALID_ARGUMENT');
        if (options.metrics) {
          const world = hello.source.mode === 'world' && hello.source.worldId ?
            { ...hello.source.address, worldId: hello.source.worldId } : undefined;
          yield await options.metrics(world);
          return;
        }
        const inventory = await readInventory(endpoint.instanceRoot);
        yield { availableMemoryBytes: freemem(), ...(inventory.length === 0 && { activeSessions: 0 }) };
      } else if (wire.method === 'devices.name') {
        if (Object.keys(wire.params).length) throw localFailure('INVALID_ARGUMENT');
        yield { ...names.read(wire.commandId), revisions: [] };
      } else if (wire.method === 'pairing.watchStatus') {
        let wake = Promise.withResolvers<void>();
        const changed = () => wake.resolve();
        listeners.add(changed); signal.addEventListener('abort', changed);
        try {
          while (!signal.aborted) {
            yield await read({ ...wire, method: 'devices.status' }, hello.source, undefined, signal);
            await wake.promise; wake = Promise.withResolvers<void>();
          }
        } finally { listeners.delete(changed); signal.removeEventListener('abort', changed); }
      } else yield await read(wire, hello.source, undefined, signal);
    },
  };
  try {
    if (settings) {
      const loopback = ['127.0.0.1', '::1'].includes(settings.host);
      if (config.kind === 'test' && (!loopback || !settings.loopback)) throw localFailure('ACCESS_DENIED');
      let identity = await options.identity?.open();
      if (!identity && config.kind === 'test' && settings.loopback && loopback) {
        const key = createPrivateKey(readFileSync(join(endpoint.instanceRoot, 'test-device-key.pem')));
        const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' });
        identity = { key, publicKey, fingerprint: spkiFingerprint(publicKey) };
      }
      if (!identity) throw localFailure('HOST_OFFLINE');
      self = {
        address, mode, fingerprint: identity.fingerprint, ...(mode === 'world'
          ? { worldId: settings.worldId! } : { allowedWorlds: settings.allowedWorlds ?? [] })
      };
      node = createLanNode(self, identity, ports, options.dial);
      port = await (options.bindListener ? options.bindListener(node, settings.host, settings.port) : node.listen(settings.host, settings.port));
      if (settings.announce && config.kind === 'production' && !loopback) discovery = await announcePairing(settings.host, port);
    }
  } catch (e) { namesStartup.abort(); await node?.close(); device?.close(); await names.ready; throw e; }
  await names.ready;
  function candidateUrl(input: unknown) {
    const url = pairAddress(input);
    if (config.kind === 'test' && (!settings?.loopback || !['127.0.0.1', '[::1]'].includes(url.hostname)))
      throw localFailure('ACCESS_DENIED');
    return url.href;
  }
  async function candidate(input: unknown, signal?: AbortSignal) {
    const url = candidateUrl(input);
    if (!node) throw localFailure('HOST_OFFLINE');
    return node.candidate(url, signal);
  }
  async function previewRoute(target: InstanceAddress): Promise<{ generation: number; exchange: PreviewExchange }> {
    if (!previewHost) throw localFailure('PROTOCOL_UNSUPPORTED');
    if (sameInstance(target, address)) return { generation: 1, exchange: previewHost.local };
    if (!node) throw localFailure(settings ? 'HOST_OFFLINE' : 'ACCESS_DENIED');
    const row = await ports.read(target);
    if (!row?.paired) throw localFailure('ACCESS_DENIED');
    const live = routes.observations().find(item => equal(item.peer, row.peer));
    const link = node;
    if (live?.state !== 'online' || !live.connectionGeneration ||
      live.connectionGeneration !== row.connectionGeneration || live.trustVersion !== row.version) {
      throw localFailure('HOST_OFFLINE');
    }
    return { generation: live.connectionGeneration, exchange(input, signal) {
      const operation = previewOperations[input.method as keyof typeof previewOperations];
      return link.stream(row.peer, operation.kind, input, signal);
    } };
  }
  async function preview(input: WireCommandEnvelope, wire: PreviewChannel, signal: AbortSignal) {
    const binding = previewBinding(input);
    await servePortPreview(input, wire, signal, async target => {
      const route = await previewRoute(target);
      if (binding.params.connectionGeneration !== route.generation) {
        const reason = localFailure('WRITE_CONFLICT', input.commandId);
        reason.error.location = 'devices.portPreview.connectionGeneration';
        reason.error.retry = 'reconcileFirst';
        throw reason;
      }
      return route.exchange;
    });
  }
  async function* local(kind: string, wire: WireCommandEnvelope, source: InstanceAddress, signal: AbortSignal) {
    if (wire.method === listPortsMethod && previewHost) {
      if (kind !== 'query' || !valid(wire)) throw localFailure('INVALID_ARGUMENT', wire.commandId);
      const { generation, exchange } = await previewRoute(wire.target);
      for await (const sample of exchange(wire, signal)) {
        yield readListenerSnapshot(wire.target, sample, generation);
        return;
      }
      throw localFailure('HOST_OFFLINE', wire.commandId);
    }
    if (device && changes.includes(wire.method)) {
      const caller = { source, principal: 'owner' as const, subjectId: 'owner' };
      const command = kind === 'command' ? wire : { ...wire, protocolMajor: 0 };
      const receipt = device.command(caller, command as Parameters<typeof device.command>[1]);
      if (wire.method === 'devices.unpair') {
        const peer = (wire.params as any).subject.peer;
        if (!device.read(peer.address)?.paired) node?.disconnect(peer);
      }
      yield receipt; return;
    }
    if (wire.method === 'devices.name' || wire.method === 'devices.rename') {
      if (kind !== (wire.method === 'devices.name' ? 'query' : 'command') || !valid(wire) || !sameInstance(wire.target, address))
        throw localFailure('INVALID_ARGUMENT', wire.commandId);
      yield wire.method === 'devices.name' ? names.read(wire.commandId) : await names.rename((wire.params as { name: string }).name, wire.commandId);
      return;
    }
    const p = wire.params as any;
    if (!wire.target || wire.protocolMajor !== 1) throw localFailure('INVALID_ARGUMENT', wire.commandId);
    if (!sameInstance(wire.target, address)) {
      if (!node || !reads.includes(wire.method) || kind !== 'query' || !valid(wire)) throw localFailure('INSTANCE_MISMATCH', wire.commandId);
      const row = await ports.read(wire.target);
      if (!row?.paired) throw localFailure('ACCESS_DENIED', wire.commandId);
      yield await node.request(row.peer, 'query', wire, undefined, signal); return;
    }
    if (reads.includes(wire.method) && kind === 'query') { yield await read(wire, undefined, undefined, signal); return; }
    if (!node || wire.target.worldId !== undefined && wire.target.worldId !== settings?.worldId) throw localFailure('HOST_OFFLINE');
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw localFailure('INVALID_ARGUMENT');
    if (['pairing.exchange', 'pairing.connect', 'pairing.probe', 'pairing.watchStatus'].includes(wire.method) && !validPeer(p.peer))
      throw localFailure('INVALID_ARGUMENT');
    switch (wire.method) {
      case 'pairing.info': yield { self, port, pending: [...pending.values()] }; return;
      case 'pairing.offer': yield { code: device ? device.issueCode() : codes.issue() }; return;
      case 'pairing.discover': {
        if (p.addresses !== undefined && !Array.isArray(p.addresses)) throw localFailure('INVALID_ARGUMENT');
        for (const address of p.addresses ?? []) candidateUrl(address);
        const addresses: string[] = [...(p.addresses ?? []), ...(await discovery?.discover(signal) ?? [])];
        const locations = await Promise.allSettled([...new Set(addresses)].map(async address => ({ address, peer: await candidate(address, signal) })));
        yield locations.flatMap(location => location.status === 'fulfilled' ? [location.value] : []);
        return;
      }
      case 'pairing.candidate': yield await candidate(p.address, signal); return;
      case 'pairing.exchange': yield await node.pair(candidateUrl(p.address), p.peer, p.code, p.generation); return;
      case 'pairing.connect': {
        const addresses = p.addresses ?? [p.address];
        if (!Array.isArray(addresses) || !addresses.length ||
          (p.generation !== undefined && (!Number.isSafeInteger(p.generation) || p.generation < 1))) throw localFailure('INVALID_ARGUMENT');
        const urls = addresses.map(candidateUrl);
        const record = await ports.read(p.peer.address);
        if (!record?.paired || !equal(record.peer, p.peer)) throw localFailure('ACCESS_DENIED');
        let failure: unknown = localFailure('HOST_OFFLINE');
        for (const url of urls) {
          try {
            await node.connect(url, record.peer, p.generation);
            yield { connected: true }; return;
          } catch (e) { failure = e; }
        }
        throw failure;
      }
      case 'pairing.probe': {
        const record = await ports.read(p.peer.address);
        if (!record?.paired || !equal(record.peer, p.peer)) throw localFailure('ACCESS_DENIED');
        // Called on wake or a host/network hint. Only fresh authenticated traffic updates the observation.
        const binding = await node.probe(record.peer);
        const metrics = await node.request(record.peer, 'query', { ...wire, target: record.peer.address, params: {} }, undefined, signal, binding.connectionGeneration);
        const sample = metrics as Pick<DeviceObservation, 'availableMemoryBytes' | 'activeSessions' | 'reservedBytes' | 'queuedLaunchIds' | 'logins'>;
        if (!sample || !Number.isSafeInteger(sample.availableMemoryBytes) ||
            Object.keys(sample).some(key => !['availableMemoryBytes', 'activeSessions', 'reservedBytes', 'queuedLaunchIds', 'logins'].includes(key)) ||
            !validObservation({ ...sample, peer: record.peer, ...binding, state: 'online', observedAtMs: Date.now() }))
          throw localFailure('PROTOCOL_UNSUPPORTED');
        const result = routes.observed(record.peer, binding.connectionGeneration, binding.trustVersion, 'online', sample);
        if (!result) throw localFailure('HOST_OFFLINE', wire.commandId);
        notify();
        await publish(result);
        const current = routes.observations().find(item => equal(item.peer, record.peer));
        if (current?.state !== 'online' || current.connectionGeneration !== binding.connectionGeneration ||
          current.trustVersion !== binding.trustVersion) throw localFailure('HOST_OFFLINE', wire.commandId);
        yield result;
        return;
      }
      case 'pairing.watchStatus':
        yield* node.stream(p.peer, 'subscription', { ...wire, target: p.peer.address, params: {} }, signal); return;
      default: throw localFailure('INVALID_ARGUMENT');
    }
  }
  return {
    live(address: InstanceAddress) { return node?.live(address); },
    chunk(peer: PeerIdentity, generation: number, wire: WireCommandEnvelope, bytes: Buffer, signal?: AbortSignal) {
      if (!node) throw localFailure('HOST_OFFLINE');
      return node.request(peer, 'chunk', wire, bytes, signal, generation);
    },
    onLink(listener: (peer: PeerIdentity, generation: number, online: boolean) => void) {
      linkListeners.add(listener);
      return () => { linkListeners.delete(listener); };
    },
    request(peer: PeerIdentity, generation: number, kind: 'query' | 'command', wire: WireCommandEnvelope, signal?: AbortSignal, onSending?: () => void) {
      if (!node) throw localFailure('HOST_OFFLINE');
      return node.request(peer, kind, wire, undefined, signal, generation, onSending);
    },
    config, local, preview, handles(method: string) {
      return (method === listPortsMethod && !!previewHost) ||
        reads.includes(method) || method === 'devices.name' || method === 'devices.rename' ||
        method.startsWith('pairing.') || (!!device && changes.includes(method));
    },
    bind(call: NonNullable<typeof writerCall>, ids: () => string[]) { writerCall = call; worldIds = ids; },
    client(peer: PeerIdentity) {
      if (!node) throw localFailure('HOST_OFFLINE');
      return node.client(peer);
    },
    async workspacePeer(target: InstanceAddress, worldId?: string) {
      if (!node || !self) throw localFailure('HOST_OFFLINE');
      const local = self;
      if (worldId !== undefined && (self.mode !== 'world' || worldId !== self.worldId))
        throw localFailure('ACCESS_DENIED');
      const record = await ports.read(target);
      if (!record?.paired) throw localFailure('ACCESS_DENIED');
      if (!sameInstance(record.peer.address, target)) throw localFailure('PEER_IDENTITY_MISMATCH');
      if (worldId !== undefined && record.peer.mode === 'executor' &&
          !record.peer.allowedWorlds?.some(world => sameInstance(world, local.address) && world.worldId === worldId))
        throw localFailure('ACCESS_DENIED');
      const link = node.control(record.peer);
      if (!link) throw localFailure('HOST_OFFLINE');
      if (link.connectionGeneration !== record.connectionGeneration || link.trustVersion !== record.version)
        throw localFailure('WRITE_CONFLICT');
      return { ...link, client: node.client(record.peer), self };
    },
    async worldControl(source: WorldAddress, target: WorldAddress) {
      if (!node || self?.mode !== 'world' || self.worldId !== source.worldId || !sameInstance(self.address, source))
        throw localFailure('HOST_OFFLINE');
      const retained = await ports.read(target);
      if (!retained?.paired) throw localFailure('ACCESS_DENIED');
      if (retained.peer.mode !== 'world' || retained.peer.worldId !== target.worldId || !sameInstance(retained.peer.address, target))
        throw localFailure('PEER_IDENTITY_MISMATCH');
      const link = node.control(retained.peer);
      if (!link) throw localFailure('HOST_OFFLINE');
      if (link.connectionGeneration !== retained.connectionGeneration || link.trustVersion !== retained.version)
        throw localFailure('WRITE_CONFLICT');
      return link;
    },
    requestOnChunks(peer: PeerIdentity, generation: number, wire: WireCommandEnvelope, bytes: Buffer, signal: AbortSignal) {
      if (!node) throw localFailure('HOST_OFFLINE', wire.commandId);
      return node.request(peer, 'chunk', wire, bytes, signal, generation);
    },
    requestOnControl(peer: PeerIdentity, generation: number, kind: 'query' | 'command', wire: WireCommandEnvelope, signal: AbortSignal) {
      if (!node) throw localFailure('HOST_OFFLINE', wire.commandId);
      return node.requestOnControl(peer, generation, kind, wire, signal);
    },
    async engine(wire: WireCommandEnvelope, worldId?: string, signal?: AbortSignal) {
      if (!sameInstance(wire.target, address) || !valid(wire)) throw localFailure('INVALID_ARGUMENT');
      if (wire.method === 'devices.attachVm') return candidate(wire.params.address, signal);
      if (!reads.includes(wire.method)) throw localFailure('INVALID_ARGUMENT');
      return read(wire, undefined, worldId, signal);
    },
    async revoke(peer: PeerIdentity, worldId: string) {
      if (worldId === settings?.worldId && !(await ports.read(peer.address))?.paired) node?.disconnect(peer);
    },
    async close() { previewHost?.close(); discovery?.close(); await node?.close(); device?.close(); }
  };
}
