import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { duplexPair } from 'node:stream';
import { once } from 'node:events';
import { connect as tlsConnect } from 'node:tls';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, type PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { deviceTls, openPairSocket, spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { localFailure } from '@rawdesk/device-transport/local';
import { deviceRoutes } from '@rawdesk/devices/routes';
import { expect, it } from 'vitest';

function identity(name: string) {
  const { privateKey: key, publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pub.export({ type: 'spki', format: 'der' }), fingerprint = spkiFingerprint(publicKey);
  const peer: PeerIdentity = { address: { deviceId: name, instanceId: name }, companyId: name, mode: 'company', fingerprint };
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
    reconnect(subject, company) {
      if (!paired || checkPeerIdentity(peer, subject.peer, company)) throw localFailure('ACCESS_DENIED');
      if (subject.connectionGeneration <= generation) throw localFailure('WRITE_CONFLICT');
      generation = subject.connectionGeneration; return { connectionGeneration: generation, trustVersion: 1 };
    },
    require(subject, company, binding) {
      if (!paired || checkPeerIdentity(peer, subject.peer, company) || generation !== subject.connectionGeneration ||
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
  const url = 'wss://candidate.invalid', target = { ...b.peer.address, companyId: 'b' };
  const wire = (method: string): WireCommandEnvelope => ({ method, target, protocolMajor: 1, commandId: randomUUID(), params: { sample: 42 } });
  try {
    expect(await client.candidate(url)).toEqual(b.peer);
    route = replacement;
    await expect(client.connect(url, b.peer, 2)).rejects.toMatchObject({ error: { code: 'PEER_IDENTITY_MISMATCH' } });
    expect(right.received).toEqual([]);
    route = server;
    await client.connect(url, b.peer, 2);
    await expect(client.request(b.peer, 'query', { ...wire('test.read'), target: { ...target, companyId: 'wrong' } }))
      .rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
    await expect(client.connect(url, b.peer, 2)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    await expect(client.request(b.peer, 'query', wire('newer.method'))).rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
    const replay = await openPairSocket(url, deviceTls(a.identity), AbortSignal.timeout(1000), dial);
    try {
      await replay.read();
      await replay.send({
        type: 'link', hello: {
          source: a.peer, target: b.peer, protocolMajors: [1], channel: 'control',
          connectionGeneration: 2, sourceGeneration: 1
        }
      });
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
  } finally { await client.close(); await server.close(); await replacement.close(); }
}, 4900);
