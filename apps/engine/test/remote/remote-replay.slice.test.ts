import { replayProgress } from './replay-progress.js';
import { tmpdir } from 'node:os';
import type { ChildProcess } from 'node:child_process';

import { once } from 'node:events';
import { BroadcastChannel } from 'node:worker_threads';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { duplexPair } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { socketDirectory, localIpcPath } from '@rawdesk/device-transport/local';
import { reconnectWorldPeer } from '@rawdesk/privacy/device-trust';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import type { Launch } from '../../src/execution/peer-placement.js';
import { worldForPeer } from '../support/peer-world.js';
import { closeOccupant } from '@rawdesk/occupancy/close-worker';
import { interruptHandler } from '../../src/execution/intervene.js';
import { execute } from '@rawdesk/command-runtime/execute';
import { roundWriterActions } from '../../src/execution/reconnect-actions.js';
import { roundControls } from '../../src/execution/round-control.js';
import { worldSessions, groups } from '../../src/runtime/readers.js';
import { createSessionTools } from '../../src/mcp/server.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { owner, world } from '../support/world.js';

const hostProcesses = vi.hoisted(() => new Map<ChildProcess, Promise<unknown>>());
const expectedHostKills = vi.hoisted(() => new WeakSet<ChildProcess>());
const hostExitListeners = vi.hoisted(() => new Set<(reason: string) => void>());

function trackHostProcess(child: ChildProcess) {
  const exit = once(child, 'exit');
  hostProcesses.set(child, exit);
  void exit.then(([code, signal]) => {
    if (expectedHostKills.has(child)) return;
    const reason = `code=${code ?? 'null'} signal=${signal ?? 'null'}`;
    for (const notify of [...hostExitListeners]) notify(reason);
  });
}

function watchUnexpectedHostExit(listener: (reason: string) => void) {
  for (const child of hostProcesses.keys()) {
    if (!expectedHostKills.has(child) && (child.exitCode !== null || child.signalCode !== null)) {
      queueMicrotask(() => listener(`code=${child.exitCode ?? 'null'} signal=${child.signalCode ?? 'null'}`));
      return () => {};
    }
  }
  hostExitListeners.add(listener);
  return () => { hostExitListeners.delete(listener); };
}

// This sandbox hides the boot UUID and global kernel limits. The native proxy and supervisor
// share the same deterministic boot ID. Peer PIDs, process snapshots, pipes and cwd are real.
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  const wrapped = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  Object.defineProperty(wrapped, promisify.custom, { value(file: string, args: string[], ...rest: unknown[]) {
    if (process.platform === 'darwin' && file === '/usr/sbin/sysctl') return Promise.resolve({ stdout: args[1] === 'kern.bootsessionuuid' ? 'fixture-boot' : '20000\n200000\n2000' });
    return Reflect.apply(run, undefined, [file, args, ...rest]);
  } });
  return { ...actual, execFile: wrapped, fork(...args: Parameters<typeof actual.fork>) {
    const child = actual.fork(...args);
    if (Array.isArray(args[1]) && args[1].includes('--shared-host')) trackHostProcess(child);
    return child;
  }, spawn: (...args: Parameters<typeof actual.spawn>) => {
    const options = args[2];
    if (process.platform === 'darwin' && typeof args[0] === 'string' && args[0].endsWith('/rawdesk-tree-proxy') && options?.env)
      options.env = { ...options.env, DYLD_INSERT_LIBRARIES: join(dirname(args[0]), 'boot-probe.dylib') };
    const child = actual.spawn(...args);
    if (process.platform === 'win32' && args[0] === process.execPath && Array.isArray(args[1]) && args[1].includes('--shared-host'))
      trackHostProcess(child);
    return child;
  } };
});

