import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { MessageChannel } from 'node:worker_threads';
import { chmod, lchmod, lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { BuildManifest, BuildTarget, FirstInstallInput, NativeInstallPort, Platform, ServiceInstallInput } from '@rawdesk/contracts/update';
import { artifactDigest } from '../../src/runtime/artifact-digest.js';
import { enrollBuildKey, firstInstallerFor } from '../../src/runtime/first-install.js';
import { installedBuildVerifier } from '../../src/runtime/launcher.js';
import { withRoot } from '../stage-3/task-6/fixture.js';

// Exercise Windows cleanup semantics and normalization-sensitive directory listings on APFS.
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readdir: vi.fn(fs.readdir), rm: vi.fn(fs.rm) };
});

const vectors: { entries: { path: string; kind: string; mode: number; hex: string }[];
  executablePaths: string[]; darwinV1: string; portableV2: string; portableV2WithoutLink: string } =
  JSON.parse(await readFile(new URL('../stage-3/task-6/digest-vectors.json', import.meta.url), 'utf8'));

it('rejects an unpinned offline Node distribution before packaging its bytes', async () => {
  const { stageTargetNode } = await import(new URL('../../../../scripts/package-target.mjs', import.meta.url).href);
  await withRoot(async root => {
    const input = join(root, 'distribution'), destination = join(root, 'runtime/node');
    await writeFile(input, 'wrong distribution');
    for (const platform of ['win32', 'linux']) {
      await expect(stageTargetNode({ platform, arch: 'x64' }, input, destination, root)).rejects.toThrow(/distribution digest mismatch/);
      expect(await readdir(dirname(destination))).toEqual([]);
    }
  });
});

it('matches the Swift portable and historical Darwin byte streams, including the nested envelope and link', async () => {
  await withRoot(async root => {
    for (const { path, kind, mode, hex } of vectors.entries) {
      const dest = join(root, path);
      if (kind === 'directory') await mkdir(dest);
      else if (kind === 'link') {
        if (process.platform === 'win32') continue;
        await symlink(Buffer.from(hex, 'hex'), dest);
        if (process.platform === 'darwin') await lchmod(dest, mode);
        continue;
      } else await writeFile(dest, Buffer.from(hex, 'hex'));
      await chmod(dest, mode);
    }
    await writeFile(join(root, 'build-manifest.json'), 'outside digest');
    if (process.platform !== 'win32') expect(await artifactDigest(root, {})).toBe(vectors.darwinV1);
    const portableDigest = process.platform === 'win32' ? vectors.portableV2WithoutLink : vectors.portableV2;
    const format = { artifactDigestFormat: 'portable-v2' as const, executablePaths: vectors.executablePaths };
    expect(await artifactDigest(root, format)).toBe(portableDigest);
    await chmod(join(root, 'a!'), 0o644);
    expect(await artifactDigest(root, format)).toBe(portableDigest);
    const sameName = vectors.executablePaths[0]!.normalize('NFD');
    await expect(artifactDigest(root, { ...format, executablePaths: [...vectors.executablePaths, sameName] })).rejects.toThrow(/Duplicate normalized/);
    await expect(artifactDigest(root, { ...format, executablePaths: ['missing'] })).rejects.toThrow(/absent/);
  });
});

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function macKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
  const fingerprint = 'sha256:' + hash(point);
  return { point, fingerprint, sign(manifest: BuildManifest) {
    const bytes = Buffer.from(canonicalJson(manifest));
    return { manifest, proof: { manifestDigest: hash(bytes), publicKeyRef: fingerprint,
      signature: sign('sha256', bytes, privateKey).toString('base64') } };
  } };
}

