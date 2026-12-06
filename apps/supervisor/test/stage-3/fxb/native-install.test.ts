import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ServiceInstallInput } from '@rawdesk/contracts/update';
import { registerService } from '../../../src/runtime/native-install.js';
import { withRoot } from '../task-6/fixture.js';

const { issue, whoami } = vi.hoisted(() => ({ issue: vi.fn(), whoami: vi.fn() }));
vi.mock('@rawdesk/system-integrations/native-owner/service', async original => ({
  ...await original<typeof import('@rawdesk/system-integrations/native-owner/service')>(), installedDeviceIdentity: issue,
}));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: whoami }),
}));

it('binds the Windows device identity to the verified version before registering its logon task', async () => {
  await withRoot(async root => {
    const instanceRoot = join(root, 'instances/prod'), version = join(instanceRoot, 'versions/verified');
    const instance = { kind: 'production', mode: 'executor', address: { deviceId: 'second-device', instanceId: 'prod' } } as const;
    const target = { platform: 'win32' as const, arch: process.arch as 'x64' | 'arm64' };
    const input: ServiceInstallInput = { instance, instanceRoot, target, systemUserId: 'S-1-5-21-123',
      launcherPath: join(version, 'bin/rawdesk-launcher.exe'), serviceTemplatePath: join(version, 'service/logon-task.xml') };
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    await mkdir(instanceRoot, { recursive: true });
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      vi.stubEnv('SystemRoot', join(root, 'windows'));
      whoami.mockResolvedValue({ stdout: '"local-user","S-1-5-21-123"\r\n' });
      issue.mockImplementation(() => { throw new Error('OWNER_KEY_LOCKED'); });
      await expect(registerService(input)).rejects.toThrow('OWNER_KEY_LOCKED');
      expect(whoami).toHaveBeenCalledTimes(1);
      expect(whoami.mock.calls[0]?.[0]).toBe(join(root, 'windows/System32/whoami.exe'));
      expect(issue).toHaveBeenCalledWith(instance, instanceRoot, version);
      expect(JSON.parse(await readFile(join(instanceRoot, 'local-identity.json'), 'utf8')).instance).toEqual(instance.address);
      expect(existsSync(join(instanceRoot, 'logon-task.xml'))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
      vi.unstubAllEnvs();
    }
  });
});
