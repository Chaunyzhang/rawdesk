import { expect, it, vi } from 'vitest';
import { driverDeclaration } from '../../../src/driver-declaration.js';
import { vendorHosts } from '../../../src/vendor-hosts.js';

const declaration = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => {
  const { promisify } = await import('node:util');
  return { ...await original<typeof import('node:child_process')>(),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: declaration }) };
});

it('uses the selected driver declaration for a new driver and honors an explicit opt-out', async () => {
  const local = { deviceId: 'device', instanceId: 'prod' };
  declaration.mockImplementation(async (_program, [file, command, driver]) => {
    expect([file, command]).toEqual(['/fixture/bin/driver-host.js', '--session-version']);
    return { stdout: JSON.stringify({ sharedHost: driver === 'fixture', coldStartSerialization: true }) };
  });
  const allocate = vendorHosts('/fixture/instances/prod', local);
  const open = (driverId: string) => allocate({ account: { registration: { driverId, execution: local } },
    configDir: '/config' } as never, '/fixture', {} as never, {} as never, () => false);
  await expect(open('fixture')).rejects.toThrow(/shared.*root/i);
  await expect(open('agy')).resolves.toBeUndefined();
});

it('keeps the prior native resource policy and uses only the retained SDK host’s recovery protocol', async () => {
  declaration.mockImplementation(async (_program, [file, command, driver]) => {
    expect(command).toBe('--session-version');
    if (file.startsWith('/retained/')) return { stdout: JSON.stringify({ actualDriverVersion: '1',
      ...(file.startsWith('/retained/recoverable/') && { sharedSessionRecovery: true }) }) };
    expect(file).toMatch(/driver-host\/target\/src\/main.js$/);
    return { stdout: JSON.stringify({ sharedHost: true, legacySharedHost: driver === 'native', coldStartSerialization: driver === 'native',
      singleDeviceSubscription: driver === 'native', ...(driver === 'sdk' && { sdkVersion: '2', sharedEngineContinuation: true }) }) };
  });
  await expect(driverDeclaration('/retained/old', 'native')).resolves.toMatchObject({
    sharedHost: true, coldStartSerialization: true, singleDeviceSubscription: true });
  await expect(driverDeclaration('/retained/old', 'sdk')).resolves.toMatchObject({ sharedHost: false, sharedEngineContinuation: false });
  await expect(driverDeclaration('/retained/recoverable', 'sdk')).resolves.toMatchObject({ sharedHost: true, sharedEngineContinuation: false });
});
