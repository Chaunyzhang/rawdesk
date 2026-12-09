import { spawn, execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, vi } from 'vitest';
import { canonicalJson, platformLayout, type InstanceAddress, type RoleAddress, type WireCommandEnvelope, type WorldAddress } from '@rawdesk/contracts/base';
import { ownerChallengeBytes } from '@rawdesk/contracts/owner';
import { connectLocal, connectSupervisor, socketDirectory } from '@rawdesk/device-transport/local';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { business, fixture, studio } from '../stage-2/task-4/fixture.js';

// Two independent instance roots on one machine: a world host and an executor, each run by the official supervisor
// and engine from its own home, paired over loopback. Owner commands go through the public CLI. The executor runs
// the memory vendor for three drivers; the world host can run it locally as well.
const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const load = (path: string) => import(pathToFileURL(join(checkout, path)).href);
const run = promisify(execFile);
const layout = platformLayout();
const vendorScript = fileURLToPath(new URL('./memory-vendor.cjs', import.meta.url));
export const drivers = ['codex', 'claude', 'agy'] as const;
export type Driver = typeof drivers[number];
const capacity = { model: 'remote-model', contextTokens: 1000000, outputReserveTokens: 1000, estimateMarginTokens: 500 };

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return { privateKey, point: Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]) };
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

type Site = ReturnType<typeof installation>;
function installation(root: string, address: InstanceAddress, mode: 'world' | 'executor', installLocalIdentity: (endpoint: object, device: string) => unknown) {
  const home = join(root, mode), instanceRoot = layout.instanceRoot(home, address.instanceId);
  const endpoint = { instanceRoot, instanceId: address.instanceId };
  installLocalIdentity(endpoint, address.deviceId);
  const control = keyPair(), device = keyPair(), docs = join(home, 'docs');
  mkdirSync(docs);
  writeFileSync(join(instanceRoot, 'test-device-key.pem'), device.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  writeFileSync(join(instanceRoot, 'instance-config.json'), JSON.stringify({ address, mode, kind: 'test' }));
  writeFileSync(join(instanceRoot, 'owner-control.json'), JSON.stringify({ controlId: 'control-' + hash(control.point), publicKey: control.point.toString('base64') }));
  const roots = [{ rootId: 'docs', ownerDeviceId: address.deviceId, localPath: docs },
    ...(mode === 'world' ? ['office', 'studio', 'repo', 'shop'].map(rootId => ({ rootId, ownerDeviceId: address.deviceId, localPath: docs })) : [])];
  writeFileSync(join(instanceRoot, 'workspace-roots.json'), JSON.stringify(roots));
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
    RAWDESK_NOFILE: '65536', RAWDESK_HANDLE_CAPACITY: '65536', RAWDESK_INSTANCE_MODE: mode, RAWDESK_INSTANCE_ROOT: instanceRoot };
  return { id: address.instanceId, address, mode, home, endpoint, instanceRoot, env, control };
}

// Accounts named after their driver. Each has its own vendor directory under the site's home.
function installAccounts(site: Site, bin: string, claudeVersion: string) {
  const executable = join(bin, 'vendor');
  writeFileSync(executable, '#!' + process.execPath + '\nrequire(' + JSON.stringify(vendorScript) + ');\n', { mode: 0o700 });
  const accounts = Object.fromEntries(drivers.map(driverId => {
    const configDir = join(site.home, 'vendor-' + driverId);
    mkdirSync(configDir);
    return [driverId, { executable, configDir, driverId, driverVersion: driverId === 'claude' ? claudeVersion : 'observed-1',
      authMode: 'subscription', currency: 'USD', estimatedMicros: 5, estimateSource: 'memory-fixture', windows: [], contextCapacity: capacity, ...(driverId === 'agy' && { sharedRoot: configDir }) }];
  }));
  writeFileSync(join(site.instanceRoot, 'execution.json'), JSON.stringify({ accounts }));
}

