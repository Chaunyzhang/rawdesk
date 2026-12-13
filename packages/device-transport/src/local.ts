import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createConnection, createServer, type NetConnectOpts, type Socket } from 'node:net';
import { basename, dirname, join, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import {
  platformLayout, type CommandEnvelope, type CommandError, type EngineEndpointRegistration,
  type ErrorCode, type InstanceAddress, type RequestEnvelope, type MethodOfKind, type OperationTypes, type Receipt, type WireCommandEnvelope,
} from '@rawdesk/contracts/base';

import type { UpdateLookup, UpdateStatus, WatchStatusParams } from '@rawdesk/contracts/update';
import type { OpenPortPreviewParams } from '@rawdesk/contracts/devices';
import type { PreviewChannel } from './port-preview.js';
export type { PortPreviewSession } from './port-preview.js';

export interface LocalEndpoint { instanceId: string; instanceRoot: string }
export interface LocalIdentity { instance: InstanceAddress; key: string }
export interface LocalClient {
  readonly instance: InstanceAddress;
  command<M extends MethodOfKind<'command'>>(request: CommandEnvelope<M>, signal?: AbortSignal): Promise<Receipt<OperationTypes[M]['result']>>;
  query<M extends MethodOfKind<'query'>>(request: CommandEnvelope<M>, signal?: AbortSignal, onEngine?: (address: string) => void): Promise<OperationTypes[M]['result']>;
  subscribe<M extends MethodOfKind<'subscription'>>(request: CommandEnvelope<M>): AsyncIterable<OperationTypes[M]['result']>;
}

export type ConnectLocal = (endpoint: LocalEndpoint) => Promise<LocalClient>;

export function isWorkspaceTool(method: string) {
  return ['workspaces.list', 'workspaces.find', 'workspaces.read', 'workspaces.write',
    'workspaces.diff', 'workspaces.transfer'].includes(method);
}

export function isWorkspaceOperation(method: string) {
  return isWorkspaceTool(method) || method === 'workspaces.gitGraph';
}

export type TargetDefault = 'role' | 'world' | 'instance';

const selfTarget = (method: string) => /^(assignments|wakeups)\./.test(method) ||
  ['organization.spawnWorker', 'inbox.ask', 'inbox.requestMaterial', 'artifacts.register'].includes(method);

// Session tokens prove the caller, so omitted targets default to the caller's own world, instance or role where unambiguous.
export function targetDefaultKind(method: string, ref: unknown): TargetDefault | undefined {
  if (method === 'organization.create' || method === 'assignments.read') return 'world';
  if (typeof ref !== 'string') return undefined;
  if (ref.endsWith('#/definitions/WorldAddress')) return 'world';
  if (ref.endsWith('#/definitions/InstanceAddress')) return isWorkspaceTool(method) ? undefined : 'instance';
  if (ref.endsWith('#/definitions/RoleAddress') && selfTarget(method)) return 'role';
  return undefined;
}

export function localFailure(code: ErrorCode, id?: unknown, location = 'local'): { error: CommandError } {
  const correlationId = typeof id === 'string' && id.length > 0 ? id : randomUUID();
  const retry = code === 'EFFECT_UNKNOWN' || code === 'HOST_OFFLINE' ? 'sameCommand' :
    code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none';
  return { error: { code, retry, location, correlationId } };
}

function errnoCode(reason: unknown): 'EPERM' | 'EACCES' | undefined {
  let current = reason;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const code = (current as { code?: unknown }).code;
    if (code === 'EPERM' || code === 'EACCES') return code;
    current = (current as { cause?: unknown }).cause;
  }
}

export function sandboxAccessDenied(reason: unknown, id?: string, env: NodeJS.ProcessEnv = process.env): { error: CommandError; hint: string } | undefined {
  const code = errnoCode(reason);
  if (!code) return undefined;
  const codex = Boolean(env.CODEX_SANDBOX);
  const hint = codex
    ? `Codex 沙箱拦截了连接 RawDesk 运行时（${code}）。请改用 RawDesk MCP 工具（tools_call）调用同一操作，或在会话允许时申请提权；不要重装或重启 RawDesk。`
    : `沙箱或系统权限拦截了连接 RawDesk 运行时（${code}）。请改用 RawDesk MCP 工具（tools_call）调用同一操作，或在权限允许的环境重试；不要重启 RawDesk。`;
  return { ...localFailure('ACCESS_DENIED', id, 'sandbox.' + code), hint };
}

