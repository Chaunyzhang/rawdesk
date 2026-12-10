import { cachedProgram, proxyName } from './approval-programs.js';
import { reapFixtureProcesses, recordFixtureProcess, witnessFixtureFamily } from '../hosts/fixture-processes.js';
import { dispatchControls, hostDispatch } from '../../src/host-dispatch.js';
import { launchMessages, reportMessages } from '../../src/host-messages.js';
import { hostSessions, type Host } from '../../src/host-session.js';
import { hostTrees } from '../../src/host-trees.js';
import { resolveWorkspace } from '../../src/start-tree.js';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { createWorktreeHolder } from '@rawdesk/system-integrations/git/worktree';
import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, watch, writeFileSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalJson, macOSLayout, type RoleAddress, type WorldAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { engineAt, localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { expect, onTestFinished } from 'vitest';

const checkout = fileURLToPath(new URL('../../../..', import.meta.url));
const vendorProgram = fileURLToPath(new URL('./settings-resume-vendor.cjs', import.meta.url));
const { claudeDriverVersion } = createRequire(join(checkout, 'apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk');

export type DriverSlot = 'claude' | 'claude-alt' | 'codex' | 'agy';
export type LaunchRecord = { driver: 'claude' | 'codex' | 'agy'; pid: number; ppid: number; cwd: string; argv: string[] };
export type FrameRecord = { driver: 'claude' | 'codex' | 'agy'; pid: number; kind: string; [key: string]: unknown };

export function argValue(argv: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === flag) return argv[i + 1];
    if (a.startsWith(flag + '=')) return a.slice(flag.length + 1);
  }
  return undefined;
}

export function readNdjson<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

export function createSkillPackage(dir: string, packageId = 'skill-demo', version = '1.0.0', name = '演示技能') {
  mkdirSync(dir, { recursive: true });
  const skillBody = '# 演示技能\n按新版步骤核验。';
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const manifestBase = {
    format: 1, packageId, version, name, purpose: '核验设置延续',
    files: [{ path: 'SKILL.md', digest: sha(skillBody), executable: false }],
  };
  writeFileSync(join(dir, 'SKILL.md'), skillBody);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifestBase, digest: sha(canonicalJson(manifestBase)) }));
}

function createSignalHub() {
  let revision = 0;
  let next = Promise.withResolvers<void>();
  return {
    bump() {
      revision++;
      next.resolve();
      next = Promise.withResolvers<void>();
    },
    currentRevision: () => revision,
    changed: () => next.promise,
  };
}

async function waitForCondition<T>(
  hub: ReturnType<typeof createSignalHub>,
  watchDirs: readonly string[],
  engine: () => ReturnType<typeof fork> | undefined,
  label: string,
  check: () => T | Promise<T>,
): Promise<T> {
  let last: unknown;
  let fatal: Error | undefined;
  const closed = Promise.withResolvers<never>();
  void closed.promise.catch(() => {});
  const stop = (error: Error) => {
    fatal ??= error;
    closed.reject(fatal);
  };
  const exited = () => stop(Error('Engine exited before ' + label, { cause: last }));
  const watchers: ReturnType<typeof watch>[] = [];
  const watched = new Set<string>();
  const ensureWatches = () => {
    for (const dir of watchDirs) {
      if (watched.has(dir) || !existsSync(dir)) continue;
      watched.add(dir);
      try {
        const w = watch(dir, { persistent: false }, () => hub.bump());
        w.on('error', () => {});
        watchers.push(w);
      } catch {}
    }
  };
  const proc = engine();
  proc?.once('exit', exited);
  if (proc && (proc.exitCode !== null || proc.signalCode !== null)) exited();
  try {
    for (;;) {
      const seen = hub.currentRevision();
      ensureWatches();
      try {
        const value = await Promise.race([closed.promise, Promise.resolve().then(() => {
          if (fatal) throw fatal;
          return check();
        })]);
        if (fatal) throw fatal;
        return value;
      } catch (err) {
        if (fatal) throw fatal;
        last = err;
      }
      if (hub.currentRevision() === seen) await Promise.race([hub.changed(), closed.promise]);
    }
  } finally {
    proc?.off('exit', exited);
    for (const w of watchers) w.close();
  }
}

