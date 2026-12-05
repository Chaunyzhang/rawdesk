import { createHash, createPublicKey, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer, type ServerOptions } from 'node:https';
import type { Duplex } from 'node:stream';
import { connect, TLSSocket } from 'node:tls';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import { localFailure } from './local.js';

export interface DeviceIdentity { key: KeyObject; publicKey: Buffer; fingerprint: string }
export type DeviceIdentityPort = { open(): Promise<DeviceIdentity> | DeviceIdentity };

export function spkiFingerprint(publicKey: Buffer) {
  return createHash('sha256').update(publicKey).digest('hex');
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const data = Buffer.concat(parts);
  const size: number[] = [];
  for (let n = data.length; n; n = Math.floor(n / 256)) size.unshift(n % 256);
  const length = data.length < 128 ? [data.length] : [128 + size.length, ...size];
  return Buffer.concat([Buffer.from([tag, ...length]), data]);
}
const sequence = (...parts: Buffer[]) => der(48, ...parts);
const oid = (hex: string) => der(6, Buffer.from(hex, 'hex'));

// The TLS leaf can be reissued. The pairing identity is always the SPKI of the device key.
export function deviceTls(identity: DeviceIdentity) {
  const { key, publicKey, fingerprint } = identity;
  if (key.asymmetricKeyType !== 'ec' || !createPublicKey(key).export({ type: 'spki', format: 'der' }).equals(publicKey)
    || spkiFingerprint(publicKey) !== fingerprint) throw localFailure('PEER_IDENTITY_MISMATCH');
  const algorithm = sequence(oid('2a8648ce3d040302'));
  const name = sequence(der(49, sequence(oid('550403'), der(12, Buffer.from('RawDesk device')))));
  const validity = sequence(der(23, Buffer.from('200101000000Z')), der(24, Buffer.from('20991231235959Z')));
  const tbs = sequence(der(2, Buffer.from([1]), randomBytes(16)), algorithm, name, validity, name, publicKey);
  const leaf = sequence(tbs, algorithm, der(3, Buffer.from([0]), sign('sha256', tbs, key)));
  return {
    key: key.export({ type: 'pkcs8', format: 'pem' }), minVersion: 'TLSv1.3' as const,
    cert: '-----BEGIN CERTIFICATE-----\n' + leaf.toString('base64') + '\n-----END CERTIFICATE-----\n'
  };
}

export interface Packet { frame: Record<string, any>; bytes?: Buffer }
function unpack(data: RawData, binary: boolean): Packet {
  const b = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
  if (!binary) return { frame: JSON.parse(b.toString('utf8')) };
  const end = 4 + b.readUInt32BE(0);
  if (end > b.length) throw localFailure('INVALID_ARGUMENT');
  return { frame: JSON.parse(b.toString('utf8', 4, end)), bytes: b.subarray(end) };
}

