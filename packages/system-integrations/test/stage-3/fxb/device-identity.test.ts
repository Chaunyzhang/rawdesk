import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { constants, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { InstanceConfiguration } from '@rawdesk/contracts/base';
import { bindDeviceIdentity, installedDeviceIdentity } from '../../../src/native-owner/device-identity.js';
import * as helper from '../../../src/native-owner/helper.js';

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, openSync: vi.fn(fs.openSync) };
});
vi.mock('../../../src/native-owner/helper.js', async original => ({
  ...await original<typeof helper>(), loadNativeOwnerAddon: vi.fn(), systemKeys: vi.fn(),
}));

const instance: InstanceConfiguration = { address: { deviceId: 'machine', instanceId: 'prod' }, kind: 'production', mode: 'company' };
const generate = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' });

it.each(['darwin', 'win32', 'linux'] as const)('%s provisions once and reopens the same TLS identity', platform => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fxb-device-')));
  const root = join(dir, 'prod');
  mkdirSync(root);
  const host = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let stored: Buffer | undefined;
  const provision = vi.fn((candidate?: Buffer) => {
    if (!stored && candidate) stored = Buffer.from(candidate);
    if (!stored) throw new Error('OWNER_KEY_UNAVAILABLE');
    return Buffer.from(stored);
  });
  const device = vi.fn(({ root: path, instance: config }, issue: boolean) => {
    expect([path, config]).toEqual([root, instance]);
    return provision(issue ? generate() : undefined);
  });
  vi.mocked(helper.systemKeys).mockReturnValue({ device, enroll: vi.fn(), confirm: vi.fn() });
  let holderFingerprintRegistered = false;
  vi.mocked(helper.loadNativeOwnerAddon).mockReturnValue({ device(path: string, id: string, address: string) {
    expect([path, id, address]).toEqual([root, 'prod', 'machine']);
    const bytes = provision(holderFingerprintRegistered ? undefined : generate());
    holderFingerprintRegistered = true;
    return bytes;
  } });
  try {
    Object.defineProperty(process, 'platform', { value: platform });
    vi.mocked(openSync).mockClear();
    const pairing = bindDeviceIdentity(instance, root);
    expect(provision).not.toHaveBeenCalled();
    if (platform !== 'darwin') {
      expect(() => pairing.open()).toThrow('OWNER_KEY_UNAVAILABLE');
      installedDeviceIdentity(instance, root, dir);
      expect(helper.systemKeys).toHaveBeenCalledWith(join(dir, 'bin/rawdesk_owner.node'));
    }
    const first = pairing.open();
    expect(vi.mocked(openSync).mock.calls.some(([file]) => file === root)).toBe(platform !== 'win32' && !!constants.O_DIRECTORY);
    const publicKey = createPublicKey({ key: first.publicKey, format: 'der', type: 'spki' });
    const challenge = Buffer.from('pairing proof');
    expect(verify('sha256', challenge, publicKey, sign('sha256', challenge, first.key))).toBe(true);
    const pin = join(root, 'device-key.sha256');
    expect(readFileSync(pin, 'utf8')).toBe(first.fingerprint);
    expect(bindDeviceIdentity(instance, root).open().fingerprint).toBe(first.fingerprint);
    if (platform !== 'darwin') installedDeviceIdentity(instance, root, dir);
    expect(provision.mock.calls.filter(([candidate]) => candidate !== undefined)).toHaveLength(1);

    for (const damaged of [Buffer.from('invalid key'), generate(), undefined]) {
      stored = damaged;
      const open = platform === 'darwin' ? () => pairing.open() : () => installedDeviceIdentity(instance, root, dir);
      expect(open).toThrow('OWNER_KEY_UNAVAILABLE');
      expect(provision.mock.calls.at(-1)).toEqual([undefined]);
      expect(stored).toBe(damaged);
      expect(readFileSync(pin, 'utf8')).toBe(first.fingerprint);
    }
    writeFileSync(pin, '');
    const prior = provision.mock.calls.length;
    expect(() => pairing.open()).toThrow('OWNER_KEY_UNAVAILABLE');
    expect(provision).toHaveBeenCalledTimes(prior);
    installedDeviceIdentity({ ...instance, kind: 'test' }, root, dir);
    expect(provision).toHaveBeenCalledTimes(prior);
  } finally {
    Object.defineProperty(process, 'platform', host);
    rmSync(dir, { recursive: true, force: true });
  }
});
