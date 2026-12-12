import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unwatchFile, watchFile } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  archiveBinding, archiveSealedSegments, type ArchivedSegment, type SealedSegment,
} from '@rawdesk/artifact-store/raw-segments';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import type { MCPRequest, StreamACK, StreamPosition } from '@rawdesk/contracts/tree';
import type { ProxyWatermark } from '@rawdesk/contracts/update';
import { localIpcPath, localFailure } from '@rawdesk/device-transport/local';
import type { Host } from './host-session.js';
import { transient } from './runtime/engine-control.js';
import { fault } from '@rawdesk/diagnostics/log';

export function hostStreams(deps: {
  current: Host; hosts: Map<string, Host>; instanceRoot: string; dir: string; local: InstanceAddress;
  send(message: object): void; currentCall<T>(action: string, value: unknown): Promise<T>; onError(error: unknown): void;
}) {
  const { current, hosts, instanceRoot, dir, local, send, currentCall, onError } = deps;
  const { child: host, socket, tree: { launchId }, open } = current;
  const seals = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  socket?.once('close', () => {
    for (const pending of seals.values()) pending.reject(localFailure('HOST_OFFLINE'));
    seals.clear();
  });
  async function sealOriginal() {
    if (!socket || socket.destroyed) throw localFailure('HOST_OFFLINE');
    const id = randomUUID();
    const pending = Promise.withResolvers<void>();
    seals.set(id, pending);
    try { send({ id, method: 'seal' }); await pending.promise; }
    finally { seals.delete(id); }
  }
  const proxyHeader = (requestId: string) => ({ ...current.header, requestId });
  const spool = join(instanceRoot, 'trees', launchId, 'spool');
  const archiveRoot = join(instanceRoot, 'archive');
  const binding = archiveBinding(open.permit.binding, open.tree);
  const register = (segment: ArchivedSegment) => currentCall<StreamPosition>('archive', segment);
  async function proxyRequest(name: string, request: object) {
    const conn = createConnection(localIpcPath(dir, name));
    let data = '';
    try {
      conn.end(JSON.stringify(request) + '\n');
      for await (const chunk of conn) data += chunk.toString();
      return data;
    } finally { conn.destroy(); }
  }
  current.finish = () => rawBoundary(true);
  type RawBoundary = { tree: Host['tree']; positions: StreamPosition[]; segments: { first: number; last: number }[];
    gaps: { first: number; last: number }[] };
  async function rawBoundary(finish: boolean): Promise<RawBoundary> {
    const reply: RawBoundary = JSON.parse(await proxyRequest('seal.sock', { tree: current.tree,
      header: proxyHeader(randomUUID()), seal: finish, finish }));
    if (!isDeepStrictEqual(reply.tree, current.tree)) throw localFailure('INSTANCE_MISMATCH');
    return reply;
  }
  async function archiveWithoutOriginal(boundary: RawBoundary) {
    const confirmed = boundary.positions.find(p => p.consumer === 'archive')!.contiguousThrough;
    const ranges = boundary.segments.filter(s => s.last > confirmed);
    let through = confirmed;
    async function* segments(): AsyncGenerator<SealedSegment> {
      for (const { first, last } of ranges) {
        if (last <= through) continue;
        if (first !== through + 1) throw new Error('Noncontiguous retained raw output');
        yield { ...binding, first, last, stream: 'rawOutput', sourceFile: join(spool, first.toString(16).padStart(16, '0') + '.seg') };
      }
    }
    async function acknowledge(position: StreamPosition) {
      for (const consumer of ['archive', 'engine'] as const) {
        const ack: StreamACK = { kind: 'tree.ack', header: proxyHeader(randomUUID()), tree: current.tree, position: { ...position, consumer } };
        await proxyRequest(consumer + '.sock', ack);
      }
      through = position.contiguousThrough;
    }
    if (boundary.gaps.length) throw new Error('Missing retained raw output');
    const engineBehind = boundary.positions.some(p => p.consumer === 'engine' && p.contiguousThrough < confirmed);
    if (!ranges.length && !engineBehind) return;
    if (engineBehind)
      await acknowledge({ stream: 'rawOutput', consumer: 'archive', contiguousThrough: confirmed, gaps: [] });
    if (ranges.length) await archiveSealedSegments(archiveRoot, segments(), { header: () => proxyHeader(randomUUID()), commit: register,
      acknowledge: ack => acknowledge(ack.position) });
    const checked = await rawBoundary(false);
    if (!['engine', 'archive'].every(consumer => checked.positions.some(p => p.consumer === consumer && p.contiguousThrough >= through)))
      throw new Error('Unconfirmed retained raw output');
  }

  // Only the guardian takes over these two cursors when the original engine dies.
  // The proxy supplies a new authenticated generation and replays unacknowledged requests.
  const mcpReaders = new Map<'engine' | 'archive', Socket>();
  const mcpFailures = new Map<'engine' | 'archive', unknown>();
  async function recoverMcp(consumer: 'engine' | 'archive', peer: Socket) {
    const lines = createInterface({ input: peer });
    const records = lines[Symbol.asyncIterator]();
    peer.once('close', () => lines.close());
    const generation = Number((await records.next()).value);
    if (!Number.isSafeInteger(generation) || generation <= current.header.connectionGeneration) throw localFailure('ACCESS_DENIED');
    const header = (id: string) => ({ ...proxyHeader(id), connectionGeneration: generation });
    const ack = (sequence: number): StreamACK => ({ kind: 'tree.ack', tree: open.tree, header: header(randomUUID()),
      position: { consumer, stream: 'mcpRequest', contiguousThrough: sequence, gaps: [] } });
    if (consumer === 'engine') {
      const endpoint = await records.next();
      if (endpoint.done) throw localFailure('HOST_OFFLINE');
      const url = new URL(endpoint.value);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !/^\/[A-Za-z0-9_-]+$/.test(url.pathname)) throw localFailure('ACCESS_DENIED');
      const digest = createHash('sha256').update(url.pathname.slice(1)).digest('hex');
      const link = { local, peer: local, engineLaunchId: current.header.engineLaunchId, connectionGeneration: generation };
      for await (const line of records) {
        const request: MCPRequest = JSON.parse(line);
        if (!isDeepStrictEqual(request.tree, open.tree)) throw localFailure('INSTANCE_MISMATCH');
        const reply = await currentCall('mcp', { request, digest, link });
        peer.write(JSON.stringify(reply) + '\n' + JSON.stringify(ack(request.sequence)) + '\n');
      }
    } else {
      async function* segments(): AsyncGenerator<SealedSegment> {
        for await (const line of records) {
          const sequence = Number(line);
          if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('Invalid MCP archive sequence');
          yield { ...binding, stream: 'mcpRequest', first: sequence, last: sequence,
            sourceFile: join(spool, 'mcp', sequence.toString(16).padStart(16, '0') + '.seg') };
        }
      }
      await archiveSealedSegments(archiveRoot, segments(), { header: () => header(randomUUID()), commit: register,
        acknowledge: async frame => { peer.write(JSON.stringify(frame) + '\n'); } });
    }
  }
  // Keep freeing sealed segments while the retained CLI is still producing
  // output. A full spool can otherwise stall the pipes before the terminal.
  const positionFile = join(spool, 'position.json');
  let watching = false;
  let rawPending: Promise<void> | undefined;
  let changed = false;
  function archiveChanges() {
    changed = true;
    rawPending ??= (async () => {
      while (watching && changed) {
        changed = false;
        await archiveWithoutOriginal(await rawBoundary(false));
      }
    })().catch(onError).finally(() => { rawPending = undefined; });
  }
  function stopWatching() {
    if (watching) unwatchFile(positionFile, archiveChanges);
    watching = false;
  }
  let captured = false;
  let disposed = false;
  function takeReaders() {
    if (disposed || (socket && !socket.destroyed) || !current.handoff || !host.connected || hosts.get(launchId) !== current) return;
    if (!captured && !watching) {
      watching = true;
      watchFile(positionFile, { interval: 250, persistent: false }, archiveChanges);
      archiveChanges();
    }
    for (const consumer of ['engine', 'archive'] as const) {
      if (mcpReaders.has(consumer)) continue;
      const peer = createConnection(localIpcPath(dir, 'm-' + consumer + '.sock'));
      mcpReaders.set(consumer, peer);
      mcpFailures.delete(consumer);
      void recoverMcp(consumer, peer).catch(error => {
        if (transient(error)) setTimeout(takeReaders, 1000).unref();
        else mcpFailures.set(consumer, error);
      }).finally(() => {
        peer.destroy();
        mcpReaders.delete(consumer);
      });
    }
  }
  socket?.once('close', takeReaders);
  const disconnected = () => {
    stopWatching();
    for (const peer of mcpReaders.values()) peer.destroy();
  };
  host.once('disconnect', disconnected);

  let finished: Promise<void> | undefined;
  async function finishTree() {
    // Stop the retired tree's CLI while its host is still receiving and ACKing
    // output. The proxy replies only after both output pipes have reached EOF.
    try { await rawBoundary(true); }
    catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      fault(undefined, { code: 'PROXY_OFFLINE', segment: 'retained-proxy', callId: launchId, category: 'vendor' });
      return;
    }
    captured = true;
    stopWatching();
    await rawPending;
    if (socket && !socket.destroyed) {
      try { await sealOriginal(); }
      catch (error) { if (socket && !socket.destroyed) throw error; }
    }
    if (!socket || socket.destroyed) {
      takeReaders();
      await archiveWithoutOriginal(await rawBoundary(false));
    }
    // The MCP spool persists 'next' and both consumer ACKs atomically. A
    // terminal receipt waits for the last accepted request to be archived.
    const file = join(spool, 'mcp', 'position.json');
    if (existsSync(file)) {
      for (;;) {
        const checkpoint: ProxyWatermark & { next: number } = JSON.parse(readFileSync(file, 'utf8'));
        if (!isDeepStrictEqual(checkpoint.tree, open.tree)) throw localFailure('INSTANCE_MISMATCH');
        if (['engine', 'archive'].every(consumer => checkpoint.positions.some(p => p.consumer === consumer &&
          p.stream === 'mcpRequest' && !p.gaps.length && p.contiguousThrough >= checkpoint.next - 1))) break;
        if (!host.connected) throw localFailure('HOST_OFFLINE');
        if (mcpFailures.size) throw mcpFailures.values().next().value;
        await delay(10);
      }
    }
  }
  const finish = () => finished ??= finishTree().catch(error => { finished = undefined; throw error; });
  function unlisten() {
    disposed = true;
    host.off('disconnect', disconnected);
    socket?.off('close', takeReaders);
    disconnected();
  }
  return { finish, takeReaders, unlisten, sealed(reply: { id: string; error?: string }) {
    const pending = seals.get(reply.id);
    if (reply.error) pending?.reject(new Error(reply.error));
    else pending?.resolve();
  } };
}
