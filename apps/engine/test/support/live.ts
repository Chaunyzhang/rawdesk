import { spawn, execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, closeSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { devNull, endianness, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, expect, onTestFailed, onTestFinished, vi } from 'vitest';
import { canonicalJson, platformLayout, type InstanceAddress, type RoleAddress, type WireCommandEnvelope, type WorldAddress } from '@rawdesk/contracts/base';
import type { ProcessIdentity } from '@rawdesk/contracts/tree';
import { ownerChallengeBytes } from '@rawdesk/contracts/owner';
import { connectLocal, connectSupervisor, localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { business, fixture, studio } from './world.js';
import { waitCheckpointSettled } from '../remote/two-nodes.js';

// Two independent instance roots on one machine: a world host and an executor, each run by the official supervisor
// and engine from its own home, paired over loopback. Owner commands go through the public CLI. The executor runs
// the memory vendor for three drivers; the world host can run it locally as well.
const checkout = fileURLToPath(new URL('../../../..', import.meta.url));
const load = (path: string) => import(pathToFileURL(join(checkout, path)).href);
const run = promisify(execFile);
const layout = platformLayout();
const vendorScript = fileURLToPath(new URL('../remote/memory-vendor.cjs', import.meta.url));
export const drivers = ['codex', 'claude', 'agy'] as const;
export type Driver = typeof drivers[number];
const capacity = { model: 'remote-model', contextTokens: 1000000, outputReserveTokens: 1000, estimateMarginTokens: 500 };
const fixtureWorld: WorldAddress = { deviceId: 'mac', instanceId: 'instance', worldId: 'studio' };

let modulesPromise: Promise<{
  installLocalIdentity: (endpoint: object, device: string) => unknown;
  artifactDigest: (directory: string, format: { artifactDigestFormat: 'portable-v2'; executablePaths: string[] }) => Promise<string>;
  versionDirectory: (build: { buildId: string; artifactDigest: string }) => string;
  selectDirectory: (root: string, build: { buildId: string; artifactDigest: string }) => Promise<unknown>;
  cachedProgram: (checkout: string, name: 'process-identity' | 'boot-probe.dylib' | 'rawdesk-file-publish' | 'vendor.exe') => string;
  installApprovalPrograms: (checkout: string, bin: string) => void;
  readInventory: (root: string) => Promise<any[]>;
  runOwnerCli: (...args: any[]) => Promise<any>;
  claudeVersion: string;
}> | undefined;

function loadModules() {
  return modulesPromise ??= (async () => {
    const [{ installLocalIdentity }, { artifactDigest }, { versionDirectory, selectDirectory },
      { cachedProgram, installApprovalPrograms }, { readInventory }] = await Promise.all([
      'apps/supervisor/src/start.ts',
      'apps/supervisor/src/runtime/artifact-digest.ts',
      'apps/supervisor/src/runtime/launcher.ts',
      'apps/supervisor/test/support/approval-programs.ts',
      'apps/supervisor/src/inventory.ts',
    ].map(load));
    const { runOwnerCli } = createRequire(join(checkout, 'apps/cli/package.json'))('./target/src/owner.js');
    const claudeVersion = createRequire(join(checkout, 'apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk').claudeDriverVersion as string;
    return { installLocalIdentity, artifactDigest, versionDirectory, selectDirectory, cachedProgram, installApprovalPrograms,
      readInventory, runOwnerCli, claudeVersion };
  })();
}

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return { privateKey, point: Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]) };
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Isolate user PATH entries so world startup does not scan user-installed CLIs;
// hardcoded system paths may still exist, and fixture tests override PATH per test account.
function toolPath(dir: string) {
  mkdirSync(dir, { recursive: true });
  const exe = (name: string) => process.platform === 'win32' ? name + '.exe' : name;
  const search = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const dirs: string[] = [];
  let linked = false;
  for (const name of ['git', 'gh']) {
    const file = exe(name);
    let found: string | undefined;
    for (const entry of search) {
      if (existsSync(join(entry, '.rawdesk-wrapper'))) continue;
      const candidate = join(entry, file);
      if (!existsSync(candidate)) continue;
      try {
        const target = realpathSync(candidate);
        if (existsSync(join(dirname(target), '.rawdesk-wrapper'))) continue;
      } catch {}
      found = candidate;
      break;
    }
    if (!found) continue;
    const dest = join(dir, file);
    try { symlinkSync(found, dest); linked = true; }
    catch { const parent = dirname(found); if (!dirs.includes(parent)) dirs.push(parent); }
  }
  if (linked) dirs.unshift(dir);
  const system = process.platform === 'win32'
    ? [process.env.SystemRoot ? join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32']
    : ['/usr/bin', '/bin'];
  return [...dirs, ...system].join(delimiter);
}

function cloneTree(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name), dst = join(to, entry.name);
    if (entry.isDirectory()) cloneTree(src, dst);
    else copyFileSync(src, dst, constants.COPYFILE_FICLONE);
  }
}

type Site = ReturnType<typeof installation>;
function installation(root: string, address: InstanceAddress, mode: 'world' | 'executor',
  installLocalIdentity: (endpoint: object, device: string) => unknown, pathEnv: string) {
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
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: pathEnv, TMPDIR: tmpdir(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
    RAWDESK_NOFILE: '65536', RAWDESK_HANDLE_CAPACITY: '65536', RAWDESK_INSTANCE_MODE: mode, RAWDESK_INSTANCE_ROOT: instanceRoot };
  return { id: address.instanceId, address, mode, home, endpoint, instanceRoot, env, control };
}

