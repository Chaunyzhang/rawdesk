import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InstanceConfiguration } from '@rawdesk/contracts/base';
import * as localTransport from '@rawdesk/device-transport/local';
import * as nativeOwnerService from '@rawdesk/system-integrations/native-owner/service';
import { installLocalIdentity, runWithTestSupervisorEnv, startSupervisor } from '../../src/start.js';

const realBindDeviceIdentity = nativeOwnerService.bindDeviceIdentity;
const device = vi.fn();

beforeEach(() => {
  device.mockReset();
  vi.spyOn(nativeOwnerService, 'bindDeviceIdentity').mockImplementation((instance: InstanceConfiguration, root: string) =>
    realBindDeviceIdentity(instance, root, { device }));
  vi.spyOn(localTransport, 'listenLocal').mockImplementation(async () => ({ close: async () => {} }) as never);
});

afterEach(() => { vi.restoreAllMocks(); });

it.runIf(process.platform === 'darwin')('publishes the device key SPKI SHA-256 fingerprint in pairing.info', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fxb-pair-')));
  let guard: Awaited<ReturnType<typeof startSupervisor>> | undefined;
  try {
    await runWithTestSupervisorEnv({
      RAWDESK_NOFILE: '65536',
      RAWDESK_SUPERVISOR_LOCK_FD: undefined,
      RAWDESK_INSTANCE_MODE: undefined,
    }, async () => {
      await mkdir(join(dir, 'instances'));
      const endpoint = { instanceId: 'prod', instanceRoot: join(dir, 'instances/prod') };
      const address = installLocalIdentity(endpoint);
      const config = { address, mode: 'world', kind: 'production' };
      await writeFile(join(endpoint.instanceRoot, 'instance-config.json'), JSON.stringify(config));
      await writeFile(join(endpoint.instanceRoot, 'pairing.json'), JSON.stringify({ host: '127.0.0.1', port: 0, worldId: 'studio' }));
      const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const fingerprint = createHash('sha256').update(pair.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
      device.mockImplementation(({ instance, root }) => {
        expect([instance, root]).toEqual([config, endpoint.instanceRoot]);
        return pair.privateKey.export({ type: 'pkcs8', format: 'der' });
      });
      const unexpected = async () => { throw new Error('Unexpected runtime operation'); };
      const runtime = Promise.resolve({ handle: unexpected, status: unexpected, restartDesktop: unexpected });
      guard = await startSupervisor(endpoint, dir, runtime, 'local', undefined, { bindListener: async () => 43001 });
      const frames = guard.pairing.local('query', { method: 'pairing.info', protocolMajor: 1, commandId: 'info',
        target: address, params: {} }, address, new AbortController().signal);
      expect((await frames.next()).value).toMatchObject({ self: { address, fingerprint } });
      await frames.return(undefined);
      await guard.close();
      guard = undefined;
    });
  } finally {
    try { await guard?.close(); }
    finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
