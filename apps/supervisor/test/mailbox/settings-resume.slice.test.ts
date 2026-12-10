import { cachedProgram, proxyName } from '../support/approval-programs.js';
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
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalJson, macOSLayout, type RoleAddress, type WorldAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import { engineAt, localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { companyLikeApplySteps, companyLikeIds } from '../../../../packages/domains/organization/test/fixtures/company-like.js';
import { BUILTIN_RAW_EMPTY_WORLD_PROMPT, BUILTIN_RAW_ROLE_ID } from '../../../../packages/domains/organization/src/world.js';
import { expect, it } from 'vitest';

const checkout = fileURLToPath(new URL('../../../..', import.meta.url));
const vendorProgram = fileURLToPath(new URL('../support/settings-resume-vendor.cjs', import.meta.url));
const { claudeDriverVersion } = createRequire(join(checkout, 'apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk');
const macTest = process.platform === 'darwin' ? it : it.skip;

type LaunchRecord = { driver: 'claude' | 'codex' | 'agy'; pid: number; ppid: number; cwd: string; argv: string[] };
type FrameRecord = { driver: 'claude' | 'codex' | 'agy'; pid: number; kind: string; [key: string]: unknown };

function argValue(argv: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === flag) return argv[i + 1];
    if (a.startsWith(flag + '=')) return a.slice(flag.length + 1);
  }
  return undefined;
}

function readNdjson<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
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