async function candidate(root: string, platform: Platform) {
  const target: BuildTarget = { platform, arch: 'x64' };
  const mac = join(root, 'trusted-mac');
  const payload = join(mac, 'package');
  const second = join(root, 'second');
  const key = macKey(), otherKey = macKey();
  const launcher = 'bin/rawdesk-launcher' + (platform === 'win32' ? '.exe' : '');
  const service = 'service/' + { darwin: 'LaunchAgent.plist', win32: 'logon-task.xml', linux: 'rawdesk.service' }[platform];
  const portable = platform !== 'darwin';
  const entries: [string, 'directory' | 'file', Buffer, number][] = [
    ['bin', 'directory', Buffer.alloc(0), 0o755], [launcher, 'file', Buffer.from('test launcher'), 0o755],
    ['build-public-key.x963', 'file', otherKey.point, 0o644],
    ['service', 'directory', Buffer.alloc(0), 0o755], [service, 'file', Buffer.from('test service template'), 0o644],
  ];
  await mkdir(payload, { recursive: true });
  // Frame this fixed inventory independently. The package carries a decoy public key.
  const digest = createHash('sha256');
  for (const [name, kind, data, mode] of entries) {
    if (kind === 'directory') await mkdir(join(payload, name));
    else await writeFile(join(payload, name), data);
    await chmod(join(payload, name), portable && kind === 'file' ? 0o600 : mode);
    const bits = portable ? Number(name === launcher) : mode & 0o111;
    const header = Buffer.from(JSON.stringify([name, kind, bits, data.length]));
    const frame = Buffer.alloc(8);
    frame.writeBigUInt64BE(BigInt(header.length));
    digest.update(frame).update(header).update(data);
  }
  const manifest: BuildManifest = { ...target, build: { buildId: 'accepted', artifactDigest: digest.digest('hex') },
    engineVersion: 1, sourceRepository: 'rawdesk/proof', sourceCommit: '1'.repeat(40), sourceTree: '2'.repeat(40),
    ...(portable && { artifactDigestFormat: 'portable-v2', executablePaths: [launcher] }) };
  const envelope = join(payload, 'build-manifest.json');
  const signed = key.sign(manifest);
  await writeFile(envelope, JSON.stringify(signed));
  const macExport = join(mac, 'build-public-key.x963');
  await writeFile(macExport, key.point);
  const buildPublicKeyPath = await enrollBuildKey(second, await readFile(macExport), key.fingerprint);
  const input: FirstInstallInput = { target, instanceRoot: second, payloadDirectory: payload, signed,
    instance: { address: { instanceId: 'second', deviceId: 'device-b' }, kind: 'test', mode: 'executor' },
    systemUserId: 'test-user', buildPublicKeyPath, confirmedKeyFingerprint: key.fingerprint };

  // Record only effects the native manager would accept for this target and instance.
  const events: string[] = [];
  let selected: string | undefined, registered: ServiceInstallInput | undefined;
  const native: NativeInstallPort = {
    async components() { return { target, launcherPath: launcher, serviceTemplatePath: service }; },
    async selectVersion(version) {
      expect(version.instanceRoot).toBe(second);
      expect(version.target).toEqual(target);
      expect(JSON.parse(await readFile(join(version.versionDirectory, 'build-manifest.json'), 'utf8'))).toEqual(signed);
      selected = version.versionDirectory;
      events.push('select');
    },
    async registerService(binding) {
      expect(binding.instance).toEqual(input.instance);
      expect(binding.systemUserId).toBe('test-user');
      expect(binding.target).toEqual(target);
      expect(binding.launcherPath).toBe(join(selected!, launcher));
      expect(binding.serviceTemplatePath).toBe(join(selected!, service));
      expect(await readFile(binding.launcherPath, 'utf8')).toBe('test launcher');
      expect(await readFile(binding.serviceTemplatePath, 'utf8')).toBe('test service template');
      registered = binding;
      events.push('register');
    },
    async startService(binding) { expect(binding).toEqual(registered); events.push('start'); },
  };
  return { installer: firstInstallerFor(target), input, native, key, otherKey, envelope, events, launcher };
}

