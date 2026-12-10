import { installApprovalPrograms } from '../support/approval-programs.js';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { duplexPair } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import type { ActivitySnapshot, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { type PeerIdentity } from '@rawdesk/contracts/devices';
import type { RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import type { RecoveryStatus } from '@rawdesk/contracts/harness';
import type { InboxSnapshot } from '@rawdesk/contracts/owner';
import type { OccupancyStatus } from '@rawdesk/contracts/round';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import { snapshotReader, type WorldRead } from '@rawdesk/sqlite-store/read-worker';
import { identity, trust } from '../support/lan-fixture.js';
import { challengeTree } from '../../src/control.js';
import { HostPool } from '../../src/host-pool.js';
import { readInventory } from '../../src/inventory.js';
import type { PeerLaunch, PeerOpenContext } from '../../src/peer-executor.js';
import * as peerHost from '../../src/peer-host.js';
import { peerRoundRoute } from '../../src/peer-round-route.js';
import { SharedTreePeer } from '../../src/shared-tree-peer.js';

const hostProcesses = vi.hoisted(() => new Map<ChildProcess, Promise<unknown>>());

// This sandbox hides the boot UUID and global kernel limits. The native proxy and supervisor
// share the same deterministic boot ID. Peer PIDs, process snapshots, pipes and cwd are real.
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  const wrapped = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  Object.defineProperty(wrapped, promisify.custom, { value(file: string, args: string[], ...rest: unknown[]) {
    if (process.platform === 'darwin' && file === '/usr/sbin/sysctl') {
      return Promise.resolve({ stdout: args[1] === 'kern.bootsessionuuid' ? 'fixture-boot' : '20000\n200000\n2000' });
    }
    return Reflect.apply(run, undefined, [file, args, ...rest]);
  } });
  return { ...actual, execFile: wrapped, fork(...args: Parameters<typeof actual.fork>) {
    const child = actual.fork(...args);
    if (Array.isArray(args[1]) && args[1].includes('--shared-host')) hostProcesses.set(child, once(child, 'exit'));
    return child;
  }, spawn: (...args: Parameters<typeof actual.spawn>) => {
    const options = args[2];
    if (process.platform === 'darwin' && typeof args[0] === 'string' && args[0].endsWith('/rawdesk-tree-proxy') && options?.env) {
      options.env = { ...options.env, DYLD_INSERT_LIBRARIES: join(dirname(args[0]), 'boot-probe.dylib') };
    }
    const child = actual.spawn(...args);
    if (process.platform === 'win32' && args[0] === process.execPath && Array.isArray(args[1]) && args[1].includes('--shared-host')) {
      hostProcesses.set(child, once(child, 'exit'));
    }
    return child;
  } };
});

const memory = vi.hoisted(() => ({ available: 1024 ** 3 }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), freemem: () => memory.available }));

type Node = ReturnType<typeof createLanNode>;
type Scenario = 'codex' | 'claude-js' | 'claude-native';

function route(node: Node): ReturnType<Parameters<typeof peerRoundRoute>[2]> {
  return { live: node.live, request: (peer, gen, kind, wire, signal) => node.request(peer, kind, wire, undefined, signal, gen) };
}

type RemoteEvidence = {
  tree: PeerLaunch['tree'];
  roundState: string;
  inputState?: string;
  billing: { state?: string; consumptionId: string };
  audits: { result: string; credentialRef?: string; resourceKind?: string }[];
};

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const loadEngine = (path: string) => import(pathToFileURL(join(checkout, 'apps/engine', path)).href);

type WorldPeerFixture = {
  close(): void;
  grant(granted: boolean): void;
  world: { deviceId: string; instanceId: string; worldId: string };
  account: string;
  probes: { pending(roleId: string): Promise<void>; observe(session: NonNullable<RecoveryStatus['session']>): void };
  liveControls: Map<string, unknown>;
  invalidReportItemId(attemptId: string): string;
  callback(peer: unknown, launch: unknown, method: string, params: unknown): Promise<any>;
  wake(): Promise<void>;
};

let engineModules: {
  worldForPeer: (root: string, executor: PeerIdentity, generation: number, peer: any, driverId?: string) => WorldPeerFixture;
  readWorldActivity: (...args: any[]) => any;
  readWorldView: (...args: any[]) => any;
  worldReaders: (...args: any[]) => Record<string, (...args: any[]) => AsyncIterable<unknown>>;
  sessionReadContext: (...args: any[]) => any;
  occupancyStatus: (...args: any[]) => any;
  publicAccountRecovery: (...args: any[]) => any;
};

