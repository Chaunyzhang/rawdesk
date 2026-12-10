import { afterEach, expect, it, vi } from 'vitest';
import * as probeProcess from '../../src/probe-process.js';
import { vendorHosts } from '../../src/vendor-hosts.js';

afterEach(() => vi.restoreAllMocks());

it('uses the selected driver declaration for a new driver and honors an explicit opt-out', async () => {
  const local = { deviceId: 'device', instanceId: 'prod' };
  vi.spyOn(probeProcess, 'runExecFile').mockImplementation((async (_program: string, args: readonly string[] | null | undefined) => {
    const [file, command, driver] = args ?? [];
    expect([file, command]).toEqual(['/fixture/bin/driver-host.js', '--session-version']);
    return { stdout: JSON.stringify({ sharedHost: driver === 'fixture', coldStartSerialization: true }), stderr: '' };
  }) as never);
  const allocate = vendorHosts('/fixture/instances/prod', local);
  const open = (driverId: string) => allocate({ account: { registration: { driverId, execution: local } },
    configDir: '/config' } as never, '/fixture', {} as never, {} as never, () => false);
  await expect(open('fixture')).rejects.toThrow(/shared.*root/i);
  await expect(open('agy')).resolves.toBeUndefined();
});
