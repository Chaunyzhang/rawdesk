import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { duplexPair } from 'node:stream';
import { Socket } from 'node:net';
import { once } from 'node:events';
import { deviceDispatch } from '../../../src/pairing-dispatch.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { platformLayout } from '@rawdesk/contracts/base';
import { installLocalIdentity } from '../../../src/start.js';
import { instanceConfiguration, runInstanceMode, startPairing } from '../../../src/pairing.js';

it('assembles an executor from an empty root, serves reads and audits denied owner commands without starting an engine', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rd-mode-'));
  try {
    const endpoint = { instanceId: 'dev-b', instanceRoot: join(home, 'instances', 'dev-b') };
    const address = installLocalIdentity(endpoint);
    expect(instanceConfiguration(endpoint, address).mode).toBe('company');
    const config = { address, mode: 'executor', kind: 'test' } as const;
    writeFileSync(join(endpoint.instanceRoot, 'instance-config.json'), JSON.stringify(config));
    const { privateKey: key, publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const publicKey = pub.export({ type: 'spki', format: 'der' });
    const bind = vi.fn(async () => 0), launchCompany = vi.fn(async () => { });
    const service = await startPairing(endpoint, instanceConfiguration(endpoint, address), {
      settings: { host: '127.0.0.1', port: 0, loopback: true, allowedCompanies: [] }, bindListener: bind,
      identity: { open: () => ({ key, publicKey, fingerprint: spkiFingerprint(publicKey) }) }
    });
    try {
      const signal = new AbortController().signal;
      const run = (method: string, kind = 'query', params = {}, target: typeof address & { companyId?: string } = address) => service.local(kind,
        { protocolMajor: 1, method, commandId: randomUUID(), target, params }, address, signal).next();
      await runInstanceMode(config, launchCompany, async () => {
        expect((await run('devices.status')).value).toMatchObject({ devices: [], position: { target: address, watermark: 0 } });
        await expect(run('devices.pair', 'command')).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
        expect((await run('devices.status')).value).toMatchObject({ position: { watermark: 1 } });
      });
      for (const method of ['devices.status', 'devices.capabilities']) {
        await expect(run(method, 'query', {}, { ...address, companyId: 'ghost' }))
          .rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
      }
      for (const method of ['pairing.exchange', 'pairing.connect', 'pairing.probe', 'pairing.watchStatus']) {
        await expect(run(method)).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      const { self } = (await run('pairing.info')).value as { self: unknown };
      await expect(run('pairing.exchange', 'query', { address: 'wss://127.0.0.1', peer: self, generation: 1 }))
        .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      await expect(run('pairing.candidate', 'query', { address: 'broken-url' }))
        .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      expect(launchCompany).not.toHaveBeenCalled(); expect(bind).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(join(endpoint.instanceRoot, 'device-trust.jsonl'), 'utf8')).entry.audit.result).toBe('denied');
      expect(existsSync(platformLayout().companyDatabase(endpoint.instanceRoot, 'studio'))).toBe(false);
      expect(existsSync(join(endpoint.instanceRoot, 'companies'))).toBe(false);
    } finally { await service.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it('closing an engine dispatch cancels its pending attachVm TLS handshake', async () => {
  const address = { deviceId: 'host', instanceId: 'company' }, companyId = 'studio';
  const { privateKey: key, publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pub.export({ type: 'spki', format: 'der' });
  const [local, remote] = duplexPair(), started = Promise.withResolvers<void>();
  const service = await startPairing({ instanceId: 'company', instanceRoot: 'unused' }, { address, kind: 'test', mode: 'company' }, {
    settings: { host: '127.0.0.1', port: 0, loopback: true, companyId },
    identity: { open: () => ({ key, publicKey, fingerprint: spkiFingerprint(publicKey) }) },
    bindListener: async () => 0, dial: () => { started.resolve(); return local; }
  });
  const caller = new Socket();
  try {
    const dispatch = deviceDispatch(service, new Map(), new Map(), vi.fn(), () => ({ engineLaunchId: 'current' }));
    const wire = { protocolMajor: 1, method: 'devices.attachVm', commandId: randomUUID(), target: { ...address, companyId },
      params: { address: 'wss://127.0.0.1' } };
    const response = vi.spyOn(caller, 'end'), closed = once(local, 'close');
    const done = dispatch({ wire }, caller, 'current');
    await started.promise;
    caller.destroy();
    await done;
    await closed;
    expect(response).not.toHaveBeenCalled();
  } finally { caller.destroy(); local.destroy(); remote.destroy(); await service.close(); }
});