async function withRealStack(fn: (ctx: {
  root: string;
  local: { deviceId: string; instanceId: string };
  world: WorldAddress;
  office: WorkspaceRef;
  repo: WorkspaceRef;
  officeDir: string;
  repoDir: string;
  cfgDirs: Record<'claude' | 'claude-alt' | 'codex' | 'agy', string>;
  accounts: Record<'claude' | 'claude-alt' | 'codex' | 'agy', string>;
  db: DatabaseSync;
  client: ReturnType<typeof engineAt>;
  hosts: Map<string, Host>;
  cmd(method: string, target: any, params: object, expectedVersion?: number): Promise<any>;
  query(method: string, target: any, params: object): Promise<any>;
  waitUntil<T>(label: string, check: () => T | Promise<T>): Promise<T>;
  releaseHostForRole(roleId: string): Promise<void>;
  setExecutionModel(model: string): Promise<void>;
  launches(slot: 'claude' | 'claude-alt' | 'codex' | 'agy'): LaunchRecord[];
  frames(slot: 'claude' | 'claude-alt' | 'codex' | 'agy'): FrameRecord[];
}) => Promise<void>) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-sr-')));
  const root = macOSLayout.instanceRoot(home, 'sr-' + randomUUID().slice(0, 8));
  mkdirSync(root, { recursive: true });
  const sockets = socketDirectory({ instanceId: basename(root), instanceRoot: root });
  const local = { deviceId: 'local', instanceId: basename(root) };
  const endpoint = { instanceId: local.instanceId, instanceRoot: root };
  const launch = 'engine';
  const key = randomUUID();
  const bin = join(root, 'bin');
  const officeDir = join(home, 'ws-office');
  const repoDir = join(home, 'ws-repo');
  const cfgDirs = {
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

  const buildAccountsDoc = (model: string) => ({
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
  });
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: buildAccountsDoc('fixture-model') }));

  const hosts = new Map<string, Host>();
  const connections = new Set<Socket>();
  const trees = new Map<ChildProcess, Promise<void>>();
  const hub = createSignalHub();
  const resolvingSeats = new Set();
  const errors: string[] = [];
  let closing = false;
  let releaseTreeFn!: (args: any) => Promise<void>;

  const recordHost = async (pid: number) => {
    await recordFixtureProcess(root, pid);
    hub.bump();
    return async () => { hub.bump(); };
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
  const registration = { ...local, engineLaunchId: launch };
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
    spawnTree: ((command: string, args: string[], opts: any) => {
      const child = fork(command, args, opts);
      trees.set(child, once(child, 'exit').then(() => {}));
      return child;
    }) as never,
  } as any);
  const server = createServer(socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    void serve(socket, root, launch).catch(err => { errors.push(String(err)); socket.destroy(); });
  });
  let engine: ReturnType<typeof fork> | undefined;
  let db: DatabaseSync | undefined;
  let streamAbort: AbortController | undefined;

  try {
    server.listen(localIpcPath(sockets, 'dispatch-' + launch + '.sock'));
    await once(server, 'listening');

    engine = fork(engineEntry, ['--instance=' + local.instanceId], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: home, RAWDESK_EXECUTION_LINK: key },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const abort = new AbortController();
    const ready = Promise.race([
      once(engine, 'message', { signal: abort.signal }),
      once(engine, 'exit', { signal: abort.signal }).then(([c, sig]) => { throw Error('Engine exited early: ' + (sig ?? c)); }),
    ]);
    try {
      engine.send({
        instance: local, endpoint, launch, presets: '', previous: [], initial: [],
        buildId: basename(root), build: { buildId: 'test', artifactDigest: '1'.repeat(64) },
      });
      await ready;
    } finally { abort.abort(); }

    const client = engineAt(endpoint, launch);
    const cmd = async (method: string, target: any, params: object, version?: number) => {
      try {
        const res = await client.command({
          protocolMajor: 1, commandId: randomUUID(), method, target, params,
          ...(version !== undefined && { expectedVersion: version }),
        } as any);
        return res;
      } finally { hub.bump(); }
    };
    const query = (method: string, target: any, params: object) =>
      client.query({ protocolMajor: 1, commandId: randomUUID(), method, target, params } as any);

    const created = await cmd('organization.create', local, { workspace: office });
    expect(created).toMatchObject({ status: 'applied' });
    const world: WorldAddress = created.result.world;
    const worldDbPath = macOSLayout.worldDatabase(root, world.worldId);
    db = new DatabaseSync(worldDbPath, { readOnly: true });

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
          iter = (client.subscribe({ protocolMajor: 1, commandId: randomUUID(), method: m, target: world, params: p } as any) as AsyncIterable<unknown>)[Symbol.asyncIterator]();
          for (;;) {
            const step = await iter.next();
            if (step.done || ac.signal.aborted) break;
            hub.bump();
          }
        } catch {} finally { ac.signal.removeEventListener('abort', stop); }
      })();
    }

    const accounts = {
      claude: (await cmd('occupancy.registerAccount', world, { execution: local, driverId: 'claude', authMode: 'subscription', configRef: 'claude' })).result.accountRef as string,
      'claude-alt': (await cmd('occupancy.registerAccount', world, { execution: local, driverId: 'claude', authMode: 'subscription', configRef: 'claude-alt' })).result.accountRef as string,
      codex: (await cmd('occupancy.registerAccount', world, { execution: local, driverId: 'codex', authMode: 'subscription', configRef: 'codex' })).result.accountRef as string,
      agy: (await cmd('occupancy.registerAccount', world, { execution: local, driverId: 'agy', authMode: 'subscription', configRef: 'agy' })).result.accountRef as string,
    };

    const watchDirs = [dirname(worldDbPath), ...Object.values(cfgDirs)];
    const waitUntil = <T>(label: string, check: () => T | Promise<T>) =>
      waitForCondition(hub, watchDirs, () => engine, label, check);

    const releaseHostForRole = async (roleId: string) => {
      const matched = [...hosts.values()].filter(h => h.seat.role.roleId === roleId);
      for (const h of matched) await treeRelease({ ...h.seat, tree: h.tree });
    };

    let spareCreated = false;
    const setExecutionModel = async (model: string) => {
      writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: buildAccountsDoc(model) }));
      if (!spareCreated) {
        spareCreated = true;
        await cmd('organization.create', world, {
          kind: 'role', id: 'spare-config-refresh', displayName: 'RefreshHelper',
          executionScope: { scope: 'world', worldId: world.worldId },
        }, 0);
      }
      const spareRole: RoleAddress = { ...world, roleId: 'spare-config-refresh' };
      const bindRow = db!.prepare("SELECT version FROM current_rows WHERE domain='occupancy.agentBinding' AND id=?")
        .get(JSON.stringify([spareRole.roleId, 'world', null])) as { version?: number } | undefined;
      // Calling occupancy.selectAgent immediately triggers refreshExecutionConfig in the world writer thread.
      expect(await cmd('occupancy.selectAgent', spareRole, {
        agent: { execution: local, driverId: 'claude' },
        loginRef: accounts.claude,
        scope: { scope: 'world', worldId: world.worldId },
        occupancyGeneration: 0,
      }, bindRow?.version ?? 0)).toMatchObject({ status: 'applied' });
    };

    await fn({
      root, local, world, office, repo, officeDir, repoDir, cfgDirs, accounts, db, client, hosts, cmd, query, waitUntil,
      releaseHostForRole, setExecutionModel,
      launches: slot => readNdjson<LaunchRecord>(join(cfgDirs[slot], 'launches.ndjson'))
        .filter(l => l.driver !== 'claude' || argValue(l.argv, '--session-id') !== undefined || argValue(l.argv, '--resume') !== undefined),
      frames: slot => readNdjson<FrameRecord>(join(cfgDirs[slot], 'frames.ndjson')),
    });
    expect(errors).toEqual([]);
  } finally {
    streamAbort?.abort();
    closing = true;
    if (engine && engine.exitCode === null && engine.signalCode === null) {
      const done = once(engine, 'exit');
      const force = setTimeout(() => engine?.kill('SIGKILL'), 3_000); // test-rules: allow 收尾兜底：给子进程留优雅退出宽限再强杀，不判测试成败
      force.unref();
      try { engine.kill(); await done; } finally { clearTimeout(force); }
    }
    await Promise.allSettled([...hosts.values()].map(h => h.start));
    for (const h of hosts.values()) { h.closing = true; h.child.kill?.('SIGTERM'); }
    for (const s of connections) s.destroy();
    for (const child of trees.keys()) {
      if (child.pid && child.exitCode === null && child.signalCode === null) await witnessFixtureFamily(root, child.pid);
    }
    await reapFixtureProcesses(root);
    await Promise.all([...trees].map(async ([child, exited]) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return exited;
      child.kill();
      const force = setTimeout(() => child.kill('SIGKILL'), 1_500); // test-rules: allow 收尾兜底：给子进程组留优雅退出宽限再强杀，不判测试成败
      force.unref();
      try { await exited; } finally { clearTimeout(force); }
    }));
    server.close();
    db?.close();
    rmSync(sockets, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

macTest('keeps RAW session, promptDigest, empty-world prompt, CLI flags, and per-round billing stable across org and node creation', async () => {
  await withRealStack(async f => {
    const raw: RoleAddress = { ...f.world, roleId: BUILTIN_RAW_ROLE_ID };
    const worldScope = { scope: 'world' as const, worldId: f.world.worldId };
    expect(await f.cmd('occupancy.selectAgent', raw, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts.claude, scope: worldScope, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const sendMail = async (id: string) => {
      expect(await f.cmd('conversation.send', f.world, {
        ...worldScope, workspace: f.office, recipients: [raw], mentions: [raw],
        messageId: id, conversationId: 'owner/raw', body: id,
      })).toMatchObject({ status: 'received' });
    };
    const readRawRounds = async () => ((await f.query('conversation.readRounds', raw, {})) as { rounds: any[] }).rounds;
    const readCurrentInput = (attemptId: string) => {
      const row = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.submittedSettings' AND id=?").get(attemptId) as { value_json: string } | undefined;
      return row && JSON.parse(row.value_json);
    };

    // Round 1: empty world (no organization yet).
    await sendMail('raw-empty-r1');
    const r1 = await f.waitUntil('RAW empty-world round 1 terminal', async () => {
      const rounds = await readRawRounds();
      expect(rounds).toHaveLength(1);
      expect(rounds[0].terminalSourceId).toBeTruthy();
      return rounds[0];
    });
    const sid1 = r1.round.sessionId;
    const vr1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r1.round.attemptId) as { value_json: string }).value_json));
    const sub1 = readCurrentInput(r1.round.attemptId);
    expect(sub1.promptDigest).toBeTruthy();
    const launch1 = f.launches('claude')[0]!;
    expect(argValue(launch1.argv, '--session-id')).toBe(vr1.vendorSessionId);
    expect(argValue(launch1.argv, '--system-prompt-snapshot')).toBe('off');
    const init1 = f.frames('claude').find(m => m.kind === 'initialize' && m.pid === launch1.pid)!;
    expect(String(init1.appendSystemPrompt)).toContain(BUILTIN_RAW_EMPTY_WORLD_PROMPT);

    // Apply org with a relation pointing to RAW, then run Round 2.
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'raw-org-1', steps: companyLikeApplySteps({ includeRawLink: true }),
    })).toMatchObject({ status: 'applied' });

    await sendMail('raw-with-org-r2');
    const r2 = await f.waitUntil('RAW round 2 terminal after org apply', async () => {
      const rounds = await readRawRounds();
      expect(rounds).toHaveLength(2);
      const second = rounds.find(r => r.round.attemptId !== r1.round.attemptId)!;
      expect(second.terminalSourceId).toBeTruthy();
      return second;
    });
    expect(r2.round.sessionId).toBe(sid1);
    expect(f.launches('claude')).toHaveLength(1);
    expect(readCurrentInput(r2.round.attemptId).promptDigest).toBe(sub1.promptDigest);

    // Add a second business org + Leader relation to RAW, release old tree to simulate restart, then run Round 3.
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'raw-org-2',
      steps: [
        { op: 'org', key: 'biz-org', displayName: 'SecondBiz' },
        { op: 'node', key: 'biz-node', org: { key: 'biz-org' }, displayName: 'BizNode', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'biz-node' } },
        { op: 'role', key: 'biz-lead', org: { key: 'biz-org' }, displayName: 'BizLead', executionScope: { key: 'biz-node' }, responsibility: 'Handle new business.', prompt: 'Handle new business prompt.' },
        { op: 'link', org: { key: 'biz-org' }, kind: 'link', from: { id: 'raw' }, to: { key: 'biz-lead' }, responsibility: 'SecondOrgRawRelationShouldNotAppear' },
      ],
    })).toMatchObject({ status: 'applied' });

    await f.releaseHostForRole(BUILTIN_RAW_ROLE_ID);
    expect(isAlive(launch1.pid)).toBe(false);

    await sendMail('raw-after-restart-r3');
    const r3 = await f.waitUntil('RAW round 3 resumed after restart', async () => {
      const rounds = await readRawRounds();
      expect(rounds).toHaveLength(3);
      const third = rounds.find(r => r.round.attemptId !== r1.round.attemptId && r.round.attemptId !== r2.round.attemptId)!;
      expect(third.terminalSourceId).toBeTruthy();
      return third;
    });
    expect(r3.round.sessionId).toBe(sid1);
    const vr3 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r3.round.attemptId) as { value_json: string }).value_json));
    expect(vr3.vendorSessionId).toBe(vr1.vendorSessionId);
    expect(vr3.vendorConnectionGeneration).toBe(2);
    expect(readCurrentInput(r3.round.attemptId).promptDigest).toBe(sub1.promptDigest);

    const launch2 = f.launches('claude')[1]!;
    expect(launch2.pid).not.toBe(launch1.pid);
    expect(argValue(launch2.argv, '--resume')).toBe(vr1.vendorSessionId);
    expect(argValue(launch2.argv, '--session-id')).toBeUndefined();
    expect(argValue(launch2.argv, '--system-prompt-snapshot')).toBe('off');
    const init2 = f.frames('claude').find(m => m.kind === 'initialize' && m.pid === launch2.pid)!;
    const append3 = String(init2.appendSystemPrompt ?? '');
    expect(append3).toContain(BUILTIN_RAW_EMPTY_WORLD_PROMPT);
    expect(append3).not.toContain('世界统筹协作衔接');
    expect(append3).not.toContain('SecondOrgRawRelationShouldNotAppear');

    const usage3 = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage' AND value_json->>'$.reading.consumptionId'=?").get('round/' + r3.round.attemptId) as { value_json: string } | undefined;
    expect(usage3 && JSON.parse(usage3.value_json)).toMatchObject({ reading: { tokens: { input: 11, output: 5 } } });
  });
}, 40_000);

