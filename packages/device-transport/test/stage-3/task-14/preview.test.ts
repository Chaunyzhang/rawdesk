import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, Duplex } from 'node:stream';
import { expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, type ListenerEndpoint, type OpenPortPreviewParams, type PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode, type LanPorts } from '../../../src/lan.js';
import {
  connectPortPreview, listenLocal, localFailure, socketDirectory, type PortPreviewSession,
} from '../../../src/local.js';
import { spkiFingerprint } from '../../../src/pair-channel.js';
import {
  combinePreviewOperations, listPortsMethod, openPreviewMethod, portPreviewHost, previewOperations, servePortPreview, type ListenerReader,
} from '../../../src/port-preview.js';

function identity(name: string) {
  const { privateKey: key, publicKey: publicPart } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = publicPart.export({ type: 'spki', format: 'der' });
  const fingerprint = spkiFingerprint(publicKey);
  const address = { deviceId: name, instanceId: name };
  const peer: PeerIdentity = { address, companyId: name, mode: 'company', fingerprint };
  return { address, peer, key: { key, publicKey, fingerprint } };
}

function trust(peer: PeerIdentity, remote: Pick<LanPorts, 'operations' | 'deliver'>) {
  let connectionGeneration = 1, paired = true;
  const version = 4;
  const ports: LanPorts = {
    ...remote,
    read: () => ({ peer, paired, version, connectionGeneration }),
    reconnect(subject, company) {
      if (!paired || checkPeerIdentity(peer, subject.peer, company)) throw localFailure('ACCESS_DENIED');
      if (subject.connectionGeneration <= connectionGeneration) throw localFailure('WRITE_CONFLICT');
      connectionGeneration = subject.connectionGeneration;
      return { connectionGeneration, trustVersion: version };
    },
    require(subject, company, binding) {
      if (!paired || checkPeerIdentity(peer, subject.peer, company)) throw localFailure('ACCESS_DENIED');
      if (binding.trustVersion !== version || binding.connectionGeneration !== connectionGeneration ||
        subject.connectionGeneration !== connectionGeneration) throw localFailure('WRITE_CONFLICT');
    },
    exchange() { throw localFailure('ACCESS_DENIED'); },
    observe() { throw localFailure('ACCESS_DENIED'); },
    disconnect() {},
    changed() {},
  };
  return { ports, revoke() { paired = false; } };
}

const endpoint = { address: '::', port: 49153 };
const localEndpoint = { address: '0.0.0.0', port: 49153 };
const origin = 'http://localhost:49153';
const read = (listener = endpoint, observedAtMs = 321): ListenerReader => async (holder, connectionGeneration) => ({
  holder, observedAtMs, listeners: [listener],
  position: { target: holder, filter: {}, snapshotId: randomUUID(), watermark: 0, connectionGeneration, complete: true },
});

function app(marker: string) {
  let requests = 0;
  const connections = new Set<Duplex>();
  let closed = Promise.withResolvers<void>();
  const http = createServer((req, res) => {
    requests++;
    if (req.url === '/redirect') res.writeHead(302, { location: '/marker' }).end();
    else if (req.url === '/leave') res.writeHead(307, { location: 'http://other.invalid:49153/marker' }).end();
    else if (req.url === '/echo') req.pipe(res);
    else res.end(marker);
  });
  const ws = new WebSocketServer({ noServer: true });
  http.on('upgrade', (req, socket, head) => {
    requests++;
    ws.handleUpgrade(req, socket, head, peer => peer.on('message', bytes => peer.send(marker + ':' + bytes.toString())));
  });
  return {
    get requests() { return requests; },
    get closed() { return closed.promise; },
    async dial(address: string, port: number) {
      expect(address).toBe(marker === 'REMOTE-MARKER' ? '::1' : '127.0.0.1');
      expect(port).toBe(49153);
      const [client, target] = duplexPair();
      const ended = closed = Promise.withResolvers<void>();
      connections.add(target);
      client.once('close', () => target.destroy());
      target.once('close', () => { connections.delete(target); client.destroy(); ended.resolve(); });
      http.emit('connection', target);
      return client;
    },
    close() {
      for (const peer of ws.clients) peer.terminate();
      for (const target of connections) target.destroy();
      ws.close();
    },
  };
}

