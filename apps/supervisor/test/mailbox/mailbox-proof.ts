import { firstWorldPage, idleDeliveries } from '../performance/first-page-and-delivery.js';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { mailboxPlatform } from './mailbox-platform.js';
import { cachedProgram, proxyName } from '../support/approval-programs.js';
import { execFile, execFileSync, fork, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, symlinkSync, unlinkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import type { FrameHeader } from '@rawdesk/contracts/driver';
import type { InboxItem } from '@rawdesk/contracts/owner';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { proveWakeups, proveWaitRecovery } from './wakeups.js';
import { macOSLayout, type WorldAddress, type RoleAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import { engineAt, listenLocal, localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { expect, it, onTestFinished, vi } from 'vitest';
import { canonicalOwnerJSON, challengeRequest } from '../../../../packages/command-runtime/src/owner-authorize.js';
import { deviceInventoryRoot, inventoryKey } from '../../src/inventory.js';
import { hostTrees } from '../../src/host-trees.js';
import { proveAccountAdmission, provePlacement, proveVendorRecovery } from './placement.js';
import { reapFixtureProcesses, recordFixtureProcess, witnessFixtureFamily } from '../hosts/fixture-processes.js';
import { dispatchControls, hostDispatch } from '../../src/host-dispatch.js';
import { launchMessages, reportMessages } from '../../src/host-messages.js';
import { hostSessions, type Host } from '../../src/host-session.js';
import { hostTools } from '../../src/host-tools.js';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';

const spawnedTrees = vi.hoisted(() => new Map<string, Map<ChildProcess, Promise<void>>>());

const fixtureRoot = fileURLToPath(new URL('../../../..', import.meta.url));

// Keep the test peer and timing probe fixed while executing the selected build.
async function timingSupervisor(root: string) {
  const load = (name: string) => import(pathToFileURL(join(root, 'apps/supervisor/target/src', name + '.js')).href);
  const [trees, dispatch, messages, session] = await Promise.all([
    load('host-trees'), load('host-dispatch'), load('host-messages'), load('host-session'),
  ]);
  return { hostTrees: trees.hostTrees, hostDispatch: dispatch.hostDispatch, dispatchControls: dispatch.dispatchControls,
    launchMessages: messages.launchMessages, reportMessages: messages.reportMessages, hostSessions: session.hostSessions
  } as typeof localSupervisor;
}
const localSupervisor = { hostTrees, hostDispatch, dispatchControls, launchMessages, reportMessages, hostSessions };

function createSignalHub() {
  let revision = 0;
  let next = Promise.withResolvers<void>();
  const bump = () => {
    revision++;
    next.resolve();
    next = Promise.withResolvers<void>();
  };
  return {
    bump,
    currentRevision: () => revision,
    changed: () => next.promise,
  };
}

async function waitForEvents<T>(
  hub: ReturnType<typeof createSignalHub>,
  extraDirs: string[],
  files: string[],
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
  const currentRev = hub.currentRevision;
  const watchers: ReturnType<typeof watch>[] = [];
  const watchedDirs = new Set<string>();
  const watchDir = (dir: string) => {
    if (watchedDirs.has(dir) || !existsSync(dir)) return;
    watchedDirs.add(dir);
    try {
      const watcher = watch(dir, { persistent: false }, () => {
        hub.bump();
      });
      watcher.on('error', () => {});
      watchers.push(watcher);
    } catch {}
  };
  for (const dir of extraDirs) watchDir(dir);
  for (const file of files) {
    try {
      watchDir(existsSync(file) && statSync(file).isDirectory() ? file : dirname(file));
    } catch { watchDir(dirname(file)); }
  }
  const proc = engine();
  proc?.once('exit', exited);
  if (proc && (proc.exitCode !== null || proc.signalCode !== null)) exited();
  try {
    for (;;) {
      const seen = currentRev();
      for (const file of files) {
        try {
          watchDir(existsSync(file) && statSync(file).isDirectory() ? file : dirname(file));
        } catch { watchDir(dirname(file)); }
      }
      try {
        const value = await Promise.race([closed.promise, Promise.resolve().then(() => {
          if (fatal) throw fatal;
          return check();
        })]);
        if (fatal) throw fatal;
        return value;
      } catch (error) {
        if (fatal) throw fatal;
        last = error;
      }
      if (currentRev() === seen) await Promise.race([hub.changed(), closed.promise]);
    }
  } finally {
    proc?.off('exit', exited);
    for (const watcher of watchers) watcher.close();
  }
}

// The sandbox denies the system boot UUID and global kernel limits. Substitute
// these kernel responses only. The process count and both whole-tree samples use libproc.
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  const wrapped = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  Object.defineProperty(wrapped, promisify.custom, { value(file: string, args: string[], ...rest: unknown[]) {
    if (file === '/usr/sbin/sysctl') return Promise.resolve({ stdout: args[1] === 'kern.bootsessionuuid' ? 'fixture-boot' : '20000\n200000\n2000' });
    if (args[0] === '--usage' && existsSync(join(dirname(file), 'partial-sample'))) {
      return run(file, args).then(({ stdout }) => ({ stdout: JSON.stringify(JSON.parse(stdout).map((row: object) => ({ ...row, fileDescriptors: null }))) }));
    }
    return Reflect.apply(run, undefined, [file, args, ...rest]);
  } });
  return { ...actual, execFile: wrapped, spawn: (...args: Parameters<typeof actual.spawn>) => {
    const options = args[2];
    if (typeof args[0] === 'string' && args[0].endsWith('/rawdesk-tree-proxy') && options?.env) {
      const shim = join(dirname(args[0]), 'boot-probe.dylib');
      if (existsSync(shim)) options.env = { ...options.env, DYLD_INSERT_LIBRARIES: shim };
    }
    const child = actual.spawn(...args);
    if (options?.env?.RAWDESK_TREE_LAUNCH) {
      const { local } = JSON.parse(options.env.RAWDESK_TREE_LAUNCH);
      const trees = spawnedTrees.get(local.instanceId);
      if (trees) {
        const exited = new Promise<void>(resolve => {
          child.once('close', () => resolve());
          child.once('error', () => { if (!child.pid) resolve(); });
        });
        trees.set(child, exited);
      }
    }
    return child;
  } };
});

const MAILBOX_ORG_APPLY_ID = 'mailbox-proof-org';
const requireEngineOrg = createRequire(join(fixtureRoot, 'apps/engine/package.json'));
const { stableOrgEntityId, stableOrgObjectId } = requireEngineOrg('@rawdesk/organization/org') as {
  stableOrgEntityId(worldId: string, requestId: string, localKey: string): string;
  stableOrgObjectId(worldId: string, orgId: string, kind: 'node' | 'role' | 'relation', localKey: string): string;
};
const { companyLikeApplySteps, companyLikeIds } = requireEngineOrg('@rawdesk/organization/fixtures/company-like') as {
  companyLikeApplySteps(options?: { includeRawLink?: boolean }): unknown[];
  companyLikeIds(worldId: string, applyRequestId: string): { orgId: string; nodeId: string; leadId: string; coordinatorId: string; executorId: string };
};
const MAILBOX_ORG_KEY_MAP: Record<string, string> = {
  leader: 'lead',
  pm: 'coordinator',
  worker: 'executor',
  business: 'main',
};
export const mailboxCompanyIds = (worldId: string) => companyLikeIds(worldId, MAILBOX_ORG_APPLY_ID);
const presetObjectId = (worldId: string, kind: 'node' | 'role', key: string) =>
  stableOrgObjectId(worldId, stableOrgEntityId(worldId, MAILBOX_ORG_APPLY_ID, 'company'), kind, MAILBOX_ORG_KEY_MAP[key] ?? key);
const presetRoleId = (worldId: string, key: string) =>
  key === 'raw' ? 'raw' : presetObjectId(worldId, 'role', key);

export const mailboxTitle = 'drives %s through the public mailbox and engine report writer';

export function mailboxCase(scenario: string, timeoutMs = 25_000) {
  // Stage-2 shipped on macOS. The mailbox fixture uses the Darwin sampler and Unix-domain sockets.
  const macIt = process.platform === 'darwin' ? it : it.skip;
  macIt(mailboxTitle.replace('%s', scenario), () => proveMailbox(scenario), timeoutMs);
}

type ChainFixture = { world: WorldAddress; workspace: WorkspaceRef; cfg: string; client: ReturnType<typeof engineAt> };

type MailboxExercise = {
  driver: 'claude' | 'codex' | 'agy'; program: string;
  // Off by default: the supervisor's tool sessions are stubs and no tool hook is answered.
  // On: the real host tools answer the vendor's tool hooks and approval checks through the engine.
  tools?: true;
  run(f: {
    client: ReturnType<typeof engineAt>;
    world: WorldAddress;
    role: RoleAddress;
    roleFor(id: string): RoleAddress;
    workspace: WorkspaceRef;
    scope: { scope: string; worldId: string; scopeId: string };
    root: string;
    accountRef: string;
    db: DatabaseSync;
    hub: ReturnType<typeof createSignalHub>;
    signal: AbortSignal;
    waitUntil<T>(label: string, check: () => T | Promise<T>, options?: { files?: readonly string[] }): Promise<T>;
    hasCancelReady(attemptId: string): boolean;
    query(method: string, target: any, params: object): Promise<any>;
    cmd(method: string, target: any, params: object): Promise<any>;
    select(target: RoleAddress, ref?: string): Promise<void>;
    authorise(method: string, targetId: string, params: Record<string, unknown>, expectedVersion: number): Promise<void>;
  }): Promise<void>;
};
export const proveMailbox = (scenario: string) => runMailbox(scenario);
export const proveWorldChain = (chain: (fixture: ChainFixture) => Promise<void>) => runMailbox('world-chain', chain);

type TimingProbes = {
  firstPage: typeof firstWorldPage;
  deliveries(...args: Parameters<typeof idleDeliveries>): Promise<unknown>;
};

// The caller chooses its batch size and collects observations inside the callbacks,
// while the instance, database, authenticated client and native tree are still live.
export async function sampleDeliveryTiming<Page, Deliveries>(probes: {
  firstPage(...args: Parameters<TimingProbes['firstPage']>): Promise<Page>;
  deliveries(...args: Parameters<TimingProbes['deliveries']>): Promise<Deliveries>;
}, artifactRoot?: string) {
  let page!: Page, deliveries!: Deliveries;
  await runMailbox('delivery-timing', undefined, {
    async firstPage(...args) { page = await probes.firstPage(...args); },
    async deliveries(...args) { deliveries = await probes.deliveries(...args); },
  }, artifactRoot);
  return { page, deliveries };
}

export async function runMailbox(scenario: string, exerciseOrChain?: MailboxExercise | ((fixture: ChainFixture) => Promise<void>),
  probes: TimingProbes = { firstPage: firstWorldPage, deliveries: idleDeliveries }, artifactRoot = fixtureRoot) {
  const checkout = resolve(artifactRoot);
  const chain = typeof exerciseOrChain === 'function' ? exerciseOrChain : undefined;
  const exercise = typeof exerciseOrChain === 'object' ? exerciseOrChain : undefined;
  const timing = scenario === 'delivery-timing';
  const supervisorRuntime = timing ? await timingSupervisor(checkout) : localSupervisor;
  const packaged = timing && existsSync(join(checkout, 'bin/engine.js'));
  const engineEntry = join(checkout, packaged ? 'bin/engine.js' : 'apps/engine/target/src/main.js');
  const hostEntry = join(checkout, packaged ? 'bin/driver-host.js' : 'apps/driver-host/target/src/main.js');
  const secretForm = scenario === 'codex-form' || scenario === 'codex-form-revoked';
  const wait = <T>(_label: string, work: Promise<T>) => work;
  const directSelection = ['codex', 'agy', 'claude'].includes(scenario);
  const driver = exercise ? exercise.driver : secretForm ? 'codex' : (chain || timing) ? 'claude' : (scenario.endsWith('-account') || scenario.endsWith('-child')) ? scenario.split('-')[0]! : scenario === 'waiting-tool' ? 'claude' : ['pricing','placement','accounts','wakeups','concurrent','clock-race'].includes(scenario) ? 'codex'
    : ['agy-load','wait-exited','wait-resident'].includes(scenario) ? 'agy' : scenario;
  const { claudeDriverVersion } = createRequire(join(checkout, 'apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk');
  const home = mkdtempSync(join(tmpdir(), 'rd-'));
  const { layout, deliveryLog, executable: vendor, script: vendorScript } = mailboxPlatform();
  const root = layout.instanceRoot(home, (chain ? 'ichain-' : 'wire-') + randomUUID().slice(0, 8));
  mkdirSync(root, { recursive: true });
  const local = { deviceId: 'local', instanceId: basename(root) };
  const endpoint = { instanceId: local.instanceId, instanceRoot: root };
  const sockets = socketDirectory(endpoint), launch = 'engine';
  const hosts = new Map<string, Host>(), connections = new Set<Socket>();
  const key = randomUUID(), cfg = join(root, 'account'), bin = join(root, 'bin');
  const installed = (name: string, source: string) => writeFileSync(join(bin, name), '#!' + process.execPath + '\n' + readFileSync(source, 'utf8'), { mode: 0o700 });
  let servingVersion = root;
  const buildRoot = join(root, 'versions', 'v1-' + '1'.repeat(64));
  const registration = { ...local, engineLaunchId: launch };
  const trees = new Map<ChildProcess, Promise<void>>();
  spawnedTrees.set(local.instanceId, trees);
  let disposing: Promise<void> | undefined;
  async function disposeProof() {
    if (disposing) return disposing;
    disposing = (async () => {
      if (clockShifted) vi.mocked(Date.now).mockRestore();
      launchGate.resolve();
      try {
        await stopEngine();
      } finally {
        closing = true;
        await Promise.allSettled([...hosts.values()].map(host => host.start));
        for (const host of hosts.values()) {
          host.closing = true;
          if (host.child.pid) await witnessFixtureFamily(root, host.child.pid).catch(() => {});
          host.child.kill?.('SIGTERM');
        }
        for (const socket of connections) socket.destroy();
        try {
          // Capture even a detached proxy whose first inventory write never finished.
          for (const child of trees.keys()) {
            if (child.pid && child.exitCode === null && child.signalCode === null) await witnessFixtureFamily(root, child.pid);
          }
          await reapFixtureProcesses(root);
          for (const pid of registrations) {
            try { process.kill(pid, 'SIGKILL'); } catch {}
          }
          await Promise.all([...trees].map(async ([child, exited]) => {
            if (!child.pid) return; // A failed spawn never owned a process to reap.
            if (child.exitCode !== null || child.signalCode !== null) return exited;
            child.kill();
            const force = setTimeout(() => child.kill('SIGKILL'), 1500); // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
            try { await exited; } finally { clearTimeout(force); }
          }));
        }
        finally {
          worldAbort?.abort();
          spawnedTrees.delete(local.instanceId);
          server.close();
          db?.close();
          rmSync(sockets, { recursive: true, force: true });
          rmSync(home, { recursive: true, force: true });
        }
      }
    })();
    return disposing;
  }
  try { onTestFinished(disposeProof); }
  catch (error) {
    if (!String(error).includes('onTestFinished')) throw error;
  }
  let closing = false;
  const stopping = () => closing;
  const hub = createSignalHub();
  const errors: unknown[] = [];
  const onError = (error: unknown) => { errors.push(String(error)); hub.bump(); };
  const resolvingSeats = new Set();
  const registrations: number[] = [], forgotten: number[] = [];
  let cancelAllocation = false;
  const recordHost = async (pid: number) => {
    await recordFixtureProcess(root, pid);
    registrations.push(pid);
    if (cancelAllocation) resolvingSeats.clear();
    hub.bump();
    return async () => { forgotten.push(pid); hub.bump(); };
  };
  const toolWriters = new Map();
  const realTools = exercise?.tools && hostTools({ sockets, hosts, gitTools: await resolveGitTools(), writers: toolWriters, transfers: new Map(),
    writerCall: (_writer, action, value) => privateCall(action, value as object), local,
    supervisor: { endpointFor: () => supervisor.endpointFor() } as any });
  const services = { instanceRoot: root, local, sockets, hosts, stopping, onError, writers: new Map(), transfers: new Map(),
    development: undefined, retire() {}, writerCall: async () => { throw Error('Unexpected handoff'); },
    releaseSeatTree: async () => {}, tools: realTools || { forgetHost() {}, adopt() {}, closeToolReports() {} } };
  const messages = new Map(Object.entries({ ...supervisorRuntime.launchMessages(services), ...realTools && realTools.messages,
    ...supervisorRuntime.reportMessages({ ...services, closeToolReports: services.tools.closeToolReports } as any) }));
  const originalV2 = Promise.withResolvers<Host>();
  const waitingLookup = Promise.withResolvers<string>();
  const terminal = Promise.withResolvers<void>();
  const controlled = Promise.withResolvers<any>();
  let lookup: (() => void) | undefined;
  let reconnect: { request: any; identity: any; link: any } | undefined;
  let privateCall: (action: string, value: object) => Promise<any>;
  const handoffFacts: string[] = [];
  if (scenario === 'claude') {
    const report = messages.get('report')!;
    messages.set('report', (s, m) => {
      if (m.params.kind !== 'driver.roundOpenedV2') return report(s, m);
      // The real writer receives the report. Drop its ACK on the old link.
      s.send({ ...m, id: 'lost-ack/' + m.id });
      originalV2.resolve(s.current);
    });
    messages.set('handoffReport', async ({ current }, m) => {
      try {
        const { request, identity, link } = reconnect!;
        const { attemptId } = current.open.permit.binding.round;
        const frame = m.params as { kind: string; header: FrameHeader };
        const result = frame.kind === 'driver.checkpoint'
          ? await privateCall('reconnectCheckpoint', { attemptId, link, identity, checkpoint: frame })
          : await privateCall('reconnectReport', { attemptId, link, tree: current.tree, report: frame });
        handoffFacts.push(frame.kind);
        if (frame.kind === 'driver.roundOpenedV2') {
          expect(frame.header.connectionGeneration).toBe(request.header.connectionGeneration);
          expect(readCheckpoint(current).extraReports.some((r: any) => r.report.kind === frame.kind)).toBe(true);
        }
        current.child.send({ id: m.id, result });
        if (frame.kind === 'driver.terminal') terminal.resolve();
      } catch (error) { onError(error); current.child.send({ id: m.id, error: String(error) }); }
    });
    messages.set('issuedIntervention', ({ current }, m) => {
      waitingLookup.resolve(String(m.params));
      lookup = () => { void privateCall('issuedIntervention', { id: m.params, round: current.open.permit.binding.round,
        link: reconnect!.link }).then(result => current.child.send({ id: m.id, result }),
        error => current.child.send({ id: m.id, error: String(error) })); };
    });
    messages.set('attached', (_s, m) => { if ('error' in m && m.error) onError(m.error); else handoffFacts.push('attached'); });
    messages.set('controlled', (_s, m) => controlled.resolve(m));
    messages.set('retire', ({ current }) => {
      const checkpoint = readCheckpoint(current);
      if (!handoffFacts.includes('attached') || checkpoint.reports.length || checkpoint.extraReports?.length)
        onError('Retired before attachment or durable report drain');
      handoffFacts.push('retire');
    });
  }
  function readCheckpoint(host: Host) {
    return JSON.parse(readFileSync(join(root, 'trees', host.tree.launchId, 'driver.json'), 'utf8'));
  }
  const supervisor = { endpointFor: () => registration, children: new Map() };
  const { releaseSeatTree: releaseTree, treeControl, holder } = supervisorRuntime.hostTrees({ ...services, versionRoot: root, resolvingSeats, supervisor } as any);
  const launchGate = Promise.withResolvers<void>();
  if (scenario === 'concurrent') {
    const launchTree = messages.get('launch')!;
    messages.set('launch', async (session, msg) => {
      if (session.current.seat.role.roleId === presetRoleId(session.current.seat.role.worldId, 'leader')) await launchGate.promise;
      return launchTree(session, msg);
    });
  }
  const cancelReadyTargets = new Map<string, any>();
  const cancelReadyAttempts = new Set<string>();
  const consumedCounts = new Map<string, number>();
  const accountStateCounts = new Map<string, number>();
  const roundRuntimes = new Map<string, any>();
  let roundOpenedRuntime: unknown;
  for (const [name, fn] of [...messages]) {
    messages.set(name, async (s, m) => {
      try {
        return await fn(s, m);
      } finally {
        if (name === 'report' && m?.params) {
          const fact = m.params as Record<string, any>;
          if (fact.kind === 'driver.cancelReady' && fact.target?.round?.role?.roleId) {
            cancelReadyTargets.set(fact.target.round.role.roleId, fact.target);
            if (fact.target.round.attemptId) cancelReadyAttempts.add(fact.target.round.attemptId);
          } else if (fact.kind === 'driver.consumed' && fact.target?.round?.attemptId) {
            const id = fact.target.round.attemptId;
            consumedCounts.set(id, (consumedCounts.get(id) ?? 0) + 1);
          } else if (fact.kind === 'driver.accountState' && fact.target?.round?.attemptId) {
            const id = fact.target.round.attemptId;
            accountStateCounts.set(id, (accountStateCounts.get(id) ?? 0) + 1);
          } else if (fact.kind === 'driver.roundOpenedV2' && fact.runtime) {
            roundOpenedRuntime = fact.runtime;
            if (fact.target?.round?.attemptId) roundRuntimes.set(fact.target.round.attemptId, fact.runtime);
          }
        }
        hub.bump();
      }
    });
  }
  const serveHost = supervisorRuntime.hostSessions({ ...services, messages } as any);
  const rawHandlers: Record<string, any> = {
    ...supervisorRuntime.dispatchControls(services as any), treeControl, holder,
    approval: realTools ? realTools.approval : (_notification: unknown, socket: Socket) => { socket.end(JSON.stringify({ value: null }) + '\n'); },
  };
  for (const [name, fn] of Object.entries(rawHandlers)) {
    rawHandlers[name] = async (...args: unknown[]) => {
      try { return await fn(...args); } finally { hub.bump(); }
    };
  }
  const serve = supervisorRuntime.hostDispatch({ ...services, releaseSeatTree: async (...args: any[]) => {
    try { return await releaseTree(...(args as [any])); } finally { hub.bump(); }
  }, key, resolvingSeats, recordHost, serveHost, handlers: new Map(Object.entries(rawHandlers)),
    ...(scenario === 'agy-child' && { verifyBuild(build: { buildId: string; artifactDigest: string }) {
      if (build.buildId !== 'v1' || build.artifactDigest !== '1'.repeat(64)) throw Error('Untrusted build');
      return Promise.resolve();
    } }), supervisor } as any);
  let beforeClockJump: (round: Host['open']['permit']['binding']['round']) => Promise<void>;
  let clockShifted = false;
  const wallTime = Date.now;
  const server = createServer(socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    const dispatch = () => serve(socket, servingVersion, launch).catch(error => { onError(error); socket.destroy(); });
    if (!['wait-exited','clock-race'].includes(scenario)) { void dispatch(); return; }
    // Inject a tree exit between the engine's boundary check and the holder's inspection.
    const chunks: Buffer[] = [];
    const inspect = async () => {
      const chunk = socket.read() as Buffer | null;
      if (!chunk) return;
      chunks.push(chunk);
      const packet = Buffer.concat(chunks);
      const end = packet.indexOf(10);
      if (end < 0) return;
      socket.off('readable', readable);
      const frame = JSON.parse(packet.toString('utf8', 0, end));
      if (scenario === 'clock-race' && frame.wakeGeneration && !clockShifted) {
        clockShifted = true;
        await beforeClockJump(frame.open.permit.binding.round);
        vi.spyOn(Date, 'now').mockImplementation(() => wallTime() + 1500);
      }
      const wait = frame.wakeHost?.wait;
      if (scenario === 'wait-exited' && wait) {
        const host = hosts.get(wait.session.tree.launchId);
        if (host) await releaseTree({ ...host.seat, tree: host.tree });
      }
      socket.unshift(packet);
      await dispatch();
    };
    function readable() {
      void inspect().catch(error => { onError(error); socket.destroy(); });
    }
    socket.on('readable', readable);
  });
  let engine: ReturnType<typeof fork> | undefined, db: DatabaseSync | undefined;
  let worldAbort: AbortController | undefined;
  let subscribedWorld: WorldAddress | undefined;
  function attachWorldStreams(targetWorld: WorldAddress) {
    subscribedWorld = targetWorld;
    worldAbort?.abort();
    const ac = new AbortController();
    worldAbort = ac;
    const streamClient = engineAt(endpoint, launch);
    const pump = (method: string, params: object) => {
      void (async () => {
        let iter: AsyncIterator<unknown> | undefined;
        const onAbort = () => { void iter?.return?.(); };
        ac.signal.addEventListener('abort', onAbort, { once: true });
        try {
          iter = (streamClient.subscribe({ protocolMajor: 1, commandId: randomUUID(), method, target: targetWorld, params } as any) as AsyncIterable<unknown>)[Symbol.asyncIterator]();
          for (;;) {
            const step = await iter.next();
            if (step.done || ac.signal.aborted) break;
            hub.bump();
          }
        } catch {} finally { ac.signal.removeEventListener('abort', onAbort); }
      })();
    };
    pump('activity.subscribe', { after: { commitSequence: 0, atCommitEnd: true } });
    pump('inbox.subscribe', { afterSequence: 0 });
    pump('system.subscribe', { afterSequence: 0 });
  }
  async function stopEngine() {
    worldAbort?.abort();
    worldAbort = undefined;
    if (!engine || engine.exitCode !== null || engine.signalCode !== null) return;
    const stoppingEngine = engine;
    const done = once(stoppingEngine, 'exit');
    const force = setTimeout(() => stoppingEngine.kill('SIGKILL'), 5_000); // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
    try {
      stoppingEngine.kill();
      await wait('engine exit', done);
    } finally { clearTimeout(force); }
  }
  const workspace = { ownerDeviceId: local.deviceId, rootId: 'office', relativePath: '.' };
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  try {
    const { x, y } = keys.publicKey.export({ format: 'jwk' });
    writeFileSync(join(root, 'owner-control.json'), JSON.stringify({ controlId: 'fixture-owner',
      publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64') }));
    if (timing) {
      console.info('I14 instance', root);
      mkdirSync(join(root, 'logs'));
      writeFileSync(deliveryLog(root), '', { mode: 0o600 });
    }
    mkdirSync(cfg); mkdirSync(bin); mkdirSync(sockets, { recursive: true });
    writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(hostEntry).href) + ');');
    const program = chain ? 'apps/supervisor/test/delivery/chain-vendor.cjs'
      : scenario === 'claude-account' ? 'apps/supervisor/test/mailbox/claude-account.cjs'
      : ['waiting-tool','claude-child'].includes(scenario) ? 'apps/supervisor/test/mailbox/background.cjs'
      : driver === 'claude' ? 'apps/supervisor/test/support/fixture-cli.cjs' : 'apps/supervisor/test/support/wire-vendor.cjs';
    installed(vendorScript, exercise?.program ?? join(fixtureRoot, program));
    const installNative = (source: string, target: string) =>
      process.platform === 'win32' ? copyFileSync(source, target) : symlinkSync(source, target);
    installNative(join(checkout, packaged ? 'bin' : 'apps/tree-proxy/target/release', proxyName), join(bin, proxyName));
    const helpers = process.platform === 'darwin' ? ['process-identity', 'boot-probe.dylib'] as const
      : process.platform === 'win32' ? ['vendor.exe'] as const : [];
    for (const name of helpers) installNative(cachedProgram(fixtureRoot, name), join(bin, name));
    if (scenario === 'agy-child') {
      mkdirSync(buildRoot, { recursive: true });
      cpSync(bin, join(buildRoot, 'bin'), { recursive: true, verbatimSymlinks: true });
      writeFileSync(join(buildRoot, 'build-manifest.json'), JSON.stringify({ manifest: { build: { buildId: 'v1', artifactDigest: '1'.repeat(64) } } }));
      servingVersion = buildRoot;
      unlinkSync(join(bin, 'vendor')); symlinkSync(join(servingVersion, 'bin/vendor'), join(bin, 'vendor'));
    }
    const createCommandId = randomUUID();
    const predictedWorldId = createHash('sha256')
      .update(JSON.stringify([local.deviceId, local.instanceId, local.deviceId, 'owner', 'owner', 1, createCommandId]))
      .digest('hex');
    const businessId = presetObjectId(predictedWorldId, 'node', 'business');
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance: local, key }));
    writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...workspace, localPath: root }]));
    const profile = { driverId: driver, executable: join(bin, vendor),
      configDir: cfg, ...(driver === 'agy' && { sharedRoot: cfg }),
      driverVersion: driver === 'claude' ? claudeDriverVersion : 'adapter-test', model: 'fixture-model', currency: 'USD', estimatedMicros: scenario === 'wakeups' ? 1 : 0, estimateSource: 'local-test', windows: [], ...((secretForm || scenario === 'wakeups') && { credentials: { [businessId]: { allowed: 'SOURCE_ALLOWED', ungranted: 'SOURCE_DENIED' } } }) };
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { official: profile },
      ...(directSelection && { localAgents: [{ registration: { execution: local, driverId: driver, authMode: 'subscription', configRef: 'official' },
        name: driver, executable: profile.executable, configDir: cfg, state: 'available', authenticated: true }] }) }));
    server.listen(localIpcPath(sockets, 'dispatch-' + launch + '.sock'));
    await wait('dispatch socket', once(server, 'listening'));
    const clockModule = join(root, 'test-clock.cjs');
    if (scenario === 'wakeups' || scenario === 'claude-account') {
      writeFileSync(join(root, 'clock-offset'), '0');
      writeFileSync(clockModule, `const now = Date.now;
        Date.now = () => now() + Number(require('node:fs').readFileSync(require('node:path').join(__dirname, 'clock-offset'), 'utf8'));`);
    }
    if (scenario === 'placement' || scenario === 'accounts') {
      const profile = JSON.parse(readFileSync(join(root, 'execution.json'), 'utf8')).accounts.official;
      const accounts: Record<string, unknown> = { official: profile };
      for (const kind of ['codex','agy','claude']) {
        const dir = join(root, kind);
        mkdirSync(dir);
        installed(kind, join(checkout, kind === 'claude' ? 'apps/supervisor/test/support/fixture-cli.cjs' : 'apps/supervisor/test/support/wire-vendor.cjs'));
        accounts[kind] = { ...profile, driverId: kind, executable: join(bin, kind), configDir: dir,
          contextCapacity: { model: 'fixture-model', contextTokens: 1000000, outputReserveTokens: 100, estimateMarginTokens: 100 },
          ...(kind === 'agy' && { sharedRoot: dir }), ...(kind === 'claude' && { driverVersion: claudeDriverVersion }) };
      }
      if (scenario === 'accounts') {
        const configDir = join(root, 'codex-api');
        mkdirSync(configDir);
        accounts['codex-api'] = {
          ...profile, driverId: 'codex', authMode: 'apiKey', configDir, estimatedMicros: 17,
          contextCapacity: { model: 'fixture-model', contextTokens: 1000000, outputReserveTokens: 100, estimateMarginTokens: 100 },
        };
      }
      writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts }));
    }
    const startEngine = async (initial: (typeof local & { worldId: string })[] = []) => {
      const sourceEnvironment: Record<string, string> = {};
      for (const world of initial) for (const ref of ['allowed','ungranted']) {
        const hash = createHash('sha256').update(JSON.stringify(['node', world.worldId, presetObjectId(world.worldId, 'node', 'business'), local.deviceId, local.instanceId, ref])).digest('hex');
        sourceEnvironment['RAWDESK_CREDENTIAL_' + hash] = 'fixture-' + ref;
      }
      engine = fork(engineEntry, ['--instance=' + local.instanceId], { cwd: root, execArgv: timing ? ['--require', join(fixtureRoot, 'apps/supervisor/test/performance/engine-profile.cjs')] : (scenario === 'wakeups' || scenario === 'claude-account') ? ['--require', clockModule] : [],
        env: { PATH: process.env.PATH, HOME: root, RAWDESK_EXECUTION_LINK: key, ...sourceEnvironment,
          ...(process.platform === 'win32' && { USERPROFILE: root, LOCALAPPDATA: join(root, 'AppData', 'Local'),
            APPDATA: join(root, 'AppData', 'Roaming'), SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, TEMP: tmpdir(), TMP: tmpdir() }) },
        stdio: ['ignore','ignore','inherit','ipc'] });
      const startingEngine = engine;
      const abort = new AbortController();
      const ready = Promise.race([
        once(startingEngine, 'message', { signal: abort.signal }),
        once(startingEngine, 'exit', { signal: abort.signal }).then(([code, signal]) => {
          throw Error('Engine exited before registration: ' + (signal ?? code));
        }),
      ]);
      try {
        engine.send({ instance: local, endpoint, launch, presets: '', previous: [], initial, buildId: basename(root),
          build: { buildId: 'test', artifactDigest: '1'.repeat(64) } });
        await wait('engine registration', ready);
        if (subscribedWorld) attachWorldStreams(subscribedWorld);
      } finally { abort.abort(); }
    };
    await startEngine();
    const engineClient = engineAt(endpoint, launch);
    const client: typeof engineClient = {
      ...engineClient,
      command: request => wait(request.method + ' command', engineClient.command(request)),
      query: request => wait(request.method + ' query', engineClient.query(request)),
    };
    const commandFailure = (method: string) => (failure: unknown): never => {
      if (failure instanceof Error) throw failure;
      throw Error(method + ' ' + JSON.stringify(failure));
    };
    const cmd = async (method: string, target: any, params: object, version?: number) => {
      try {
        return await client.command({ protocolMajor: 1, commandId: randomUUID(), method, target, params, ...(version !== undefined && { expectedVersion: version }) } as any)
          .catch(commandFailure(method)) as Promise<any>;
      } finally { hub.bump(); }
    };
    const createStarted = controlClockMs();
    const creation = await client.command({ protocolMajor: 1, commandId: createCommandId, method: 'organization.create', target: local,
      params: { workspace } } as any).catch(commandFailure('organization.create')) as any;
    expect(creation.error).toBeUndefined();
    const { world } = creation.result;
    expect(world.worldId).toBe(predictedWorldId);
    if (timing) await probes.firstPage(client, world, root, createStarted, controlClockMs());
    if (chain) {
      attachWorldStreams(world);
      await chain({ client, world, workspace, cfg });
      expect(errors).toEqual([]);
      return;
    }
    await cmd('organization.apply', world, {
      requestId: MAILBOX_ORG_APPLY_ID,
      steps: companyLikeApplySteps({ includeRawLink: true }),
    });
    const worldDbPath = layout.worldDatabase(root, world.worldId);
    if (timing || exercise) db = new DatabaseSync(worldDbPath, { readOnly: true });
    if (!timing) attachWorldStreams(world);
    const extraWatchDirs = [dirname(worldDbPath)];
    const waitUntil = <T>(label: string, check: () => T | Promise<T>, options?: { files?: string[] }) =>
      waitForEvents(hub, extraWatchDirs, options?.files ?? [], () => engine, label, check);
    const roleView = async (target: typeof world) => {
      const page: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.query',
        target: world, params: { roleId: target.roleId } } as any);
      return page.events.find((e: any) => e.kind === 'activity.roleSnapshot').data;
    };
    const role = (key: string) => ({ ...world, roleId: presetRoleId(world.worldId, key) });
    const scope = { scope: 'node', worldId: world.worldId, scopeId: businessId };
    const select = (target: ReturnType<typeof role>, loginRef?: string) => cmd('occupancy.selectAgent', target, {
      scope: target.roleId === 'raw' ? { scope: 'world', worldId: world.worldId } : scope,
      agent: { execution: local, driverId: driver },
      ...(loginRef && { loginRef }), model: 'fixture-model', occupancyGeneration: 0 }, 0);
    let accountRef: string;
    if (directSelection) {
      const bindingsBefore: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'agents.bindings', target: world, params: {} } as any);
      expect(bindingsBefore.roles.every((r: any) => !r.agent && !r.selection)).toBe(true);
      expect((await select(role('pm'))).result.state).toBe('selected');
      const recovery: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'occupancy.recoveryStatus', target: role('pm'), params: {} } as any);
      accountRef = recovery.account.accountRef;
    } else {
      accountRef = (await cmd('occupancy.registerAccount', world, { execution: local, driverId: driver,
        configRef: 'official', authMode: scenario === 'pricing' ? 'apiKey' : 'subscription' })).result.accountRef;
    }
    if (timing) {
      await select(role('raw'), accountRef);
      attachWorldStreams(world);
      await probes.deliveries(client, world, workspace, db!, root,
        (files, label, check) => waitUntil(label, check, { files }));
      expect(errors, errors.join('\n')).toEqual([]);
      return;
    }
    privateCall = async (action, value) => {
      const writer = { world, engineLaunchId: launch, writerEpoch: 1, build: { buildId: 'test', artifactDigest: '1'.repeat(64) } };
      const receipt = await cmd('runtime.writerControl', world, { key, writer, action, value });
      if (receipt.error) throw Error(JSON.stringify(receipt.error));
      return receipt.result;
    };
    if (realTools) toolWriters.set(world.worldId, { world, engineLaunchId: launch });
    const authorise = async (method: string, targetId: string, params: Record<string, unknown>, expectedVersion: number) => {
      const command = { protocolMajor: 1, method, commandId: randomUUID(), target: world, params, expectedVersion };
      const { result: challenge } = await cmd('owner.challenge', world, challengeRequest(command, targetId));
      const proof = { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), keys.privateKey).toString('base64') };
      try {
        const receipt = await client.command({ ...command, params: { ...params, proof } } as any).catch(commandFailure(method));
        expect(receipt).toMatchObject({ status: 'applied' });
      } finally { hub.bump(); }
    };
    if (exercise) {
      const targetRole = role('pm');
      await select(targetRole, accountRef);
      const queryFn = (method: string, target: any, params: object) =>
        client.query({ protocolMajor: 1, commandId: randomUUID(), method, target, params } as any);
      const exerciseAbort = new AbortController();
      const runningEngine = engine;
      const engineExited = () => exerciseAbort.abort(Error('Engine exited unexpectedly'));
      runningEngine?.once('exit', engineExited);
      if (runningEngine && (runningEngine.exitCode !== null || runningEngine.signalCode !== null)) engineExited();
      try {
        await exercise.run({
          client, world, role: targetRole, roleFor: role, workspace, scope, root, accountRef, db: db!, hub, signal: exerciseAbort.signal,
          waitUntil, hasCancelReady: (attemptId: string) => cancelReadyAttempts.has(attemptId), query: queryFn, cmd, select, authorise,
        });
      } finally {
        runningEngine?.off('exit', engineExited);
        exerciseAbort.abort();
      }
      expect(errors).toEqual([]);
      return;
    }
    if (secretForm) {
      const targetRole = role('pm');
      await stopEngine();
      rmSync(join(sockets, macOSLayout.engineSocket(launch)), { force: true });
      await startEngine([world]);
      await privateCall('run', {});
      const grant = (credentialRef: string, granted: boolean, version: number) => authorise('privacy.setGrant',
        ['privacy.grant', 'node', world.worldId, businessId, local.deviceId, local.instanceId, credentialRef].join(':'),
        { grant: { scope: 'node', worldId: world.worldId, scopeId: businessId, execution: local, credentialRef, granted } }, version);
      await grant('allowed', true, 0);
      const revoke = scenario === 'codex-form-revoked';
      let revoked = false;
      if (revoke) {
        await grant('ungranted', true, 0);
        const relay = messages.get('issuedIntervention')!;
        messages.set('issuedIntervention', async (session, message) => {
          if (message.params?.resolveFormCredentials && !revoked) {
            await grant('ungranted', false, 1);
            revoked = true;
          }
          return relay(session, message);
        });
      }
      await select(targetRole, accountRef);
      await cmd('conversation.send', world, { ...scope, workspace, recipients: [targetRole], mentions: [targetRole],
        messageId: 'form-mail', conversationId: 'forms', body: 'secret form' });
      const getForm = async () => (await roleView(targetRole)).providerRequests?.find((p: any) => p.vendorRequestId === '310');
      await waitUntil('Codex form', async () => expect(await getForm()).toBeDefined());
      const list = (): Promise<{ items: InboxItem[] }> => client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'inbox.list', target: world, params: {} });
      const item = (await list()).items.find(row => row.kind === 'execution.formPending');
      if (!item) throw Error('Owner inbox is missing the Codex form');
      expect(item).toMatchObject({ status: 'open', kind: 'execution.formPending' });
      const reply = async (credentialRef: string) => {
        const receipt = await cmd('inbox.reply', world, { kind: 'answer', itemId: item.itemId, messageId: randomUUID(),
          causeKind: 'action', causeId: item.sourceId, body: JSON.stringify([{ fieldId: 'key', credentialRef }]) }, 1);
        expect(receipt.status).toBe('received');
        return (await getForm())?.answerReceipt?.state;
      };
      const witness = join(root, 'form-replies');
      if (revoke) {
        expect(await reply('ungranted')).toBe('notSent');
        expect(revoked).toBe(true);
        expect((await list()).items.find(row => row.itemId === item.itemId)?.status).toBe('open');
        expect(existsSync(witness)).toBe(false);
      }
      expect(await reply('allowed')).toBe('possiblySent');
      await waitUntil('original Codex response and terminal', async () => {
        expect(existsSync(witness)).toBe(true);
        expect(readFileSync(witness, 'utf8').trim()).toBe('310');
        expect((await roleView(targetRole)).terminalSourceId).toBeTruthy();
      }, { files: [witness] });
      const worldDir = dirname(worldDbPath);
      const diskFiles = [JSON.stringify(readCheckpoint([...hosts.values()][0]!)),
        ...readdirSync(worldDir).map(name => readFileSync(join(worldDir, name), 'latin1'))].join('\n');
      expect(diskFiles.includes('fixture-allowed')).toBe(false);
      expect(diskFiles.includes('fixture-ungranted')).toBe(false);
      expect(errors).toEqual([]);
      return;
    }
    if (scenario === 'placement' || scenario === 'accounts' || scenario.endsWith('-account')) {
      const roleCall = async (secret: string, method: string, target: typeof world, params: object, expectedVersion?: number) => {
        const commandId = randomUUID();
        try {
          return await client.command({ protocolMajor: 1, commandId, method: 'session.command', target, params: { secret, command:
            { protocolMajor: 1, commandId, method, target, params, ...(expectedVersion !== undefined && { expectedVersion }) } } } as any);
        } finally { hub.bump(); }
      };
      const query = (method: string, target: typeof world, params: object) => client.query({ protocolMajor: 1,
        commandId: randomUUID(), method, target, params } as any);
      const f = { world, scope, workspace, root, hosts, local, driver, cmd, query, roleCall, authorise, accountRef,
        waitUntil, activity: (roleId: string) => roleView({ ...world, roleId }),
        roundRuntime: (attemptId: string) => roundRuntimes.get(attemptId),
        accountStateCount: (attemptId: string) => accountStateCounts.get(attemptId) ?? 0 };
      if (scenario === 'placement') await provePlacement(f);
      else if (scenario === 'accounts') await proveAccountAdmission(f, host => releaseTree({ ...host.seat, tree: host.tree }));
      else await proveVendorRecovery(f, driver, host => releaseTree({ ...host.seat, tree: host.tree }));
      expect(errors).toEqual([]);
      return;
    }
    if (scenario === 'pricing') {
      const targetRole = role('pm');
      await select(targetRole, accountRef);
      const discovery = await listenLocal(endpoint, 'supervisor', async function* (frame) {
        if (frame.kind === 'discover') yield registration;
      });
      async function cli(group: string, action: string, params: object) {
        const { stdout } = await promisify(execFile)(process.execPath, [join(checkout, 'apps/cli/target/src/main.js'), group, action,
          '--instance', local.instanceId, '--target', JSON.stringify(world), '--params', JSON.stringify(params)],
          { env: { PATH: process.env.PATH, HOME: home, RAWDESK_INSTANCE_ROOT: root } });
        hub.bump();
        return JSON.parse(stdout);
      }
      try {
        const publish = (version: string, models: object[]) => cli('pricing', 'publish', { table: { version, vendor: driver,
          currency: 'USD', sourceRef: 'fixture-prices', tokensPerUnit: 1000000, effectiveFromMs: 0, models } });
        await publish('comparable', [
          { model: 'a', rates: { input: 70000000, output: 1000000, cacheRead: 1000000, cacheCreation: 1000000 } },
          { model: 'b', rates: { input: 1000000, output: 80000000, cacheRead: 1000000, cacheCreation: 1000000 } },
        ]);
        await cmd('conversation.send', world, { ...scope, workspace, recipients: [targetRole], mentions: [targetRole],
          messageId: 'priced', conversationId: 'pricing', body: 'meter sample' });
        const before = await waitUntil('pricing settlement', async () => {
          const view = await roleView(targetRole);
          expect(view.terminalSourceId).toBeTruthy();
          const statement = await cli('budget', 'read', { ...scope, accountRef, includeAccountLimits: true, consumptionId: 'round/' + view.round.attemptId });
          expect(statement.consumption?.usage?.length).toBeGreaterThan(0);
          expect(statement.consumption.postings.filter((p: any) => p.kind === 'used').map((p: any) => [p.scope.kind, p.amount]).sort())
            .toEqual([['accountMoney', 246], ['node', 246], ['world', 246]]);
          return statement;
        });
        const { consumptionId } = before.consumption;
        const { model } = before.consumption.usage[0].reading;
        expect(before.consumption.usage).toContainEqual(expect.objectContaining({ amount: 246, pricedModel: 'b',
          meterSequence: expect.any(Number), reading: expect.objectContaining({ tokens: { input: 3, cacheRead: 2, cacheCreation: 1, output: 3 } }) }));
        const exact = [{ model, rates: { input: 2000000, output: 3000000, cacheRead: 1000000, cacheCreation: 1000000 } }];
        await publish('exact', exact);
        await publish('exact', exact);
        const after = await cli('budget', 'read', { ...scope, accountRef, includeAccountLimits: true, consumptionId });
        expect(after.consumption.postings.filter((p: any) => p.repricing).map((p: any) => [p.scope.kind, p.amount]).sort())
          .toEqual([['accountMoney', -228], ['node', -228], ['world', -228]]);
        expect(after.consumption.originalEstimate).toEqual(before.consumption.originalEstimate);
        expect(after.consumption.priceTables.map((p: any) => p.version).sort()).toEqual(['comparable', 'exact']);
      } finally { await discovery.close(); }
      return;
    }
    const readRound = async (target: typeof world, attemptId: string) => {
      const snap: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'conversation.readRounds',
        target, params: { attemptId } } as any);
      return snap.rounds[0];
    };
    const terminalState = async (target: typeof world, attemptId: string) => {
      const round = await readRound(target, attemptId);
      const item = round?.items?.find((i: any) => i.activity?.kind === 'terminal');
      return item ? JSON.parse(item.body) as { kind: string; state: string; error?: { code?: string } } : undefined;
    };
    if (scenario.endsWith('-child')) {
      const targetRole = role('pm');
      const activity = () => roleView(targetRole);
      await select(targetRole, accountRef);
      const mail = (id: string) => cmd('conversation.send', world, { ...scope, workspace, recipients: [targetRole], mentions: [targetRole],
        messageId: id, conversationId: 'children', body: id });
      await mail('start-child');
      await waitUntil('child blocker and terminal', async () => {
        const view = await activity();
        expect(view.terminalSourceId).toBeTruthy();
        expect(view.blockingCalls).toContainEqual(expect.objectContaining({ kind: 'subagent', requestId: 'native-child' }));
      });
      const original = (await activity()).children.find((child: any) => child.child.taskId === 'native-child');
      const stopped = await cmd('occupancy.stopSubagent', targetRole, { parent: original.target, subagentId: original.subagentId });
      expect(stopped.result).toMatchObject({ parent: original.target, subagentId: original.subagentId, impact: 'unknown' });
      const childStops = join(root, 'child-stops');
      if (driver === 'agy') {
        // The calibration uses a separate fake ACP peer. Observe both the exact child
        // destination and a subsequent completed parent prompt before publishing a sample.
        const probe = { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'native-child' } };
        const parent = { jsonrpc: '2.0', id: 42, method: 'session/prompt', params: { sessionId: 'calibration', prompt: [{ text: JSON.stringify({ self: { roleId: 'calibration' }, inputs: [{ body: 'probe' }] }) }] } };
        const output = execFileSync(join(bin, 'vendor'), ['acp'], { cwd: root, env: {}, encoding: 'utf8',
          input: [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
            { jsonrpc: '2.0', id: 2, method: 'session/resume', params: { sessionId: 'calibration', cwd: root, mcpServers: [] } },
            { ...parent, id: 3, params: { ...parent.params, prompt: [{ text: JSON.stringify({ self: { roleId: 'calibration' }, inputs: [{ body: 'start-child' }] }) }] } },
            probe, parent].map(frame => JSON.stringify(frame)).join('\n') + '\n' });
        expect(readFileSync(childStops, 'utf8')).toContain('native-child');
        expect(output.trim().split('\n').map(s => JSON.parse(s))).toContainEqual(expect.objectContaining({ id: 42, result: { stopReason: 'end_turn' } }));
        expect(roundOpenedRuntime).toBeDefined();
        writeFileSync(join(servingVersion, 'subagent-stop-measurements.json'), JSON.stringify([{ runtime: roundOpenedRuntime, feature: 'subagent.independentStop',
          state: 'supported', sourceRef: 'fixture/acp/independent-cancel-and-parent-42' }]));
        await authorise('approvals.setRules', 'approvals.rules:' + world.worldId,
          { rules: [{ ruleId: 'publish', operation: 'shell', parameters: { command: 'publish' } }] }, 0);
        const sent = await cmd('occupancy.stopSubagent', targetRole, { parent: original.target, subagentId: original.subagentId });
        expect(sent.result).toMatchObject({ state: 'requested', impact: 'childOnly' });
        await waitUntil('independent child stop', () => expect(readFileSync(childStops, 'utf8').trim().split('\n')).toHaveLength(2), { files: [childStops] });
      }
      const beforeSub: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.query', target: world, params: { roleId: targetRole.roleId } } as any);
      const maxSeq = beforeSub.position.watermark;
      const stream = client.subscribe({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.subscribe', target: world,
        params: { roleId: targetRole.roleId, after: { commitSequence: maxSeq, atCommitEnd: true } } } as any);
      let update: any;
      const watchStream = (async () => {
        for await (const batch of stream as AsyncIterable<any>) {
          const hit = (batch.events ?? []).find((event: any) =>
            event.kind === 'activity.roleSnapshot' && event.data.round?.attemptId !== original.target.round.attemptId);
          if (hit) {
            update = hit.data;
            hub.bump();
            break;
          }
        }
      })();
      void watchStream.catch(() => {});
      await mail('finish-child');
      if (driver === 'agy') {
        const card = await waitUntil('child permission approval', async () => {
          const { items } = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'inbox.list', target: world, params: {} }) as { items: InboxItem[] };
          const pending = items.find(i => (i.kind === 'approval' || i.kind === 'execution.permissionPending') && i.status === 'open');
          expect(pending).toBeDefined();
          const read: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'approvals.read',
            target: world, params: { approvalId: 'approval/' + pending!.sourceId } } as any);
          expect(read.approval.state).toBe('pending');
          return read;
        });
        expect(card.action.binding.originalAction.round).toEqual(original.target.round);
        expect(readFileSync(join(root, 'late-permission'), 'utf8')).not.toContain('"id":223');
        await authorise('approvals.approve', card.approval.approvalId, { approvalId: card.approval.approvalId,
          actionId: card.action.binding.actionId, bindingDigest: card.action.bindingDigest }, card.version);
      }
      await waitUntil('child round finished', async () => {
        const view = await activity();
        expect(update?.chat).toEqual(view.chat);
        expect(view.round.attemptId).not.toBe(original.target.round.attemptId);
        expect(view.terminalSourceId).toBeTruthy();
        const resource = view.resources.find((r: any) => r.resource.subagentId === original.subagentId);
        expect(resource.resource.target.round).toEqual(original.target.round);
        if (driver === 'codex') {
          const ledger: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'budget.read', target: world,
            params: { ...scope, accountRef, includeAccountLimits: true, consumptionId: 'round/' + original.target.round.attemptId } } as any);
          expect(ledger.consumption.usage).toMatchObject([{ parentInclusion: 'unknown', reading: { tokens: { output: 5 } } }]);
        }
        if (driver === 'claude') {
          const ledger: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'budget.read', target: world,
            params: { ...scope, accountRef, includeAccountLimits: true, consumptionId: 'round/' + original.target.round.attemptId } } as any);
          expect(ledger.consumption.usage).toContainEqual(expect.objectContaining({ parentInclusion: 'unknown',
            reading: expect.objectContaining({ model: 'fixture-child-model', tokens: { input: 6, output: 2 } }) }));
        }
        if (driver !== 'agy') expect(resource.end).toMatchObject({ kind: 'terminal', outcome: 'completed' });
        else {
          expect(resource.end).toBeUndefined();
          expect(view.children).toContainEqual(expect.objectContaining({ target: original.target,
            child: expect.objectContaining({ taskId: 'nested-child', parentTaskId: original.child.taskId }) }));
          const answers = readFileSync(join(root, 'late-permission'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
          expect(answers).toMatchObject([{ id: 222, result: { outcome: { optionId: 'yes' } } }, { id: 223, result: { outcome: { optionId: 'yes' } } }]);
        }
      }, { files: [join(root, 'late-permission')] });
      return;
    }
    if (scenario === 'waiting-tool') {
      const targetRole = role('pm');
      const activity = () => roleView(targetRole);
      await select(targetRole, accountRef);
      await cmd('conversation.send', world, { ...scope, workspace, recipients: [targetRole], mentions: [targetRole],
        messageId: 'tool-mail', conversationId: 'shell', body: 'start a background shell' });
      const live = { kind: 'tool', requestId: 'shell-1', state: 'live' };
      await waitUntil('live tool call', async () => expect((await activity()).blockingCalls).toContainEqual(expect.objectContaining(live)));
      const receipt = await cmd('wakeups.wait', targetRole, { scope, waitId: 'shell', conversationId: 'shell',
        condition: { kind: 'deadline', atMs: Date.now() } });
      expect(receipt.result.round).toMatchObject({ role: targetRole });
      const interruptedFlag = join(root, 'parent-interrupted');
      await waitUntil('parent interrupted witness', () => expect(existsSync(interruptedFlag)).toBe(true), { files: [interruptedFlag] });
      await waitUntil('waiting idle after interrupt', async () => {
        const view = await activity();
        expect(view.attemptState).toBe('idle');
        expect(view.terminalSourceId).toBeTruthy();
        expect(view.blockingCalls).toContainEqual(expect.objectContaining(live));
      });
      expect((await terminalState(targetRole, receipt.result.round.attemptId))?.state).toBe('interrupted');
      const wake = () => client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'wakeups.status', target: targetRole,
        params: { waitId: 'shell' } } as any) as Promise<any>;
      expect((await wake()).occurrences).toMatchObject([{ status: 'pending' }]);
      const pid = Number(readFileSync(join(root, 'tool-pid'), 'utf8'));
      process.kill(pid, 0);
      await cmd('conversation.send', world, { ...scope, workspace, recipients: [targetRole], mentions: [targetRole],
        messageId: 'owner-followup', conversationId: 'shell', body: 'check the running shell' });
      await waitUntil('owner followup completes', async () => {
        const next = await activity();
        expect(next.round.attemptId).not.toBe(receipt.result.round.attemptId);
        expect(next.terminalSourceId).toBeTruthy();
        expect(next.blockingCalls).toContainEqual(expect.objectContaining(live));
      });
      expect((await wake()).occurrences).toMatchObject([{ status: 'pending' }]);
      process.kill(pid, 'SIGTERM');
      await waitUntil('waiting occurrence dispatched', async () => {
        const [occurrence] = (await wake()).occurrences;
        expect(occurrence.status).toBe('dispatched');
        const successor = await activity();
        expect(successor.round).toEqual(occurrence.round);
        expect(successor.terminalSourceId).toBeTruthy();
        expect(successor.blockingCalls).not.toContainEqual(expect.objectContaining(live));
      });
      expect(errors).toEqual([]);
      return;
    }
    beforeClockJump = async round => {
      const registered = await cmd('wakeups.wait', round.role, { scope, waitId: 'during-start',
        condition: { kind: 'deadline', atMs: Date.parse('2099-01-01T00:00:00Z') } });
      expect(registered.result.round).toEqual(round);
    };
    const query = (method: string, target: typeof world, params: object) => client.query({ protocolMajor: 1,
      commandId: randomUUID(), method, target, params } as any);
    if (['agy-load','wait-exited','wait-resident','concurrent','clock-race'].includes(scenario)) {
      await proveWaitRecovery(scenario, { world, scope, workspace, root, hosts, cmd, query, accountRef, driver,
        activity: roleId => roleView({ ...world, roleId }), unblock: launchGate.resolve,
        waitUntil, cancelReadyTarget: roleId => cancelReadyTargets.get(roleId) });
      if (scenario === 'clock-race') expect(clockShifted).toBe(true);
      expect(errors).toEqual([]);
      return;
    }
    if (scenario === 'wakeups') {
      const discovery = await listenLocal(endpoint, 'supervisor', async function* (frame) {
        if (frame.kind === 'discover') yield registration;
      });
      try {
        await proveWakeups({ world, scope, workspace, root, home, cmd, query, authorise, hosts, accountRef,
          waitUntil, activity: roleId => roleView({ ...world, roleId }),
          consumedCount: attemptId => consumedCounts.get(attemptId) ?? 0,
          async restart() {
            const exited = once(engine!, 'exit');
            engine!.kill('SIGKILL'); await exited;
            // The normal supervisor has completed discovery and now registers the original writer.
            rmSync(join(sockets, macOSLayout.engineSocket(launch)), { force: true });
            await startEngine([world]);
            await privateCall('run', {});
          } });
      } finally { await discovery.close(); }
      expect(errors).toEqual([]);
      return;
    }
    for (const id of driver === 'claude' ? ['pm'] : ['pm', 'leader']) {
      const targetRole = role(id);
      if (directSelection) {
        if (id !== 'pm') await select(targetRole);
      } else await select(targetRole, accountRef);
      await cmd('conversation.send', world, { ...scope, workspace, recipients: [targetRole], mentions: [targetRole], messageId: id, conversationId: id, body: 'mail-' + targetRole.roleId });
    }
    if (driver === 'claude') {
      const host = await originalV2.promise;
      const { round } = host.open.permit.binding;
      const identity = await waitUntil('active host identity and session', async () => {
        const rec: any = await query('occupancy.recoveryStatus', round.role, {});
        expect(rec.session?.vendorSessionId).toBeTruthy();
        const cap: any = await query('occupancy.capacity', local as any, {});
        const tree = cap.activeTrees.find((t: any) => t.activeRound?.attemptId === round.attemptId);
        expect(tree).toBeDefined();
        return tree;
      });
      const { request } = await privateCall('beginReconnect', { attemptId: round.attemptId });
      reconnect = { request, identity: { ...identity, header: request.header, challenge: request.challenge, activeRound: round },
        link: { local, peer: local, engineLaunchId: launch, connectionGeneration: request.header.connectionGeneration } };
      host.child.send({ method: 'reattach', registration, challenge: { ...request, kind: 'driver.handshake' } });
      await waitUntil('handoff attached and drained', () => {
        expect(errors).toEqual([]);
        expect(handoffFacts).toContain('attached');
        expect(handoffFacts).toContain('driver.accepted');
        expect(readCheckpoint(host).extraReports ?? []).toHaveLength(0);
      });
      const reply = await cmd('conversation.send', world, { ...scope, workspace, recipients: [round.role], mentions: [round.role],
        conversationId: 'pm', messageId: 'late', body: 'late intervention' });
      expect(reply.error).toBeUndefined();
      const requestId = await waitingLookup.promise;
      const prompt = readFileSync(join(cfg, round.role.roleId + '.ndjson'), 'utf8').trim().split('\n').map(x => JSON.parse(x)).find(r => r.prompt);
      writeFileSync(join(cfg, 'finish-' + prompt.prompt), '');
      await terminal.promise;
      lookup!();
      expect(await controlled.promise).toMatchObject({ result: { state: 'notSent', sourceRef: requestId } });
      await waitUntil('late mail routed to successor round', async () => {
        const view = await roleView(round.role);
        if (view.round?.attemptId && view.round.attemptId !== round.attemptId &&
            view.openRequest?.messageIds?.includes('late')) return;
        const ds: any = await query('conversation.deliveryStatus', round.role, { conversationId: 'pm' });
        const matched = ds.messages?.some((m: any) => m.message.messageId === 'late' && m.round && m.round.attemptId !== round.attemptId) ||
          ds.processed?.some((p: any) => p.messageId === 'late');
        expect(matched).toBe(true);
      });
      await waitUntil('old host retire', () => expect(handoffFacts).toContain('retire'));
      expect(handoffFacts.filter(f => f === 'driver.roundOpenedV2')).toHaveLength(1);
      expect(errors).toEqual([]);
      return;
    }
    const sampleDir = join(root, 'host-measurements');
    const leader = role('leader');
    const pmRole = role('pm');
    const target = await waitUntil('leader cancelReady', () => {
      const ready = cancelReadyTargets.get(leader.roleId);
      expect(ready).toBeDefined();
      return ready;
    });
    const sendMail = async (key: string, id: string, body: string) => {
      const recipient = role(key);
      expect(await cmd('conversation.send', world, { ...scope, workspace, recipients: [recipient], mentions: [recipient],
        messageId: id, conversationId: key, body })).toMatchObject({ status: 'received' });
    };
    const readLines = (name: string) => existsSync(join(root, name))
      ? readFileSync(join(root, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    const steeredFile = join(root, 'steered');
    if (driver === 'codex') {
      await sendMail('leader', 'steer', 'priority ' + 'x'.repeat(135000));
      await waitUntil('steered mail witness', () => expect(readLines('steered')[0]?.text).toContain('x'.repeat(135000)),
        { files: [steeredFile] });
    }
    const interrupt = await cmd('occupancy.interrupt', leader, { round: target.round });
    expect(interrupt.error).toBeUndefined();
    const pmFirstAttemptId = await waitUntil('both initial rounds completed', async () => {
      expect(errors).toEqual([]);
      const [leadView, pmView] = await Promise.all([roleView(leader), roleView(pmRole)]);
      expect(leadView.terminalSourceId).toBeTruthy();
      expect(pmView.terminalSourceId).toBeTruthy();
      expect(existsSync(sampleDir)).toBe(true);
      const pmDelivery: any = await query('conversation.deliveryStatus', pmRole, { conversationId: 'pm' });
      expect(pmDelivery.processed.some((p: any) => p.messageId === 'pm') ||
        pmDelivery.messages.some((m: any) => m.message.messageId === 'pm' && m.state === 'consumed')).toBe(true);
      const intr: any = await query('occupancy.interruptStatus', leader, { attemptId: target.round.attemptId });
      expect(intr.terminal).toBeTruthy();
      return pmView.round.attemptId as string;
    }, { files: [sampleDir] });
    expect((await terminalState(leader, target.round.attemptId))?.state).toBe('interrupted');
    if (driver === 'codex') {
      // This turn saw only a user echo, a steer receipt and an interrupted terminal.
      expect(consumedCounts.get(target.round.attemptId) ?? 0).toBe(0);
    }
    const shared = [...hosts.values()];
    expect(shared).toHaveLength(2);
    expect(shared[0]!.child.pid).toBe(shared[1]!.child.pid);
    expect(shared[0]!.vendor!.hostLaunchId).toBe(shared[1]!.vendor!.hostLaunchId);
    const rows = readFileSync(join(root, 'vendor-inputs'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(new Set(rows.map(r => r.thread)).size).toBe(2);
    expect(new Set(rows.map(r => r.pid)).size).toBe(2);
    for (const r of rows) {
      expect(r.body.inputs[0].body).toBe('mail-' + r.body.self.roleId);
      expect(r.config).toBe(cfg);
      expect(r.identity).toBe(true);
    }
    const sample = JSON.parse(readFileSync(join(sampleDir, readdirSync(sampleDir).find(n => n.endsWith('.json'))!), 'utf8'));
    expect(sample).toMatchObject({ driverId: driver, version: 'fake-' + driver, idleTree: { processes: expect.any(Number) } });
    expect(sample.idleTree.bytes).toBeGreaterThan(0);
    expect(sample.idleTree.processes).toBeGreaterThanOrEqual(2);
    const operation = driver === 'codex' ? 'item/commandExecution/requestApproval' : 'shell';
    await authorise('approvals.setRules', 'approvals.rules:' + world.worldId,
      { rules: [{ ruleId: 'publish', operation, parameters: { command: 'publish' } }] }, 0);
    const release = supervisorRuntime.hostTrees({ ...services, versionRoot: root, resolvingSeats } as any).releaseSeatTree;
    const leadHost = shared.find(h => h.seat.role.roleId === leader.roleId)!;
    const pmHost = shared.find(h => h.seat.role.roleId === pmRole.roleId)!;
    await release({ ...leadHost.seat, tree: leadHost.tree });
    hub.bump();
    expect(pmHost.child.connected).toBe(true);
    expect(forgotten).toEqual([]);
    writeFileSync(join(bin, 'partial-sample'), '');
    await sendMail('pm', 'second', 'callbacks');
    const card = await waitUntil('pm approval card pending', async () => {
      const { items } = await query('inbox.list', world, {}) as { items: InboxItem[] };
      const pending = items.find(i => (i.kind === 'approval' || i.kind === 'execution.permissionPending') && i.status === 'open');
      expect(pending).toBeDefined();
      const read: any = await query('approvals.read', world, { approvalId: 'approval/' + pending!.sourceId });
      expect(read.approval.state).toBe('pending');
      return read;
    }, { files: [join(root, 'permission-replies'), join(root, 'vendor-inputs')] });
    expect(readLines('permission-replies')).toMatchObject([{ id: 101, result: driver === 'codex' ? { decision: 'accept' } : { outcome: { optionId: 'yes' } } }]);
    const pmInputs = readLines('vendor-inputs').filter(r => r.body.self.roleId === pmRole.roleId);
    expect(pmInputs).toHaveLength(2);
    const inventory = join(deviceInventoryRoot(root, local.instanceId), 'host-pool', inventoryKey([local.deviceId]));
    const allocations = () => readdirSync(inventory).filter(n => n.endsWith('.json')).map(n => JSON.parse(readFileSync(join(inventory, n), 'utf8')));
    await waitUntil('pm host warm/hot state', () => expect(allocations().find(r => r.tree.launchId === pmHost.tree.launchId)?.state).toBe('hot'), { files: [inventory] });
    expect(pmInputs[1]).toMatchObject({ thread: pmInputs[0].thread, pid: pmInputs[0].pid });
    await authorise('approvals.approve', card.approval.approvalId, { approvalId: card.approval.approvalId,
      actionId: card.action.binding.actionId, bindingDigest: card.action.bindingDigest }, card.version);
    const pmSecondAttemptId = await waitUntil('pm second round terminal', async () => {
      const view = await roleView(pmRole);
      expect(view.round.attemptId).not.toBe(pmFirstAttemptId);
      expect(view.terminalSourceId).toBeTruthy();
      return view.round.attemptId as string;
    }, { files: [join(root, 'permission-replies')] });
    expect(readLines('permission-replies').map(r => r.id)).toEqual([101, 102]);
    expect(readLines('permission-replies')[1].result).toEqual(driver === 'codex' ? { decision: 'accept' } : { outcome: { outcome: 'selected', optionId: 'yes' } });
    if (driver === 'agy') {
      await sendMail('pm', 'failure', 'provider error');
      await waitUntil('agy VENDOR_ERROR terminal', async () => {
        const view = await roleView(pmRole);
        expect(view.round.attemptId).not.toBe(pmSecondAttemptId);
        expect(view.terminalSourceId).toBeTruthy();
        const term = await terminalState(pmRole, view.round.attemptId);
        expect(term?.error?.code).toBe('VENDOR_ERROR');
      });
    }
    await release({ ...pmHost.seat, tree: pmHost.tree });
    hub.bump();
    await waitUntil('forgotten registrations cleared', () => expect(forgotten).toEqual(registrations));
    expect(registrations).toHaveLength(1);
    // Cancel the newly reserved seat while development registration is in flight, before the tree opens.
    cancelAllocation = true;
    const newRole = role('raw');
    if (directSelection) await select(newRole);
    else await select(newRole, accountRef);
    const budgetBeforeCancel: any = await query('budget.read', world, { ...scope, accountRef, includeAccountLimits: true });
    await sendMail('raw', 'cancelled-allocation', 'close before open');
    await waitUntil('cancelled allocation released without permit use', async () => {
      expect(registrations.length).toBeGreaterThan(1);
      expect(forgotten).toContain(registrations[1]);
      expect(allocations().every(r => r.state === 'released')).toBe(true);
      const rounds: any = await query('conversation.readRounds', newRole, {});
      expect(rounds.rounds).toHaveLength(1);
      expect(rounds.rounds[0].state).toBe('released');
      const cancelledId = rounds.rounds[0].round.attemptId;
      const b: any = await query('budget.read', world, { ...scope, accountRef, includeAccountLimits: true, consumptionId: 'round/' + cancelledId });
      expect(b.world.reserved).toBe(0);
      expect(b.world.used).toBe(budgetBeforeCancel.world.used);
      expect(b.consumption?.postings ?? []).toEqual([]);
    }, { files: [inventory] });
  } finally {
    await disposeProof();
  }
}
