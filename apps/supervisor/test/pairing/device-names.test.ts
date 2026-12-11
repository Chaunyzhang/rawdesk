import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { onTestFinished, expect, it } from 'vitest';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, type DeviceObservation, type PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { localFailure } from '@rawdesk/device-transport/local';
import { cleanDeviceName, deviceNames, systemDeviceName } from '../../src/device-name.js';
import { startPairing } from '../../src/pairing.js';

function identity(name: string) {
  const { privateKey: key, publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pub.export({ type: 'spki', format: 'der' }), fingerprint = spkiFingerprint(publicKey);
  const peer: PeerIdentity = { address: { deviceId: name, instanceId: name }, worldId: name, mode: 'world', fingerprint };
  return { identity: { key, publicKey, fingerprint }, peer };
}

function root() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-device-name-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The paired peer b: a bare LAN node that may or may not answer devices.name.
function peerB(peer: PeerIdentity, name?: string) {
  let generation = 1;
  const asked: string[] = [];
  const ports: LanPorts = {
    read: () => ({ peer, paired: true, version: 1, connectionGeneration: generation }),
    reconnect(subject, world) {
      if (checkPeerIdentity(peer, subject.peer, world)) throw localFailure('ACCESS_DENIED');
      generation = subject.connectionGeneration; return { connectionGeneration: generation, trustVersion: 1 };
    },
    require() { },
    exchange() { throw Error('no pending offer'); }, observe() { throw Error('no pending exchange'); }, disconnect() { },
    changed() { },
    operations: name === undefined ? {} : { 'devices.name': { kind: 'query', version: 1 } },
    async *deliver(_kind, wire) {
      asked.push(wire.method);
      yield { name, source: 'owner', version: 1, revisions: [] };
    },
  };
  return { ports, asked };
}

async function pairedWith(bName?: string) {
  const a = identity('a'), b = identity('b'), remote = peerB(a.peer, bName);
  const server = createLanNode(b.peer, b.identity, remote.ports);
  let link!: ReturnType<typeof createLanNode>;
  const sent: string[] = [];
  const service = await startPairing({ instanceId: 'a', instanceRoot: root() },
    { address: a.peer.address, kind: 'test', mode: 'world' }, {
      identity: { open: () => a.identity }, settings: { host: '127.0.0.1', port: 0, loopback: true, worldId: 'a' },
      names: deviceNames(root(), { system: () => 'Office iMac' }),
      bindListener: async node => {
        link = node;
        const request = node.request;
        node.request = (peer, kind, wire, ...rest) => { sent.push(wire.method); return request(peer, kind, wire, ...rest); };
        return 0;
      },
      dial() {
        const [clientSide, serverSide] = duplexPair();
        serverSide.once('close', () => clientSide.destroy()); clientSide.once('close', () => serverSide.destroy());
        server.acceptStream(serverSide); return clientSide;
      },
    });
  let generation = 1;
  const published: DeviceObservation[] = [];
  const named = Promise.withResolvers<DeviceObservation>();
  service.bind(async (_id, value: any) => {
    switch (value.action) {
      case 'read': return { peer: b.peer, paired: true, version: 1, connectionGeneration: generation };
      case 'require': return;
      case 'reconnect': generation = value.subject.connectionGeneration; return { connectionGeneration: generation, trustVersion: 1 };
      case 'snapshot': return { peers: [{ peer: b.peer, paired: true, version: 1, connectionGeneration: generation }], watermark: 1 };
      case 'changed':
        published.push(value.observation);
        if (value.observation.name) named.resolve(value.observation);
        return;
      default: throw Error('unexpected writer action ' + value.action);
    }
  }, () => ['a']);
  onTestFinished(async () => { await service.close(); await server.close(); });
  const status = { method: 'devices.status', params: {}, target: { ...a.peer.address, worldId: 'a' }, commandId: randomUUID(), protocolMajor: 1 };
  return { a, b, server, service, remote, published, sent, named: named.promise, status, connect: () => link.connect('wss://127.0.0.1', b.peer),
    disconnect: () => link.disconnect(b.peer), generation: () => generation };
}

it('learns the name a paired computer reports once the link is up, and keeps it while it is offline', async () => {
  const f = await pairedWith('Studio Mac');
  await f.connect();
  expect(await f.named).toMatchObject({ state: 'online', name: 'Studio Mac' });
  expect(f.remote.asked).toEqual(['devices.name']);
  expect(await f.service.engine(f.status as WireCommandEnvelope)).toMatchObject({ devices: [{ state: 'online', name: 'Studio Mac' }] });
  f.disconnect();
  expect(await f.service.engine(f.status as WireCommandEnvelope)).toMatchObject({ devices: [{ state: 'offline', name: 'Studio Mac' }] });
});

it('does not ask a computer that does not answer devices.name, and shows it without a name', async () => {
  const f = await pairedWith();
  await f.connect();
  const read = await f.service.engine(f.status as WireCommandEnvelope) as { devices: DeviceObservation[] };
  expect(read.devices).toMatchObject([{ state: 'online' }]);
  expect(read.devices[0]).not.toHaveProperty('name');
  expect(f.sent).not.toContain('devices.name');
  expect(f.remote.asked).toEqual([]);
});

it('answers a paired computer with its own name but no revisions, and leaves names out of the status it sends', async () => {
  const f = await pairedWith('Studio Mac');
  await f.connect();
  await f.named;
  const ask = (method: string) => f.server.request(f.a.peer, 'query',
    { method, params: {}, target: f.a.peer.address, commandId: randomUUID(), protocolMajor: 1 }, undefined, undefined, f.generation());
  expect(await ask('devices.name')).toEqual({ name: 'Office iMac', source: 'system', version: 0, revisions: [] });
  await f.service.local('command', { protocolMajor: 1, method: 'devices.rename', commandId: randomUUID(), target: f.a.peer.address,
    params: { name: 'Front desk' } }, f.a.peer.address, new AbortController().signal).next();
  expect(await ask('devices.name')).toEqual({ name: 'Front desk', source: 'owner', version: 1, revisions: [] });
  const sent = await ask('devices.status') as { devices: DeviceObservation[] };
  expect(sent.devices).toMatchObject([{ state: 'online' }]);
  expect(sent.devices[0]).not.toHaveProperty('name');
});

it('reads and renames this computer through the supervisor, keeping each rename in its revisions', async () => {
  const f = await pairedWith();
  const signal = new AbortController().signal;
  const run = async (method: string, kind: string, params = {}) => (await f.service.local(kind,
    { protocolMajor: 1, method, commandId: randomUUID(), target: f.a.peer.address, params }, f.a.peer.address, signal).next()).value;
  expect(await run('devices.name', 'query')).toEqual({ name: 'Office iMac', source: 'system', version: 0, revisions: [] });
  expect(await run('devices.rename', 'command', { name: 'Front desk' })).toMatchObject({ name: 'Front desk', source: 'owner', version: 1 });
  expect(await run('devices.rename', 'command', { name: 'Back office' })).toMatchObject({ version: 2, revisions: [
    { version: 1, name: 'Front desk' }, { version: 2, name: 'Back office' }] });
  await expect(run('devices.rename', 'command', { name: '   ' })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  await expect(run('devices.rename', 'query', { name: 'Back office' })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
});

it('saves the name next to the instance settings, and leaves the file alone when the name does not change', async () => {
  const dir = root();
  let at = 100;
  const names = deviceNames(dir, { system: () => 'Office iMac', now: () => at++ });
  expect(names.read()).toEqual({ name: 'Office iMac', source: 'system', version: 0, revisions: [] });
  await names.rename('Front desk');
  const saved = readFileSync(join(dir, 'device-name.json'), 'utf8');
  expect(JSON.parse(saved)).toEqual({ name: 'Front desk', version: 1, revisions: [{ version: 1, name: 'Front desk', renamedAtMs: 100 }] });
  expect(await names.rename('Front desk')).toMatchObject({ version: 1 });
  expect(readFileSync(join(dir, 'device-name.json'), 'utf8')).toBe(saved);
  expect(deviceNames(dir, { system: () => 'Other' }).read()).toMatchObject({ name: 'Front desk', source: 'owner' });
});

it('cleans names for display and takes the computer name from the system', () => {
  expect(cleanDeviceName('  Studio\u202e Mac\n')).toBe('Studio Mac');
  expect(cleanDeviceName('\u0000\t ')).toBeUndefined();
  expect(cleanDeviceName(42)).toBeUndefined();
  expect(cleanDeviceName('x'.repeat(80))).toBe('x'.repeat(64));
  const scutil = ((file: string, args: string[]) => {
    expect([file, ...args]).toEqual(['/usr/sbin/scutil', '--get', 'ComputerName']);
    return 'Front Desk’s MacBook Pro\n';
  }) as unknown as typeof import('node:child_process').execFileSync;
  expect(systemDeviceName('darwin', scutil, () => 'host.local')).toBe('Front Desk’s MacBook Pro');
  const broken = (() => { throw Error('no scutil'); }) as unknown as typeof import('node:child_process').execFileSync;
  expect(systemDeviceName('darwin', broken, () => 'studio.local')).toBe('studio');
  expect(systemDeviceName('linux', broken, () => 'build-box')).toBe('build-box');
});
