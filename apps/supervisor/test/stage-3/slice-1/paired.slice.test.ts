import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { canonicalJson, macOSLayout, type WireCommandEnvelope } from '@rawdesk/contracts/base';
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
  const { privateKey: key, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return { key, point: Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]) };
}
function installation(root: string, id: string, mode: 'company' | 'executor') {
  const home = join(root, id), instanceRoot = macOSLayout.instanceRoot(home, id), endpoint = { instanceRoot, instanceId: id };
  const address = installLocalIdentity(endpoint);
  const company = { ...address, companyId: id };
  const tls = keyPair(), control = keyPair();
  writeFileSync(join(instanceRoot, 'test-device-key.pem'), tls.key.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  writeFileSync(join(instanceRoot, 'instance-config.json'), JSON.stringify({ address, mode, kind: 'test' }));
  writeFileSync(join(instanceRoot, 'owner-control.json'), JSON.stringify({ controlId: 'control-' + hash(control.point), publicKey: control.point.toString('base64') }));
  if (mode === 'company') {
    const path = macOSLayout.companyDatabase(instanceRoot, id);
    mkdirSync(dirname(path), { recursive: true }); openCompanyDatabase({ company, path }).close();
  }
  const env = { HOME: home, PATH: process.env.PATH, RAWDESK_INSTANCE_MODE: mode, RAWDESK_NOFILE: '65536', RAWDESK_INSTANCE_ROOT: instanceRoot };
  return { id, mode, endpoint, address, company, ownerKey: control.key, env, sockets: socketDirectory(endpoint) };
}
async function version(local: ReturnType<typeof installation>) {
  const root = local.endpoint.instanceRoot, staging = join(root, 'staging');
  mkdirSync(join(staging, 'runtime/bin'), { recursive: true }); mkdirSync(join(staging, 'bin'));
  copyFileSync(process.execPath, join(staging, 'runtime/bin/node'), constants.COPYFILE_FICLONE);
  writeFileSync(join(staging, 'bin/engine.js'), 'import ' + JSON.stringify(pathToFileURL(join(repo, 'apps/engine/target/src/main.js')).href));
  await promisify(execFile)('/usr/bin/xcrun', ['clang', '-std=c17', '-O2', join(repo, 'packages/process-platform/native/macos/process-identity.c'), '-lproc', '-o', join(staging, 'bin/process-identity')]);
  cpSync(join(repo, 'presets'), join(staging, 'presets'), { recursive: true });
  const build = { buildId: 'paired', artifactDigest: await artifactDigest(staging, {}) };
  const manifest = {
    build, engineVersion: 1, platform: 'darwin', arch: process.arch, sourceRepository: 'fixture/rawdesk',
    sourceCommit: 'a'.repeat(40), sourceTree: 'b'.repeat(40)
  };
  const mac = keyPair(), bytes = Buffer.from(canonicalJson(manifest));
  writeFileSync(join(root, 'build-public-key.x963'), mac.point);
  writeFileSync(join(staging, 'build-manifest.json'), JSON.stringify({
    manifest, proof: {
      manifestDigest: hash(bytes),
      publicKeyRef: 'sha256:' + hash(mac.point), signature: sign('sha256', bytes, mac.key).toString('base64')
    }
  }));
  const directory = join(root, versionDirectory(build));
  mkdirSync(dirname(directory), { recursive: true }); renameSync(staging, directory); symlinkSync(versionDirectory(build), join(root, 'current'));
  return directory;
}

it.skipIf(process.platform !== 'darwin')('pairs real company writers and an empty Mac executor through owner CLI, reads, subscribes and revokes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-s3-'));
  // The Mac sandbox denies this host identifier. Model one boot across all fixture processes.
  const kernel = join(root, 'boot-id.cjs');
  writeFileSync(kernel, `const child = require('node:child_process'), run = child.execFileSync;
child.execFileSync = (file,args,...rest) => file === '/usr/sbin/sysctl' && args?.join(' ') === '-n kern.bootsessionuuid'
  ? 'fixture-boot' : run(file,args,...rest);
require('node:module').syncBuiltinESMExports();`);
  const children: ChildProcess[] = [], sockets: string[] = [], enginePids: number[] = [];
  const lifetime = new AbortController(), exits = Promise.withResolvers<never>();
  void exits.promise.catch(() => { });
  const deadline = setTimeout(() => exits.reject(Error('No Slice-1 progress before deadline')), 16_000);
  const stderr: string[] = [];
  try {
    const a = installation(root, 'host-a', 'company'), b = installation(root, 'host-b', 'company'), c = installation(root, 'exec-c', 'executor');
    const setup = async (local: typeof a) => {
      sockets.push(local.sockets);
      const settings = { host: '127.0.0.1', port: 0, loopback: true, ...(local.mode === 'company' ? { companyId: local.id } : { allowedCompanies: [a.company] }) };
      writeFileSync(join(local.endpoint.instanceRoot, 'pairing.json'), JSON.stringify(settings));
      const cwd = local.mode === 'company' ? await version(local) : local.endpoint.instanceRoot;
      const path = socketPath(local.endpoint, 'supervisor'), ready = Promise.withResolvers<void>();
      watchFile(path, { interval: 20 }, stat => { if (stat.isSocket()) ready.resolve(); });
      try {
        const child = spawn(process.execPath, ['--require', kernel, join(repo, 'apps/supervisor/target/src/main.js'), '--instance=' + local.id],
          { env: local.env, cwd, stdio: ['ignore', 'ignore', 'pipe'] });
        children.push(child); child.stderr.on('data', data => stderr.push(String(data)));
        child.once('error', exits.reject); child.once('exit', () => exits.reject(Error(local.id + ' exited')));
        if (existsSync(path)) ready.resolve();
        await Promise.race([ready.promise, exits.promise]);
        if (local.mode === 'company') await Promise.race([connectLocal(local.endpoint), exits.promise]);
        const client = await connectSupervisor(local.endpoint);
        const query = client.query as (wire: WireCommandEnvelope) => Promise<any>;
        const control = (method: string, params: Record<string, unknown> = {}) =>
          query({ method: 'pairing.' + method, target: local.address, params, commandId: randomUUID(), protocolMajor: 1 });
        return { ...local, pid:child.pid!, client, control, info: await control('info') };
      } finally { unwatchFile(path); }
    };
    const [A, B, C] = await Promise.all([setup(a), setup(b), setup(c)]);
    async function owner(local: typeof A, operation: string, params: unknown, expected: number) {
      return runOwnerCli(['owner', operation, '--instance', local.id, ...(local.mode === 'company' ? ['--company', local.id] : []),
        '--params', JSON.stringify(params), '--expected-version', String(expected)], (id: string) => expect(id).toBe(local.id), {
        connectLocal: () => connectLocal(local.endpoint), connectSupervisor: () => connectSupervisor(local.endpoint),
        ensureOwnerRegistration: async () => { }, signOwnerChallenge: async (_ep: unknown, challenge: OwnerChallenge | DeviceOwnerChallenge) =>
          ({ challenge, signature: sign('sha256', ownerChallengeBytes(challenge), local.ownerKey).toString('base64') }),
      });
    }
    async function scenario(remote: typeof B) {
      const url = 'wss://127.0.0.1:' + remote.info.port, peer = remote.info.self;
      const offered = await promisify(execFile)(process.execPath,
        [join(repo, 'apps/cli/target/src/main.js'), 'devices', 'offer', '--instance', remote.id], { env: remote.env, signal: lifetime.signal });
      const { code } = JSON.parse(offered.stdout);
      expect(await A.control('discover', { addresses: [url] })).toEqual([{ address: url, peer }]);
      const engine = await connectLocal(A.endpoint);
      const command = engine.command as (wire: WireCommandEnvelope) => Promise<any>;
      const located = await command({ method: 'devices.attachVm', target: A.company, params: { address: url }, protocolMajor: 1, commandId: randomUUID() });
      expect(located.result).toEqual(peer);
      await expect(A.control('exchange', { address: url, peer: { ...peer, fingerprint: '0'.repeat(64) }, code, generation: 1 }))
        .rejects.toMatchObject({ error: { code: 'PEER_IDENTITY_MISMATCH' } });
      const exchange = await A.control('exchange', { address: url, peer, code, generation: 1 });
      const inbound = (await remote.control('info')).pending.find((x: any) => x.pairingId === exchange.pairingId);
      expect(inbound.subject.peer).toEqual(A.info.self);
      expect((await owner(A, 'pair', exchange, 0)).result.version).toBe(1);
      expect((await owner(remote, 'pair', inbound, 0)).result.version).toBe(1);
      const query = engine.query as (wire: WireCommandEnvelope) => Promise<any>;
      const queryStatus = () => query({ method: 'devices.status', target: A.company, params: { peer: remote.address }, commandId: randomUUID(), protocolMajor: 1 });
      const before = await queryStatus();
      expect(before.devices).toMatchObject([{ state: 'unknown', reason: 'connectionNotObserved' }]);
      await A.control('connect', { address: url, peer });
      const changes = engine.subscribe({
        method: 'activity.subscribe', target: A.company, params: { afterSequence: before.position.watermark },
        protocolMajor: 1, commandId: randomUUID()
      })[Symbol.asyncIterator]();
      try {
        for (; ;) {
          const change = await changes.next();
          expect(change.done).toBeFalsy();
          if (change.value.kind !== 'devices.changed') continue;
          expect(change.value.data).toMatchObject({ peer, state: 'online', connectionGeneration: 2 });
          const after = await queryStatus();
          expect(after.position.watermark).toBeGreaterThanOrEqual(change.value.commitSequence);
          expect(after.devices[0].observedAtMs).toBe(change.value.data.observedAtMs);
          break;
        }
      } finally { await changes.return?.(); }
      const subscription = A.client.subscribe as (wire: WireCommandEnvelope) => AsyncIterable<any>;
      const iterator = subscription({ method: 'pairing.watchStatus', target: A.address, params: { peer }, commandId: randomUUID(), protocolMajor: 1 })[Symbol.asyncIterator]();
      try {
        expect((await iterator.next()).value.devices).toMatchObject([{ peer: A.info.self, state: 'online', connectionGeneration: 2 }]);
        const args = ['devices', 'capabilities', '--instance', A.id, '--target', JSON.stringify(remote.address)];
        const result = await promisify(execFile)(process.execPath, [join(repo, 'apps/cli/target/src/main.js'), ...args], { env: A.env, signal: lifetime.signal });
        expect(JSON.parse(result.stdout)).toMatchObject({ address: remote.address, nativeVmEmbedding: false });
        const wrong = { ...remote.address, companyId: remote.mode === 'executor' ? A.company.companyId : 'wrong' };
        const read = A.client.query as (wire: WireCommandEnvelope) => Promise<any>;
        await expect(read({ method: 'devices.status', target: wrong, params: {}, commandId: randomUUID(), protocolMajor: 1 })).rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
        const observation = await A.control('probe', { peer });
        expect(observation.availableMemoryBytes).toBeGreaterThan(0);
        expect((await owner(remote, 'unpair', { subject: { ...inbound.subject, connectionGeneration: 2 } }, 1)).result.version).toBe(2);
        await expect(read({ method: 'devices.capabilities', target: remote.address, params: {}, commandId: randomUUID(), protocolMajor: 1 })).rejects.toMatchObject({ error: { code: expect.stringMatching(/^(HOST_OFFLINE|ACCESS_DENIED)$/) } });
      } finally { await iterator.return?.(); }
    }
    await Promise.race([(async () => {
      await scenario(B); await scenario(C);
      await expect(connectLocal(C.endpoint)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
      const snapshot = await promisify(execFile)(join(A.endpoint.instanceRoot,'current/bin/process-identity'));
      const processes = JSON.parse(snapshot.stdout) as {pid:number;parentPid:number}[];
      expect(processes.filter(p => p.parentPid === C.pid)).toHaveLength(0);
      for (const host of [A,B]) {
        const running = processes.filter(p => p.parentPid === host.pid);
        expect(running).toHaveLength(1);
        enginePids.push(running[0]!.pid);
      }
      expect(readdirSync(C.endpoint.instanceRoot, { recursive: true }).some(file => String(file).endsWith('company.sqlite'))).toBe(false);
      expect(existsSync(join(C.endpoint.instanceRoot, 'companies'))).toBe(false);
    })(), exits.promise]);
  } catch (error) { throw new Error((error instanceof Error ? error.message : JSON.stringify(error)) + '\n' + stderr.join(''), { cause: error }); }
  finally {
    clearTimeout(deadline); lifetime.abort();
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = once(child, 'close'); child.kill(); await done;
    }));
    for (const path of sockets) rmSync(path, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    for (const pid of [...children.flatMap(child => child.pid ?? []),...enginePids])
      expect(() => process.kill(pid,0)).toThrow(expect.objectContaining({code:'ESRCH'}));
  }
}, 20_000);
