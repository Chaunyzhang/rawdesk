import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { startPairing } from '../../src/pairing.js';
import { createRequire } from 'node:module';
import { duplexPair } from 'node:stream';
import { once } from 'node:events';
import { connect as tlsConnect } from 'node:tls';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, type DeviceObservation, type PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { deviceTls, openPairSocket, spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { localFailure } from '@rawdesk/device-transport/local';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { deviceRoutes, deviceSnapshot } from '@rawdesk/devices/routes';
import { expect, it, vi } from 'vitest';

const transport = createRequire(new URL('../../../../packages/device-transport/package.json', import.meta.url));
const WebSocket = transport('ws');

function identity(name: string) {
  const { privateKey: key, publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pub.export({ type: 'spki', format: 'der' }), fingerprint = spkiFingerprint(publicKey);
  const peer: PeerIdentity = { address: { deviceId: name, instanceId: name }, worldId: name, mode: 'world', fingerprint };
  return { identity: { key, publicKey, fingerprint }, peer };
}

function registered(peer: PeerIdentity) {
  let generation = 1, paired = true;
  const received: string[] = [], chunks: Buffer[] = [];
  const routes = deviceRoutes();
  const stopped = Promise.withResolvers<void>();
  const commandStarted = Promise.withResolvers<void>(), commandCancelled = Promise.withResolvers<void>();
  const ports: LanPorts = {
    read: () => ({ peer, paired, version: 1, connectionGeneration: generation }),
    reconnect(subject, world) {
      if (!paired || checkPeerIdentity(peer, subject.peer, world)) throw localFailure('ACCESS_DENIED');
      if (subject.connectionGeneration <= generation) throw localFailure('WRITE_CONFLICT');
      generation = subject.connectionGeneration; return { connectionGeneration: generation, trustVersion: 1 };
    },
    require(subject, world, binding) {
      if (!paired || checkPeerIdentity(peer, subject.peer, world) || generation !== subject.connectionGeneration ||
        generation !== binding.connectionGeneration || binding.trustVersion !== 1) throw localFailure('ACCESS_DENIED');
    },
    exchange() { throw Error('no pending offer'); }, observe() { throw Error('no pending exchange'); }, disconnect() { },
    changed(subject, binding, online) {
      routes.observed(subject.peer, binding.connectionGeneration, binding.trustVersion, online ? 'online' : 'offline');
    },
    operations: { 'test.command': {kind:'command',version:1}, 'test.read': { kind: 'query', version: 1 }, 'test.watch': { kind: 'subscription', version: 1 }, 'test.chunk': { kind: 'chunk', version: 1 } },
    async *deliver(kind, wire, _hello, signal, bytes) {
      received.push(wire.commandId);
      if (kind === 'command') {
        commandStarted.resolve();
        if (!signal.aborted) await once(signal,'abort');
        commandCancelled.resolve();
        return;
      }
      if (bytes) chunks.push(bytes);
      yield wire.params;
      if (kind === 'subscription') {
        try { if (!signal.aborted) await once(signal, 'abort'); } finally { stopped.resolve(); }
      }
    },
  };
  return { ports, received, chunks, routes, commandStarted, commandCancelled, stopped, revoke() { paired = false; } };
}

it('pins both TLS channels, fences reconnects and checks live grants before delivery', async () => {
  const a = identity('a'), b = identity('b'), left = registered(b.peer), right = registered(a.peer);
  const server = createLanNode(b.peer, b.identity, right.ports);
  let route = server;
  const dial = () => {
    const [clientSide, serverSide] = duplexPair();
    // Match TCP teardown on a reset, also when TLS closes without a WebSocket close frame.
    serverSide.once('close', () => clientSide.destroy());
    clientSide.once('close', () => serverSide.destroy());
    route.acceptStream(serverSide); return clientSide;
  };
  const client = createLanNode(a.peer, a.identity, left.ports, dial);
  const other = identity('b'), replacement = createLanNode(other.peer, other.identity, right.ports);
  const url = 'wss://candidate.invalid', target = { ...b.peer.address, worldId: 'b' };
  const wire = (method: string): WireCommandEnvelope => ({ method, target, protocolMajor: 1, commandId: randomUUID(), params: { sample: 42 } });
  const open = new AbortController();
  try {
    expect(await client.candidate(url)).toEqual(b.peer);
    route = replacement;
    await expect(client.connect(url, b.peer, 2)).rejects.toMatchObject({ error: { code: 'PEER_IDENTITY_MISMATCH' } });
    expect(right.received).toEqual([]);
    route = server;
    await client.connect(url, b.peer, 2);
    await expect(client.request(b.peer, 'query', { ...wire('test.read'), target: { ...target, worldId: 'wrong' } }))
      .rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
    await expect(client.connect(url, b.peer, 2)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    await expect(client.request(b.peer, 'query', wire('newer.method'))).rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
    const replay = await openPairSocket(url, deviceTls(a.identity), open.signal, dial);
    try {
      await replay.read();
      await replay.send({
        type: 'link', hello: {
          source: a.peer, target: b.peer, protocolMajors: [1], channel: 'control',
          connectionGeneration: 2, sourceGeneration: 1
        }
      });
      if (!replay.signal.aborted) await once(replay.signal, 'abort');
      expect((await replay.read()).frame.error).toMatchObject({ code: 'WRITE_CONFLICT' });
    } finally { replay.close(); }
    expect(right.received).toEqual([]);
    expect(await client.request(b.peer, 'query', wire('test.read'))).toEqual({ sample: 42 });
    const watch = client.stream(b.peer, 'subscription', wire('test.watch'));
    expect(await watch.next()).toMatchObject({ value: { sample: 42 } });
    await watch.return(); await right.stopped.promise;
    const bytes = Buffer.from([0, 2, 255]);
    await client.request(b.peer, 'chunk', wire('test.chunk'), bytes);
    expect(right.chunks).toEqual([bytes]);
    await client.connect(url, b.peer, 3);
    // A failed independent HTTP probe does not own the authenticated control socket.
    const request = tlsConnect({...deviceTls(a.identity),socket:dial(),rejectUnauthorized:false});
    try {
      await once(request,'secureConnect');
      const data = once(request, 'data'); request.write('GET / HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
      expect(String((await data)[0])).toContain('HTTP/1.1 404');
    } finally { request.destroy(); }
    expect(await client.request(b.peer, 'query', wire('test.read'))).toEqual({ sample: 42 });
    expect(left.routes.observations()[0]).toMatchObject({ state: 'online', connectionGeneration: 3 });
    const timeout = new AbortController(), command = wire('test.command');
    const receipt = client.client(b.peer).command(command,timeout.signal);
    await right.commandStarted.promise;
    timeout.abort();
    expect(await receipt).toMatchObject({status:'needsReconciliation',commandId:command.commandId,error:{code:'EFFECT_UNKNOWN'}});
    await right.commandCancelled.promise;
    right.revoke();
    await expect(client.request(b.peer, 'query', wire('test.read'))).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(right.received).toHaveLength(5);
    const closed = Promise.withResolvers<void>();
    const original = left.ports.changed;
    left.ports.changed = (...args) => { original(...args); if (!args[2]) closed.resolve(); };
    server.disconnect(a.peer); await closed.promise;
    expect(left.routes.observations()[0]).toMatchObject({ state: 'offline', connectionGeneration: 3 });
  } finally { open.abort(); await client.close(); await server.close(); await replacement.close(); }
}, 4900);


it('a new pairing without a connection produces a valid snapshot', () => {
  const { peer } = identity('b');
  const result = deviceSnapshot(peer.address, {}, [{ peer, connectionGeneration: 0, version: 1, paired: true }], 1, []);
  expect(getValidator('#/definitions/DeviceSnapshot')(result)).toBe(true);
  expect(result.devices[0]).not.toHaveProperty('connectionGeneration');
});

it('late probe results cannot revive a disconnected generation', () => {
  const { peer } = identity('b'), routes = deviceRoutes();
  routes.observed(peer, 2, 1, 'offline');
  expect(routes.observed(peer, 2, 1, 'online')).toBeUndefined();
  expect(routes.observations()[0]?.state).toBe('offline');
  expect(routes.observed(peer, 3, 1, 'online')?.state).toBe('online');
});

async function withExecutor(run: (fixture: {
  client: ReturnType<typeof createLanNode>; peer: PeerIdentity; ports: LanPorts; left: ReturnType<typeof registered>;
  wire: WireCommandEnvelope;
}) => Promise<void>) {
  const a = identity('a'), c = identity('c');
  const peer: PeerIdentity = { mode: 'executor', address: c.peer.address, fingerprint: c.peer.fingerprint,
    allowedWorlds: [{ ...a.peer.address, worldId: 'a' }] };
  const right = registered(a.peer), left = registered(peer);
  const server = createLanNode(peer, c.identity, right.ports);
  const client = createLanNode(a.peer, a.identity, left.ports, () => {
    const [local, remote] = duplexPair();
    local.once('close', () => remote.destroy()); remote.once('close', () => local.destroy());
    server.acceptStream(remote); return local;
  });
  try {
    await client.connect('wss://executor.invalid', peer, 2);
    await run({ client, peer, ports: right.ports, left,
      wire: { method: 'test.read', target: peer.address, commandId: randomUUID(), protocolMajor: 1, params: {} } });
  } finally { await client.close(); await server.close(); }
}

it('an executor cannot be addressed as the calling world', () => withExecutor(async ({ client, peer, wire, ports }) => {
  const delivered = vi.spyOn(ports, 'deliver');
  await expect(client.request(peer, 'query', { ...wire, target: { ...peer.address, worldId: 'a' } }))
    .rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  expect(delivered).not.toHaveBeenCalled();
}));

it.each(['query', 'command'] as const)('reports internal %s failures with the request id', kind =>
  withExecutor(async ({ client, peer, wire, ports }) => {
    ports.deliver = async function* () { throw Error('worker failed'); };
    await expect(client.request(peer, kind, { ...wire, method: kind === 'command' ? 'test.command' : 'test.read' }))
      .rejects.toMatchObject({ error: { code: kind === 'command' ? 'EFFECT_UNKNOWN' : 'HOST_OFFLINE', correlationId: wire.commandId } });
  }));

it.each(['command', 'query'] as const)('reports a server-side %s deadline even if the handler returns quietly', kind =>
  withExecutor(async ({ client, peer, wire, ports }) => {
    const started = Promise.withResolvers<void>(), serviceDeadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(new AbortController().signal) // requester deadline stays open
      .mockReturnValueOnce(serviceDeadline.signal);
    ports.deliver = async function* (_kind, _wire, _hello, signal) {
      started.resolve();
      if (!signal.aborted) await once(signal, 'abort');
    };
    try {
      const reply = client.request(peer, kind, { ...wire, method: kind === 'command' ? 'test.command' : 'test.read' });
      const checked = expect(reply).rejects.toMatchObject({ error: {
        code: kind === 'command' ? 'EFFECT_UNKNOWN' : 'HOST_OFFLINE', correlationId: wire.commandId
      } });
      await started.promise;
      serviceDeadline.abort(new DOMException('deadline', 'TimeoutError'));
      await checked;
    } finally { timeout.mockRestore(); }
  }));

it('a completed RPC does not cancel on the peer, while an aborted in-flight RPC cancels on the peer', () =>
  withExecutor(async ({ client, peer, ports, wire }) => {
    const signals = new Map<string, AbortSignal>(), started = Promise.withResolvers<void>(), cancelled = Promise.withResolvers<void>();
    const second = { ...wire, commandId: randomUUID() }, stop = new AbortController();
    const deliver = ports.deliver.bind(ports);
    const spy = vi.spyOn(ports, 'deliver').mockImplementation(async function* (kind, req, hello, signal, bytes) {
      signals.set(req.commandId, signal);
      if (req.commandId === second.commandId) {
        signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
        started.resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return;
      }
      yield* deliver(kind, req, hello, signal, bytes);
    });
    try {
      await expect(client.request(peer, 'query', wire)).resolves.toEqual({});
      await expect(client.request(peer, 'query', { ...wire, commandId: randomUUID() })).resolves.toEqual({});
      expect(signals.get(wire.commandId)?.aborted).toBe(false);

      const reply = client.request(peer, 'query', second, undefined, stop.signal);
      await started.promise;
      stop.abort();
      await expect(reply).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE', correlationId: second.commandId } });
      await cancelled.promise;
      expect(signals.get(second.commandId)?.aborted).toBe(true);
    } finally { spy.mockRestore(); }
  }));

it('a pong after waking cannot renew revoked trust', async () => {
  const checks: Array<() => Promise<void>> = [], schedule = setTimeout;
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay === 30_000) checks.push(callback as () => Promise<void>);
    return schedule(callback, delay, ...args);
  }) as typeof setTimeout);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:00Z'));
  try {
    await withExecutor(async ({ left }) => {
      const changed = vi.spyOn(left.ports, 'changed');
      left.revoke();
      clock.mockReturnValue(Date.parse('2026-01-01T00:00:40Z'));
      expect(checks).toHaveLength(2);
      await Promise.all(checks.map(check => check()));
      expect(changed.mock.calls.map(([, , online]) => online)).toEqual([false]);
    });
  } finally { clock.mockRestore(); timer.mockRestore(); }
});