function failure(reason: unknown, fallback: ErrorCode, id?: string): { error: CommandError; hint?: string } {
  if (reason && typeof reason === 'object' && 'error' in reason && reason.error) {
    return reason as { error: CommandError; hint?: string };
  }
  return sandboxAccessDenied(reason, id) ?? localFailure(fallback, id);
}

export function readLocalIdentity(endpoint: LocalEndpoint): LocalIdentity {
  if (basename(endpoint.instanceRoot) !== endpoint.instanceId) throw localFailure('INSTANCE_MISMATCH');
  const identity: LocalIdentity = JSON.parse(readFileSync(join(endpoint.instanceRoot, 'local-identity.json'), 'utf8'));
  if (identity.instance.instanceId !== endpoint.instanceId) throw localFailure('INSTANCE_MISMATCH');
  return identity;
}

export function localInstanceRoot(home: string, instanceId: string) {
  const dataHome = process.platform === 'win32' ? process.env.LOCALAPPDATA : process.env.XDG_DATA_HOME;
  return platformLayout().instanceRoot(home, instanceId, dataHome);
}

let windowsSid: string | undefined;
function currentSid() {
  if (windowsSid) return windowsSid;
  const output = execFileSync(join(process.env.SystemRoot!, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'],
    { encoding: 'utf8', windowsHide: true });
  const match = /,"(S-\d+(?:-\d+)+)"\s*$/i.exec(output);
  if (!match) throw localFailure('ACCESS_DENIED');
  return windowsSid = match[1]!;
}

export function socketDirectory(endpoint: LocalEndpoint): string {
  const root = realpathSync.native(endpoint.instanceRoot);
  const digest = createHash('sha256').update(root).digest('hex').slice(0, 20);
  if (process.platform === 'win32') {
    const directory = join(root, 'ipc', 'rd-' + currentSid() + '-' + digest);
    mkdirSync(directory, { recursive: true });
    return directory;
  }
  const uid = process.getuid!();
  const directory = dirname(platformLayout().localEndpoint(String(uid), digest, 'supervisor'));
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) throw localFailure('ACCESS_DENIED');
  return directory;
}

// The physical directory also holds readiness files. Windows pipes use a
// flat namespace with the user SID, canonical root digest and launch ID.
export function localIpcPath(directory: string, leaf: string, platform: NodeJS.Platform = process.platform) {
  if (!/^[\w.-]+$/.test(leaf) || leaf === '.' || leaf === '..') throw localFailure('INVALID_ARGUMENT');
  if (platform !== 'win32') return join(directory, leaf);
  const parts = directory.split(/[\\/]/);
  const index = parts.findLastIndex(part => /^rd-S-\d+(?:-\d+)+-[a-f0-9]{20}$/.test(part));
  if (index < 0) throw localFailure('INSTANCE_MISMATCH');
  const scope = parts[index]!.slice(3);
  const suffix = parts.slice(index + 1);
  if (suffix.some(part => !/^[\w-]+$/.test(part))) throw localFailure('INVALID_ARGUMENT');
  const service = suffix.length ? [...suffix, leaf].join('!') : leaf.replace(/\.sock$/, '');
  return '\\\\.\\pipe\\rawdesk-' + scope + '-' + service;
}

export function localSocket(path: string, platform: NodeJS.Platform = process.platform) {
  return platform !== 'win32' || path.startsWith('\\\\.\\pipe\\rawdesk-') ? path :
    localIpcPath(win32.dirname(path), win32.basename(path), platform);
}

