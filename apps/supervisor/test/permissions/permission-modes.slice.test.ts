import { execFile, fork, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, watch, writeFileSync,
} from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, onTestFinished, vi } from 'vitest';
import { canonicalOwnerJSON, challengeRequest } from '../../../../packages/command-runtime/src/owner-authorize.js';
import { companyLikeApplySteps, companyLikeIds } from '../../../../packages/domains/organization/test/fixtures/company-like.js';
import { type RoleAddress, type WorldAddress } from '@rawdesk/contracts/base';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { recordObservedModels } from '../../src/agent-inventory.js';
import { dispatchControls, hostDispatch } from '../../src/host-dispatch.js';
import { launchMessages, reportMessages } from '../../src/host-messages.js';
import { hostSessions, type Host } from '../../src/host-session.js';
import { hostTools } from '../../src/host-tools.js';
import { hostTrees } from '../../src/host-trees.js';
import { createWorktreeHolder } from '@rawdesk/system-integrations/git/worktree';
import { resolveWorkspace } from '../../src/start-tree.js';
import { reapFixtureProcesses, recordFixtureProcess, witnessFixtureFamily } from '../hosts/fixture-processes.js';
import { installApprovalPrograms } from '../support/approval-programs.js';

const spawnedTrees = vi.hoisted(() => new Map<string, Map<ChildProcess, Promise<void>>>());

vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify: toPromise } = await import('node:util');
  const run = toPromise(actual.execFile);
  const wrapped = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  Object.defineProperty(wrapped, toPromise.custom, {
    value(file: string, args: string[], ...rest: unknown[]) {
      if (file === '/usr/sbin/sysctl') return Promise.resolve({ stdout: args[1] === 'kern.bootsessionuuid' ? 'fixture-boot' : '20000\n200000\n2000' });
      return Reflect.apply(run, undefined, [file, args, ...rest]);
    },
  });
  return {
    ...actual,
    execFile: wrapped,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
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
          const exited = new Promise<void>(resolveExit => {
            child.once('close', () => resolveExit());
            child.once('error', () => { if (!child.pid) resolveExit(); });
          });
          trees.set(child, exited);
        }
      }
      return child;
    },
  };
});

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const vendorScript = fileURLToPath(new URL('permission-vendor.cjs', import.meta.url));
const runExec = promisify(execFile);

function createSignalHub() {
  let revision = 0;
  let next = Promise.withResolvers<void>();
  const bump = () => {
    revision++;
    next.resolve();
    next = Promise.withResolvers<void>();
  };
  return { bump, currentRevision: () => revision, changed: () => next.promise };
}

