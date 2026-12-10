import { cachedProgram, proxyName } from '../slice-7/approval-programs.js';
import { execFile, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { constants, copyFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, renameSync,
  rmSync, writeFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { canonicalJson, platformLayout, type InstanceAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { ownerChallengeBytes, type OwnerChallenge, type DeviceOwnerChallenge } from '@rawdesk/contracts/owner';
import { connectLocal, connectSupervisor, socketDirectory } from '@rawdesk/device-transport/local';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { expect, vi } from 'vitest';
import { artifactDigest } from '../../../src/runtime/artifact-digest.js';
import { versionDirectory, selectDirectory } from '../../../src/runtime/launcher.js';
import { withCleanup, stopChild } from './processes.js';
import { installLocalIdentity } from '../../../src/start.js';

export const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
const run = promisify(execFile);
const layout = platformLayout();
const cli = createRequire(join(repo, 'apps/cli/package.json'));
const { runOwnerCli } = cli('./target/src/owner.js');
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return { privateKey, point: Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]) };
}

export function installation(root: string, id: string, mode: 'world' | 'executor') {
  const home = join(root, id), instanceRoot = layout.instanceRoot(home, id), endpoint = { instanceRoot, instanceId: id };
  const address = installLocalIdentity(endpoint), world = { ...address, worldId: id };
  const workspace = join(home, 'docs'), control = keyPair(), device = keyPair();
  mkdirSync(workspace);
  writeFileSync(join(instanceRoot, 'test-device-key.pem'), device.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  writeFileSync(join(instanceRoot, 'instance-config.json'), JSON.stringify({ address, mode, kind: 'test' }));
  writeFileSync(join(instanceRoot, 'workspace-roots.json'), JSON.stringify([{ rootId: 'docs', ownerDeviceId: address.deviceId, localPath: workspace }]));
  writeFileSync(join(instanceRoot, 'owner-control.json'), JSON.stringify({ controlId: 'control-' + hash(control.point), publicKey: control.point.toString('base64') }));
  const database = layout.worldDatabase(instanceRoot, id);
  if (mode === 'world') {
    mkdirSync(dirname(database), { recursive: true });
    openWorldDatabase({ world, path: database }).close();
  }
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'AppData', 'Local'),
    APPDATA: join(home, 'AppData', 'Roaming'), ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, TEMP: tmpdir(), TMP: tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, RAWDESK_NOFILE: '65536', RAWDESK_HANDLE_CAPACITY: '65536',
    RAWDESK_INSTANCE_MODE: mode, RAWDESK_INSTANCE_ROOT: instanceRoot };
  return { id, endpoint, world, address, mode, workspace, database, env, control };
}
export type Site = ReturnType<typeof installation>;