macTest('restarts at round boundary and resumes the original vendor session with updated settings across Claude, Codex, and agy', async () => {
  await withRealStack(async f => {
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'multi-driver-org', steps: companyLikeApplySteps({ rules: '初始单元规则' }),
    })).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(f.world.worldId, 'multi-driver-org');
    const nodeScope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };
    const coord: RoleAddress = { ...f.world, roleId: ids.coordinatorId };
    const lead: RoleAddress = { ...f.world, roleId: ids.leadId };
    const execRole: RoleAddress = { ...f.world, roleId: ids.executorId };

    // Install a real skill package so role settings revisions include skills too.
    const skillDir = join(f.officeDir, 'skill-pkg');
    mkdirSync(skillDir, { recursive: true });
    const skillBody = '# 演示技能\n按新版步骤核验。';
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const manifestBase = {
      format: 1, packageId: 'skill-demo', version: '1.0.0', name: '演示技能', purpose: '核验设置延续',
      files: [{ path: 'SKILL.md', digest: sha(skillBody), executable: false }],
    };
    writeFileSync(join(skillDir, 'SKILL.md'), skillBody);
    writeFileSync(join(skillDir, 'manifest.json'), JSON.stringify({ ...manifestBase, digest: sha(canonicalJson(manifestBase)) }));
    expect(await f.cmd('extensions.installSkill', f.world, {
      source: { ...f.office, relativePath: 'skill-pkg' }, roleIds: [],
    })).toMatchObject({ status: 'applied' });

    // Create a warm-up role so agy reports its available permissionModes into agent-models.json before executor selects permissionMode='plan'.
    expect(await f.cmd('organization.create', f.world, {
      kind: 'role', id: 'agy-probe', displayName: 'AgyProbe', executionScope: nodeScope,
    }, 0)).toMatchObject({ status: 'applied' });
    const probeRole: RoleAddress = { ...f.world, roleId: 'agy-probe' };
    expect(await f.cmd('occupancy.selectAgent', probeRole, {
      agent: { execution: f.local, driverId: 'agy' }, loginRef: f.accounts.agy, scope: nodeScope, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });
    expect(await f.cmd('conversation.send', f.world, {
      ...nodeScope, workspace: f.office, recipients: [probeRole], mentions: [probeRole],
      messageId: 'probe-1', conversationId: 'owner/agy-probe', body: 'probe-1',
    })).toMatchObject({ status: 'received' });
    await f.waitUntil('agy probe observes modes', async () => {
      const rounds = ((await f.query('conversation.readRounds', probeRole, {})) as { rounds: any[] }).rounds;
      expect(rounds[0]?.terminalSourceId).toBeTruthy();
      expect(existsSync(join(f.root, 'agent-models.json'))).toBe(true);
    });
    await f.releaseHostForRole(probeRole.roleId);

    // Select Claude (coordinator), Codex (lead), agy (executor).
    expect(await f.cmd('occupancy.selectAgent', coord, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts.claude, scope: nodeScope,
      reasoningEffort: 'medium', permissionMode: 'default', occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });
    expect(await f.cmd('occupancy.selectAgent', lead, {
      agent: { execution: f.local, driverId: 'codex' }, loginRef: f.accounts.codex, scope: nodeScope,
      reasoningEffort: 'medium', permissionMode: 'auto', occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });
    expect(await f.cmd('occupancy.selectAgent', execRole, {
      agent: { execution: f.local, driverId: 'agy' }, loginRef: f.accounts.agy, scope: nodeScope,
      permissionMode: 'plan', occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const sendTo = async (who: RoleAddress, id: string) => {
      expect(await f.cmd('conversation.send', f.world, {
        ...nodeScope, workspace: f.office, recipients: [who], mentions: [who],
        messageId: id, conversationId: 'owner/' + who.roleId, body: id,
      })).toMatchObject({ status: 'received' });
    };
    const readRounds = async (who: RoleAddress) => ((await f.query('conversation.readRounds', who, {})) as { rounds: any[] }).rounds;
    const objVersion = (domain: string, id: string) =>
      Number((f.db.prepare('SELECT version FROM current_rows WHERE domain=? AND id=?').get(domain, id) as { version: number }).version);

    // Pause Codex mid-round so we can verify settings changes do NOT disrupt an active turn.
    writeFileSync(join(f.cfgDirs.codex, 'hold-turn'), '');
    await Promise.all([sendTo(coord, 'c-r1'), sendTo(lead, 'l-r1'), sendTo(execRole, 'e-r1')]);

    const cR1 = await f.waitUntil('Claude round 1 terminal', async () => {
      const r = await readRounds(coord); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const eR1 = await f.waitUntil('agy round 1 terminal', async () => {
      const r = await readRounds(execRole); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    await f.waitUntil('Codex in-turn gate active', () => { expect(existsSync(join(f.cfgDirs.codex, 'in-turn'))).toBe(true); });

    // Revise lead's settings & node rules & model WHILE Codex lead is genuinely inRound.
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: lead.roleId },
      settings: {
        prompt: '新版统筹提示词', soul: '新版统筹人设',
        configurations: [{ name: 'deep', roleDescription: '深度统筹模式' }], selectedConfiguration: 'deep',
        skills: [{ packageId: 'skill-demo', version: '1.0.0' }],
      },
    }, objVersion('organization.role', lead.roleId))).toMatchObject({ status: 'applied' });
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'node', id: ids.nodeId }, settings: { rules: '新版单元规则' },
    }, objVersion('organization.node', ids.nodeId))).toMatchObject({ status: 'applied' });
    expect(await f.cmd('organization.update', f.world, {
      subject: { kind: 'role', id: lead.roleId }, changes: { responsibility: '新版统筹职责' },
    }, objVersion('organization.role', lead.roleId))).toMatchObject({ status: 'applied' });

    // Also update execution.json default model and refresh via spare helper before releasing Codex turn.
    await f.setExecutionModel('fixture-model-v2');
    rmSync(join(f.cfgDirs.codex, 'hold-turn'));

    const lR1 = await f.waitUntil('Codex round 1 terminal after mid-round edit', async () => {
      const r = await readRounds(lead); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    // Round 1 of Codex kept the original model and initial rules despite mid-round edits.
    const codexLaunch1 = f.frames('codex').find(m => m.kind === 'thread/start')!;
    expect((codexLaunch1.params as any).model).toBe('fixture-model');
    expect((codexLaunch1.params as any).baseInstructions).toContain('初始单元规则');
    expect((codexLaunch1.params as any).baseInstructions).not.toContain('新版统筹提示词');

    // Now revise settings & responsibility on Claude (coordinator) and agy (executor).
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: coord.roleId },
      settings: {
        prompt: '新版协调提示词', soul: '新版协调人设',
        configurations: [{ name: 'deep', roleDescription: '深度协调模式' }], selectedConfiguration: 'deep',
        skills: [{ packageId: 'skill-demo', version: '1.0.0' }],
      },
    }, objVersion('organization.role', coord.roleId))).toMatchObject({ status: 'applied' });
    expect(await f.cmd('organization.update', f.world, {
      subject: { kind: 'role', id: coord.roleId }, changes: { responsibility: '新版协调职责' },
    }, objVersion('organization.role', coord.roleId))).toMatchObject({ status: 'applied' });

    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: execRole.roleId },
      settings: {
        prompt: '新版执行提示词', soul: '新版执行人设',
        configurations: [{ name: 'deep', roleDescription: '深度执行模式' }], selectedConfiguration: 'deep',
        skills: [{ packageId: 'skill-demo', version: '1.0.0' }],
      },
    }, objVersion('organization.role', execRole.roleId))).toMatchObject({ status: 'applied' });
    expect(await f.cmd('organization.update', f.world, {
      subject: { kind: 'role', id: execRole.roleId }, changes: { responsibility: '新版执行职责' },
    }, objVersion('organization.role', execRole.roleId))).toMatchObject({ status: 'applied' });

    // Send Round 2 to all three roles -> boundary restart + resume original vendor session with new settings!
    await Promise.all([sendTo(coord, 'c-r2'), sendTo(lead, 'l-r2'), sendTo(execRole, 'e-r2')]);

    const [cR2, lR2, eR2] = await f.waitUntil('all three drivers complete Round 2', async () => {
      const cr = await readRounds(coord), lr = await readRounds(lead), er = await readRounds(execRole);
      const c2 = cr.find(r => r.round.attemptId !== cR1.round.attemptId);
      const l2 = lr.find(r => r.round.attemptId !== lR1.round.attemptId);
      const e2 = er.find(r => r.round.attemptId !== eR1.round.attemptId);
      expect(c2?.terminalSourceId).toBeTruthy();
      expect(l2?.terminalSourceId).toBeTruthy();
      expect(e2?.terminalSourceId).toBeTruthy();
      return [c2!, l2!, e2!] as const;
    });

    // 1. Session IDs stayed identical across Round 1 and Round 2 for all 3 drivers.
    expect(cR2.round.sessionId).toBe(cR1.round.sessionId);
    expect(lR2.round.sessionId).toBe(lR1.round.sessionId);
    expect(eR2.round.sessionId).toBe(eR1.round.sessionId);

    const vendorRound = (attemptId: string) =>
      JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(attemptId) as { value_json: string }).value_json));
    const claudeVr1 = vendorRound(cR1.round.attemptId), claudeVr2 = vendorRound(cR2.round.attemptId);
    const codexVr1 = vendorRound(lR1.round.attemptId), codexVr2 = vendorRound(lR2.round.attemptId);
    const agyVr1 = vendorRound(eR1.round.attemptId), agyVr2 = vendorRound(eR2.round.attemptId);
    expect(claudeVr2).toMatchObject({ vendorSessionId: claudeVr1.vendorSessionId, vendorConnectionGeneration: 2 });
    expect(codexVr2).toMatchObject({ vendorSessionId: codexVr1.vendorSessionId, vendorConnectionGeneration: 2 });
    expect(agyVr2).toMatchObject({ vendorSessionId: agyVr1.vendorSessionId, vendorConnectionGeneration: 2 });

    // 2. Claude verification: old process exited, new process resumed with updated prompt, model, effort, permissionMode, and gen-2 usage.
    const claudeLaunches = f.launches('claude');
    expect(claudeLaunches).toHaveLength(2);
    expect(isAlive(claudeLaunches[0]!.pid)).toBe(false);
    expect(claudeLaunches[1]!.pid).not.toBe(claudeLaunches[0]!.pid);
    expect(argValue(claudeLaunches[1]!.argv, '--resume')).toBe(claudeVr1.vendorSessionId);
    expect(argValue(claudeLaunches[1]!.argv, '--session-id')).toBeUndefined();
    expect(argValue(claudeLaunches[1]!.argv, '--system-prompt-snapshot')).toBe('off');
    expect(argValue(claudeLaunches[1]!.argv, '--model')).toBe('fixture-model-v2');
    expect(argValue(claudeLaunches[1]!.argv, '--effort')).toBe('medium');
    expect(argValue(claudeLaunches[1]!.argv, '--permission-mode')).toBe('default');
    const claudeAppend2 = String(f.frames('claude').find(m => m.kind === 'initialize' && m.pid === claudeLaunches[1]!.pid)?.appendSystemPrompt ?? '');
    for (const s of ['新版协调提示词', '新版协调人设', '深度协调模式', '演示技能', '新版单元规则', '新版协调职责']) {
      expect(claudeAppend2).toContain(s);
    }
    const claudeUsage2 = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage' AND value_json->>'$.reading.consumptionId'=?").get('round/' + cR2.round.attemptId) as { value_json: string } | undefined;
    expect(claudeUsage2 && JSON.parse(claudeUsage2.value_json)).toMatchObject({ reading: { tokens: { input: 11, output: 5 } } });

    // 3. Codex verification: old process exited, new process sent thread/resume + updated baseInstructions + model + effort, and delta meter via sourceTree.
    const codexLaunches = f.launches('codex');
    expect(codexLaunches).toHaveLength(2);
    expect(isAlive(codexLaunches[0]!.pid)).toBe(false);
    const codexResume = f.frames('codex').find(m => m.kind === 'thread/resume');
    expect(codexResume).toBeDefined();
    expect(codexResume!.pid).toBe(codexLaunches[1]!.pid);
    expect((codexResume!.params as any).threadId).toBe(codexVr1.vendorSessionId);
    expect((codexResume!.params as any).model).toBe('fixture-model-v2');
    expect((codexResume!.params as any).sandbox).toBe('workspace-write');
    for (const s of ['新版统筹提示词', '新版统筹人设', '深度统筹模式', '演示技能', '新版单元规则', '新版统筹职责']) {
      expect((codexResume!.params as any).baseInstructions).toContain(s);
    }
    const codexTurns = f.frames('codex').filter(m => m.kind === 'turn/start');
    expect((codexTurns[1]!.params as any).effort).toBe('medium');
    const codexUsage2 = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage' AND value_json->>'$.reading.consumptionId'=?").get('round/' + lR2.round.attemptId) as { value_json: string } | undefined;
    expect(codexUsage2 && JSON.parse(codexUsage2.value_json)).toMatchObject({ reading: { tokens: { input: 12, cacheRead: 3, output: 7 } } });

    // 4. agy verification: old process exited, new process sent session/resume with _meta append, set_model, set_mode (plus probe + 2 rounds on executor = 3 launches).
    const agyFrames = f.frames('agy');
    const agyExecNew = agyFrames.find(m => m.kind === 'session/new' && m.sessionId === agyVr1.vendorSessionId)!;
    const agyExecResume = agyFrames.find(m => m.kind === 'session/resume' && m.sessionId === agyVr1.vendorSessionId)!;
    expect(agyExecResume).toBeDefined();
    expect(agyExecResume.pid).not.toBe(agyExecNew.pid);
    expect(isAlive(agyExecNew.pid)).toBe(false);
    const agyAppend2 = String((agyExecResume.params as any)._meta?.antigravity?.systemPrompt?.append ?? '');
    for (const s of ['新版执行提示词', '新版执行人设', '深度执行模式', '演示技能', '新版单元规则', '新版执行职责']) {
      expect(agyAppend2).toContain(s);
    }
    expect(agyFrames.filter(m => m.kind === 'session/set_model' && m.pid === agyExecResume.pid).at(-1)!.params)
      .toMatchObject({ sessionId: agyVr1.vendorSessionId, modelId: 'fixture-model-v2' });
    expect(agyFrames.filter(m => m.kind === 'session/set_mode' && m.pid === agyExecResume.pid).at(-1)!.params)
      .toMatchObject({ sessionId: agyVr1.vendorSessionId, modeId: 'plan' });

    // 5. Unchanged settings keep the warm idle Claude process without restarting a 3rd time.
    await sendTo(coord, 'c-r3-same-pid');
    const cR3 = await f.waitUntil('Claude round 3 reuses warm pid', async () => {
      const r = await readRounds(coord);
      expect(r).toHaveLength(3);
      const third = r.find(x => x.round.attemptId !== cR1.round.attemptId && x.round.attemptId !== cR2.round.attemptId)!;
      expect(third.terminalSourceId).toBeTruthy();
      return third;
    });
    expect(cR3.round.sessionId).toBe(cR1.round.sessionId);
    expect(f.launches('claude')).toHaveLength(2);
    expect(vendorRound(cR3.round.attemptId).vendorConnectionGeneration).toBe(2);
  });
}, 40_000);

