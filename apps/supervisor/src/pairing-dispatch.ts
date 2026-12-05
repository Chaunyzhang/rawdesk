import type { WriterIdentity } from '@rawdesk/contracts/update';
import { localFailure } from '@rawdesk/device-transport/local';
import type { DispatchHandler } from './host-dispatch.js';
import type { WriterCall } from './runtime/engine-control.js';
import type { startPairing } from './pairing.js';

export function deviceDispatch(pairing: Awaited<ReturnType<typeof startPairing>>, writers: Map<string, WriterIdentity>,
  transfers: Map<string, PromiseWithResolvers<WriterIdentity>>, writerCall: WriterCall,
  endpointFor: (id?: string) => { engineLaunchId: string } | undefined): DispatchHandler {
  pairing.bind(async (id, value) => {
    const writer = await (transfers.get(id)?.promise ?? writers.get(id));
    if (!writer) throw localFailure('HOST_OFFLINE');
    return writerCall(writer, 'deviceTrust', value);
  }, () => [...writers.keys()]);
  return async (request, socket, launch) => {
    const caller = new AbortController();
    const closed = () => caller.abort(localFailure('HOST_OFFLINE', request.wire?.commandId));
    if (socket.destroyed) return;
    socket.once('close', closed);
    try {
      const id = request.wire?.target?.companyId ?? request.companyId;
      if (endpointFor(id)?.engineLaunchId !== launch) throw localFailure('ACCESS_DENIED');
      const value = request.revoke ? await pairing.revoke(request.revoke, id) : await pairing.engine(request.wire, id, caller.signal);
      if (!socket.destroyed) socket.end(JSON.stringify({ value }) + '\n');
    } catch (reason) {
      if (!socket.destroyed) socket.end(JSON.stringify({ error: (reason as any)?.error ?? localFailure('HOST_OFFLINE').error }) + '\n');
    } finally { socket.off('close', closed); }
  };
}