async function build(local: Site) {
  const { instanceRoot } = local.endpoint, stage = join(instanceRoot, 'staging');
  const node = join(stage, layout.versionFiles.node), bin = join(stage, 'bin');
  mkdirSync(dirname(node), { recursive: true });
  mkdirSync(bin);
  if (process.platform === 'win32') await copyFile(process.execPath, node, constants.COPYFILE_FICLONE);
  else writeFileSync(node, '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' "$@"\n', { mode: 0o755 });
  const entry = pathToFileURL(join(repo, 'apps/engine/target/src/main.js')).href;
  writeFileSync(join(bin, 'engine.js'), 'await import(' + JSON.stringify(entry) + ');');
  const executable = process.platform === 'darwin' ? 'process-identity' :
    process.platform === 'win32' ? 'rawdesk-tree-proxy.exe' : 'rawdesk-tree-proxy';
  if (process.platform === 'darwin') {
    copyFileSync(cachedProgram(repo, 'process-identity'), join(bin, executable));
  } else {
    copyFileSync(join(repo, 'apps/tree-proxy/target/release', executable), join(bin, executable));
  }
  mkdirSync(join(stage, 'apps/supervisor/config'), { recursive: true });
  cpSync(join(repo, 'apps/supervisor/config/agent-profiles.json'), join(stage, 'apps/supervisor/config/agent-profiles.json'));
  const format = { artifactDigestFormat: 'portable-v2' as const,
    executablePaths: [layout.versionFiles.node.replaceAll('\\', '/'), 'bin/' + executable] };
  const identity = { buildId: 'slice-proof', artifactDigest: await artifactDigest(stage, format) };
  const manifest = { build: identity, engineVersion: 1, platform: process.platform, arch: process.arch, ...format,
    sourceRepository: 'fixture/rawdesk', sourceCommit: 'a'.repeat(40), sourceTree: 'b'.repeat(40) };
  const signer = keyPair(), bytes = Buffer.from(canonicalJson(manifest));
  writeFileSync(join(instanceRoot, 'build-public-key.x963'), signer.point);
  writeFileSync(join(stage, 'build-manifest.json'), JSON.stringify({ manifest, proof: { manifestDigest: hash(bytes),
    publicKeyRef: 'sha256:' + hash(signer.point), signature: sign('sha256', bytes, signer.privateKey).toString('base64') } }));
  const destination = join(instanceRoot, versionDirectory(identity));
  mkdirSync(dirname(destination), { recursive: true });
  renameSync(stage, destination);
  await selectDirectory(instanceRoot, identity);
  return destination;
}

export function wire(target: InstanceAddress, method: string, params: Record<string, unknown> = {}, commandId: string = randomUUID()): WireCommandEnvelope {
  return { protocolMajor: 1, target, method, commandId, params };
}

export async function start(site: Site, allowed: Site, resources: AsyncDisposableStack, cleanup: Array<() => Promise<void>>, timeout: Promise<never>) {
  const { instanceRoot } = site.endpoint;
  writeFileSync(join(instanceRoot, 'pairing.json'), JSON.stringify({ host: '127.0.0.1', port: 0, loopback: true,
    ...(site.mode === 'world' ? { worldId: site.id } : { allowedWorlds: [allowed.world] }) }));
  const cwd = site.mode === 'world' ? await build(site) : instanceRoot;
  if (site.mode === 'executor') {
    const bin = join(cwd, 'bin');
    mkdirSync(bin, { recursive: true });
    if (process.platform === 'darwin') copyFileSync(cachedProgram(repo, 'rawdesk-file-publish'), join(bin, 'rawdesk-file-publish'));
    else copyFileSync(join(repo, 'apps/tree-proxy/target/release', proxyName), join(bin, proxyName));
  }
  const directory = socketDirectory(site.endpoint);
  const entry = pathToFileURL(join(repo, 'apps/supervisor/target/src/main.js')).href;
  const wrapper = join(instanceRoot, 'guardian.mjs');
  // IPC permits orderly SIGTERM handling on Windows too. The Mac sandbox masks the boot UUID.
  writeFileSync(wrapper, `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { writeFileSync } from 'node:fs';
// Capture the engine at fork, even if the guardian dies before engine.js initializes.
const fork = child.fork;
child.fork = (file, ...args) => {
  const engine = fork(file, ...args);
  if (basename(file) === 'engine.js' && engine.pid)
    writeFileSync(${JSON.stringify(join(instanceRoot, 'proof-engine.pid'))}, String(engine.pid));
  return engine;
};
if (process.platform === 'darwin') {
  const run = child.execFileSync;
  child.execFileSync = (file, args, ...rest) => file === '/usr/sbin/sysctl' && args?.join(' ') === '-n kern.bootsessionuuid'
    ? 'fixture-boot' : run(file, args, ...rest);
}
syncBuiltinESMExports();
process.once('message', () => process.disconnect());
process.once('disconnect', () => {
  if (process.listenerCount('SIGTERM') === 0) process.exit(0);
  process.emit('SIGTERM');
});
await import(${JSON.stringify(entry)});`);
  const child = spawn(process.execPath, [wrapper, '--instance=' + site.id], {
    cwd, env: site.env, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const done = once(child, 'exit'), stderr: string[] = [];
  child.stderr?.on('data', part => stderr.push(String(part)));
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= withCleanup(
      () => stopChild(child, done, () => child.send('stop', () => {}), join(instanceRoot, 'proof-engine.pid')),
      () => rmSync(directory, { recursive: true, force: true }),
    );
  }
  cleanup.push(close);
  const exited = done.then(() => { throw Error(site.id + ' exited\n' + stderr.join('')); });
  void exited.catch(() => {});
  try {
    const client = await Promise.race([vi.waitFor(() => connectSupervisor(site.endpoint), { timeout: 5500 }), exited, timeout]);
    if (site.mode === 'world') await Promise.race([connectLocal(site.endpoint), exited, timeout]);
    async function cli(args: string[], env = site.env) {
      if (resources.disposed) throw Error('Slice instance closed');
      const task = run(process.execPath, [join(repo, 'apps/cli/target/src/main.js'), ...args], { env, timeout: 5000 });
      resources.defer(async () => {
        if (task.child.exitCode === null && task.child.signalCode === null) task.child.kill('SIGKILL');
        await task.catch(() => {}); // The caller receives the command failure.
      });
      return JSON.parse((await task).stdout);
    }
    return { ...site, pid: child.pid!, versionRoot: cwd, client, call: client.query as (w: WireCommandEnvelope) => Promise<any>, cli, close };
  } catch (error) { throw new Error(site.id + ' startup: ' + JSON.stringify(error) + '\n' + stderr.join(''), { cause: error }); }
}
export type Guardian = Awaited<ReturnType<typeof start>>;

export async function pair(a: Guardian, b: Guardian, via?: string) {
  const { port, self: peer } = await b.call(wire(b.address, 'pairing.info'));
  const address = via ?? 'wss://127.0.0.1:' + port;
  const { code } = await b.call(wire(b.address, 'pairing.offer'));
  const exchange = await a.call(wire(a.address, 'pairing.exchange', { address, peer, code, generation: 1 }));
  const { pending } = await b.call(wire(b.address, 'pairing.info'));
  async function approve(local: Guardian, exchange: unknown) {
    return runOwnerCli(['owner', 'pair', '--instance', local.id, ...(local.mode === 'world' ? ['--world', local.id] : []),
      '--params', JSON.stringify(exchange), '--expected-version', '0'], (id: string) => expect(id).toBe(local.id), {
      connectLocal: () => connectLocal(local.endpoint), connectSupervisor: () => connectSupervisor(local.endpoint),
      ensureOwnerRegistration: async () => {}, signOwnerChallenge: async (_: unknown, challenge: OwnerChallenge | DeviceOwnerChallenge) =>
        ({ challenge, signature: sign('sha256', ownerChallengeBytes(challenge), local.control.privateKey).toString('base64') }),
    });
  }
  await approve(a, exchange);
  await approve(b, pending.find((item: typeof exchange) => item.pairingId === exchange.pairingId));
  const connect = (generation: number) => a.call(wire(a.address, 'pairing.connect', { address, peer, generation }));
  await connect(2);
  return connect;
}

export async function withInstances(mode: Site['mode'], proof: (a: Guardian, b: Guardian, resources: AsyncDisposableStack) => Promise<void>,
  prepare?: (a: Site, b: Site) => void) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-sl35-')));
  const cleanup: Array<() => Promise<void>> = [];
  const expired = Promise.withResolvers<never>();
  void expired.promise.catch(() => {});
  const deadline = setTimeout(() => expired.reject(Error('Dual-instance proof timed out')), 21_000).unref();
  const resources = new AsyncDisposableStack();
  resources.defer(() => rmSync(root, { recursive: true, force: true }));
  await withCleanup(async () => {
    const a = installation(root, 'studio', 'world'), b = installation(root, 'press', mode);
    prepare?.(a, b);
    const starts = [start(a, b, resources, cleanup, expired.promise), start(b, a, resources, cleanup, expired.promise)] as const;
    const [host, other] = await Promise.all(starts).catch(async error => {
      expired.reject(error);
      await Promise.allSettled(starts); // Both starts must finish registering children before cleanup.
      throw error;
    });
    await Promise.race([proof(host, other, resources), expired.promise]);
  }, async () => {
    clearTimeout(deadline);
    await withCleanup(async () => {
      const closed = await Promise.allSettled(cleanup.map(close => close()));
      for (const result of closed) if (result.status === 'rejected') throw result.reason;
    }, () => resources.disposeAsync());
  });
}
