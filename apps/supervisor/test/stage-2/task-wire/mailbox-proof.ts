import { firstWorldPage, idleDeliveries } from '../../stage-3/slice-i14/performance.js';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { mailboxPlatform } from './mailbox-platform.js';
import { cachedProgram, proxyName } from '../../stage-3/slice-7/approval-programs.js';
import { execFile, execFileSync, fork, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, symlinkSync, unlinkSync, mkdtempSync, readFileSync, readdirSync, rmSync, unwatchFile, watch, watchFile, writeFileSync } from 'node:fs';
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
import { expect, vi } from 'vitest';
import { canonicalOwnerJSON, challengeRequest } from '../../../../../packages/command-runtime/src/owner-authorize.js';
import { deviceInventoryRoot, inventoryKey } from '../../../src/inventory.js';
import { hostTrees } from '../../../src/host-trees.js';
import { proveAccountAdmission, provePlacement, proveVendorRecovery } from './placement.js';
import { reapFixtureProcesses, recordFixtureProcess, witnessFixtureFamily } from './fixture-processes.js';
import { dispatchControls, hostDispatch } from '../../../src/host-dispatch.js';
import { launchMessages, reportMessages } from '../../../src/host-messages.js';
import { hostSessions, type Host } from '../../../src/host-session.js';
import { hostTools } from '../../../src/host-tools.js';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';

const spawnedTrees = vi.hoisted(() => new Map<string, Map<ChildProcess, Promise<void>>>());

const fixtureRoot = fileURLToPath(new URL('../../../../../', import.meta.url));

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

const progressStallMs = 20_000;
class ProgressStall extends Error {}