// The guardian is the supervisor entry with the same sandbox stand-ins as the in-process slices: a fixed boot ID
// (the tree proxy reads it through boot-probe), fixed kernel limits and free memory. It records every process
// the supervisor starts, and gives the engine a clock the test can move forward.
function guardian(site: Site) {
  const clock = join(site.instanceRoot, 'proof-clock'), preload = join(site.instanceRoot, 'proof-clock.cjs');
  writeFileSync(clock, '0');
  writeFileSync(preload, `// Real time plus an offset the test moves forward. Timers of a second or more follow the offset:
// moving it runs the timers that became due, logs their delays, then acknowledges the offset.
const { appendFileSync, readFileSync, watchFile } = require('node:fs');
const file = ${JSON.stringify(clock)};
const read = () => Number(readFileSync(file, 'utf8')) || 0;
const real = Date.now;
let offset = read();
Date.now = () => real() + offset;
const timers = new Map(), set = globalThis.setTimeout, clear = globalThis.clearTimeout;
globalThis.setTimeout = function (callback, delay, ...args) {
  if (typeof callback !== 'function' || !(delay >= 1000)) return set(callback, delay, ...args);
  const timer = set(() => { timers.delete(timer); callback(...args); }, delay);
  timers.set(timer, { due: Date.now() + delay, delay, run() { clear(timer); timers.delete(timer); callback(...args); } });
  return timer;
};
globalThis.clearTimeout = timer => { timers.delete(timer); return clear(timer); };
watchFile(file, { interval: 10, persistent: false }, () => {
  const next = read();
  if (next === offset) return;
  offset = next;
  for (const entry of [...timers.values()]) if (entry.due <= Date.now()) {
    appendFileSync(file + '-fired', entry.delay + '\\n');
    entry.run();
  }
  appendFileSync(file + '-ack', offset + '\\n');
});
`);
  const wrapper = join(site.instanceRoot, 'guardian.mjs');
  const entry = pathToFileURL(join(checkout, 'apps/supervisor/target/src/main.js')).href;
  writeFileSync(wrapper, `import child from 'node:child_process';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { appendFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
const root = ${JSON.stringify(site.instanceRoot)};
const record = (name, pid) => pid && appendFileSync(join(root, 'proof-children'), pid + ' ' + name + '\\n');
const fork = child.fork;
child.fork = (file, ...rest) => {
  const engine = basename(file) === 'engine.js';
  if (engine) {
    let options = rest.at(-1);
    if (!options || typeof options !== 'object' || Array.isArray(options)) rest.push(options = {});
    options.execArgv = [...(options.execArgv ?? process.execArgv), '--require', ${JSON.stringify(preload)}];
  }
  const forked = fork(file, ...rest);
  record(basename(file), forked.pid);
  if (engine && forked.pid) writeFileSync(join(root, 'proof-engine.pid'), String(forked.pid));
  return forked;
};
const spawnChild = child.spawn;
child.spawn = (command, ...rest) => {
  const options = rest.find(item => item && typeof item === 'object' && !Array.isArray(item));
  if (typeof command === 'string' && command.endsWith('/rawdesk-tree-proxy') && options?.env)
    options.env = { ...options.env, DYLD_INSERT_LIBRARIES: join(dirname(command), 'boot-probe.dylib') };
  const spawned = spawnChild(command, ...rest);
  record(basename(String(command)), spawned.pid);
  return spawned;
};
const runSync = child.execFileSync;
child.execFileSync = (file, args, ...rest) => file === '/usr/sbin/sysctl' && args?.join(' ') === '-n kern.bootsessionuuid'
  ? 'fixture-boot' : runSync(file, args, ...rest);
const exec = child.execFile, execAsync = promisify(exec);
const wrapped = function (...args) { return exec.apply(this, args); };
Object.defineProperty(wrapped, promisify.custom, { value(file, args, ...rest) {
  if (file === '/usr/sbin/sysctl' && args?.[1] === 'kern.bootsessionuuid') return Promise.resolve({ stdout: 'fixture-boot', stderr: '' });
  if (file === '/usr/sbin/sysctl' && args?.[1] === 'kern.maxproc') return Promise.resolve({ stdout: '20000\\n200000\\n2000', stderr: '' });
  return execAsync(file, args, ...rest);
} });
child.execFile = wrapped;
os.freemem = () => 1024 ** 3;
syncBuiltinESMExports();
process.once('message', () => process.disconnect());
process.once('disconnect', () => {
  if (process.listenerCount('SIGTERM') === 0) process.exit(0);
  process.emit('SIGTERM');
});
await import(${JSON.stringify(entry)});`);
  return { wrapper, clock };
}

