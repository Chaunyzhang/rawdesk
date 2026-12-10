import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { isIP } from 'node:net';
import { Duplex } from 'node:stream';
import type { CommandError, ErrorCode, InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import {
  checkPortPreviewReceipt, sameInstance, type ListenerEndpoint, type ListenerSnapshot,
  type OpenPortPreviewParams, type PortPreviewReceipt,
} from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import type { LanPorts } from './lan.js';
import { connectWithSignal, localFailure } from './local.js';

export const listPortsMethod = 'devices.listPorts';
export const openPreviewMethod = 'devices.openPortPreview';
const connectMethod = 'portPreview.connect';
const writeMethod = 'portPreview.write';

const maxFrameBytes = 24 * 1024;
const validate = getValidator();
const validSnapshot = getValidator('#/definitions/ListenerSnapshot');
type Message = Record<string, unknown>;
export interface PreviewChannel {
  read(): Promise<unknown>;
  send(frame: Message): Promise<void>;
}

type Binding = { holder: InstanceAddress; params: OpenPortPreviewParams };
type StreamRef = { tunnelId: string; streamId: string };
export type ListenerReader = (holder: InstanceAddress, generation: number, commandId: string,
  signal: AbortSignal) => Promise<ListenerSnapshot>;
export type PreviewExchange = (wire: WireCommandEnvelope, signal: AbortSignal) => AsyncIterable<unknown>;
type DuplexDial = (address: string, port: number, signal: AbortSignal) => Promise<Duplex>;

export const previewOperations = {
  [listPortsMethod]: { kind: 'query', version: 1 },
  [openPreviewMethod]: { kind: 'subscription', version: 1 },
  [connectMethod]: { kind: 'subscription', version: 1 },
  [writeMethod]: { kind: 'query', version: 1 },
} as const satisfies LanPorts['operations'];

export function combinePreviewOperations(remote: Pick<LanPorts, 'operations' | 'deliver'> | undefined,
  preview: Pick<LanPorts, 'operations' | 'deliver'>) {
  for (const method of Object.keys(preview.operations)) {
    if (remote && Object.hasOwn(remote.operations, method)) throw new Error('Duplicate LAN operation: ' + method);
  }
  return {
    operations: { ...remote?.operations, ...preview.operations },
    deliver: (kind, wire, hello, signal, bytes) => Object.hasOwn(preview.operations, wire.method)
      ? preview.deliver(kind, wire, hello, signal, bytes) : remote!.deliver(kind, wire, hello, signal, bytes),
  } satisfies Pick<LanPorts, 'operations' | 'deliver'>;
}

function fault(code: ErrorCode, location: string, id?: string) {
  const problem = localFailure(code, id);
  problem.error.location = 'devices.portPreview.' + location;
  if (code === 'WRITE_CONFLICT') problem.error.retry = 'reconcileFirst';
  return problem;
}

function problem(reason: unknown, id?: string): CommandError {
  return (reason as { error?: CommandError } | null)?.error ?? fault('HOST_OFFLINE', 'connection', id).error;
}

function streamError(error: CommandError) {
  return Object.assign(new Error(error.code), { error });
}

function record(value: unknown): Message {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fault('INVALID_ARGUMENT', 'frame');
  return value as Message;
}

function string(value: unknown) {
  if (typeof value !== 'string' || !value) throw fault('INVALID_ARGUMENT', 'frame');
  return value;
}

function frameBytes(data: unknown) {
  const value = string(data);
  if (value.length > Math.ceil(maxFrameBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw fault('INVALID_ARGUMENT', 'frame');
  }
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length > maxFrameBytes || bytes.toString('base64') !== value) {
    throw fault('INVALID_ARGUMENT', 'frame');
  }
  return bytes;
}

function* chunks(bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.byteLength; offset += maxFrameBytes) {
    yield Buffer.from(bytes.subarray(offset, offset + maxFrameBytes)).toString('base64');
  }
}

function wire(method: string, target: InstanceAddress, params: Message): WireCommandEnvelope {
  return { protocolMajor: 1, commandId: randomUUID(), method, target, params };
}