macTest('opens new session on workspace/account switch and refuses local missingSession cleanly for Claude and Codex without opening blank session', async () => {
  await withRealStack(async f => {
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'exclusion-org', steps: companyLikeApplySteps({ rules: '初始规则' }),
    })).toMatchObject({ status: 'applied' });
    const ids = companyLikeIds(f.world.worldId, 'exclusion-org');
    const nodeScope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };
    const coord: RoleAddress = { ...f.world, roleId: ids.coordinatorId };
    const lead: RoleAddress = { ...f.world, roleId: ids.leadId };

    // Allow both office and repo on the business node so workspace switching is valid.
    const nodeVer = Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='organization.node' AND id=?").get(ids.nodeId) as { version: number }).version);
    expect(await f.cmd('organization.update', f.world, {
      subject: { kind: 'node', id: ids.nodeId },
      changes: { roots: { preferredRoot: f.office, roots: [{ kind: 'folder', workspace: f.office }, { kind: 'repository', workspace: f.repo }] } },
    }, nodeVer)).toMatchObject({ status: 'applied' });

    expect(await f.cmd('occupancy.selectAgent', coord, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts.claude, scope: nodeScope, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });
    expect(await f.cmd('occupancy.selectAgent', lead, {
      agent: { execution: f.local, driverId: 'codex' }, loginRef: f.accounts.codex, scope: nodeScope, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const send = async (who: RoleAddress, id: string, ws = f.office) => {
      expect(await f.cmd('conversation.send', f.world, {
        ...nodeScope, workspace: ws, recipients: [who], mentions: [who],
        messageId: id, conversationId: 'owner/' + who.roleId, body: id,
      })).toMatchObject({ status: 'received' });
    };
    const roundsOf = async (who: RoleAddress) => ((await f.query('conversation.readRounds', who, {})) as { rounds: any[] }).rounds;
    const bindingVer = (who: RoleAddress) =>
      Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='occupancy.agentBinding' AND id=?").get(JSON.stringify([who.roleId, 'node', ids.nodeId])) as { version: number }).version);
    const roleVer = (who: RoleAddress) =>
      Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(who.roleId) as { version: number }).version);

    // 1. Workspace change opens new sessionId and new vendor session (--session-id, not --resume).
    await send(coord, 'w1-office', f.office);
    const r1 = await f.waitUntil('claude office round', async () => {
      const r = await roundsOf(coord); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    await send(coord, 'w2-repo', f.repo);
    const r2 = await f.waitUntil('claude repo round', async () => {
      const r = await roundsOf(coord); expect(r).toHaveLength(2);
      const x = r.find(k => k.round.attemptId !== r1.round.attemptId); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(r2.round.sessionId).not.toBe(r1.round.sessionId);
    const lRepo = f.launches('claude').at(-1)!;
    expect(lRepo.cwd).toBe(f.repoDir);
    expect(argValue(lRepo.argv, '--resume')).toBeUndefined();
    expect(argValue(lRepo.argv, '--session-id')).toBeTruthy();

    // 2. Account switch via clear and carry handoffs opens new occupancyGeneration & new session.
    expect(await f.cmd('occupancy.selectAgent', coord, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts['claude-alt'], scope: nodeScope,
      occupancyGeneration: 1, mode: 'clear',
    }, bindingVer(coord))).toMatchObject({ status: 'applied' });
    await send(coord, 'w3-clear', f.office);
    const r3 = await f.waitUntil('claude after clear handoff', async () => {
      const r = await roundsOf(coord); expect(r).toHaveLength(3);
      const x = r.find(k => k.round.occupancyGeneration === 2); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(r3.round.sessionId).not.toBe(r2.round.sessionId);
    expect(argValue(f.launches('claude-alt')[0]!.argv, '--session-id')).toBeTruthy();
    expect(argValue(f.launches('claude-alt')[0]!.argv, '--resume')).toBeUndefined();

    expect(await f.cmd('occupancy.selectAgent', coord, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts.claude, scope: nodeScope,
      occupancyGeneration: 2, mode: 'carry',
    }, bindingVer(coord))).toMatchObject({ status: 'applied' });
    await send(coord, 'w4-carry', f.office);
    const r4 = await f.waitUntil('claude after carry handoff', async () => {
      const r = await roundsOf(coord); expect(r).toHaveLength(4);
      const x = r.find(k => k.round.occupancyGeneration === 3); expect(x?.terminalSourceId).toBeTruthy(); return x!;
    });
    expect(r4.round.sessionId).not.toBe(r3.round.sessionId);
    const claudeVr4 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r4.round.attemptId) as { value_json: string }).value_json));

    // 3. Real local Claude missingSession refusal after settings change -> paused, queued mail, invalidReport, NO blank session.
    const claudeLaunchesBeforeMissing = f.launches('claude').length;
    rmSync(join(f.cfgDirs.claude, 'sessions', claudeVr4.vendorSessionId), { force: true });
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: coord.roleId }, settings: { prompt: '触发缺失会话核对的新提示词' },
    }, roleVer(coord))).toMatchObject({ status: 'applied' });
    await send(coord, 'w5-claude-missing', f.office);

    await f.waitUntil('local Claude Resume refused recorded cleanly', () => {
      const refRow = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.resumeRefused' AND id=?")
        .get(JSON.stringify([coord.roleId, r4.round.sessionId, r4.round.occupancyGeneration, claudeVr4.vendorSessionId])) as { value_json: string } | undefined;
      if (!refRow) {
        const attempts = f.db.prepare("SELECT id, value_json FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.binding.round.role.roleId'=? ORDER BY commit_sequence DESC LIMIT 3").all(coord.roleId);
        const inbox = f.db.prepare("SELECT id, value_json FROM current_rows WHERE domain='owner-inbox.item' ORDER BY commit_sequence DESC LIMIT 4").all();
        const unsent = f.db.prepare("SELECT id, value_json FROM current_rows WHERE domain IN ('execution.unsentStreak','execution.resumeRefused')").all();
        throw Error('Missing resumeRefused. launchesAfter=' + JSON.stringify(f.launches('claude').slice(claudeLaunchesBeforeMissing)) +
          ' framesAfter=' + JSON.stringify(f.frames('claude').slice(-6)) +
          ' attempts=' + JSON.stringify(attempts) + ' inbox=' + JSON.stringify(inbox) + ' rows=' + JSON.stringify(unsent));
      }
      const refused = JSON.parse(refRow!.value_json);
      expect(refused.error).toMatchObject({ code: 'NOT_FOUND', location: 'execution.resume.sessionMissing' });
      const attempt = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(refused.attemptId) as { value_json: string }).value_json));
      expect(attempt.state).toBe('released');
      const delivery = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.roundDelivery' AND id=?").get(JSON.stringify(['w5-claude-missing', coord.roleId])) as { value_json: string }).value_json));
      expect(delivery.state).toBe('queued');
      const inbox = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.sourceId'=?").all(refused.attemptId).map(r => JSON.parse(String((r as { value_json: string }).value_json)));
      expect(inbox).toEqual([expect.objectContaining({ kind: 'execution.invalidReport', status: 'open' })]);
      expect(inbox[0].body).toContain('执行机上的厂商找不到原会话');
      const res = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.reservation' AND value_json->>'$.permit.binding.round.attemptId'=?").get(refused.attemptId) as { value_json: string }).value_json));
      expect(res.state).toBe('released');
      expect(f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.permitUse' AND id=?").get(res.permit.permitId)).toBeUndefined();
    });
    // Sending another mail while Codex proceeds still keeps coord blocked (no retry loop, no blank --session-id session).
    const claudeAttemptsBeforeFollowup = f.db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.binding.round.role.roleId'=?").all(coord.roleId).length;
    await send(coord, 'w6-claude-after-refusal', f.office);
    const claudeLaunchesAfter = f.launches('claude').slice(claudeLaunchesBeforeMissing);
    expect(claudeLaunchesAfter).toHaveLength(1);
    expect(argValue(claudeLaunchesAfter[0]!.argv, '--resume')).toBe(claudeVr4.vendorSessionId);
    expect(argValue(claudeLaunchesAfter[0]!.argv, '--session-id')).toBeUndefined();

    // 4. Real local Codex missingSession refusal after settings change -> same invariants, NO blank thread/start.
    await send(lead, 'codex-ok-1', f.office);
    const l1 = await f.waitUntil('Codex round 1 terminal', async () => {
      const r = await roundsOf(lead); expect(r[0]?.terminalSourceId).toBeTruthy(); return r[0];
    });
    const codexVr1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(l1.round.attemptId) as { value_json: string }).value_json));
    rmSync(join(f.cfgDirs.codex, 'sessions', codexVr1.vendorSessionId), { force: true });
    expect(await f.cmd('organization.reviseSettings', f.world, {
      subject: { kind: 'role', id: lead.roleId }, settings: { prompt: 'Codex缺失会话测试提示' },
    }, roleVer(lead))).toMatchObject({ status: 'applied' });
    await send(lead, 'codex-missing-2', f.office);

    await f.waitUntil('local Codex Resume refused recorded cleanly', () => {
      const refRow = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.resumeRefused' AND id=?")
        .get(JSON.stringify([lead.roleId, l1.round.sessionId, l1.round.occupancyGeneration, codexVr1.vendorSessionId])) as { value_json: string } | undefined;
      expect(refRow).toBeDefined();
      const refused = JSON.parse(refRow!.value_json);
      expect(refused.error).toMatchObject({ code: 'NOT_FOUND', location: 'execution.resume.sessionMissing' });
      const attempt = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(refused.attemptId) as { value_json: string }).value_json));
      expect(attempt.state).toBe('released');
      const delivery = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.roundDelivery' AND id=?").get(JSON.stringify(['codex-missing-2', lead.roleId])) as { value_json: string }).value_json));
      expect(delivery.state).toBe('queued');
      const inbox = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.sourceId'=?").all(refused.attemptId).map(r => JSON.parse(String((r as { value_json: string }).value_json)));
      expect(inbox).toEqual([expect.objectContaining({ kind: 'execution.invalidReport', status: 'open' })]);
      expect(inbox[0].body).toContain('执行机上的厂商找不到原会话');
      expect(f.frames('codex').filter(m => m.kind === 'thread/start')).toHaveLength(1);
      expect(f.frames('codex').filter(m => m.kind === 'missingRefusal')).toHaveLength(1);
    });
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.binding.round.role.roleId'=?").all(coord.roleId)).toHaveLength(claudeAttemptsBeforeFollowup);
    expect(f.launches('claude').slice(claudeLaunchesBeforeMissing)).toHaveLength(1);
  });
}, 40_000);
