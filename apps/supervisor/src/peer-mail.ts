import type { CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameCompany, type PeerIdentity } from '@rawdesk/contracts/devices';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import type { LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import type { DispatchHandler } from './host-dispatch.js';
import type { startPairing } from './pairing.js';
import type { WriterCall } from './runtime/engine-control.js';

const operations = {
  'devices.reconcileMail': { kind: 'command', version: 1 },
  'devices.receiveMail': { kind: 'command', version: 1 },
  'devices.acknowledgeMail': { kind: 'command', version: 1 },
} as const;

function company(peer: PeerIdentity): CompanyAddress {
  if (peer.mode !== 'company' || !peer.companyId) throw localFailure('PEER_IDENTITY_MISMATCH');
  return { ...peer.address, companyId: peer.companyId };
}

async function waitForWriter(transfer: Promise<WriterIdentity>, signal: AbortSignal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try { return await Promise.race([transfer, stopped.promise]); }
  finally { signal.removeEventListener('abort', abort); }
}

export function peerMailRoutes() {
  let incoming: WriterCall | undefined;
  let writerFor: ((id: string, signal: AbortSignal) => WriterIdentity | Promise<WriterIdentity> | undefined) | undefined;
  const remote: Pick<LanPorts, 'operations' | 'deliver'> = {
    operations,
    async *deliver(_kind, wire, hello, signal) {
      const target = company(hello.target);
      company(hello.source);
      if (!sameCompany(wire.target as CompanyAddress, target)) throw localFailure('PEER_IDENTITY_MISMATCH', wire.commandId);
      const writer = await writerFor?.(target.companyId, signal);
      if (!writer || !incoming || !sameCompany(writer.company, target)) throw localFailure('HOST_OFFLINE', wire.commandId);
      signal.throwIfAborted();
      yield await incoming(writer, 'peerMail', { method: wire.method, hello, payload: wire.params.payload });
    },
  };
  return {
    remote,
    bind(pairing: Awaited<ReturnType<typeof startPairing>>, writers: ReadonlyMap<string, WriterIdentity>,
      transfers: ReadonlyMap<string, PromiseWithResolvers<WriterIdentity>>,
      writerCall: WriterCall, endpointFor: (id: string) => { engineLaunchId: string } | undefined): DispatchHandler {
      writerFor = (id, signal) => {
        const transfer = transfers.get(id);
        return transfer ? waitForWriter(transfer.promise, signal) : writers.get(id);
      };
      incoming = writerCall;
      return async (request: { source: CompanyAddress; target: CompanyAddress; generation?: number; wire?: WireCommandEnvelope }, socket, launch) => {
        const stop = new AbortController();
        const closed = () => stop.abort();
        if (socket.destroyed) return;
        socket.once('close', closed);
        try {
          const { source, target, generation, wire } = request;
          if (!source || !target || !source.companyId || endpointFor(source.companyId)?.engineLaunchId !== launch)
            throw localFailure('ACCESS_DENIED', wire?.commandId);
          const link = await pairing.companyControl(source, target);
          stop.signal.throwIfAborted();
          if (wire && (!Object.hasOwn(operations, wire.method) || !sameCompany(wire.target as CompanyAddress, target) ||
              generation !== link.connectionGeneration)) throw localFailure('WRITE_CONFLICT', wire.commandId);
          const value = wire ? await pairing.requestOnControl(link.peer, generation!, 'command', wire, stop.signal) : link;
          if (!socket.destroyed) socket.end(JSON.stringify({ value }) + '\n');
        } catch (reason) {
          const error = (reason as { error?: unknown })?.error ?? localFailure('HOST_OFFLINE', request.wire?.commandId).error;
          if (!socket.destroyed) socket.end(JSON.stringify({ error }) + '\n');
        } finally { socket.off('close', closed); }
      };
    },
  };
}
