import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { isIPv4 } from 'node:net';
import { randomUUID } from 'node:crypto';

// Discovery carries only a location. Selection and trust always go through the same TLS handshake as manual entry.
const group = '239.255.82.68', port = 45836;
export async function announcePairing(host: string, servicePort: number,
  options?: { testCreateSocket?: typeof createSocket }) {
  if (!isIPv4(host) || host === '0.0.0.0') throw new Error('Pairing announcements require an IPv4 interface address');
  const socket = (options?.testCreateSocket ?? createSocket)({ type: 'udp4', reuseAddr: true });
  const searches = new Map<string, Set<string>>();
  const stopped = new AbortController();
  socket.on('error', () => stopped.abort());
  socket.on('message', (data, source) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg?.service !== 'rawdesk-pair/1' || typeof msg.search !== 'string') return;
    if (msg.type === 'browse') {
      const reply = { service: msg.service, type: 'location', search: msg.search, port: servicePort };
      socket.send(JSON.stringify(reply), source.port, group);
    } else if (msg.type === 'location' && Number.isInteger(msg.port) && msg.port > 0 && msg.port <= 65535 &&
      (source.address !== host || msg.port !== servicePort)) {
      searches.get(msg.search)?.add('wss://' + source.address + ':' + msg.port);
    }
  });
  try {
    const listening = once(socket, 'listening');
    if (process.platform === 'win32') socket.bind(port);
    else socket.bind(port, group);
    await listening;
    socket.addMembership(group, host); socket.setMulticastInterface(host); socket.setMulticastTTL(1);
  } catch (error) { socket.close(); throw error; }
  return {
    async discover(signal: AbortSignal) {
      const search = randomUUID(), found = new Set<string>();
      const window = AbortSignal.any([signal, stopped.signal, AbortSignal.timeout(350)]);
      searches.set(search, found);
      try {
        socket.send(JSON.stringify({ service: 'rawdesk-pair/1', type: 'browse', search }), port, group);
        if (!window.aborted) await once(window, 'abort');
        signal.throwIfAborted(); stopped.signal.throwIfAborted();
        return [...found];
      } finally { searches.delete(search); }
    },
    close() { stopped.abort(); socket.close(); }
  };
}