// net.createConnection({ signal }) keeps its abort listener on the signal until the signal aborts, so every
// socket opened under a signal that outlives it stays reachable after it closes, with whatever reads from it.
// Tie the abort to the socket instead: it destroys the socket the same way and is removed when the socket closes.
export function connectWithSignal(options: NetConnectOpts, signal?: AbortSignal): Socket {
  const socket = createConnection(options);
  if (!signal) return socket;
  const abort = () => socket.destroy(Object.assign(new Error('The operation was aborted', { cause: signal.reason }),
    { name: 'AbortError', code: 'ABORT_ERR' }));
  if (signal.aborted) abort();
  else {
    signal.addEventListener('abort', abort, { once: true });
    socket.once('close', () => signal.removeEventListener('abort', abort));
  }
  return socket;
}

export function siblingEndpoint(path: string, leaf: string, platform: NodeJS.Platform = process.platform) {
  if (platform === 'win32' && path.startsWith('\\\\.\\pipe\\rawdesk-')) {
    if (!/^[\w.-]+$/.test(leaf) || !path.includes('!')) throw localFailure('INVALID_ARGUMENT');
    return path.slice(0, path.lastIndexOf('!') + 1) + leaf;
  }
  return localIpcPath((platform === 'win32' ? win32.dirname : dirname)(path), leaf, platform);
}

export function managedIoEndpoint(bridge: string, io: string, platform: NodeJS.Platform = process.platform) {
  if (platform === 'win32' && bridge.startsWith('\\\\.\\pipe\\rawdesk-')) {
    const prefix = /^(\\\\\.\\pipe\\rawdesk-S-\d+(?:-\d+)+-[a-f0-9]{20}-)/.exec(bridge);
    if (!prefix || !/^[\w-]+$/.test(io)) throw localFailure('INVALID_ARGUMENT');
    return prefix[1] + io + '.io';
  }
  const parent = platform === 'win32' ? win32.dirname : dirname;
  return localIpcPath(parent(parent(bridge)), io + '.io', platform);
}

export function socketPath(endpoint: LocalEndpoint, service: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(service)) throw localFailure('INVALID_ARGUMENT');
  const directory = socketDirectory(endpoint);
  const path = localIpcPath(directory, service === 'supervisor' ? 's.sock' : 'e-' + service + '.sock');
  if (process.platform !== 'win32' && Buffer.byteLength(path) > 96) throw localFailure('INVALID_ARGUMENT');
  return path;
}