beforeAll(async () => {
  const [
    { worldForPeer },
    { readWorldActivity },
    { readWorldView },
    { worldReaders, sessionReadContext },
    { occupancyStatus },
    { publicAccountRecovery },
  ] = await Promise.all([
    loadEngine('test/support/peer-world.ts'),
    loadEngine('src/runtime/activity-page.ts'),
    loadEngine('src/runtime/world-views.ts'),
    loadEngine('src/runtime/readers.ts'),
    loadEngine('src/execution/wake.ts'),
    loadEngine('src/execution/account-recovery.ts'),
  ]);
  engineModules = { worldForPeer, readWorldActivity, readWorldView, worldReaders, sessionReadContext, occupancyStatus, publicAccountRecovery };
});

const INBOX_READ_DOMAINS = [
  'organization.world', 'organization.node', 'organization.role',
  'owner-inbox.item', 'owner-inbox.details', 'assignments.assignment', 'conversations.message',
] as const;

const RECOVERY_READ_DOMAINS = [
  'occupancy.current', 'occupancy.attempt', 'occupancy.account', 'occupancy.accountStatus',
  'occupancy.accountBinding', 'occupancy.agentBinding', 'occupancy.agentLoginRoute',
  'occupancy.accountConfig', 'occupancy.placement', 'execution.accountRecheck',
  'execution.mailIntent', 'execution.vendorRound', 'execution.hostCommands',
  'execution.accountAnchor', 'execution.resource', 'wakeups.mail', 'wakeups.occurrence',
  'organization.role', 'organization.worker', 'organization.world',
  'conversations.message', 'assignments.assignment', 'assignments.claim',
] as const;