const platforms: Platform[] = process.platform === 'win32' ? ['win32', 'linux'] : ['darwin', 'win32', 'linux'];
it.each(platforms)('installs a %s build from the anchored key in select/register/start order', async platform => {
  await withRoot(async root => {
    const { installer, input, native, events, launcher } = await candidate(root, platform);
    const { versionDirectory } = await installer.install(input, native);
    expect(events).toEqual(['select', 'register', 'start']);
    expect(dirname(versionDirectory)).toBe(join(input.instanceRoot, 'versions'));
    expect((await lstat(join(versionDirectory, launcher))).mode & 0o777).toBe(process.platform === 'win32' ? 0o444 : 0o555);
    expect((await lstat(input.buildPublicKeyPath)).mode & 0o222).toBe(0);
    const verifyInstalled = installedBuildVerifier(input.instanceRoot, async () => input.signed);
    expect(await verifyInstalled(input.signed.manifest.build)).toEqual(input.signed);
  });
});

it('resumes registration against the verified version after the service manager declines the first call', async () => {
  await withRoot(async root => {
    const { installer, input, native, events } = await candidate(root, 'win32');
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(rm).mockImplementation(async (path, options) => {
      if (basename(String(path)).startsWith('.first-install-')) {
        for (const entry of await fs.readdir(path, { recursive: true, withFileTypes: true })) {
          if (entry.isFile() && !((await lstat(join(entry.parentPath, entry.name))).mode & 0o200)) {
            throw new Error('EPERM removing read-only staged file: ' + entry.name);
          }
        }
      }
      return fs.rm(path, options);
    });
    try {
      await expect(installer.install(input, { ...native, async registerService() { throw new Error('registration declined'); } }))
        .rejects.toThrow('registration declined');
      expect(events).toEqual(['select']);
      const { versionDirectory } = await installer.install(input, native);
      expect(await readdir(dirname(versionDirectory))).toHaveLength(1);
      expect(events).toEqual(['select', 'select', 'register', 'start']);
    } finally { vi.mocked(rm).mockImplementation(fs.rm); }
  });
});