function channel(socket: Socket) {
  const input = createInterface({ input: socket, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  let socketError: unknown;
  // Preserve underlying socket errors (such as EPERM/EACCES from a sandbox) while closing the reader.
  socket.on('error', error => {
    socketError ??= error;
    input.close();
  });
  async function readFrame() {
    const line = await lines.next();
    if (line.done) throw socketError ?? localFailure('HOST_OFFLINE');
    return JSON.parse(line.value);
  }
  return {
    readFrame,
    error: () => socketError,
    send(value: unknown) {
      return new Promise<void>((resolve, reject) =>
        socket.write(JSON.stringify(value) + '\n', error => error ? reject(socketError ?? error) : resolve()));
    },
    async read() {
      const frame = await readFrame();
      if (frame.error) throw { error: frame.error, ...(typeof frame.hint === 'string' && { hint: frame.hint }) };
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

type Handle = (frame: { kind: string; worldId?: string; mailWriter?: boolean; request: WireCommandEnvelope }, source: InstanceAddress,
  signal: AbortSignal) => AsyncIterable<unknown>;
type HandlePreview = (request: WireCommandEnvelope, wire: PreviewChannel, signal: AbortSignal) => Promise<void>;

export async function listenLocal(endpoint: LocalEndpoint, service: string, handle: Handle, preview?: HandlePreview) {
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
      if (service === 'supervisor' && frame.kind === 'portPreview' && preview) {
        await preview(frame.request, wire, stop.signal);
        return;
      }
      if (service !== 'supervisor') {
        const request = frame.request as WireCommandEnvelope | undefined;
        if (!request?.target || (!isWorkspaceOperation(request.method) &&
          (request.target.instanceId !== instanceId || request.target.deviceId !== deviceId))) {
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

async function open(endpoint: LocalEndpoint, identity: LocalIdentity, service: string, signal?: AbortSignal, onAddress?: (address: string) => void) {
  const path = socketPath(endpoint, service);
  onAddress?.(path);
  const socket = connectWithSignal({ path }, signal);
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
    throw wire.error() ?? reason;
  }
}

async function discover(endpoint: LocalEndpoint, identity: LocalIdentity, signal?: AbortSignal, worldId?: string, mailWriter = false) {
  const { socket, wire } = await open(endpoint, identity, 'supervisor', signal);
  try {
    await wire.send({ kind: 'discover', worldId, ...(mailWriter && { mailWriter }) });
    const writer: EngineEndpointRegistration = (await wire.read()).value;
    if (writer.deviceId !== identity.instance.deviceId || writer.instanceId !== identity.instance.instanceId) {
      throw localFailure('INSTANCE_MISMATCH');
    }
    return writer.engineLaunchId;
  } finally { socket.destroy(); }
}

function clientFor(endpoint: LocalEndpoint, identity: LocalIdentity, fixedService?: string) {
  async function* exchange(kind: string, request: WireCommandEnvelope, signal?: AbortSignal, selected = fixedService, onEngine?: (address: string) => void) {
    let socket: Socket | undefined;
    let sent = false;
    try {
      const service = selected ?? await discover(endpoint, identity, signal, request.target.worldId);
      const connection = await open(endpoint, identity, service, signal, onEngine);
      socket = connection.socket;
      signal?.throwIfAborted();
      sent = true;
      await connection.wire.send({ kind, request });
      for (;;) {
        const frame = await connection.wire.read();
        if (frame.done) return;
        yield frame.value;
        if (kind !== 'subscription') return;
      }
    } catch (reason) {
      if (signal?.aborted) {
        if (sent && kind === 'command') throw localFailure('EFFECT_UNKNOWN', request.commandId);
        return;
      }
      const problem = failure(reason, 'HOST_OFFLINE', request.commandId);
      if (sent && kind === 'command' && problem.error.code === 'HOST_OFFLINE') {
        throw localFailure('EFFECT_UNKNOWN', request.commandId);
      }
      throw problem;
    } finally { socket?.destroy(); }
  }
  async function single(kind: string, request: WireCommandEnvelope, selected?: string, signal?: AbortSignal, onEngine?: (address: string) => void) {
    for await (const value of exchange(kind, request, signal, selected, onEngine)) return value;
    throw localFailure('HOST_OFFLINE', request.commandId);
  }
  return {
    instance: identity.instance,
    async command(request: WireCommandEnvelope, signal?: AbortSignal) {
      try {
        const mail = !fixedService && (request.method === 'conversation.send' ||
          (request.method === 'session.command' && (request.params.command as WireCommandEnvelope)?.method === 'conversation.send'));
        const discoverWriter = () => discover(endpoint, identity, signal, request.target.worldId, true);
        let selected = mail ? await discoverWriter() : fixedService;
        for (;;) {
          try {
            const receipt = await single('command', request, selected, signal);
            if (receipt.status === 'failed') {
              throw { error: receipt.error, ...(typeof receipt.hint === 'string' && { hint: receipt.hint }) };
            }
            return receipt;
          } catch (reason) {
            const { error } = failure(reason, 'HOST_OFFLINE', request.commandId);
            const writerConflict = error.code === 'WRITE_CONFLICT' && error.location === 'runtime.writer';
            const disconnected = error.location === 'local' && (error.code === 'HOST_OFFLINE' || error.code === 'EFFECT_UNKNOWN');
            if (signal?.aborted || !mail || (!writerConflict && !disconnected)) throw reason;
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
    query: (request: WireCommandEnvelope, signal?: AbortSignal, onEngine?: (address: string) => void) => single('query', request, undefined, signal, onEngine),
    subscribe: (request: WireCommandEnvelope) => ({
      [Symbol.asyncIterator]() {
        const stop = new AbortController();
        const stream = exchange('subscription', request, stop.signal);
        return { next: () => stream.next(), return: () => { stop.abort(); return stream.return(); } };
      },
    }),
  };
}

export async function connectLocal(endpoint: LocalEndpoint, commandId?: string, signal?: AbortSignal): Promise<LocalClient> {
  try {
    const identity = readLocalIdentity(endpoint);
    await discover(endpoint, identity, signal);
    return clientFor(endpoint, identity);
  } catch (reason) { throw failure(reason, 'HOST_OFFLINE', commandId); }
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

export async function connectSupervisor(endpoint: LocalEndpoint, signal?: AbortSignal): Promise<SupervisorClient> {
  try {
    const identity = readLocalIdentity(endpoint);
    const connection = await open(endpoint, identity, 'supervisor', signal);
    connection.socket.end();
    return clientFor(endpoint, identity, 'supervisor');
  } catch (reason) { throw failure(reason, 'HOST_OFFLINE'); }
}

export const executorSessionMethod = 'executor.sessionRpc';

export async function connectExecutorSession(endpoint: LocalEndpoint, commandId?: string) {
  let identity: LocalIdentity;
  try {
    identity = readLocalIdentity(endpoint);
    const config = JSON.parse(readFileSync(join(endpoint.instanceRoot, 'instance-config.json'), 'utf8'));
    if (config?.mode !== 'executor' || config.address?.instanceId !== identity.instance.instanceId ||
        config.address?.deviceId !== identity.instance.deviceId) throw localFailure('INSTANCE_MISMATCH', commandId);
  } catch (error) { throw failure(error, 'HOST_OFFLINE', commandId); }
  return { instance: identity.instance, async call(secret: string, command: WireCommandEnvelope) {
    let socket: Socket | undefined;
    let sent = false;
    let reply;
    try {
      const connection = await open(endpoint, identity, 'supervisor', AbortSignal.timeout(30_000));
      socket = connection.socket;
      sent = true;
      await connection.wire.send({ kind: 'executorSession', request: { protocolMajor: 1, method: executorSessionMethod,
        commandId: command.commandId, target: identity.instance, params: { secret, command } } });
      reply = await connection.wire.readFrame();
      if (reply === null || typeof reply !== 'object' || Array.isArray(reply)) throw localFailure('EFFECT_UNKNOWN');
    } catch (error) {
      if (!sent && error && typeof error === 'object' && 'error' in error) throw error;
      const denied = !sent ? sandboxAccessDenied(error, command.commandId) : undefined;
      if (denied) throw denied;
      const problem = localFailure(sent ? 'EFFECT_UNKNOWN' : 'HOST_OFFLINE', command.commandId);
      if (sent) problem.error.retry = 'reconcileFirst';
      throw problem;
    } finally { socket?.destroy(); }
    if (reply.error) throw { error: reply.error, ...(typeof reply.hint === 'string' && { hint: reply.hint }) };
    return reply.value;
  } };
}

export async function connectPortPreview(endpoint: LocalEndpoint) {
  let identity: LocalIdentity;
  try { identity = readLocalIdentity(endpoint); }
  catch (reason) { throw failure(reason, 'HOST_OFFLINE'); }
  const { listPortsMethod, openPreviewMethod, openPreviewSession, readListenerSnapshot } = await import('./port-preview.js');
  async function supervisor(signal?: AbortSignal) {
    try { return await open(endpoint, identity, 'supervisor', signal); }
    catch (reason) { throw failure(reason, 'HOST_OFFLINE'); }
  }
  return {
    instance: identity.instance,
    async listPorts(target: InstanceAddress, signal?: AbortSignal) {
      const request = { method: listPortsMethod, protocolMajor: 1, commandId: randomUUID(), target, params: {} };
      const { socket, wire } = await supervisor(signal);
      try {
        await wire.send({ kind: 'query', request });
        return readListenerSnapshot(target, (await wire.read()).value);
      } catch (reason) { throw failure(reason, 'HOST_OFFLINE', request.commandId); }
      finally { socket.destroy(); }
    },
    async openPortPreview(target: InstanceAddress, params: OpenPortPreviewParams, signal?: AbortSignal) {
      const request = { method: openPreviewMethod, protocolMajor: 1, commandId: randomUUID(), target, params };
      const { socket, wire } = await supervisor(signal);
      try {
        await wire.send({ kind: 'portPreview', request });
        return await openPreviewSession(request, wire, () => socket.destroy());
      } catch (reason) {
        socket.destroy();
        throw failure(reason, 'HOST_OFFLINE', request.commandId);
      }
    },
  };
}
export type PortPreviewClient = Awaited<ReturnType<typeof connectPortPreview>>;