async function waitForEvents<T>(
  hub: ReturnType<typeof createSignalHub>,
  files: string[],
  engine: () => ChildProcess | undefined,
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
      const watcher = watch(dir, { persistent: false }, () => hub.bump());
      watcher.on('error', () => {});
      watchers.push(watcher);
    } catch {}
  };
  for (const file of files) watchDir(existsSync(file) && statSync(file).isDirectory() ? file : dirname(file));
  const proc = engine();
  proc?.once('exit', exited);
  if (proc && (proc.exitCode !== null || proc.signalCode !== null)) exited();
  try {
    for (;;) {
      const seen = currentRev();
      for (const file of files) watchDir(existsSync(file) && statSync(file).isDirectory() ? file : dirname(file));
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

type VendorDriver = 'claude' | 'codex' | 'agy';

const VENDOR_SPECS: Record<VendorDriver, { name: string; version: string; model: string; driverVersion: string }> = {
  claude: { name: 'Claude', version: '2.1.316', model: 'claude-sonnet-x', driverVersion: '0.3.316' },
  codex: { name: 'Codex', version: '0.171.0', model: 'gpt-5', driverVersion: '0.171.0' },
  agy: { name: 'Antigravity', version: '1.5.27', model: 'gemini-4-hydrogen-high', driverVersion: '1.5.27' },
};

async function createPermissionHarness(driver: VendorDriver) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), `rd-pm-${driver}-`)));
  const root = join(home, 'instances', 'perm-e2e');
  const officeDir = join(home, 'workspace');
  const bin = join(root, 'bin');
  const traceFile = join(root, 'vendor-trace.ndjson');
  const buildId = 'v1-' + '1'.repeat(64);
  const buildRoot = join(root, 'versions', buildId);
  mkdirSync(root, { recursive: true });
  mkdirSync(officeDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(buildRoot, { recursive: true });

  const local = { deviceId: 'local', instanceId: basename(root) };
  const endpoint = { instanceId: local.instanceId, instanceRoot: root };
  const sockets = socketDirectory(endpoint);
  mkdirSync(sockets, { recursive: true });
  const key = randomUUID();
  const office = { ownerDeviceId: local.deviceId, rootId: 'office', relativePath: '.' };

  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const ownerPublicKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x!, 'base64url'),
    Buffer.from(jwk.y!, 'base64url'),
  ]).toString('base64');
  const controlId = 'owner-fixture';

  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance: local, key }));
  writeFileSync(join(root, 'owner-control.json'), JSON.stringify({ controlId, publicKey: ownerPublicKey }));
  writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...office, localPath: officeDir }]));

  installApprovalPrograms(repoRoot, bin);
  const hostEntry = join(repoRoot, 'apps/driver-host/target/src/main.js');
  const engineEntry = join(repoRoot, 'apps/engine/target/src/main.js');
  writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(hostEntry).href) + ');');
  writeFileSync(join(bin, 'cli.js'), 'import(' + JSON.stringify(pathToFileURL(join(repoRoot, 'apps/cli/target/src/main.js')).href) + ');');

  const exe = join(bin, driver);
  const cfg = join(root, 'configs', driver);
  mkdirSync(cfg, { recursive: true });
  writeFileSync(exe, `#!${process.execPath}\nprocess.env.RAWDESK_TEST_DRIVER=${JSON.stringify(driver)};\nprocess.env.RAWDESK_TEST_TRACE=${JSON.stringify(traceFile)};\nrequire(${JSON.stringify(vendorScript)});\n`);
  chmodSync(exe, 0o700);
  const paths = { executable: exe, configDir: cfg };
  const spec = VENDOR_SPECS[driver];
  const reg = { execution: local, driverId: driver, authMode: 'subscription' as const, configRef: driver };
  const localAgents = [{ name: spec.name, state: 'available' as const, version: spec.version, ...paths, registration: reg }];

  // Probe Claude and Codex via the real driver-host binary to populate agent-models.json cleanly,
  // leaving agy absent until agy's first real session opens and reports observedModels.
  const entries: Record<string, unknown> = {};
  if (driver !== 'agy') {
    const { stdout } = await runExec(process.execPath, [
      hostEntry, '--models', JSON.stringify({ driverId: driver, ...paths }),
    ], { cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home } });
    entries[driver] = { driverId: driver, ...paths, table: { state: 'listed', ...JSON.parse(stdout) } };
  }

  let extraAccountFields: Record<string, unknown> = {};
  if (driver === 'agy') {
    const agySharedRoot = join(root, 'shared', 'agy');
    mkdirSync(agySharedRoot, { recursive: true });
    extraAccountFields = { sharedRoot: agySharedRoot };
  }

  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    accounts: {
      [driver]: {
        driverId: driver,
        ...paths,
        ...extraAccountFields,
        model: spec.model,
        driverVersion: spec.driverVersion,
        currency: 'USD',
        estimatedMicros: 0,
        estimateSource: 'fixture',
        windows: [],
        contextCapacity: { model: spec.model, contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256 },
      },
    },
    localAgents,
  }));
  writeFileSync(join(root, 'agent-models.json'), JSON.stringify({ entries }));

  const hosts = new Map<string, Host>();
  const connections = new Set<Socket>();
  const trees = new Map<ChildProcess, Promise<void>>();
  spawnedTrees.set(local.instanceId, trees);
  const resolvingSeats = new Set<string>();
  const hub = createSignalHub();
  const errors: string[] = [];
  let closing = false;
  let engine: ChildProcess | undefined;
  let client!: ReturnType<typeof engineAt>;
  let currentLaunch = 'engine-1';
  let engineSeq = 0;
  let streamAbort: AbortController | undefined;
  let world!: WorldAddress;
  const registration = { ...local, engineLaunchId: currentLaunch };
  const toolWriters = new Map<string, WriterIdentity>();
  let privateCall!: (action: string, value: object) => Promise<unknown>;

  const recordHost = async (pid: number) => {
    await recordFixtureProcess(root, pid);
    hub.bump();
    return async () => { hub.bump(); };
  };
  let releaseTreeFn!: (args: any) => Promise<void>;
  const realTools = hostTools({
    sockets, hosts, gitTools: await resolveGitTools(), writers: toolWriters, transfers: new Map(),
    writerCall: (_writer, action, value) => privateCall(action, value as object), local,
    supervisor: { endpointFor: () => registration } as any,
  });
  const services = {
    instanceRoot: root, local, sockets, hosts, stopping: () => closing,
    onError: (err: unknown) => { errors.push(String(err)); hub.bump(); },
    writers: new Map(), transfers: new Map(), development: undefined, retire() {},
    writerCall: async () => { throw Error('Unexpected handoff writer call'); },
    releaseSeatTree: async (args: any) => { try { await releaseTreeFn(args); } finally { hub.bump(); } },
    tools: realTools,
  };
  const messages = new Map(Object.entries({
    ...launchMessages(services as any),
    ...realTools.messages,
    ...reportMessages({ ...services, closeToolReports: realTools.closeToolReports } as any),
  }));
  for (const [name, handler] of [...messages]) {
    messages.set(name, async (s, m) => { try { return await handler(s, m); } finally { hub.bump(); } });
  }
  messages.set('resource', async ({ current }, m) => {
    try {
      const models = (m.params as { models?: Parameters<typeof recordObservedModels>[2] })?.models;
      if (models) {
        await recordObservedModels(root, {
          configRef: driver, driverId: driver, ...paths, driverVersion: spec.driverVersion,
        }, models, { testSkipSync: true });
        hub.bump();
      }
      if (current.child.connected) current.child.send({ id: m.id, result: true }, () => {});
    } catch (error) {
      if (current.child.connected) current.child.send({ id: m.id, error: String(error) }, () => {});
    }
  });

  const gitTools = await resolveGitTools();
  const worktrees = createWorktreeHolder(root, local, gitTools, resolveWorkspace);
  const { releaseSeatTree: treeRelease, treeControl, holder } = hostTrees({
    ...services, versionRoot: root, resolvingSeats, supervisor: { endpointFor: () => registration, children: new Map() } as any, worktrees,
  } as any);
  releaseTreeFn = treeRelease;
  const serveHost = hostSessions({ ...services, messages } as any);
  const rawHandlers: Record<string, any> = {
    ...dispatchControls(services as any),
    treeControl,
    holder,
    approval: realTools.approval,
    localAgents: (_req: unknown, socket: Socket) => {
      socket.end(JSON.stringify({ value: { scannedAtMs: 1, agents: localAgents } }) + '\n');
    },
  };
  for (const [name, handler] of Object.entries(rawHandlers)) {
    rawHandlers[name] = async (...args: unknown[]) => { try { return await handler(...args); } finally { hub.bump(); } };
  }
  const serve = hostDispatch({
    ...services, key, resolvingSeats, recordHost, serveHost, handlers: new Map(Object.entries(rawHandlers)),
    supervisor: { endpointFor: () => registration, children: new Map() } as any,
  } as any);

  const server = createServer(socket => {
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
    void serve(socket, root, currentLaunch).catch(err => {
      errors.push(String(err));
      hub.bump();
      socket.destroy();
    });
  });
  await new Promise<void>(resolveListen => server.listen(localIpcPathFor(sockets, currentLaunch), resolveListen));
  function localIpcPathFor(dir: string, launchId: string) {
    return join(dir, 'dispatch-' + launchId + '.sock');
  }

  let serverPath = localIpcPathFor(sockets, currentLaunch);
  async function reopenDispatchSocket(launchId: string) {
    const nextPath = localIpcPathFor(sockets, launchId);
    if (nextPath === serverPath) return;
    await new Promise<void>(resolveListen => {
      server.close(() => {
        serverPath = nextPath;
        server.listen(nextPath, resolveListen);
      });
    });
  }

  async function stopEngine() {
    streamAbort?.abort();
    streamAbort = undefined;
    if (engine && engine.exitCode === null && engine.signalCode === null) {
      const done = once(engine, 'exit');
      const force = setTimeout(() => engine?.kill('SIGKILL'), 1500); // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
      try { engine.kill(); await done; } finally { clearTimeout(force); }
    }
    engine = undefined;
  }

  function subscribeWorld(targetClient: ReturnType<typeof engineAt>, targetWorld: WorldAddress) {
    streamAbort?.abort();
    streamAbort = new AbortController();
    const signal = streamAbort.signal;
    for (const [m, p] of [
      ['activity.subscribe', { after: { commitSequence: 0, atCommitEnd: true } }],
      ['inbox.subscribe', { afterSequence: 0 }],
      ['system.subscribe', { afterSequence: 0 }],
    ] as const) {
      void (async () => {
        try {
          for await (const _ev of targetClient.subscribe({ protocolMajor: 1, commandId: randomUUID(), method: m, target: targetWorld, params: p } as any) as AsyncIterable<unknown>) {
            hub.bump();
            if (signal.aborted) break;
          }
        } catch {}
      })();
    }
  }

  async function bootEngine(previous: { world: WorldAddress; writerEpoch: number; build: { buildId: string; artifactDigest: string }; engineLaunchId: string }[] = []) {
    currentLaunch = 'engine-' + (++engineSeq);
    registration.engineLaunchId = currentLaunch;
    await reopenDispatchSocket(currentLaunch);
    const child = fork(engineEntry, ['--instance=' + local.instanceId], {
      cwd: buildRoot,
      env: { ...process.env, HOME: home, RAWDESK_INSTANCE_ROOT: root, RAWDESK_EXECUTION_LINK: key },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    engine = child;
    child.stderr?.on('data', chunk => { errors.push('engine stderr: ' + String(chunk)); hub.bump(); });
    child.on('message', (msg: any) => {
      if (msg && typeof msg === 'object' && 'commitSequence' in msg) hub.bump();
    });
    const registered = once(child, 'message') as Promise<[any]>;
    child.send({
      instance: local,
      endpoint,
      launch: currentLaunch,
      presets: '',
      buildId,
      build: { buildId, artifactDigest: '1'.repeat(64) },
      previous,
    });
    await registered;
    client = engineAt({ instanceId: local.instanceId, instanceRoot: root }, currentLaunch);
    if (world) {
      toolWriters.set(world.worldId, { world, engineLaunchId: currentLaunch, writerEpoch: 1, build: { buildId, artifactDigest: '1'.repeat(64) } });
      subscribeWorld(client, world);
    }
  }

  async function closeActiveHosts() {
    for (const host of hosts.values()) {
      host.closing = true;
      if (host.child.pid) await witnessFixtureFamily(root, host.child.pid).catch(() => {});
      host.child.kill?.('SIGTERM');
    }
    await reapFixtureProcesses(root);
    await Promise.all([...trees].map(async ([child, exited]) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      const force = setTimeout(() => child.kill('SIGKILL'), 1500); // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
      try { await exited; } finally { clearTimeout(force); }
    }));
    hosts.clear();
    trees.clear();
  }

  onTestFinished(async () => {
    closing = true;
    await stopEngine();
    for (const socket of connections) socket.destroy();
    await closeActiveHosts();
    spawnedTrees.delete(local.instanceId);
    server.close();
    rmSync(sockets, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  await bootEngine();

  const cmd = async (method: string, target: any, params: object, expectedVersion?: number) => {
    const res = await client.command({
      protocolMajor: 1, commandId: randomUUID(), method, target, params,
      ...(expectedVersion !== undefined && { expectedVersion }),
    } as any);
    hub.bump();
    return res as any;
  };
  const query = (method: string, target: any, params: object) => client.query({
    protocolMajor: 1, commandId: randomUUID(), method, target, params,
  } as any) as Promise<any>;

  // Create world and organization via public commands.
  const created = await cmd('organization.create', local, { workspace: office });
  expect(created.status).toBe('applied');
  world = created.result.world;
  toolWriters.set(world.worldId, { world, engineLaunchId: currentLaunch, writerEpoch: 1, build: { buildId, artifactDigest: '1'.repeat(64) } });
  subscribeWorld(client, world);
  privateCall = async (action, value) => {
    const writer = { world, engineLaunchId: currentLaunch, writerEpoch: 1, build: { buildId, artifactDigest: '1'.repeat(64) } };
    const receipt = await cmd('runtime.writerControl', world, { key, writer, action, value });
    if (receipt.error) throw Error(JSON.stringify(receipt.error));
    return receipt.result;
  };
  const signedCmd = async (method: string, targetId: string, params: Record<string, unknown>, expectedVersion: number) => {
    const base = { protocolMajor: 1, method, commandId: randomUUID(), target: world, params, expectedVersion };
    const { result: challenge } = await cmd('owner.challenge', world, challengeRequest(base, targetId));
    const signature = sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), privateKey).toString('base64');
    return cmd(method, world, { ...params, proof: { challenge, signature } }, expectedVersion);
  };

  const applyId = `pm-e2e-${driver}`;
  expect((await cmd('organization.apply', world, { requestId: applyId, steps: companyLikeApplySteps() })).status).toBe('applied');
  const ids = companyLikeIds(world.worldId, applyId);
  const scope = { scope: 'node' as const, worldId: world.worldId, scopeId: ids.nodeId };
  const leader: RoleAddress = { ...world, roleId: ids.leadId };
  const pm: RoleAddress = { ...world, roleId: ids.coordinatorId };
  const executor: RoleAddress = { ...world, roleId: ids.executorId };

  expect((await cmd('occupancy.registerAccount', world, reg)).status).toBe('applied');

  const findAgent = (list: any, driverId: string) => list.catalog.find((a: any) => a.agent.driverId === driverId);
  const waitUntil = <T>(label: string, check: () => T | Promise<T>) =>
    waitForEvents(hub, [traceFile, join(root, 'agent-models.json'), join(root, 'worlds'), join(root, 'worlds', world.worldId)], () => engine, label, check);
  const readTrace = () => existsSync(traceFile)
    ? readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
  const selectMode = async (role: RoleAddress, driverId: VendorDriver, permissionMode?: string | null) => {
    const bindings = await query('agents.bindings', world, { scope, view: 'agents' });
    const row = bindings.roles.find((r: any) => r.role.roleId === role.roleId);
    const res = await cmd('occupancy.selectAgent', role, {
      agent: { execution: local, driverId },
      scope,
      occupancyGeneration: row.occupancyGeneration,
      ...(permissionMode !== undefined && { permissionMode }),
    }, row.bindingVersion);
    expect(res).toMatchObject({ status: 'applied' });
  };
  const sendAndWaitRound = async (role: RoleAddress, body: string, prevCount: number) => {
    const receipt = await cmd('conversation.send', world, {
      ...scope, workspace: office, recipients: [role], mentions: [role], messageId: randomUUID(), conversationId: role.roleId, body,
    });
    expect(receipt.status).toBe('received');
    return waitUntil(body + ' round complete', async () => {
      const { rounds } = await query('conversation.readRounds', role, {});
      expect(rounds.length).toBeGreaterThan(prevCount);
      const latest = rounds[rounds.length - 1];
      expect(latest.terminalSourceId).toBeTruthy();
      return latest;
    });
  };
  const openInboxItems = async () => ((await query('inbox.list', world, {})).items as InboxItem[]).filter(i => i.status === 'open');
  const previousWriter = () => ({ world, writerEpoch: 1, build: { buildId, artifactDigest: '1'.repeat(64) }, engineLaunchId: currentLaunch });

  return {
    officeDir, office, world, scope, leader, pm, executor, errors,
    cmd, query, signedCmd, bootEngine, stopEngine, closeActiveHosts, previousWriter,
    findAgent, waitUntil, readTrace, selectMode, sendAndWaitRound, openInboxItems,
  };
}

const macTest = it.runIf(process.platform === 'darwin');

macTest('drives Antigravity native permission modes and full-access vs asking switch via public commands', async () => {
  const {
    officeDir, office, world, scope, executor, errors,
    cmd, query, bootEngine, stopEngine, closeActiveHosts, previousWriter,
    findAgent, waitUntil, readTrace, selectMode, sendAndWaitRound, openInboxItems,
  } = await createPermissionHarness('agy');

  await selectMode(executor, 'agy');
  await sendAndWaitRound(executor, 'discover-agy', 0);

  // Verify agents.list now includes agy's full unhidden modes + short UI copy, with default remaining isDefault.
  const listedWithAgy = await waitUntil('agy modes in agents.list', async () => {
    const list = await query('agents.list', world, { view: 'agents' });
    const agyEntry = findAgent(list, 'agy');
    expect(agyEntry.models.state).toBe('listed');
    return agyEntry;
  });
  expect(listedWithAgy.models.permissionModes).toEqual([
    { mode: 'default', displayName: 'Default', description: 'Ask before edits and commands.', asks: true, isDefault: true },
    { mode: 'accept-edits', displayName: 'Accept edits', description: 'Auto-accept workspace edits', asks: true },
    { mode: 'auto', displayName: 'Auto', description: 'Decide when to ask', asks: true },
    { mode: 'plan', displayName: 'Plan', description: 'Read-only planning', asks: true },
    { mode: 'full-access', displayName: 'Full Access', description: '这一档下 Antigravity 自己执行的命令不经审批', asks: false },
  ]);
  const initialAgyPrompt = readTrace().find((e: any) => e.driver === 'agy' && e.event === 'session/prompt' && e.promptText === 'discover-agy');
  expect(initialAgyPrompt.argv).toContain('--dangerously-skip-permissions');
  expect(readTrace().filter((e: any) => e.driver === 'agy' && e.event === 'session/set_mode')).toEqual([]);

  // Restart engine with agy reporting currentModeId='plan' on session/resume while permissionMode is omitted: resets ACP mode back to 'default' (real Full Access).
  writeFileSync(join(officeDir, 'agy-resume-plan'), '');
  const prevWriter = previousWriter();
  await stopEngine();
  await closeActiveHosts();
  await bootEngine([prevWriter]);
  await sendAndWaitRound(executor, 'agy-omitted-resume', 1);
  const agyAfterOmittedResume = readTrace().filter((e: any) => e.driver === 'agy');
  expect(agyAfterOmittedResume.some((e: any) => e.event === 'session/resume' && e.currentModeId === 'plan')).toBe(true);
  expect(agyAfterOmittedResume.filter((e: any) => e.event === 'session/set_mode')).toEqual([
    { driver: 'agy', pid: expect.any(Number), event: 'session/set_mode', params: { sessionId: expect.any(String), modeId: 'default' } },
  ]);

  // Switch agy from omitted to full-access -> agents.bindings updates, launches --dangerously-skip-permissions, restores ACP default cleanly, and completes command with 0 inbox cards.
  await selectMode(executor, 'agy', 'full-access');
  const agyFullBinding = (await query('agents.bindings', world, { scope, view: 'agents' })).roles.find((r: any) => r.role.roleId === executor.roleId);
  expect(agyFullBinding.permissionMode).toBe('full-access');
  await sendAndWaitRound(executor, 'agy-full-run', 2);
  unlinkSync(join(officeDir, 'agy-resume-plan'));
  const fullAgySetModes = readTrace().filter((e: any) => e.driver === 'agy' && e.event === 'session/set_mode');
  expect(fullAgySetModes).toHaveLength(2);
  expect(fullAgySetModes.at(-1)).toEqual({ driver: 'agy', pid: expect.any(Number), event: 'session/set_mode', params: { sessionId: expect.any(String), modeId: 'default' } });
  const fullAgyPrompt = readTrace().findLast((e: any) => e.driver === 'agy' && e.event === 'session/prompt' && e.promptText === 'agy-full-run');
  expect(fullAgyPrompt.argv).toContain('--dangerously-skip-permissions');
  expect(fullAgyPrompt.currentModeId).toBe('default');
  expect(await openInboxItems()).toEqual([]);

  // Switch agy to accept-edits -> launches without --dangerously-skip-permissions, sends session/set_mode accept-edits, asks owner via inbox.list -> inbox.reply -> finishes round.
  await selectMode(executor, 'agy', 'accept-edits');
  expect(await cmd('conversation.send', world, {
    ...scope, workspace: office, recipients: [executor], mentions: [executor], messageId: randomUUID(), conversationId: executor.roleId, body: 'agy-asking-run',
  })).toMatchObject({ status: 'received' });
  const agyAskCard = await waitUntil('agy accept-edits inbox card', async () => {
    const item = (await openInboxItems()).find(i => i.kind === 'execution.permissionPending' && i.sourceRole.roleId === executor.roleId);
    if (item) return item;
    const { rounds } = await query('conversation.readRounds', executor, {});
    if (rounds.length >= 4 && rounds[3].terminalSourceId) return null;
    throw Error('Waiting for agy asking permission card');
  });
  if (!agyAskCard) throw Error('agy accept-edits completed without asking owner');
  expect((await cmd('inbox.reply', world, {
    kind: 'answer', itemId: agyAskCard.itemId, messageId: randomUUID(), causeKind: 'action', causeId: agyAskCard.sourceId, option: 'yes',
  }, (agyAskCard as any).version ?? 1)).status).toBe('applied');
  await waitUntil('agy accept-edits round completes', async () => {
    const { rounds } = await query('conversation.readRounds', executor, {});
    expect(rounds).toHaveLength(4);
    expect(rounds[3].terminalSourceId).toBeTruthy();
  });
  const agyAskingPrompt = readTrace().findLast((e: any) => e.driver === 'agy' && e.event === 'session/prompt' && e.promptText === 'agy-asking-run');
  expect(agyAskingPrompt.argv).not.toContain('--dangerously-skip-permissions');
  expect(agyAskingPrompt.currentModeId).toBe('accept-edits');
  expect(readTrace().findLast((e: any) => e.driver === 'agy' && e.event === 'permission_reply')?.result).toEqual({
    outcome: { outcome: 'selected', optionId: 'yes' },
  });

  expect(errors).toEqual([]);
}, 30_000);

macTest('drives Claude default permission mode selection and mode list via public commands', async () => {
  const {
    world, leader, errors,
    query, findAgent, readTrace, selectMode, sendAndWaitRound,
  } = await createPermissionHarness('claude');

  const initialAgents = await query('agents.list', world, { view: 'agents' });
  expect(findAgent(initialAgents, 'claude').models.permissionModes.map((m: any) => m.mode)).toEqual([
    'default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions',
  ]);
  expect(findAgent(initialAgents, 'claude').models.permissionModes.find((m: any) => m.isDefault)?.mode).toBe('default');

  await selectMode(leader, 'claude');
  await sendAndWaitRound(leader, 'claude-default-check', 0);
  const claudeDefaultLaunch = readTrace().findLast((e: any) => e.driver === 'claude' && e.event === 'prompt' && e.promptText === 'claude-default-check');
  expect(claudeDefaultLaunch.argv).toContain('--allow-dangerously-skip-permissions');
  expect(claudeDefaultLaunch.argv.join(' ')).toMatch(/--permission-mode[= ]bypassPermissions/);

  expect(errors).toEqual([]);
}, 30_000);

macTest('drives Claude bypassPermissions PreToolUse brake via public commands', async () => {
  const {
    office, world, scope, leader, errors,
    cmd, query, signedCmd,
    waitUntil, readTrace, selectMode, openInboxItems,
  } = await createPermissionHarness('claude');

  expect((await signedCmd('approvals.setRules', 'approvals.rules:' + world.worldId, {
    rules: [{ ruleId: 'deploy-prod', operation: 'Bash', parameters: { command: 'deploy-release --prod' } }],
  }, 0)).status).toBe('applied');

  await selectMode(leader, 'claude', 'bypassPermissions');
  expect((await query('agents.bindings', world, { scope, view: 'agents' })).roles.find((r: any) => r.role.roleId === leader.roleId).permissionMode).toBe('bypassPermissions');
  expect(await cmd('conversation.send', world, {
    ...scope, workspace: office, recipients: [leader], mentions: [leader], messageId: randomUUID(), conversationId: leader.roleId, body: 'claude-bypass-brake',
  })).toMatchObject({ status: 'received' });

  const brakeCard = await waitUntil('claude PreToolUse irreversible approval card', async () => {
    const readPassed = readTrace().find((e: any) => e.driver === 'claude' && e.event === 'pretool_reply' && e.tool === 'Read');
    expect(readPassed).toBeDefined();
    const open = await openInboxItems();
    const item = open.find(i => i.kind === 'approval' && i.sourceRole.roleId === leader.roleId);
    if (item) {
      expect(open.filter(i => i.sourceRole.roleId === leader.roleId)).toHaveLength(1);
      const read = await query('approvals.read', world, { approvalId: 'approval/' + item.sourceId });
      expect(read.approval.state).toBe('pending');
      return read;
    }
    const { rounds } = await query('conversation.readRounds', leader, {});
    if (rounds.length >= 1 && rounds[0].terminalSourceId) return null;
    throw Error('Waiting for PreToolUse irreversible approval card');
  });
  if (!brakeCard) throw Error('Claude bypassPermissions completed irreversible Bash without PreToolUse brake card');
  const readReply = readTrace().find((e: any) => e.driver === 'claude' && e.event === 'pretool_reply' && e.tool === 'Read');
  expect(readReply?.response?.subtype).toBe('success');
  expect(readReply?.response?.response?.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  expect(readReply?.response?.response).toEqual({});
  // Before owner approves, irreversible Bash has NOT been released through PreToolUse.
  expect(readTrace().filter((e: any) => e.driver === 'claude' && e.event === 'pretool_reply' && e.tool === 'Bash')).toEqual([]);

  expect((await signedCmd('approvals.approve', brakeCard.approval.approvalId, {
    approvalId: brakeCard.approval.approvalId,
    actionId: brakeCard.approval.actionId,
    bindingDigest: brakeCard.action.bindingDigest,
  }, brakeCard.version)).status).toBe('applied');
  await waitUntil('claude bypass brake round completes', async () => {
    const { rounds } = await query('conversation.readRounds', leader, {});
    expect(rounds).toHaveLength(1);
    expect(rounds[0].terminalSourceId).toBeTruthy();
  });
  expect(readTrace().find((e: any) => e.driver === 'claude' && e.event === 'pretool_reply' && e.tool === 'Bash')).toBeDefined();

  expect(errors).toEqual([]);
}, 30_000);

macTest('drives Claude auto can_use_tool approvals via public commands', async () => {
  const {
    office, world, scope, leader, errors,
    cmd, query,
    waitUntil, readTrace, selectMode, openInboxItems,
  } = await createPermissionHarness('claude');

  await selectMode(leader, 'claude', 'auto');
  expect(await cmd('conversation.send', world, {
    ...scope, workspace: office, recipients: [leader], mentions: [leader], messageId: randomUUID(), conversationId: leader.roleId, body: 'claude-auto-ask',
  })).toMatchObject({ status: 'received' });
  const claudeAutoCard = await waitUntil('claude auto can_use_tool card', async () => {
    const item = (await openInboxItems()).find(i => i.kind === 'execution.permissionPending' && i.sourceRole.roleId === leader.roleId);
    if (item) return item;
    const { rounds } = await query('conversation.readRounds', leader, {});
    if (rounds.length >= 1 && rounds[0].terminalSourceId) return null;
    throw Error('Waiting for Claude auto can_use_tool card');
  });
  if (!claudeAutoCard) throw Error('Claude auto completed can_use_tool without asking owner');
  expect((await cmd('inbox.reply', world, {
    kind: 'answer', itemId: claudeAutoCard.itemId, messageId: randomUUID(), causeKind: 'action', causeId: claudeAutoCard.sourceId, option: 'allow',
  }, (claudeAutoCard as any).version ?? 1)).status).toBe('applied');
  await waitUntil('claude auto round completes', async () => {
    const { rounds } = await query('conversation.readRounds', leader, {});
    expect(rounds).toHaveLength(1);
    expect(rounds[0].terminalSourceId).toBeTruthy();
  });
  expect(readTrace().findLast((e: any) => e.driver === 'claude' && e.event === 'can_use_tool_reply')?.response).toMatchObject({
    subtype: 'success',
    response: { behavior: 'allow' },
  });

  expect(errors).toEqual([]);
}, 30_000);

macTest('drives Codex native permission modes and approvals via public commands', async () => {
  const {
    office, world, scope, pm, errors,
    cmd, query,
    findAgent, waitUntil, readTrace, selectMode, sendAndWaitRound, openInboxItems,
  } = await createPermissionHarness('codex');

  const initialAgents = await query('agents.list', world, { view: 'agents' });
  expect(findAgent(initialAgents, 'codex').models.permissionModes).toEqual([
    { mode: 'read-only', displayName: expect.any(String), description: expect.any(String), asks: true },
    { mode: 'auto', displayName: expect.any(String), description: expect.any(String), asks: true },
    { mode: 'full-access', displayName: expect.any(String), description: expect.any(String), asks: false, isDefault: true },
  ]);

  await selectMode(pm, 'codex');
  await sendAndWaitRound(pm, 'codex-default-check', 0);
  const codexDefaultThread = readTrace().findLast((e: any) => e.driver === 'codex' && e.event === 'thread/start');
  expect(codexDefaultThread.params).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
  expect(codexDefaultThread.params).not.toHaveProperty('approvalsReviewer');

  await selectMode(pm, 'codex', 'auto');
  expect(await cmd('conversation.send', world, {
    ...scope, workspace: office, recipients: [pm], mentions: [pm], messageId: randomUUID(), conversationId: pm.roleId, body: 'codex-ask-no-reason',
  })).toMatchObject({ status: 'received' });
  const codexAskCard = await waitUntil('codex auto plain approval card without reason', async () => {
    const item = (await openInboxItems()).find(i => i.kind === 'execution.permissionPending' && i.sourceRole.roleId === pm.roleId);
    if (item) return item;
    const { rounds } = await query('conversation.readRounds', pm, {});
    if (rounds.length >= 2 && rounds[1].terminalSourceId) return null;
    throw Error('Waiting for Codex auto permission card');
  });
  if (!codexAskCard) throw Error('Codex auto completed plain requestApproval without forwarding to owner');
  expect((await cmd('inbox.reply', world, {
    kind: 'answer', itemId: codexAskCard.itemId, messageId: randomUUID(), causeKind: 'action', causeId: codexAskCard.sourceId, option: 'accept',
  }, (codexAskCard as any).version ?? 1)).status).toBe('applied');
  await waitUntil('codex auto round completes', async () => {
    const { rounds } = await query('conversation.readRounds', pm, {});
    expect(rounds).toHaveLength(2);
    expect(rounds[1].terminalSourceId).toBeTruthy();
  });
  const codexAutoThread = readTrace().findLast((e: any) => e.driver === 'codex' && (e.event === 'thread/start' || e.event === 'thread/resume'));
  expect(codexAutoThread.params).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  expect(codexAutoThread.params).not.toHaveProperty('approvalsReviewer');
  expect(readTrace().findLast((e: any) => e.driver === 'codex' && e.event === 'permission_reply')?.result).toEqual({ decision: 'accept' });

  await selectMode(pm, 'codex', 'read-only');
  await sendAndWaitRound(pm, 'codex-readonly-check', 2);
  const codexReadOnlyThread = readTrace().findLast((e: any) => e.driver === 'codex' && (e.event === 'thread/start' || e.event === 'thread/resume'));
  expect(codexReadOnlyThread.params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request' });
  expect(codexReadOnlyThread.params).not.toHaveProperty('approvalsReviewer');

  expect(errors).toEqual([]);
}, 30_000);