it('status follows the live link when the world writer retains an older observation', async () => {
  const a = identity('a'), b = identity('b'), local = registered(b.peer), remote = registered(a.peer);
  const server = createLanNode(b.peer, b.identity, remote.ports);
  let link!: ReturnType<typeof createLanNode>;
  const service = await startPairing({ instanceId: 'a', instanceRoot: 'unused' },
    { address: a.peer.address, kind: 'test', mode: 'world' }, {
      identity: { open: () => a.identity }, settings: { host: '127.0.0.1', port: 0, loopback: true, worldId: 'a' },
      bindListener: async node => { link = node; return 0; },
      dial() {
        const [clientSide, serverSide] = duplexPair();
        serverSide.once('close', () => clientSide.destroy()); clientSide.once('close', () => serverSide.destroy());
        server.acceptStream(serverSide); return clientSide;
      }
    });
  let persisted: DeviceObservation | undefined;
  const wire: WireCommandEnvelope = { method: 'devices.status', params: {}, target: { ...a.peer.address, worldId: 'a' },
    commandId: randomUUID(), protocolMajor: 1 };
  service.bind(async (_id, value: any) => {
    switch (value.action) {
      case 'read': return local.ports.read(value.peer);
      case 'require': return local.ports.require(value.subject, value.world, value.binding);
      case 'reconnect': return local.ports.reconnect(value.subject, value.world);
      case 'snapshot': return { peers: [await local.ports.read(b.peer.address)], watermark: 1, observations: persisted ? [persisted] : [] };
      case 'changed':
        if (value.observation.state === 'offline') throw Error('writer unavailable');
        persisted = value.observation;
        return;
      default: throw Error('unexpected writer action');
    }
  }, () => ['a']);
  try {
    await link.connect('wss://127.0.0.1', b.peer);
    expect(await service.engine(wire)).toMatchObject({ devices: [{ state: 'online', connectionGeneration: 2 }] });
    link.disconnect(b.peer);
    expect(await service.engine(wire)).toMatchObject({ devices: [{ state: 'offline', connectionGeneration: 2 }] });
    expect(persisted?.state).toBe('online');
  } finally { await service.close(); await server.close(); }
});