export function previewBinding(input: WireCommandEnvelope): Binding {
  if (input?.method !== openPreviewMethod || !validate(input)) throw fault('INVALID_ARGUMENT', 'open', input?.commandId);
  return { holder: { ...input.target }, params: structuredClone(input.params as OpenPortPreviewParams) };
}

export function readListenerSnapshot(holder: InstanceAddress, input: unknown, generation?: number) {
  if (!validSnapshot(input)) throw fault('PROTOCOL_UNSUPPORTED', 'listeners');
  const sample = input as ListenerSnapshot;
  if (!sameInstance(holder, sample.holder) || !sameInstance(holder, sample.position.target))
    throw fault('PEER_IDENTITY_MISMATCH', 'listeners');
  if (generation !== undefined && sample.position.connectionGeneration !== generation) {
    throw fault('WRITE_CONFLICT', 'connectionGeneration');
  }
  return sample;
}

function dialAddress(address: string) {
  if (!isIP(address) || !urlHost(address)) throw fault('ACCESS_DENIED', 'destination');
  if (address === '0.0.0.0') return '127.0.0.1';
  if (address === '::') return '::1';
  return address;
}

function urlHost(address: string) {
  if (isIP(address) === 6) return URL.parse('http://[' + address + ']')?.hostname;
  return address;
}

function matchesListener(url: URL | null, port: number, hosts: ReadonlySet<string | undefined>): url is URL {
  if (!url || !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password)
    return false;
  const effectivePort = Number(url.port || (['https:', 'wss:'].includes(url.protocol) ? 443 : 80));
  return effectivePort === port && hosts.has(url.hostname);
}

function destination(listener: ListenerEndpoint, input: string, previous?: string) {
  const address = dialAddress(listener.address);
  const literal = urlHost(address);
  const hosts = new Set([urlHost(listener.address), literal]);
  if (address.startsWith('127.') || literal === '[::1]') hosts.add('localhost');
  const url = URL.parse(input, previous);
  if (!matchesListener(url, listener.port, hosts) ||
      (previous !== undefined && !matchesListener(URL.parse(previous), listener.port, hosts))) {
    throw fault('ACCESS_DENIED', previous === undefined ? 'destination' : 'redirect');
  }
  return url;
}

function onAbort(signal: AbortSignal, run: () => void) {
  if (signal.aborted) run();
  else signal.addEventListener('abort', run, { once: true });
  return () => signal.removeEventListener('abort', run);
}

function whenAborted(signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
}

async function whileOpen<T>(operation: () => Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  const interrupted = Promise.withResolvers<never>();
  const remove = onAbort(signal, () => interrupted.reject(signal.reason));
  try { return await Promise.race([operation(), interrupted.promise]); }
  finally { remove(); }
}

async function dialTarget(address: string, port: number, signal: AbortSignal) {
  const socket = connectWithSignal({ host: address, port, allowHalfOpen: true }, signal);
  try { await once(socket, 'connect', { signal }); return socket; }
  catch { socket.destroy(); throw fault('EXTERNAL_UNAVAILABLE', 'listener'); }
}

interface PreviewOwner {
  address: InstanceAddress;
  connectionGeneration: number;
  sourceGeneration: number;
}

interface TargetStream {
  outlet?: Duplex;
  drained?: PromiseWithResolvers<void>;
}

