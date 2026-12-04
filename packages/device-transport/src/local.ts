import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  macOSLayout, type CommandEnvelope, type CommandError, type EngineEndpointRegistration,
  type ErrorCode, type InstanceAddress, type RequestEnvelope, type MethodOfKind, type OperationTypes, type Receipt, type WireCommandEnvelope,
} from '@rawdesk/contracts/base';

import type { UpdateLookup, UpdateStatus, WatchStatusParams } from '@rawdesk/contracts/update';

export interface LocalEndpoint { instanceId: string; instanceRoot: string }
export interface LocalIdentity { instance: InstanceAddress; key: string }
export interface LocalClient {
  readonly instance: InstanceAddress;
  command<M extends MethodOfKind<'command'>>(request: CommandEnvelope<M>): Promise<Receipt<OperationTypes[M]['result']>>;
  query<M extends MethodOfKind<'query'>>(request: CommandEnvelope<M>): Promise<OperationTypes[M]['result']>;
  subscribe<M extends MethodOfKind<'subscription'>>(request: CommandEnvelope<M>): AsyncIterable<OperationTypes[M]['result']>;
}

export type ConnectLocal = (endpoint: LocalEndpoint) => Promise<LocalClient>;

export function localFailure(code: ErrorCode, id?: unknown): { error: CommandError } {
  const correlationId = typeof id === 'string' && id.length > 0 ? id : randomUUID();
  const retry = code === 'EFFECT_UNKNOWN' || code === 'HOST_OFFLINE' ? 'sameCommand' :
    code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none';
  return { error: { code, retry, location: 'local', correlationId } };
}

function failure(reason: unknown, fallback: ErrorCode, id?: string): { error: CommandError } {
  if (reason && typeof reason === 'object' && 'error' in reason && reason.error) {
    return reason as { error: CommandError };
  }
  return localFailure(fallback, id);
}

export function readLocalIdentity(endpoint: LocalEndpoint): LocalIdentity {
  if (basename(endpoint.instanceRoot) !== endpoint.instanceId) throw localFailure('INSTANCE_MISMATCH');
  const identity: LocalIdentity = JSON.parse(readFileSync(join(endpoint.instanceRoot, 'local-identity.json'), 'utf8'));
  if (identity.instance.instanceId !== endpoint.instanceId) throw localFailure('INSTANCE_MISMATCH');
  return identity;
}

export function socketDirectory(endpoint: LocalEndpoint): string {
  const digest = createHash('sha256').update(realpathSync(endpoint.instanceRoot)).digest('hex').slice(0, 20);
  const uid = process.getuid!();
  const directory = `/tmp/rd-${uid}-${digest}`;
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) throw localFailure('ACCESS_DENIED');
  return directory;
}

function socketPath(endpoint: LocalEndpoint, service: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(service)) throw localFailure('INVALID_ARGUMENT');
  const name = service === 'supervisor' ? macOSLayout.supervisorSocket : macOSLayout.engineSocket(service);
  const path = join(socketDirectory(endpoint), name);
  if (Buffer.byteLength(path) > 96) throw localFailure('INVALID_ARGUMENT');
  return path;
}

function channel(socket: Socket) {
  const input = createInterface({ input: socket, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  // A peer can cancel after its reader has closed but before our last write completes.
  socket.on('error', () => input.close());
  return {
    send(value: unknown) {
      return new Promise<void>((resolve, reject) =>
        socket.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve()));
    },
    async read() {
      const line = await lines.next();
      if (line.done) throw localFailure('HOST_OFFLINE');
      const frame = JSON.parse(line.value);
      if (frame.error) throw { error: frame.error };
      return frame;
    },
  };
}

function proof(identity: LocalIdentity, service: string, client: string, server: string, side: string) {
  return createHmac('sha256', identity.key).update(JSON.stringify([
    1, identity.instance.deviceId, identity.instance.instanceId, service, client, server, side,
  ])).digest('hex');
}

function verify(actual: unknown, expected: string) {
  if (typeof actual !== 'string' || !/^[a-f0-9]{64}$/.test(actual) ||
      !timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))) throw localFailure('ACCESS_DENIED');
}

type Handle = (frame: { kind: string; companyId?: string; mailWriter?: boolean; request: WireCommandEnvelope }, source: InstanceAddress,
  signal: AbortSignal) => AsyncIterable<unknown>;

