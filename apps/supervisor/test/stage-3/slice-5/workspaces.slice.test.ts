import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { canonicalJson, macOSLayout, type InstanceAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { ownerChallengeBytes, type OwnerChallenge, type DeviceOwnerChallenge } from '@rawdesk/contracts/owner';
import { connectLocal, connectSupervisor, socketDirectory, socketPath } from '@rawdesk/device-transport/local';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { expect, it } from 'vitest';
import { artifactDigest } from '../../../src/runtime/artifact-digest.js';
import { versionDirectory } from '../../../src/runtime/launcher.js';
import { installLocalIdentity } from '../../../src/start.js';

const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
const cli = createRequire(join(repo, 'apps/cli/package.json'));
const { runOwnerCli } = cli('./target/src/owner.js');
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return { privateKey, point: Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]) };
}

function installation(root: string, id: string, mode: 'company' | 'executor') {
  const home = join(root, id), instanceRoot = macOSLayout.instanceRoot(home, id), endpoint = { instanceRoot, instanceId: id };
  const address = installLocalIdentity(endpoint), company = { ...address, companyId: id };
  const workspace = join(home, 'docs'), control = keyPair(), device = keyPair();
  mkdirSync(workspace);
  writeFileSync(join(instanceRoot, 'test-device-key.pem'), device.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  writeFileSync(join(instanceRoot, 'instance-config.json'), JSON.stringify({ address, mode, kind: 'test' }));
  writeFileSync(join(instanceRoot, 'workspace-roots.json'), JSON.stringify([{ rootId: 'docs', ownerDeviceId: address.deviceId, localPath: workspace }]));
  writeFileSync(join(instanceRoot, 'owner-control.json'), JSON.stringify({ controlId: 'control-' + hash(control.point), publicKey: control.point.toString('base64') }));
  if (mode === 'company') {
    const path = macOSLayout.companyDatabase(instanceRoot, id);
    mkdirSync(dirname(path), { recursive: true });
    openCompanyDatabase({ company, path }).close();
  }
  const env = { HOME: home, PATH: process.env.PATH, RAWDESK_INSTANCE_MODE: mode, RAWDESK_NOFILE: '65536', RAWDESK_INSTANCE_ROOT: instanceRoot };
  return { id, endpoint, company, address, mode, workspace, env, control };
}

async function build(local: ReturnType<typeof installation>) {
  const { instanceRoot } = local.endpoint, stage = join(instanceRoot, 'staging');
  mkdirSync(join(stage, 'runtime/bin'), { recursive: true });
  mkdirSync(join(stage, 'bin'));
  copyFileSync(process.execPath, join(stage, 'runtime/bin/node'), constants.COPYFILE_FICLONE);
  writeFileSync(join(stage, 'bin/engine.js'), 'import ' + JSON.stringify(pathToFileURL(join(repo, 'apps/engine/target/src/main.js')).href));
  await promisify(execFile)('xcrun', ['clang', '-std=c17', '-O2', join(repo, 'packages/process-platform/native/macos/process-identity.c'),
    '-lproc', '-o', join(stage, 'bin/process-identity')]);
  cpSync(join(repo, 'presets'), join(stage, 'presets'), { recursive: true });
  const identity = { buildId: 'workspace-slice', artifactDigest: await artifactDigest(stage, {}) };
  const manifest = { build: identity, engineVersion: 1, platform: 'darwin', arch: process.arch, sourceRepository: 'fixture/rawdesk',
    sourceCommit: 'a'.repeat(40), sourceTree: 'b'.repeat(40) };
  const signer = keyPair(), bytes = Buffer.from(canonicalJson(manifest));
  writeFileSync(join(instanceRoot, 'build-public-key.x963'), signer.point);
  writeFileSync(join(stage, 'build-manifest.json'), JSON.stringify({ manifest, proof: { manifestDigest: hash(bytes),
    publicKeyRef: 'sha256:' + hash(signer.point), signature: sign('sha256', bytes, signer.privateKey).toString('base64') } }));
  const destination = join(instanceRoot, versionDirectory(identity));
  mkdirSync(dirname(destination), { recursive: true });
  renameSync(stage, destination);
  symlinkSync(versionDirectory(identity), join(instanceRoot, 'current'));
  return destination;
}

it.runIf(process.platform === 'darwin')('reads and transfers from the actual engine to an executor with no company database', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rawdesk-workspace-s3-13-')));
  const children: { child: ChildProcess; done: Promise<unknown> }[] = [];
  const sockets: string[] = [], stderr: string[] = [];
  const deadline = AbortSignal.timeout(18_000);
  const failure = Promise.withResolvers<never>();
  void failure.promise.catch(() => {});
  const stop = () => failure.reject(deadline.reason);
  deadline.addEventListener('abort', stop, { once: true });
  try {
    const kernel = join(root, 'boot-id.cjs');
    writeFileSync(kernel, `const child = require('node:child_process'), run = child.execFileSync;
child.execFileSync = (file,args,...rest) => file === '/usr/sbin/sysctl' && args?.join(' ') === '-n kern.bootsessionuuid'
  ? 'fixture-boot' : run(file,args,...rest);
require('node:module').syncBuiltinESMExports();`);
    const a = installation(root, 'workspace-a', 'company'), b = installation(root, 'workspace-b', 'executor');
    async function start(local: typeof a) {
      const { endpoint } = local;
      writeFileSync(join(endpoint.instanceRoot, 'pairing.json'), JSON.stringify({ host: '127.0.0.1', port: 0,
        loopback: true, ...(local.mode === 'company' ? { companyId: local.id } : { allowedCompanies: [a.company] }) }));
      const cwd = local.mode === 'company' ? await build(local) : endpoint.instanceRoot;
      sockets.push(socketDirectory(endpoint));
      const path = socketPath(endpoint, 'supervisor'), ready = Promise.withResolvers<void>();
      watchFile(path, { interval: 20 }, stat => { if (stat.isSocket()) ready.resolve(); });
      try {
        const child = spawn(process.execPath, ['--require', kernel, join(repo, 'apps/supervisor/target/src/main.js'), '--instance=' + local.id],
          { cwd, env: local.env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
        children.push({ child, done: new Promise(resolve => child.once('close', resolve)) });
        child.stderr?.on('data', data => stderr.push(String(data)));
        child.once('error', failure.reject);
        child.once('exit', () => failure.reject(Error(local.id + ' exited before proof completed')));
        if (existsSync(path)) ready.resolve();
        await Promise.race([ready.promise, failure.promise]);
        const client = await connectSupervisor(endpoint);
        const call = client.query as (request: WireCommandEnvelope) => Promise<any>;
        return { ...local, call };
      } finally { unwatchFile(path); }
    }
    const wire = (target: InstanceAddress, method: string, params: Record<string, unknown> = {}): WireCommandEnvelope =>
      ({ protocolMajor: 1, target, method, commandId: randomUUID(), params });
    const starts = [start(a), start(b)] as const;
    const [host, executor] = await Promise.all(starts).catch(async error => {
      failure.reject(error);
      await Promise.allSettled(starts);
      throw error;
    });
    const pair = async (local: typeof host, exchange: any) => runOwnerCli(['owner', 'pair', '--instance', local.id,
      ...(local.mode === 'company' ? ['--company', local.id] : []), '--params', JSON.stringify(exchange), '--expected-version', '0'],
    (id: string) => expect(id).toBe(local.id), {
      connectLocal: () => connectLocal(local.endpoint), connectSupervisor: () => connectSupervisor(local.endpoint),
      ensureOwnerRegistration: async () => {},
      signOwnerChallenge: async (_endpoint: unknown, challenge: OwnerChallenge | DeviceOwnerChallenge) =>
        ({ challenge, signature: sign('sha256', ownerChallengeBytes(challenge), local.control.privateKey).toString('base64') }),
    });
    await Promise.race([(async () => {
      const engine = await connectLocal(a.endpoint);
      const query = engine.query as (request: WireCommandEnvelope) => Promise<any>;
      const command = engine.command as (request: WireCommandEnvelope) => Promise<any>;
      const { port, self: peer } = await executor.call(wire(b.address, 'pairing.info'));
      const { code } = await executor.call(wire(b.address, 'pairing.offer'));
      const address = 'wss://127.0.0.1:' + port;
      const exchange = await host.call(wire(a.address, 'pairing.exchange', { address, peer, code, generation: 1 }));
      const { pending } = await executor.call(wire(b.address, 'pairing.info'));
      await pair(host, exchange);
      await pair(executor, pending.find((entry: typeof exchange) => entry.pairingId === exchange.pairingId));
      await host.call(wire(a.address, 'pairing.connect', { address, peer }));
      const source = { holder: b.address, rootId: 'docs', relativePath: '.' };
      const destination = { holder: a.address, rootId: 'docs', relativePath: '.' };
      const draft = join(b.workspace, 'draft.txt'), location = { ...source, relativePath: 'draft.txt' };
      writeFileSync(draft, 'source text\n');
      writeFileSync(join(b.workspace, 'unselected.txt'), 'unselected');
      const found = await promisify(execFile)(process.execPath, [join(repo, 'apps/cli/target/src/main.js'), 'workspaces', 'find',
        '--instance', a.id, '--target', JSON.stringify(b.address),
        '--params', JSON.stringify({ under: source, query: 'source text', match: 'content' })], { env: a.env, signal: deadline });
      expect(JSON.parse(found.stdout).entries).toMatchObject([{ location }]);
      const { revision: before, parent } = await query(wire(b.address, 'workspaces.read', { location }));
      const newLocation = { ...source, relativePath: 'copy.txt' };
      const created = await command(wire(b.address, 'workspaces.write', { location: newLocation, parent,
        writeMode: 'create', bytesBase64: Buffer.from('new text\n').toString('base64') }));
      expect(created.result.state).toBe('written');
      const after = created.result.current;
      expect((await query(wire(b.address, 'workspaces.diff', { before, after }))).patch).toContain('-source text\n+new text');
      const { revision } = await query(wire(b.address, 'workspaces.list', source));
      const transfer = wire(b.address, 'workspaces.transfer', { source: revision, destination, files: [after] });
      const receipt = await command(transfer);
      expect(receipt.result).toMatchObject({ state: 'received', received: { location: destination } });
      expect((await command(transfer)).result).toEqual(receipt.result);
      expect(readFileSync(join(a.workspace, 'copy.txt'), 'utf8')).toBe('new text\n');
      expect(readFileSync(draft, 'utf8')).toBe('source text\n');
      expect(existsSync(join(a.workspace, 'unselected.txt'))).toBe(false);
      expect(existsSync(join(b.endpoint.instanceRoot, 'companies'))).toBe(false);
      await expect(query(wire(b.address, 'organization.read'))).rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
    })(), failure.promise]);
  } catch (error) {
    throw new Error((error instanceof Error ? error.message : JSON.stringify(error)) + '\n' + stderr.join(''), { cause: error });
  } finally {
    deadline.removeEventListener('abort', stop);
    await Promise.all(children.map(async ({ child, done }) => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await done;
    }));
    for (const path of sockets) rmSync(path, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    for (const { child } of children) if (child.pid) expect(() => process.kill(-child.pid!, 0)).toThrow(/ESRCH/);
  }
}, 20_000);