export function portPreviewHost(holder: InstanceAddress, read: ListenerReader, dial: DuplexDial = dialTarget) {
  const shutdown = new AbortController();
  const sessions = new Map<string, { owner: PreviewOwner; stop: AbortController; life: AbortSignal;
    listener: ListenerEndpoint; streams: Map<string, TargetStream> }>();

  function owned(owner: PreviewOwner, params: Message) {
    const ids: StreamRef = { tunnelId: string(params.tunnelId), streamId: string(params.streamId) };
    const session = sessions.get(ids.tunnelId);
    if (!session || !sameInstance(session.owner.address, owner.address) ||
      session.owner.connectionGeneration !== owner.connectionGeneration || session.owner.sourceGeneration !== owner.sourceGeneration)
      throw fault('ACCESS_DENIED', 'session');
    session.life.throwIfAborted();
    return { ...ids, session };
  }

  async function* exchange(input: WireCommandEnvelope, owner: PreviewOwner, external: AbortSignal): AsyncGenerator<unknown> {
    const signal = AbortSignal.any([external, shutdown.signal]);
    signal.throwIfAborted();
    if (!sameInstance(input.target, holder) || input.target.worldId !== undefined)
      throw fault('INSTANCE_MISMATCH', 'target', input.commandId);
    const { connectionGeneration } = owner;
    if (input.method === listPortsMethod) {
      const { commandId } = input;
      if (!validate(input)) throw fault('INVALID_ARGUMENT', 'listeners', commandId);
      yield await read(holder, connectionGeneration, input.commandId, signal);
    } else if (input.method === openPreviewMethod) {
      const { params: binding } = previewBinding(input);
      if (binding.connectionGeneration !== connectionGeneration) throw fault('WRITE_CONFLICT', 'connectionGeneration', input.commandId);
      const { listeners } = await read(holder, connectionGeneration, input.commandId, signal);
      const listener = listeners.find(item => item.address === binding.listener.address && item.port === binding.listener.port);
      if (!listener) throw fault('NOT_FOUND', 'listener', input.commandId);
      dialAddress(listener.address);
      signal.throwIfAborted();
      const tunnelId = randomUUID(), stop = new AbortController();
      const life = AbortSignal.any([signal, stop.signal]);
      sessions.set(tunnelId, { owner, stop, life, listener, streams: new Map() });
      try {
        yield { holder, binding, state: 'open', tunnelId } satisfies PortPreviewReceipt;
        await whenAborted(life);
      } finally { stop.abort(fault('HOST_OFFLINE', 'session')); sessions.delete(tunnelId); }
    } else if (input.method === connectMethod) {
      const { streamId, session } = owned(owner, input.params);
      if (session.streams.has(streamId)) throw fault('WRITE_CONFLICT', 'stream');
      destination(session.listener, string(input.params.url));
      const active = AbortSignal.any([signal, session.life]);
      const state: TargetStream = {};
      session.streams.set(streamId, state);
      const detach = onAbort(active, () => {
        state.drained?.resolve();
        state.outlet?.destroy();
      });
      try {
        const stream = state.outlet = await dial(dialAddress(session.listener.address), session.listener.port, active);
        // The stream iterator reports errors, including failures before the first byte is pulled.
        stream.on('error', ignoreSocketError);
        active.throwIfAborted();
        yield { type: 'ready' };
        for await (const bytes of stream) {
          for (const data of chunks(bytes as Buffer)) {
            active.throwIfAborted();
            const drained = state.drained = Promise.withResolvers<void>();
            yield { type: 'data', data };
            await drained.promise;
            delete state.drained;
          }
        }
        active.throwIfAborted();
      } finally {
        session.streams.delete(streamId);
        detach();
        state.outlet?.destroy();
      }
    } else if (input.method === writeMethod) {
      const { streamId, session } = owned(owner, input.params);
      const state = session.streams.get(streamId);
      if (input.params.drained === true) {
        if (!state?.drained) throw fault('WRITE_CONFLICT', 'stream');
        state.drained.resolve();
        yield { type: 'ack' };
        return;
      }
      const outlet = state?.outlet;
      if (!outlet || outlet.destroyed || outlet.writableEnded) throw fault('HOST_OFFLINE', 'stream');
      const bytes = input.params.end === true ? undefined : frameBytes(input.params.data);
      const closed = new AbortController();
      const active = AbortSignal.any([signal, session.life, closed.signal]);
      const onClose = () => closed.abort(fault('HOST_OFFLINE', 'stream'));
      outlet.once('close', onClose);
      try {
        await whileOpen(() => new Promise<void>((resolve, reject) => {
          const complete = (error?: Error | null) => error ? reject(fault('HOST_OFFLINE', 'stream')) : resolve();
          if (bytes) outlet.write(bytes, complete);
          else outlet.end(complete);
        }), active);
        active.throwIfAborted();
        if (outlet.destroyed) throw fault('HOST_OFFLINE', 'stream');
      } finally { outlet.off('close', onClose); }
      yield { type: 'ack' };
    } else throw fault('PROTOCOL_UNSUPPORTED', 'operation', input.commandId);
  }

  return {
    local: (input: WireCommandEnvelope, signal: AbortSignal) =>
      exchange(input, { address: holder, connectionGeneration: 1, sourceGeneration: 1 }, signal),
    remote: {
      operations: previewOperations,
      deliver: (_kind, input, hello, signal) => exchange(input, { address: hello.source.address,
        connectionGeneration: hello.connectionGeneration, sourceGeneration: hello.sourceGeneration }, signal),
    } satisfies Pick<LanPorts, 'operations' | 'deliver'>,
    close() { shutdown.abort(fault('HOST_OFFLINE', 'supervisor')); },
  };
}