const memory = vi.hoisted(() => ({ available: 1024 ** 3 }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), freemem: () => memory.available }));
it.each(['network', 'writer', 'interrupt', 'handshake-exit', 'tree-interrupt'])('replays the original vendor terminal and metering after %s replacement without resending input', async scenario => {
  const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
  const load = (path: string) => import(pathToFileURL(join(checkout, 'apps/supervisor', path)).href);
  const [{ peerRoundRoute }, { identity, trust }, { readInventory }] = await Promise.all([
    'src/peer-round-route.ts', 'test/support/lan-fixture.ts', 'src/inventory.ts'].map(load));
  const root = mkdtempSync(join(tmpdir(), 'rd-replay20-')), hostRoot = join(root, 'world-device', 'instances', 'instance'), execRoot = join(root, 'executor-device', 'instances', 'blue');
  const bin = join(execRoot, 'bin'), cwd = join(execRoot, 'workspace'), configDir = join(execRoot, 'profile');
  const local = { deviceId: world.deviceId, instanceId: world.instanceId }, execution = { deviceId: 'worker', instanceId: 'blue' };
  const hostEndpoint = { instanceRoot: hostRoot, instanceId: local.instanceId }, endpoint = { instanceRoot: execRoot, instanceId: execution.instanceId };
  mkdirSync(execRoot, { recursive: true }); mkdirSync(hostRoot, { recursive: true });
  const sockets = socketDirectory(endpoint), hostSockets = socketDirectory(hostEndpoint);
  for (const dir of [hostRoot, bin, cwd, configDir, sockets, hostSockets]) mkdirSync(dir, { recursive: true });
  const a = identity(), b = identity();
  const hostId = { mode: 'world' as const, address: local, worldId: world.worldId, fingerprint: a.fingerprint };
  const executor = { mode: 'executor' as const, address: execution, allowedWorlds: [world], fingerprint: b.fingerprint };
  let left!: ReturnType<typeof createLanNode>, right!: typeof left, fixture: ReturnType<typeof worldForPeer> | undefined;
  let db: ReturnType<typeof openWorldDatabase> | undefined, launch: Launch | undefined;
  type Args = Parameters<typeof left.request>;
  const route = (node: typeof left) => ({ live: node.live,
    request: (p: Args[0], gen: number, k: Args[1], w: Args[2], s: AbortSignal) => node.request(p, k, w, undefined, s, gen),
    chunk: (p: Args[0], gen: number, w: Args[2], bytes: Buffer, s: AbortSignal) => node.request(p, 'chunk', w, bytes, s, gen) });
  const host = peerRoundRoute(hostEndpoint, hostRoot, () => route(left)), worker = peerRoundRoute(endpoint, execRoot, () => route(right));
  const consumed = Promise.withResolvers<void>(), terminal = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const reports: string[] = [];
  let progress: ReturnType<typeof replayProgress>;
  let messageId: string;
  let opened: Parameters<ReturnType<typeof worldForPeer>['callback']> | undefined;
  let engine: string | undefined = 'host-process';
  let replacement: ReturnType<typeof roundWriterActions> | undefined;
  const committed = new BroadcastChannel(root);
  const dispatch = host.worldDispatch(async (_world: unknown, _engine: string, v: any) => {
    reports.push(v.method + '/' + v.params?.kind);
    if (scenario === 'tree-interrupt' && v.method === 'report' && v.params.kind === 'driver.checkpoint')
      v.params.capabilities.interrupt = false;
    const answer = replacement ? await replacement.peerRound!(v) : await fixture!.callback(v.peer, v.launch, v.method, v.params);
    const kind = (v.params?.report ?? v.params)?.kind;
    if (!progress?.observe(v.launch.header.requestId, v.peer.connectionGeneration, v.peer.engineLaunchId,
      [v.method, kind].filter(Boolean).join('/'))) return answer;
    if (v.method === 'report' && v.params.kind === 'driver.roundOpenedV2') opened = [v.peer, v.launch, v.method, v.params];
    if (scenario === 'interrupt' && v.method === 'reconnectCheckpoint') {
      const round = v.launch.permit.binding.round;
      await fixture!.callback({ ...v.peer, connectionGeneration: v.peer.connectionGeneration - 1 }, v.launch, 'peerDisconnected', {});
      expect(fixture!.liveControls.get(round.role.roleId)?.remote.connectionGeneration).toBe(v.peer.connectionGeneration);
      expect(fixture!.row('occupancy.attempt', round.attemptId).state).toBe('inRound');
    }
    if (scenario === 'handshake-exit' && v.method === 'reconnectCheckpoint') {
      const [child, exit] = [...hostProcesses.entries()][0]!;
      expectedHostKills.add(child);
      child.kill('SIGKILL'); await exit;
    }
    if (v.method === 'report' && v.params.kind === 'driver.cancelReady') ready.resolve();
    if (v.method === 'report' && v.params.kind === 'driver.consumed' && v.params.messageIds.includes(messageId)) consumed.resolve();
    if (v.method === 'reconnectReport' || v.method === 'retainedReport') {
      const kind = (v.params.report ?? v.params).kind;
      reports.push(kind);
      if (kind === 'driver.terminal') terminal.resolve();
    }
    return answer;
  }, local, () => engine && { engineLaunchId: engine });
  const guardian = createServer(socket => socket.end()), server = createServer(socket => {
    const lines = createInterface({ input: socket });
    lines.once('line', value => { lines.close(); const req = JSON.parse(value); void dispatch(req.peerExecution ?? req, socket, engine); });
  });
  const stop = new AbortController();
  async function call(method: string, params: object) {
    const socket = createConnection(localIpcPath(hostSockets, 'dispatch-host-process.sock'));
    const controller = new AbortController();
    const signal = AbortSignal.any([stop.signal, controller.signal]);
    try {
      const lines = createInterface({ input: socket });
      const closed = once(socket, 'close', { signal }).then(() => {
        throw Error('Dispatch socket closed before reply to ' + method);
      });
      void closed.catch(() => {});
      const reply = Promise.race([once(lines, 'line', { signal }), closed]);
      socket.write(JSON.stringify({ method, ...params }) + '\n');
      const result = JSON.parse((await reply)[0]);
      if (result.error) { reports.push(method + '/' + JSON.stringify(result.error)); throw result; }
      return result.value;
    } finally {
      controller.abort();
      socket.destroy();
    }
  }
  const watchers = new Set<FSWatcher>();
  let disposing: Promise<void> | undefined;
  async function dispose() {
    if (disposing) return disposing;
    disposing = (async () => {
      for (const watcher of watchers) watcher.close();
      watchers.clear();
      const inventory = await readInventory(execRoot).catch(() => []);
      if (launch) await call('release', { world, execution, seat: { ...launch.permit.binding.round, execution, trees: [launch.tree] } }).catch(() => {});
      stop.abort();
      const remaining = await readProcessSnapshot(execRoot).catch(() => undefined);
      for (const entry of inventory) for (const original of [entry.agent, entry.proxy]) {
        const current = original && remaining?.get(original.pid);
        if (remaining && (!current || !sameProcess(current, original))) continue;
        if (original) try { process.kill(original.pid, 'SIGKILL'); } catch {}
      }
      await left?.close().catch(() => {}); await right?.close().catch(() => {});
      await host.close().catch(() => {}); await worker.close().catch(() => {});
      await Promise.all([server, guardian].map(s => new Promise<void>(r => s.close(() => r()))));
      fixture?.close(); db?.close(); committed.close();
      for (const child of hostProcesses.keys()) if (child.exitCode === null && child.signalCode === null) {
        expectedHostKills.add(child);
        child.kill('SIGTERM');
      }
      const force = setTimeout(() => { // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
        for (const child of hostProcesses.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 1500);
      force.unref();
      try { await Promise.allSettled(hostProcesses.values()); } finally { clearTimeout(force); }
      hostProcesses.clear(); hostExitListeners.clear();
      for (const path of [root, sockets, hostSockets]) rmSync(path, { recursive: true, force: true });
    })();
    return disposing;
  }
  onTestFinished(dispose);
  try {
    const source = join(checkout, 'apps/supervisor/test/support');
    const { installApprovalPrograms } = await load('test/support/approval-programs.ts');
    installApprovalPrograms(checkout, bin);
    writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href) + ');');
    const windows = process.platform === 'win32';
    const executable = join(bin, windows ? 'vendor.exe' : 'vendor');
    const vendor = (scenario === 'interrupt'
      ? "process.env.RAWDESK_INTERRUPT_ROLES = '*';\n"
      : "process.env.RAWDESK_FINISH_GATE = '1';\n") +
      'require(' + JSON.stringify(join(source, 'wire-vendor.cjs')) + ');\n';
    writeFileSync(windows ? join(bin, 'vendor.cjs') : executable, '#!' + process.execPath + '\n' + vendor, { mode: 0o700 });
    writeFileSync(join(execRoot, 'workspace-roots.json'), JSON.stringify([{ ownerDeviceId: execution.deviceId, rootId: 'builds', localPath: cwd }]));
    writeFileSync(join(execRoot, 'execution.json'), JSON.stringify({ accounts: { official: { executable, configDir, driverId: 'codex',
      driverVersion: 'observed-1', authMode: 'subscription', estimatedMicros: 5, windows: [] } } }));
    await Promise.all([once(guardian.listen(localIpcPath(sockets, 's.sock')), 'listening'),
      once(server.listen(localIpcPath(hostSockets, 'dispatch-host-process.sock')), 'listening')]);
    const holder = worker.options({ address: execution, mode: 'executor', kind: 'test' });
    right = createLanNode(executor, b, { ...trust(hostId, holder.remote), chunksReady: holder.chunksReady });
    const opts = host.options({ address: local, mode: 'world', kind: 'test' });
    left = createLanNode(hostId, a, { ...trust(executor, opts.remote), chunksReady: opts.chunksReady }, () => {
      const [client, server] = duplexPair(); right.acceptStream(server); return client;
    });
    await left.connect('wss://127.0.0.1', executor);
    fixture = worldForPeer(hostRoot, executor, 2, {
      connect: (world, execution, accountRef, model, account) => call('connect', { world, execution, accountRef, model, account }),
      open(link, frame, context) {
        launch = frame.launch;
        const input = frame.inputs[0];
        if (!('messageId' in input)) throw Error('Expected original mailbox input');
        messageId = input.messageId;
        progress = replayProgress(launch.header.requestId, link.connectionGeneration, link.engineLaunchId, watchUnexpectedHostExit);
        return call('open', { link, frame, context });
      },
      lookup: (link, original) => call('lookup', { link, original }),
      release: (link, seat) => call('release', { link, seat }),
    });
    await fixture.wake();
    expect(launch).toBeDefined();
    await progress!.until(consumed.promise, 'original consumption');
    const original = launch!, { round } = original.permit.binding;
    const record = join(execRoot, 'trees', original.tree.launchId, 'driver.json');
    const proc = fixture.row('execution.send', round.attemptId).identity;
    if (scenario === 'tree-interrupt') {
      await progress!.until(ready.promise, 'original interrupt readiness');
      db = openWorldDatabase({ path: join(hostRoot, 'world.sqlite'), world });
      expect(execute(worldTransactions(db, world), { protocolMajor: 1, method: 'occupancy.interrupt', target: round.role,
        commandId: 'tree-stop', params: { round } }, owner, interruptHandler)).toMatchObject({ result: { cancelState: 'awaitingReady' } });
      const control = fixture.liveControls.get(round.role.roleId);
      expect(await control.drive()).toMatchObject({ receipt: { persisted: true, tree: original.tree, round, outcome: 'osAcknowledged',
        header: { requestId: 'tree-stop' } } });
      const commit = worldCommit(worldTransactions(db, world), world, owner);
      commit('test.close', tx => tx.apply(closeOccupant(tx, round.role, round.occupancyGeneration)));
      await control.drive();
      expect(fixture.liveControls.has(round.role.roleId)).toBe(false);
      await fixture.callback(...opened!);
      expect(fixture.liveControls.has(round.role.roleId)).toBe(false);
      return;
    }
    if (scenario === 'interrupt') await progress!.until(ready.promise, 'original interrupt readiness');
    if (scenario !== 'writer') left.disconnect(executor);
    else engine = undefined;
    const retained = Promise.withResolvers<void>();
    const observe = () => {
      if (!existsSync(record)) return;
      let saved: any;
      try { saved = JSON.parse(readFileSync(record, 'utf8')); }
      catch (err) {
        if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
      if (saved.admission?.requestId !== original.header.requestId || saved.admission?.digest !== original.parameterDigest) return;
      const facts = [...saved.reports, ...saved.extraReports ?? []].map(e => e.report.kind);
      for (const fact of facts) progress.observe(original.header.requestId, original.header.connectionGeneration,
        original.header.engineLaunchId, 'retained/' + fact);
      if (facts.includes('driver.terminal') && facts.includes('driver.meterReading')) retained.resolve();
    };
    let fileWatcher: FSWatcher | undefined;
    const attachRecordWatch = () => {
      if (fileWatcher || !existsSync(record)) return;
      fileWatcher = watch(record, { persistent: false }, eventType => {
        if (eventType === 'rename') {
          watchers.delete(fileWatcher!);
          fileWatcher?.close();
          fileWatcher = undefined;
          attachRecordWatch();
        }
        observe();
      });
      fileWatcher.on('error', () => {
        watchers.delete(fileWatcher!);
        fileWatcher?.close();
        fileWatcher = undefined;
      });
      watchers.add(fileWatcher);
    };
    mkdirSync(dirname(record), { recursive: true });
    const dirWatcher = watch(dirname(record), { persistent: false }, () => {
      attachRecordWatch();
      observe();
    });
    watchers.add(dirWatcher);
    attachRecordWatch();
    observe();
    if (scenario !== 'interrupt') {
      writeFileSync(join(cwd, 'finish-replay'), '');
      await progress!.until(retained.promise, 'retained terminal and usage');
    }
    expect(fixture.row('occupancy.attempt', round.attemptId).terminalSourceId).toBeUndefined();
    db = openWorldDatabase({ path: join(hostRoot, 'world.sqlite'), world });
    const commit = worldCommit(worldTransactions(db, world), world, owner);
    if (scenario === 'interrupt')
      expect(execute(worldTransactions(db, world), { protocolMajor: 1, commandId: 'offline-interrupt', target: round.role,
        method: 'occupancy.interrupt', params: { round } }, owner, interruptHandler)).toMatchObject({ result: { cancelState: 'awaitingReady' } });
    if (scenario !== 'writer') {
      commit('test.reconnect', tx => tx.apply(reconnectWorldPeer(tx, { peer: executor, connectionGeneration: 3 }, world)));
      progress = replayProgress(original.header.requestId, 3, original.header.engineLaunchId, watchUnexpectedHostExit);
      await left.connect('wss://127.0.0.1', executor, 3);
    } else {
      engine = 'replacement';
      progress = replayProgress(original.header.requestId, original.header.connectionGeneration, engine, watchUnexpectedHostExit);
      const identity = { world, engineLaunchId: engine, writerEpoch: 2, build: { buildId: 'engine-build', artifactDigest: 'a'.repeat(64) } };
      const options = { instance: local, endpoint: hostEndpoint, launch: engine, buildId: 'engine-build' } as Start;
      const liveControls = new Map(), schedule = () => {};
      const controlForRound = roundControls({ options, db, commit, committed, liveControls, schedule,
        state: { active: true, closing: false, relinquished: false } });
      replacement = roundWriterActions({ db, root: hostRoot, commit, identity, liveControls, controlForRound,
        sessions: worldSessions(db), tools: createSessionTools(groups, new Map()), committed, schedule });
      await progress!.until(host.reconnect({ reattach: async () => {}, reconnectHosts: async () => {} }, new Map(), () => replacement!.reconnectRounds!({})).reattach(identity), 'writer reattachment');
    }
    await progress!.until(terminal.promise, 'replayed terminal');
    if (scenario === 'interrupt') {
      expect(reports).toContain('issuedIntervention/undefined');
      expect(JSON.parse(readFileSync(join(cwd, 'interrupts'), 'utf8')).status).toBe('interrupted');
    } else {
      if (scenario === 'handshake-exit') {
        expect(reports).toContain('reconnectCheckpoint/undefined');
        expect(reports).toContain('recoveryUnknown/undefined');
        expect(reports).toContain('retainedReport/undefined');
      }
      expect(reports).toContain('driver.meterReading');
      expect(db.prepare(`SELECT count(*) AS n FROM current_rows WHERE domain='budget.usage'
        AND value_json->>'$.reading.consumptionId'=? AND value_json->>'$.reading.tokens.output'=7`)
        .get(original.permit.consumptionId)?.n).toBe(1);
    }
    expect(fixture.row('occupancy.attempt', round.attemptId).terminalSourceId).toBeTruthy();
    expect(fixture.row('execution.send', round.attemptId).identity.agent).toEqual(proc.agent);
    expect(readFileSync(join(cwd, 'vendor-inputs'), 'utf8').trim().split('\n')).toHaveLength(1);
  } finally {
    await dispose();
  }
}, 25_000);
