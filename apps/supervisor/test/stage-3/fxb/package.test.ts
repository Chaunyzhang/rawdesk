import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { BuildManifest, FirstInstallInput, NativeInstallPort } from '@rawdesk/contracts/update';
import { artifactDigest } from '../../../src/runtime/artifact-digest.js';
import { enrollBuildKey, firstInstallerFor } from '../../../src/runtime/first-install.js';
import { withRoot } from '../task-6/fixture.js';

const addon = 'bin/rawdesk_owner.node';
// Only the fields the packer reads. No target executable runs on the build host.
function header(platform: 'win32' | 'linux', arch: 'x64' | 'arm64') {
  const file = Buffer.alloc(256);
  if (platform === 'win32') {
    file.write('MZ'); file.writeUInt32LE(64, 60); file.write('PE\0\0', 64);
    file.writeUInt16LE(arch === 'x64' ? 0x8664 : 0xaa64, 68);
    file.writeUInt16LE(0x2000, 86); file.writeUInt16LE(0x20b, 88);
  } else {
    file.writeUInt32BE(0x7f454c46); file[4] = 2; file[5] = 1;
    file.writeUInt16LE(3, 16); file.writeUInt16LE(arch === 'x64' ? 62 : 183, 18);
  }
  file.write('napi_register_module_v1', 128);
  return file;
}

it.each(['win32', 'linux'] as const)('places the %s target addon in the signed inventory and installed resolver path', async platform => {
  const { stageOwnerAddon } = await import(new URL('../../../../../scripts/package-target.mjs', import.meta.url).href);
  const { nativeOwnerAddonPath } = await import(new URL(
    '../../../../../packages/system-integrations/target/src/native-owner/helper.js', import.meta.url).href);
  await withRoot(async root => {
    const target = { platform, arch: 'x64' };
    const input = join(root, 'build.node'), version = join(root, 'version');
    await mkdir(version);
    for (const wrong of [header(platform, 'arm64'), header(platform === 'linux' ? 'win32' : 'linux', 'x64'), Buffer.alloc(0)]) {
      await writeFile(input, wrong);
      expect(() => stageOwnerAddon(target, input, version)).toThrow('Invalid rawdesk_owner.node');
    }
    const source = header(platform, 'x64');
    await writeFile(input, source);
    stageOwnerAddon(target, input, version);
    const pkg = platform === 'win32' ? 'node_modules/@rawdesk' : 'packages';
    const module = pathToFileURL(join(version, pkg, 'system-integrations/target/src/native-owner/helper.js'));
    const installed = nativeOwnerAddonPath(module.href);
    expect(installed).toBe(join(version, addon));
    expect(await readFile(installed)).toEqual(source);
    const format = { artifactDigestFormat: 'portable-v2' as const, executablePaths: [addon] };
    const signed = await artifactDigest(version, format);
    source[255] = 1;
    await writeFile(installed, source);
    expect(await artifactDigest(version, format)).not.toBe(signed);
  });
});

it('requires the signed addon before selecting a native production installation', async () => {
  const { stageOwnerAddon } = await import(new URL('../../../../../scripts/package-target.mjs', import.meta.url).href);
  await withRoot(async root => {
    const target = { platform: 'win32', arch: 'x64' } as const;
    const instanceRoot = join(root, 'instances/prod'), payloadDirectory = join(root, 'payload');
    const launcher = 'bin/rawdesk-launcher.exe';
    await mkdir(join(payloadDirectory, 'bin'), { recursive: true });
    await mkdir(join(payloadDirectory, 'service'));
    await writeFile(join(payloadDirectory, launcher), 'launcher');
    await writeFile(join(payloadDirectory, 'service/logon-task.xml'), 'service');
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const { x, y } = publicKey.export({ format: 'jwk' });
    const point = Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const confirmedKeyFingerprint = 'sha256:' + hash(point);
    const buildPublicKeyPath = await enrollBuildKey(instanceRoot, point, confirmedKeyFingerprint);
    async function input(executablePaths: string[]): Promise<FirstInstallInput> {
      const format = { artifactDigestFormat: 'portable-v2' as const, executablePaths };
      const manifest: BuildManifest = { ...target, ...format, engineVersion: 1, sourceRepository: 'rawdesk/proof',
        sourceCommit: '1'.repeat(40), sourceTree: '2'.repeat(40),
        build: { buildId: 'verified-owner', artifactDigest: await artifactDigest(payloadDirectory, format) } };
      const bytes = Buffer.from(canonicalJson(manifest));
      const signed = { manifest, proof: { publicKeyRef: confirmedKeyFingerprint, manifestDigest: hash(bytes),
        signature: sign('sha256', bytes, privateKey).toString('base64') } };
      await writeFile(join(payloadDirectory, 'build-manifest.json'), JSON.stringify(signed));
      return { target, signed, instanceRoot, payloadDirectory, buildPublicKeyPath, confirmedKeyFingerprint,
        systemUserId: 'S-1-5-21-123', instance: { address: { instanceId: 'prod', deviceId: 'fixture' }, kind: 'production', mode: 'executor' } };
    }
    const binary = header('win32', 'x64');
    const native: NativeInstallPort = {
      components: async () => { throw new Error('Not invoked at installation'); },
      selectVersion: vi.fn(async ({ versionDirectory }) => { expect(await readFile(join(versionDirectory, addon))).toEqual(binary); }),
      registerService: vi.fn(), startService: vi.fn(),
    };
    const installer = firstInstallerFor(target);
    await expect(installer.install(await input([launcher]), native)).rejects.toThrow('rawdesk_owner.node');
    expect(native.selectVersion).not.toHaveBeenCalled();
    const source = join(root, 'prebuilt.node');
    await writeFile(source, binary);
    stageOwnerAddon(target, source, payloadDirectory);
    const verified = await input([launcher, addon]);
    const { versionDirectory } = await installer.install(verified, native);
    expect(await readFile(join(versionDirectory, addon))).toEqual(binary);
    expect(native.startService).toHaveBeenCalledOnce();
  });
});

it('publishes a committed prebuild twice and discards failed extractions', async () => {
  const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
  const { copyOwnerPrebuild } = await import(new URL('../../../../../scripts/package-target.mjs', import.meta.url).href);
  const source = join(repo, 'packages/system-integrations/native/owner/binding.cc');
  await withRoot(async dir => {
    // The committed blob, not the working copy: a Windows checkout may convert line endings.
    const output = join(dir, 'rawdesk_owner.node');
    const expected = execFileSync('git', ['cat-file', 'blob', 'HEAD:packages/system-integrations/native/owner/binding.cc'], { cwd: repo });
    expect(() => copyOwnerPrebuild(repo, join(repo, 'missing-prebuild'), output)).toThrow();
    expect(await readdir(dir)).toEqual([]);
    for (let attempt = 0; attempt < 2; attempt++) {
      copyOwnerPrebuild(repo, source, output);
      expect(await readFile(output)).toEqual(expected);
    }
    expect(() => copyOwnerPrebuild(repo, join(repo, 'missing-prebuild'), output)).toThrow();
    expect(await readFile(output)).toEqual(expected);
    expect(await readdir(dir)).toEqual(['rawdesk_owner.node']);
  });
});
