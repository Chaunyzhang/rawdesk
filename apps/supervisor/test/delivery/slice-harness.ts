import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { RoleAddress, TargetAddress } from '@rawdesk/contracts/base';
import { engineAt, listenLocal, localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { createWorktreeHolder } from '@rawdesk/system-integrations/git/worktree';
import { expect, onTestFailed, onTestFinished } from 'vitest';
import { hostSystemEnvironment } from '../../src/host-platform.js';
import { readInventory } from '../../src/inventory.js';
import { resolveWorkspace } from '../../src/start-tree.js';
import { reapFixtureProcesses, recordFixtureProcess } from '../hosts/fixture-processes.js';
import { mailboxPlatform } from '../mailbox/mailbox-platform.js';
import { installApprovalPrograms } from '../support/approval-programs.js';

export const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const run = promisify(execFile);

export interface SliceHarnessOptions {
  tag?: string;
  includeCompanyPreset?: boolean;
  estimatedMicros?: number;
  contextCapacity?: { model: string; contextTokens: number; outputReserveTokens: number; estimateMarginTokens: number };
  vendorEnv?: Record<string, string>;
  /** Letter rounds also end with the last agentMessage as Codex's terminal final_answer (stock vendor.cjs does this only for occurrences). */
  finalAnswerOnMail?: boolean;
  /** Hold Codex item notifications until `finish-replay` exists so mid-turn crashes stay before `driver.consumed`. */
  holdBeforeConsumed?: boolean;
}

// Wraps the Codex app-server fixture's stdout. Every turn/completed is first logged to vendor-completions in the vendor's
// working directory, so a test can see from the vendor side that a turn is still held. With finalAnswer, the turn's last
// agentMessage is also put into turn/completed as phase 'final_answer' (Codex app-server does this; the driver takes
// finalText only from there). The stock fixture does that only for occurrence wakes.
const codexStdoutShim = (finalAnswer: boolean, holdBeforeConsumed = false) => `if (process.argv[2] === 'app-server') {
  const fs = require('node:fs');
  const path = require('node:path');
  const write = process.stdout.write.bind(process.stdout);
  const last = new Map();
  const gatePath = path.join(process.cwd(), 'finish-replay');
  const heldFrames = [];
  let watchingGate = false;
  const flushHeld = () => {
    if (!fs.existsSync(gatePath)) return;
    watchingGate = false;
    while (heldFrames.length) write(heldFrames.shift());
  };
  process.stdout.write = (chunk, ...rest) => {
    const frame = JSON.parse(String(chunk));
    const p = frame.params;
    if (${holdBeforeConsumed} && (frame.method === 'item/started' || frame.method === 'item/completed') && !fs.existsSync(gatePath)) {
      heldFrames.push(JSON.stringify(frame) + '\\n');
      if (!watchingGate) {
        watchingGate = true;
        const w = fs.watch(process.cwd(), { persistent: false }, () => { if (fs.existsSync(gatePath)) { w.close(); flushHeld(); } });
        flushHeld();
      }
      return true;
    }
    if (${finalAnswer} && frame.method === 'item/completed' && p.item.type === 'agentMessage') last.set(p.turnId, p.item);
    if (frame.method === 'turn/completed') {
      fs.appendFileSync(path.join(process.cwd(), 'vendor-completions'),
        JSON.stringify({ pid: process.pid, thread: p.threadId, turnId: p.turnId, status: p.turn.status }) + '\\n');
      const item = last.get(p.turnId);
      last.delete(p.turnId);
      if (item && !p.turn.items.some(i => i.phase === 'final_answer')) p.turn = { ...p.turn, items: [...p.turn.items, { ...item, phase: 'final_answer' }] };
    }
    return write(JSON.stringify(frame) + '\\n', ...rest);
  };
}
`;

export async function startSliceSupervisor(options: SliceHarnessOptions = {}) {
  const supervisorMod = (name: string) => import(join(repo, 'apps/supervisor/target/src', name + '.js'));
  const [
    { hostDispatch, dispatchControls },
    { hostTrees },
    { hostSessions },
    { launchMessages, reportMessages },
    { hostReconnect },
  ] = await Promise.all(['host-dispatch', 'host-trees', 'host-session', 'host-messages', 'host-reconnect'].map(supervisorMod));

  const platform = mailboxPlatform();
  const home = mkdtempSync(join(tmpdir(), `rd-g16-${options.tag ?? 'slice'}-`));
  let disposed = false;
  let disposeRef: (() => Promise<void>) | undefined;
  onTestFinished(() => disposed ? undefined : disposeRef?.());
  const instance = { deviceId: 'local', instanceId: `g16-${options.tag ?? 's'}-${randomUUID().slice(0, 8)}` };
  const root = platform.layout.instanceRoot(home, instance.instanceId);
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  let launchSeq = 0;
  let currentLaunch = 'engine-1';
  let currentRegistration = { ...instance, engineLaunchId: currentLaunch };
  const env: NodeJS.ProcessEnv = {
    ...hostSystemEnvironment(),
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmpdir(),
    RAWDESK_INSTANCE_ROOT: root,
  };
  const key = randomUUID();
  const bin = join(root, 'bin');
  const configDir = join(root, 'account');
  const officeDir = join(home, 'office');
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const zeroPresets = '';

  const hosts = new Map<string, {
    tree: { launchId: string; treeId: string; treeGeneration: number };
    seat: { role: RoleAddress; occupancyGeneration: number };
    child: { pid?: number; connected?: boolean; kill?(signal: NodeJS.Signals): unknown };
    vendor?: { release?(): Promise<void> };
    start?: Promise<unknown>;
    closing?: boolean;
    environment: NodeJS.ProcessEnv;
    open?: {
      tree: { launchId: string; treeId: string; treeGeneration: number };
      permit: {
        binding: {
          scope: 'world' | 'node';
          worldId: string;
          scopeId?: string;
          execution: { deviceId: string; instanceId: string };
          round: { role: RoleAddress; sessionId: string; occupancyGeneration: number };
        };
      };
    };
  }>();
  const spawnedPids = new Set<number>();
  let revision = 0;
  const listeners = new Set<() => void>();
  const bump = () => {
    revision++;
    for (const notify of [...listeners]) notify();
  };
  let engineError: Error | undefined;
  const worldAborts = new Set<AbortController>();
  const watchedWorlds = new Set<string>();
  mkdirSync(officeDir, { recursive: true });
  const officeFileWatchers = new Map<string, ReturnType<typeof watch>>();
  const watchOfficeFiles = () => {
    for (const name of ['vendor-inputs', 'vendor-completions']) {
      const file = join(officeDir, name);
      if (!officeFileWatchers.has(name) && existsSync(file)) {
        officeFileWatchers.set(name, watch(file, { persistent: false }, bump));
      }
    }
  };
  const officeWatcher = watch(officeDir, { persistent: false }, () => { watchOfficeFiles(); bump(); });
  let worldsDirWatcher: ReturnType<typeof watch> | undefined;
  const watchWorldsDir = () => {
    const dir = join(root, 'worlds');
    if (worldsDirWatcher || !existsSync(dir)) return;
    worldsDirWatcher = watch(dir, { persistent: false }, bump);
  };
  const sockets = new Set<Socket>();
  const holderErrors: string[] = [];
  const failures: unknown[] = [];
  let releaseSeatTreeFn: ((arg: { tree: { launchId: string }; role: RoleAddress; occupancyGeneration?: number }) => Promise<void>) | undefined;
  let engine: ReturnType<typeof fork> | undefined;
  let engineExited: Promise<unknown> | undefined;
  let discovery: Awaited<ReturnType<typeof listenLocal>> | undefined;
  const dispatches: ReturnType<typeof createServer>[] = [];
  let socketRoot: string | undefined;
  let tearingDown = false;
  const writers = new Map<string, {
    world: { deviceId: string; instanceId: string; worldId: string };
    engineLaunchId: string;
    writerEpoch: number;
    build: { buildId: string; artifactDigest: string };
  }>();
  mkdirSync(bin, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(officeDir, { recursive: true });
  mkdirSync(join(root, 'apps/supervisor/config'), { recursive: true });
  copyFileSync(join(repo, 'apps/supervisor/config/agent-profiles.json'), join(root, 'apps/supervisor/config/agent-profiles.json'));

  const socketPath = socketRoot = socketDirectory(endpoint);
  const fixtureDir = join(repo, 'apps/supervisor/test/support');
  installApprovalPrograms(repo, bin);
  // The supervisor starts driver-host and the vendor with a whitelisted environment (hostSystemEnvironment),
  // so vendor switches must live inside the generated vendor script itself, on both platform branches.
  const vendorScriptText = (options.vendorEnv ? 'Object.assign(process.env, ' + JSON.stringify(options.vendorEnv) + ');\n' : '') +
    codexStdoutShim(options.finalAnswerOnMail === true, options.holdBeforeConsumed === true) +
    readFileSync(join(fixtureDir, 'wire-vendor.cjs'), 'utf8');
  if (process.platform === 'win32') {
    writeFileSync(join(bin, platform.script), vendorScriptText);
  } else {
    writeFileSync(join(bin, platform.executable), '#!' + process.execPath + '\n' + vendorScriptText, { mode: 0o700 });
  }
  const vendorExecutable = join(bin, platform.executable);
  writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(join(repo, 'apps/driver-host/target/src/main.js')).href) + ');');
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key }));
  writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...workspace, localPath: officeDir }]));
  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    accounts: {
      fixture: {
        driverId: 'codex', executable: vendorExecutable, configDir, driverVersion: 'fixture',
        model: 'fixture-model', currency: 'USD', estimatedMicros: options.estimatedMicros ?? 0, estimateSource: 'test', windows: [],
        ...(options.contextCapacity && { contextCapacity: options.contextCapacity }),
      },
    },
    localAgents: [
      {
        name: 'Codex', driverId: 'codex', executable: vendorExecutable, configDir, driverVersion: 'fixture',
        model: 'fixture-model', currency: 'USD', estimatedMicros: options.estimatedMicros ?? 0, estimateSource: 'test', windows: [],
        state: 'available',
        ...(options.contextCapacity && { contextCapacity: options.contextCapacity }),
        registration: { driverId: 'codex', execution: instance, configRef: 'fixture', authMode: 'subscription' },
      },
    ],
  }));

  const writerCall = async (
    writer: { world: { deviceId: string; instanceId: string; worldId: string }; engineLaunchId: string; writerEpoch: number; build: { buildId: string; artifactDigest: string } },
    action: string,
    value?: unknown,
    signal?: AbortSignal,
  ) => {
    const reply = await engineAt(endpoint, writer.engineLaunchId).command({
      method: 'runtime.writerControl',
      protocolMajor: 1,
      commandId: randomUUID(),
      target: writer.world,
      params: { key, writer, action, value },
    }, signal);
    if ('error' in reply) throw { error: reply.error };
    return reply.result;
  };
  const supervisor = { endpointFor: () => currentRegistration, children: new Map<string, ReturnType<typeof fork>>() };
  const onError = (error: unknown) => { if (!tearingDown) holderErrors.push(String(error)); };
  const gitTools = await resolveGitTools();
  const worktrees = createWorktreeHolder(root, instance, gitTools, resolveWorkspace);
  const services = {
    instanceRoot: root, versionRoot: root, local: instance, sockets: socketPath, hosts, worktrees,
    writers, transfers: new Map(), stopping: () => tearingDown, supervisor, resolvingSeats: new Set(),
    development: undefined, onError, retire() {}, writerCall,
    tools: { forgetHost() {}, adopt() {}, closeToolReports() {} },
  };
  const { releaseSeatTree, treeControl, holder, treePositions } = hostTrees(services);
  releaseSeatTreeFn = releaseSeatTree as typeof releaseSeatTreeFn;
  const rawMessages = {
    ...launchMessages(services),
    ...reportMessages({ ...services, closeToolReports: services.tools.closeToolReports }),
  };
  const messages = new Map(Object.entries(Object.fromEntries(Object.entries(rawMessages).map(([k, fn]) => [
    k,
    async (session: unknown, message: unknown) => {
      try { return await (fn as (s: unknown, m: unknown) => Promise<unknown>)(session, message); }
      finally { bump(); }
    },
  ]))));
  const serveHost = hostSessions({ ...services, releaseSeatTree, messages });
  const reconnect = hostReconnect({
    instanceRoot: root, versionRoot: root, local: instance, sockets: socketPath,
    writers, hosts, writerCall, treePositions, stopping: () => tearingDown, serveHost,
  });
  const hostPids = new Set<number>();
  const serve = hostDispatch({
    ...services, key, releaseSeatTree, serveHost,
    recordHost: async (pid: number) => {
      spawnedPids.add(pid);
      hostPids.add(pid);
      await recordFixtureProcess(root, pid);
      return async () => {};
    },
    handlers: new Map(Object.entries({ ...dispatchControls(services), treeControl, holder })),
  });
  async function listenDispatch(launchName: string) {
    const srv = createServer(socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      void serve(socket, root, launchName).catch((error: unknown) => { onError(error); socket.destroy(); });
    });
    srv.listen(localIpcPath(socketPath, 'dispatch-' + launchName + '.sock'));
    await once(srv, 'listening');
    dispatches.push(srv);
  }
  discovery = await listenLocal(endpoint, 'supervisor', async function* (frame) {
    if (frame.kind === 'discover') yield currentRegistration;
  });

  function discoverSavedWorlds() {
    const previous: { world: { deviceId: string; instanceId: string; worldId: string }; writerEpoch: number; build: { buildId: string; artifactDigest: string }; engineLaunchId: string }[] = [];
    const initial: { deviceId: string; instanceId: string; worldId: string }[] = [];
    const worldsDir = join(root, 'worlds');
    if (!existsSync(worldsDir)) return { previous, initial };
    for (const entry of readdirSync(worldsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('world-')) continue;
      const worldId = decodeURIComponent(entry.name.slice('world-'.length));
      const dbPath = platform.layout.worldDatabase(root, worldId);
      if (!existsSync(dbPath)) continue;
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.writer' AND id='current'").get();
        if (row) previous.push(JSON.parse(String(row.value_json)));
        else initial.push({ ...instance, worldId });
      } finally {
        db.close();
      }
    }
    return { previous, initial };
  }

  async function bootEngine() {
    currentLaunch = 'engine-' + (++launchSeq);
    currentRegistration = { ...instance, engineLaunchId: currentLaunch };
    await listenDispatch(currentLaunch);
    const { previous, initial } = discoverSavedWorlds();
    const build = { buildId: 'test', artifactDigest: '1'.repeat(64) };
    const child = fork(join(repo, 'apps/engine/target/src/main.js'), ['--instance=' + instance.instanceId], {
      cwd: root, env: { ...env, RAWDESK_EXECUTION_LINK: key }, execArgv: [],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    if (child.pid) spawnedPids.add(child.pid);
    supervisor.children.set(currentLaunch, child);
    const exited = once(child, 'exit');
    const ready = Promise.race([once(child, 'message'), exited.then(() => { throw Error('Engine exited before ready'); })]);
    child.send({
      instance, endpoint, launch: currentLaunch, presets: zeroPresets, previous,
      ...(initial.length > 0 && { initial }),
      buildId: instance.instanceId, build,
    });
    await ready;
    child.once('exit', (code, sig) => {
      if (!tearingDown) {
        engineError = Error(`Engine exited unexpectedly (${sig ?? code})`);
        bump();
      }
    });
    writers.clear();
    for (const entry of previous) {
      writers.set(entry.world.worldId, { ...entry, build, engineLaunchId: currentLaunch });
    }
    for (const world of initial) {
      writers.set(world.worldId, { world, writerEpoch: 1, build, engineLaunchId: currentLaunch });
    }
    if (writers.size > 0) {
      await reconnect.reconnectHosts().catch(onError);
      for (const writer of writers.values()) await writerCall(writer, 'run');
    }
    return { child, exited };
  }

  ({ child: engine, exited: engineExited } = await bootEngine());

  const client = () => engineAt(endpoint, currentLaunch);
  const watchWorld = (world: { deviceId: string; instanceId: string; worldId: string }) => {
    if (watchedWorlds.has(world.worldId)) return;
    watchedWorlds.add(world.worldId);
    const ac = new AbortController();
    worldAborts.add(ac);
    const pump = async (method: 'activity.subscribe' | 'inbox.subscribe' | 'system.subscribe', params: object) => {
      while (!tearingDown && !ac.signal.aborted) {
        let iter: AsyncIterator<unknown> | undefined;
        const onAbort = () => { void iter?.return?.(); };
        ac.signal.addEventListener('abort', onAbort, { once: true });
        try {
          const stream = client().subscribe({ protocolMajor: 1, commandId: randomUUID(), method, target: world, params } as any);
          iter = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]();
          for (;;) {
            const step = await iter.next();
            if (step.done || ac.signal.aborted) break;
            bump();
          }
        } catch {
          if (tearingDown || ac.signal.aborted) break;
          await new Promise<void>(resolve => {
            const onBump = () => { listeners.delete(onBump); resolve(); };
            listeners.add(onBump);
            ac.signal.addEventListener('abort', () => { listeners.delete(onBump); resolve(); }, { once: true });
          });
        } finally {
          ac.signal.removeEventListener('abort', onAbort);
        }
      }
    };
    void pump('activity.subscribe', { after: { commitSequence: 0, atCommitEnd: true } });
    void pump('inbox.subscribe', { afterSequence: 0 });
    void pump('system.subscribe', { afterSequence: 0 });
  };

  const until = async <T>(assert: () => T | Promise<T>): Promise<T> => {
    watchWorldsDir();
    watchOfficeFiles();
    let lastError: unknown;
    let pendingUntil = true;
    onTestFailed(() => {
      if (pendingUntil && lastError !== undefined) {
        console.error('slice-harness until failed:', lastError instanceof Error ? lastError.message : String(lastError));
      }
    });
    for (;;) {
      const seenRev = revision;
      if (tearingDown) {
        throw Error(`Slice supervisor stopped while waiting: ${lastError instanceof Error ? lastError.message : String(lastError)}`, { cause: lastError });
      }
      try {
        const result = await assert();
        pendingUntil = false;
        return result;
      } catch (err) {
        if (!tearingDown || lastError === undefined) lastError = err;
      }
      if (engineError) {
        throw Error(`${engineError.message}: ${lastError instanceof Error ? lastError.message : String(lastError)}`, { cause: lastError });
      }
      if (tearingDown) {
        throw Error(`Slice supervisor stopped while waiting: ${lastError instanceof Error ? lastError.message : String(lastError)}`, { cause: lastError });
      }
      if (revision !== seenRev) continue;
      await new Promise<void>(resolve => {
        const onBump = () => { listeners.delete(onBump); resolve(); };
        listeners.add(onBump);
      });
    }
  };

  async function cli<T = unknown>(
    args: string[],
    target?: TargetAddress,
    params?: object,
    extra?: { token?: string; role?: RoleAddress; commandId?: string; expectedVersion?: number },
  ): Promise<T> {
    const cliEnv: NodeJS.ProcessEnv = { ...env };
    if (extra?.token) cliEnv.RAWDESK_SESSION_TOKEN = extra.token;
    if (extra?.role) cliEnv.RAWDESK_ROLE = JSON.stringify(extra.role);
    const { stdout } = await run(process.execPath, [
      join(repo, 'apps/cli/target/src/main.js'), ...args,
      '--instance', instance.instanceId,
      ...(target ? ['--target', JSON.stringify(target)] : []),
      ...(params !== undefined ? ['--params', JSON.stringify(params)] : []),
      ...(extra?.commandId ? ['--command-id', extra.commandId] : []),
      ...(extra?.expectedVersion !== undefined ? ['--expected-version', String(extra.expectedVersion)] : []),
    ], { env: cliEnv, timeout: 10_000 });
    return JSON.parse(stdout) as T;
  }

  async function tryCli(
    args: string[],
    target?: TargetAddress,
    params?: object,
    extra?: { token?: string; role?: RoleAddress; commandId?: string; expectedVersion?: number },
  ) {
    try {
      return { ok: true as const, value: await cli(args, target, params, extra) };
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; code?: number };
      return { ok: false as const, stdout: err.stdout ?? '', stderr: err.stderr ?? '', error };
    }
  }

  const tryCmd = async (method: string, target: TargetAddress, params: Record<string, unknown>, expectedVersion?: number, commandId = randomUUID()) => {
    try {
      return await client().command({
        protocolMajor: 1, commandId, method, target, params,
        ...(expectedVersion !== undefined && { expectedVersion }),
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'error' in error) {
        return { status: 'failed' as const, error: (error as { error: Record<string, unknown> }).error };
      }
      throw new Error(`command ${method} threw: ${JSON.stringify(error)}`, { cause: error });
    }
  };

  const cmd = async <T = unknown>(
    method: string,
    target: TargetAddress,
    params: Record<string, unknown>,
    expectedVersion?: number,
    commandId = randomUUID(),
  ) => {
    const receipt = await tryCmd(method, target, params, expectedVersion, commandId);
    expect(receipt, `${method} ${JSON.stringify(receipt)}`).toMatchObject({ status: expect.stringMatching(/^(applied|received)$/) });
    if (method === 'organization.create' && 'result' in receipt && (receipt.result as { world?: { deviceId: string; instanceId: string; worldId: string } }).world) {
      watchWorld((receipt.result as { world: { deviceId: string; instanceId: string; worldId: string } }).world);
    }
    bump();
    return receipt as { status: 'applied' | 'received'; commandId: string; commitSequence: number; result: T };
  };

  const query = async <T = unknown>(method: string, target: TargetAddress, params: Record<string, unknown>) => {
    try {
      return await client().query({ protocolMajor: 1, commandId: randomUUID(), method, target, params }) as T;
    } catch (error) {
      throw new Error(`query ${method} failed: ${JSON.stringify(error)}`, { cause: error });
    }
  };

  const vendorRounds = () => {
    const file = join(officeDir, 'vendor-inputs');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  };

  // Vendor-side turn ledger: turns a vendor process started (vendor-inputs) minus turns it completed (vendor-completions).
  const vendorCompletions = () => {
    const file = join(officeDir, 'vendor-completions');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { pid: number; thread: string; turnId: string; status: string }) : [];
  };
  const openVendorTurns = (pid: number) =>
    (vendorRounds() as { pid: number }[]).filter(r => r.pid === pid).length - vendorCompletions().filter(c => c.pid === pid).length;

  const openReadDb = (worldId: string) => new DatabaseSync(platform.layout.worldDatabase(root, worldId), { readOnly: true });

  const stopAndRelease = async (signal?: NodeJS.Signals) => {
    tearingDown = true;
    for (const inv of await readInventory(root).catch(() => [])) {
      if (inv.proxy?.pid) spawnedPids.add(inv.proxy.pid);
      if (inv.agent?.pid) spawnedPids.add(inv.agent.pid);
    }
    if (engine && engine.exitCode === null && engine.signalCode === null) engine.kill(signal);
    await engineExited;
    engine = undefined;
    for (const s of sockets) s.destroy();
    sockets.clear();
    for (const h of [...hosts.values()]) {
      if (h.child.pid) spawnedPids.add(h.child.pid);
      await releaseSeatTree({ tree: h.tree, ...h.seat }).catch(() => {});
      try { h.child.kill?.(signal ?? 'SIGTERM'); } catch {}
      if (h.child.pid) {
        try { process.kill(h.child.pid, signal ?? 'SIGKILL'); } catch {}
      }
    }
    for (const pid of hostPids) {
      try { process.kill(pid, signal ?? 'SIGKILL'); } catch {}
    }
    hosts.clear();
  };

  const startAfterStop = async () => {
    tearingDown = false;
    engineError = undefined;
    ({ child: engine, exited: engineExited } = await bootEngine());
    const worlds = [...watchedWorlds];
    watchedWorlds.clear();
    for (const worldId of worlds) watchWorld({ ...instance, worldId });
    bump();
  };

  const restartEngine = async (signal?: NodeJS.Signals) => {
    await stopAndRelease(signal);
    await startAfterStop();
  };

  let disposing: Promise<void> | undefined;
  const dispose = async () => {
    if (disposing) return disposing;
    disposed = true;
    disposing = (async () => {
      tearingDown = true;
      bump();
      officeWatcher.close();
      for (const watcher of officeFileWatchers.values()) watcher.close();
      officeFileWatchers.clear();
      worldsDirWatcher?.close();
      for (const ac of worldAborts) ac.abort();
      worldAborts.clear();
      const cleanup = async (action: () => unknown) => { try { await action(); } catch (e) { failures.push(e); } };
      await cleanup(async () => {
        if (engine?.exitCode === null && engine.signalCode === null) {
          engine.kill('SIGTERM');
          const force = setTimeout(() => { try { engine?.kill('SIGKILL'); } catch {} }, 1500); // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
          force.unref();
          try { await engineExited; } finally { clearTimeout(force); }
        } else {
          await engineExited;
        }
      });
      for (const socket of sockets) await cleanup(() => socket.destroy());
      for (const srv of dispatches) {
        await cleanup(() => srv.listening && new Promise<void>((res, rej) => srv.close(e => e ? rej(e) : res())));
      }
      await cleanup(() => discovery?.close());
      for (const r of vendorRounds() as { pid?: number }[]) {
        if (typeof r.pid === 'number') spawnedPids.add(r.pid);
      }
      await cleanup(async () => {
        for (const inv of await readInventory(root).catch(() => [])) {
          if (inv.proxy?.pid) spawnedPids.add(inv.proxy.pid);
          if (inv.agent?.pid) spawnedPids.add(inv.agent.pid);
        }
        for (const h of [...hosts.values()]) {
          if (h.child.pid) spawnedPids.add(h.child.pid);
          await releaseSeatTreeFn?.({ tree: h.tree, ...h.seat }).catch(() => {});
          try { h.child.kill?.('SIGKILL'); } catch {}
        }
      });
      await cleanup(() => reapFixtureProcesses(root));
      for (const pid of new Set([...spawnedPids, ...hostPids])) {
        await cleanup(() => {
          try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
          }
        });
      }
      await cleanup(() => { if (socketRoot) rmSync(socketRoot, { recursive: true, force: true }); });
      await cleanup(() => rmSync(home, { recursive: true, force: true }));
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'Slice harness failed');
    })();
    return disposing;
  };
  disposeRef = dispose;

  return {
    get launch() { return currentLaunch; },
    platform, repo, home, instance, root, endpoint, env, bin, configDir, officeDir, zeroPresets,
    workspace, hosts, holderErrors, failures, gitTools,
    client, cmd, tryCmd, query, cli, tryCli, until, vendorRounds, vendorCompletions, openVendorTurns, openReadDb, restartEngine, stopAndRelease, startAfterStop, dispose,
    get engine() { return engine; },
    get spawnedPids() { return spawnedPids; },
    recordFailure(error: unknown) { failures.push(error); },
  };
}
