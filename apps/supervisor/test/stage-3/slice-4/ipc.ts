import { randomUUID } from 'node:crypto';

type Packet = { id: string; method?: string; params?: any; value?: any; error?: unknown };

// Bidirectional test IPC. The two company writers never share a database or an artifact directory.
export function rpc(send: (packet: Packet) => void, handle: (method: string, params: any) => Promise<unknown>) {
  const pending = new Map<string, PromiseWithResolvers<any>>();
  let closed = false;
  return {
    request(method: string, params?: unknown) {
      if (closed) return Promise.reject(new Error('Company process exited'));
      const id = randomUUID(), wait = Promise.withResolvers<any>();
      pending.set(id, wait);
      try { send({ id, method, params }); } catch (error) { pending.delete(id); wait.reject(error); }
      return wait.promise;
    },
    async receive(packet: Packet) {
      if (closed) return;
      if (!packet.method) {
        const wait = pending.get(packet.id);
        pending.delete(packet.id);
        if (packet.error) wait?.reject(packet.error); else wait?.resolve(packet.value);
        return;
      }
      let response: Packet;
      try { response = { id: packet.id, value: await handle(packet.method, packet.params) }; }
      catch (error) { response = { id: packet.id, error }; }
      if (!closed) send(response);
    },
    close() { closed = true; for (const wait of pending.values()) wait.reject(new Error('Company IPC closed')); pending.clear(); },
  };
}