export async function listenLocal(endpoint: LocalEndpoint, service: string, handle: Handle) {
  const identity = readLocalIdentity(endpoint);
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    const stop = new AbortController();
    socket.on('end', () => stop.abort());
    socket.on('close', () => { sockets.delete(socket); stop.abort(); });
    const wire = channel(socket);
    async function serve() {
      const hello = await wire.read();
      const { deviceId, instanceId } = identity.instance;
      if (hello.protocolMajor !== 1) throw localFailure('PROTOCOL_UNSUPPORTED');
      if (hello.instance?.deviceId !== deviceId || hello.instance?.instanceId !== instanceId ||
          hello.service !== service) throw localFailure('INSTANCE_MISMATCH');
      const nonce = randomBytes(32).toString('hex');
      await wire.send({ instance: identity.instance, nonce, proof: proof(identity, service, hello.nonce, nonce, 'server') });
      verify((await wire.read()).proof, proof(identity, service, hello.nonce, nonce, 'client'));
      await wire.send({ ready: true });
      const frame = await wire.read();
      if (service !== 'supervisor') {
        const request = frame.request as WireCommandEnvelope | undefined;
        if (request?.target?.instanceId !== instanceId || request.target.deviceId !== deviceId) {
          throw localFailure('INSTANCE_MISMATCH', request?.commandId);
        }
        if (request.protocolMajor !== 1) throw localFailure('PROTOCOL_UNSUPPORTED', request.commandId);
        if (frame.kind !== 'query' && frame.kind !== 'command' && frame.kind !== 'subscription') {
          throw localFailure('INVALID_ARGUMENT', request.commandId);
        }
      }
      for await (const value of handle(frame, identity.instance, stop.signal)) await wire.send({ value });
      if (frame.kind === 'subscription' && !stop.signal.aborted) await wire.send({ done: true });
    }
    void serve().catch(async reason => {
      if (!socket.destroyed) await wire.send(failure(reason, 'HOST_OFFLINE')).catch(() => {});
    }).finally(() => socket.end());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath(endpoint, service), resolve);
  });
  return { close: () => new Promise<void>(resolve => {
    server.close(() => resolve());
    for (const socket of sockets) socket.destroy();
  }) };
}

async function open(endpoint: LocalEndpoint, identity: LocalIdentity, service: string, signal?: AbortSignal) {
  const socket = createConnection({ path: socketPath(endpoint, service), ...(signal && { signal }) });
  const wire = channel(socket);
  try {
    const nonce = randomBytes(32).toString('hex');
    await wire.send({ protocolMajor: 1, service, instance: identity.instance, nonce });
    const reply = await wire.read();
    if (reply.instance?.deviceId !== identity.instance.deviceId ||
        reply.instance.instanceId !== identity.instance.instanceId) throw localFailure('INSTANCE_MISMATCH');
    verify(reply.proof, proof(identity, service, nonce, reply.nonce, 'server'));
    await wire.send({ proof: proof(identity, service, nonce, reply.nonce, 'client') });
    await wire.read();
    return { socket, wire };
  } catch (reason) {
    socket.destroy();
    throw reason;
  }
}

async function discover(endpoint: LocalEndpoint, identity: LocalIdentity, signal?: AbortSignal, companyId?: string, mailWriter = false) {
  const { socket, wire } = await open(endpoint, identity, 'supervisor', signal);
  try {
    await wire.send({ kind: 'discover', companyId, ...(mailWriter && { mailWriter }) });
    const writer: EngineEndpointRegistration = (await wire.read()).value;
    if (writer.deviceId !== identity.instance.deviceId || writer.instanceId !== identity.instance.instanceId) {
      throw localFailure('INSTANCE_MISMATCH');
    }
    return writer.engineLaunchId;
  } finally { socket.destroy(); }
}