function signal(pid: number, value: 0 | 'SIGKILL') {
  try { process.kill(pid, value); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
}

export async function live(proof: (nodes: Live) => Promise<void>, timeoutMs = 27_000) {
  const [{ installLocalIdentity }, { artifactDigest }, { versionDirectory, selectDirectory }, { cachedProgram, installApprovalPrograms },
    { readInventory }] = await Promise.all(['apps/supervisor/src/start.ts', 'apps/supervisor/src/runtime/artifact-digest.ts',
    'apps/supervisor/src/runtime/launcher.ts', 'apps/supervisor/test/stage-3/slice-7/approval-programs.ts', 'apps/supervisor/src/inventory.ts'].map(load));
  const { runOwnerCli } = createRequire(join(checkout, 'apps/cli/package.json'))('./target/src/owner.js');
  const claudeVersion = createRequire(join(checkout, 'apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk').claudeDriverVersion as string;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-g18-live-')));
  const world: WorldAddress = { ...fixtureWorld };
  const sites = [installation(root, { deviceId: world.deviceId, instanceId: world.instanceId }, 'world', installLocalIdentity),
    installation(root, { deviceId: 'worker', instanceId: 'blue' }, 'executor', installLocalIdentity)] as const;
  const [w, x] = sites;
  const running = new Map<Site, { child: ReturnType<typeof spawn>; exited: Promise<unknown>; stderr: string[] }>();
  const deadline = AbortSignal.timeout(timeoutMs);
  let generation = 1, pairedPeer: unknown, pairedAddress = '';

  // The world database starts with the seeded organization of the in-process fixtures.
  const database = layout.worldDatabase(w.instanceRoot, world.worldId);
  mkdirSync(dirname(database), { recursive: true });
  fixture(openWorldDatabase({ path: database, world })).db.close();

  // The world host runs a signed version directory. The executor runs from its instance root.
  async function build(site: Site) {
    const stage = join(site.instanceRoot, 'staging'), bin = join(stage, 'bin');
    const node = join(stage, layout.versionFiles.node);
    mkdirSync(dirname(node), { recursive: true });
    mkdirSync(bin, { recursive: true });
    await copyFile(process.execPath, node, constants.COPYFILE_FICLONE);
    writeFileSync(join(bin, 'engine.js'), 'await import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/engine/target/src/main.js')).href) + ');');
    programs(bin);
    cpSync(join(checkout, 'presets'), join(stage, 'presets'), { recursive: true });
    const format = { artifactDigestFormat: 'portable-v2' as const,
      executablePaths: [layout.versionFiles.node, 'bin/process-identity', 'bin/rawdesk-tree-proxy', 'bin/vendor'] };
    const identity = { buildId: 'g18-proof', artifactDigest: await artifactDigest(stage, format) };
    const manifest = { build: identity, engineVersion: 1, platform: process.platform, arch: process.arch, ...format,
      sourceRepository: 'fixture/rawdesk', sourceCommit: 'a'.repeat(40), sourceTree: 'b'.repeat(40) };
    const signer = keyPair(), bytes = Buffer.from(canonicalJson(manifest));
    writeFileSync(join(site.instanceRoot, 'build-public-key.x963'), signer.point);
    writeFileSync(join(stage, 'build-manifest.json'), JSON.stringify({ manifest, proof: { manifestDigest: hash(bytes),
      publicKeyRef: 'sha256:' + hash(signer.point), signature: sign('sha256', bytes, signer.privateKey).toString('base64') } }));
    const destination = join(site.instanceRoot, versionDirectory(identity));
    mkdirSync(dirname(destination), { recursive: true });
    renameSync(stage, destination);
    await selectDirectory(site.instanceRoot, identity);
    return destination;
  }
  function programs(bin: string) {
    installApprovalPrograms(checkout, bin);
    copyFileSync(cachedProgram(checkout, 'rawdesk-file-publish'), join(bin, 'rawdesk-file-publish'));
    writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href) + ');');
    writeFileSync(join(bin, 'vendor'), '#!' + process.execPath + '\nrequire(' + JSON.stringify(vendorScript) + ');\n', { mode: 0o700 });
  }
  const versionRoots = new Map<Site, string>();
  const clocks = new Map(sites.map(site => [site, guardian(site)]));
  for (const site of sites) writeFileSync(join(site.instanceRoot, 'pairing.json'), JSON.stringify({ host: '127.0.0.1', port: 0, loopback: true,
    ...(site.mode === 'world' ? { worldId: world.worldId } : { allowedWorlds: [world] }) }));

  async function start(site: Site) {
    const cwd = versionRoots.get(site)!;
    const child = spawn(process.execPath, [clocks.get(site)!.wrapper, '--instance=' + site.id], {
      cwd, env: site.env, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const exited = once(child, 'exit'), stderr: string[] = [];
    child.stderr?.on('data', part => stderr.push(String(part)));
    running.set(site, { child, exited, stderr });
    const died = exited.then(() => { throw Error(site.id + ' exited\n' + stderr.join('')); });
    void died.catch(() => {});
    await Promise.race([vi.waitFor(() => connectSupervisor(site.endpoint), { timeout: 8000, interval: 20 }), died]);
    if (site.mode === 'world') await Promise.race([vi.waitFor(() => connectLocal(site.endpoint), { timeout: 8000, interval: 20 }), died]);
  }
  // Stop a supervisor as the launcher does. Its hosts and vendor trees stay; the engine is stopped with it.
  async function stop(site: Site) {
    const current = running.get(site);
    if (!current) return;
    running.delete(site);
    const { child, exited } = current;
    if (child.exitCode === null && child.signalCode === null) {
      if (child.connected) child.send('stop', () => {});
      const grace = new Promise(resolve => setTimeout(resolve, 3000).unref());
      await Promise.race([exited, grace]);
      if (child.exitCode === null && child.signalCode === null) signal(-child.pid!, 'SIGKILL');
      await exited;
    }
    const engine = join(site.instanceRoot, 'proof-engine.pid');
    if (existsSync(engine)) {
      const pid = Number(readFileSync(engine, 'utf8'));
      if (signal(pid, 0)) {
        await vi.waitFor(() => expect(signal(pid, 0)).toBe(false), { timeout: 3000, interval: 20 }).catch(() => signal(pid, 'SIGKILL'));
      }
      rmSync(engine);
    }
  }
  const call = async (site: Site, method: string, params: Record<string, unknown> = {}) =>
    ((await connectSupervisor(site.endpoint)).query as (wire: WireCommandEnvelope) => Promise<any>)(wire(site.address, method, params));
  // The executor listens on a new loopback port after each start; the world host connects to the current one.
  async function connectPeer() {
    pairedAddress = 'wss://127.0.0.1:' + (await call(x, 'pairing.info')).port;
    await call(w, 'pairing.connect', { address: pairedAddress, peer: pairedPeer, generation: ++generation });
  }
  async function pair() {
    const { port, self: peer } = await call(x, 'pairing.info');
    pairedAddress = 'wss://127.0.0.1:' + port;
    pairedPeer = peer;
    const { code } = await call(x, 'pairing.offer');
    const exchange = await call(w, 'pairing.exchange', { address: pairedAddress, peer, code, generation: 1 });
    const { pending } = await call(x, 'pairing.info');
    const approve = (site: Site, request: unknown) => runOwnerCli(['owner', 'pair', '--instance', site.id,
      ...(site.mode === 'world' ? ['--world', world.worldId] : []), '--params', JSON.stringify(request), '--expected-version', '0'],
    (id: string) => expect(id).toBe(site.id), {
      connectLocal: () => connectLocal(site.endpoint), connectSupervisor: () => connectSupervisor(site.endpoint),
      ensureOwnerRegistration: async () => {},
      signOwnerChallenge: async (_: unknown, challenge: Parameters<typeof ownerChallengeBytes>[0]) =>
        ({ challenge, signature: sign('sha256', ownerChallengeBytes(challenge), site.control.privateKey as KeyObject).toString('base64') }),
    });
    await approve(w, exchange);
    await approve(x, pending.find((item: { pairingId: string }) => item.pairingId === exchange.pairingId));
    await connectPeer();
  }

  async function cleanup() {
    await Promise.allSettled(sites.map(stop));
    const pids = new Set<number>();
    for (const site of sites) {
      const file = join(site.instanceRoot, 'proof-children');
      if (existsSync(file)) for (const line of readFileSync(file, 'utf8').trim().split('\n')) if (line) pids.add(Number(line.split(' ')[0]));
      for (const entry of await readInventory(site.instanceRoot).catch(() => []))
        for (const process of [entry.agent, entry.proxy]) if (process?.pid) pids.add(process.pid);
    }
    for (const site of sites) for (const name of readdirSync(site.home).filter(name => name.startsWith('vendor-'))) {
      const events = join(site.home, name, 'vendor-events');
      if (existsSync(events)) for (const line of readFileSync(events, 'utf8').trim().split('\n')) pids.add(JSON.parse(line).pid);
    }
    for (const pid of pids) signal(pid, 'SIGKILL');
    await vi.waitFor(() => { for (const pid of pids) expect(signal(pid, 0), 'process ' + pid).toBe(false); }, { timeout: 3000, interval: 20 });
    for (const site of sites) rmSync(socketDirectory(site.endpoint), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }

  try {
    versionRoots.set(w, await build(w));
    const executorBin = join(x.instanceRoot, 'bin');
    mkdirSync(executorBin);
    programs(executorBin);
    versionRoots.set(x, x.instanceRoot);
    installAccounts(x, executorBin, claudeVersion);
    installAccounts(w, join(versionRoots.get(w)!, 'bin'), claudeVersion);
    await Promise.all(sites.map(start));
    await pair();
    const nodes = liveNodes({ world, w, x, start, stop, connectPeer, deadline, clock: clocks.get(w)!.clock, readInventory });
    await Promise.race([proof(nodes), new Promise<never>((_, reject) => deadline.addEventListener('abort',
      () => reject(Error('Live proof timed out\n' + [...running.values()].flatMap(entry => entry.stderr).join(''))), { once: true }))]);
  } finally { await cleanup(); }
}

const fixtureWorld: WorldAddress = { deviceId: 'mac', instanceId: 'instance', worldId: 'studio' };
export function wire(target: object, method: string, params: Record<string, unknown> = {}, commandId: string = randomUUID()) {
  return { protocolMajor: 1, target, method, commandId, params } as WireCommandEnvelope;
}

function liveNodes(p: { world: WorldAddress; w: Site; x: Site; start(site: Site): Promise<void>; stop(site: Site): Promise<void>;
  connectPeer(): Promise<void>; deadline: AbortSignal; clock: string; readInventory(root: string): Promise<any[]> }) {
  const { world, w, x } = p;
  const database = layout.worldDatabase(w.instanceRoot, world.worldId);
  const executor = x.address;
  const reader = () => new DatabaseSync(database, { readOnly: true });
  function rows(domain: string) {
    const db = reader();
    try {
      return db.prepare('SELECT id, version, value_json FROM current_rows WHERE domain=? ORDER BY commit_sequence').all(domain)
        .map(row => ({ id: String(row.id), version: Number(row.version), value: JSON.parse(String(row.value_json)) }));
    } finally { db.close(); }
  }
  const row = (domain: string, id: string) => rows(domain).find(entry => entry.id === id)?.value;
  async function cli<T = any>(words: string[], target: object, params: object, options: { commandId?: string; expectedVersion?: number } = {}): Promise<T> {
    const { stdout } = await run(process.execPath, [join(checkout, 'apps/cli/target/src/main.js'), ...words, '--instance', w.id,
      '--target', JSON.stringify(target), '--params', JSON.stringify(params), ...(options.commandId ? ['--command-id', options.commandId] : []),
      ...(options.expectedVersion === undefined ? [] : ['--expected-version', String(options.expectedVersion)])], { env: w.env, timeout: 8000 })
      // A failed receipt is still the command's answer; the CLI prints it and exits non-zero.
      .catch((error: Error & { stdout?: string; stderr?: string }) => {
        if (!error.stdout?.trim()) throw Object.assign(error, { message: error.message + '\n' + error.stderr }); return { stdout: error.stdout }; });
    return JSON.parse(stdout);
  }
  const vendorDir = (site: Site, driver: Driver) => join(site.home, 'vendor-' + driver);
  const until = <T>(assert: () => T | Promise<T>, timeout = 10_000, interval = 20) => vi.waitFor(assert, { timeout, interval });
  const replies = (role: RoleAddress) => rows('execution.finalEvidence')
    .filter(entry => entry.value.kind === 'reply' && entry.value.round.role.roleId === role.roleId).map(entry => entry.value);
  async function send(role: RoleAddress, body: string, messageId: string = randomUUID()) {
    const receipt = await cli(['conversation', 'send'], world, { ...business('a'), conversationId: 'desk/' + role.roleId, messageId, body,
      recipients: [role], workspace: studio });
    expect(receipt).toMatchObject({ status: 'received' });
    return messageId;
  }
  return {
    world, executor, w, x, rows, row, cli, until,
    // The owner's command through the public CLI. Status reads use the CLI's own occupancy status words.
    status: async (role: RoleAddress, handoffId?: string) => JSON.parse((await run(process.execPath, [join(checkout, 'apps/cli/target/src/main.js'),
      'occupancy', 'status', '--instance', w.id, '--world', world.worldId, '--role', role.roleId, ...(handoffId ? ['--handoff', handoffId] : [])],
    { env: w.env, timeout: 8000 })).stdout),
    async registerAccount(driver: Driver, execution: InstanceAddress = executor) {
      const receipt = await cli(['occupancy', 'register-account'], world, { execution, driverId: driver, configRef: driver, authMode: 'subscription' });
      expect(receipt).toMatchObject({ status: 'applied' });
      return String(receipt.result.accountRef);
    },
    async spawn(accountRef: string, driver: Driver, execution: InstanceAddress = executor, displayName = 'Memory worker') {
      const receipt = await cli(['organization', 'spawn-worker'], { ...world, roleId: 'editor' }, { ...execution,
        workspace: { ownerDeviceId: execution.deviceId, rootId: 'docs', relativePath: '.' },
        selection: { accountRef, driverId: driver, model: 'remote-model' }, displayName, presetRoleKey: 'editor' });
      expect(receipt).toMatchObject({ status: 'applied' });
      return receipt.result.role as RoleAddress;
    },
    send, replies,
    // One letter through the CLI, answered by one round. Returns that round's attempt, vendor handle and reply.
    async round(role: RoleAddress, body: string) {
      const before = replies(role).length;
      const messageId = await send(role, body);
      const reply = await until(() => {
        const all = replies(role);
        expect(all.length).toBe(before + 1);
        return all.at(-1)!;
      }, 15_000);
      const id = reply.round.attemptId as string;
      return { messageId, id, reply: reply.body as string, attempt: row('occupancy.attempt', id), handle: row('execution.vendorRound', id) };
    },
    // The vendor's own log of processes, sessions and turns for one account directory.
    events(driver: Driver, site: Site = x): Record<string, any>[] {
      const file = join(vendorDir(site, driver), 'vendor-events');
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    },
    vendorDir,
    mode(driver: Driver, value: string, site: Site = x) { writeFileSync(join(vendorDir(site, driver), 'mode'), value); },
    release(driver: Driver, site: Site = x) { appendFileSync(join(vendorDir(site, driver), 'release'), ''); },
    // The executor's own record of one launch, kept as evidence after rejection or retirement.
    launchRecord(launchId: string) {
      const dir = join(x.instanceRoot, 'peer-launches');
      const name = existsSync(dir) ? readdirSync(dir).find(file => readFileSync(join(dir, file), 'utf8').includes(launchId)) : undefined;
      return name && JSON.parse(readFileSync(join(dir, name), 'utf8'));
    },
    inventory: (site: Site = x) => p.readInventory(site.instanceRoot),
    async live(entry: { agent?: { pid: number }; proxy?: { pid: number } }) {
      return [entry.agent, entry.proxy].some(process => process && signal(process.pid, 0));
    },
    // Restart a whole supervisor with its engine. The world host then reconnects to the executor.
    async restart(site: Site) {
      await p.stop(site);
      await p.start(site);
      await until(() => p.connectPeer(), 8000);
    },
    stop: p.stop, start: p.start, connectPeer: p.connectPeer,
    // Move the world engine's clock forward and wait until it has run the timers that became due. Returns their delays.
    async advance(ms: number) {
      const fired = () => existsSync(p.clock + '-fired') ? readFileSync(p.clock + '-fired', 'utf8').trim().split('\n').map(Number) : [];
      const before = fired().length;
      const offset = Number(readFileSync(p.clock, 'utf8')) + ms;
      const next = p.clock + '.next';
      writeFileSync(next, String(offset));
      renameSync(next, p.clock);
      await until(() => expect(readFileSync(p.clock + '-ack', 'utf8').trim().split('\n')).toContain(String(offset)), 3000);
      return fired().slice(before);
    },
    deadline: p.deadline,
  };
}
export type Live = ReturnType<typeof liveNodes>;
