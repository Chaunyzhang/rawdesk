import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { onTestFinished, expect, it } from 'vitest';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, type DeviceObservation, type PeerIdentity } from '@rawdesk/contracts/devices';
import { deviceRoutes } from '@rawdesk/devices/routes';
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
function peerB(peer: PeerIdentity, name?: string | (() => string | undefined)) {
  let generation = 1;
  const asked: string[] = [];
  const answered = Promise.withResolvers<void>();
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
      const current = typeof name === 'function' ? name() : name;
      yield { name: current, source: 'owner', version: 1, revisions: [] };
      answered.resolve();
    },
  };
  return { ports, asked, answered: answered.promise };
}

async function pairedWith(
  bName?: string | (() => string | undefined),
  options: {
    instanceRoot?: string;
    names?: ReturnType<typeof deviceNames>;
    interceptRequest?: (
      wire: WireCommandEnvelope,
      generation: number | undefined,
      send: () => Promise<unknown>,
    ) => Promise<unknown>;
  } = {},
) {
  const a = identity('a'), b = identity('b'), remote = peerB(a.peer, bName);
  const server = createLanNode(b.peer, b.identity, remote.ports);
  let link!: ReturnType<typeof createLanNode>;
  const sent: string[] = [];
  const instanceRoot = options.instanceRoot ?? root();
  const service = await startPairing({ instanceId: 'a', instanceRoot },
    { address: a.peer.address, kind: 'test', mode: 'world' }, {
      identity: { open: () => a.identity }, settings: { host: '127.0.0.1', port: 0, loopback: true, worldId: 'a' },
      names: options.names ?? deviceNames(instanceRoot, { system: () => 'Office iMac' }),
      bindListener: async node => {
        link = node;
        const request = node.request;
        node.request = (peer, kind, wire, bytes, signal, generation, onSending) => {
          sent.push(wire.method);
          const run = () => request(peer, kind, wire, bytes, signal, generation, onSending);
          return options.interceptRequest ? options.interceptRequest(wire, generation, run) : run();
        };
        return 0;
      },
      dial() {
        const [clientSide, serverSide] = duplexPair();
        serverSide.once('close', () => clientSide.destroy()); clientSide.once('close', () => serverSide.destroy());
        server.acceptStream(serverSide); return clientSide;
      },
    });
  let generation = 1;
  const published: Array<{ observation: DeviceObservation; displayOnly?: boolean }> = [];
  const named = Promise.withResolvers<DeviceObservation>();
  service.bind(async (_id, value: any) => {
    switch (value.action) {
      case 'read': return { peer: b.peer, paired: true, version: 1, connectionGeneration: generation };
      case 'require': return;
      case 'reconnect': generation = value.subject.connectionGeneration; return { connectionGeneration: generation, trustVersion: 1 };
      case 'snapshot': return { peers: [{ peer: b.peer, paired: true, version: 1, connectionGeneration: generation }], watermark: 1 };
      case 'changed':
        published.push({ observation: value.observation, ...(value.displayOnly && { displayOnly: true }) });
        if (value.observation.name) named.resolve(value.observation);
        return;
      default: throw Error('unexpected writer action ' + value.action);
    }
  }, () => ['a']);
  onTestFinished(async () => { await service.close(); await server.close(); });
  const status = { method: 'devices.status', params: {}, target: { ...a.peer.address, worldId: 'a' }, commandId: randomUUID(), protocolMajor: 1 };
  return { a, b, server, service, remote, published, sent, named: named.promise, status, instanceRoot,
    connect: () => link.connect('wss://127.0.0.1', b.peer),
    disconnect: () => link.disconnect(b.peer), generation: () => generation };
}