function ignoreSocketError() { /* Reported by the stream iterator. */ }

async function first(exchange: PreviewExchange, input: WireCommandEnvelope, signal: AbortSignal) {
  for await (const value of exchange(input, signal)) return value;
  throw fault('HOST_OFFLINE', 'connection', input.commandId);
}

function checkedReceipt({ holder, params }: Binding, input: unknown): PortPreviewReceipt {
  const error = checkPortPreviewReceipt(holder, params, input);
  if (error) throw fault(error, 'receipt');
  return input as PortPreviewReceipt;
}

type PreviewRoute = (holder: InstanceAddress) => Promise<PreviewExchange>;

export function failedPreview(binding: Binding, reason: unknown, id?: string): PortPreviewReceipt {
  return { holder: binding.holder, binding: binding.params, state: 'failed', error: problem(reason, id) };
}

// This connection owns the remote lease and every child byte stream.
export async function servePortPreview(input: WireCommandEnvelope, channel: PreviewChannel,
  lifetime: AbortSignal, route: PreviewRoute) {
  const binding = previewBinding(input);
  const { holder, params } = binding;
  const stop = new AbortController();
  const signal = AbortSignal.any([lifetime, stop.signal]);
  const streams = new Map<string, { closed: AbortController; drained?: PromiseWithResolvers<void> }>();
  let lease: AsyncIterator<unknown> | undefined;
  try {
    const exchange = await whileOpen(() => route(holder), signal);
    signal.throwIfAborted();
    lease = exchange(input, signal)[Symbol.asyncIterator]();
    const opened = await lease.next();
    if (opened.done) throw fault('HOST_OFFLINE', 'session');
    const receipt = checkedReceipt(binding, opened.value);
    await channel.send({ type: 'receipt', receipt });
    if (receipt.state !== 'open' || !receipt.tunnelId) return;
    const tunnelId = receipt.tunnelId;
    const lost = lease.next().then(
      () => stop.abort(fault('HOST_OFFLINE', 'session')),
      error => stop.abort(error),
    );

    async function pump(streamId: string, url: string, stream: { closed: AbortController; drained?: PromiseWithResolvers<void> }) {
      const scoped = AbortSignal.any([stream.closed.signal, signal]);
      const detach = onAbort(scoped, () => stream.drained?.resolve());
      try {
        for await (const value of exchange(wire(connectMethod, holder, { tunnelId, streamId, url }), scoped)) {
          const frame = record(value);
          if (frame.type === 'ready') await channel.send({ type: 'ready', id: streamId });
          else if (frame.type === 'data') {
            frameBytes(frame.data);
            const drained = stream.drained = Promise.withResolvers<void>();
            await channel.send({ type: 'data', id: streamId, data: frame.data });
            await drained.promise;
            scoped.throwIfAborted();
            delete stream.drained;
            await first(exchange, wire(writeMethod, holder, { tunnelId, streamId, drained: true }), scoped);
          } else throw fault('PROTOCOL_UNSUPPORTED', 'stream');
        }
        if (!scoped.aborted) await channel.send({ type: 'end', id: streamId });
      } catch (error) {
        if (!scoped.aborted) await channel.send({ type: 'streamError', id: streamId, problem: problem(error) });
      } finally { detach(); streams.delete(streamId); }
    }

    const writing = new Set<string>();
    async function write(id: string, frame: Message) {
      const stream = streams.get(id);
      if (!stream) {
        if (!signal.aborted) await channel.send({ type: 'streamError', id, problem: fault('HOST_OFFLINE', 'stream').error });
        return;
      }
      const scoped = AbortSignal.any([stream.closed.signal, signal]);
      if (writing.has(id)) throw fault('WRITE_CONFLICT', 'stream');
      writing.add(id);
      let failure: CommandError | undefined;
      try {
        const ack = await first(exchange, wire(writeMethod, holder, { tunnelId, streamId: id,
          ...(frame.type === 'finish' ? { end: true } : { data: frame.data }) }), scoped);
        if (record(ack).type !== 'ack') throw fault('PROTOCOL_UNSUPPORTED', 'stream');
      } catch (error) { failure = problem(error); }
      finally { writing.delete(id); }
      if (!scoped.aborted) await channel.send(failure ? { type: 'streamError', id, problem: failure } : { type: 'ack', id });
    }

    for (;;) {
      const frame = record(await whileOpen(() => channel.read(), signal));
      if (frame.type === 'close') {
        stop.abort(fault('HOST_OFFLINE', 'closed'));
        await channel.send({ type: 'receipt', receipt: { ...receipt, state: 'closed' } });
        break;
      }
      const id = string(frame.id);
      if (frame.type === 'connect') {
        if (streams.has(id)) throw fault('WRITE_CONFLICT', 'stream');
        const url = destination(params.listener, string(frame.url)).href;
        const stream = { closed: new AbortController() };
        streams.set(id, stream);
        void pump(id, url, stream).catch(error => stop.abort(error));
      } else if (frame.type === 'disconnect') {
        streams.get(id)?.closed.abort();
      } else if (frame.type === 'drained') {
        streams.get(id)?.drained?.resolve();
      } else if (frame.type === 'write' || frame.type === 'finish') {
        if (frame.type === 'write') frameBytes(frame.data);
        void write(id, frame).catch(error => stop.abort(error));
      } else throw fault('INVALID_ARGUMENT', 'frame');
    }
    stop.abort(fault('HOST_OFFLINE', 'closed'));
    await lost;
  } catch (error) {
    if (!lifetime.aborted) await channel.send({ type: 'receipt', receipt: failedPreview(binding, error, input.commandId) });
  } finally {
    stop.abort(fault('HOST_OFFLINE', 'closed'));
    await lease?.return?.();
  }
}