async function get(session: PortPreviewSession, url: string, previous?: string, upload?: string) {
  const stream = await session.connect(url, previous);
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(new URL(url, previous), {
      createConnection: () => stream, headers: { connection: 'close',
        ...(upload !== undefined && { 'content-length': Buffer.byteLength(upload) }) },
      ...(upload !== undefined && { method: 'POST' }),
    }, resolve).once('error', reject).end(upload);
  });
  const body: Buffer[] = [];
  for await (const chunk of response) body.push(chunk as Buffer);
  return { body: Buffer.concat(body).toString(), location: response.headers.location, status: response.statusCode };
}

async function fixture(run: (context: {
  local: InstanceAddress; target: InstanceAddress; client: Awaited<ReturnType<typeof connectPortPreview>>;
  remote: ReturnType<typeof app>; self: ReturnType<typeof app>; disconnect(): void; revoke(): void;
}) => Promise<void>, options: { legacyPeer?: boolean; listener?: ListenerEndpoint;
  dial?: () => Promise<Duplex>; onWrite?: (signal: AbortSignal) => void } = {}) {
  const a = identity('left'), b = identity('right'), self = app('LOCAL-MARKER'), remote = app('REMOTE-MARKER');
  const originHost = portPreviewHost(a.address, read(localEndpoint), self.dial);
  const targetHost = portPreviewHost(b.address, read(options.listener), options.dial ?? (options.listener ? undefined : remote.dial));
  const leftTrust = trust(b.peer, originHost.remote);
  const rightTrust = trust(a.peer, options.legacyPeer ? { operations: {}, deliver: async function* () {} } : targetHost.remote);
  const server = createLanNode(b.peer, b.key, rightTrust.ports);
  const left = createLanNode(a.peer, a.key, leftTrust.ports, () => {
    const [client, target] = duplexPair();
    client.once('close', () => target.destroy());
    target.once('close', () => client.destroy());
    server.acceptStream(target);
    return client;
  });
  const root = mkdtempSync(join(tmpdir(), 'rd-port-preview-'));
  const local = { instanceId: a.address.instanceId, instanceRoot: join(root, a.address.instanceId) };
  let localServer: Awaited<ReturnType<typeof listenLocal>> | undefined;
  try {
    mkdirSync(local.instanceRoot);
    writeFileSync(join(local.instanceRoot, 'local-identity.json'), JSON.stringify({ instance: a.address, key: 'temporary-test-key' }));
    const exchange = (address: InstanceAddress) => address.deviceId === a.address.deviceId ? originHost.local :
      (wire: WireCommandEnvelope, signal: AbortSignal) => {
        if (wire.method === 'portPreview.write' && wire.params.data !== undefined) options.onWrite?.(signal);
        return left.stream(b.peer, previewOperations[wire.method as keyof typeof previewOperations].kind, wire, signal);
      };
    localServer = await listenLocal(local, 'supervisor', async function* (frame, _, signal) {
      if (frame.kind !== 'query' || frame.request.method !== listPortsMethod) throw localFailure('INVALID_ARGUMENT');
      yield* exchange(frame.request.target)(frame.request, signal);
    }, (wire, channel, signal) => servePortPreview(wire, channel, signal, async address => exchange(address)));
    await left.connect('wss://memory.invalid', b.peer, 2);
    await run({
      local: a.address, target: b.address, client: await connectPortPreview(local), remote, self,
      disconnect: () => left.disconnect(b.peer),
      revoke: () => { rightTrust.revoke(); server.disconnect(a.peer); },
    });
  } finally {
    self.close(); remote.close(); originHost.close(); targetHost.close();
    await Promise.all([localServer?.close(), left.close(), server.close()]);
    if (localServer) rmSync(socketDirectory(local), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

const binding = (connectionGeneration = 2): OpenPortPreviewParams =>
  ({ connectionGeneration, clientSessionId: randomUUID(), listener: endpoint });

it('routes HTTP, same-target redirects and full-duplex WebSocket through the authenticated preview, never the local same-number port', async () => {
  await fixture(async ({ local, target, client, self, remote }) => {
    expect(await client.listPorts(local)).toMatchObject({ holder: local, position: { connectionGeneration: 1 },
      listeners: [localEndpoint] });
    expect(await client.listPorts(target)).toMatchObject({ holder: target, observedAtMs: 321,
      position: { connectionGeneration: 2 }, listeners: [endpoint] });
    await expect(client.openPortPreview(target, binding(1))).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    const session = await client.openPortPreview(target, binding());
    expect(session.receipt).toMatchObject({ holder: target, state: 'open' });
    const redirect = await get(session, origin + '/redirect');
    expect(redirect).toMatchObject({ status: 302, location: '/marker' });
    expect(await get(session, redirect.location!, origin + '/redirect')).toMatchObject({ body: 'REMOTE-MARKER' });
    expect(await get(session, 'http://[::1]:49153/marker')).toMatchObject({ body: 'REMOTE-MARKER' });
    const upload = '-large-frame-'.repeat(8192);
    expect((await get(session, origin + '/echo', undefined, upload)).body).toBe(upload);

    const wsUrl = 'ws://[::1]:49153/socket', stream = await session.connect(wsUrl);
    const ws = new WebSocket(wsUrl, { createConnection: () => stream as Socket });
    try {
      await once(ws, 'open');
      const message = once(ws, 'message');
      ws.send('up');
      expect(String((await message)[0])).toBe('REMOTE-MARKER:up');
      const closed = once(stream, 'close');
      expect(await session.close()).toMatchObject({ state: 'closed', tunnelId: session.receipt.tunnelId });
      await closed;
      await remote.closed;
    } finally { ws.terminate(); }

    expect(remote.requests).toBe(5);
    expect(self.requests).toBe(0);
    await expect(session.connect(origin)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
  });
});

it('dials the bound IPv6 target with the same actual port as the origin IPv4 server', async () => {
  let originRequests = 0;
  const localServer = createServer((_request, reply) => { originRequests++; reply.end('LOCAL-MARKER'); });
  const targetServer = createServer((_request, reply) => reply.end('REMOTE-MARKER'));
  try {
    localServer.listen(0, '127.0.0.1');
    await once(localServer, 'listening');
    const { port } = localServer.address() as AddressInfo;
    targetServer.listen(port, '::1');
    await once(targetServer, 'listening');
    const listener = { address: '::1', port };
    await fixture(async ({ client, target }) => {
      const session = await client.openPortPreview(target, { ...binding(), listener });
      expect(await get(session, 'http://localhost:' + port)).toMatchObject({ body: 'REMOTE-MARKER' });
      expect(await session.close()).toMatchObject({ state: 'closed' });
    }, { listener });
    expect(originRequests).toBe(0);
  } finally {
    await Promise.all([localServer, targetServer].map(server => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
  }
});

it.each([
  'http://other.invalid:49153/marker',
  'http://localhost:49154/marker',
])('rejects a cross-target redirect to %s and closes the lease', async url => {
  await fixture(async ({ target, client, self }) => {
    const session = await client.openPortPreview(target, binding());
    await expect(session.connect(url, origin + '/leave')).rejects.toMatchObject({ error: {
      code: 'ACCESS_DENIED', location: 'devices.portPreview.redirect',
    } });
    expect(await session.completion).toMatchObject({ state: 'failed', error: { code: 'ACCESS_DENIED' } });
    expect(self.requests).toBe(0);
  });
});

it('follows aliases of the bound IPv4 and IPv6 loopbacks without leaving the target', async () => {
  await fixture(async ({ local, target, client, self, remote }) => {
    const ipv6 = await client.openPortPreview(target, binding());
    try {
      expect(await get(ipv6, 'http://[::1]:49153/marker', origin + '/redirect'))
        .toMatchObject({ body: 'REMOTE-MARKER' });
      expect(await get(ipv6, origin + '/marker', 'http://[::]:49153/redirect'))
        .toMatchObject({ body: 'REMOTE-MARKER' });
      expect(remote.requests).toBe(2);
      expect(self.requests).toBe(0);
    } finally { await ipv6.close(); }

    const ipv4 = await client.openPortPreview(local, { ...binding(1), listener: localEndpoint });
    try {
      expect(await get(ipv4, 'http://127.0.0.1:49153/marker', 'http://0.0.0.0:49153/redirect'))
        .toMatchObject({ body: 'LOCAL-MARKER' });
      expect(await get(ipv4, origin + '/marker', 'http://127.0.0.1:49153/redirect'))
        .toMatchObject({ body: 'LOCAL-MARKER' });
    } finally { await ipv4.close(); }
  });
});

it.each([
  ['http://localhost:49153/marker', 'http://localhost:49154/redirect'],
  ['http://localhost:49153/marker', 'ftp://localhost:49153/redirect'],
  ['http://localhost:49153/marker', 'http://user@localhost:49153/redirect'],
  ['file:///marker', origin + '/redirect'],
] as const)('rejects a redirect when either endpoint misses the binding (%s from %s)', async (url, previous) => {
  await fixture(async ({ target, client, remote }) => {
    const session = await client.openPortPreview(target, binding());
    await expect(session.connect(url, previous)).rejects.toMatchObject({ error: {
      code: 'ACCESS_DENIED', location: 'devices.portPreview.redirect',
    } });
    expect(await session.completion).toMatchObject({ state: 'failed' });
    expect(remote.requests).toBe(0);
  });
});

it('lists a scoped IPv6 listener but fails before issuing an unusable open receipt', async () => {
  const listener = { address: 'fe80::1%test0', port: 49153 };
  await fixture(async ({ target, client }) => {
    expect((await client.listPorts(target)).listeners).toEqual([listener]);
    await expect(client.openPortPreview(target, { ...binding(), listener })).rejects.toMatchObject({ error: {
      code: 'ACCESS_DENIED', location: 'devices.portPreview.destination',
    } });
  }, { listener });
});

it.each(['rpc cancel', 'target close', 'session close', 'finish during target close'] as const)(
  'settles a blocked target write on %s without acknowledging it', async reason => {
    const holder = { deviceId: 'holder', instanceId: 'holder' };
    const entered = Promise.withResolvers<void>();
    const lifetime = new AbortController(), rpc = new AbortController();
    let completed: ((error?: Error | null) => void) | undefined;
    const outlet = new Duplex({
      read() {},
      write(_chunk, _encoding, done) { completed = done; entered.resolve(); },
      destroy(error, done) {
        if (reason === 'finish during target close') completed?.();
        done(error);
      },
    });
    if (reason === 'finish during target close') {
      // A socket can flush its end callback without an error as it is destroyed.
      outlet.end = ((done: () => void) => {
        completed = done;
        entered.resolve();
        return outlet;
      }) as typeof outlet.end;
    }
    const host = portPreviewHost(holder, read(), async () => outlet);
    const wire = (method: string, params: Record<string, unknown>): WireCommandEnvelope =>
      ({ method, target: holder, params, commandId: randomUUID(), protocolMajor: 1 });
    const lease = host.local(wire(openPreviewMethod, binding(1)), lifetime.signal);
    const opened = await lease.next();
    const streamRef = { tunnelId: (opened.value as { tunnelId: string }).tunnelId, streamId: 'blocked' };
    const stream = host.local(wire('portPreview.connect', { ...streamRef, url: origin }), lifetime.signal);
    const live = lease.next();
    try {
      expect((await stream.next()).value).toEqual({ type: 'ready' });
      const reading = stream.next().catch(() => {});
      const finish = reason === 'finish during target close';
      const pending = host.local(wire('portPreview.write', { ...streamRef,
        ...(finish ? { end: true } : { data: 'eA==' }),
      }), rpc.signal).next().then(result => result.value, error => error);
      await entered.promise;
      if (reason === 'rpc cancel') rpc.abort(localFailure('HOST_OFFLINE'));
      else if (reason === 'session close') lifetime.abort(localFailure('HOST_OFFLINE'));
      else outlet.destroy();
      const turn = new Promise<string>(resolve => setImmediate(() => resolve('write still pending')));
      expect(await Promise.race([pending, turn])).toMatchObject({ error: { code: 'HOST_OFFLINE' } });
      if (reason === 'rpc cancel') expect(outlet.destroyed).toBe(false);
      outlet.destroy();
      await reading;
    } finally {
      lifetime.abort();
      outlet.destroy();
      completed?.(new Error('test cleanup'));
      await Promise.all([live, stream.return(undefined), lease.return(undefined)]);
      host.close();
    }
  });

it('cancels the blocked RPC for a destroyed child while leaving its preview session open', async () => {
  const began = Promise.withResolvers<void>();
  const outlet = new Duplex({ read() {}, write() { began.resolve(); } });
  const targetClosed = new Promise<void>(resolve => outlet.once('close', resolve));
  let writeSignal: AbortSignal | undefined;
  await fixture(async ({ target, client }) => {
    const session = await client.openPortPreview(target, binding());
    try {
      const stream = await session.connect(origin);
      const outcome = new Promise<unknown>(resolve => stream.write('blocked', error => resolve(error)));
      await began.promise;
      stream.destroy();
      await targetClosed;
      expect(writeSignal?.aborted).toBe(true);
      expect(await outcome).toMatchObject({ error: { code: 'HOST_OFFLINE' } });
      expect(await session.close()).toMatchObject({ state: 'closed' });
    } finally { outlet.destroy(); await session.close(); }
  }, { dial: async () => outlet, onWrite: signal => { writeSignal = signal; } });
});

it('releases the remote lease when the product IPC connection closes', async () => {
  await fixture(async ({ target, client, remote }) => {
    const stop = new AbortController();
    const session = await client.openPortPreview(target, binding(), stop.signal);
    const stream = await session.connect(origin);
    const closed = new Promise<void>(resolve => stream.once('close', resolve));
    stop.abort();
    expect(await session.completion).toMatchObject({ state: 'failed', error: { code: 'HOST_OFFLINE' } });
    await Promise.all([closed, remote.closed]);
  });
});

it('reports an old peer that did not advertise previews as unsupported', async () => {
  await fixture(async ({ target, client, self, remote }) => {
    await expect(client.listPorts(target)).rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
    await expect(client.openPortPreview(target, binding())).rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
    expect(self.requests + remote.requests).toBe(0);
  }, { legacyPeer: true });
});

it.each(['revoke', 'disconnect'] as const)('ends the live tunnel on %s and destroys the target stream', async action => {
  await fixture(async context => {
    const { target, client, remote, self } = context;
    const session = await client.openPortPreview(target, binding());
    const stream = await session.connect(origin);
    const closed = new Promise<void>(resolve => stream.once('close', resolve));
    context[action]();
    expect(await session.completion).toMatchObject({ state: 'failed', error: { code: 'HOST_OFFLINE' } });
    await Promise.all([closed, remote.closed]);
    await expect(session.connect(origin)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
    expect(self.requests).toBe(0);
  });
});

it('preserves other peer operations and rejects duplicate route registrations', () => {
  const preview = portPreviewHost(identity('holder').address, read());
  const unrelated: Pick<LanPorts, 'operations' | 'deliver'> = {
    operations: { 'other.read': { kind: 'query', version: 1 } }, async *deliver() { yield 'other'; },
  };
  expect(combinePreviewOperations(unrelated, preview.remote).operations).toMatchObject({
    'other.read': { version: 1 }, [listPortsMethod]: { version: 1 },
  });
  expect(() => combinePreviewOperations(preview.remote, preview.remote)).toThrow('Duplicate LAN operation');
  preview.close();
});