it('rejects NFC and NFD names in the same payload before publishing or calling the service', async () => {
  await withRoot(async root => {
    const { installer, input, native, events } = await candidate(root, 'linux');
    const dir = input.payloadDirectory;
    const nfc = 'é', nfd = nfc.normalize('NFD');
    await writeFile(join(dir, nfc), 'proof', { flag: 'wx' });
    let aliased = false;
    try { await writeFile(join(dir, nfd), 'proof', { flag: 'wx' }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      aliased = true;
    }
    // NTFS and Linux can enumerate both real names. On normalization-insensitive
    // APFS supply the two raw directory entries. Both spellings open the real file.
    const names = (await readdir(dir, { encoding: 'buffer' })).filter(name => name.toString().normalize('NFC') !== nfc);
    const contents = [...names, Buffer.from(nfc), Buffer.from(nfd)];
    const list: (path: string, options: { encoding: 'buffer' }) => Promise<Buffer[]> = readdir;
    if (aliased) vi.mocked(list).mockResolvedValueOnce(contents);
    await expect(artifactDigest(dir, input.signed.manifest)).rejects.toThrow(/Duplicate normalized payload path/);
    if (aliased) vi.mocked(list).mockResolvedValueOnce(contents);
    await expect(installer.install(input, native)).rejects.toThrow(/Duplicate normalized payload path/);
    expect(await readdir(join(input.instanceRoot, 'versions'))).toEqual([]);
    expect(events).toEqual([]);
  });
});

it('rejects a different target, signer, disk envelope or payload before publishing or touching the service', async () => {
  await withRoot(async root => {
    const { installer, input, native, key, otherKey, envelope, events, launcher } = await candidate(root, 'win32');
    async function rejected(signed: FirstInstallInput['signed'], reason: RegExp) {
      await writeFile(envelope, JSON.stringify(signed));
      await expect(installer.install({ ...input, signed }, native)).rejects.toThrow(reason);
    }
    const manifest = input.signed.manifest;
    await rejected(key.sign({ ...manifest, arch: 'arm64' }), /target/);
    await rejected(key.sign({ ...manifest, platform: 'linux' }), /target/);
    await rejected(otherKey.sign(manifest), /signature/);
    await rejected({ manifest, proof: { ...input.signed.proof, signature: otherKey.sign(manifest).proof.signature } }, /signature/);
    await rejected({ manifest: { ...manifest, executablePaths: [] }, proof: input.signed.proof }, /signature/);
    await expect(installer.install(input, native)).rejects.toThrow(/signature/);
    await writeFile(envelope, JSON.stringify(input.signed));
    await expect(installer.install({ ...input, signed: otherKey.sign(manifest) }, native)).rejects.toThrow(/differs/);
    await expect(installer.install({ ...input, buildPublicKeyPath: join(input.payloadDirectory, 'build-public-key.x963') }, native)).rejects.toThrow(/anchored/);
    await expect(enrollBuildKey(input.instanceRoot, otherKey.point, key.fingerprint)).rejects.toThrow(/fingerprint/);
    await expect(enrollBuildKey(input.instanceRoot, otherKey.point, otherKey.fingerprint)).rejects.toThrow(/fingerprint/);
    await writeFile(join(input.payloadDirectory, launcher), 'tampered');
    await expect(installer.install(input, native)).rejects.toThrow(/payload digest/);
    expect(await readdir(join(input.instanceRoot, 'versions'))).toEqual([]);
    expect(await readFile(input.buildPublicKeyPath)).toEqual(key.point);
    expect(events).toEqual([]);
    await writeFile(join(input.payloadDirectory, launcher), 'test launcher');
    await installer.install(input, native);
    expect(events).toEqual(['select', 'register', 'start']);
    expect(await readdir(join(input.instanceRoot, 'versions'))).toHaveLength(1);
  });
});

it('reads signed installed manifests only for the control worker host platform and architecture', async () => {
  const { serveRuntimeControl } = await import(new URL('../../../engine/target/src/runtime/control-worker.js', import.meta.url).href);
  await withRoot(async root => {
    const { input, key, otherKey } = await candidate(root, 'win32');
    const { instanceRoot } = input;
    await writeFile(join(instanceRoot, 'local-identity.json'), JSON.stringify({
      instance: input.instance.address, key: '31'.repeat(32),
    }));
    const { port1, port2 } = new MessageChannel();
    const actual = process;
    try {
      serveRuntimeControl(port1, { instanceRoot, instanceId: input.instance.address.instanceId }, 'proof', actual.env.PATH);
      for (const platform of ['darwin', 'win32', 'linux'] as const) {
        const { executablePaths, artifactDigestFormat, ...base } = input.signed.manifest;
        const manifest: BuildManifest = { ...base, platform, arch: 'x64',
          ...(platform !== 'darwin' && { executablePaths: executablePaths!, artifactDigestFormat: artifactDigestFormat! }) };
        const signed = key.sign(manifest);
        const directory = join(instanceRoot, 'versions', base.build.buildId + '-' + base.build.artifactDigest);
        await mkdir(directory, { recursive: true });
        const file = join(directory, 'build-manifest.json');
        await writeFile(file, JSON.stringify(signed));
        async function read(host: Platform, arch: BuildTarget['arch']) {
          vi.stubGlobal('process', Object.create(actual, { platform: { value: host }, arch: { value: arch } }));
          try {
            const reply = once(port2, 'message');
            port2.postMessage({ id: 1, action: 'manifest', value: { directory } });
            return (await reply)[0];
          } finally { vi.unstubAllGlobals(); }
        }
        expect((await read(platform, 'x64')).result).toEqual(signed);
        expect((await read(platform, 'arm64')).error.message).toMatch(/target differs/);
        expect((await read(platform === 'linux' ? 'win32' : 'linux', 'x64')).error.message).toMatch(/target differs/);
        await writeFile(file, JSON.stringify({ ...signed, proof: { ...signed.proof, signature: otherKey.sign(manifest).proof.signature } }));
        expect((await read(platform, 'x64')).error.message).toMatch(/Invalid build signature/);
      }
    } finally { port1.close(); port2.close(); }
  });
});