export interface PortPreviewSession {
  readonly receipt: PortPreviewReceipt;
  readonly completion: Promise<PortPreviewReceipt>;
  /** Bind every HTTP or WebSocket connection, including each redirect, before using it. */
  connect(url: string, redirectedFrom?: string): Promise<Duplex>;
  close(): Promise<PortPreviewReceipt>;
}

type Transfer = {
  stream: Duplex;
  ready: PromiseWithResolvers<void>;
  ack: PromiseWithResolvers<void> | undefined;
  needsDrain: boolean;
};

export async function openPreviewSession(input: WireCommandEnvelope, channel: PreviewChannel,
  disconnect: () => void): Promise<PortPreviewSession> {
  const binding = previewBinding(input);
  const { params } = binding;
  let receipt: PortPreviewReceipt;
  try {
    const initial = record(await channel.read());
    if (initial.type !== 'receipt') throw fault('PROTOCOL_UNSUPPORTED', 'receipt');
    receipt = checkedReceipt(binding, initial.receipt);
    if (receipt.state !== 'open') throw { error: receipt.error ?? fault('HOST_OFFLINE', 'closed').error };
  } catch (error) { disconnect(); throw error; }

  const transfers = new Map<string, Transfer>();
  const completion = Promise.withResolvers<PortPreviewReceipt>();
  let terminal: PortPreviewReceipt | undefined, closing = false, requestedFailure: unknown;
  function finish(result: PortPreviewReceipt) {
    if (terminal) return;
    terminal = result;
    const error = streamError(result.error ?? fault('HOST_OFFLINE', 'closed').error);
    for (const transfer of transfers.values()) {
      transfer.ready.reject(error);
      transfer.ack?.reject(error);
      transfer.stream.destroy(result.state === 'closed' ? undefined : error);
    }
    transfers.clear();
    disconnect();
    completion.resolve(result);
  }
  void (async () => {
    try {
      for (;;) {
        const next = record(await channel.read());
        if (next.type === 'receipt') {
          const result = checkedReceipt(binding, next.receipt);
          if (result.state === 'open' || (result.state === 'closed' && result.tunnelId !== receipt.tunnelId))
            throw fault('WRITE_CONFLICT', 'receipt');
          finish(requestedFailure ? failedPreview(binding, requestedFailure) : result);
          return;
        }
        const id = string(next.id);
        const transfer = transfers.get(id);
        if (!transfer) continue; // A destroyed child can have a final frame in flight.
        switch (next.type) {
          case 'ready': transfer.ready.resolve(); break;
          case 'data':
            if (transfer.stream.push(frameBytes(next.data))) await channel.send({ type: 'drained', id });
            else transfer.needsDrain = true;
            break;
          case 'end': transfer.stream.push(null); break;
          case 'ack': transfer.ack?.resolve(); break;
          case 'streamError': {
            const reason = streamError(next.problem as CommandError);
            transfer.ready.reject(reason);
            transfer.ack?.reject(reason);
            transfer.stream.destroy(reason);
            break;
          }
          default: throw fault('PROTOCOL_UNSUPPORTED', 'stream');
        }
      }
    } catch (error) { finish(failedPreview(binding, requestedFailure ?? error, input.commandId)); }
  })();

  function close() {
    if (!closing && !terminal) {
      closing = true;
      void channel.send({ type: 'close' }).catch(error => finish(failedPreview(binding, requestedFailure ?? error)));
    }
    return completion.promise;
  }

  return {
    receipt, completion: completion.promise, close,
    async connect(inputUrl, redirectedFrom) {
      if (terminal || closing) throw { error: terminal?.error ?? fault('HOST_OFFLINE', 'closed').error };
      let url: URL;
      try { url = destination(params.listener, inputUrl, redirectedFrom); }
      catch (error) { requestedFailure = error; await close(); throw error; }
      const id = randomUUID();
      async function submit(frame: Message) {
        transfer.ack = Promise.withResolvers<void>();
        await Promise.all([channel.send({ ...frame, id }), transfer.ack.promise]);
      }
      const stream = new Duplex({
        read() {
          if (transfer.needsDrain) {
            transfer.needsDrain = false;
            void channel.send({ type: 'drained', id }).catch(error => finish(failedPreview(binding, error)));
          }
        },
        write(bytes: Buffer, _encoding, done) {
          void (async () => {
            for (const data of chunks(bytes)) await submit({ type: 'write', data });
          })().then(() => done(), error => done(error));
        },
        final(done) { void submit({ type: 'finish' }).then(() => done(), error => done(error)); },
        destroy(error, done) {
          transfer.ready.reject(error ?? fault('HOST_OFFLINE', 'stream'));
          transfer.ack?.reject(error ?? fault('HOST_OFFLINE', 'stream'));
          transfers.delete(id);
          if (!terminal && !closing) void channel.send({ type: 'disconnect', id }).catch(() => {});
          done(error);
        },
      });
      stream.on('error', ignoreSocketError);
      const transfer: Transfer = { stream, ready: Promise.withResolvers<void>(), ack: undefined, needsDrain: false };
      transfers.set(id, transfer);
      try {
        await Promise.all([channel.send({ type: 'connect', id, url: url.href }), transfer.ready.promise]);
        return stream;
      } catch (error) { stream.destroy(); throw error; }
    },
  };
}
