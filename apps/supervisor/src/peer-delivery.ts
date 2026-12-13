import { randomUUID } from 'node:crypto';
import { fstatSync, read } from 'node:fs';
import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { isDeepStrictEqual as equal, promisify } from 'node:util';
import { replaceFile } from '@rawdesk/process-platform/files';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import { ChunkSendError, sendMissingChunks } from '@rawdesk/artifact-store/chunk-client';
import { readExecutionScope, type WorldAddress, type ExecutionScope, type InstanceAddress, type InstanceConfiguration, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameWorld, sameInstance } from '@rawdesk/contracts/devices';
import type { RemoteLaunchPermit } from '@rawdesk/contracts/round';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import type { ChunkManifest, PullRequestRef, RegisterExecutionFileParams, WorkspaceLocation } from '@rawdesk/contracts/work';
import { getValidator } from '@rawdesk/contracts/work/validate';
import type { LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import type { DispatchHandler } from './host-dispatch.js';
import { inventoryKey, publishRecord, readRecord } from './inventory.js';
import type { startPairing } from './pairing.js';
import type { workspaceFilesHost } from './workspace-files.js';
import { hash, manifest, problem } from './workspace-transport.js';

type Launch = RemoteLaunchPermit;
type Request = { world: WorldAddress; launch: Launch; assignmentId: string; commandId: string; scope: ExecutionScope;
  file?: RegisterExecutionFileParams['executionFile']; destination?: WorkspaceLocation; commit?: string; pullRequest?: PullRequestRef };
type LocalFile = Omit<Request, 'launch' | 'file'> & { localWorkspace: Launch['workspace']; file: NonNullable<Request['file']> };
type Remote = Pick<LanPorts, 'operations' | 'deliver'>;
type Adapter = ReturnType<ReturnType<typeof workspaceFilesHost>['deliveryAdapter']>;
type Pair = Awaited<ReturnType<typeof startPairing>>;
const ops = { 'execution.deliveryManifest': { kind: 'query', version: 1 }, 'execution.deliveryBlock': { kind: 'chunk', version: 1 },
  'execution.deliveryReceived': { kind: 'command', version: 1 } } as const;
const launchValid: (value: unknown) => boolean = roundValidator('#/definitions/RemoteLaunchPermit');
const fileValid: (value: unknown) => boolean = getValidator('#/definitions/RegisterExecutionFileParams');
const readBlock = promisify(read);
const manifestValid: (value: unknown) => boolean = getValidator('#/definitions/ChunkManifest');
const branch = (r: Request) => 'refs/heads/rawdesk-delivery/' + hash([r.world, r.assignmentId, r.launch.permit.binding.round.attemptId, r.commandId]);
const validScope = getValidator('base.json#/definitions/ExecutionScope');
function permitsScope(r: Request) {
  const permit = readExecutionScope(r.world.worldId, r.launch.permit.binding);
  return validScope(r.scope) && r.scope.worldId === r.world.worldId && (permit.scope === 'world' || equal(permit, r.scope));
}
function sourceFile(r: Request) {
  const root = r.launch.workspace, source = r.file?.location;
  if (!source) return;
  const path = posix.relative(root.relativePath, source.relativePath);
  if (!fileValid({ assignmentId: r.assignmentId, executionFile: r.file }) || !sameInstance(source.holder, r.launch.permit.binding.execution) || source.rootId !== root.rootId ||
      !path || posix.isAbsolute(path) || path.split('/').includes('..')) throw localFailure('ACCESS_DENIED');
}
type ReadAt = (data: Buffer, at: number, length: number, position: number) => Promise<{ bytesRead: number }>;
export async function readDeliveryBlock(readAt: ReadAt, offset: number, length: number) {
  const data = Buffer.alloc(length);
  let at = 0;
  while (at < length) {
    const { bytesRead } = await readAt(data, at, length - at, offset + at);
    if (!bytesRead) throw localFailure('WRITE_CONFLICT');
    at += bytesRead;
  }
  return data;
}
export function peerDeliveryRoutes(instanceRoot: string, adapter: (holder: InstanceAddress) => Adapter, pairing: () => Pair | undefined) {
  const active = new Map<string, Promise<ChunkManifest>>();
  const sourceRoot = join(instanceRoot, 'workspace-files', 'deliveries');
  const directory = (r: Request | LocalFile) => join(sourceRoot, hash(r));
  async function snapshot(r: Request | LocalFile, local: InstanceAddress, signal: AbortSignal) {
    const dir = directory(r);
    const prior = await readRecord<ChunkManifest>(join(dir, 'manifest.json'));
    if (prior) return prior;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'prepare-' + randomUUID());
    try {
      const copy = adapter(local);
      if (r.file) {
        if (r.file.identity && r.file.version !== undefined) {
          const stored = await copy.files.read({ revision: { ...r.file, identity: r.file.identity, version: r.file.version } });
          await writeFile(file, Buffer.from(stored.bytesBase64, 'base64'), { mode: 0o600 });
        } else {
          await copy.files.withObject(r.file.location, async object => {
            if (!object.info.isFile() || object.fd === undefined) throw localFailure('ACCESS_DENIED');
            const output = await open(file, 'wx', 0o600);
            try {
              const block = Buffer.alloc(256 * 1024);
              let offset = 0;
              while (BigInt(offset) < object.info.size) {
                signal.throwIfAborted();
                const { bytesRead } = await readBlock(object.fd, block, 0, block.length, offset);
                if (!bytesRead) throw localFailure('WRITE_CONFLICT');
                await output.writeFile(block.subarray(0, bytesRead));
                offset += bytesRead;
              }
              object.verify();
              if (BigInt(offset) !== object.info.size || fstatSync(object.fd, { bigint: true }).ctimeNs !== object.info.ctimeNs)
                throw localFailure('WRITE_CONFLICT');
            } finally { await output.close(); }
          });
        }
      } else {
        if (!('launch' in r) || !r.commit) throw localFailure('INVALID_ARGUMENT');
        await copy.exportDelivery({ holder: local, rootId: r.launch.workspace.rootId, relativePath: r.launch.workspace.relativePath }, r.commit, file, signal);
      }
      const result = await manifest(file, hash(r), 0, local, r.world.worldId);
      if (r.file && result.asset.version.digest !== r.file.digest) throw localFailure('WRITE_CONFLICT');
      result.asset.scope = r.scope;
      const fd = await open(file, 'r+');
      try { await fd.sync(); } finally { await fd.close(); }
      await replaceFile(file, join(dir, 'bytes'));
      await publishRecord(join(dir, 'manifest.json'), result);
      return result;
    } finally { await rm(file, { force: true }); }
  }
  function remote(config: InstanceConfiguration, next: Remote): Remote {
    if (config.mode !== 'executor') return next;
    return { operations: { ...next.operations, ...ops }, async *deliver(kind, wire, hello, signal, bytes) {
      if (!Object.hasOwn(ops, wire.method)) { yield* next.deliver(kind, wire, hello, signal, bytes); return; }
      try {
        const r = wire.params.request as Request;
        if (!r || !launchValid(r.launch) || hello.source.mode !== 'world' || !hello.source.worldId ||
            !sameWorld(r.world, { ...hello.source.address, worldId: hello.source.worldId }) ||
            !sameWorld(r.world, r.launch.permit.binding.round.role) || !sameInstance(config.address, r.launch.permit.binding.execution) ||
            !sameInstance(config.address, hello.target.address) || !hello.target.allowedWorlds?.some(c => sameWorld(c, r.world)) ||
            !permitsScope(r) || wire.commandId !== r.commandId) throw localFailure('ACCESS_DENIED');
        const record = await readRecord<{ launch: Launch; phase: string }>(join(instanceRoot, 'peer-launches', inventoryKey([r.launch.tree.launchId]) + '.json'));
        if (!record || !['opened','spending'].includes(record.phase) || !equal(record.launch, r.launch)) throw localFailure('ACCESS_DENIED');
        sourceFile(r);
        const dir = directory(r);
        if (wire.method === 'execution.deliveryManifest' && kind === 'query') {
          let current = active.get(dir);
          if (!current) { current = snapshot(r, config.address, signal); active.set(dir, current); }
          try { yield await current; } finally { if (active.get(dir) === current) active.delete(dir); }
        } else if (wire.method === 'execution.deliveryBlock' && kind === 'chunk' && bytes?.length === 0) {
          const m = await readRecord<ChunkManifest>(join(dir, 'manifest.json'));
          const index = wire.params.index;
          const chunk = typeof index === 'number' && Number.isSafeInteger(index) && m?.chunks[index];
          if (!chunk) throw localFailure('WRITE_CONFLICT');
          const fd = await open(join(dir, 'bytes'), 'r');
          try {
            const data = await readDeliveryBlock(fd.read.bind(fd), chunk.offset, chunk.length);
            yield { data: data.toString('base64') };
          } finally { await fd.close(); }
        } else if (wire.method === 'execution.deliveryReceived' && kind === 'command') {
          await rm(dir, { recursive: true, force: true }); yield {};
        } else throw localFailure('INVALID_ARGUMENT');
      } catch (reason) { throw problem(reason, wire.commandId); }
    } };
  }
  async function receive(r: Request, signal: AbortSignal) {
    const { world, launch, file } = r, holder = launch.permit.binding.execution;
    const local = { deviceId: world.deviceId, instanceId: world.instanceId };
    const root = join(instanceRoot, 'worlds', 'world-' + encodeURIComponent(world.worldId), 'artifacts', 'chunks');
    if (!sameWorld(launch.permit.binding.round.role, world) || !permitsScope(r)) throw localFailure('ACCESS_DENIED');
    sourceFile(r);
    const receiptDir = join(root, 'receipts');
    const receiptPath = join(receiptDir, hash(r) + '.json');
    const gitReceiptPath = join(receiptDir, hash(r) + '.git.json');
    if (!file) {
      if (!r.destination || !sameInstance(r.destination.holder, world)) throw localFailure('WRITE_CONFLICT');
      const saved = await readRecord<{ commit: string; ref: string }>(gitReceiptPath);
      if (saved) return adapter(local).verifyDelivery(r.destination, saved.commit, branch(r), signal);
      const found = await adapter(local).fetchDelivery(r.destination, r.commit, branch(r), r.pullRequest, signal);
      if (found) {
        await publishRecord(gitReceiptPath, found);
        return found;
      }
      if (r.pullRequest || !r.commit) throw localFailure('EXTERNAL_UNAVAILABLE');
    }
    const receiver = createChunkReceiver(root);
    let m = await readRecord<ChunkManifest>(receiptPath);
    let remote: Awaited<ReturnType<Pair['workspacePeer']>> | undefined;
    const transfer = (value: ChunkManifest) => ({ asset: value.asset, byteLength: value.byteLength, uploadId: value.uploadId });
    const wire = (method: keyof typeof ops, index?: number): WireCommandEnvelope => ({ protocolMajor: 1, target: holder,
      commandId: r.commandId, method, params: { request: r, ...(index !== undefined && { index }) } });
    if (!m || !await receiver.published(transfer(m))) {
      const pair = pairing();
      if (!pair) throw localFailure('HOST_OFFLINE');
      remote = await pair.workspacePeer(holder, world.worldId);
      if (remote.peer.mode !== 'executor') throw localFailure('PEER_IDENTITY_MISMATCH');
      m = await remote.client.query(wire('execution.deliveryManifest'), signal) as ChunkManifest;
      if (!manifestValid(m) || !equal(m.asset.scope, r.scope) || !sameInstance(m.asset.version.holder, holder) ||
          m.uploadId !== hash([holder, hash(r), 0]) || m.asset.version.artifactId !== m.uploadId ||
          file && m.asset.version.digest !== file.digest) throw localFailure('WRITE_CONFLICT');
      await mkdir(root, { recursive: true, mode: 0o700 });
      const indexes = new Map(m.chunks.map((part, index) => [part.offset, index]));
      await sendMissingChunks(receiver, m, async part => {
        const reply = await remote!.client.chunk(wire('execution.deliveryBlock', indexes.get(part.offset)), Buffer.alloc(0), signal) as { data: string };
        return Buffer.from(reply.data, 'base64');
      }, signal).catch(reason => { throw problem(reason instanceof ChunkSendError ? reason.cause : reason, r.commandId); });
      await publishRecord(receiptPath, m);
    }
    const stored = await receiver.published(transfer(m));
    if (!stored) throw localFailure('WRITE_CONFLICT');
    const result = file ? { asset: { scope: r.scope, version: { holder: local, artifactId: hash([r.scope, r.assignmentId, holder, file]), version: 1,
      digest: file.digest } }, byteLength: stored.byteLength, contentRef: posix.join('chunks', stored.contentRef) } :
      await adapter(local).importDelivery(r.destination!, r.commit!, branch(r), join(root, stored.contentRef), signal);
    if ('commit' in result) await publishRecord(gitReceiptPath, result);
    if (remote) await remote.client.command(wire('execution.deliveryReceived'), signal).catch(() => {});
    return result;
  }
  async function receiveLocal(r: LocalFile, signal: AbortSignal) {
    const { world, file, localWorkspace: workspace } = r;
    const holder = { deviceId: world.deviceId, instanceId: world.instanceId };
    const source = file.location;
    const relative = posix.relative(workspace.relativePath, source.relativePath);
    if (!validScope(r.scope) || r.scope.worldId !== world.worldId || !sameInstance(source.holder, holder) ||
        workspace.ownerDeviceId !== holder.deviceId || source.rootId !== workspace.rootId ||
        !relative || posix.isAbsolute(source.relativePath) || source.relativePath.split('/').includes('..') ||
        relative.split('/').includes('..') || !fileValid({ assignmentId: r.assignmentId, executionFile: file }))
      throw localFailure('ACCESS_DENIED');
    const root = join(instanceRoot, 'worlds', 'world-' + encodeURIComponent(world.worldId), 'artifacts', 'chunks');
    const receiver = createChunkReceiver(root);
    const m = await snapshot(r, holder, signal);
    const fd = await open(join(directory(r), 'bytes'), 'r');
    try {
      await sendMissingChunks(receiver, m, part => readDeliveryBlock(fd.read.bind(fd), part.offset, part.length), signal);
    } finally { await fd.close(); }
    const stored = await receiver.published({ asset: m.asset, byteLength: m.byteLength, uploadId: m.uploadId });
    if (!stored || m.asset.version.digest !== file.digest) throw localFailure('WRITE_CONFLICT');
    await rm(directory(r), { recursive: true, force: true });
    return { asset: { scope: r.scope, version: { holder, artifactId: hash([r.scope, r.assignmentId, holder, file]),
      version: 1, digest: file.digest } }, byteLength: stored.byteLength, contentRef: posix.join('chunks', stored.contentRef) };
  }
  function dispatch(endpointFor: (id: string) => { engineLaunchId: string } | undefined): DispatchHandler {
    return async (r: Request | LocalFile, socket, launch) => {
      const abort = new AbortController(), close = () => abort.abort();
      socket.once('close', close);
      try {
        if (endpointFor(r.world.worldId)?.engineLaunchId !== launch) throw localFailure('ACCESS_DENIED');
        const value = await ('localWorkspace' in r ? receiveLocal(r, abort.signal) : receive(r, abort.signal));
        if (!socket.destroyed) socket.end(JSON.stringify({ value }) + '\n');
      } catch (reason) { if (!socket.destroyed) socket.end(JSON.stringify(problem(reason, r.commandId)) + '\n'); }
      finally { socket.off('close', close); }
    };
  }
  return { remote, receive, receiveLocal, dispatch };
}