export async function withRealStack(
  slots: readonly DriverSlot[],
  fn: (ctx: {
    root: string;
    local: { deviceId: string; instanceId: string };
    world: WorldAddress;
    office: WorkspaceRef;
    repo: WorkspaceRef;
    officeDir: string;
    repoDir: string;
    cfgDirs: Record<DriverSlot, string>;
    accounts: Partial<Record<DriverSlot, string>>;
    db: DatabaseSync;
    cmd(method: string, target: any, params: object, expectedVersion?: number): Promise<any>;
    query(method: string, target: any, params: object): Promise<any>;
    waitUntil<T>(label: string, check: () => T | Promise<T>): Promise<T>;
    restartEngine(): Promise<void>;
    launches(slot: DriverSlot): LaunchRecord[];
    frames(slot: DriverSlot): FrameRecord[];
    engineStderr(): string;
  }) => Promise<void>,
) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-sr-')));
  const root = macOSLayout.instanceRoot(home, 'sr-' + randomUUID().slice(0, 8));
  mkdirSync(root, { recursive: true });
  const sockets = socketDirectory({ instanceId: basename(root), instanceRoot: root });
  const local = { deviceId: 'local', instanceId: basename(root) };
  const endpoint = { instanceId: local.instanceId, instanceRoot: root };
  const key = randomUUID();
  const bin = join(root, 'bin');
  const officeDir = join(home, 'ws-office');
  const repoDir = join(home, 'ws-repo');
  const cfgDirs: Record<DriverSlot, string> = {
    claude: join(root, 'cfg-claude'),
    'claude-alt': join(root, 'cfg-claude-alt'),
    codex: join(root, 'cfg-codex'),
    agy: join(root, 'cfg-agy'),
  };
  mkdirSync(bin, { recursive: true });
  mkdirSync(sockets, { recursive: true });
  mkdirSync(officeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  for (const dir of Object.values(cfgDirs)) mkdirSync(dir, { recursive: true });

  const hostEntry = join(checkout, 'apps/driver-host/target/src/main.js');
  const engineEntry = join(checkout, 'apps/engine/target/src/main.js');
  writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(hostEntry).href) + ');');
  const installVendor = (name: string) =>
    writeFileSync(join(bin, name), '#!' + process.execPath + '\n' + readFileSync(vendorProgram, 'utf8'), { mode: 0o700 });
  for (const kind of ['claude', 'codex', 'agy'] as const) installVendor(kind);
  const installNative = (source: string, target: string) =>
    process.platform === 'win32' ? copyFileSync(source, target) : symlinkSync(source, target);
  installNative(join(checkout, 'apps/tree-proxy/target/release', proxyName), join(bin, proxyName));
  if (process.platform === 'darwin') {
    for (const helper of ['process-identity', 'boot-probe.dylib'] as const) {
      installNative(cachedProgram(checkout, helper), join(bin, helper));
    }
  }

  const office: WorkspaceRef = { ownerDeviceId: local.deviceId, rootId: 'office', relativePath: '.' };
  const repo: WorkspaceRef = { ownerDeviceId: local.deviceId, rootId: 'repo', relativePath: '.' };
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance: local, key }));
  writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([
    { ...office, localPath: officeDir },
    { ...repo, localPath: repoDir },
  ]));
  const model = 'fixture-model';
  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    accounts: {
      claude: {
        driverId: 'claude', authMode: 'subscription', executable: join(bin, 'claude'), configDir: cfgDirs.claude,
        driverVersion: claudeDriverVersion, model, currency: 'USD', estimatedMicros: 10, estimateSource: 'fixture',
        contextCapacity: { model, contextTokens: 1_000_000, outputReserveTokens: 100, estimateMarginTokens: 100 },
        windows: [{ windowId: 'w', reservedBps: 1 }],
      },
      'claude-alt': {
        driverId: 'claude', authMode: 'subscription', executable: join(bin, 'claude'), configDir: cfgDirs['claude-alt'],
        driverVersion: claudeDriverVersion, model, currency: 'USD', estimatedMicros: 10, estimateSource: 'fixture',
        contextCapacity: { model, contextTokens: 1_000_000, outputReserveTokens: 100, estimateMarginTokens: 100 },
        windows: [{ windowId: 'w', reservedBps: 1 }],
      },
      codex: {
        driverId: 'codex', authMode: 'subscription', executable: join(bin, 'codex'), configDir: cfgDirs.codex,
        driverVersion: 'adapter-test', model, currency: 'USD', estimatedMicros: 10, estimateSource: 'fixture',
        contextCapacity: { model, contextTokens: 1_000_000, outputReserveTokens: 100, estimateMarginTokens: 100 },
        windows: [{ windowId: 'w', reservedBps: 1 }],
      },
      agy: {
        driverId: 'agy', authMode: 'subscription', executable: join(bin, 'agy'), configDir: cfgDirs.agy, sharedRoot: cfgDirs.agy,
        driverVersion: 'adapter-test', model, currency: 'USD', estimatedMicros: 10, estimateSource: 'fixture',
        contextCapacity: { model, contextTokens: 1_000_000, outputReserveTokens: 100, estimateMarginTokens: 100 },
        windows: [{ windowId: 'w', reservedBps: 1 }],
      },
    },
  }));

  const hosts = new Map<string, Host>();
  const connections = new Set<Socket>();
  const servers: Server[] = [];
  const hub = createSignalHub();
  const resolvingSeats = new Set();
  const errors: string[] = [];
  let closing = false;
  let releaseTreeFn!: (args: any) => Promise<void>;

  const hostPids = new Set<number>();
  const recordHost = async (pid: number) => {
    hostPids.add(pid);
    await recordFixtureProcess(root, pid);
    hub.bump();
    return async () => { hostPids.delete(pid); hub.bump(); };
  };
  const services = {
    instanceRoot: root,
    local,
    sockets,
    hosts,
    stopping: () => closing,
    onError: (err: unknown) => { errors.push(String(err)); hub.bump(); },
    writers: new Map(),
    transfers: new Map(),
    development: undefined,
    retire() {},
    writerCall: async () => { throw Error('Unexpected handoff writer call'); },
    releaseSeatTree: async (args: any) => { try { await releaseTreeFn(args); } finally { hub.bump(); } },
    tools: { forgetHost() {}, adopt() {}, closeToolReports() {} },
  };
  const messages = new Map(Object.entries({
    ...launchMessages(services as any),
    ...reportMessages({ ...services, closeToolReports() {} } as any),
  }));
  for (const [name, handler] of [...messages]) {
    messages.set(name, async (s, m) => { try { return await handler(s, m); } finally { hub.bump(); } });
  }
  const registration = { ...local, engineLaunchId: 'engine-1' };
  const supervisor = { endpointFor: () => registration, children: new Map() };
  const gitTools = await resolveGitTools();
  const worktrees = createWorktreeHolder(root, local, gitTools, resolveWorkspace);
  const { releaseSeatTree: treeRelease, treeControl, holder } = hostTrees({
    ...services, versionRoot: root, resolvingSeats, supervisor: supervisor as any, worktrees,
  } as any);
  releaseTreeFn = treeRelease;
  const serveHost = hostSessions({ ...services, messages } as any);
  const rawHandlers: Record<string, any> = {
    ...dispatchControls(services as any),
    treeControl,
    holder,
    approval: (_n: unknown, socket: Socket) => { socket.end(JSON.stringify({ value: null }) + '\n'); },
  };
  for (const [name, handler] of Object.entries(rawHandlers)) {
    rawHandlers[name] = async (...args: unknown[]) => { try { return await handler(...args); } finally { hub.bump(); } };
  }
  const serve = hostDispatch({
    ...services,
    key,
    resolvingSeats,
    recordHost,
    serveHost,
    handlers: new Map(Object.entries(rawHandlers)),
    supervisor,
  } as any);

  let engineSeq = 0;
  let currentLaunch = '';
  let engine: ChildProcess | undefined;
  let client!: ReturnType<typeof engineAt>;
  let db: DatabaseSync | undefined;
  let streamAbort: AbortController | undefined;
  let worldAddr: WorldAddress | undefined;
  let stderrOutput = '';

  async function stopEngine() {
    streamAbort?.abort();
    streamAbort = undefined;
    if (engine && engine.exitCode === null && engine.signalCode === null) {
      const done = once(engine, 'exit');
      const force = setTimeout(() => engine?.kill('SIGKILL'), 3_000); // test-rules: allow 收尾兜底：给子进程留优雅退出宽限再强杀，不判测试成败
      force.unref();
      try { engine.kill(); await done; } finally { clearTimeout(force); }
    }
    engine = undefined;
  }

  function subscribeWorld(targetClient: ReturnType<typeof engineAt>, targetWorld: WorldAddress) {
    streamAbort = new AbortController();
    for (const [m, p] of [
      ['activity.subscribe', { after: { commitSequence: 0, atCommitEnd: true } }],
      ['inbox.subscribe', { afterSequence: 0 }],
      ['system.subscribe', { afterSequence: 0 }],
    ] as const) {
      void (async () => {
        const ac = streamAbort!;
        let iter: AsyncIterator<unknown> | undefined;
        const stop = () => { void iter?.return?.(); };
        ac.signal.addEventListener('abort', stop, { once: true });
        try {
          iter = (targetClient.subscribe({ protocolMajor: 1, commandId: randomUUID(), method: m, target: targetWorld, params: p } as any) as AsyncIterable<unknown>)[Symbol.asyncIterator]();
          for (;;) {
            const step = await iter.next();
            if (step.done || ac.signal.aborted) break;
            hub.bump();
          }
        } catch {} finally { ac.signal.removeEventListener('abort', stop); }
      })();
    }
  }

  async function bootEngine(previous: WriterIdentity[]) {
    currentLaunch = 'engine-' + (++engineSeq);
    registration.engineLaunchId = currentLaunch;
    const server = createServer(socket => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
      void serve(socket, root, currentLaunch).catch(err => { errors.push(String(err)); socket.destroy(); });
    });
    servers.push(server);
    server.listen(localIpcPath(sockets, 'dispatch-' + currentLaunch + '.sock'));
    await once(server, 'listening');

    const child = fork(engineEntry, ['--instance=' + local.instanceId], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: home, RAWDESK_EXECUTION_LINK: key },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    child.stderr?.on('data', chunk => { stderrOutput += String(chunk); });
    engine = child;
    const abort = new AbortController();
    const ready = Promise.race([
      once(child, 'message', { signal: abort.signal }),
      once(child, 'exit', { signal: abort.signal }).then(([c, sig]) => { throw Error('Engine exited early: ' + (sig ?? c) + '\n' + stderrOutput); }),
    ]);
    try {
      child.send({
        instance: local, endpoint, launch: currentLaunch, presets: '', previous, initial: [],
        buildId: basename(root), build: { buildId: 'test', artifactDigest: '1'.repeat(64) },
      });
      await ready;
    } finally { abort.abort(); }
    client = engineAt(endpoint, currentLaunch);
    if (worldAddr) subscribeWorld(client, worldAddr);
  }

  let disposing: Promise<void> | undefined;
  async function dispose() {
    if (disposing) return disposing;
    disposing = (async () => {
      closing = true;
      await stopEngine();
      await Promise.allSettled([...hosts.values()].map(h => h.start));
      for (const h of hosts.values()) {
        h.closing = true;
        if (h.child.pid) await witnessFixtureFamily(root, h.child.pid).catch(() => {});
        h.child.kill?.('SIGTERM');
      }
      for (const s of connections) s.destroy();
      await reapFixtureProcesses(root).catch(() => {});
      for (const pid of hostPids) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      for (const server of servers) server.close();
      db?.close();
      rmSync(sockets, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    })();
    return disposing;
  }
  onTestFinished(dispose);

  try {
    await bootEngine([]);
    const cmd = async (method: string, target: any, params: object, version?: number) => {
      try {
        return await client.command({
          protocolMajor: 1, commandId: randomUUID(), method, target, params,
          ...(version !== undefined && { expectedVersion: version }),
        } as any);
      } finally { hub.bump(); }
    };
    const query = (method: string, target: any, params: object) =>
      client.query({ protocolMajor: 1, commandId: randomUUID(), method, target, params } as any);

    const created = await cmd('organization.create', local, { workspace: office });
    expect(created).toMatchObject({ status: 'applied' });
    const world: WorldAddress = created.result.world;
    worldAddr = world;
    const worldDbPath = macOSLayout.worldDatabase(root, world.worldId);
    db = new DatabaseSync(worldDbPath, { readOnly: true });
    subscribeWorld(client, world);

    const accounts: Partial<Record<DriverSlot, string>> = {};
    for (const slot of slots) {
      const driverId = slot === 'claude-alt' ? 'claude' : slot;
      accounts[slot] = (await cmd('occupancy.registerAccount', world, {
        execution: local, driverId, authMode: 'subscription', configRef: slot,
      })).result.accountRef as string;
    }

    const watchDirs = [dirname(worldDbPath), ...slots.map(slot => cfgDirs[slot])];
    const waitUntil = <T>(label: string, check: () => T | Promise<T>) =>
      waitForCondition(hub, watchDirs, () => engine, label, check);

    const restartEngine = async () => {
      const row = db?.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.writer' AND id='current'").get() as { value_json: string } | undefined;
      const previous = row ? [JSON.parse(row.value_json) as WriterIdentity] : [];
      await stopEngine();
      await bootEngine(previous);
      hub.bump();
    };

    await fn({
      root, local, world, office, repo, officeDir, repoDir, cfgDirs, accounts, db, cmd, query, waitUntil, restartEngine,
      launches: slot => readNdjson<LaunchRecord>(join(cfgDirs[slot], 'launches.ndjson'))
        .filter(l => l.driver !== 'claude' || argValue(l.argv, '--session-id') !== undefined || argValue(l.argv, '--resume') !== undefined),
      frames: slot => readNdjson<FrameRecord>(join(cfgDirs[slot], 'frames.ndjson')),
      engineStderr: () => stderrOutput,
    });
    expect(errors).toEqual([]);
  } finally {
    await dispose();
  }
}
