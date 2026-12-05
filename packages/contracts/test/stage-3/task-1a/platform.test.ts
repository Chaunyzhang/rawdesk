import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, expectTypeOf, it } from 'vitest';
import { canonicalJson, macOSLayout, platformLayout } from '@rawdesk/contracts/base';
import { getValidator as base } from '@rawdesk/contracts/base/validate';
import { getValidator as update } from '@rawdesk/contracts/update/validate';
import type { NativeInstallPort } from '@rawdesk/contracts/update';

it('resolves the original Mac layout and instance-scoped Windows and Linux launchers and endpoints', () => {
  const mac = platformLayout('darwin');
  expect(mac.instanceRoot('/user', 'dev')).toBe(macOSLayout.instanceRoot('/user', 'dev'));
  expect(mac.companyDatabase('name / one')).toBe(macOSLayout.companyDatabase('name / one'));
  expect(mac.localEndpoint('501', 'digest', 'launch-1')).toBe('/tmp/rd-501-digest/e-launch-1.sock');
  const linux = platformLayout('linux');
  expect(linux.instanceRoot('/user', 'dev', '')).toBe('/user/.local/share/rawdesk/instances/dev');
  expect(linux.instanceRoot('/user', 'dev', '/data')).toBe('/data/rawdesk/instances/dev');
  expect(linux.instanceFiles.launcher).toBe('bin/rawdesk-launcher');
  expect(linux.serviceManager).toBe('systemdUser');
  const windows = platformLayout('win32');
  expect(windows.serviceManager).toBe('windowsLogonTask');
  expect(windows.instanceRoot('C:\\Users\\test', 'dev', '')).toBe('C:\\Users\\test\\AppData\\Local\\RawDesk\\instances\\dev');
  type SelectInput = Parameters<NativeInstallPort['selectVersion']>[0];
  expectTypeOf<{ target: { platform: 'win32'; arch: 'x64' }; instanceRoot: string; versionDirectory: string }>().toExtend<SelectInput>();
  expectTypeOf<{ target: { platform: 'win32'; arch: 'x64' }; versionDirectory: string }>().not.toExtend<SelectInput>();
  expect(windows.instanceRoot('C:/Users/test', 'dev', 'D:/Local')).toBe('D:/Local\\RawDesk\\instances\\dev');
  expect(windows.companyDatabase('C:\\instance', 'a/b')).toBe('C:\\instance\\companies\\company-a%2Fb\\company.sqlite');
  expect(windows.instanceFiles.launcher).toBe('bin\\rawdesk-launcher.exe');
  expect(windows.localEndpoint('S-1-5-21', 'one', 'supervisor')).toBe('\\\\.\\pipe\\rawdesk-S-1-5-21-one-s');
  expect(windows.localEndpoint('S-1-5-21', 'two', 'supervisor')).not.toBe(windows.localEndpoint('S-1-5-21', 'one', 'supervisor'));
  const config = base('#/definitions/InstanceConfiguration');
  for (const mode of ['company', 'executor']) {
    expect(config({ address: { deviceId: 'host', instanceId: 'prod' }, kind: 'production', mode })).toBe(true);
    expect(config({ address: { deviceId: 'host', instanceId: 'local-test' }, kind: 'test', mode })).toBe(true);
    expect(config({ address: { deviceId: 'host', instanceId: 'prod' }, kind: 'test', mode })).toBe(false);
  }
});

it('retains the signed Mac bytes and requires the named digest and executable paths on both new targets', () => {
  const { build } = JSON.parse(readFileSync(new URL('../../../../../fixtures/upgrades/manifest-signatures.json', import.meta.url), 'utf8'));
  const legacy = update('#/definitions/SignedBuild');
  const portable = update('#/definitions/SignedPlatformBuild');
  expect(legacy(build)).toBe(true);
  expect(portable(build)).toBe(true);
  const namedMac = { ...build, manifest: { ...build.manifest, artifactDigestFormat: 'darwin-v1' } };
  expect(legacy(namedMac)).toBe(false);
  expect(portable(namedMac)).toBe(true);
  expect(createHash('sha256').update(canonicalJson(build.manifest)).digest('hex')).toBe(build.proof.manifestDigest);
  for (const platform of ['win32', 'linux']) {
    const manifest = { ...build.manifest, platform, artifactDigestFormat: 'portable-v2', executablePaths: ['bin/工具'] };
    expect(portable({ ...build, manifest })).toBe(true);
    expect(legacy({ ...build, manifest })).toBe(false);
    expect(portable({ ...build, manifest: { ...build.manifest, platform } })).toBe(false);
    expect(portable({ ...build, manifest: { ...build.manifest, platform, artifactDigestFormat: 'portable-v2' } })).toBe(false);
    expect(portable({ ...build, manifest: { ...manifest, executablePaths: ['../escape'] } })).toBe(false);
  }
});
