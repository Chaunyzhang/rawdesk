import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { driverDeclaration } from '../../../src/driver-declaration.js';

const { launch } = vi.hoisted(() => ({
  launch: vi.fn(async (_file: string, _args: string[], _options: { windowsHide?: boolean; env?: Record<string, string> }) => ({ stdout: '{"sharedHost":true}' })),
}));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: launch }) };
});
vi.mock('../../../src/host-platform.js', async original => {
  const actual = await original<typeof import('../../../src/host-platform.js')>();
  return { ...actual, hostSystemEnvironment: () => actual.hostSystemEnvironment('win32', { SystemRoot: 'fixture-windows', unrelated: 'omit' }) };
});

it('queries the installed driver with the host system environment in a hidden window', async () => {
  expect(await driverDeclaration('build', 'fixture')).toEqual({ sharedHost: true });
  expect(launch).toHaveBeenCalledOnce();
  const options = launch.mock.calls[0]?.[2];
  expect(options).toMatchObject({ windowsHide: true });
  expect(options?.env).toEqual({ SystemRoot: 'fixture-windows' });
});
