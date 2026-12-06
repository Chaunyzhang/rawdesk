import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createChunkReceiver, ChunkReceiveError } from '@rawdesk/artifact-store/chunks';
import type { CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameCompany, type ChunkProgress, type ChunkTransferRef, type ChunkWriteHeader, type PeerHello } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import type { ChunkManifest } from '@rawdesk/contracts/work';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import type { LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import type { DispatchHandler } from './host-dispatch.js';
import type { startPairing } from './pairing.js';
import type { WriterCall } from './runtime/engine-control.js';

type Remote = Pick<LanPorts, 'operations' | 'deliver'>;
const methods = ['open', 'status', 'write', 'finish', 'cancel'] as const;
type Method = typeof methods[number];
const operations = Object.fromEntries(methods.map(name => ['artifacts.chunk.' + name, { kind: 'chunk' as const, version: 1 }]));
const manifestValid = workValidator('#/definitions/ChunkManifest');
const refValid = getValidator('#/definitions/ChunkTransferRef');
const writeValid = getValidator('#/definitions/ChunkWriteHeader');

export function withArtifactRoutes(mail: Remote, artifacts: Remote): Remote {
  return { operations: { ...mail.operations, ...artifacts.operations }, deliver(kind, wire, hello, signal, bytes) {
    return (Object.hasOwn(artifacts.operations, wire.method) ? artifacts : mail).deliver(kind, wire, hello, signal, bytes);
  } };
}

export function peerArtifactRoutes(instanceRoot: string) {
  let call: ((company: CompanyAddress, hello: PeerHello, wire: WireCommandEnvelope, signal: AbortSignal,
    progress?: ChunkProgress) => Promise<unknown>) | undefined;
  const remote: Remote = {
    operations,
    async *deliver(kind, wire, hello, signal, bytes) {
      if (kind !== 'chunk' || hello.channel !== 'chunks' || !bytes || !Object.hasOwn(operations, wire.method))
        throw localFailure('PROTOCOL_UNSUPPORTED', wire.commandId);
      if (hello.source.mode !== 'company' || !hello.source.companyId || hello.target.mode !== 'company' || !hello.target.companyId)
        throw localFailure('PEER_IDENTITY_MISMATCH', wire.commandId);
      const company = { ...hello.target.address, companyId: hello.target.companyId };
      if (!sameCompany(company, wire.target as CompanyAddress)) throw localFailure('PEER_IDENTITY_MISMATCH', wire.commandId);
      const action = wire.method.slice('artifacts.chunk.'.length) as Method;
      const payload = wire.params.payload;
      const validate = action === 'write' ? writeValid : action === 'open' ? manifestValid : refValid;
      if (!validate(payload) || (action !== 'write' && bytes.length !== 0)) throw localFailure('INVALID_ARGUMENT', wire.commandId);
      if (!call) throw localFailure('HOST_OFFLINE', wire.commandId);
      try {
        await call(company, hello, wire, signal);
        signal.throwIfAborted();
        const root = join(instanceRoot, 'companies', 'company-' + encodeURIComponent(company.companyId), 'artifacts', 'chunks');
        await mkdir(root, { recursive: true, mode: 0o700 });
        const receiver = createChunkReceiver(root);
        let progress: ChunkProgress;
        switch (action) {
          case 'open': progress = await receiver.open(payload as ChunkManifest, signal); break;
          case 'write': progress = await receiver.write(payload as ChunkWriteHeader, bytes, signal); break;
          case 'finish': progress = await receiver.finish(payload as ChunkTransferRef, signal); break;
          default: progress = await receiver[action](payload as ChunkTransferRef); break;
        }
        // Even status/open may observe a publication left by an interrupted writer.
        signal.throwIfAborted();
        // The block channel acknowledges individual writes. The mail ledger records checkpoints and publication.
        if (progress.ready || action !== 'write') await call(company, hello, wire, signal, progress);
        yield progress;
      } catch (reason) {
        if (reason instanceof ChunkReceiveError) throw { error: { code: reason.code, location: reason.location,
          retry: reason.retry, correlationId: wire.commandId } };
        const problem = (reason as { error?: { code: string; location: string; retry: string } })?.error;
        if (problem) throw { error: { ...problem, correlationId: wire.commandId } };
        throw reason;
      }
    },
  };
  return { remote, bind(pairing: Awaited<ReturnType<typeof startPairing>>, writers: ReadonlyMap<string, WriterIdentity>,
    transfers: ReadonlyMap<string, PromiseWithResolvers<WriterIdentity>>, writerCall: WriterCall,
    endpointFor: (id: string) => { engineLaunchId: string } | undefined): DispatchHandler {
    call = async (company, hello, wire, signal, progress) => {
      signal.throwIfAborted();
      const transfer = transfers.get(company.companyId);
      let writer = writers.get(company.companyId);
      if (transfer) {
        const stop = Promise.withResolvers<never>();
        const abort = () => stop.reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        try { writer = await Promise.race([transfer.promise, stop.promise]); }
        finally { signal.removeEventListener('abort', abort); }
      }
      if (!writer || !sameCompany(company, writer.company)) throw localFailure('HOST_OFFLINE', wire.commandId);
      signal.throwIfAborted();
      return writerCall(writer, 'peerArtifact', { hello, wire, progress });
    };
    return async (request, socket, launch) => {
      const { source, target, generation, wire, bytesBase64 } = request;
      const stop = new AbortController();
      const closed = () => stop.abort();
      if (socket.destroyed) return;
      socket.once('close', closed);
      try {
        if (!source?.companyId || endpointFor(source.companyId)?.engineLaunchId !== launch ||
            !wire || !sameCompany(target, wire.target) || !Object.hasOwn(operations, wire.method))
          throw localFailure('ACCESS_DENIED', wire?.commandId);
        const link = await pairing.companyControl(source, target);
        if (generation !== link.connectionGeneration) throw localFailure('WRITE_CONFLICT', wire.commandId);
        const bytes = bytesBase64 === undefined ? Buffer.alloc(0) : Buffer.from(bytesBase64, 'base64');
        const value = await pairing.requestOnChunks(link.peer, generation, wire, bytes, stop.signal);
        if (!socket.destroyed) socket.end(JSON.stringify({ value }) + '\n');
      } catch (reason) {
        const error = (reason as { error?: unknown })?.error ?? localFailure('HOST_OFFLINE', wire?.commandId).error;
        if (!socket.destroyed) socket.end(JSON.stringify({ error }) + '\n');
      } finally { socket.off('close', closed); }
    };
  } };
}
