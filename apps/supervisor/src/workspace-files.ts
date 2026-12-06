import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import { ChunkSendError, sendMissingChunks, type ChunkChannel } from '@rawdesk/artifact-store/chunk-client';
import { canonicalJson, type InstanceAddress, type WireCommandEnvelope, type ErrorCode } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { checkWorkspaceCommand, checkWorkspaceTransferReceipt, sameInstance, type ChunkProgress, type ChunkTransferRef,
  type ChunkWriteHeader, type PeerHello, type WorkspaceTransferReceipt } from '@rawdesk/contracts/devices';
import { operations as publicOperations } from '@rawdesk/contracts/devices/operations';
import { getValidator as devicesValidator } from '@rawdesk/contracts/devices/validate';
import type { RegisteredWorkspaceRoot } from '@rawdesk/contracts/base';
import type { ChunkManifest, FileComparison, CommitComparison, FindWorkspaceParams, ListWorkspaceParams,
  ReadWorkspaceParams, TransferWorkspaceParams, WorkspaceRevision, WriteWorkspaceParams } from '@rawdesk/contracts/work';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import type { LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { exchangeFile, syncDirectory } from '@rawdesk/process-platform/files';
import { createWorkspaceTransfer } from '@rawdesk/system-integrations/git/transfer';
import { resolveWorkspace } from './start-tree.js';
import type { DispatchHandler } from './host-dispatch.js';
import type { startPairing } from './pairing.js';

type Remote = Pick<LanPorts, 'operations' | 'deliver'>;
type Pairing = Awaited<ReturnType<typeof startPairing>>;
type WorkspaceRequest = { wire: WireCommandEnvelope; companyId: string; occurrence?: string };
type Apply = { wire: WireCommandEnvelope; occurrence: string; uploads: ChunkTransferRef[] };
type CopyResult = { state: 'received'; revision: WorkspaceRevision } | { state: 'unknown'; reason: string };
const methods = {
  'workspaces.list': 'query', 'workspaces.find': 'query', 'workspaces.read': 'query', 'workspaces.diff': 'query',
  'workspaces.gitGraph': 'query', 'workspaces.write': 'command', 'workspaces.transfer': 'command',
} as const;
const routeOperations = {
  'workspaces.routeRead': { kind: 'query', version: 1 },
  'workspaces.routeWrite': { kind: 'command', version: 1 },
  'workspaces.copyOpen': { kind: 'command', version: 1 },
  'workspaces.copyBlock': { kind: 'chunk', version: 1 },
  'workspaces.copyStatus': { kind: 'query', version: 1 },
  'workspaces.copyFinish': { kind: 'command', version: 1 },
  'workspaces.copyApply': { kind: 'command', version: 1 },
} as const;
const validateManifest = workValidator('#/definitions/ChunkManifest');
const validateTransfer = devicesValidator('#/definitions/ChunkTransferRef');
const validateBlock = devicesValidator('#/definitions/ChunkWriteHeader');
const validWire = baseValidator('#/definitions/CommandEnvelope');
const validRevision = workValidator('#/definitions/WorkspaceRevision');
const occurrenceId = /^[a-f0-9]{64}$/;
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const hash = (value: unknown) => digest(canonicalJson(value));
const fault = (code: ErrorCode, id: string): never => { throw localFailure(code, id); };

function errorCode(error: unknown) {
  return (error as { code?: ErrorCode; error?: { code: ErrorCode } } | undefined)?.error?.code ??
    (error as { code?: ErrorCode } | undefined)?.code;
}

function problem(error: unknown, id: string, fallback: ErrorCode) {
  const code = errorCode(error);
  if (code && ['ACCESS_DENIED', 'INVALID_ARGUMENT', 'WRITE_CONFLICT', 'HOST_OFFLINE',
    'PEER_IDENTITY_MISMATCH', 'INSTANCE_MISMATCH', 'PROTOCOL_UNSUPPORTED', 'EFFECT_UNKNOWN'].includes(code)) {
    if ((error as { error?: unknown }).error) return error;
    return localFailure(code, id);
  }
  return localFailure(fallback, id);
}

function linkCompany(source: PeerHello['source'], target: PeerHello['target']) {
  const scope = source.mode === 'company' ? source : target;
  if (!scope.companyId) throw localFailure('PEER_IDENTITY_MISMATCH');
  return scope.companyId;
}

async function manifest(file: string, occurrence: string, part: number, source: InstanceAddress, companyId: string): Promise<ChunkManifest> {
  const fd = await open(file, 'r');
  try {
    const stream = fd.createReadStream({ highWaterMark: 256 * 1024, autoClose: false });
    const whole = createHash('sha256'), chunks = [];
    let byteLength = 0;
    for await (const bytes of stream) {
      whole.update(bytes);
      chunks.push({ offset: byteLength, length: bytes.length, digest: digest(bytes) });
      byteLength += bytes.length;
    }
    const uploadId = hash([source, occurrence, part]);
    return { uploadId, byteLength, chunks, asset: { scope: { scope: 'company', companyId },
      version: { holder: source, artifactId: uploadId, version: 1, digest: whole.digest('hex') } } };
  } finally { await fd.close(); }
}

function reference({ uploadId, asset, byteLength }: ChunkManifest): ChunkTransferRef {
  return { uploadId, asset, byteLength };
}

export function workspaceFilesHost(endpoint: LocalEndpoint, versionRoot: string, pairing: () => Pairing | undefined) {
  let workspace: ReturnType<typeof attach> | undefined;
  function attach(holder: InstanceAddress) {
    const root = join(endpoint.instanceRoot, 'workspace-files');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (realpathSync.native(root) !== join(realpathSync.native(endpoint.instanceRoot), 'workspace-files'))
      throw localFailure('ACCESS_DENIED');
    const chunksRoot = join(root, 'workspace-chunks');
    mkdirSync(chunksRoot, { recursive: true, mode: 0o700 });
    if (realpathSync.native(chunksRoot) !== join(realpathSync.native(root), 'workspace-chunks'))
      throw localFailure('ACCESS_DENIED');
    const chunks = createChunkReceiver(chunksRoot);
    const db = new DatabaseSync(join(root, 'transfers.sqlite'));
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;
      CREATE TABLE IF NOT EXISTS outgoing(id TEXT PRIMARY KEY, binding TEXT NOT NULL, manifests TEXT NOT NULL, receipt TEXT);
      CREATE TABLE IF NOT EXISTS incoming(id TEXT PRIMARY KEY, binding TEXT NOT NULL, receipt TEXT);
      CREATE TABLE IF NOT EXISTS readable(id TEXT PRIMARY KEY, transfer TEXT NOT NULL);`);
    const copy = createWorkspaceTransfer({
      holder, instanceRoot: endpoint.instanceRoot, platform: { exchangeFile, syncDirectory }, versionRoot,
      async resolve(ref) {
        const roots = JSON.parse(await readFile(join(endpoint.instanceRoot, 'workspace-roots.json'), 'utf8')) as RegisteredWorkspaceRoot[];
        const selected = roots.find(root => root.rootId === ref.rootId && root.ownerDeviceId === holder.deviceId);
        if (!selected) throw localFailure('ACCESS_DENIED');
        const result = await resolveWorkspace(endpoint.instanceRoot, holder, ref);
        return { selectedPath: join(selected.localPath, ref.relativePath), realPath: result.cwd, identity: result.workspaceIdentity };
      },
      async readUpload(manifest) {
        const row = db.prepare('SELECT transfer FROM readable WHERE id=?').get(hash(reference(manifest)));
        if (!row) throw localFailure('ACCESS_DENIED');
        const published = await chunks.published(JSON.parse(String(row.transfer)));
        if (!published) throw localFailure('WRITE_CONFLICT');
        return readFile(join(chunksRoot, published.contentRef));
      },
    });
    const active = new Map<string, Promise<unknown>>();
    async function serialize<T>(key: string, run: () => Promise<T>) {
      const current = (active.get(key) ?? Promise.resolve()).then(run, run);
      active.set(key, current);
      try { return await current; }
      finally { if (active.get(key) === current) active.delete(key); }
    }

    async function progress(transfer: ChunkTransferRef, value: ChunkProgress) {
      if (!value.ready) return value;
      const readableAs = { ...transfer.asset, version: { ...transfer.asset.version, holder } };
      const key = hash({ ...transfer, asset: readableAs });
      db.prepare('INSERT OR IGNORE INTO readable VALUES (?,?)').run(key, JSON.stringify(transfer));
      return { ...value, readableAs };
    }

    function checkChunk(transfer: ChunkTransferRef, source: InstanceAddress, companyId: string, id: string) {
      if (!validateTransfer(transfer)) fault('INVALID_ARGUMENT', id);
      if (!sameInstance(transfer.asset.version.holder, source) || transfer.asset.scope.companyId !== companyId)
        fault('PEER_IDENTITY_MISMATCH', id);
    }

    function packedWire(target: InstanceAddress, commandId: string, method: keyof typeof routeOperations,
      params: Record<string, unknown>): WireCommandEnvelope {
      return { protocolMajor: 1, commandId, target, method, params };
    }

    async function apply({ wire, occurrence, uploads }: Apply, source: InstanceAddress, companyId: string, signal: AbortSignal): Promise<CopyResult> {
      if (!validWire(wire) || wire.method !== 'workspaces.transfer' || !occurrenceId.test(occurrence) || !Array.isArray(uploads) ||
          checkWorkspaceCommand(source, wire)) fault('INVALID_ARGUMENT', wire?.commandId);
      const params = wire.params as TransferWorkspaceParams;
      if (!sameInstance(params.destination.holder, holder)) fault('PEER_IDENTITY_MISMATCH', wire.commandId);
      const { paths } = copy.selection(params);
      const extra = params.source.commit ? 1 : 0;
      if (uploads.length !== paths.length + extra) fault('INVALID_ARGUMENT', wire.commandId);
      const key = hash([source, companyId, occurrence]), binding = hash([wire, uploads]);
      return serialize('in:' + key, async () => {
        const prior = db.prepare('SELECT binding,receipt FROM incoming WHERE id=?').get(key);
        if (prior && prior.binding !== binding) fault('WRITE_CONFLICT', wire.commandId);
        if (prior?.receipt) return JSON.parse(String(prior.receipt)) as CopyResult;
        if (prior) return { state: 'unknown', reason: 'WORKSPACE_PUBLICATION_UNCONFIRMED' };
        const content: string[] = [];
        for (let i = 0; i < uploads.length; i++) {
          const transfer = uploads[i]!;
          checkChunk(transfer, source, companyId, wire.commandId);
          if (transfer.uploadId !== hash([source, occurrence, i]) || (i >= extra &&
              transfer.asset.version.digest !== params.files[i - extra]!.digest)) fault('WRITE_CONFLICT', wire.commandId);
          const ready = await chunks.published(transfer);
          if (!ready) fault('WRITE_CONFLICT', wire.commandId);
          content.push(join(chunksRoot, ready!.contentRef));
        }
        const parts = paths.map((path, i) => ({ path, content: content[i + extra]! }));
        const scratch = await mkdtemp(join(root, 'apply-'));
        let started = false;
        function permit() {
          signal.throwIfAborted();
          if (!started) {
            db.prepare('INSERT INTO incoming(id,binding) VALUES (?,?)').run(key, binding);
            started = true;
          }
        }
        try {
          const revision = params.source.commit ? await copy.applyGit(params, parts, content[0]!, join(scratch, 'index'), permit, signal) :
            await copy.applyFiles(params.destination, parts, key, permit);
          permit();
          const result = { state: 'received', revision } as const;
          db.prepare('UPDATE incoming SET receipt=? WHERE id=?').run(JSON.stringify(result), key);
          return result;
        } catch (error) {
          if (!started || errorCode(error) === 'ACCESS_DENIED') throw error;
          return { state: 'unknown', reason: 'WORKSPACE_PUBLICATION_UNCONFIRMED' };
        } finally { await rm(scratch, { recursive: true, force: true }); }
      });
    }

    async function transfer(wire: WireCommandEnvelope, occurrence: string, companyId: string, signal: AbortSignal,
      requester = holder): Promise<WorkspaceTransferReceipt> {
      const params = wire.params as TransferWorkspaceParams;
      const { source, destination } = params;
      const key = hash([requester, companyId, occurrence]);
      // Namespace by the admitted source occurrence. Reconnection keeps the same upload IDs.
      const upload = hash([holder, key]);
      const binding = hash(wire);
      const base = { commandId: wire.commandId, source, destination };
      return serialize('out:' + key, async () => {
        const prior = db.prepare('SELECT binding,manifests,receipt FROM outgoing WHERE id=?').get(key);
        if (prior && prior.binding !== binding) fault('WRITE_CONFLICT', wire.commandId);
        if (prior?.receipt) return JSON.parse(String(prior.receipt)) as WorkspaceTransferReceipt;
        const local = sameInstance(holder, destination.holder);
        const pair = pairing();
        if (!local && !pair) fault('HOST_OFFLINE', wire.commandId);
        const remote = local ? undefined : await pair!.workspacePeer(destination.holder,
          sameInstance(holder, requester) && pair!.config.mode === 'company' ? companyId : undefined);
        const transportCompany = remote ? linkCompany(remote.self, remote.peer) : companyId;
        const directory = join(root, 'out-' + key);
        let manifests: ChunkManifest[];
        if (prior) {
          await copy.prepare(params, undefined, signal);
          manifests = JSON.parse(String(prior.manifests));
        } else {
          await rm(directory, { recursive: true, force: true });
          await mkdir(directory, { mode: 0o700 });
          let keep = false;
          try {
            const pack = source.commit ? join(directory, '0') : undefined;
            const files = await copy.prepare(params, pack, signal);
            const extra = pack ? 1 : 0;
            for (const [i, bytes] of files.entries()) await writeFile(join(directory, String(i + extra)), bytes, { mode: 0o600 });
            manifests = [];
            for (let i = 0; i < files.length + extra; i++) {
              const file = join(directory, String(i));
              const fd = await open(file, 'r+');
              try { await fd.sync(); } finally { await fd.close(); }
              manifests.push(await manifest(file, upload, i, holder, transportCompany));
            }
            await syncDirectory(directory);
            await syncDirectory(root);
            db.prepare('INSERT INTO outgoing(id,binding,manifests) VALUES (?,?,?)').run(key, binding, JSON.stringify(manifests));
            keep = true;
          } finally { if (!keep) await rm(directory, { recursive: true, force: true }); }
        }

        const reply = (method: keyof typeof routeOperations, params: Record<string, unknown>, bytes?: Buffer) => {
          const request = packedWire(destination.holder, wire.commandId, method, params);
          if (bytes) return remote!.client.chunk(request, bytes, signal);
          if (routeOperations[method].kind === 'query') return remote!.client.query(request, signal);
          return remote!.client.command(request, signal).then(value => {
            if ((value as { status?: string })?.status === 'needsReconciliation') throw localFailure('EFFECT_UNKNOWN', wire.commandId);
            return value;
          });
        };
        const channel: ChunkChannel = remote ? {
          open: async manifest => await reply('workspaces.copyOpen', { manifest }) as ChunkProgress,
          write: async (header, bytes) => await reply('workspaces.copyBlock', { header }, Buffer.from(bytes)) as ChunkProgress,
          finish: async transfer => await reply('workspaces.copyFinish', { transfer }) as ChunkProgress,
          status: async transfer => await reply('workspaces.copyStatus', { transfer }) as ChunkProgress,
          cancel: async transfer => await reply('workspaces.copyStatus', { transfer }) as ChunkProgress,
        } : {
          open: async manifest => progress(reference(manifest), await chunks.open(manifest, signal)),
          write: async (header, bytes) => progress(header.transfer, await chunks.write(header, bytes, signal)),
          finish: async transfer => progress(transfer, await chunks.finish(transfer, signal)),
          status: async transfer => progress(transfer, await chunks.status(transfer)),
          cancel: async transfer => progress(transfer, await chunks.cancel(transfer)),
        };

        const confirmed: ChunkProgress[] = [];
        for (const [i, part] of manifests.entries()) {
          const fd = await open(join(directory, String(i)), 'r');
          try {
            confirmed.push(await sendMissingChunks(channel, part, async block => {
              const bytes = Buffer.alloc(block.length);
              const { bytesRead } = await fd.read(bytes, 0, bytes.length, block.offset);
              if (bytesRead !== bytes.length) fault('WRITE_CONFLICT', wire.commandId);
              return bytes;
            }, signal));
          } catch (error) {
            if (!(error instanceof ChunkSendError)) throw error;
            const cause = errorCode(error.cause);
            if (cause && cause !== 'EFFECT_UNKNOWN' && cause !== 'HOST_OFFLINE') throw error.cause;
            if (error.lastConfirmed) confirmed.push(error.lastConfirmed);
            return { ...base, state: 'transferring', chunks: confirmed };
          } finally { await fd.close(); }
        }
        const request = { occurrence: upload, wire, uploads: manifests.map(reference) };
        let result: CopyResult;
        try {
          result = remote ? await reply('workspaces.copyApply', request) as CopyResult :
            await apply(request, holder, transportCompany, signal);
        } catch (error) {
          if (errorCode(error) !== 'EFFECT_UNKNOWN') throw error;
          return { ...base, state: 'transferring', chunks: confirmed, reason: 'DESTINATION_CONFIRMATION_MISSING' };
        }
        if (!result || (result.state !== 'received' && result.state !== 'unknown') ||
            (result.state === 'received' && !validRevision(result.revision))) fault('PROTOCOL_UNSUPPORTED', wire.commandId);
        const receipt: WorkspaceTransferReceipt = result.state === 'received'
          ? { ...base, state: 'received', received: result.revision, chunks: confirmed }
          : { ...base, state: 'unknown', reason: result.reason, chunks: confirmed };
        const error = checkWorkspaceTransferReceipt({ commandId: wire.commandId, params }, receipt);
        if (error) fault(error, wire.commandId);
        db.prepare('UPDATE outgoing SET receipt=? WHERE id=?').run(JSON.stringify(receipt), key);
        await rm(directory, { recursive: true, force: true });
        return receipt;
      });
    }

    async function deliver({ wire, companyId, occurrence }: WorkspaceRequest, signal: AbortSignal, hello?: PeerHello) {
      const issue = checkWorkspaceCommand(holder, wire);
      if (issue) fault(issue, wire?.commandId);
      signal.throwIfAborted();
      switch (wire.method) {
        case 'workspaces.list': return copy.list(wire.params as ListWorkspaceParams);
        case 'workspaces.find': return copy.files.find(wire.params as FindWorkspaceParams);
        case 'workspaces.read': return copy.files.read(wire.params as ReadWorkspaceParams);
        case 'workspaces.diff': return copy.diff(wire.params as FileComparison | CommitComparison, signal);
        case 'workspaces.gitGraph': return copy.graph(wire.params as ListWorkspaceParams, signal);
      }
      if (typeof occurrence !== 'string' || !occurrenceId.test(occurrence)) fault('INVALID_ARGUMENT', wire.commandId);
      if (wire.method === 'workspaces.transfer') return transfer(wire, occurrence!, companyId, signal, hello?.source.address);
      const params = wire.params as WriteWorkspaceParams;
      if (params.upload && params.upload.asset.scope.companyId !== companyId) fault('ACCESS_DENIED', wire.commandId);
      const action = hash([hello?.source.address ?? holder, companyId, occurrence]);
      return { ...await copy.files.write(action, params), commandId: wire.commandId };
    }

    const remote: Remote = {
      operations: routeOperations,
      async *deliver(kind, message, hello, signal, bytes) {
        const id = message.commandId;
        try {
          const companyId = linkCompany(hello.source, hello.target);
          if (message.method === 'workspaces.routeRead' || message.method === 'workspaces.routeWrite') {
            const request = message.params as WorkspaceRequest;
            if (hello.source.mode !== 'company' || request.companyId !== companyId ||
                !validWire(request.wire) || request.wire.commandId !== id ||
                methods[request.wire.method as keyof typeof methods] !== kind) fault('PEER_IDENTITY_MISMATCH', id);
            const result = await deliver(request, signal, hello);
            yield 'position' in result ? { ...result, position: { ...result.position, connectionGeneration: hello.connectionGeneration } } : result;
            return;
          }
          const source = hello.source.address;
          if (message.method === 'workspaces.copyApply') {
            const request = message.params as Apply;
            if (request.wire?.commandId !== id) fault('INVALID_ARGUMENT', id);
            yield await apply(request, source, companyId, signal);
            return;
          }
          if (message.method === 'workspaces.copyOpen') {
            const manifest = message.params.manifest as ChunkManifest;
            if (!validateManifest(manifest)) fault('INVALID_ARGUMENT', id);
            const transfer = reference(manifest);
            checkChunk(transfer, source, companyId, id);
            yield await progress(transfer, await chunks.open(manifest, signal));
            return;
          }
          if (message.method === 'workspaces.copyBlock') {
            const header = message.params.header as ChunkWriteHeader;
            if (!bytes || !validateBlock(header)) fault('INVALID_ARGUMENT', id);
            checkChunk(header.transfer, source, companyId, id);
            yield await progress(header.transfer, await chunks.write(header, bytes!, signal));
            return;
          }
          const transfer = message.params.transfer as ChunkTransferRef;
          checkChunk(transfer, source, companyId, id);
          yield await progress(transfer, message.method === 'workspaces.copyFinish' ?
            await chunks.finish(transfer, signal) : await chunks.status(transfer));
        } catch (error) { throw problem(error, id, kind === 'query' ? 'HOST_OFFLINE' : 'EFFECT_UNKNOWN'); }
      },
    };

    async function route(request: WorkspaceRequest, signal: AbortSignal) {
      const { companyId, wire } = request;
      const issue = checkWorkspaceCommand(wire.target, wire);
      if (issue) fault(issue, wire.commandId);
      if (sameInstance(wire.target, holder)) return deliver(request, signal);
      const pair = pairing();
      if (!pair) fault('HOST_OFFLINE', wire.commandId);
      const { client } = await pair!.workspacePeer(wire.target, companyId);
      const kind = methods[wire.method as keyof typeof methods];
      const message = packedWire(wire.target, wire.commandId, kind === 'query' ? 'workspaces.routeRead' : 'workspaces.routeWrite', request);
      const answer = await client[kind](message, signal);
      if ((answer as { status?: string })?.status === 'needsReconciliation') fault('EFFECT_UNKNOWN', wire.commandId);
      const operation = publicOperations[wire.method as keyof typeof publicOperations];
      if (!devicesValidator(operation.result)(answer)) fault('PROTOCOL_UNSUPPORTED', wire.commandId);
      return answer;
    }
    return { remote, route, async close() {
      await Promise.allSettled(active.values());
      db.close();
      copy.close();
    } };
  }

  return {
    remote(holder: InstanceAddress, previous?: Remote): Remote {
      workspace ??= attach(holder);
      return {
        operations: { ...previous?.operations, ...workspace.remote.operations },
        deliver(kind, wire, hello, signal, bytes) {
          const target = Object.hasOwn(routeOperations, wire.method) ? workspace!.remote : previous;
          if (!target) throw localFailure('PROTOCOL_UNSUPPORTED', wire.commandId);
          return target.deliver(kind, wire, hello, signal, bytes);
        },
      };
    },
    dispatch(endpointFor: (id: string) => { engineLaunchId: string } | undefined): DispatchHandler {
      return async (request: WorkspaceRequest, socket, launch) => {
        const abort = new AbortController();
        const closed = () => abort.abort();
        if (socket.destroyed) return;
        socket.once('close', closed);
        try {
          if (!validWire(request.wire) || typeof request.companyId !== 'string') throw localFailure('INVALID_ARGUMENT');
          if (endpointFor(request.companyId)?.engineLaunchId !== launch) throw localFailure('ACCESS_DENIED', request.wire.commandId);
          if (!workspace) throw localFailure('HOST_OFFLINE', request.wire.commandId);
          const value = await workspace.route(request, abort.signal);
          if (!socket.destroyed) socket.end(JSON.stringify({ value }) + '\n');
        } catch (error) {
          if (!socket.destroyed) {
            const id = request.wire?.commandId;
            const fallback = methods[request.wire?.method as keyof typeof methods] === 'query' ? 'HOST_OFFLINE' : 'EFFECT_UNKNOWN';
            socket.end(JSON.stringify(problem(error, id, fallback)) + '\n');
          }
        } finally { socket.off('close', closed); }
      };
    },
    async close() { await workspace?.close(); },
  };
}
