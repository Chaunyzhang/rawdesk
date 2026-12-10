import { afterEach, expect, it, vi } from 'vitest';
import { driverDeclaration } from '../../src/driver-declaration.js';
import * as hostPlatform from '../../src/host-platform.js';
import * as probeProcess from '../../src/probe-process.js';

afterEach(() => vi.restoreAllMocks());

it('queries the installed driver with the host system environment in a hidden window', async () => {
  const launch = vi.spyOn(probeProcess, 'runExecFile').mockResolvedValue({ stdout: '{"sharedHost":true}', stderr: '' });
  const envFn = hostPlatform.hostSystemEnvironment;
  vi.spyOn(hostPlatform, 'hostSystemEnvironment').mockImplementation(() => envFn('win32', { SystemRoot: 'fixture-windows', unrelated: 'omit' }));
  expect(await driverDeclaration('build', 'fixture')).toEqual({ sharedHost: true });
  const options = launch.mock.calls[0]?.[2];
  expect(options).toMatchObject({ windowsHide: true });
  expect(options?.env).toEqual({ SystemRoot: 'fixture-windows' });
});
