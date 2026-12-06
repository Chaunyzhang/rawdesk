import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { InstanceConfiguration } from '@rawdesk/contracts/base';
import { installLocalIdentity, startSupervisor } from '../../../src/start.js';

const device = vi.hoisted(() => vi.fn());
vi.mock('@rawdesk/system-integrations/native-owner/service', async original => {
  const impl = await original<typeof import('@rawdesk/system-integrations/native-owner/service')>();
  return { ...impl, bindDeviceIdentity: (instance: InstanceConfiguration, root: string) =>
    impl.bindDeviceIdentity(instance, root, { device }) };
});
vi.mock('@rawdesk/device-transport/local', async original => ({
  ...await original<typeof import('@rawdesk/device-transport/local')>(), listenLocal: async () => ({ close: async () => {} }),
}));

it.runIf(process.platform === 'darwin')('publishes the same production Mac TLS fingerprint across two supervisor starts', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fxb-pair-')));
  let guard: Awaited<ReturnType<typeof startSupervisor>> | undefined;
  try {
    vi.stubEnv('RAWDESK_NOFILE', '65536');
    vi.stubEnv('RAWDESK_SUPERVISOR_LOCK_FD', undefined);
    vi.stubEnv('RAWDESK_INSTANCE_MODE', undefined);
    await mkdir(join(dir, 'instances'));
    const endpoint = { instanceId: 'prod', instanceRoot: join(dir, 'instances/prod') };
    const address = installLocalIdentity(endpoint);
    const config = { address, mode: 'company', kind: 'production' };
    await writeFile(join(endpoint.instanceRoot, 'instance-config.json'), JSON.stringify(config));
    await writeFile(join(endpoint.instanceRoot, 'pairing.json'), JSON.stringify({ host: '127.0.0.1', port: 0, companyId: 'studio' }));
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const fingerprint = createHash('sha256').update(pair.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
    device.mockImplementation(({ instance, root }) => {
      expect([instance, root]).toEqual([config, endpoint.instanceRoot]);
      return pair.privateKey.export({ type: 'pkcs8', format: 'der' });
    });
    const unexpected = async () => { throw new Error('Unexpected runtime operation'); };
    const runtime = Promise.resolve({ handle: unexpected, status: unexpected, restartDesktop: unexpected });
    for (let start = 0; start < 2; start++) {
      guard = await startSupervisor(endpoint, dir, runtime, 'local', undefined, { bindListener: async () => 43001 });
      expect(device.mock.calls.at(-1)?.[1]).toBe(false);
      const frames = guard.pairing.local('query', { method: 'pairing.info', protocolMajor: 1, commandId: 'info',
        target: address, params: {} }, address, new AbortController().signal);
      expect((await frames.next()).value).toMatchObject({ self: { address, fingerprint } });
      await frames.return(undefined);
      await guard.close();
      guard = undefined;
    }
  } finally {
    try { await guard?.close(); }
    finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  }
});
