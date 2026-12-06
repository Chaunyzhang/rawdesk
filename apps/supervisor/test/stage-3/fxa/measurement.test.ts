import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { Host } from '../../../src/host-session.js';
import { readChildStopMeasurement } from '../../../src/version-host.js';
import { executorBuildVerifier, versionDirectory } from '../../../src/runtime/launcher.js';
import { artifactDigest } from '../../../src/runtime/artifact-digest.js';
import { withRoot } from '../task-6/fixture.js';
import { originalRound } from '../task-17/fixture.js';

it('accepts only the signed measured payload of the exact executor, company, runtime and session', () => withRoot(async root => {
  const { frame: { launch }, link } = originalRound();
  const { tree, permit: { binding } } = launch;
  const session = { tree, driverLaunchId: 'driver', vendorInstanceId: 'vendor' };
  const runtime = { execution: link.execution, driverId: 'codex', accountRef: binding.accountRef,
    accountConfigVersion: binding.accountConfigVersion, platform: process.platform, authMode: 'subscription' as const,
    configurationDigest: 'cfg', actualHostBuild: 'tested', actualDriverVersion: '1', actualExecutableVersion: '1' };
  const sample = { runtime, feature: 'subagent.independentStop', state: 'supported', sourceRef: 'released/sample' };
  const temp = join(root, 'payload'), name = 'subagent-stop-measurements.json';
  await mkdir(temp);
  await writeFile(join(temp, name), JSON.stringify([sample]));
  const format = { artifactDigestFormat: 'portable-v2' as const, executablePaths: [] };
  const build = { buildId: runtime.actualHostBuild, artifactDigest: await artifactDigest(temp, format) };
  const directory = join(root, versionDirectory(build));
  await mkdir(join(root, 'versions'));
  await rename(temp, directory);
  const manifest = { build, ...format, platform: process.platform, arch: process.arch, engineVersion: 1,
    sourceRepository: 'fixture/rawdesk', sourceTree: '1'.repeat(40), sourceCommit: '2'.repeat(40) };
  const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
  const bytes = Buffer.from(canonicalJson(manifest)), anchor = join(root, 'build-public-key.x963');
  await writeFile(anchor, point, { mode: 0o444 });
  await chmod(anchor, 0o444);
  const proof = { publicKeyRef: 'sha256:' + hash(point), manifestDigest: hash(bytes), signature: sign('sha256', bytes, privateKey).toString('base64') };
  await writeFile(join(directory, 'build-manifest.json'), JSON.stringify({ manifest, proof }));
  const dir = join(root, 'trees', tree.launchId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'driver.json'), JSON.stringify({ admission: { opened: { kind: 'driver.roundOpenedV2', session, runtime } } }));
  const hosts = new Map([[tree.launchId, { tree, verified: true, seat: binding.round, versionRoot: directory } as unknown as Host]]);
  const verify = executorBuildVerifier(root);
  const measure = (company = link.company, observed = runtime) => readChildStopMeasurement(root, hosts, verify, directory, company, session, observed);
  expect(await measure()).toEqual(sample);
  expect(await measure({ ...link.company, deviceId: 'another-device' })).toBeUndefined();
  expect(await measure(link.company, { ...runtime, actualExecutableVersion: '2' })).toBeUndefined();
  await chmod(anchor, 0o644);
  await expect(verify(build)).rejects.toThrow(/verification key/);
  await chmod(anchor, 0o444);
  await writeFile(join(directory, name), '[]');
  await expect(verify(build)).rejects.toThrow(/payload digest/);
}));