async function withRemoteHarness(scenario: Scenario, run: (h: {
  world: { deviceId: string; instanceId: string; worldId: string };
  execution: { deviceId: string; instanceId: string };
  hostRoot: string;
  execRoot: string;
  cwd: string;
  accountRoot: string;
  holder: ReturnType<ReturnType<typeof peerRoundRoute>['options']>;
  launches: PeerLaunch[];
  pending: { link: { connectionGeneration: number }; frame: RemoteOpenRound; context: PeerOpenContext }[];
  recoveryProbes: string[];
  getControlAcks(): number;
  setRevokeBeforeInput(value: boolean): void;
  setCancellingQueue(value: boolean): void;
  getQueuedLaunch(): Promise<string>;
  getRefused(): Promise<void>;
  wake(onConsumed?: () => Promise<void> | void): Promise<PeerLaunch>;
  grant(allowed: boolean): void;
  waitPending(roleId: string): Promise<void>;
  observeLogin(session: NonNullable<RecoveryStatus['session']>): Promise<void>;
  call(method: string, params: object): Promise<any>;
  reconnect(): Promise<number>;
  admittedPid(pid: number): Promise<number | undefined>;
  expectExited(inventory: Awaited<ReturnType<typeof readInventory>>): Promise<void>;
  releaseAll(): Promise<void>;
  activity(roleId: string): { remoteExecution?: RemoteEvidence; accountState?: string };
  budget(): Promise<{ world: { used: number; reserved: number } }>;
  inbox(): InboxSnapshot;
  recovery(role: RoleAddress): RecoveryStatus;
  status(role: RoleAddress): OccupancyStatus;
  invalidReportItemId(attemptId: string): string;
}) => Promise<void>) {
  const claude = scenario.startsWith('claude');
  const driverId = claude ? 'claude' : 'codex';
  const {
    worldForPeer, readWorldActivity, readWorldView, worldReaders,
    sessionReadContext, occupancyStatus, publicAccountRecovery,
  } = engineModules;

  const root = mkdtempSync(join(tmpdir(), 'rd-p-'));
  const hostRoot = join(root, 'world-device', 'instances', 'instance');
  const execRoot = join(root, 'executor-device', 'instances', 'blue');
  const cwd = join(execRoot, 'workspace');
  const accountRoot = join(execRoot, 'profile');
  const bin = join(execRoot, 'bin');
  for (const dir of [hostRoot, cwd, accountRoot, bin]) mkdirSync(dir, { recursive: true });

  const world = { deviceId: 'mac', instanceId: 'instance', worldId: 'studio' };
  const local = { deviceId: 'mac', instanceId: 'instance' };
  const execution = { deviceId: 'worker', instanceId: 'blue' };
  const ownerCaller = { source: local, subjectId: 'owner', principal: 'owner' as const, sourceGeneration: 1 };
  const a = identity(), b = identity();
  const owner: PeerIdentity = { mode: 'world', address: local, worldId: world.worldId, fingerprint: a.fingerprint };
  const executor: PeerIdentity = { mode: 'executor', address: execution, allowedWorlds: [world], fingerprint: b.fingerprint };
  const endpoint = { instanceRoot: execRoot, instanceId: execution.instanceId };
  const hostEndpoint = { instanceRoot: hostRoot, instanceId: local.instanceId };
  const sockets = socketDirectory(endpoint);
  const hostSockets = socketDirectory(hostEndpoint);
  const guardian = createServer(peer => peer.end());
  const secretKey = 'RAWDESK_CREDENTIAL_' + createHash('sha256').update(JSON.stringify(['node', 'studio', 'a', 'worker', 'blue', 'sample'])).digest('hex');
  const originalSecret = process.env[secretKey];

  const launches: PeerLaunch[] = [];
  const pending: { link: { connectionGeneration: number }; frame: RemoteOpenRound; context: PeerOpenContext }[] = [];
  const recoveryProbes: string[] = [];
  let left!: Node, right!: Node;
  let fixture!: ReturnType<typeof worldForPeer>;
  let readDb: DatabaseSync | undefined;
  let readSnapshot!: ReturnType<typeof snapshotReader>;

  const hostRoute = peerRoundRoute(hostEndpoint, hostRoot, () => route(left));
  const execRoute = peerRoundRoute(endpoint, execRoot, () => route(right));
  const server = createServer(socket => {
    const line = createInterface({ input: socket });
    line.once('line', value => {
      line.close();
      const envelope = JSON.parse(value);
      const request = envelope.peerExecution ?? envelope;
      if (request.probe?.recovery) recoveryProbes.push(request.probe.session.round.attemptId);
      void dispatch(request, socket, 'host-process');
    });
  });

  let completed = Promise.withResolvers<void>();
  let revokeBeforeInput = false;
  let cancellingQueue = false;
  let controlAcks = 0;
  let callbackError: unknown;
  const queued = Promise.withResolvers<string>();
  const refused = Promise.withResolvers<void>();
  void refused.promise.catch(() => {});

  const reserve = HostPool.prototype.reserve;
  const pool = vi.spyOn(HostPool.prototype, 'reserve').mockImplementation(async function (this: HostPool, ...args) {
    const allocation = await reserve.apply(this, args);
    if (allocation.state === 'queued') queued.resolve(allocation.tree.launchId);
    return allocation;
  });
  const closing = new Set<SharedTreePeer>();
  const kill = SharedTreePeer.prototype.kill;
  const retire = vi.spyOn(SharedTreePeer.prototype, 'kill').mockImplementation(function (this: SharedTreePeer) {
    if (this.connected) {
      closing.add(this);
      this.once('exit', () => closing.delete(this));
    }
    return kill.call(this);
  });
  const actualHost = peerHost.officialPeerHost;
  const watchHost = vi.spyOn(peerHost, 'officialPeerHost').mockImplementation((...args) => {
    const host = actualHost(...args);
    return { ...host, async retire(launch) {
      await host.retire(launch);
      expect.soft(closing.size).toBe(0);
    } };
  });

  const holder = execRoute.options({ address: execution, mode: 'executor', kind: 'test' });

  function readerDb(): DatabaseSync {
    if (!readDb) {
      readDb = new DatabaseSync(join(hostRoot, 'world.sqlite'), { readOnly: true });
      readDb.exec('PRAGMA busy_timeout=500');
      readSnapshot = snapshotReader(readDb);
    }
    return readDb;
  }

  function snapshotTx(domains: readonly string[]) {
    readerDb();
    const page = readSnapshot({ domains });
    const rows = new Map(page.rows.map(({ ref, row }) => [JSON.stringify([ref.domain, ref.id]), row]));
    return {
      page,
      tx: { world, commitSequence: page.watermark, findReceipt: () => undefined, readRow: (ref: { domain: string; id: string }) => rows.get(JSON.stringify([ref.domain, ref.id])) },
    };
  }

  function activity(roleId: string): { remoteExecution?: RemoteEvidence; accountState?: string } {
    const snap = readWorldActivity(readerDb(), world, {
      request: { commandId: randomUUID(), protocolMajor: 1, method: 'activity.query', target: world, params: { roleId } } as WireCommandEnvelope,
      caller: ownerCaller,
      trustedOwner: true,
    }, {}) as ActivitySnapshot;
    const roleEvent = snap.events.find(e => e.kind === 'activity.roleSnapshot' && (e.data as { role?: RoleAddress }).role?.roleId === roleId);
    const dispatchEvent = snap.events.find(e => e.kind === 'round.dispatch' && (e.data as { remoteExecution?: RemoteEvidence }).remoteExecution);
    const roleData = (roleEvent?.data ?? {}) as { remoteExecution?: RemoteEvidence; accountState?: string };
    const dispatchEvidence = (dispatchEvent?.data as { remoteExecution?: RemoteEvidence } | undefined)?.remoteExecution;
    const resolved = roleData.remoteExecution ?? dispatchEvidence;
    return {
      ...roleData,
      ...(resolved && { remoteExecution: resolved }),
    };
  }

  const budgetReader = worldReaders(
    { instance: local, endpoint: hostEndpoint, launch: 'host-process', buildId: 'engine-build' } as never,
    { localOwner: () => true } as never,
    {} as never,
  )['budget.read']!;

  async function budget(): Promise<{ world: { used: number; reserved: number } }> {
    readerDb();
    const request: WireCommandEnvelope = {
      protocolMajor: 1, commandId: randomUUID(), method: 'budget.read', target: world,
      params: { scope: 'world', worldId: world.worldId },
    };
    const ctx = { ...sessionReadContext(world, (q: WorldRead) => Promise.resolve(readSnapshot(q))), caller: ownerCaller };
    for await (const value of budgetReader(request, ctx as never)) {
      return value as { world: { used: number; reserved: number } };
    }
    throw Error('Missing budget.read result');
  }

  function inbox(): InboxSnapshot {
    const { tx } = snapshotTx(INBOX_READ_DOMAINS);
    return readWorldView(readerDb(), tx, {
      request: { commandId: randomUUID(), protocolMajor: 1, method: 'inbox.list', target: world, params: {} } as WireCommandEnvelope,
      caller: ownerCaller,
      trustedOwner: true,
    }) as InboxSnapshot;
  }

  function recovery(role: RoleAddress): RecoveryStatus {
    const { tx } = snapshotTx(RECOVERY_READ_DOMAINS);
    return publicAccountRecovery(readerDb(), tx, {
      protocolMajor: 1, commandId: randomUUID(), method: 'occupancy.recoveryStatus', target: role, params: {},
    });
  }

  function status(role: RoleAddress): OccupancyStatus {
    readerDb();
    return occupancyStatus(readSnapshot({ domains: ['occupancy.current', 'occupancy.attempt', 'occupancy.dispatch', 'occupancy.summary'] }), role);
  }

  const dispatch = hostRoute.worldDispatch(async (_world, _launch, value: any) => {
    try {
      const { round } = value.launch.permit.binding;
      if (value.method === 'consume') {
        expect(activity(round.role.roleId).remoteExecution?.tree).toEqual(value.launch.tree);
        expect(activity(round.role.roleId).remoteExecution?.inputState).toBe('possiblySent');
        if (revokeBeforeInput) fixture.grant(false);
      }
      const result = await fixture.callback(value.peer, value.launch, value.method, value.params);
      if ((value.method === 'consume' && result === 'consumed') || (value.method === 'failed' && !value.params.uncertain)) {
        const item = inbox().items.find(entry => entry.itemId === fixture.invalidReportItemId(round.attemptId));
        if (item) expect.soft(item.status).toBe('resolved');
      }
      if (value.params?.kind === 'driver.roundOpenedV2') {
        expect.soft(fixture.liveControls.has(round.role.roleId)).toBe(true);
      }
      if (value.params?.kind === 'driver.controlResponse') {
        expect(result.kind).toBe('driver.reportAck');
        controlAcks++;
      }
      if (value.method === 'report' && value.params.kind === 'driver.consumed') {
        if (revokeBeforeInput) refused.reject(Error('Vendor input was consumed despite grant revocation'));
        completed.resolve();
      }
      if (value.method === 'credentials' && result.environment.SOURCE_ALLOWED) {
        const audits = activity(round.role.roleId).remoteExecution?.audits.filter(a => a.resourceKind === 'credential').map(a => a.result) ?? [];
        expect(audits).toContain('effectUnknown');
        expect(audits).not.toContain('injected');
      }
      if (value.method === 'confirm' && value.params.names.includes('SOURCE_ALLOWED')) {
        const audits = activity(round.role.roleId).remoteExecution?.audits.filter(a => a.resourceKind === 'credential').map(a => a.result) ?? [];
        expect(audits).toContain('injected');
        expect(audits).not.toContain('effectUnknown');
      }
      if (value.method === 'failed') {
        if (cancellingQueue && !value.params.uncertain) return result;
        if (revokeBeforeInput && value.params.uncertain === false) refused.resolve();
        else completed.reject(Error('Driver reported failed admission'));
      }
      return result;
    } catch (error) {
      callbackError = error;
      completed.reject(error);
      refused.reject(error);
      throw error;
    }
  }, local, () => ({ engineLaunchId: 'host-process' }));

  async function call(method: string, params: object) {
    const socket = createConnection(localIpcPath(hostSockets, 'dispatch-host-process.sock'));
    try {
      await once(socket, 'connect');
      const lines = createInterface({ input: socket });
      const reply = once(lines, 'line');
      socket.write(JSON.stringify({ method, ...params }) + '\n');
      const result = JSON.parse((await reply)[0]);
      if (result.error) throw result;
      return result.value;
    } finally { socket.destroy(); }
  }

  async function admittedPid(pid: number) {
    if (process.platform !== 'win32' || scenario === 'claude-js') return pid;
    return (await readProcessSnapshot(execRoot)).get(pid)?.parentPid;
  }

  async function expectExited(inventory: Awaited<ReturnType<typeof readInventory>>) {
    const remaining = await readProcessSnapshot(execRoot);
    for (const entry of inventory) {
      for (const original of [entry.proxy, entry.agent]) {
        const current = original && remaining.get(original.pid);
        expect(current && sameProcess(current, original!)).toBeFalsy();
      }
    }
  }

  let disposing: Promise<void> | undefined;
  async function dispose() {
    if (disposing) return disposing;
    disposing = (async () => {
      memory.available = 1024 ** 3;
      pool.mockRestore();
      const inventory = await readInventory(execRoot).catch(() => []);
      for (const launch of launches) {
        await call('release', { world, execution, seat: { ...launch.permit.binding.round, execution, trees: [launch.tree] } }).catch(() => {});
      }
      retire.mockRestore();
      watchHost.mockRestore();
      if (originalSecret === undefined) delete process.env[secretKey]; else process.env[secretKey] = originalSecret;
      readDb?.close();
      await left?.close().catch(() => {}); await right?.close().catch(() => {});
      await execRoute.close().catch(() => {}); await hostRoute.close().catch(() => {});
      await Promise.all([guardian, server].map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
      fixture?.close();
      const remaining = await readProcessSnapshot(execRoot).catch(() => undefined);
      for (const entry of inventory) {
        for (const proc of [entry.proxy, entry.agent]) {
          if (!proc) continue;
          const live = remaining?.get(proc.pid);
          if (remaining && (!live || !sameProcess(live, proc))) continue;
          try { process.kill(proc.pid, 'SIGKILL'); } catch {}
        }
      }
      // Only children forked by this fixture. Proxies and official CLIs are retired by verified tree identity above.
      for (const child of hostProcesses.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const force = setTimeout(() => { // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
        for (const child of hostProcesses.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 1500);
      force.unref();
      try { await Promise.allSettled(hostProcesses.values()); } finally { clearTimeout(force); }
      hostProcesses.clear();
      for (const dir of [sockets, hostSockets, root]) rmSync(dir, { recursive: true, force: true });
    })();
    return disposing;
  }
  onTestFinished(dispose);

  try {
    installApprovalPrograms(checkout, bin);
    writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href) + ');');
    const wrapped = process.platform === 'win32' && scenario !== 'claude-js';
    const executable = join(bin, scenario === 'claude-js' ? 'cli.js' : wrapped ? 'vendor.exe' : 'vendor');
    const vendorSource = join(checkout, 'apps/supervisor/test', claude ? 'mailbox/claude-account.cjs' : 'support/wire-vendor.cjs');
    writeFileSync(wrapped ? join(bin, 'vendor.cjs') : executable, '#!' + process.execPath + '\n' + readFileSync(vendorSource, 'utf8'), { mode: 0o700 });
    const driverVersion = claude ? createRequire(join(checkout, 'apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk').claudeDriverVersion : 'observed-1';
    writeFileSync(join(execRoot, 'workspace-roots.json'), JSON.stringify([{ ownerDeviceId: execution.deviceId, rootId: 'builds', localPath: cwd }]));
    writeFileSync(join(execRoot, 'execution.json'), JSON.stringify({
      accounts: {
        official: {
          executable, configDir: accountRoot, driverId, driverVersion, authMode: 'subscription', estimatedMicros: 5, windows: [],
          credentials: { a: { sample: 'SOURCE_ALLOWED' } },
          resources: { a: [{ credentialRef: 'missing-browser', resourceKind: 'browserIdentity' }] },
        },
      },
    }));
    process.env[secretKey] = 'fixture-allowed';
    await Promise.all([once(guardian.listen(localIpcPath(sockets, 's.sock')), 'listening'), once(server.listen(localIpcPath(hostSockets, 'dispatch-host-process.sock')), 'listening')]);
    right = createLanNode(executor, b, trust(owner, holder.remote!));
    left = createLanNode(owner, a, trust(executor, hostRoute.options({ address: local, mode: 'world', kind: 'test' }).remote!), () => {
      const [client, srv] = duplexPair();
      right.acceptStream(srv);
      return client;
    });
    await left.connect('wss://127.0.0.1', executor);
    fixture = worldForPeer(hostRoot, executor, 2, {
      connect: (w: object, ex: object, accountRef: string, model: string, account: object) => call('connect', { world: w, execution: ex, accountRef, model, account }),
      async open(link: { connectionGeneration: number }, frame: RemoteOpenRound, context: PeerOpenContext) {
        if (recoveryProbes.length && launches.length === 1) {
          expect(recovery(frame.launch.permit.binding.round.role).account.state).toBe('available');
        }
        pending.push({ link, frame, context });
        launches.push(frame.launch);
        const receipt = await call('open', { link, frame, context });
        expect(receipt.state).toBe('accepted');
        expect(await call('open', { link, frame, context })).toEqual(receipt);
        throw Error('Dropped acknowledgement after durable registration');
      },
      lookup: (link: object, original: PeerLaunch) => call('lookup', { link, original }),
    }, driverId);

    const releaseAll = async () => {
      for (const launch of launches) {
        const seat = { ...launch.permit.binding.round, execution, trees: [launch.tree] };
        await call('release', { world, execution, seat });
      }
    };

    await run({
      world,
      execution,
      hostRoot,
      execRoot,
      cwd,
      accountRoot,
      holder,
      launches,
      pending,
      recoveryProbes,
      getControlAcks: () => controlAcks,
      setRevokeBeforeInput: value => { revokeBeforeInput = value; },
      setCancellingQueue: value => { cancellingQueue = value; },
      getQueuedLaunch: () => queued.promise,
      getRefused: () => refused.promise,
      grant: allowed => fixture.grant(allowed),
      waitPending: async roleId => { await fixture.probes.pending(roleId); },
      observeLogin: async session => {
        fixture.probes.observe(session);
        await fixture.probes.pending(session.round.role.roleId);
      },
      call,
      reconnect: async () => {
        await left.connect('wss://127.0.0.1', executor);
        return left.live(execution)!.connectionGeneration;
      },
      admittedPid,
      expectExited,
      releaseAll,
      activity,
      budget,
      inbox,
      recovery,
      status,
      invalidReportItemId: id => fixture.invalidReportItemId(id),
      wake: async (onConsumed?: () => Promise<void> | void) => {
        completed = Promise.withResolvers<void>();
        void completed.promise.catch(() => {});
        await fixture.wake();
        const launch = launches.at(-1)!;
        expect(launch).toBeDefined();
        if (onConsumed) await onConsumed();
        else await completed.promise;
        expect(callbackError).toBeUndefined();
        return launch;
      },
    });
  } finally {
    await dispose();
  }
}

it.each(['codex', 'claude-js', 'claude-native'] as const)(
  'opens %s on its executor tree without a local world database and retires all processes on release',
  async scenario => {
    await withRemoteHarness(scenario, async h => {
      const launch = await h.wake();
      const round = launch.permit.binding.round;
      const evidence = h.activity(round.role.roleId).remoteExecution!;
      expect(evidence.tree).toEqual(launch.tree);
      expect(evidence.inputState).toBe('consumed');
      expect(h.status(round.role).attempt?.inputState).toBe('consumed');
      const inventory = await readInventory(h.execRoot);
      expect(inventory).toHaveLength(1);
      if (scenario.startsWith('claude')) {
        expect(h.getControlAcks()).toBeGreaterThan(0);
        const prompts = readFileSync(join(h.accountRoot, 'prompts'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(prompts).toHaveLength(1);
        expect(await h.admittedPid(prompts[0].pid)).toBe(inventory[0]!.agent!.pid);
        await h.observeLogin(h.recovery(round.role).session!);
      } else {
        const inputs = readFileSync(join(h.cwd, 'vendor-inputs'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(inputs).toHaveLength(1);
        expect(inputs[0].grants).toEqual([true, false]);
        expect(await h.admittedPid(inputs[0].pid)).toBe(inventory[0]!.agent!.pid);
        const settings = readFileSync(join(h.cwd, 'session-settings'), 'utf8').trim().split('\n').at(-1)!;
        expect(settings).toContain('missing-browser');
        expect(settings).toContain('尚无浏览实例运行时');
        expect(evidence.audits).toEqual(expect.arrayContaining([
          expect.objectContaining({ resourceKind: 'credential', credentialRef: 'sample', result: 'injected' }),
        ]));
        expect(await h.call('lookup', { link: h.pending.at(-1)!.link, original: launch })).toEqual({ launch, state: 'accepted' });
      }
      expect(readdirSync(h.execRoot).some(name => /world|sqlite/i.test(name))).toBe(false);
      const seat = { ...round, execution: h.execution, trees: [launch.tree] };
      expect(await h.call('release', { world: h.world, execution: h.execution, seat })).toEqual({ released: seat });
      expect(await h.holder.metrics!()).toMatchObject({ activeSessions: 0, reservedBytes: 0, queuedLaunchIds: [] });
      await h.expectExited(inventory);
    });
  },
  10_000,
);

it('tracks account recovery probes, denied credential grants, and login loss on codex', async () => {
  await withRemoteHarness('codex', async h => {
    const first = await h.wake();
    const firstRole = first.permit.binding.round.role;
    const firstAccount = h.pending[0]!.context.account;
    await h.waitPending(firstRole.roleId);
    const recoveryBefore = h.recovery(firstRole);
    expect(recoveryBefore.account.state).toBe('available');
    expect(recoveryBefore.session).toBeDefined();
    expect(await h.holder.metrics!({ ...h.world, worldId: 'other' })).toMatchObject({ logins: [] });
    expect(await h.holder.metrics!(h.world)).toMatchObject({ logins: [{ accountRef: firstAccount.accountRef, driverId: 'codex', state: 'loggedIn' }] });

    writeFileSync(join(h.accountRoot, 'fixture-login'), '');
    await h.observeLogin(recoveryBefore.session!);
    expect(h.recovery(firstRole)).toMatchObject({ account: { state: 'loginRequired' }, state: 'needsOfficialLogin' });
    rmSync(join(h.accountRoot, 'fixture-login'));

    h.grant(false);
    const second = await h.wake();
    expect(first.tree.launchId).not.toBe(second.tree.launchId);
    expect(h.recoveryProbes).toContain(first.permit.binding.round.attemptId);
    const inputs = readFileSync(join(h.cwd, 'vendor-inputs'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(inputs).toHaveLength(2);
    expect(inputs.at(-1).grants).toEqual([false, false]);
    const secondAudits = h.activity(second.permit.binding.round.role.roleId).remoteExecution?.audits ?? [];
    expect(secondAudits.some(a => a.resourceKind === 'credential' && a.result === 'injected')).toBe(false);
    const settings = readFileSync(join(h.cwd, 'session-settings'), 'utf8').trim().split('\n').at(-1)!;
    expect(settings).toContain('missing-browser');
    expect(settings).toContain('尚无浏览实例运行时');

    const inventory = await readInventory(h.execRoot);
    await h.releaseAll();
    expect(await h.holder.metrics!()).toMatchObject({ activeSessions: 0, reservedBytes: 0, queuedLaunchIds: [] });
    await h.expectExited(inventory);
  });
}, 10_000);

it('queues remote launches under memory pressure and releases queued reservations cleanly', async () => {
  await withRemoteHarness('codex', async h => {
    memory.available = 0;
    h.setCancellingQueue(true);
    const waiting = await h.wake(async () => {
      expect(await h.getQueuedLaunch()).toBe(h.launches[0]!.tree.launchId);
    });
    const role = waiting.permit.binding.round.role;
    expect(await h.holder.metrics!()).toMatchObject({ activeSessions: 0, queuedLaunchIds: [waiting.tree.launchId] });
    expect(h.activity(role.roleId).remoteExecution?.inputState).toBe('possiblySent');
    expect(h.activity(role.roleId).remoteExecution?.billing.state).toBe('reserved');
    expect((await h.budget()).world.reserved).toBeGreaterThan(0);

    const seat = { ...waiting.permit.binding.round, execution: h.execution, trees: [waiting.tree] };
    expect(await h.call('release', { world: h.world, execution: h.execution, seat })).toEqual({ released: seat });
    expect(h.activity(role.roleId).remoteExecution?.billing.state).toBe('released');
    expect((await h.budget()).world.reserved).toBe(0);
    expect(await h.holder.metrics!()).toMatchObject({ activeSessions: 0, queuedLaunchIds: [], reservedBytes: 0 });
  });
}, 10_000);

it('blocks vendor input dispatch and releases reservations when grants are revoked before consume', async () => {
  await withRemoteHarness('codex', async h => {
    h.setRevokeBeforeInput(true);
    const revoked = await h.wake(() => h.getRefused());
    const round = revoked.permit.binding.round;
    expect(existsSync(join(h.cwd, 'vendor-inputs'))).toBe(false);
    expect(h.status(round.role).attempt?.state).toBe('released');
    const evidence = h.activity(round.role.roleId).remoteExecution;
    expect(evidence?.roundState).toBe('released');
    expect(evidence?.inputState).not.toBe('consumed');
    expect(evidence?.billing.state).toBe('released');
    expect((await h.budget()).world.reserved).toBe(0);
    expect(await h.holder.metrics!()).toMatchObject({ activeSessions: 0, queuedLaunchIds: [] });
  });
}, 10_000);

it('rejects stale links, answers live tree challenges, validates malformed calls, and keeps credentials off disk', async () => {
  await withRemoteHarness('codex', async h => {
    await h.wake();
    const original = h.pending[0]!;
    const generation = await h.reconnect();
    expect(generation).toBeGreaterThan(original.link.connectionGeneration);
    await expect(h.call('open', original)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
    const link = { ...original.link, connectionGeneration: generation };
    await expect(h.call('open', { ...original, link })).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(await h.call('lookup', { link, original: original.frame.launch })).toEqual({ state: 'accepted', launch: original.frame.launch });
    expect(readFileSync(join(h.cwd, 'vendor-inputs'), 'utf8').trim().split('\n')).toHaveLength(1);

    const inventory = await readInventory(h.execRoot);
    const firstTree = inventory.find(entry => entry.tree.launchId === original.frame.launch.tree.launchId)!;
    const challenge = {
      tree: firstTree.tree,
      kind: 'tree.challenge' as const,
      challenge: randomUUID(),
      header: { ...original.frame.launch.header, requestId: randomUUID(), connectionGeneration: generation },
    };
    const reply = await challengeTree(firstTree.controlSocket, challenge);
    expect(reply.challenge).toBe(challenge.challenge);
    expect(reply.agent).toEqual(firstTree.agent);

    await h.releaseAll();
    expect(await h.holder.metrics!()).toMatchObject({ activeSessions: 0, reservedBytes: 0, queuedLaunchIds: [] });
    await h.expectExited(inventory);

    for (const path of [h.hostRoot, join(h.execRoot, 'peer-launches'), join(h.execRoot, 'tree-inventory')]) {
      for (const file of readdirSync(path, { withFileTypes: true }).filter(f => f.isFile())) {
        expect(readFileSync(join(path, file.name)).includes(Buffer.from('fixture-allowed'))).toBe(false);
      }
    }
    await expect(h.call('open', { link, frame: null, context: {} })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    await expect(h.call('accountProbe', { world: h.world, execution: h.execution, probe: {} })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    await expect(h.call('connect', { world: h.world, execution: h.execution, account: {} })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  });
}, 10_000);