function clientFor(endpoint: LocalEndpoint, identity: LocalIdentity, fixedService?: string) {
  async function* exchange(kind: string, request: WireCommandEnvelope, signal?: AbortSignal, selected = fixedService) {
    let socket: Socket | undefined;
    let sent = false;
    try {
      const service = selected ?? await discover(endpoint, identity, signal, request.target.companyId);
      const connection = await open(endpoint, identity, service, signal);
      socket = connection.socket;
      sent = true;
      await connection.wire.send({ kind, request });
      for (;;) {
        const frame = await connection.wire.read();
        if (frame.done) return;
        yield frame.value;
        if (kind !== 'subscription') return;
      }
    } catch (reason) {
      if (signal?.aborted) return;
      const problem = failure(reason, 'HOST_OFFLINE', request.commandId);
      if (sent && kind === 'command' && problem.error.code === 'HOST_OFFLINE') {
        throw localFailure('EFFECT_UNKNOWN', request.commandId);
      }
      throw problem;
    } finally { socket?.destroy(); }
  }
  async function single(kind: string, request: WireCommandEnvelope, selected?: string) {
    for await (const value of exchange(kind, request, undefined, selected)) return value;
    throw localFailure('HOST_OFFLINE', request.commandId);
  }
  return {
    instance: identity.instance,
    async command(request: WireCommandEnvelope) {
      try {
        const mail = !fixedService && (request.method === 'conversation.send' ||
          (request.method === 'session.command' && (request.params.command as WireCommandEnvelope)?.method === 'conversation.send'));
        const discoverWriter = () => discover(endpoint, identity, undefined, request.target.companyId, true);
        let selected = mail ? await discoverWriter() : fixedService;
        for (;;) {
          try {
            const receipt = await single('command', request, selected);
            if (receipt.status === 'failed') throw { error: receipt.error };
            return receipt;
          } catch (reason) {
            const { error } = failure(reason, 'HOST_OFFLINE', request.commandId);
            const writerConflict = error.code === 'WRITE_CONFLICT' && error.location === 'runtime.writer';
            const disconnected = error.location === 'local' && (error.code === 'HOST_OFFLINE' || error.code === 'EFFECT_UNKNOWN');
            if (!mail || (!writerConflict && !disconnected)) throw reason;
            // Discovery may have raced the transfer. Only a different writer may
            // reconcile this exact envelope, including an ACK lost with the old socket.
            const next = await discoverWriter();
            if (next === selected) throw reason;
            selected = next;
          }
        }
      } catch (reason) {
        const problem = failure(reason, 'HOST_OFFLINE', request.commandId);
        if (problem.error.code !== 'EFFECT_UNKNOWN') throw problem;
        return { status: 'needsReconciliation', commandId: request.commandId, ...problem };
      }
    },
    query: (request: WireCommandEnvelope) => single('query', request),
    subscribe: (request: WireCommandEnvelope) => ({
      [Symbol.asyncIterator]() {
        const stop = new AbortController();
        const stream = exchange('subscription', request, stop.signal);
        return { next: () => stream.next(), return: () => { stop.abort(); return stream.return(); } };
      },
    }),
  };
}

export async function connectLocal(endpoint: LocalEndpoint): Promise<LocalClient> {
  try {
    const identity = readLocalIdentity(endpoint);
    await discover(endpoint, identity);
    return clientFor(endpoint, identity);
  } catch (reason) { throw failure(reason, 'HOST_OFFLINE'); }
}

// The supervisor and candidate preflight can address a specific launch before discovery changes.
export function engineAt(endpoint: LocalEndpoint, launch: string) {
  if (launch === 'supervisor') throw localFailure('INVALID_ARGUMENT');
  return clientFor(endpoint, readLocalIdentity(endpoint), launch);
}

export interface SupervisorClient {
  instance: InstanceAddress;
  query(request: RequestEnvelope<'runtime.updateStatus', InstanceAddress, UpdateLookup>): Promise<UpdateStatus>;
  command(request: RequestEnvelope<'runtime.rollback', InstanceAddress, UpdateLookup>): Promise<Receipt<UpdateStatus>>;
  subscribe(request: RequestEnvelope<'runtime.watchStatus', InstanceAddress, WatchStatusParams>): AsyncIterable<UpdateStatus>;
}

export async function connectSupervisor(endpoint: LocalEndpoint): Promise<SupervisorClient> {
  try {
    const identity = readLocalIdentity(endpoint);
    const connection = await open(endpoint, identity, 'supervisor');
    connection.socket.end();
    return clientFor(endpoint, identity, 'supervisor');
  } catch (reason) { throw failure(reason, 'HOST_OFFLINE'); }
}
