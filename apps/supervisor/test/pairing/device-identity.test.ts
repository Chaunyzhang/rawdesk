import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InstanceConfiguration } from '@rawdesk/contracts/base';
import * as localTransport from '@rawdesk/device-transport/local';
import * as nativeOwnerService from '@rawdesk/system-integrations/native-owner/service';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installLocalIdentity, runWithTestSupervisorEnv, startSupervisor } from '../../src/start.js';

const realBindDeviceIdentity = nativeOwnerService.bindDeviceIdentity;
const device = vi.fn();
const unexpectedControl = () => { throw new Error('Transport asked for owner control'); };

beforeEach(() => {
  device.mockReset();
  vi.spyOn(nativeOwnerService, 'bindDeviceIdentity').mockImplementation((instance: InstanceConfiguration, root: string) =>
    realBindDeviceIdentity(instance, root, { device, enroll: unexpectedControl, confirm: unexpectedControl }));
  // The local named pipe is an OS boundary. Production pairing still builds its real TLS node.
  vi.spyOn(localTransport, 'listenLocal').mockImplementation(async () => ({ close: async () => {} }) as never);
});

afterEach(() => { vi.restoreAllMocks(); });

it('registers the platform device key with the real pairing transport for two independent roots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-2t-identity-'));
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const guards: Awaited<ReturnType<typeof startSupervisor>>[] = [];
  const unexpected = async () => { throw new Error('Unexpected operation'); };
  const runtime = Promise.resolve({ handle: unexpected, status: unexpected, restartDesktop: unexpected });
  const fingerprints = new Set<string>();
  try {
    await runWithTestSupervisorEnv({ RAWDESK_NOFILE: '65536', RAWDESK_HANDLE_CAPACITY: '65536' }, async () => {
    for (const [platform, mode] of [['win32', 'world'], ['linux', 'executor']] as const) {
      const endpoint = { instanceId: 'prod', instanceRoot: join(root, platform, 'instances', 'prod') };
      const address = installLocalIdentity(endpoint);
      const config = { kind: 'production', mode, address } as const;
      await writeFile(join(endpoint.instanceRoot, 'instance-config.json'), JSON.stringify(config));
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const fingerprint = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
      const canonicalRoot = await realpath(endpoint.instanceRoot);
      device.mockImplementationOnce((location, provision) => {
        expect(location).toEqual({ instance: config, root: canonicalRoot });
        expect(provision).toBe(false);
        return privateKey.export({ type: 'pkcs8', format: 'der' });
      });
      Object.defineProperty(process, 'platform', { value: platform });
      const guard = await startSupervisor(endpoint, root, runtime, 'fixture', undefined, {
        settings: { host: '127.0.0.1', port: 0, worldId: 'studio' },
        bindListener: async () => 49158,
      });
      guards.push(guard);
      const frames = guard.pairing.local('query', { method: 'pairing.info', target: address, params: {}, protocolMajor: 1,
        commandId: randomUUID() }, address, new AbortController().signal);
      const { value } = await frames.next();
      await frames.return(undefined);
      expect(value).toMatchObject({ self: { address, mode, fingerprint }, port: 49158 });
      fingerprints.add(fingerprint);
    }
    expect(device).toHaveBeenCalledTimes(2);
    expect(fingerprints.size).toBe(2);
    });
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
    try { await Promise.all(guards.map(guard => guard.close())); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
});