async function waitForProgress<T>(db: DatabaseSync, files: string[], engine: ReturnType<typeof fork>, label: string, check: () => T): Promise<T> {
  let revision = 0, last: unknown;
  let fatal: Error | undefined;
  const readVersion = db.prepare('PRAGMA data_version');
  let databaseVersion = readVersion.get()!.data_version;
  let change = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<never>();
  void closed.promise.catch(() => {});
  const stop = (error: Error) => { fatal ??= error; closed.reject(fatal); };
  const exited = () => stop(Error('Engine exited before ' + label));
  const progressed = () => {
    revision++;
    change.resolve();
    change = Promise.withResolvers<void>();
    idle.refresh();
  };
  // Limit a stalled fixture, even when it never emits the next expected event.
  const idle = setTimeout(() => stop(Error('No progress before ' + label, { cause: last })), progressStallMs);
  // SQLite can commit into its existing WAL without an observable file stat change.
  const commits = setInterval(() => {
    try {
      const version = readVersion.get()!.data_version;
      if (version !== databaseVersion) { databaseVersion = version; progressed(); }
    } catch (error) { stop(Error('Could not read progress before ' + label, { cause: error })); }
  }, 15);
  const watchers: ReturnType<typeof watch>[] = [];
  const watchedDirs = new Set<string>();
  for (const file of files) {
    watchFile(file, { interval: 50 }, progressed);
    const dir = dirname(file);
    if (!watchedDirs.has(dir) && existsSync(dir)) {
      watchedDirs.add(dir);
      try {
        const watcher = watch(dir, { persistent: false }, (_event, name) => {
          if (!name || files.some(f => dirname(f) === dir && basename(f) === String(name))) progressed();
        });
        watcher.on('error', () => {});
        watchers.push(watcher);
      } catch {}
    }
  }
  engine.once('exit', exited);
  if (engine.exitCode !== null || engine.signalCode !== null) exited();
  try {
    for (;;) {
      const seen = revision;
      try {
        const value = await Promise.race([closed.promise, Promise.resolve().then(() => {
          if (fatal) throw fatal;
          return check();
        })]);
        if (fatal) throw fatal;
        return value;
      } catch (error) {
        if (fatal) throw fatal;
        if (error instanceof ProgressStall) throw error;
        last = error;
      }
      if (revision === seen) await Promise.race([change.promise, closed.promise]);
    }
  } finally {
    engine.off('exit', exited);
    for (const watcher of watchers) watcher.close();
    for (const file of files) unwatchFile(file, progressed);
    clearInterval(commits);
    clearTimeout(idle);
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

export const mailboxTitle = 'drives %s through a public H-39 mailbox and the real engine report writer';

type ChainFixture = { world: WorldAddress; workspace: WorkspaceRef; cfg: string; client: ReturnType<typeof engineAt> };

type MailboxExercise = {
  driver: 'claude' | 'codex' | 'agy'; program: string;
  // Off by default: the supervisor's tool sessions are stubs and no tool hook is answered.
  // On: the real host tools answer the vendor's tool hooks and approval checks through the engine.
  tools?: true;
  run(f: { client: ReturnType<typeof engineAt>; world: WorldAddress; role: RoleAddress; workspace: WorkspaceRef;
    scope: { scope: string; worldId: string; scopeId: string }; root: string; db: DatabaseSync;
    authorise(method: string, targetId: string, params: Record<string, unknown>, expectedVersion: number): Promise<void> }): Promise<void>;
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
  let closing = false;
  const stopping = () => closing;
  const errors: unknown[] = [];
  const onError = (error: unknown) => errors.push(String(error));
  const resolvingSeats = new Set();
  const registrations: number[] = [], forgotten: number[] = [];
  let cancelAllocation = false;
  const recordHost = async (pid: number) => {
    await recordFixtureProcess(root, pid);
    registrations.push(pid);
    if (cancelAllocation) resolvingSeats.clear();
    return async () => { forgotten.push(pid); };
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
  const serveHost = supervisorRuntime.hostSessions({ ...services, messages } as any);
  const serve = supervisorRuntime.hostDispatch({ ...services, releaseSeatTree: releaseTree, key, resolvingSeats, recordHost, serveHost, handlers: new Map(Object.entries({ ...supervisorRuntime.dispatchControls(services as any), treeControl, holder,
      approval: realTools ? realTools.approval : (_notification: unknown, socket: Socket) => { socket.end(JSON.stringify({ value: null }) + '\n'); } })),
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
  async function stopEngine() {
    if (!engine || engine.exitCode !== null || engine.signalCode !== null) return;
    const stoppingEngine = engine;
    const done = once(stoppingEngine, 'exit');
    const force = setTimeout(() => stoppingEngine.kill('SIGKILL'), 5_000);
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
    const program = chain ? 'apps/supervisor/test/slice-ichain/vendor.cjs'
      : scenario === 'claude-account' ? 'apps/supervisor/test/stage-2/task-wire/claude-account.cjs'
      : ['waiting-tool','claude-child'].includes(scenario) ? 'apps/supervisor/test/stage-2/task-wire/background.cjs'
      : driver === 'claude' ? 'apps/supervisor/test/s1fix/fixture-cli.cjs' : 'apps/supervisor/test/stage-2/task-wire/vendor.cjs';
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
    if (scenario === 'wakeups') {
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
        installed(kind, join(checkout, kind === 'claude' ? 'apps/supervisor/test/s1fix/fixture-cli.cjs' : 'apps/supervisor/test/stage-2/task-wire/vendor.cjs'));
        accounts[kind] = { ...profile, driverId: kind, executable: join(bin, kind), configDir: dir,
          contextCapacity: { model: 'fixture-model', contextTokens: 1000000, outputReserveTokens: 100, estimateMarginTokens: 100 },
          ...(kind === 'agy' && { sharedRoot: dir }), ...(kind === 'claude' && { driverVersion: claudeDriverVersion }) };
      }
      if (scenario === 'accounts') {
        const configDir = join(root, 'codex-api');
        mkdirSync(configDir);
        accounts['codex-api'] = { ...profile, driverId: 'codex', authMode: 'apiKey', configDir, estimatedMicros: 17 };
      }
      writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts }));
    }
    const startEngine = async (initial: (typeof local & { worldId: string })[] = []) => {
      const sourceEnvironment: Record<string, string> = {};
      for (const world of initial) for (const ref of ['allowed','ungranted']) {
        const hash = createHash('sha256').update(JSON.stringify(['node', world.worldId, presetObjectId(world.worldId, 'node', 'business'), local.deviceId, local.instanceId, ref])).digest('hex');
        sourceEnvironment['RAWDESK_CREDENTIAL_' + hash] = 'fixture-' + ref;
      }
      engine = fork(engineEntry, ['--instance=' + local.instanceId], { cwd: root, execArgv: timing ? ['--require', join(fixtureRoot, 'apps/supervisor/test/stage-3/slice-i14/profile.cjs')] : scenario === 'wakeups' ? ['--require', clockModule] : [],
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
    const cmd = (method: string, target: any, params: object, version?: number) => client.command({ protocolMajor: 1,
      commandId: randomUUID(), method, target, params, ...(version !== undefined && { expectedVersion: version }) } as any)
      .catch(commandFailure(method)) as Promise<any>;
    const createStarted = controlClockMs();
    const creation = await client.command({ protocolMajor: 1, commandId: createCommandId, method: 'organization.create', target: local,
      params: { workspace } } as any).catch(commandFailure('organization.create')) as any;
    expect(creation.error).toBeUndefined();
    const { world } = creation.result;
    expect(world.worldId).toBe(predictedWorldId);
    if (timing) await probes.firstPage(client, world, root, createStarted, controlClockMs());
    if (chain) {
      await chain({ client, world, workspace, cfg });
      expect(errors).toEqual([]);
      return;
    }
    await cmd('organization.apply', world, {
      requestId: MAILBOX_ORG_APPLY_ID,
      steps: companyLikeApplySteps({ includeRawLink: true }),
    });
    db = new DatabaseSync(layout.worldDatabase(root, world.worldId), { readOnly: true });
    const role = (key: string) => ({ ...world, roleId: presetRoleId(world.worldId, key) });
    const scope = { scope: 'node', worldId: world.worldId, scopeId: businessId };
    const select = (target: typeof world, loginRef?: string) => cmd('occupancy.selectAgent', target, { scope, agent: { execution: local, driverId: driver },
      ...(loginRef && { loginRef }), model: 'fixture-model', occupancyGeneration: 0 }, 0);
    let accountRef: string;
    if (directSelection) {
      expect(db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.account'").get()).toBeUndefined();
      expect((await select(role('pm'))).result.state).toBe('selected');
      accountRef = String(db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.account'").get()!.id);
    } else {
      accountRef = (await cmd('occupancy.registerAccount', world, { execution: local, driverId: driver,
        configRef: 'official', authMode: scenario === 'pricing' ? 'apiKey' : 'subscription' })).result.accountRef;
    }
    if (timing) {
      await select(role('raw'), accountRef);
      await probes.deliveries(client, world, workspace, db, root,
        (files, label, check) => waitForProgress(db!, files, engine!, label, check));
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
      const receipt = await client.command({ ...command, params: { ...params, proof } } as any).catch(commandFailure(method));
      expect(receipt).toMatchObject({ status: 'applied' });
    };
    if (exercise) {
      const targetRole = role('pm');
      await select(targetRole, accountRef);
      await exercise.run({ client, world, role: targetRole, workspace, scope, root, db, authorise });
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
      const formRow = db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.providerRequest' AND value_json->>'$.form.vendorRequestId'='310'");
      await waitForProgress(db, [], engine!, 'Codex form', () => expect(formRow.get()).toBeDefined());
      const list = (): Promise<{ items: InboxItem[] }> => client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'inbox.list', target: world, params: {} });
      const item = (await list()).items.find(row => row.kind === 'execution.formPending');
      if (!item) throw Error('Owner inbox is missing the Codex form');
      expect(item).toMatchObject({ status: 'open', kind: 'execution.formPending' });
      const reply = async (credentialRef: string) => {
        const receipt = await cmd('inbox.reply', world, { kind: 'answer', itemId: item.itemId, messageId: randomUUID(),
          causeKind: 'action', causeId: item.sourceId, body: JSON.stringify([{ fieldId: 'key', credentialRef }]) }, 1);
        expect(receipt.status).toBe('received');
        return JSON.parse(String(formRow.get()!.value_json)).answer.receipt.state;
      };
      const witness = join(root, 'form-replies');
      if (revoke) {
        expect(await reply('ungranted')).toBe('notSent');
        expect(revoked).toBe(true);
        expect((await list()).items.find(row => row.itemId === item.itemId)?.status).toBe('open');
        expect(existsSync(witness)).toBe(false);
      }
      expect(await reply('allowed')).toBe('possiblySent');
      const terminalRow = db.prepare("SELECT value_json->>'$.terminalSourceId' AS source FROM current_rows WHERE domain='occupancy.attempt' AND id=?");
      const attemptId = JSON.parse(String(formRow.get()!.value_json)).attemptId;
      await waitForProgress(db, [witness], engine!, 'original Codex response and terminal', () => {
        expect(readFileSync(witness, 'utf8').trim()).toBe('310');
        expect(terminalRow.get(attemptId)?.source).toBeTruthy();
      });
      const saved = JSON.stringify([readCheckpoint([...hosts.values()][0]!), db.prepare('SELECT value_json FROM current_rows').all(),
        db.prepare('SELECT event_json FROM events').all(), db.prepare('SELECT request_json, receipt_json FROM command_receipts').all()]);
      expect(saved.includes('fixture-allowed')).toBe(false);
      expect(saved.includes('fixture-ungranted')).toBe(false);
      expect(errors).toEqual([]);
      return;
    }
    if (scenario === 'placement' || scenario === 'accounts' || scenario.endsWith('-account')) {
      const roleCall = async (secret: string, method: string, target: typeof world, params: object, expectedVersion?: number) => {
        const commandId = randomUUID();
        return client.command({ protocolMajor: 1, commandId, method: 'session.command', target, params: { secret, command:
          { protocolMajor: 1, commandId, method, target, params, ...(expectedVersion !== undefined && { expectedVersion }) } } } as any);
      };
      const query = (method: string, target: typeof world, params: object) => client.query({ protocolMajor: 1,
        commandId: randomUUID(), method, target, params } as any);
      const f = { world, scope, workspace, root, db, hosts, local, cmd, query, roleCall, authorise, accountRef };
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
        return JSON.parse(stdout);
      }
      try {
        const publish = (version: string, models: object[]) => cli('pricing', 'publish', { table: { version, vendor: driver,
          currency: 'USD', sourceRef: 'fixture-prices', tokensPerUnit: 1000000, effectiveFromMs: 0, models } });
        await publish('comparable', [
          { model: 'a', rates: { input: 7000000, output: 1000000, cacheRead: 1000000, cacheCreation: 1000000 } },
          { model: 'b', rates: { input: 1000000, output: 9000000, cacheRead: 1000000, cacheCreation: 1000000 } },
        ]);
        await cmd('conversation.send', world, { ...scope, workspace, recipients: [targetRole], mentions: [targetRole],
          messageId: 'priced', conversationId: 'pricing', body: 'meter sample' });
        const usage = await vi.waitFor(() => {
          const row = db!.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage'").get();
          expect(row).toBeTruthy();
          return JSON.parse(String(row!.value_json));
        }, { timeout: 15000 });
        const { consumptionId, model } = usage.reading;
        const read = () => cli('budget', 'read', { ...scope, accountRef, includeAccountLimits: true, consumptionId });
        const before = await vi.waitFor(async () => {
          const statement = await read();
          expect(statement.consumption.postings.filter((p: any) => p.kind === 'used').map((p: any) => [p.scope.kind, p.amount]).sort())
            .toEqual([['accountMoney', 33], ['node', 33], ['world', 33]]);
          return statement;
        }, { timeout: 15000 });
        expect(before.consumption.usage).toContainEqual(expect.objectContaining({ amount: 33, pricedModel: 'b',
          meterSequence: expect.any(Number), reading: expect.objectContaining({ tokens: { input: 3, cacheRead: 2, cacheCreation: 1, output: 3 } }) }));
        const exact = [{ model, rates: { input: 2000000, output: 3000000, cacheRead: 1000000, cacheCreation: 1000000 } }];
        await publish('exact', exact);
        await publish('exact', exact);
        const after = await read();
        expect(after.consumption.postings.filter((p: any) => p.repricing).map((p: any) => [p.scope.kind, p.amount]).sort())
          .toEqual([['accountMoney', -15], ['node', -15], ['world', -15]]);
        expect(after.consumption.originalEstimate).toEqual(before.consumption.originalEstimate);
        expect(after.consumption.priceTables.map((p: any) => p.version).sort()).toEqual(['comparable', 'exact']);
      } finally { await discovery.close(); }
      return;
    }
    const terminalState = (attemptId: string) => db!.prepare(`SELECT r.value_json->>'$.fact.state' AS state
        FROM current_rows a JOIN current_rows r ON r.domain='execution.report'
        AND r.value_json->>'$.fact.target.round.attemptId'=a.id
        AND r.value_json->>'$.fact.sourceRef'=a.value_json->>'$.terminalSourceId'
        WHERE a.domain='occupancy.attempt' AND a.id=? AND r.value_json->>'$.fact.kind'='driver.terminal'`).get(attemptId)?.state;
    if (scenario.endsWith('-child')) {
      const targetRole = role('pm');
      const activity = async () => {
        const page: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.query',
          target: world, params: { roleId: targetRole.roleId } } as any);
        return page.events.find((e: any) => e.kind === 'activity.roleSnapshot').data;
      };
      await select(targetRole, accountRef);
      const mail = (id: string) => cmd('conversation.send', world, { ...scope, workspace, recipients: [targetRole], mentions: [targetRole],
        messageId: id, conversationId: 'children', body: id });
      await mail('start-child');
      await vi.waitFor(async () => {
        const view = await activity();
        expect(view.terminalSourceId).toBeTruthy();
        expect(view.blockingCalls).toContainEqual(expect.objectContaining({ kind: 'subagent', requestId: 'native-child' }));
      }, { timeout: 10000 });
      const original = (await activity()).children.find((child: any) => child.child.taskId === 'native-child');
      const stopped = await cmd('occupancy.stopSubagent', targetRole, { parent: original.target, subagentId: original.subagentId });
      expect(stopped.result).toMatchObject({ parent: original.target, subagentId: original.subagentId, impact: 'unknown' });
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
        expect(readFileSync(join(root, 'child-stops'), 'utf8')).toContain('native-child');
        expect(output.trim().split('\n').map(s => JSON.parse(s))).toContainEqual(expect.objectContaining({ id: 42, result: { stopReason: 'end_turn' } }));
        const row = db.prepare("SELECT value_json->'$.fact.runtime' AS runtime FROM current_rows WHERE domain='execution.report' AND value_json->>'$.fact.kind'='driver.roundOpenedV2'").get()!;
        const runtime = JSON.parse(String(row.runtime));
        writeFileSync(join(servingVersion, 'subagent-stop-measurements.json'), JSON.stringify([{ runtime, feature: 'subagent.independentStop',
          state: 'supported', sourceRef: 'fixture/acp/independent-cancel-and-parent-42' }]));
        await authorise('approvals.setRules', 'approvals.rules:' + world.worldId,
          { rules: [{ ruleId: 'publish', operation: 'shell', parameters: { command: 'publish' } }] }, 0);
        const sent = await cmd('occupancy.stopSubagent', targetRole, { parent: original.target, subagentId: original.subagentId });
        expect(sent.result).toMatchObject({ state: 'requested', impact: 'childOnly' });
        await vi.waitFor(() => expect(readFileSync(join(root, 'child-stops'), 'utf8').trim().split('\n')).toHaveLength(2));
      }
      const maxSeq = Number(db.prepare('SELECT max(commit_sequence) AS n FROM current_rows').get()!.n);
      const stream = client.subscribe({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.subscribe', target: world,
        params: { roleId: targetRole.roleId, after: { commitSequence: maxSeq, atCommitEnd: true } } } as any);
      let update: any;
      const watch = (async () => {
        for await (const batch of stream as AsyncIterable<any>) {
          const hit = (batch.events ?? []).find((event: any) =>
            event.kind === 'activity.roleSnapshot' && event.data.round?.attemptId !== original.target.round.attemptId);
          if (hit) {
            update = hit.data;
            break;
          }
        }
      })();
      void watch.catch(() => {});
      await mail('finish-child');
      if (driver === 'agy') {
        const action = await vi.waitFor(() => {
          const row = db!.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.action'").get();
          expect(row).toBeDefined();
          return JSON.parse(String(row!.value_json));
        }, { timeout: 8000 });
        expect(action.binding.originalAction.round).toEqual(original.target.round);
        const approvalId = 'approval/' + action.binding.actionId;
        const card: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'approvals.read',
          target: world, params: { approvalId } } as any);
        expect(card.approval.state).toBe('pending');
        expect(readFileSync(join(root, 'late-permission'), 'utf8')).not.toContain('"id":223');
        await authorise('approvals.approve', approvalId, { approvalId, actionId: action.binding.actionId, bindingDigest: action.bindingDigest }, card.version);
      }
      await vi.waitFor(async () => {
        const view = await activity();
        expect(update?.chat).toEqual(view.chat);
        expect(view.round.attemptId).not.toBe(original.target.round.attemptId);
        expect(view.terminalSourceId).toBeTruthy();
        const resource = view.resources.find((r: any) => r.resource.subagentId === original.subagentId);
        expect(resource.resource.target.round).toEqual(original.target.round);
        if (driver === 'codex') {
          const rows = db!.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage' AND value_json->>'$.child'=1").all();
          expect(rows.map(r => JSON.parse(String(r.value_json)))).toMatchObject([{ parentInclusion: 'unknown', reading: { tokens: { output: 5 } } }]);
        }
        if (driver === 'claude') {
          const usage = db!.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage' AND value_json->>'$.reading.model'='fixture-child-model'").get();
          expect(JSON.parse(String(usage?.value_json))).toMatchObject({ child: true, parentInclusion: 'unknown', reading: { tokens: { input: 6, output: 2 } } });
        }
        if (driver !== 'agy') expect(resource.end).toMatchObject({ kind: 'terminal', outcome: 'completed' });
        else {
          expect(resource.end).toBeUndefined();
          expect(view.children).toContainEqual(expect.objectContaining({ target: original.target,
            child: expect.objectContaining({ taskId: 'nested-child', parentTaskId: original.child.taskId }) }));
          const answers = readFileSync(join(root, 'late-permission'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
          expect(answers).toMatchObject([{ id: 222, result: { outcome: { optionId: 'yes' } } }, { id: 223, result: { outcome: { optionId: 'yes' } } }]);
        }
      }, { timeout: 10000 });
      return;
    }
    if (scenario === 'waiting-tool') {
      const targetRole = role('pm');
      const activity = async () => {
        const snapshot: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.query',
          target: world, params: { roleId: targetRole.roleId } } as any);
        return snapshot.events.find((e: any) => e.kind === 'activity.roleSnapshot').data;
      };
      await select(targetRole, accountRef);
      await cmd('conversation.send', world, { ...scope, workspace, recipients: [targetRole], mentions: [targetRole],
        messageId: 'tool-mail', conversationId: 'shell', body: 'start a background shell' });
      const live = { kind: 'tool', requestId: 'shell-1', state: 'live' };
      await vi.waitFor(async () => expect((await activity()).blockingCalls).toContainEqual(expect.objectContaining(live)), { timeout: 8000 });
      const receipt = await cmd('wakeups.wait', targetRole, { scope, waitId: 'shell', conversationId: 'shell',
        condition: { kind: 'deadline', atMs: Date.now() } });
      expect(receipt.result.round).toMatchObject({ role: targetRole });
      await vi.waitFor(() => expect(existsSync(join(root, 'parent-interrupted'))).toBe(true));
      await vi.waitFor(async () => {
        const view = await activity();
        expect(view.attemptState).toBe('idle');
        expect(view.terminalSourceId).toBeTruthy();
        expect(view.blockingCalls).toContainEqual(expect.objectContaining(live));
      }, { timeout: 8000 });
      expect(terminalState(receipt.result.round.attemptId)).toBe('interrupted');
      const wake = () => client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'wakeups.status', target: targetRole,
        params: { waitId: 'shell' } } as any) as Promise<any>;
      expect((await wake()).occurrences).toMatchObject([{ status: 'pending' }]);
      const pid = Number(readFileSync(join(root, 'tool-pid'), 'utf8'));
      process.kill(pid, 0);
      await cmd('conversation.send', world, { ...scope, workspace, recipients: [targetRole], mentions: [targetRole],
        messageId: 'owner-followup', conversationId: 'shell', body: 'check the running shell' });
      await vi.waitFor(async () => {
        const next = await activity();
        expect(next.round.attemptId).not.toBe(receipt.result.round.attemptId);
        expect(next.terminalSourceId).toBeTruthy();
        expect(next.blockingCalls).toContainEqual(expect.objectContaining(live));
      }, { timeout: 8000 });
      expect((await wake()).occurrences).toMatchObject([{ status: 'pending' }]);
      process.kill(pid, 'SIGTERM');
      await vi.waitFor(async () => {
        const [occurrence] = (await wake()).occurrences;
        expect(occurrence.status).toBe('dispatched');
        const successor = await activity();
        expect(successor.round).toEqual(occurrence.round);
        expect(successor.terminalSourceId).toBeTruthy();
        expect(successor.blockingCalls).not.toContainEqual(expect.objectContaining(live));
      }, { timeout: 10000 });
      expect(errors).toEqual([]);
      return;
    }
    beforeClockJump = async round => {
      const registered = await cmd('wakeups.wait', round.role, { scope, waitId: 'during-start',
        condition: { kind: 'deadline', atMs: Date.now() + 120000 } });
      expect(registered.result.round).toEqual(round);
    };
    if (['agy-load','wait-exited','wait-resident','concurrent','clock-race'].includes(scenario)) {
      await proveWaitRecovery(scenario, { world, scope, workspace, root, hosts, db, cmd, accountRef, driver, async activity(roleId) {
        const page: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.query', target: world, params: { roleId } } as any);
        return page.events.find((e: any) => e.kind === 'activity.roleSnapshot').data;
      }, unblock: launchGate.resolve });
      if (scenario === 'clock-race') expect(clockShifted).toBe(true);
      expect(errors).toEqual([]);
      return;
    }
    if (scenario === 'wakeups') {
      const discovery = await listenLocal(endpoint, 'supervisor', async function* (frame) {
        if (frame.kind === 'discover') yield registration;
      });
      try {
        await proveWakeups({ world, scope, workspace, root, home, cmd, authorise, hosts, db, accountRef, async restart() {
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
    const state = () => db!.prepare("SELECT value_json FROM current_rows WHERE domain IN ('occupancy.attempt','execution.reconnect')").all().map(r => JSON.parse(String(r.value_json)));
    if (driver === 'claude') {
      const host = await originalV2.promise;
      const { round } = host.open.permit.binding;
      const row = (domain: string, id: string) => JSON.parse(String(db!.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id)?.value_json ?? 'null'));
      await vi.waitFor(() => expect(row('execution.vendorRound', round.attemptId)).toBeTruthy());
      const { request } = await privateCall('beginReconnect', { attemptId: round.attemptId });
      const { identity } = row('execution.send', round.attemptId);
      reconnect = { request, identity: { ...identity, header: request.header, challenge: request.challenge, activeRound: round },
        link: { local, peer: local, engineLaunchId: launch, connectionGeneration: request.header.connectionGeneration } };
      host.child.send({ method: 'reattach', registration, challenge: { ...request, kind: 'driver.handshake' } });
      await vi.waitFor(() => {
        expect(errors).toEqual([]);
        expect(handoffFacts).toContain('attached');
        expect(handoffFacts).toContain('driver.accepted');
        expect(readCheckpoint(host).extraReports ?? []).toHaveLength(0);
      }, { timeout: 5000 });
      const reply = await cmd('conversation.send', world, { ...scope, workspace, recipients: [round.role], mentions: [round.role],
        conversationId: 'pm', messageId: 'late', body: 'late intervention' });
      expect(reply.error).toBeUndefined();
      const requestId = await waitingLookup.promise;
      const prompt = readFileSync(join(cfg, round.role.roleId + '.ndjson'), 'utf8').trim().split('\n').map(x => JSON.parse(x)).find(r => r.prompt);
      writeFileSync(join(cfg, 'finish-' + prompt.prompt), '');
      await terminal.promise;
      lookup!();
      expect(await controlled.promise).toMatchObject({ result: { state: 'notSent', sourceRef: requestId } });
      await vi.waitFor(() => {
        const intents = db!.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent'").all().map(r => JSON.parse(String(r.value_json)));
        expect(intents.some(i => i.round.attemptId !== round.attemptId && i.messageIds.includes('late'))).toBe(true);
      }, { timeout: 5000 });
      await vi.waitFor(() => expect(handoffFacts).toContain('retire'));
      expect(handoffFacts.filter(f => f === 'driver.roundOpenedV2')).toHaveLength(1);
      expect(errors).toEqual([]);
      return;
    }
    const sampleDir = join(root, 'host-measurements');
    const leader = role('leader');
    const pmRole = role('pm');
    const cancelReady = () => db!.prepare("SELECT value_json FROM current_rows WHERE domain='execution.cancelReady' AND value_json ->> '$.target.round.role.roleId'=?").get(leader.roleId);
    await vi.waitFor(() => expect(cancelReady()).toBeDefined(), { timeout: 10000 });
    const { target } = JSON.parse(String(cancelReady()!.value_json));
    const sendMail = async (key: string, id: string, body: string) => {
      const recipient = role(key);
      expect(await cmd('conversation.send', world, { ...scope, workspace, recipients: [recipient], mentions: [recipient],
        messageId: id, conversationId: key, body })).toMatchObject({ status: 'received' });
    };
    const readLines = (name: string) => existsSync(join(root, name))
      ? readFileSync(join(root, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    if (driver === 'codex') {
      await sendMail('leader', 'steer', 'priority ' + 'x'.repeat(135000));
      await vi.waitFor(() => expect(readLines('steered')[0]?.text).toContain('x'.repeat(135000)), { timeout: 10000 });
    }
    const interrupt = await cmd('occupancy.interrupt', leader, { round: target.round });
    expect(interrupt.error).toBeUndefined();
    await vi.waitFor(() => {
      expect(errors).toEqual([]);
      expect(state().filter(r => r.terminalSourceId), JSON.stringify(state())).toHaveLength(2);
      expect(existsSync(sampleDir)).toBe(true);
      const deliveries = state().filter(r => r.binding?.round.role.roleId === pmRole.roleId);
      expect(deliveries[0].inputState).toBe('consumed');
      const reply = db!.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.interrupt'").get();
      expect(JSON.parse(String(reply?.value_json)).terminal).toBeTruthy();
    }, { timeout: 15000, interval: 100 });
    expect(terminalState(target.round.attemptId)).toBe('interrupted');
    if (driver === 'codex') {
      // This turn saw only a user echo, a steer receipt and an interrupted terminal.
      expect(db.prepare(`SELECT 1 FROM current_rows WHERE domain='execution.report'
        AND value_json->>'$.fact.kind'='driver.consumed' AND value_json->>'$.fact.target.round.attemptId'=?`).get(target.round.attemptId)).toBeUndefined();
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
    expect(pmHost.child.connected).toBe(true);
    expect(forgotten).toEqual([]);
    writeFileSync(join(bin, 'partial-sample'), '');
    await sendMail('pm', 'second', 'callbacks');
    const actions = () => db!.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.action'").all().map(r => JSON.parse(String(r.value_json)));
    await vi.waitFor(() => expect(actions()).toHaveLength(1), { timeout: 10000 });
    expect(readLines('permission-replies')).toMatchObject([{ id: 101, result: driver === 'codex' ? { decision: 'accept' } : { outcome: { optionId: 'yes' } } }]);
    const pmInputs = readLines('vendor-inputs').filter(r => r.body.self.roleId === pmRole.roleId);
    expect(pmInputs).toHaveLength(2);
    const inventory = join(deviceInventoryRoot(root, local.instanceId), 'host-pool', inventoryKey([local.deviceId]));
    const allocations = () => readdirSync(inventory).filter(n => n.endsWith('.json')).map(n => JSON.parse(readFileSync(join(inventory, n), 'utf8')));
    await vi.waitFor(() => expect(allocations().find(r => r.tree.launchId === pmHost.tree.launchId)?.state).toBe('hot'));
    expect(pmInputs[1]).toMatchObject({ thread: pmInputs[0].thread, pid: pmInputs[0].pid });
    const action = actions()[0];
    const approvalId = 'approval/' + action.binding.actionId;
    const card: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'approvals.read', target: world, params: { approvalId } } as any);
    expect(card.approval.state).toBe('pending');
    await authorise('approvals.approve', approvalId, { approvalId, actionId: action.binding.actionId, bindingDigest: action.bindingDigest }, card.version);
    await vi.waitFor(() => expect(state().filter(r => r.terminalSourceId)).toHaveLength(3), { timeout: 10000 });
    expect(readLines('permission-replies').map(r => r.id)).toEqual([101, 102]);
    expect(readLines('permission-replies')[1].result).toEqual(driver === 'codex' ? { decision: 'accept' } : { outcome: { outcome: 'selected', optionId: 'yes' } });
    if (driver === 'agy') {
      await sendMail('pm', 'failure', 'provider error');
      await vi.waitFor(() => expect(db!.prepare("SELECT value_json FROM current_rows WHERE domain='execution.report' AND value_json->>'$.fact.error.code'='VENDOR_ERROR'").get()).toBeDefined(), { timeout: 10000 });
      expect(state().filter(r => r.terminalSourceId)).toHaveLength(4);
    }
    await release({ ...pmHost.seat, tree: pmHost.tree });
    await vi.waitFor(() => expect(forgotten).toEqual(registrations));
    expect(registrations).toHaveLength(1);
    // Cancel the newly reserved seat while development registration is in flight, before the tree opens.
    cancelAllocation = true;
    const newRole = role('raw');
    if (directSelection) await select(newRole);
    else await select(newRole, accountRef);
    await sendMail('raw', 'cancelled-allocation', 'close before open');
    await vi.waitFor(() => {
      expect(registrations.length).toBeGreaterThan(1);
      expect(forgotten).toContain(registrations[1]);
      expect(allocations().every(r => r.state === 'released')).toBe(true);
      const cancelled = state().find(r => r.binding?.round.role.roleId === newRole.roleId);
      expect(cancelled?.state).toBe('released');
      expect(db!.prepare("SELECT 1 FROM current_rows WHERE domain='budget.permitUse' AND value_json->>'$.attemptId'=?").get(cancelled.binding.round.attemptId)).toBeUndefined();
    }, { timeout: 10000 });
  } finally {
    if (clockShifted) vi.mocked(Date.now).mockRestore();
    launchGate.resolve();
    try {
      await stopEngine();
    } finally {
      closing = true;
      await Promise.allSettled([...hosts.values()].map(host => host.start));
      for (const host of hosts.values()) { host.closing = true; host.child.kill?.('SIGTERM'); }
      for (const socket of connections) socket.destroy();
      try {
        // Capture even a detached proxy whose first inventory write never finished.
        for (const child of trees.keys()) {
          if (child.pid && child.exitCode === null && child.signalCode === null) await witnessFixtureFamily(root, child.pid);
        }
        await reapFixtureProcesses(root);
        await Promise.all([...trees].map(async ([child, exited]) => {
          if (!child.pid) return; // A failed spawn never owned a process to reap.
          if (child.exitCode !== null || child.signalCode !== null) return exited;
          child.kill();
          const force = setTimeout(() => child.kill('SIGKILL'), 1500);
          try { await exited; } finally { clearTimeout(force); }
        }));
      }
      finally {
        spawnedTrees.delete(local.instanceId);
        server.close();
        db?.close();
        rmSync(sockets, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    }
  }
}