export interface PairSocket {
  fingerprint: string;
  signal: AbortSignal;
  close(reason?: unknown): void;
  end(): void;
  read(): Promise<Packet>;
  ping(signal: AbortSignal): Promise<void>;
  send(frame: Record<string, unknown>, bytes?: Uint8Array): Promise<void>;
}
export function pairSocket(ws: WebSocket, tls: TLSSocket): PairSocket {
  const cert = tls.getPeerX509Certificate();
  if (!cert || !cert.verify(cert.publicKey) || Date.now() < Date.parse(cert.validFrom) || Date.now() > Date.parse(cert.validTo)) {
    ws.terminate();
    throw localFailure('PEER_IDENTITY_MISMATCH');
  }
  const fingerprint = spkiFingerprint(cert.publicKey.export({ type: 'spki', format: 'der' }));
  const stopped = new AbortController();
  const queue: Packet[] = [];
  let wake: PromiseWithResolvers<void> | undefined;
  function finish(reason: unknown) {
    if (stopped.signal.aborted) return;
    stopped.abort(reason);
    wake?.resolve();
  }
  function close(reason: unknown = localFailure('HOST_OFFLINE')) { queue.length = 0; finish(reason); ws.terminate(); }
  ws.on('error', () => finish(localFailure('HOST_OFFLINE')));
  ws.once('close', () => finish(localFailure('HOST_OFFLINE')));
  ws.on('message', (data, binary) => {
    if (stopped.signal.aborted) return;
    try {
      const packet = unpack(data, binary);
      if (!packet.frame || typeof packet.frame !== 'object' || Array.isArray(packet.frame)) throw localFailure('INVALID_ARGUMENT');
      queue.push(packet);
      wake?.resolve();
    } catch { close(localFailure('INVALID_ARGUMENT')); }
  });
  return {
    fingerprint, signal: stopped.signal, close,
    end() {
      const timer = setTimeout(() => ws.terminate(), 1000).unref();
      ws.once('close', () => clearTimeout(timer));
      ws.close();
    },
    async ping(signal: AbortSignal) {
      const nonce = randomBytes(16);
      const aborted = AbortSignal.any([signal, stopped.signal]);
      aborted.throwIfAborted();
      const received = Promise.withResolvers<void>();
      const pong = (bytes: Buffer) => { if (bytes.equals(nonce)) received.resolve(); };
      const abort = () => received.reject(localFailure('HOST_OFFLINE'));
      aborted.addEventListener('abort', abort);
      ws.on('pong', pong);
      try {
        ws.ping(nonce, undefined, err => { if (err) abort(); });
        await received.promise;
      } finally { ws.off('pong', pong); aborted.removeEventListener('abort', abort); }
    },
    async read() {
      if (!queue.length && !stopped.signal.aborted) { wake = Promise.withResolvers<void>(); await wake.promise; wake = undefined; }
      if (!queue.length) stopped.signal.throwIfAborted();
      return queue.shift()!;
    },
    async send(frame: Record<string, unknown>, bytes?: Uint8Array) {
      stopped.signal.throwIfAborted();
      const json = JSON.stringify(frame);
      let data: string | Buffer = json;
      if (bytes !== undefined) {
        const header = Buffer.from(json);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(header.length);
        data = Buffer.concat([length, header, bytes]);
      }
      await new Promise<void>((resolve, reject) => ws.send(data, err => err ? reject(localFailure('HOST_OFFLINE')) : resolve()));
    },
  };
}

export type DialStream = (url: URL) => Duplex;

export function pairAddress(address: unknown): URL {
  const url = typeof address === 'string' && URL.parse(address);
  if (!url || url.protocol !== 'wss:' || url.username || url.password || url.hash) throw localFailure('INVALID_ARGUMENT');
  return url;
}

export function openPairSocket(address: string, identity: ReturnType<typeof deviceTls>, signal: AbortSignal, dial?: DialStream) {
  const url = pairAddress(address);
  signal.throwIfAborted();
  return new Promise<PairSocket>((resolve, reject) => {
    // Both peers prove possession in TLS. RawDesk verifies the public key against the pairing record.
    const ws = new WebSocket(url, {
      ...identity, rejectUnauthorized: false, followRedirects: false, perMessageDeflate: false,
      ...(dial && { createConnection: () => connect({ ...identity, rejectUnauthorized: false, socket: dial(url) }) })
    });
    let tls: TLSSocket;
    const abort = () => { ws.terminate(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    ws.once('upgrade', res => { tls = res.socket as TLSSocket; });
    ws.on('error', () => { signal.removeEventListener('abort', abort); reject(localFailure('HOST_OFFLINE')); });
    ws.once('close', () => { signal.removeEventListener('abort', abort); reject(localFailure('HOST_OFFLINE')); });
    ws.once('open', () => {
      signal.removeEventListener('abort', abort);
      try { resolve(pairSocket(ws, tls)); } catch (e) { reject(e); }
    });
  });
}

export function pairListener(identity: ServerOptions, accept: (socket: PairSocket) => Promise<void>) {
  const server = createServer({ ...identity, requestCert: true, rejectUnauthorized: false }, (_req, res) => {
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const sockets = new Set<Duplex>();
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('upgrade', (request, socket, head) => {
    const tls = request.socket as TLSSocket;
    if (!tls.getPeerX509Certificate()) { socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, ws => {
      try {
        const peer = pairSocket(ws, tls);
        void accept(peer).catch(() => peer.close());
      } catch { ws.terminate(); }
    });
  });
  return {
    acceptStream(stream: Duplex) { server.emit('connection', stream); },
    listen(host: string, port: number) {
      return new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve((server.address() as { port: number }).port);
        });
      });
    },
    async close() {
      for (const ws of wss.clients) ws.terminate();
      for (const socket of sockets) socket.destroy();
      wss.close();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