// Accounts named after their driver. Each has its own vendor directory under the site's home.
function installAccounts(site: Site, bin: string, claudeVersion: string, writeVendor = true) {
  const executable = join(bin, 'vendor');
  if (writeVendor) writeFileSync(executable, '#!' + process.execPath + '\nrequire(' + JSON.stringify(vendorScript) + ');\n', { mode: 0o700 });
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
  const clockThreads = join(site.instanceRoot, 'proof-clock-threads');
  writeFileSync(clock, '0');
  mkdirSync(clockThreads, { recursive: true });
  writeFileSync(preload, `// Real time plus an offset the test moves forward. Timers of a second or more follow the offset:
// each worker thread stores its own offset and timers atomically to avoid cross-thread races.
const { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { threadId } = require('node:worker_threads');
const file = ${JSON.stringify(clock)};
const threadDir = ${JSON.stringify(clockThreads)};
const threadFile = join(threadDir, process.pid + '-' + threadId + '.json');
mkdirSync(threadDir, { recursive: true });
const read = () => Number(readFileSync(file, 'utf8')) || 0;
const real = Date.now;
let offset = read();
let ackedOffset = offset;
let closed = false;
const clockNow = () => real() + offset;
Date.now = clockNow;
const timers = new Map(), set = globalThis.setTimeout, clear = globalThis.clearTimeout;
const syncState = () => {
  if (closed) return;
  const next = threadFile + '.next';
  writeFileSync(next, JSON.stringify({ pid: process.pid, threadId, offset: ackedOffset, timers: [...timers.values()].map(entry => entry.delay) }));
  renameSync(next, threadFile);
};
syncState();
globalThis.setTimeout = function (callback, delay, ...args) {
  if (typeof callback !== 'function' || !(delay >= 1000)) return set(callback, delay, ...args);
  const timer = {
    unref() { return this; },
    ref() { return this; },
    hasRef() { return false; },
    refresh() {
      const entry = timers.get(timer);
      if (entry) entry.due = Date.now() + entry.delay;
      return this;
    },
    [Symbol.dispose]() {
      if (timers.delete(timer)) syncState();
    },
  };
  timers.set(timer, { due: Date.now() + delay, delay, run() { timers.delete(timer); syncState(); callback(...args); } });
  syncState();
  return timer;
};
globalThis.clearTimeout = timer => {
  if (timers.delete(timer)) { syncState(); return; }
  return clear(timer);
};
const onClock = () => {
  const next = read();
  if (next === offset) return;
  offset = next;
  try {
    for (const [timer, entry] of [...timers]) {
      if (!timers.has(timer)) continue;
      if (entry.due <= clockNow()) {
        appendFileSync(file + '-fired', entry.delay + '\\n');
        entry.run();
      }
    }
  } finally {
    ackedOffset = offset;
    syncState();
  }
};
const clockWatcher = watch(dirname(file), { persistent: false }, () => onClock());
onClock();
process.once('exit', () => {
  closed = true;
  clockWatcher.close();
  rmSync(threadFile, { force: true });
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
const notify = msg => {
  if (!process.connected) return;
  try { process.send(msg); } catch (err) { if (!err || err.code !== 'ERR_IPC_CHANNEL_CLOSED') throw err; }
};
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
  forked.on('message', m => {
    if (m && typeof m === 'object' && 'engineLaunchId' in m && m.engineLaunchId) {
      setImmediate(() => notify({ engineReady: m.engineLaunchId }));
    }
  });
  if (forked.pid) {
    notify({ childStarted: forked.pid });
    forked.once('exit', () => notify({ childExited: forked.pid }));
  }
  return forked;
};
const spawnChild = child.spawn;
child.spawn = (command, ...rest) => {
  const options = rest.find(item => item && typeof item === 'object' && !Array.isArray(item));
  if (process.platform === 'darwin' && typeof command === 'string' && command.endsWith('/rawdesk-tree-proxy') && options?.env)
    options.env = { ...options.env, DYLD_INSERT_LIBRARIES: join(dirname(command), 'boot-probe.dylib') };
  const spawned = spawnChild(command, ...rest);
  record(basename(String(command)), spawned.pid);
  if (spawned.pid) {
    notify({ childStarted: spawned.pid });
    spawned.once('exit', () => notify({ childExited: spawned.pid }));
  }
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
  return { wrapper, clock, clockThreads };
}

function signal(pid: number, value: 0 | 'SIGKILL') {
  try { process.kill(pid, value); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
}

type Template = Awaited<ReturnType<typeof prepareTemplate>>;
async function prepareTemplate(onCreated?: (dir: string) => void) {
  const modules = await loadModules();
  const templateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-g18-tpl-')));
  onCreated?.(templateRoot);
  try {
    const toolsPath = toolPath(join(templateRoot, 'tools'));
    const programs = (bin: string) => {
      modules.installApprovalPrograms(checkout, bin);
      copyFileSync(modules.cachedProgram(checkout, 'rawdesk-file-publish'), join(bin, 'rawdesk-file-publish'));
      writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href) + ');');
      writeFileSync(join(bin, 'vendor'), '#!' + process.execPath + '\nrequire(' + JSON.stringify(vendorScript) + ');\n', { mode: 0o700 });
    };
    const stage = join(templateRoot, 'staging'), bin = join(stage, 'bin');
    const node = join(stage, layout.versionFiles.node);
    mkdirSync(dirname(node), { recursive: true });
    mkdirSync(bin, { recursive: true });
    await copyFile(process.execPath, node, constants.COPYFILE_FICLONE);
    writeFileSync(join(bin, 'engine.js'), 'await import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/engine/target/src/main.js')).href) + ');');
    programs(bin);
    mkdirSync(join(stage, 'apps/supervisor/config'), { recursive: true });
    copyFileSync(join(checkout, 'apps/supervisor/config/agent-profiles.json'), join(stage, 'apps/supervisor/config/agent-profiles.json'));
    const format = { artifactDigestFormat: 'portable-v2' as const,
      executablePaths: [layout.versionFiles.node, 'bin/process-identity', 'bin/rawdesk-tree-proxy', 'bin/vendor'] };
    const identity = { buildId: 'g18-proof', artifactDigest: await modules.artifactDigest(stage, format) };
    const manifest = { build: identity, engineVersion: 1, platform: process.platform, arch: process.arch, ...format,
      sourceRepository: 'fixture/rawdesk', sourceCommit: 'a'.repeat(40), sourceTree: 'b'.repeat(40) };
    const signer = keyPair(), bytes = Buffer.from(canonicalJson(manifest));
    const publicKeyPath = join(templateRoot, 'build-public-key.x963');
    writeFileSync(publicKeyPath, signer.point);
    writeFileSync(join(stage, 'build-manifest.json'), JSON.stringify({ manifest, proof: { manifestDigest: hash(bytes),
      publicKeyRef: 'sha256:' + hash(signer.point), signature: sign('sha256', bytes, signer.privateKey).toString('base64') } }));
    const versionDir = join(templateRoot, 'version');
    renameSync(stage, versionDir);

    const executorBin = join(templateRoot, 'executor-bin');
    mkdirSync(executorBin);
    programs(executorBin);

    const seedDb = join(templateRoot, 'seed.db');
    fixture(openWorldDatabase({ path: seedDb, world: fixtureWorld })).db.close();

    return {
      modules, toolsPath, identity, versionDir, publicKeyPath, executorBin, seedDb,
      dispose: () => rmSync(templateRoot, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(templateRoot, { recursive: true, force: true });
    throw error;
  }
}

let sharedTemplatePromise: Promise<Template> | undefined;
let sharedTemplateDir: string | undefined;
function disposeSharedTemplate() {
  const dir = sharedTemplateDir;
  sharedTemplateDir = undefined;
  sharedTemplatePromise = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
}
process.once('exit', disposeSharedTemplate);
try { afterAll(disposeSharedTemplate); } catch {}
function sharedTemplate() {
  return sharedTemplatePromise ??= prepareTemplate(dir => { sharedTemplateDir = dir; })
    .catch(error => {
      sharedTemplatePromise = undefined;
      sharedTemplateDir = undefined;
      throw error;
    });
}

type LiveSession = Awaited<ReturnType<typeof startLive>>;
async function startLive(template: Template, register?: (session: LiveSession) => void, abortSignal?: AbortSignal) {
  if (abortSignal?.aborted) throw Error('Live setup aborted');
  const { modules: { installLocalIdentity, versionDirectory, selectDirectory, readInventory, runOwnerCli, claudeVersion }, toolsPath } = template;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-g18-live-')));
  const world: WorldAddress = { ...fixtureWorld };
  const sites = [installation(root, { deviceId: world.deviceId, instanceId: world.instanceId }, 'world', installLocalIdentity, toolsPath),
    installation(root, { deviceId: 'worker', instanceId: 'blue' }, 'executor', installLocalIdentity, toolsPath)] as const;
  const [w, x] = sites;
  const socketDirs = sites.map(site => socketDirectory(site.endpoint));
  const running = new Map<Site, { child: ReturnType<typeof spawn>; exited: Promise<unknown>; stderr: string[] }>();
  const trackedPids = new Set<number>();
  let disposed = false;
  const shutdown = new AbortController();
  const failure = new AbortController();
  const aborted = new Promise<never>((_, reject) => {
    shutdown.signal.addEventListener('abort', () => reject(Error('Live setup aborted')), { once: true });
  });
  void aborted.catch(() => {});
  let generation = 1, pairedPeer: unknown, pairedAddress = '';
  let currentDeadline = AbortSignal.any([shutdown.signal, failure.signal]);
  let waitingFor: string | undefined;
  const clocks = new Map(sites.map(site => [site, guardian(site)]));
  const versionRoots = new Map<Site, string>();

  const childExits = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>();
  const recordChildStarted = (pid: number) => {
    if (!childExits.has(pid)) childExits.set(pid, Promise.withResolvers<void>());
  };
  const resolveChildExited = (pid: number) => {
    let entry = childExits.get(pid);
    if (!entry) {
      entry = Promise.withResolvers<void>();
      childExits.set(pid, entry);
    }
    entry.resolve();
  };
  const vendorSockets = new Set<Socket>();
  const vendorExits = new Map<number, Promise<void>>();
  const vendorExitServer = createServer(socket => {
    vendorSockets.add(socket);
    const done = Promise.withResolvers<void>();
    socket.on('error', err => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') throw err;
    });
    socket.once('close', () => { vendorSockets.delete(socket); done.resolve(); bumpHub(); });
    const lines = createInterface({ input: socket });
    socket.once('close', () => lines.close());
    let registered = false;
    lines.on('line', line => {
      if (!registered) {
        registered = true;
        const msg = JSON.parse(line) as { pid?: number };
        if (typeof msg.pid !== 'number') throw Error('Expected numeric vendor pid in ' + line);
        vendorExits.set(msg.pid, done.promise);
      }
      bumpHub();
    });
  });

  let eventSeq = 0;
  const hubWaiters = new Set<() => void>();
  const bumpHub = () => {
    eventSeq++;
    for (const wake of [...hubWaiters]) {
      hubWaiters.delete(wake);
      wake();
    }
  };
  const database = layout.worldDatabase(w.instanceRoot, world.worldId);
  const watchers: { dbDir?: FSWatcher | undefined; wal?: FSWatcher | undefined; clock?: FSWatcher | undefined } = {};
  // Tests query current_rows over a separate read-only connection. Because fs.watch(wal) fires as soon as
  // F_FULLFSYNC writes WAL frames—before SQLite advances mxFrame in -shm—wait until the wal-index header
  // catches up so the reader sees the committed snapshot and does not miss a wakeup.
  // SQLite format fields read:
  // - -wal header (32 B): u32be pageSize @ 8, u32be salt1 @ 16, u32be salt2 @ 20
  // - -wal last frame header (24 B, stride = pageSize + 24): u32be commitDbPages @ 4, u32be frame salts @ 8..15
  // - -shm wal-index header: host-endian u32 mxFrame @ 16
  const createWalPublishNotifier = (onPublished: () => void) => {
    const wal = database + '-wal';
    const shm = database + '-shm';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let notifiedBytes = -1;
    const isPending = (): boolean => {
      let walFd: number | undefined;
      let shmFd: number | undefined;
      try {
        const walSize = statSync(wal).size;
        if (walSize < 32) return false;
        walFd = openSync(wal, 'r');
        const hdr = Buffer.allocUnsafe(24);
        if (readSync(walFd, hdr, 0, 24, 0) < 24) return false;
        const pageSize = hdr.readUInt32BE(8);
        if (!pageSize) return false;
        const stride = pageSize + 24;
        if ((walSize - 32) % stride !== 0) return true;
        const frames = (walSize - 32) / stride;
        if (frames <= 0) return false;
        const salt1 = hdr.readUInt32BE(16), salt2 = hdr.readUInt32BE(20);
        const fhdr = Buffer.allocUnsafe(16);
        if (readSync(walFd, fhdr, 0, 16, 32 + (frames - 1) * stride) < 16) return false;
        if (fhdr.readUInt32BE(8) !== salt1 || fhdr.readUInt32BE(12) !== salt2) return false;
        if (fhdr.readUInt32BE(4) === 0) return false;
        shmFd = openSync(shm, 'r');
        const shdr = Buffer.allocUnsafe(20);
        if (readSync(shmFd, shdr, 0, 20, 0) < 20) return false;
        const mxFrame = endianness() === 'BE' ? shdr.readUInt32BE(16) : shdr.readUInt32LE(16);
        return mxFrame < frames;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      } finally {
        if (walFd !== undefined) closeSync(walFd);
        if (shmFd !== undefined) closeSync(shmFd);
      }
    };
    const publish = () => {
      notifiedBytes = existsSync(wal) ? statSync(wal).size : -1;
      onPublished();
    };
    const schedule = () => {
      if (disposed) return;
      if (!isPending()) {
        if (timer) { clearTimeout(timer); timer = undefined; }
        publish();
        return;
      }
      if (timer) return;
      const poll = () => {
        timer = undefined;
        if (disposed) return;
        if (!isPending()) {
          publish();
          return;
        }
        timer = setTimeout(poll, 4).unref(); // test-rules: allow 外部状态轮询：等待跨进程 SQLite F_FULLFSYNC 写入 wal-index
      };
      poll();
    };
    return {
      isPending,
      schedule,
      stale: () => (existsSync(wal) ? statSync(wal).size : -1) !== notifiedBytes || isPending(),
      dispose: () => { if (timer) { clearTimeout(timer); timer = undefined; } },
    };
  };
  const walNotifier = createWalPublishNotifier(bumpHub);
  const attachDbFiles = () => {
    const file = database + '-wal';
    if (disposed || watchers.wal || !existsSync(file)) return;
    const watcher = watch(file, { persistent: false }, eventType => {
      walNotifier.schedule();
      if (eventType === 'rename') {
        watcher.close();
        if (watchers.wal === watcher) watchers.wal = undefined;
        setImmediate(attachDbFiles);
      }
    });
    watcher.on('error', err => {
      watcher.close();
      if (watchers.wal === watcher) watchers.wal = undefined;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    });
    watchers.wal = watcher;
  };
  const attachLiveWatches = () => {
    if (!watchers.dbDir) {
      watchers.dbDir = watch(dirname(database), { persistent: false }, () => {
        attachDbFiles();
        walNotifier.schedule();
      });
      watchers.dbDir.on('error', () => {
        watchers.dbDir?.close();
        watchers.dbDir = undefined;
      });
    }
    attachDbFiles();
    if (!watchers.clock) {
      watchers.clock = watch(clocks.get(w)!.clockThreads, { persistent: false }, () => bumpHub());
      watchers.clock.on('error', () => {
        watchers.clock?.close();
        watchers.clock = undefined;
      });
    }
  };

  async function waitForSupervisor(site: Site, died: Promise<never>) {
    if (process.platform !== 'win32') {
      const sock = localIpcPath(socketDirectory(site.endpoint), 's.sock');
      if (!existsSync(sock)) {
        const ready = Promise.withResolvers<void>();
        const watcher = watch(socketDirectory(site.endpoint), { persistent: false }, () => {
          if (existsSync(sock)) ready.resolve();
        });
        try {
          if (!existsSync(sock)) await Promise.race([ready.promise, died, aborted]);
        } finally {
          watcher.close();
        }
      }
    }
    await Promise.race([
      vi.waitFor(() => {
        if (disposed) throw Error('Live setup aborted');
        return connectSupervisor(site.endpoint);
      }, { timeout: 25_000, interval: 20 }),
      died,
      aborted,
    ]);
  }

  const stderrBySite = new Map<Site, string[]>();
  async function start(site: Site) {
    if (disposed) throw Error('Live setup aborted');
    mkdirSync(socketDirectory(site.endpoint), { recursive: true });
    const cwd = versionRoots.get(site)!;
    const child = spawn(process.execPath, [clocks.get(site)!.wrapper, '--instance=' + site.id], {
      cwd, env: site.env, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    if (child.pid) trackedPids.add(child.pid);
    const engReady = Promise.withResolvers<void>();
    child.on('message', (msg: { engineReady?: string; childStarted?: number; childExited?: number }) => {
      if (msg?.engineReady) engReady.resolve();
      if (typeof msg?.childStarted === 'number') recordChildStarted(msg.childStarted);
      if (typeof msg?.childExited === 'number') {
        resolveChildExited(msg.childExited);
        bumpHub();
      }
    });
    const exited = once(child, 'exit'), stderr: string[] = [];
    stderrBySite.set(site, stderr);
    child.stderr?.on('data', part => stderr.push(String(part)));
    running.set(site, { child, exited, stderr });
    if (disposed) {
      if (child.pid) { signal(-child.pid, 'SIGKILL'); signal(child.pid, 'SIGKILL'); }
      throw Error('Live setup aborted');
    }
    const died = exited.then(([code, sig]) => {
      const err = Error(`${site.id} exited (code=${code ?? 'null'}, signal=${sig ?? 'null'})\n${stderr.join('')}`);
      if (running.get(site)?.child === child && !disposed) failure.abort(err);
      throw err;
    });
    void died.catch(() => {});
    await waitForSupervisor(site, died);
    if (site.mode === 'world') {
      await Promise.race([engReady.promise, died, aborted]);
      await Promise.race([connectLocal(site.endpoint), died, aborted]);
      attachDbFiles();
    }
  }
  // Stop a supervisor as the launcher does. Its hosts and vendor trees stay; the engine is stopped with it.
  async function stop(site: Site) {
    const current = running.get(site);
    if (current) {
      running.delete(site);
      const { child, exited } = current;
      if (child.exitCode === null && child.signalCode === null) {
        if (child.connected) child.send('stop', () => {});
        let timer: ReturnType<typeof setTimeout> | undefined;
        const grace = new Promise(resolve => { timer = setTimeout(resolve, 3000).unref(); }); // test-rules: allow 收尾兜底：外部子进程正常退出超时后转强杀
        await Promise.race([exited, grace]);
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) signal(-child.pid!, 'SIGKILL');
        await exited;
      }
    }
    const engine = join(site.instanceRoot, 'proof-engine.pid');
    if (existsSync(engine)) {
      const pid = Number(readFileSync(engine, 'utf8'));
      if (pid && signal(pid, 0)) {
        const waitExit = childExits.get(pid)?.promise;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const grace = new Promise<void>(r => { timer = setTimeout(r, 3000).unref(); }); // test-rules: allow 收尾兜底：外部引擎进程优雅退出超时兜底
        await Promise.race([waitExit ?? new Promise<void>(() => {}), grace]);
        clearTimeout(timer);
        if (signal(pid, 0)) {
          signal(pid, 'SIGKILL');
          if (waitExit) await Promise.race([waitExit, new Promise(r => setTimeout(r, 500).unref())]); // test-rules: allow 收尾兜底：强杀外部引擎进程后等待退出兜底
        }
      }
      rmSync(engine, { force: true });
    }
  }
  const call = async (site: Site, method: string, params: Record<string, unknown> = {}) =>
    ((await Promise.race([connectSupervisor(site.endpoint), aborted])).query as (wire: WireCommandEnvelope) => Promise<any>)(wire(site.address, method, params));
  // The executor listens on a new loopback port after each start; the world host connects to the current one.
  async function connectPeer() {
    if (disposed) throw Error('Live setup aborted');
    pairedAddress = 'wss://127.0.0.1:' + (await call(x, 'pairing.info')).port;
    await call(w, 'pairing.connect', { address: pairedAddress, peer: pairedPeer, generation: ++generation });
  }
  async function pair() {
    if (disposed) throw Error('Live setup aborted');
    const { port, self: peer } = await call(x, 'pairing.info');
    pairedAddress = 'wss://127.0.0.1:' + port;
    pairedPeer = peer;
    const { code } = await call(x, 'pairing.offer');
    const exchange = await call(w, 'pairing.exchange', { address: pairedAddress, peer, code, generation: 1 });
    const { pending } = await call(x, 'pairing.info');
    const approve = (site: Site, request: unknown) => Promise.race([runOwnerCli(['owner', 'pair', '--instance', site.id,
      ...(site.mode === 'world' ? ['--world', world.worldId] : []), '--params', JSON.stringify(request), '--expected-version', '0'],
    (id: string) => expect(id).toBe(site.id), {
      connectLocal: () => connectLocal(site.endpoint), connectSupervisor: () => connectSupervisor(site.endpoint),
      ensureOwnerRegistration: async () => {},
      signOwnerChallenge: async (_: unknown, challenge: Parameters<typeof ownerChallengeBytes>[0]) =>
        ({ challenge, signature: sign('sha256', ownerChallengeBytes(challenge), site.control.privateKey as KeyObject).toString('base64') }),
    }), aborted]);
    await Promise.all([
      approve(w, exchange),
      approve(x, pending.find((item: { pairingId: string }) => item.pairingId === exchange.pairingId)),
    ]);
    await connectPeer();
  }

  async function sweep() {
    walNotifier.dispose();
    watchers.dbDir?.close(); watchers.dbDir = undefined;
    watchers.wal?.close(); watchers.wal = undefined;
    watchers.clock?.close(); watchers.clock = undefined;
    hubWaiters.clear();
    await Promise.allSettled(sites.map(stop));
    const pids = new Set<number>(trackedPids);
    for (const site of sites) {
      const engine = join(site.instanceRoot, 'proof-engine.pid');
      if (existsSync(engine)) {
        const pid = Number(readFileSync(engine, 'utf8'));
        if (pid) pids.add(pid);
      }
      const file = join(site.instanceRoot, 'proof-children');
      if (existsSync(file)) for (const line of readFileSync(file, 'utf8').trim().split('\n')) if (line) pids.add(Number(line.split(' ')[0]));
      for (const entry of await readInventory(site.instanceRoot).catch(() => []))
        for (const process of [entry.agent, entry.proxy]) if (process?.pid) pids.add(process.pid);
    }
    for (const site of sites) {
      if (!existsSync(site.home)) continue;
      for (const name of readdirSync(site.home).filter(name => name.startsWith('vendor-'))) {
        const events = join(site.home, name, 'vendor-events');
        if (existsSync(events)) for (const line of readFileSync(events, 'utf8').trim().split('\n')) if (line) pids.add(JSON.parse(line).pid);
      }
    }
    const pendingExits: Promise<unknown>[] = [];
    for (const pid of pids) {
      if (!pid) continue;
      if (trackedPids.has(pid)) signal(-pid, 'SIGKILL');
      signal(pid, 'SIGKILL');
      const vWait = vendorExits.get(pid);
      if (vWait) pendingExits.push(vWait);
      const cWait = childExits.get(pid)?.promise;
      if (cWait) pendingExits.push(cWait);
    }
    if (pendingExits.length) {
      let t: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled(pendingExits), new Promise(r => { t = setTimeout(r, 1500).unref(); })]); // test-rules: allow 收尾兜底：测试清理等待子进程退出超时兜底
      clearTimeout(t);
    }
    for (const sock of vendorSockets) sock.destroy();
    vendorSockets.clear();
    await new Promise<void>(r => vendorExitServer.close(() => r()));
    for (const dir of socketDirs) rmSync(dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }

  let cleaning = Promise.resolve();
  function cleanup() {
    disposed = true;
    shutdown.abort();
    // Serialize sweeps instead of memoizing once: if cleanup raced an unwinding startLive, the second sweep catches late children.
    return cleaning = cleaning.then(sweep, sweep);
  }

  const nodes = liveNodes({ world, w, x, start, stop, connectPeer, getDeadline: () => currentDeadline,
    clock: clocks.get(w)!.clock, clockThreads: clocks.get(w)!.clockThreads,
    enginePidFile: join(w.instanceRoot, 'proof-engine.pid'), readInventory,
    waitEvent(beforeSeq, signalArg, what) {
      if (walNotifier.stale()) {
        walNotifier.schedule();
      }
      if (eventSeq !== beforeSeq) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const clean = () => {
          hubWaiters.delete(onEvent);
          signalArg.removeEventListener('abort', onAbort);
        };
        const onEvent = () => { clean(); resolve(); };
        const onAbort = () => { clean(); reject(Error('Live proof aborted while waiting for ' + what, { cause: signalArg.reason })); };
        hubWaiters.add(onEvent);
        if (signalArg.aborted) onAbort();
        else signalArg.addEventListener('abort', onAbort, { once: true });
      });
    },
    getSeq: () => eventSeq,
    getWaiting: () => waitingFor,
    stderrs: () => [...stderrBySite.entries()]
      .flatMap(([site, chunks]) => {
        const text = chunks.join('').trim();
        return text.length > 0 ? [`[${site.id}] ${text}`] : [];
      })
      .join('\n'),
    setWaiting(label?: string) { waitingFor = label; },
    waitTreeExit: async (entry: { agent?: { pid: number }; proxy?: { pid: number } }) => {
      const waits: Promise<unknown>[] = [];
      if (entry.agent?.pid !== undefined) {
        const wait = vendorExits.get(entry.agent.pid);
        if (!wait) throw Error('waitTreeExit: unregistered agent pid ' + entry.agent.pid);
        waits.push(wait);
      }
      if (entry.proxy?.pid !== undefined) {
        const wait = childExits.get(entry.proxy.pid)?.promise;
        if (!wait) throw Error('waitTreeExit: unregistered proxy pid ' + entry.proxy.pid);
        waits.push(wait);
      }
      if (!waits.length) throw Error('waitTreeExit: entry has neither agent nor proxy pid');
      await Promise.all(waits);
    },
  });
  const session = { nodes, running, cleanup, shutdown, failure, setDeadline(signal: AbortSignal) { currentDeadline = signal; }, getWaiting: () => waitingFor };
  const onAbort = () => { void cleanup(); };
  abortSignal?.addEventListener('abort', onAbort, { once: true });
  if (abortSignal?.aborted) {
    abortSignal.removeEventListener('abort', onAbort);
    await cleanup();
    throw Error('Live setup aborted');
  }
  register?.(session);

  try {
    if (disposed || abortSignal?.aborted) throw Error('Live setup aborted');
    mkdirSync(dirname(database), { recursive: true });
    copyFileSync(template.seedDb, database, constants.COPYFILE_FICLONE);

    const installedVersion = join(w.instanceRoot, versionDirectory(template.identity));
    cloneTree(template.versionDir, installedVersion);
    copyFileSync(template.publicKeyPath, join(w.instanceRoot, 'build-public-key.x963'), constants.COPYFILE_FICLONE);
    await selectDirectory(w.instanceRoot, template.identity);
    if (disposed || abortSignal?.aborted) throw Error('Live setup aborted');
    versionRoots.set(w, installedVersion);

    const executorBin = join(x.instanceRoot, 'bin');
    cloneTree(template.executorBin, executorBin);
    versionRoots.set(x, x.instanceRoot);
    installAccounts(x, executorBin, claudeVersion, false);
    installAccounts(w, join(installedVersion, 'bin'), claudeVersion, false);
    for (const dir of socketDirs) mkdirSync(dir, { recursive: true });
    const exitSockPath = localIpcPath(socketDirs[0]!, 'v-exit.sock');
    await once(vendorExitServer.listen(exitSockPath), 'listening');
    for (const site of sites) for (const d of drivers) writeFileSync(join(site.home, 'vendor-' + d, 'exit.sock.path'), exitSockPath);
    attachLiveWatches();
    for (const site of sites) writeFileSync(join(site.instanceRoot, 'pairing.json'), JSON.stringify({ host: '127.0.0.1', port: 0, loopback: true,
      ...(site.mode === 'world' ? { worldId: world.worldId } : { allowedWorlds: [world] }) }));

    await Promise.all(sites.map(start));
    if (disposed || abortSignal?.aborted) throw Error('Live setup aborted');
    await pair();
    if (disposed || abortSignal?.aborted) throw Error('Live setup aborted');
    return session;
  } catch (error) {
    await cleanup();
    throw error;
  } finally {
    abortSignal?.removeEventListener('abort', onAbort);
  }
}

const suiteSessions = new WeakMap<object, LiveSession>();
const suiteAborts = new WeakMap<object, AbortController>();
const closedContexts = new WeakSet<object>();
function createLimiter(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  const wakeNext = () => { if (active < limit) waiting.shift()?.(); };
  return async <T>(run: () => Promise<T>, abortSignal?: AbortSignal) => {
    if (abortSignal?.aborted) { wakeNext(); throw Error('Live setup aborted'); }
    while (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const wakeUp = () => {
          abortSignal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = waiting.indexOf(wakeUp);
          if (idx >= 0) waiting.splice(idx, 1);
          wakeNext();
          reject(Error('Live setup aborted'));
        };
        abortSignal?.addEventListener('abort', onAbort, { once: true });
        waiting.push(wakeUp);
      });
      if (abortSignal?.aborted) { wakeNext(); throw Error('Live setup aborted'); }
    }
    active++;
    try { return await run(); }
    finally {
      active--;
      wakeNext();
    }
  };
}
export function liveSuite() {
  let template: Template | undefined;
  let preparing: Promise<Template> | undefined;
  const bootSlot = createLimiter(4);
  beforeAll(async () => { template = await (preparing = prepareTemplate()); }, 30_000);
  afterAll(async () => {
    const built = template ?? await preparing?.catch(() => undefined);
    template = undefined; preparing = undefined;
    built?.dispose();
  }, 15_000);
  beforeEach(async ctx => {
    const controller = new AbortController();
    if (closedContexts.has(ctx)) controller.abort();
    suiteAborts.set(ctx, controller);
    const ready = template ?? await preparing!;
    if (controller.signal.aborted || closedContexts.has(ctx)) throw Error('Live setup aborted');
    const session = await bootSlot(
      () => startLive(ready, created => suiteSessions.set(ctx, created), controller.signal),
      controller.signal,
    );
    if (controller.signal.aborted || closedContexts.has(ctx)) {
      suiteSessions.delete(ctx);
      await session.cleanup();
      throw Error('Live setup aborted');
    }
    suiteSessions.set(ctx, session);
  }, 30_000);
  afterEach(async ctx => {
    closedContexts.add(ctx);
    suiteAborts.get(ctx)?.abort();
    suiteAborts.delete(ctx);
    const session = suiteSessions.get(ctx);
    suiteSessions.delete(ctx);
    await session?.cleanup();
  }, 15_000);
}

async function runProof(session: LiveSession, proof: (nodes: Live) => Promise<void>) {
  const signal = AbortSignal.any([session.shutdown.signal, session.failure.signal]);
  session.setDeadline(signal);
  const failed = new Promise<never>((_, reject) => {
    const onAbort = () => {
      const reason = signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'aborted');
      reject(Error('Live proof aborted (' + reason + ')' + (session.getWaiting() ? ' while waiting for ' + session.getWaiting() : '') +
        '\n' + [...session.running.values()].flatMap(entry => entry.stderr).join('')));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([proof(session.nodes), failed]);
}

export async function live(proof: (nodes: Live) => Promise<void>): Promise<void>;
export async function live(ctx: object, proof: (nodes: Live) => Promise<void>): Promise<void>;
export async function live(ctxOrProof: object | ((nodes: Live) => Promise<void>), proof?: (nodes: Live) => Promise<void>) {
  if (!proof) {
    const session = await startLive(await sharedTemplate());
    let cleaned = false;
    try { onTestFinished(() => cleaned ? undefined : session.cleanup()); } catch {}
    try { return await runProof(session, ctxOrProof as (nodes: Live) => Promise<void>); }
    finally { cleaned = true; await session.cleanup(); }
  }
  const session = suiteSessions.get(ctxOrProof);
  if (!session) throw Error('live(ctx, proof) requires liveSuite() in this suite');
  return runProof(session, proof);
}

export function wire(target: object, method: string, params: Record<string, unknown> = {}, commandId: string = randomUUID()) {
  return { protocolMajor: 1, target, method, commandId, params } as WireCommandEnvelope;
}

function liveNodes(p: { world: WorldAddress; w: Site; x: Site; start(site: Site): Promise<void>; stop(site: Site): Promise<void>;
  connectPeer(): Promise<void>; getDeadline(): AbortSignal; clock: string; clockThreads: string; enginePidFile: string; readInventory(root: string): Promise<any[]>;
  waitEvent(beforeSeq: number, signal: AbortSignal, what: string): Promise<void>; getSeq(): number; getWaiting(): string | undefined; stderrs(): string; setWaiting(label?: string): void;
  waitTreeExit(entry: { agent?: { pid: number }; proxy?: { pid: number } }): Promise<void> }) {
  const { world, w, x } = p;
  const database = layout.worldDatabase(w.instanceRoot, world.worldId);
  const executor = x.address;
  const reader = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    db.exec('PRAGMA busy_timeout=500;');
    return db;
  };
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
  async function until<T>(assert: () => T | Promise<T>, what?: string): Promise<T> {
    const signalArg = p.getDeadline();
    const label = what ?? 'condition';
    let latestDetail = label;
    let waiting = true;
    try {
      onTestFailed(() => {
        if (!waiting) return;
        const stderr = p.stderrs();
        console.error('live.until failed while waiting for: ' + (p.getWaiting() ?? latestDetail) + (stderr ? '\n' + stderr : ''));
      });
    } catch {}
    p.setWaiting(label);
    try {
      for (;;) {
        const beforeSeq = p.getSeq();
        try {
          const result = await assert();
          waiting = false;
          return result;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const detail = (what ?? message) + (what ? ': ' + message : '');
          latestDetail = detail;
          p.setWaiting(detail);
          if (signalArg.aborted) {
            throw Error('Aborted while waiting for ' + detail, { cause: err });
          }
          if (p.getSeq() !== beforeSeq) continue;
          try {
            await p.waitEvent(beforeSeq, signalArg, detail);
          } catch (waitErr) {
            let finalErr: unknown = waitErr;
            try {
              await assert();
            } catch (assertErr) {
              finalErr = assertErr;
            }
            throw Error('Aborted while waiting for ' + detail, { cause: finalErr });
          }
        }
      }
    } finally {
      p.setWaiting(undefined);
    }
  }
  const replies = (role: RoleAddress) => {
    // At terminal the engine links the last speech, or writes a reply when only final text was reported.
    const linked = new Set(rows('execution.roundReplyLink').filter(entry => entry.value.roleId === role.roleId)
      .map(entry => entry.value.sourceId));
    return rows('execution.finalEvidence')
      .filter(entry => linked.has(entry.id) || (entry.value.kind === 'reply' && entry.value.round.role.roleId === role.roleId))
      .map(entry => entry.value);
  };
  async function send(role: RoleAddress, body: string, messageId: string = randomUUID()) {
    const receipt = await cli(['conversation', 'send'], world, { ...business('a'), conversationId: 'desk/' + role.roleId, messageId, body,
      recipients: [role], workspace: studio });
    expect(receipt).toMatchObject({ status: 'received' });
    return messageId;
  }
  async function settled(attemptId: string) {
    const attempt = row('occupancy.attempt', attemptId);
    if (!attempt?.tree?.launchId) return;
    const site = attempt.binding?.execution?.deviceId === w.address.deviceId && attempt.binding?.execution?.instanceId === w.address.instanceId ? w : x;
    await waitCheckpointSettled(join(site.instanceRoot, 'trees', attempt.tree.launchId, 'driver.json'), p.getDeadline());
  }
  return {
    world, executor, w, x, rows, row, cli, until, settled, waitTreeExit: p.waitTreeExit,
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
        selection: { accountRef, driverId: driver, model: 'remote-model' }, displayName, baseRoleId: 'editor' });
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
      }, 'reply to "' + body + '"');
      const id = reply.round.attemptId as string;
      await settled(id);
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
    async live(entry: { agent?: Partial<ProcessIdentity> & { pid: number }; proxy?: Partial<ProcessIdentity> & { pid: number } }) {
      const snapshot = await readProcessSnapshot(x.instanceRoot);
      return [entry.agent, entry.proxy].some(proc => {
        if (!proc) return false;
        const current = snapshot.get(proc.pid);
        return !!current && (proc.startedAtUnixMicros !== undefined ? sameProcess(current, proc as ProcessIdentity) : true);
      });
    },
    // Restart a whole supervisor with its engine. The world host then reconnects to the executor.
    async restart(site: Site) {
      await p.stop(site);
      await p.start(site);
      await p.connectPeer();
    },
    stop: p.stop, start: p.start, connectPeer: p.connectPeer,
    timers(): number[] {
      const states = readClockThreads(p.clockThreads, p.enginePidFile);
      return states.flatMap(entry => entry.timers);
    },
    // Move the world engine's clock forward and wait until every live engine thread has processed it. Returns their delays.
    async advance(ms: number) {
      const fired = () => existsSync(p.clock + '-fired') ? readFileSync(p.clock + '-fired', 'utf8').trim().split('\n').map(Number) : [];
      const before = fired().length;
      const offset = Number(readFileSync(p.clock, 'utf8')) + ms;
      const next = p.clock + '.next';
      writeFileSync(next, String(offset));
      renameSync(next, p.clock);
      await until(() => {
        const states = readClockThreads(p.clockThreads, p.enginePidFile);
        expect(states.length).toBeGreaterThan(0);
        expect(states.every(entry => entry.offset >= offset)).toBe(true);
      }, 'clock advance to ' + offset + 'ms');
      return fired().slice(before);
    },
    get deadline() { return p.getDeadline(); },
  };
}
function readClockThreads(clockThreads: string, enginePidFile: string): { pid: number; offset: number; timers: number[] }[] {
  if (!existsSync(enginePidFile) || !existsSync(clockThreads)) return [];
  const pid = Number(readFileSync(enginePidFile, 'utf8'));
  if (!pid || !signal(pid, 0)) return [];
  const prefix = pid + '-';
  const out: { pid: number; offset: number; timers: number[] }[] = [];
  for (const name of readdirSync(clockThreads)) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(clockThreads, name), 'utf8'));
      if (parsed?.pid === pid && Array.isArray(parsed.timers) && typeof parsed.offset === 'number') out.push(parsed);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return out;
}
export type Live = ReturnType<typeof liveNodes>;
