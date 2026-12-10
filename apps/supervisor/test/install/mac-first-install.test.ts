import * as fs from 'node:fs';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmod, lstat, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { BuildManifest, BuildTarget, NativeInstallPort } from '@rawdesk/contracts/update';
import { artifactDigest } from '../../src/runtime/artifact-digest.js';
import { enrollBuildKey, firstInstallerFor, packagedNativePaths } from '../../src/runtime/first-install.js';
import { withRoot } from '../stage-3/task-6/fixture.js';

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

it.runIf(process.platform === 'darwin' && typeof fs.lchmod === 'function')(
  'restores symlink execute bits when first-installing a signed Mac package',
  () => withRoot(async root => {
    const payload = join(root, 'package'), instanceRoot = join(root, 'instance');
    const files = packagedNativePaths('darwin');
    await mkdir(join(payload, 'bin'), { recursive: true });
    await mkdir(join(payload, 'service'), { recursive: true });
    await writeFile(join(payload, files.launcherPath), 'launcher', { mode: 0o755 });
    await writeFile(join(payload, files.serviceTemplatePath), 'service', { mode: 0o644 });
    const data = join(payload, 'data'), link = join(payload, 'link');
    await writeFile(data, 'payload', { mode: 0o644 });
    await symlink('data', link);
    const mode = ((await lstat(link)).mode & 0o111) ? 0o600 : 0o700;
    await promisify(fs.lchmod!)(link, mode);
    await chmod(payload, 0o755);

    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const { x, y } = publicKey.export({ format: 'jwk' });
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
    const fingerprint = 'sha256:' + sha256(point);
    const target: BuildTarget = { platform: 'darwin', arch: process.arch as BuildTarget['arch'] };
    const manifest: BuildManifest = {
      ...target,
      build: { buildId: 'symlink-mode', artifactDigest: await artifactDigest(payload, {}) },
      engineVersion: 1,
      sourceRepository: 'rawdesk/proof',
      sourceCommit: '1'.repeat(40),
      sourceTree: '2'.repeat(40),
    };
    const bytes = Buffer.from(canonicalJson(manifest));
    const signed = { manifest, proof: { manifestDigest: sha256(bytes), publicKeyRef: fingerprint, signature: sign('sha256', bytes, privateKey).toString('base64') } };
    await writeFile(join(payload, 'build-manifest.json'), JSON.stringify(signed));

    const buildPublicKeyPath = await enrollBuildKey(instanceRoot, point, fingerprint);
    const native: NativeInstallPort = {
      async components() { return { target, ...files }; },
      async selectVersion() {},
      async registerService() {},
      async startService() {},
    };
    const { versionDirectory } = await firstInstallerFor(target).install({
      target,
      instanceRoot,
      payloadDirectory: payload,
      signed,
      instance: { address: { instanceId: 'test-1', deviceId: 'mac-dev' }, kind: 'test', mode: 'executor' },
      systemUserId: 'test-user',
      buildPublicKeyPath,
      confirmedKeyFingerprint: fingerprint,
    }, native);

    expect((await lstat(join(versionDirectory, 'link'))).mode & 0o777).toBe(mode);
    expect((await lstat(join(versionDirectory, 'data'))).mode & 0o111).toBe(0);
  }));
