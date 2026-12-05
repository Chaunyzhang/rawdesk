import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import type { CompanyAddress, InstanceAddress, InstanceConfiguration, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { sameInstance, type DeviceCapabilities, type DeviceObservation, type PeerIdentity, type StatusParams } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { deviceRoutes, deviceSnapshot, type RegisteredPeer } from '@rawdesk/devices/routes';
import { createLanNode, type Exchange, type LanPorts } from '@rawdesk/device-transport/lan';
import { spkiFingerprint, type DeviceIdentityPort, type DialStream } from '@rawdesk/device-transport/pair-channel';
import { localFailure, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { openDeviceTrust } from './device-trust.js';
import { readInventory } from './inventory.js';
import { announcePairing } from './pairing-discovery.js';
import { pairingCodes } from './pairing-code.js';

function configFile<T>(root: string, name: string): T | undefined {
  try { return JSON.parse(readFileSync(join(root, name), 'utf8')); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}
export function instanceConfiguration(endpoint: LocalEndpoint, address: InstanceAddress): InstanceConfiguration {
  const config = configFile<InstanceConfiguration>(endpoint.instanceRoot, 'instance-config.json') ??
    { address, kind: address.instanceId === 'prod' ? 'production' : 'test', mode: 'company' };
  if (!baseValidator('#/definitions/InstanceConfiguration')(config) || !equal(config.address, address) ||
    (process.env.RAWDESK_INSTANCE_MODE !== undefined && process.env.RAWDESK_INSTANCE_MODE !== config.mode))
    throw localFailure('INSTANCE_MISMATCH');
  return config;
}

export async function runInstanceMode(config: InstanceConfiguration, company: () => Promise<void>, executor: () => Promise<void>) {
  await (config.mode === 'executor' ? executor() : company());
}

interface PairSettings {
  host: string; port: number; loopback?: boolean; announce?: boolean; companyId?: string; allowedCompanies?: CompanyAddress[];
}
export interface PairOptions {
  identity?: DeviceIdentityPort; settings?: PairSettings; dial?: DialStream;
  remote?: Pick<LanPorts, 'operations' | 'deliver'>;
  bindListener?: (listener: ReturnType<typeof createLanNode>, host: string, port: number) => Promise<number>
}
type Snapshot = { peers: RegisteredPeer[]; watermark: number; observations?: DeviceObservation[] };
const reads = ['devices.status', 'devices.capabilities'];
const changes = ['owner.challenge', 'devices.pair', 'devices.unpair'];
const valid = getValidator();

export async function startPairing(endpoint: LocalEndpoint, config: InstanceConfiguration, options: PairOptions = {}) {
  const { address, mode } = config;
  const device = mode === 'executor' ? openDeviceTrust(endpoint) : undefined;
  const settings = options.settings ?? configFile<PairSettings>(endpoint.instanceRoot, 'pairing.json');
  const routes = deviceRoutes(), codes = pairingCodes();
  const pending = new Map<string, Exchange>();
  let node: ReturnType<typeof createLanNode> | undefined, self: PeerIdentity | undefined, port: number | undefined;
  let discovery: Awaited<ReturnType<typeof announcePairing>> | undefined;
  let companyIds: (() => string[]) | undefined;
  let writerCall: ((id: string, value: object) => Promise<any>) | undefined;
  function companyCall(value: object, id = settings?.companyId) {
    if (!id || !writerCall) throw localFailure('HOST_OFFLINE');
    return writerCall(id, value);
  }
  let observationsCommitted = Promise.resolve();
  function publish(item: DeviceObservation) {
    if (device) return Promise.resolve();
    const update = observationsCommitted.then(() => companyCall({ action: 'changed', observation: item }));
    observationsCommitted = update.catch(() => { });
    return update;
  }
  async function snapshot(id?: string): Promise<Snapshot> {
    if (device) return device.snapshot();
    await observationsCommitted;
    if (id) return companyCall({ action: 'snapshot' }, id);
    const ids = companyIds?.() ?? (settings?.companyId ? [settings.companyId] : []);
    const pages: Snapshot[] = await Promise.all(ids.map(companyId => companyCall({ action: 'snapshot' }, companyId)));
    return { peers: pages.flatMap(page => page.peers), observations: pages.flatMap(page => page.observations ?? []), watermark: pages.reduce((sum, page) => sum + page.watermark, 0) };
  }
  const operations = {
    'devices.status': { kind: 'query', version: 1 }, 'devices.capabilities': { kind: 'query', version: 1 },
    'pairing.probe': { kind: 'query', version: 1 }, 'pairing.watchStatus': { kind: 'subscription', version: 1 }
  } as const;
  const available = { ...options.remote?.operations, ...operations };
  const versions = Object.fromEntries(Object.entries(available).map(([k, op]) => [k, op.version]));
  function capabilities(): DeviceCapabilities {
    return {
      address, nativeVmEmbedding: false, observedAtMs: Date.now(), commandVersions: node ? versions : {},
      reason: node ? 'selfManagedVm' : 'pairingUnconfigured'
    };
  }
  const listeners = new Set<() => void>();
  const notify = () => { for (const fn of listeners) fn(); };
  async function read(wire: WireCommandEnvelope, remote?: PeerIdentity, companyId?: string) {
    if (!valid(wire)) throw localFailure('INVALID_ARGUMENT');
    const params = wire.params as StatusParams;
    if (remote && params.peer && !sameInstance(params.peer, remote.address)) throw localFailure('ACCESS_DENIED');
    if (wire.method === 'devices.capabilities' && (!params.peer || sameInstance(params.peer, address))) return capabilities();
    const { peers, watermark, observations } = await snapshot(wire.target.companyId ?? companyId ?? (remote ? settings?.companyId : undefined));
    if (wire.method === 'devices.capabilities') {
      const row = peers.find(item => item.paired && sameInstance(item.peer.address, params.peer!));
      if (!row || !node || remote) throw localFailure('HOST_OFFLINE', wire.commandId);
      return node.request(row.peer, 'query', { ...wire, target: row.peer.address, params: {} });
    }
    // A persisted online sample from a previous guardian is no evidence of a live socket in this one.
    const live = routes.observations();
    const measured = observations?.filter(item => live.some(o => equal(o.peer, item.peer) && o.connectionGeneration === item.connectionGeneration)) ?? live;
    return deviceSnapshot(wire.target, params, remote ? peers.filter(p => sameInstance(p.peer.address, remote.address)) : peers,
      watermark, !device && (wire.target.companyId ?? companyId ?? settings?.companyId) !== settings?.companyId ? [] : measured);
  }
  const ports: LanPorts = {
    async read(peer) {
      if (!device) return companyCall({ action: 'read', peer });
      const row = device.read(peer);
      return row && { ...row.subject, paired: row.paired, version: row.version };
    },
    reconnect: (subject, company) => device ? device.reconnect(subject, company) : companyCall({ action: 'reconnect', subject, company }),
    require: (subject, company, binding) => device ? device.requirePeer(subject, company, binding) : companyCall({ action: 'require', subject, company, binding }),
    async exchange(code, subject) {
      const exchange = device ? device.exchange(code, subject) : codes.exchange(code, subject);
      if (!device) await companyCall({ action: 'observe', exchange });
      pending.set(exchange.pairingId, exchange);
      return exchange;
    },
    async observe(exchange) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(exchange.pairingId)) throw localFailure('INVALID_ARGUMENT');
      if (device) device.observe({ ...exchange, pairingId: exchange.pairingId as ReturnType<typeof randomUUID> }); else await companyCall({ action: 'observe', exchange });
      pending.set(exchange.pairingId, exchange);
    },
    async disconnect(peer, pairingId) {
      pending.delete(pairingId);
      if (device) device.disconnect(peer, pairingId); else await companyCall({ action: 'disconnect', peer, pairingId });
    },
    changed(subject, binding, online) {
      const item = routes.observed(subject.peer, binding.connectionGeneration, binding.trustVersion, online ? 'online' : 'offline');
      notify();
      if (item) void publish(item).catch(() => { });
    },
    operations: available,
    async *deliver(kind, wire, hello, signal, bytes) {
      if (!Object.hasOwn(operations, wire.method) && options.remote) {
        yield* options.remote.deliver(kind, wire, hello, signal, bytes);
        return;
      }
      if (wire.method === 'pairing.probe') {
        if (Object.keys(wire.params).length) throw localFailure('INVALID_ARGUMENT');
        const inventory = await readInventory(endpoint.instanceRoot);
        yield { availableMemoryBytes: freemem(), ...(inventory.length === 0 && { activeSessions: 0 }) };
      } else if (wire.method === 'pairing.watchStatus') {
        let wake = Promise.withResolvers<void>();
        const changed = () => wake.resolve();
        listeners.add(changed); signal.addEventListener('abort', changed);
        try {
          while (!signal.aborted) {
            yield await read({ ...wire, method: 'devices.status' }, hello.source);
            await wake.promise; wake = Promise.withResolvers<void>();
          }
        } finally { listeners.delete(changed); signal.removeEventListener('abort', changed); }
      } else yield await read(wire, hello.source);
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
        address, mode, fingerprint: identity.fingerprint, ...(mode === 'company'
          ? { companyId: settings.companyId! } : { allowedCompanies: settings.allowedCompanies ?? [] })
      };
      node = createLanNode(self, identity, ports, options.dial);
      port = await (options.bindListener ? options.bindListener(node, settings.host, settings.port) : node.listen(settings.host, settings.port));
      if (settings.announce && config.kind === 'production' && !loopback) discovery = await announcePairing(settings.host, port);
    }
  } catch (e) { await node?.close(); device?.close(); throw e; }
  function candidateUrl(input: unknown) {
    if (typeof input !== 'string') throw localFailure('INVALID_ARGUMENT');
    const url = new URL(input);
    if (config.kind === 'test' && (!settings?.loopback || !['127.0.0.1', '[::1]'].includes(url.hostname)))
      throw localFailure('ACCESS_DENIED');
    return url.href;
  }
  async function candidate(input: unknown) {
    if (!node) throw localFailure('HOST_OFFLINE');
    return node.candidate(candidateUrl(input));
  }
  async function* local(kind: string, wire: WireCommandEnvelope, source: InstanceAddress, signal: AbortSignal) {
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
    const p = wire.params as any;
    if (!wire.target || wire.protocolMajor !== 1) throw localFailure('INVALID_ARGUMENT', wire.commandId);
    if (!sameInstance(wire.target, address)) {
      if (!node || !reads.includes(wire.method) || kind !== 'query' || !valid(wire)) throw localFailure('INSTANCE_MISMATCH', wire.commandId);
      const row = await ports.read(wire.target);
      if (!row?.paired) throw localFailure('ACCESS_DENIED', wire.commandId);
      yield await node.request(row.peer, 'query', wire, undefined, signal); return;
    }
    if (reads.includes(wire.method) && kind === 'query') { yield await read(wire); return; }
    if (!node || wire.target.companyId !== undefined && wire.target.companyId !== settings?.companyId) throw localFailure('HOST_OFFLINE');
    switch (wire.method) {
      case 'pairing.info': yield { self, port, pending: [...pending.values()] }; return;
      case 'pairing.offer': yield { code: device ? device.issueCode() : codes.issue() }; return;
      case 'pairing.discover': {
        const addresses: string[] = [...(p.addresses ?? []), ...(await discovery?.discover(signal) ?? [])];
        const locations = await Promise.allSettled([...new Set(addresses)].map(async address => ({ address, peer: await candidate(address) })));
        yield locations.flatMap(location => location.status === 'fulfilled' ? [location.value] : []);
        return;
      }
      case 'pairing.candidate': yield await candidate(p.address); return;
      case 'pairing.exchange': yield await node.pair(candidateUrl(p.address), p.peer, p.code, p.generation); return;
      case 'pairing.connect': {
        const record = await ports.read(p.peer.address);
        if (!record?.paired || !equal(record.peer, p.peer)) throw localFailure('ACCESS_DENIED');
        let failure: unknown = localFailure('HOST_OFFLINE');
        for (const address of p.addresses ?? [p.address]) {
          try {
            await node.connect(candidateUrl(address), record.peer, p.generation);
            yield { connected: true }; return;
          } catch (e) { failure = e; }
        }
        throw failure;
      }
      case 'pairing.probe': {
        const record = await ports.read(p.peer.address);
        if (!record?.paired || !equal(record.peer, p.peer)) throw localFailure('ACCESS_DENIED');
        // Called on wake or a host/network hint. Only fresh authenticated traffic updates the observation.
        await node.probe(record.peer);
        const metrics = await node.client(record.peer).query({ ...wire, target: record.peer.address, params: {} }, signal);
        const sample = metrics as { availableMemoryBytes?: number; activeSessions?: number };
        if (!sample || !Number.isSafeInteger(sample.availableMemoryBytes) || sample.availableMemoryBytes! < 0 ||
          sample.activeSessions !== undefined && (!Number.isSafeInteger(sample.activeSessions) || sample.activeSessions < 0))
          throw localFailure('PROTOCOL_UNSUPPORTED');
        const result = routes.observed(record.peer, record.connectionGeneration, record.version, 'online', {
          availableMemoryBytes: sample.availableMemoryBytes!, ...(sample.activeSessions !== undefined && { activeSessions: sample.activeSessions }),
        });
        if (result) {
          notify();
          await publish(result);
        }
        yield result;
        return;
      }
      case 'pairing.watchStatus':
        yield* node.stream(p.peer, 'subscription', { ...wire, target: p.peer.address, params: {} }, signal); return;
      default: throw localFailure('INVALID_ARGUMENT');
    }
  }
  return {
    config, local, handles(method: string) { return reads.includes(method) || method.startsWith('pairing.') || (!!device && changes.includes(method)); },
    bind(call: NonNullable<typeof writerCall>, ids: () => string[]) { writerCall = call; companyIds = ids; },
    client(peer: PeerIdentity) {
      if (!node) throw localFailure('HOST_OFFLINE');
      return node.client(peer);
    },
    async engine(wire: WireCommandEnvelope, companyId?: string) {
      if (!sameInstance(wire.target, address) || !valid(wire)) throw localFailure('INVALID_ARGUMENT');
      if (wire.method === 'devices.attachVm') return candidate(wire.params.address);
      if (!reads.includes(wire.method)) throw localFailure('INVALID_ARGUMENT');
      return read(wire, undefined, companyId);
    },
    async revoke(peer: PeerIdentity, companyId: string) {
      if (companyId === settings?.companyId && !(await ports.read(peer.address))?.paired) node?.disconnect(peer);
    },
    async close() { discovery?.close(); await node?.close(); device?.close(); }
  };
}