it('learns the name a paired computer reports once the link is up, marks it display-only, and keeps it while offline', async () => {
  const f = await pairedWith('Studio Mac');
  await f.connect();
  expect(await f.named).toMatchObject({ state: 'online', name: 'Studio Mac' });
  expect(f.published).toEqual([
    { observation: expect.objectContaining({ state: 'online' }) },
    { observation: expect.objectContaining({ state: 'online', name: 'Studio Mac' }), displayOnly: true },
  ]);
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

it('cleans and truncates malicious or overlong names received from a paired peer before showing them', async () => {
  const f = await pairedWith('  Evil\u202e\u200e\u200f\u061c\u0007 Mac\n');
  await f.connect();
  expect(await f.named).toMatchObject({ state: 'online', name: 'Evil Mac' });
  expect(await f.service.engine(f.status as WireCommandEnvelope)).toMatchObject({ devices: [{ state: 'online', name: 'Evil Mac' }] });

  const longPeer = await pairedWith('x'.repeat(120));
  await longPeer.connect();
  expect(await longPeer.named).toMatchObject({ state: 'online', name: 'x'.repeat(64) });
  expect(await longPeer.service.engine(longPeer.status as WireCommandEnvelope))
    .toMatchObject({ devices: [{ state: 'online', name: 'x'.repeat(64) }] });

  const emptyAfterClean = await pairedWith('\u200e\u200f\u061c\u0000\t ');
  await emptyAfterClean.connect();
  await emptyAfterClean.remote.answered;
  await new Promise<void>(resolve => setImmediate(resolve));
  const read = await emptyAfterClean.service.engine(emptyAfterClean.status as WireCommandEnvelope) as { devices: DeviceObservation[] };
  expect(read.devices[0]).not.toHaveProperty('name');
  expect(emptyAfterClean.published.some(entry => entry.observation.name !== undefined)).toBe(false);
});

it('drops a late devices.name reply from an old connection generation or trust version', async () => {
  const routes = deviceRoutes();
  const peer = identity('p').peer;
  routes.observed(peer, 1, 1, 'online');
  routes.observed(peer, 2, 1, 'online');
  expect(routes.named(peer, 1, 1, 'Old Generation')).toBeUndefined();
  expect(routes.observations()[0]).not.toHaveProperty('name');
  routes.observed(peer, 2, 2, 'online');
  expect(routes.named(peer, 2, 1, 'Old Trust')).toBeUndefined();
  expect(routes.observations()[0]).not.toHaveProperty('name');

  const releaseOld = Promise.withResolvers<void>();
  const oldReplyStarted = Promise.withResolvers<void>();
  let currentName: string | undefined;
  let delayedReply: Promise<unknown> | undefined;
  const f = await pairedWith(() => currentName, {
    interceptRequest(wire, generation, send) {
      if (wire.method === 'devices.name' && generation === 2) {
        delayedReply = (async () => {
          const reply = await send();
          oldReplyStarted.resolve();
          await releaseOld.promise;
          return reply;
        })();
        return delayedReply;
      }
      return send();
    },
  });

  currentName = 'Stale Gen 2 Name';
  await f.connect();
  await oldReplyStarted.promise;
  f.disconnect();

  currentName = 'Fresh Gen 3 Name';
  await f.connect();
  expect(await f.named).toMatchObject({ state: 'online', connectionGeneration: 3, name: 'Fresh Gen 3 Name' });

  releaseOld.resolve();
  await delayedReply;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(await f.service.engine(f.status as WireCommandEnvelope))
    .toMatchObject({ devices: [{ state: 'online', connectionGeneration: 3, name: 'Fresh Gen 3 Name' }] });
  expect(f.published.some(entry => entry.observation.name === 'Stale Gen 2 Name')).toBe(false);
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

it('reports CONFIG_CORRUPT for damaged or invalid device-name.json, quarantines it on rename, and recovers', async () => {
  const corruptCases = [
    '{bad json',
    '',
    '\0\0\0\0',
    '[]',
    'null',
    JSON.stringify({ name: 'Office' }),
    JSON.stringify({ name: 'Office', source: 'system', version: 0, revisions: [] }),
    JSON.stringify({ name: 'Office', version: 1, revisions: [], extra: true }),
    JSON.stringify({ name: '   ', version: 1, revisions: [] }),
    JSON.stringify({ name: 'x'.repeat(65), version: 1, revisions: [] }),
    JSON.stringify({ name: 'Office', version: 1, revisions: [{ version: 0, name: 'Office', renamedAtMs: 1 }] }),
  ];

  for (const damaged of corruptCases) {
    const dir = root();
    const file = join(dir, 'device-name.json');
    let at = 200;
    const names = deviceNames(dir, { system: () => 'Office iMac', now: () => at++ });
    const f = await pairedWith(undefined, { instanceRoot: dir, names });
    writeFileSync(file, damaged);

    expect(() => names.read()).toThrowError(expect.objectContaining({ error: expect.objectContaining({ code: 'CONFIG_CORRUPT' }) }));
    const signal = new AbortController().signal;
    const query = (method: string, kind: string, params = {}) => f.service.local(kind,
      { protocolMajor: 1, method, commandId: randomUUID(), target: f.a.peer.address, params }, f.a.peer.address, signal).next();
    await expect(query('devices.name', 'query')).rejects.toMatchObject({ error: { code: 'CONFIG_CORRUPT' } });
    expect(readFileSync(file, 'utf8')).toBe(damaged);

    await expect(query('devices.rename', 'command', { name: '   ' })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(readdirSync(dir).filter(entry => entry.startsWith('device-name.json.corrupt-'))).toEqual([]);

    const recovered = (await query('devices.rename', 'command', { name: 'Recovered Mac' })).value;
    expect(recovered).toEqual({
      name: 'Recovered Mac',
      source: 'owner',
      version: 1,
      revisions: [{ version: 1, name: 'Recovered Mac', renamedAtMs: 201 }],
    });
    expect((await query('devices.name', 'query')).value).toEqual(recovered);

    const quarantined = readdirSync(dir).filter(entry => entry.startsWith('device-name.json.corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(dir, quarantined[0]!), 'utf8')).toBe(damaged);
  }
});

it('cleans control and direction marks and reads the computer name asynchronously without blocking the event loop', async () => {
  expect(cleanDeviceName('  Studio\u202e\u200e\u200f\u061c Mac\n')).toBe('Studio Mac');
  expect(cleanDeviceName('\u200e\u200f\u061c\u0000\t ')).toBeUndefined();
  expect(cleanDeviceName(42)).toBeUndefined();
  expect(cleanDeviceName('x'.repeat(80))).toBe('x'.repeat(64));

  let finishScutil!: (error: Error | null, stdout: string) => void;
  const scutil = ((file: string, args: string[], _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    expect([file, ...args]).toEqual(['/usr/sbin/scutil', '--get', 'ComputerName']);
    finishScutil = (error, stdout) => callback(error, stdout, '');
  }) as unknown as typeof import('node:child_process').execFile;

  let immediateRan = false;
  const pending = systemDeviceName('darwin', scutil, () => 'host.local');
  setImmediate(() => { immediateRan = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(immediateRan).toBe(true);
  finishScutil(null, 'Front Desk’s MacBook Pro\n');
  expect(await pending).toBe('Front Desk’s MacBook Pro');

  const dir = root();
  const deferred = Promise.withResolvers<string>();
  const names = deviceNames(dir, { system: () => deferred.promise });
  expect(names.read()).toMatchObject({ source: 'system', version: 0, revisions: [] });
  deferred.resolve('Async Computer Name');
  await names.ready;
  expect(names.read()).toEqual({ name: 'Async Computer Name', source: 'system', version: 0, revisions: [] });

  const broken = ((_file: string, _args: string[], _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    callback(Error('no scutil'), '', '');
  }) as unknown as typeof import('node:child_process').execFile;
  expect(await systemDeviceName('darwin', broken, () => 'studio.local')).toBe('studio');
  expect(await systemDeviceName('linux', broken, () => 'build-box')).toBe('build-box');
});
