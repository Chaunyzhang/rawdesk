import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
      const run = (method: string, kind = 'query') => service.local(kind,
        { protocolMajor: 1, method, commandId: randomUUID(), target: address, params: {} }, address, signal).next();
      await runInstanceMode(config, launchCompany, async () => {
        expect((await run('devices.status')).value).toMatchObject({ devices: [], position: { target: address, watermark: 0 } });
        await expect(run('devices.pair', 'command')).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
        expect((await run('devices.status')).value).toMatchObject({ position: { watermark: 1 } });
      });
      expect(launchCompany).not.toHaveBeenCalled(); expect(bind).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(join(endpoint.instanceRoot, 'device-trust.jsonl'), 'utf8')).entry.audit.result).toBe('denied');
      expect(existsSync(platformLayout().companyDatabase(endpoint.instanceRoot, 'studio'))).toBe(false);
      expect(existsSync(join(endpoint.instanceRoot, 'companies'))).toBe(false);
    } finally { await service.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
