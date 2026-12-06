import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdir, unlink } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual as equal } from 'node:util';
import { canonicalJson, type CommandError, type CompanyAddress, type InstanceAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { sameCompany, sameInstance, type PeerIdentity } from '@rawdesk/contracts/devices';
import { checkRemoteRpcReply, type AuthenticatedExecutionLink, type RemoteRoundRef, type RemoteSessionRPC,
  type RemoteSessionRPCLookup } from '@rawdesk/contracts/devices/execution';
import { operations as domains } from '@rawdesk/contracts/devices/operations';
import { operations as base } from '@rawdesk/contracts/base';
import { operations as work } from '@rawdesk/contracts/work/operations';
import { operations as collaboration } from '@rawdesk/contracts/collaboration/operations';
import { operations as intervention } from '@rawdesk/contracts/intervention/operations';
import { operations as original } from '@rawdesk/contracts/original/operations';
import { operations as organization } from '@rawdesk/contracts/organization/operations';
import { operations as approval } from '@rawdesk/contracts/approval/operations';
import { operations as accounting } from '@rawdesk/contracts/accounting/operations';
import { operations as harness } from '@rawdesk/contracts/harness';
import { operations as round } from '@rawdesk/contracts/round/operations';
import { operations as owner } from '@rawdesk/contracts/owner/operations';
import type { MCPRequest } from '@rawdesk/contracts/tree';
import { getValidator as treeValidator } from '@rawdesk/contracts/tree/validate';
import { executorSessionMethod, localFailure, sessionWorkspaceMethods, siblingEndpoint } from '@rawdesk/device-transport/local';
import { LanPeerFailure } from '@rawdesk/device-transport/lan';
import { bootId, readProcessSnapshot, socketPeerPid } from '@rawdesk/process-platform/process-identity';
import { inventoryKey, publishRecord, readInventory, readLaunch, readRecord } from './inventory.js';
import type { PeerLaunch } from './peer-executor.js';
import { reconnectTree, registerTreeController } from './reconnect.js';
import type { startPairing } from './pairing.js';
type Route = Pick<Awaited<ReturnType<typeof startPairing>>, 'live' | 'request' | 'onLink'>;
type Live = NonNullable<ReturnType<Route['live']>>;
type ReceiptIdentity = Pick<RemoteSessionRPC, 'origin' | 'originalRequestId' | 'parameterDigest'>;
type SavedBinding = { origin: RemoteRoundRef; cli: string; mcp: string };
type Attachment = { stop: AbortController; generation: number; closed: Promise<void>; finish?: () => void };
type Session = { saved: SavedBinding; attachment?: Attachment; draining?: Promise<void> };
type Payload = Pick<RemoteSessionRPC, 'command' | 'tokenDigest' | 'sequence' | 'bytesBase64' | 'via'>;
const operations: Readonly<Record<string, { kind: string; callers: readonly string[] }>> = {
  ...base, ...work, ...collaboration, ...intervention, ...original, ...organization, ...approval, ...accounting, ...harness,
  ...round, ...owner, ...domains,
};
const refused = new Set(['ACCESS_DENIED', 'WRITE_CONFLICT', 'INVALID_ARGUMENT', 'INSTANCE_MISMATCH',
  'PEER_IDENTITY_MISMATCH', 'PROTOCOL_UNSUPPORTED', 'NOT_FOUND']);
const validCommand = baseValidator('#/definitions/CommandEnvelope') as (value: unknown) => value is WireCommandEnvelope;
const validError = baseValidator('#/definitions/CommandError') as (value: unknown) => value is CommandError;
const validMcp = treeValidator('#/definitions/McpRequest') as (value: unknown) => value is MCPRequest;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const companyOf = (origin: RemoteRoundRef): CompanyAddress => {
  const { deviceId, instanceId, companyId } = origin.round.role;
  return { deviceId, instanceId, companyId };
};
function originOf({ permit, tree }: PeerLaunch): RemoteRoundRef {
  return { round: permit.binding.round, execution: permit.binding.execution, tree };
}
function samePeerCompany(peer: PeerIdentity, company: CompanyAddress) {
  return peer.mode === 'company' && sameCompany({ ...peer.address, companyId: peer.companyId! }, company);
}
function rpcError(code: CommandError['code'], id: string) {
  const { error } = localFailure(code, id);
  return { error: { ...error, location: 'execution.rpc',
    retry: code === 'EFFECT_UNKNOWN' ? 'reconcileFirst' as const : code === 'HOST_OFFLINE' ? 'none' as const : error.retry } };
}
function httpError(error: CommandError) {
  const body = JSON.stringify({ error });
  const status = error.code === 'HOST_OFFLINE' || error.code === 'EFFECT_UNKNOWN' ? '503 Service Unavailable' : '403 Forbidden';
  return Buffer.from(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`).toString('base64');
}
function wire(company: CompanyAddress, frame: RemoteSessionRPC | RemoteSessionRPCLookup): WireCommandEnvelope {
  return { protocolMajor: 1, target: company, method: frame.kind, commandId: frame.originalRequestId, params: { frame } };
}
async function currentLink(route: Route, live: Live, company: CompanyAddress, execution: InstanceAddress, signal: AbortSignal) {
  if (!samePeerCompany(live.peer, company)) throw localFailure('PEER_IDENTITY_MISMATCH');
  const info = await route.request(live.peer, live.connectionGeneration, 'query', {
    protocolMajor: 1, commandId: randomUUID(), method: 'execution.rpcLink', target: company, params: {},
  }, signal) as { engineLaunchId?: unknown };
  if (typeof info?.engineLaunchId !== 'string' || !info.engineLaunchId) throw localFailure('PROTOCOL_UNSUPPORTED');
  return { company, execution, engineLaunchId: info.engineLaunchId, connectionGeneration: live.connectionGeneration,
    commandVersions: live.commandVersions };
}
function requestHeader(link: AuthenticatedExecutionLink) {
  return { protocolMajor: 1 as const, sender: link.execution,
    receiver: { deviceId: link.company.deviceId, instanceId: link.company.instanceId },
    engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration, requestId: randomUUID() };
}
async function records<T extends object>(directory: string): Promise<T[]> {
  let names: string[];
  try { names = await readdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return (await Promise.all(names.filter(name => name.endsWith('.json')).map(name => readRecord<T>(join(directory, name)))))
    .filter(value => value !== undefined);
}
export function executorSessionRpc(root: string, local: InstanceAddress, versionRoot: string, pairing: () => Route) {
  const lifetime = new AbortController();
  const sessions = new Map<string, Session>();
  const cli = new Map<string, Session>();
  const sending = new Map<string, { generation: number; done: Promise<void> }>();
  const observedGeneration = new Map<string, number>();
  let restored = Promise.resolve();
  const bindingsDir = join(root, 'peer-rpc-bindings');
  const pendingDir = join(root, 'peer-rpc-pending');
  const bindingFile = (launchId: string) => join(bindingsDir, inventoryKey([launchId]) + '.json');
  const launchFile = (launchId: string) => join(root, 'peer-launches', inventoryKey([launchId]) + '.json');
  const pendingFile = (id: ReceiptIdentity) => join(pendingDir, inventoryKey([id.origin.tree.launchId, id.originalRequestId]) + '.json');
  let unsubscribe: (() => void) | undefined;
  function listenBinding(saved: SavedBinding) {
    const session: Session = { saved };
    sessions.set(saved.origin.tree.launchId, session);
    cli.set(saved.cli, session);
    return session;
  }
  function detach(session: Session, attached = session.attachment) {
    if (!attached) return;
    if (session.attachment === attached) {
      delete session.attachment;
      session.draining = attached.closed;
    }
    attached.stop.abort();
    const finish = attached.finish;
    delete attached.finish;
    finish?.();
  }
  async function forget(file: string) {
    try { await unlink(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  async function dispatch<T>(identity: ReceiptIdentity, payload: Payload, signal: AbortSignal, decode: (base64: string) => T) {
    const id = identity.originalRequestId, company = companyOf(identity.origin);
    const route = pairing(), live = route.live(company);
    if (!live || live.signal.aborted || signal.aborted) throw rpcError('HOST_OFFLINE', id);
    const callSignal = AbortSignal.any([signal, live.signal, lifetime.signal, AbortSignal.timeout(30_000)]);
    const file = pendingFile(identity);
    if (sending.has(file)) throw rpcError('WRITE_CONFLICT', id);
    const done = Promise.withResolvers<void>();
    sending.set(file, { generation: live.connectionGeneration, done: done.promise });
    let sent = false;
    let claimed = false;
    try {
      const link = await currentLink(route, live, company, local, callSignal);
      if (callSignal.aborted) throw rpcError('HOST_OFFLINE', id);
      const saved = await publishRecord(file, identity, true);
      if (!saved.created) {
        // An earlier possibly sent call is handled only by lookup.
        if (!equal(saved.entry, identity)) throw rpcError('WRITE_CONFLICT', id);
        throw rpcError('EFFECT_UNKNOWN', id);
      }
      claimed = true;
      const frame: RemoteSessionRPC = { ...identity, ...payload, kind: 'execution.rpc', header: requestHeader(link) };
      const raw = await route.request(live.peer, live.connectionGeneration, 'command', wire(company, frame), callSignal, () => { sent = true; });
      const problem = checkRemoteRpcReply(link, frame, raw);
      if (problem) throw rpcError('EFFECT_UNKNOWN', id);
      const { outcome } = raw as import('@rawdesk/contracts/devices/execution').RemoteSessionRPCReply;
      const response = decode(outcome.replyBase64!);
      await forget(file);
      return response;
    } catch (reason) {
      if (sent) {
        if (reason instanceof LanPeerFailure && validError(reason.error) && refused.has(reason.error.code)) {
          await forget(file);
          throw { error: reason.error };
        }
        throw rpcError('EFFECT_UNKNOWN', id);
      }
      if (claimed) await forget(file);
      const error = (reason as { error?: unknown })?.error;
      if (callSignal.aborted || !route.live(company) || (validError(error) && error.code === 'HOST_OFFLINE'))
        throw rpcError('HOST_OFFLINE', id);
      if (validError(error)) throw { error: { ...error, correlationId: id } };
      throw rpcError('EFFECT_UNKNOWN', id);
    } finally {
      sending.delete(file);
      done.resolve();
    }
  }

  async function handleProxy(request: MCPRequest, session: Session, generation: number, engineLaunchId: string, signal: AbortSignal) {
    const { saved } = session;
    const { origin } = saved;
    const company = companyOf(origin);
    if (!validMcp(request) || !equal(origin.tree, request.tree) ||
        request.commandId !== `${request.tree.launchId}:${request.sequence}` ||
        request.header.requestId !== request.commandId || request.header.protocolMajor !== 1 ||
        !sameInstance(request.header.sender, local) || !sameInstance(request.header.receiver, company) ||
        request.header.connectionGeneration !== generation || request.header.engineLaunchId !== engineLaunchId)
      throw localFailure('ACCESS_DENIED');
    let response: string;
    try {
      const bytes = Buffer.from(request.bytesBase64, 'base64');
      const end = bytes.indexOf('\r\n');
      const path = /^(\S+) \/([^/?\s]+) (HTTP\/1\.[01])$/.exec(bytes.subarray(0, end).toString('ascii'));
      if (!path || digest(path[2]!) !== saved.mcp) throw rpcError('ACCESS_DENIED', request.commandId);
      // Substitute only the loopback capability in the request line before
      // hashing the transport payload. Headers and body retain their bytes.
      const forwarded = Buffer.concat([Buffer.from(`${path[1]} /${saved.mcp} ${path[3]}`), bytes.subarray(end)]);
      response = await dispatch({ origin, originalRequestId: request.commandId, parameterDigest: digest(forwarded) },
        { via: 'mcp', sequence: request.sequence, bytesBase64: forwarded.toString('base64') }, signal, bytes => bytes);
    } catch (reason) {
      const error = (reason as { error?: unknown })?.error;
      response = httpError(validError(error) ? error : rpcError('EFFECT_UNKNOWN', request.commandId).error);
    }
    return { ...request, kind: 'tree.mcpReply', bytesBase64: response,
      header: { ...request.header, sender: request.header.receiver, receiver: request.header.sender } };
  }

  async function attach(session: Session, live: Live) {
    const { origin } = session.saved;
    const entry = await readLaunch(root, origin.tree.launchId);
    if (!entry?.proxy || !entry.agent || !equal(entry.tree, origin.tree) || !sameInstance(entry.execution, local) ||
        !sameInstance(entry.controller, origin.round.role)) throw localFailure('ACCESS_DENIED');
    const proxyPid = entry.proxy.pid;
    if (live.signal.aborted || lifetime.signal.aborted) throw localFailure('HOST_OFFLINE');
    if (session.attachment?.generation === live.connectionGeneration) return;
    detach(session);
    if (session.draining) await session.draining;
    if (live.signal.aborted || lifetime.signal.aborted) throw localFailure('HOST_OFFLINE');
    if (session.attachment?.generation === live.connectionGeneration) return;
    const stop = new AbortController();
    const socket = createConnection(siblingEndpoint(entry.controlSocket, 'm-remote.sock'));
    const closed = Promise.withResolvers<void>();
    const attached: Attachment = { stop, generation: live.connectionGeneration, closed: closed.promise };
    session.attachment = attached;
    socket.on('error', () => socket.destroy());
    const signal = AbortSignal.any([live.signal, stop.signal, lifetime.signal]);
    const stopSocket = () => socket.destroy();
    lifetime.signal.addEventListener('abort', stopSocket, { once: true });
    socket.once('close', () => {
      closed.resolve();
      stop.abort();
      lifetime.signal.removeEventListener('abort', stopSocket);
      if (session.attachment === attached) delete session.attachment;
      if (session.draining === attached.closed) delete session.draining;
    });
    try {
      await once(socket, 'connect', { signal });
      const lines = createInterface({ input: socket, crlfDelay: Infinity });
      socket.once('close', () => lines.close());
      const frames = lines[Symbol.asyncIterator]();
      let receivedGreeting = false;
      const greeting = frames.next().then(first => {
        receivedGreeting = !first.done;
        return first;
      });
      // Drain only a negotiated connection. A silent proxy cannot hold the next generation.
      const cancelGreeting = () => { if (!receivedGreeting) socket.destroy(); };
      signal.addEventListener('abort', cancelGreeting, { once: true });
      const verifyPeer = socketPeerPid(versionRoot, socket).then(pid => {
        if (pid !== proxyPid) throw localFailure('ACCESS_DENIED');
      });
      if (signal.aborted) cancelGreeting();
      const [, first] = await Promise.all([verifyPeer, greeting])
        .finally(() => signal.removeEventListener('abort', cancelGreeting));
      if (first.done) throw localFailure('HOST_OFFLINE');
      const { generation, engineLaunchId, drain } = JSON.parse(first.value);
      if (!Number.isSafeInteger(generation) || generation < 1 || typeof engineLaunchId !== 'string' || !engineLaunchId)
        throw localFailure('INVALID_ARGUMENT');
      const handled = new Set<Promise<void>>();
      attached.finish = drain === true
        ? () => { if (!socket.destroyed) socket.write('{"kind":"mcp.drain"}\n'); }
        : () => { void (async () => {
          while (handled.size) await Promise.allSettled(handled);
          socket.end();
        })(); };
      if (signal.aborted) {
        if (drain !== true) throw localFailure('HOST_OFFLINE');
        detach(session, attached);
      }
      void (async () => {
        for await (const line of { [Symbol.asyncIterator]: () => frames }) {
          const frame = JSON.parse(line);
          if (frame.kind === 'mcp.drained' && stop.signal.aborted && drain === true) {
            // The proxy stopped admitting HTTP before emitting this FIFO marker.
            await Promise.allSettled(handled);
            socket.end();
            return;
          }
          const task = handleProxy(frame, session, generation, engineLaunchId, signal).then(answer =>
            new Promise<void>((resolve, reject) => socket.write(JSON.stringify(answer) + '\n', error => error ? reject(error) : resolve())));
          handled.add(task);
          void task.catch(() => socket.destroy()).finally(() => handled.delete(task));
        }
      })().catch(() => socket.destroy());
    } catch (reason) {
      socket.destroy();
      throw signal.aborted ? localFailure('HOST_OFFLINE') : reason;
    }
    if (signal.aborted) throw localFailure('HOST_OFFLINE');
  }

  async function recover(live: Live, company: CompanyAddress) {
    const route = pairing();
    await restored;
    if (live.signal.aborted || lifetime.signal.aborted) return;
    const signal = AbortSignal.any([live.signal, lifetime.signal]);
    const link = await currentLink(route, live, company, local, signal);
    const entries = await readInventory(root);
    const bindings = await records<SavedBinding>(bindingsDir);
    let snapshot: Promise<[string, Awaited<ReturnType<typeof readProcessSnapshot>>]> | undefined;
    await Promise.allSettled(bindings.filter(saved => sameCompany(companyOf(saved.origin), company)).map(async saved => {
      if (live.signal.aborted || lifetime.signal.aborted) return;
      const { origin } = saved;
      const { launchId } = origin.tree;
      const entry = entries.find(candidate => equal(candidate.tree, origin.tree));
      if (!entry?.proxy || !entry.agent) return;
      const original = await readRecord<{ launch: PeerLaunch; phase: string }>(launchFile(launchId));
      if (!original || !['spending', 'opened'].includes(original.phase) || !equal(originOf(original.launch), origin)) return;
      const { launch } = original;
      const current = sessions.get(launchId);
      if (current?.attachment?.generation === live.connectionGeneration) return;
      const [boot, processes] = await (snapshot ??= Promise.all([bootId(versionRoot), readProcessSnapshot(versionRoot)]));
      const header = { ...launch.header, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration, requestId: randomUUID() };
      await reconnectTree(entry, { bootId: boot, processes, execution: local },
        { request: { kind: 'tree.challenge', header, tree: launch.tree, challenge: randomUUID() },
          expectedRound: launch.permit.binding.round, proxyHeader: header },
        async (original, next) => { await registerTreeController(versionRoot, original, next); });
      if (!equal(await readRecord<SavedBinding>(bindingFile(launchId)), saved)) return;
      const session = sessions.get(launchId) ?? listenBinding(saved);
      await attach(session, live);
    }));
    const pending = await records<ReceiptIdentity>(pendingDir);
    const requests = pending.filter(item => sameCompany(companyOf(item.origin), company) &&
      (sending.get(pendingFile(item))?.generation ?? 0) < live.connectionGeneration);
    await Promise.allSettled(requests.map(async identity => {
      const file = pendingFile(identity);
      await sending.get(file)?.done;
      if (!equal(await readRecord<ReceiptIdentity>(file), identity)) return;
      const frame: RemoteSessionRPCLookup = { ...identity, kind: 'execution.rpcLookup', header: requestHeader(link) };
      const raw = await route.request(live.peer, live.connectionGeneration, 'query', wire(company, frame), signal);
      if (!checkRemoteRpcReply(link, frame, raw)) await forget(pendingFile(identity));
    }));
  }
  function start() {
    const route = pairing();
    function online(peer: PeerIdentity, generation: number, connected: boolean) {
      if (peer.mode !== 'company' || !peer.companyId) return;
      const company = { ...peer.address, companyId: peer.companyId };
      if (!connected) {
        for (const session of sessions.values()) if (session.attachment?.generation === generation &&
          sameCompany(companyOf(session.saved.origin), company)) detach(session);
        return;
      }
      const key = inventoryKey([company.deviceId, company.instanceId, company.companyId]);
      if ((observedGeneration.get(key) ?? 0) >= generation) return;
      const live = route.live(company);
      if (live?.connectionGeneration !== generation) return;
      observedGeneration.set(key, generation);
      void recover(live, company).catch(() => {});
    }
    unsubscribe = route.onLink(online);
    // The local listener is already installed. Cover a link accepted during startup.
    restored = Promise.all([records<SavedBinding>(bindingsDir), records<ReceiptIdentity>(pendingDir)]).then(([bindings, pending]) => {
      for (const saved of bindings) {
        if (sameInstance(saved.origin.execution, local) && !sessions.has(saved.origin.tree.launchId)) listenBinding(saved);
      }
      for (const origin of [...bindings.map(saved => saved.origin), ...pending.map(item => item.origin)]) {
        const live = route.live(companyOf(origin));
        if (live) online(live.peer, live.connectionGeneration, true);
      }
    }).catch(() => {});
  }
  return {
    start,
    close() { unsubscribe?.(); lifetime.abort(); },
    async bind({ launch, cli, mcp }: { launch: PeerLaunch; cli: string; mcp: string }) {
      const origin = originOf(launch);
      const saved = { origin, cli, mcp };
      const company = companyOf(origin);
      const live = pairing().live(company);
      if (!live || live.signal.aborted || !samePeerCompany(live.peer, company)) throw localFailure('HOST_OFFLINE');
      const { entry } = await publishRecord(bindingFile(launch.tree.launchId), saved, true);
      if (!equal(entry, saved)) throw localFailure('WRITE_CONFLICT');
      await attach(sessions.get(launch.tree.launchId) ?? listenBinding(saved), live);
    },
    async unbind(launch: PeerLaunch) {
      const session = sessions.get(launch.tree.launchId);
      if (session) {
        sessions.delete(launch.tree.launchId);
        cli.delete(session.saved.cli);
        detach(session);
      }
      await forget(bindingFile(launch.tree.launchId));
    },
    async local(request: WireCommandEnvelope, source: InstanceAddress, signal: AbortSignal) {
      const { command, secret } = request?.params ?? {};
      if (!validCommand(request) || request.method !== executorSessionMethod ||
          request.target.companyId !== undefined || !sameInstance(source, local) || !sameInstance(request.target, local) ||
          !validCommand(command) || command.commandId !== request.commandId || typeof secret !== 'string' || !secret)
        throw localFailure('INVALID_ARGUMENT', request?.commandId);
      const id = command.commandId;
      const operation = Object.hasOwn(operations, command.method) && operations[command.method];
      if (!operation || (operation.kind !== 'command' && operation.kind !== 'query') || !operation.callers.includes('role'))
        throw localFailure('ACCESS_DENIED', id);
      const tokenDigest = digest(secret);
      await restored;
      const session = cli.get(tokenDigest);
      if (!session) {
        // During a disconnected guardian restart only the authoritative host
        // can recover the binding. This request has not reached it.
        throw rpcError('HOST_OFFLINE', id);
      }
      const { origin } = session.saved;
      const company = companyOf(origin);
      const target = command.target;
      if (!sessionWorkspaceMethods.has(command.method) &&
          (!sameInstance(target, company) || (target.companyId !== undefined && target.companyId !== company.companyId)))
        throw localFailure('INSTANCE_MISMATCH', id);
      if (!session.attachment || !sameInstance(origin.execution, local)) throw rpcError('HOST_OFFLINE', id);
      const response = await dispatch({ origin, originalRequestId: id, parameterDigest: digest(canonicalJson(command)) },
        { via: 'cli', command, tokenDigest }, signal, encoded => {
          let decoded;
          try { decoded = JSON.parse(Buffer.from(encoded, 'base64').toString()); }
          catch { throw rpcError('EFFECT_UNKNOWN', id); }
          if (decoded?.ok === true) return { value: decoded.value };
          if (decoded?.ok === false && validError(decoded.error)) return { error: decoded.error };
          throw rpcError('EFFECT_UNKNOWN', id);
        });
      if ('error' in response) throw { error: response.error };
      return response.value;
    },
  };
}
