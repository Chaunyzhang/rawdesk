import { createHash, createPublicKey, randomUUID, verify, type KeyObject } from 'node:crypto';
import * as fs from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink,
  realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { json } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { canonicalJson, platformLayout } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import type { BuildManifest, BuildTarget, FirstInstallInput, FirstInstallPort, NativeInstallPort, SignedPlatformBuild } from '@rawdesk/contracts/update';
import { getValidator } from '@rawdesk/contracts/update/validate';
import { artifactDigest, executableNames, portableName } from './artifact-digest.js';

const envelopeFile = 'build-manifest.json';
const anchorFile = 'build-public-key.x963';
const validEnvelope = getValidator('#/definitions/SignedPlatformBuild');
const validInstance = baseValidator('#/definitions/InstanceConfiguration');
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Node 24 exposes the callback only on hosts with O_SYMLINK. The promise
// version exists on every host and rejects when that flag is unavailable.
export async function restoreLinkMode(path: string, original: number, hostFs: { lchmod?: typeof fs.lchmod } = fs) {
  if (typeof hostFs.lchmod === 'function' && ((await lstat(path)).mode & 0o111) !== (original & 0o111)) {
    await promisify(hostFs.lchmod)(path, original & 0o777);
  }
}

export function packagedNativePaths(platform: BuildTarget['platform']) {
  return {
    launcherPath: platformLayout(platform).instanceFiles.launcher.replaceAll('\\', '/'),
    serviceTemplatePath: 'service/' + { darwin: 'LaunchAgent.plist', win32: 'logon-task.xml', linux: 'rawdesk.service' }[platform],
  };
}

function confirmedKey(point: Buffer, fingerprint: string) {
  if (point.length !== 65 || point[0] !== 4 || 'sha256:' + sha256(point) !== fingerprint) {
    throw new Error('Build public key differs from the confirmed Mac fingerprint');
  }
  return createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
    x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
}

async function readAnchor(path: string, fingerprint: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || (stat.mode & 0o222)) throw new Error('Expected a read-only instance build key');
  return confirmedKey(await readFile(path), fingerprint);
}

