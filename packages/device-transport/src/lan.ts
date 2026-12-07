import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { WorldAddress, InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { checkPeerIdentity, sameInstance, type PeerIdentity, type PeerHello, type TrustSubject } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { localFailure } from './local.js';
import { deviceTls, openPairSocket, pairListener, type DeviceIdentity, type DialStream, type PairSocket } from './pair-channel.js';

type Maybe<T> = T | Promise<T>;
export type Kind = 'command' | 'query' | 'subscription' | 'chunk';
type Binding = { connectionGeneration: number; trustVersion: number };
export type Exchange = { pairingId: string; subject: TrustSubject };
export interface LanPorts {
  read(address: InstanceAddress): Maybe<(TrustSubject & { version: number; paired: boolean }) | undefined>;
  reconnect(subject: TrustSubject, world: WorldAddress): Maybe<Binding>;
  require(subject: TrustSubject, world: WorldAddress, binding: Binding): Maybe<unknown>;
  exchange(code: string, subject: TrustSubject): Maybe<Exchange>;
  observe(exchange: Exchange): Maybe<void>;
  disconnect(address: InstanceAddress, pairingId: string): Maybe<void>;
  chunksReady?(subject: TrustSubject, signal: AbortSignal): void;
  changed(subject: TrustSubject, binding: Binding, online: boolean): void;
  operations: Record<string, { kind: Kind; version: number }>;
  requiredPeerOperations?(peer: PeerIdentity): readonly string[];
  deliver(kind: Kind, request: WireCommandEnvelope, peer: PeerHello, signal: AbortSignal, bytes?: Buffer): AsyncIterable<unknown>;
}
const validEnvelope = baseValidator('#/definitions/CommandEnvelope');
const validHello = getValidator('#/definitions/PeerHello');
const validPeer = getValidator('#/definitions/PeerIdentity');
const idOf = (peer: PeerIdentity) => JSON.stringify([peer.address.deviceId, peer.address.instanceId]);
function scope(peer: PeerIdentity, local: PeerIdentity): WorldAddress {
  const world = peer.mode === 'world' ? peer : local;
  if (!world.worldId) throw localFailure('PEER_IDENTITY_MISMATCH');
  return { ...world.address, worldId: world.worldId };
}
function targetMatches(target: WireCommandEnvelope['target'], peer: PeerIdentity) {
  return target && sameInstance(target, peer.address) &&
    (target.worldId === undefined || (peer.mode === 'world' && target.worldId === peer.worldId));
}
function timed(socket: PairSocket, signal: AbortSignal) {
  const close = () => socket.close(signal.reason);
  signal.addEventListener('abort', close, { once: true });
  if (signal.aborted) close();
  return () => signal.removeEventListener('abort', close);
}

// Keep a peer's explicit rejection distinct from local disconnect and trust errors.
export class LanPeerFailure {
  constructor(readonly error: unknown) {}
}

// Requests share one authenticated control link. Bulk writes have a separate TLS connection and pump.
function rpc(socket: PairSocket, hello: PeerHello, self: PeerIdentity, ports: LanPorts, binding: Binding) {
  const subject = { peer: hello.source, connectionGeneration: hello.connectionGeneration };
  const requireTrust = () => ports.require(subject, scope(hello.source, self), binding);
  const pending = new Map<string, (frame: Record<string, any>) => void>();
  const serving = new Map<string, AbortController>();
  async function receive(frame: Record<string, any>, bytes?: Buffer) {
    const { id, kind } = frame;
    const wire = frame.wire as WireCommandEnvelope;
    if (typeof id !== 'string' || serving.has(id)) throw localFailure('INVALID_ARGUMENT');
    const stop = new AbortController();
    serving.set(id, stop);
    const signal = AbortSignal.any([stop.signal, socket.signal, ...(kind === 'subscription' ? [] : [AbortSignal.timeout(30_000)])]);
    let producedValue = false;
    try {
      await requireTrust();
      if (!validEnvelope(wire)) throw localFailure('INVALID_ARGUMENT');
      if (!targetMatches(wire.target, self)) throw localFailure('INSTANCE_MISMATCH');
      const op = Object.hasOwn(ports.operations, wire.method) && ports.operations[wire.method];
      if (wire.protocolMajor !== 1 || !op || op.kind !== kind || frame.version !== op.version ||
        (hello.channel === 'chunks') !== (kind === 'chunk') || (bytes !== undefined) !== (kind === 'chunk'))
        throw localFailure('PROTOCOL_UNSUPPORTED', wire.commandId, 'lan.protocol.' + wire.method);
      signal.throwIfAborted();
      for await (const value of ports.deliver(kind, wire, hello, signal, bytes)) {
        producedValue = true;
        signal.throwIfAborted();
        await requireTrust();
        signal.throwIfAborted();
        await socket.send({ type: 'value', id, value });
      }
      signal.throwIfAborted();
      await socket.send({ type: 'end', id });
    } catch (e) {
      if (!socket.signal.aborted) {
        const problem = (e as any)?.error ?? localFailure(kind === 'command' ? 'EFFECT_UNKNOWN' : 'HOST_OFFLINE', wire?.commandId).error;
        await socket.send({ type: 'failure', id, problem, ...(producedValue && { afterValue: true }) });
      }
    } finally { serving.delete(id); }
  }
  void (async () => {
    try {
      while (true) {
        const { frame, bytes } = await socket.read();
        if (frame.type === 'call') void receive(frame, bytes).catch(() => socket.close());
        else if (frame.type === 'cancel') serving.get(frame.id)?.abort();
        else if (['value', 'end', 'failure'].includes(frame.type)) pending.get(frame.id)?.(frame);
        else throw localFailure('INVALID_ARGUMENT');
      }
    } catch { socket.close(); }
    finally {
      for (const stop of serving.values()) stop.abort();
      for (const push of pending.values()) push({ type: 'lost' });
      pending.clear();
    }
  })();
  return {
    socket, hello, binding, async *call(kind: Kind, wire: WireCommandEnvelope, signal: AbortSignal, bytes?: Buffer, onSending?: () => void) {
      let sendingStarted = false;
      const trackEvidence = kind === 'command' && onSending !== undefined;
      const interruptedCall = () => localFailure(kind === 'command' && (!onSending || sendingStarted) ? 'EFFECT_UNKNOWN' : 'HOST_OFFLINE', wire.commandId);
      if (signal.aborted) throw interruptedCall();
      await requireTrust();
      if (signal.aborted) throw interruptedCall();
      socket.signal.throwIfAborted();
      if (!targetMatches(wire.target, hello.source)) throw localFailure('INSTANCE_MISMATCH', wire.commandId);
      const version = Object.hasOwn(hello.commandVersions ?? {}, wire.method) && hello.commandVersions![wire.method];
      if (version !== 1) throw localFailure('PROTOCOL_UNSUPPORTED', wire.commandId, 'lan.peerCapability.' + wire.method);
      const id = randomUUID(), queue: Record<string, any>[] = [];
      let wake = Promise.withResolvers<void>();
      let ended = false;
      pending.set(id, frame => {
        if (frame.type !== 'value') ended = true;
        queue.push(frame);
        wake.resolve();
      });
      const interrupted = Promise.withResolvers<void>();
      const abort = () => { interrupted.resolve(); wake.resolve(); };
      signal.addEventListener('abort', abort);
      try {
        if (signal.aborted || (trackEvidence && socket.signal.aborted)) throw interruptedCall();
        onSending?.();
        sendingStarted = true;
        const sending = socket.send({ type: 'call', id, kind, wire, version }, bytes);
        // A reset can reject the write after cancellation has already released this call.
        await Promise.race([sending.catch(() => { throw interruptedCall(); }), interrupted.promise]);
        let receivedValue = false;
        while (true) {
          if (signal.aborted && !(trackEvidence && !receivedValue && queue[0]?.type === 'failure')) throw interruptedCall();
          if (!queue.length) { await wake.promise; wake = Promise.withResolvers<void>(); continue; }
          const f = queue.shift()!;
          if (f.type === 'failure') {
            if (trackEvidence) {
              if (receivedValue || f.afterValue) throw interruptedCall();
              throw new LanPeerFailure(f.problem);
            }
            throw { error: f.problem };
          }
          if (f.type === 'lost') throw interruptedCall();
          try { await requireTrust(); }
          catch (error) { if (trackEvidence) throw interruptedCall(); throw error; }
          if (signal.aborted) throw interruptedCall();
          if (f.type === 'end') return;
          receivedValue = true;
          yield f.value;
        }
      } finally {
        pending.delete(id); signal.removeEventListener('abort', abort);
        if (!ended && !socket.signal.aborted) void socket.send({ type: 'cancel', id }).catch(() => {});
      }
    }
  };
}

export function createLanNode(self: PeerIdentity, identity: DeviceIdentity, ports: LanPorts, dial?: DialStream, sourceGeneration = 1) {
  if (!validPeer(self) || self.fingerprint !== identity.fingerprint) throw localFailure('PEER_IDENTITY_MISMATCH');
  const tls = deviceTls(identity);
  const lifetime = new AbortController();
  const links = new Map<string, Partial<Record<PeerHello['channel'], ReturnType<typeof rpc>>>>();
  const held = new Map<PairSocket, PeerIdentity>();
  const versions = Object.fromEntries(Object.entries(ports.operations).map(([k, v]) => [k, v.version]));
  function hello(peer: PeerIdentity, generation: number, channel: PeerHello['channel']): PeerHello {
    return { source: self, target: peer, protocolMajors: [1], sourceGeneration, connectionGeneration: generation, channel, commandVersions: versions };
  }
  function verify(socket: PairSocket, h: PeerHello, expected?: PeerIdentity) {
    if (!validHello(h) || !equal(h.target, self) || socket.fingerprint !== h.source.fingerprint ||
      (expected && !equal(h.source, expected)) || checkPeerIdentity(h.source, h.source, scope(h.source, self)) ||
      checkPeerIdentity(self, self, scope(self, h.source))) throw localFailure('PEER_IDENTITY_MISMATCH');
    if (!h.protocolMajors.includes(1)) throw localFailure('PROTOCOL_UNSUPPORTED', undefined, 'lan.protocolMajor');
    if (h.channel === 'control' && ports.requiredPeerOperations) {
      const missing = ports.requiredPeerOperations(h.source).filter(method => h.commandVersions?.[method] !== 1);
      if (missing.length) throw localFailure('PROTOCOL_UNSUPPORTED', undefined, 'lan.peerCapabilities:' + missing.join(','));
    }
  }
  async function bind(h: PeerHello) {
    const subject = { peer: h.source, connectionGeneration: h.connectionGeneration }, world = scope(h.source, self);
    if (h.channel === 'control') return ports.reconnect(subject, world);
    const control = links.get(idOf(h.source))?.control;
    if (!control || control.hello.connectionGeneration !== h.connectionGeneration ||
      control.hello.sourceGeneration !== h.sourceGeneration) throw localFailure('WRITE_CONFLICT');
    await ports.require(subject, world, control.binding);
    return control.binding;
  }
  function activate(socket: PairSocket, h: PeerHello, binding: Binding) {
    socket.signal.throwIfAborted();
    const key = idOf(h.source), pair = links.get(key) ?? {};
    const current = pair.control;
    if (current && h.channel === 'control' && current.binding.connectionGeneration >= binding.connectionGeneration)
      throw localFailure('WRITE_CONFLICT');
    if (h.channel === 'chunks' && (!current || !equal(current.binding, binding) || !equal(current.hello.source, h.source)))
      throw localFailure('WRITE_CONFLICT');
    if (h.channel === 'control') { pair.control?.socket.close(); pair.chunks?.socket.close(); }
    else pair.chunks?.socket.close();
    const channel = rpc(socket, h, self, ports, binding);
    pair[h.channel] = channel;
    links.set(key, pair);
    const subject = { peer: h.source, connectionGeneration: h.connectionGeneration };
    if (h.channel === 'chunks') ports.chunksReady?.(subject, socket.signal);
    let heartbeat: NodeJS.Timeout | undefined;
    if (h.channel === 'control') {
      for (const [pending, peer] of held) if (equal(peer, h.source)) pending.close();
      ports.changed(subject, binding, true);
      let checkedAt = Date.now();
      async function check() {
        try {
          await socket.ping(AbortSignal.timeout(5000));
          if (Date.now() - checkedAt > 35_000) {
            await ports.require(subject, scope(h.source, self), binding);
            if (!socket.signal.aborted) ports.changed(subject, binding, true);
          }
        } catch { socket.close(); return; }
        if (socket.signal.aborted) return;
        checkedAt = Date.now();
        heartbeat = setTimeout(check, 30_000).unref();
      }
      heartbeat = setTimeout(check, 30_000).unref();
    }
    socket.signal.addEventListener('abort', () => {
      clearTimeout(heartbeat);
      if (pair[h.channel] !== channel) return;
      delete pair[h.channel];
      if (h.channel === 'control') { pair.chunks?.socket.close(); ports.changed(subject, binding, false); links.delete(key); }
    }, { once: true });
  }
  function hold(socket: PairSocket, exchange: Exchange) {
    const timer = setTimeout(() => socket.close(), 60_000).unref();
    held.set(socket, exchange.subject.peer);
    const release = () => {
      clearTimeout(timer); held.delete(socket);
      void Promise.resolve().then(() => ports.disconnect(exchange.subject.peer.address, exchange.pairingId)).catch(() => { });
    };
    if (socket.signal.aborted) { release(); socket.signal.throwIfAborted(); }
    socket.signal.addEventListener('abort', release, { once: true });
    void socket.read().then(() => socket.close(), () => { });
  }
  const listener = pairListener(tls, async socket => {
    const untie = timed(socket, AbortSignal.timeout(5000));
    try {
      await socket.send({ type: 'identity', peer: self, majors: [1] });
      const { frame } = await socket.read();
      let h: PeerHello = frame.hello;
      verify(socket, h);
      if (frame.type === 'link' && frame.advance === true && h.channel === 'control') {
        // The prior handshake may have committed at only one end before the TCP connection dropped.
        const record = await ports.read(h.source.address);
        if (!record?.paired || !equal(record.peer, h.source)) throw localFailure('ACCESS_DENIED');
        h = { ...h, connectionGeneration: Math.max(h.connectionGeneration, record.connectionGeneration + 1) };
      }
      const reply = hello(h.source, h.connectionGeneration, h.channel);
      if (frame.type === 'pair') {
        const exchange = await ports.exchange(frame.code, { peer: h.source, connectionGeneration: h.connectionGeneration });
        hold(socket, exchange);
        await socket.send({ hello: reply, pairingId: exchange.pairingId });
      } else if (frame.type === 'link') {
        const binding = await bind(h);
        await socket.send({ hello: reply });
        activate(socket, h, binding);
      } else throw localFailure('INVALID_ARGUMENT');
    } catch (error) {
      if (!socket.signal.aborted) {
        await socket.send({ error: (error as any)?.error ?? localFailure('HOST_OFFLINE').error });
        socket.end();
      }
    } finally { untie(); }
  });
  async function open(url: string, expected: PeerIdentity | undefined, signal: AbortSignal) {
    const socket = await openPairSocket(url, tls, signal, dial), untie = timed(socket, signal);
    try {
      const { frame } = await socket.read();
      if (frame.type !== 'identity' || !validPeer(frame.peer) || socket.fingerprint !== (frame.peer as PeerIdentity).fingerprint ||
        (expected && !equal(expected, frame.peer))) throw localFailure('PEER_IDENTITY_MISMATCH');
      if (!Array.isArray(frame.majors) || !frame.majors.includes(1))
        throw localFailure('PROTOCOL_UNSUPPORTED', undefined, 'lan.protocolMajor');
      return { socket, peer: frame.peer as PeerIdentity, untie };
    } catch (e) { untie(); socket.close(); throw e; }
  }
  async function handshake(url: string, expected: PeerIdentity, generation: number, channel: PeerHello['channel'], code?: string, advance = false) {
    if (!validPeer(expected) || checkPeerIdentity(expected, expected, scope(expected, self)) ||
      checkPeerIdentity(self, self, scope(self, expected))) throw localFailure('PEER_IDENTITY_MISMATCH');
    const { socket, untie } = await open(url, expected, AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]));
    try {
      const h = hello(expected, generation, channel);
      await socket.send({ type: code === undefined ? 'link' : 'pair', code, hello: h, ...(advance && { advance: true }) });
      const { frame } = await socket.read();
      if (frame.error) throw { error: frame.error };
      verify(socket, frame.hello, expected);
      if ((advance ? frame.hello.connectionGeneration < generation : frame.hello.connectionGeneration !== generation) || frame.hello.channel !== channel) throw localFailure('WRITE_CONFLICT');
      if (code !== undefined) {
        if (typeof frame.pairingId !== 'string') throw localFailure('INVALID_ARGUMENT');
        const exchange = { pairingId: frame.pairingId, subject: { peer: expected, connectionGeneration: generation } };
        await ports.observe(exchange); hold(socket, exchange); return exchange;
      }
      const binding = await bind(frame.hello);
      activate(socket, frame.hello, binding);
    } catch (e) { socket.close(); throw e; } finally { untie(); }
  }
  function disconnect(peer: PeerIdentity) { links.get(idOf(peer))?.control?.socket.close(); }
  function stream(peer: PeerIdentity, kind: Kind, wire: WireCommandEnvelope, signal?: AbortSignal, bytes?: Buffer,
    connectionGeneration?: number, onSending?: () => void) {
    const ch = links.get(idOf(peer))?.[kind === 'chunk' ? 'chunks' : 'control'];
    if (!ch) throw localFailure('HOST_OFFLINE', wire.commandId);
    if (!equal(peer, ch.hello.source)) throw localFailure('PEER_IDENTITY_MISMATCH', wire.commandId);
    if (connectionGeneration !== undefined && ch.binding.connectionGeneration !== connectionGeneration)
      throw localFailure('WRITE_CONFLICT', wire.commandId);
    const stop = new AbortController();
    const deadlines = kind === 'subscription' ? [] : [AbortSignal.timeout(30_000)];
    const deadline = AbortSignal.any([...deadlines, ...(signal ? [signal] : [])]);
    const iter = ch.call(kind, wire, AbortSignal.any([stop.signal, deadline]), bytes, onSending);
    return {
      [Symbol.asyncIterator]() { return this; }, next: () => iter.next(),
      return: () => { stop.abort(); return iter.return(undefined); }
    };
  }
  async function request(peer: PeerIdentity, kind: 'query' | 'command' | 'chunk', wire: WireCommandEnvelope,
    bytes?: Buffer, signal?: AbortSignal, connectionGeneration?: number, onSending?: () => void) {
    let reply: { value: unknown } | undefined;
    for await (const value of stream(peer, kind, wire, signal, bytes, connectionGeneration, onSending)) reply ??= { value };
    if (!reply) throw localFailure(kind === 'command' ? 'EFFECT_UNKNOWN' : 'HOST_OFFLINE', wire.commandId);
    return reply.value;
  }
  return {
    listen: listener.listen, acceptStream: listener.acceptStream, disconnect, stream,
    live(address: InstanceAddress) {
      const ch = links.get(JSON.stringify([address.deviceId, address.instanceId]))?.control;
      if (!ch || ch.socket.signal.aborted) return;
      return { ...ch.binding, peer: structuredClone(ch.hello.source), commandVersions: { ...ch.hello.commandVersions }, signal: ch.socket.signal };
    },
    async candidate(url: string, signal?: AbortSignal) {
      const deadline = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
      const { socket, peer, untie } = await open(url, undefined, deadline);
      untie(); socket.close(); return peer;
    },
    async pair(url: string, peer: PeerIdentity, code: string, generation: number) {
      if (typeof code !== 'string' || !code.length || !Number.isSafeInteger(generation) || generation < 1)
        throw localFailure('INVALID_ARGUMENT');
      return (await handshake(url, peer, generation, 'control', code))!;
    },
    async connect(url: string, peer: PeerIdentity, generation?: number) {
      const record = await ports.read(peer.address);
      if (!record?.paired || !equal(record.peer, peer)) throw localFailure('ACCESS_DENIED');
      const proposed = generation ?? record.connectionGeneration + 1;
      if (proposed <= record.connectionGeneration) throw localFailure('WRITE_CONFLICT');
      await handshake(url, peer, proposed, 'control', undefined, generation === undefined);
      const control = links.get(idOf(peer))?.control;
      if (!control) throw localFailure('HOST_OFFLINE');
      try { await handshake(url, peer, control.binding.connectionGeneration, 'chunks'); }
      catch (e) { control.socket.close(); throw e; }
    },
    request,
    control(peer: PeerIdentity) {
      const ch = links.get(idOf(peer))?.control;
      if (!ch || ch.socket.signal.aborted || !equal(ch.hello.source, peer)) return;
      return { peer: structuredClone(ch.hello.source), ...ch.binding, sourceGeneration,
        commandVersions: { ...ch.hello.commandVersions } };
    },
    requestOnControl(peer: PeerIdentity, connectionGeneration: number, kind: 'query' | 'command', wire: WireCommandEnvelope,
      signal?: AbortSignal) {
      return request(peer, kind, wire, undefined, signal, connectionGeneration);
    },
    async probe(peer: PeerIdentity) {
      const ch = links.get(idOf(peer))?.control;
      if (!ch || !equal(ch.hello.source, peer)) throw localFailure('HOST_OFFLINE');
      try {
        await ch.socket.ping(AbortSignal.timeout(5000));
        await ports.require({ peer, connectionGeneration: ch.binding.connectionGeneration }, scope(peer, self), ch.binding);
        if (ch.socket.signal.aborted || links.get(idOf(peer))?.control !== ch) throw localFailure('HOST_OFFLINE');
        return { ...ch.binding };
      } catch (error) { ch.socket.close(); throw error; }
    },
    client(peer: PeerIdentity) {
      return {
        instance: peer.address,
        query: (wire: WireCommandEnvelope, signal?: AbortSignal) => this.request(peer, 'query', wire, undefined, signal),
        command: async (wire: WireCommandEnvelope, signal?: AbortSignal) => {
          try { return await this.request(peer, 'command', wire, undefined, signal); }
          catch (e) {
            if ((e as any)?.error?.code !== 'EFFECT_UNKNOWN') throw e;
            return { status: 'needsReconciliation', commandId: wire.commandId, error: (e as any).error };
          }
        },
        subscribe: (wire: WireCommandEnvelope, signal?: AbortSignal) => stream(peer, 'subscription', wire, signal),
        chunk: (wire: WireCommandEnvelope, bytes: Buffer, signal?: AbortSignal) => this.request(peer, 'chunk', wire, bytes, signal),
      };
    },
    async close() { lifetime.abort(); for (const pair of links.values()) pair.control?.socket.close(); for (const socket of held.keys()) socket.close(); await listener.close(); }
  };
}
