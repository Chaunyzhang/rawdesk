import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import type { DeviceObservation, PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { expect, it } from 'vitest';
import { startPairing } from '../../../src/pairing.js';
import { identity, trust } from './lan-fixture.js';

it('publishes memory, occupied sessions, reserved bytes, queue and observed login on the same paired generation', async () => {
  const a = identity(), b = identity();
  const company = { deviceId: 'one', instanceId: 'host', companyId: 'studio' };
  const address = { deviceId: company.deviceId, instanceId: company.instanceId };
  const owner: PeerIdentity = { mode: 'company', address, companyId: company.companyId, fingerprint: a.fingerprint };
  const peer: PeerIdentity = { mode: 'executor', address: { deviceId: 'two', instanceId: 'worker' },
    allowedCompanies: [company], fingerprint: b.fingerprint };
  const sample = { availableMemoryBytes: 8192, activeSessions: 1, reservedBytes: 512, queuedLaunchIds: ['waiting'],
    logins: [{ driverId: 'codex', state: 'unknown', observedAtMs: 1, reason: 'noEvidence' }] };
  let samples = 0;
  const handlers = { operations: { 'pairing.probe': { kind: 'query' as const, version: 1 } },
    async *deliver() { samples++; yield sample; } };
  const remote = createLanNode(peer,b,trust(owner,handlers));
  const ports = trust(peer,handlers);
  const root = await mkdtemp(join(tmpdir(),'rd-probe-'));
  let service: Awaited<ReturnType<typeof startPairing>> | undefined;
  try {
    await mkdir(join(root,'host'));
    let client!: ReturnType<typeof createLanNode>;
    service = await startPairing({ instanceRoot: join(root,'host'), instanceId: address.instanceId },
      { address, mode: 'company', kind: 'test' }, {
        identity: { open: () => a }, settings: { host: '127.0.0.1', port: 0, loopback: true, companyId: 'studio' },
        bindListener: async node => { client = node; return 0; },
        dial() { const [left,right] = duplexPair(); remote.acceptStream(right); return left; }
      });
    service.bind(async (_id, request) => {
      const p = request as Record<string, any>;
      switch (p.action) {
        case 'read': return ports.read(peer.address);
        case 'require': return ports.require(p.subject,p.company,p.binding);
        case 'reconnect': return ports.reconnect(p.subject,p.company);
        case 'snapshot': return { peers: [await ports.read(peer.address)], watermark: 1 };
        case 'changed': return;
        default: throw Error('Unexpected trust action');
      }
    }, () => [company.companyId]);
    await client.connect('wss://127.0.0.1',peer);
    const base = { target: company, protocolMajor: 1, commandId: randomUUID() };
    const probe = service.local('query', { ...base, method: 'pairing.probe', params: { peer } }, address, new AbortController().signal);
    try { await probe.next(); } finally { await probe.return(undefined); }
    const snapshot = await service.engine({ ...base, method: 'devices.status', params: { peer: peer.address } }) as { devices: DeviceObservation[] };
    expect(snapshot.devices[0]).toMatchObject({ ...sample, state: 'online', connectionGeneration: 2 });
    expect(snapshot.devices[0]).not.toHaveProperty('commandVersions');

    const originalProbe = client.probe.bind(client);
    client.probe = async (...args) => {
      const binding = await originalProbe(...args);
      await client.connect('wss://127.0.0.1', peer);
      return binding;
    };
    const stale = service.local('query', { ...base, commandId: randomUUID(), method: 'pairing.probe', params: { peer } },
      address, new AbortController().signal);
    try {
      await expect.soft(stale.next()).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
      expect(samples).toBe(1);
    } finally { await stale.return(undefined); }
  } finally {
    await service?.close(); await remote.close(); await rm(root, { recursive: true, force: true });
  }
});