// The operator supplies the point and fingerprint through the trusted Mac handoff.
// link() publishes the complete point without replacing an existing anchor.
export async function enrollBuildKey(instanceRoot: string, point: Buffer, confirmedFingerprint: string) {
  confirmedKey(point, confirmedFingerprint);
  await mkdir(instanceRoot, { recursive: true, mode: 0o700 });
  const path = join(await realpath(instanceRoot), anchorFile);
  const temporary = path + '.' + randomUUID();
  try {
    await writeFile(temporary, point, { flag: 'wx', mode: 0o600 });
    try { await link(temporary, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  } finally { await rm(temporary, { force: true }); }
  // Unlink the writable temporary name before setting the Windows read-only
  // attribute. An interrupted enrollment can seal the same confirmed point.
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular instance build key');
  confirmedKey(await readFile(path), confirmedFingerprint);
  await chmod(path, 0o444);
  await readAnchor(path, confirmedFingerprint);
  return path;
}

async function readEnvelope(directory: string): Promise<SignedPlatformBuild> {
  const path = join(directory, envelopeFile);
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular build-manifest.json');
  const signed: SignedPlatformBuild = JSON.parse(await readFile(path, 'utf8'));
  if (!validEnvelope(signed)) throw new Error('Invalid signed platform manifest');
  return signed;
}

function verifyEnvelope(signed: SignedPlatformBuild, key: KeyObject, fingerprint: string, target: BuildTarget) {
  const { manifest, proof } = signed;
  const bytes = Buffer.from(canonicalJson(manifest));
  if (proof.publicKeyRef !== fingerprint || proof.manifestDigest !== sha256(bytes) ||
      !verify('sha256', bytes, key, Buffer.from(proof.signature, 'base64'))) throw new Error('Invalid build signature');
  if (manifest.platform !== target.platform || manifest.arch !== target.arch) throw new Error('Signed build target mismatch');
  if (/[\\/:\0]/.test(manifest.build.buildId)) throw new Error('Invalid version directory name');
}

// Copy the authenticated envelope separately. Rehash the private copy, which is
// the directory published by rename. A change in the source cannot swap in new bytes.
async function copyPayload(source: string, staged: string, signed: SignedPlatformBuild) {
  const { manifest } = signed;
  const portable = manifest.artifactDigestFormat === 'portable-v2';
  const executable = executableNames(manifest.executablePaths ?? []);
  const seen = new Set<string>();
  async function copy(parent: string) {
    for (const bytes of await readdir(join(source, parent), { encoding: 'buffer' })) {
      const leaf = bytes.toString('utf8');
      if (!parent && leaf === envelopeFile) continue;
      const name = parent ? parent + '/' + leaf : leaf;
      const normalized = portable ? portableName(name, bytes) : name;
      if (portable) {
        if (seen.has(normalized)) throw new Error('Duplicate normalized payload path: ' + normalized);
        seen.add(normalized);
      }
      const from = join(source, name), to = join(staged, name);
      const stat = await lstat(from);
      if (stat.isSymbolicLink()) {
        await symlink(await readlink(from, { encoding: 'buffer' }), to);
        if (!portable) await restoreLinkMode(to, stat.mode);
      } else if (stat.isDirectory()) {
        await mkdir(to, { mode: 0o700 });
        await copy(name);
        await chmod(to, portable ? 0o555 : 0o444 | (stat.mode & 0o111));
      } else if (stat.isFile()) {
        await copyFile(from, to, fs.constants.COPYFILE_EXCL);
        const bits = portable ? (executable.has(normalized) ? 0o111 : 0) : stat.mode & 0o111;
        await chmod(to, 0o444 | bits);
      } else { throw new Error('Unsupported version payload entry: ' + name); }
    }
  }
  await copy('');
  await writeFile(join(staged, envelopeFile), canonicalJson(signed), { flag: 'wx', mode: 0o444 });
  await chmod(join(staged, envelopeFile), 0o444);
}

async function verifyPayload(directory: string, manifest: BuildManifest, requireOwnerAddon: boolean) {
  if (!(await lstat(directory)).isDirectory() || await artifactDigest(directory, manifest) !== manifest.build.artifactDigest) {
    throw new Error('Version payload digest mismatch');
  }
  const required = Object.values(packagedNativePaths(manifest.platform));
  if (requireOwnerAddon) required.push('bin/rawdesk_owner.node');
  for (const relative of required) {
    const file = join(directory, relative);
    if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw new Error('Invalid native component: ' + relative);
  }
}

// Only the unpublished temporary tree is made writable for cleanup.
async function discardStaging(directory: string) {
  async function unseal(path: string) {
    await chmod(path, 0o700);
    for (const child of await readdir(path, { withFileTypes: true })) {
      if (child.isDirectory()) await unseal(join(path, child.name));
      else if (child.isFile()) await chmod(join(path, child.name), 0o600);
    }
  }
  await unseal(directory);
  await rm(directory, { recursive: true, force: true });
}

export function firstInstallerFor(host: { platform: string; arch: string }): FirstInstallPort {
  return { async install(input, native) {
    const { target, confirmedKeyFingerprint: fingerprint } = input;
    if (target.platform !== host.platform || target.arch !== host.arch) throw new Error('Local installation target mismatch');
    if (!validInstance(input.instance) || !input.systemUserId) throw new Error('Invalid installation identity');
    const root = await realpath(input.instanceRoot);
    if (basename(input.buildPublicKeyPath) !== anchorFile || await realpath(dirname(input.buildPublicKeyPath)) !== root) {
      throw new Error('Build key must be anchored in this instance');
    }
    const key = await readAnchor(join(root, anchorFile), fingerprint);
    const payload = await realpath(input.payloadDirectory);
    if (root === payload || root.startsWith(payload + sep)) throw new Error('Instance root overlaps the package');
    const signed = await readEnvelope(payload);
    verifyEnvelope(signed, key, fingerprint, target);
    if (canonicalJson(signed) !== canonicalJson(input.signed)) throw new Error('Supplied envelope differs from build-manifest.json');

    const versions = join(root, 'versions');
    await mkdir(versions, { recursive: true, mode: 0o700 });
    if (await realpath(versions) !== versions || payload === versions) throw new Error('Invalid versions directory');
    const build = signed.manifest.build;
    const requireOwnerAddon = input.instance.kind === 'production' && target.platform !== 'darwin';
    const versionDirectory = join(root, platformLayout(target.platform).versionDirectory(build.buildId, build.artifactDigest).replaceAll('\\', '/'));
    const staged = await mkdtemp(join(versions, '.first-install-'));
    let moved = false;
    try {
      await copyPayload(payload, staged, signed);
      await verifyPayload(staged, signed.manifest, requireOwnerAddon);
      try {
        await rename(staged, versionDirectory);
        moved = true;
      } catch (error) {
        // A sealed destination can produce different rename errors on APFS,
        // NTFS and Linux. Only a verified existing installation can be reused.
        const existing = await lstat(versionDirectory).catch(() => undefined);
        if (!existing?.isDirectory()) throw error;
        const prior = await readEnvelope(versionDirectory);
        verifyEnvelope(prior, key, fingerprint, target);
        if (canonicalJson(prior.manifest) !== canonicalJson(signed.manifest)) throw new Error('Conflicting installed version');
        await verifyPayload(versionDirectory, signed.manifest, requireOwnerAddon);
      }
      await chmod(versionDirectory, 0o555);
    } finally { if (!moved) await discardStaging(staged); }

    const files = packagedNativePaths(target.platform);
    const service = { instanceRoot: root, instance: input.instance, systemUserId: input.systemUserId, target,
      launcherPath: join(versionDirectory, files.launcherPath), serviceTemplatePath: join(versionDirectory, files.serviceTemplatePath) };
    await native.selectVersion({ target, instanceRoot: root, versionDirectory });
    await native.registerService(service);
    await native.startService(service);
    return { versionDirectory };
  } };
}

export const firstInstall = firstInstallerFor(process);

// Task-4 exports the four NativeInstallPort operations from the supervisor adapter.
// Both entry points bind that same adapter from their trusted build.
export async function loadNativeInstallPort(): Promise<NativeInstallPort> {
  return import(new URL('./native-install.js', import.meta.url).href);
}

// Run from the trusted bootstrap, with its native adapter. Package code is never
// loaded to verify itself. stdin for install carries the instance and systemUserId.
if (import.meta.main) {
  const [command, instanceRoot, source, fingerprint] = process.argv.slice(2);
  if (!instanceRoot || !source || !fingerprint) throw new Error('Expected anchor/install INSTANCE_ROOT SOURCE CONFIRMED_FINGERPRINT');
  if (command === 'anchor') {
    console.log(await enrollBuildKey(instanceRoot, await readFile(source), fingerprint));
  } else if (command === 'install') {
    const payload = await realpath(source);
    const native = await loadNativeInstallPort();
    const { instance, systemUserId } = await json(process.stdin) as Pick<FirstInstallInput, 'instance' | 'systemUserId'>;
    const signed = await readEnvelope(payload);
    const { platform, arch } = signed.manifest;
    console.log(JSON.stringify(await firstInstall.install({ instance, systemUserId, target: { platform, arch },
      signed, instanceRoot, payloadDirectory: payload, confirmedKeyFingerprint: fingerprint, buildPublicKeyPath: resolve(instanceRoot, anchorFile) }, native)));
  } else { throw new Error('Expected anchor or install'); }
}
