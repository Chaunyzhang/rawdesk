import { tmpdir } from 'node:os';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { duplexPair } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, expect, onTestFinished, vi } from 'vitest';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { socketDirectory, localIpcPath } from '@rawdesk/device-transport/local';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import type { PeerOpenContext } from '../../src/execution/peer-placement.js';
import { remoteWorld } from './peer-world.js';
import { fixture, world } from '../support/world.js';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const load = (path: string) => import(pathToFileURL(join(checkout, 'apps/supervisor', path)).href);
const vendorScript = fileURLToPath(new URL('./memory-vendor.cjs', import.meta.url));

let modulesPromise: Promise<{
  peerRoundRoute: any;
  identity: any;
  trust: any;
  readInventory: (root: string) => Promise<any[]>;
  installApprovalPrograms: (checkout: string, bin: string) => void;
}> | undefined;
function loadModules() {
  return modulesPromise ??= (async () => {
    const [{ peerRoundRoute }, { identity, trust }, { readInventory }, { installApprovalPrograms }] = await Promise.all([
      'src/peer-round-route.ts', 'test/support/lan-fixture.ts', 'src/inventory.ts', 'test/support/approval-programs.ts'].map(load));
    return { peerRoundRoute, identity, trust, readInventory, installApprovalPrograms };
  })();
}

type TwoNodesTemplate = Awaited<ReturnType<typeof createTemplate>>;
let templatePromise: Promise<TwoNodesTemplate> | undefined;
let templateDir: string | undefined;
function disposeTemplate() {
  const dir = templateDir;
  templateDir = undefined;
  templatePromise = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
}
process.once('exit', disposeTemplate);
try { afterAll(disposeTemplate); } catch {}
async function createTemplate() {
  const modules = await loadModules();
  const dir = mkdtempSync(join(tmpdir(), 'rd-g18-2n-tpl-'));
  templateDir = dir;
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    modules.installApprovalPrograms(checkout, bin);
    writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href) + ');');
    writeFileSync(join(bin, 'vendor'), '#!' + process.execPath + '\nrequire(' + JSON.stringify(vendorScript) + ');\n', { mode: 0o700 });
    const seedDb = join(dir, 'seed.db');
    const seed = fixture();
    try { seed.db.prepare('VACUUM INTO ?').run(seedDb); } finally { seed.db.close(); }
    return { modules, bin, seedDb };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
function getTemplate() {
  return templatePromise ??= createTemplate().catch(error => {
    templatePromise = undefined;
    templateDir = undefined;
    throw error;
  });
}

export type Open = { frame: RemoteOpenRound; context: PeerOpenContext };
// Fields of one executor callback as the world dispatch receives it.
export type Callback = { method: string; params: any; launch: RemoteOpenRound['launch']; peer: any };

export async function waitCheckpointSettled(checkpoint: string, signal?: AbortSignal) {
  const readState = () => existsSync(checkpoint) ? readFileSync(checkpoint, 'utf8') : undefined;
  const check = () => {
    const raw = readState();
    if (!raw) return false;
    try {
      const state = JSON.parse(raw);
      return state.reports.length === 0 && (state.extraReports?.length ?? 0) === 0 && !state.active && !state.protocolRound;
    } catch (err) {
      if (err instanceof SyntaxError) return false;
      throw err;
    }
  };
  if (check()) return;
  if (signal?.aborted) {
    const state = readState() ?? 'missing';
    throw Error('Checkpoint did not settle: ' + checkpoint + ' (' + state + ')', { cause: signal.reason });
  }
  const dir = dirname(checkpoint);
  const treesDir = dirname(dir);
  mkdirSync(treesDir, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    let dirWatcher: ReturnType<typeof watch> | undefined;
    let fileWatcher: ReturnType<typeof watch> | undefined;
    let treeWatcher: ReturnType<typeof watch> | undefined;
    const onAbort = () => {
      const state = readState() ?? 'missing';
      stop();
      reject(Error('Checkpoint did not settle: ' + checkpoint + ' (' + state + ')', { cause: signal?.reason }));
    };
    const stop = () => {
      signal?.removeEventListener('abort', onAbort);
      fileWatcher?.close();
      dirWatcher?.close();
      treeWatcher?.close();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const attachFile = () => {
      if (fileWatcher || !existsSync(checkpoint)) return;
      fileWatcher = watch(checkpoint, { persistent: false }, eventType => {
        if (eventType === 'rename') {
          fileWatcher?.close();
          fileWatcher = undefined;
        }
        evaluate();
      });
      fileWatcher.on('error', () => {
        fileWatcher?.close();
        fileWatcher = undefined;
      });
    };
    const evaluate = () => {
      try {
        if (!dirWatcher && existsSync(dir)) {
          dirWatcher = watch(dir, { persistent: false }, () => { attachFile(); evaluate(); });
        }
        attachFile();
        if (check()) { stop(); resolve(); }
      } catch (err) {
        stop();
        reject(err);
      }
    };
    treeWatcher = watch(treesDir, { persistent: false }, evaluate);
    evaluate();
  });
}

// Two independent instance roots over a loopback pairing: a world host and an executor that runs the
// official supervisor route, driver host, tree proxy and the memory vendor.
export async function twoNodes(
  hostProcesses: Map<ChildProcess, Promise<unknown>>,
  drop?: (call: Callback) => boolean,
  proxyProcesses?: Map<number, Promise<unknown>>,
) {
  const { modules: { peerRoundRoute, identity, trust, readInventory }, bin: templateBin, seedDb } = await getTemplate();
  const root = mkdtempSync(join(tmpdir(), 'rd-g18-')), hostRoot = join(root, 'world-device', 'instances', 'instance'), execRoot = join(root, 'executor-device', 'instances', 'blue');
  const bin = join(execRoot, 'bin'), cwd = join(execRoot, 'workspace'), configDir = join(execRoot, 'profile');
  const local = { deviceId: world.deviceId, instanceId: world.instanceId }, execution = { deviceId: 'worker', instanceId: 'blue' };
  const hostEndpoint = { instanceRoot: hostRoot, instanceId: local.instanceId }, endpoint = { instanceRoot: execRoot, instanceId: execution.instanceId };
  mkdirSync(execRoot, { recursive: true }); mkdirSync(hostRoot, { recursive: true });
  const sockets = socketDirectory(endpoint), hostSockets = socketDirectory(hostEndpoint);
  for (const dir of [bin, cwd, configDir, sockets, hostSockets]) mkdirSync(dir, { recursive: true });
  const a = identity(), b = identity();
  const hostId = { mode: 'world' as const, address: local, worldId: world.worldId, fingerprint: a.fingerprint };
  const executor = { mode: 'executor' as const, address: execution, allowedWorlds: [world], fingerprint: b.fingerprint };
  let left!: ReturnType<typeof createLanNode>, right!: typeof left, fixture!: ReturnType<typeof remoteWorld>;
  type Args = Parameters<typeof left.request>;
  const route = (node: typeof left) => ({ live: node.live,
    request: (p: Args[0], gen: number, k: Args[1], w: Args[2], s: AbortSignal) => node.request(p, k, w, undefined, s, gen),
    chunk: (p: Args[0], gen: number, w: Args[2], bytes: Buffer, s: AbortSignal) => node.request(p, 'chunk', w, bytes, s, gen) });
  const host = peerRoundRoute(hostEndpoint, hostRoot, () => route(left)), worker = peerRoundRoute(endpoint, execRoot, () => route(right));
  const opens: Open[] = [], calls: Callback[] = [], lookups: { launchId: string; found: any }[] = [];
  const waiters: { test(call: Callback): boolean; done(): void; abort(err: Error): void }[] = [];
  const stop = new AbortController();
  let closing = false;
  const dispatch = host.worldDispatch(async (_world: unknown, _engine: string, v: Callback) => {
    const seen = () => {
      calls.push(v);
      for (const waiter of waiters.splice(0)) if (matches(waiter.test, v)) waiter.done(); else waiters.push(waiter);
    };
    if (drop?.(v)) { seen(); throw Error('Dropped by the test'); }
    const answer = await fixture.callback(v.peer, v.launch, v.method, v.params);
    seen();
    return answer;
  }, local, () => ({ engineLaunchId: 'host-process' }));
  const guardian = createServer(socket => socket.end()), server = createServer(socket => {
    const lines = createInterface({ input: socket });
    lines.once('line', value => { lines.close(); const req = JSON.parse(value); void dispatch(req.peerExecution ?? req, socket, 'host-process'); });
  });
  const vendorSockets = new Set<Socket>();
  const vendorExits = new Map<number, Promise<void>>();
  const vendorExitServer = createServer(socket => {
    vendorSockets.add(socket);
    const done = Promise.withResolvers<void>();
    socket.on('error', () => {});
    socket.once('close', () => { vendorSockets.delete(socket); done.resolve(); });
    const lines = createInterface({ input: socket });
    socket.once('close', () => lines.close());
    lines.once('line', line => {
      const msg = JSON.parse(line) as { pid?: number };
      if (typeof msg.pid !== 'number') throw Error('Expected numeric vendor pid in ' + line);
      vendorExits.set(msg.pid, done.promise);
    });
  });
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
      if (result.error) throw result;
      return result.value;
    } finally {
      controller.abort();
      socket.destroy();
    }
  }
  // Archive segments carry no launch. A predicate that cannot read a call does not match it.
  function matches(test: (call: Callback) => boolean, call: Callback) {
    try { return test(call); } catch { return false; }
  }
  // Resolve once the world host has answered a matching executor callback, including earlier ones.
  function callback(test: (call: Callback) => boolean, what: string) {
    if (calls.some(call => matches(test, call))) return Promise.resolve();
    const summary = () => JSON.stringify(calls.map(call =>
      [call.method, (call.params?.report ?? call.params)?.kind, call.launch?.permit?.binding?.round?.attemptId]));
    if (stop.signal.aborted) return Promise.reject(Error('Aborted before executor callback: ' + what + ' among ' + summary()));
    const wait = Promise.withResolvers<void>();
    const entry = { test, done: wait.resolve, abort: wait.reject };
    waiters.push(entry);
    const failOnCrash = (child: ChildProcess) => {
      if (!closing && ((child.exitCode !== null && child.exitCode !== 0) || child.signalCode !== null)) {
        entry.abort(Error(`Host exited (code=${child.exitCode ?? 'null'} signal=${child.signalCode ?? 'null'}) before executor callback: ${what} among ${summary()}`));
      }
    };
    if (!closing) {
      for (const [child, exit] of hostProcesses) {
        failOnCrash(child);
        void exit.then(() => failOnCrash(child));
      }
    }
    return wait.promise.finally(() => {
      const idx = waiters.indexOf(entry);
      if (idx >= 0) waiters.splice(idx, 1);
    });
  }
  let closingPromise: Promise<void> | undefined;
  function close() {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      closing = true;
      stop.abort();
      for (const waiter of waiters.splice(0)) waiter.abort(Error('Closed while waiting for executor callback'));
      const inventory = await readInventory(execRoot).catch(() => []);
      const remaining = await readProcessSnapshot(execRoot).catch(() => undefined);
      for (const entry of inventory) for (const original of [entry.agent, entry.proxy]) {
        const current = original && remaining?.get(original.pid);
        if (original && current && sameProcess(current, original)) {
          try { process.kill(original.pid, 'SIGKILL'); } catch {}
        }
      }
      for (const sock of vendorSockets) sock.destroy();
      vendorSockets.clear();
      await left?.close().catch(() => {}); await right?.close().catch(() => {});
      await host.close().catch(() => {}); await worker.close().catch(() => {});
      await Promise.all([server, guardian, vendorExitServer].map(s => new Promise<void>(r => s.close(() => r()))));
      fixture?.close();
      for (const child of hostProcesses.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const force = setTimeout(() => { // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
        for (const child of hostProcesses.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 1500);
      force.unref();
      try { await Promise.allSettled(hostProcesses.values()); } finally { clearTimeout(force); }
      hostProcesses.clear();
      proxyProcesses?.clear();
      for (const path of [root, sockets, hostSockets]) rmSync(path, { recursive: true, force: true });
    })();
    return closingPromise;
  }
  onTestFinished(close);
  try {
    for (const name of readdirSync(templateBin)) copyFileSync(join(templateBin, name), join(bin, name), constants.COPYFILE_FICLONE);
    const executable = join(bin, 'vendor');
    writeFileSync(join(execRoot, 'workspace-roots.json'), JSON.stringify([{ ownerDeviceId: execution.deviceId, rootId: 'builds', localPath: cwd }]));
    writeFileSync(join(execRoot, 'execution.json'), JSON.stringify({ accounts: { official: { executable, configDir, driverId: 'codex',
      driverVersion: 'observed-1', authMode: 'subscription', estimatedMicros: 5, windows: [],
      contextCapacity: { model: 'remote-model', contextTokens: 20000, outputReserveTokens: 1000, estimateMarginTokens: 500 } } } }));
    const exitSockPath = localIpcPath(sockets, 'v-exit.sock');
    writeFileSync(join(configDir, 'exit.sock.path'), exitSockPath);
    await Promise.all([once(guardian.listen(localIpcPath(sockets, 's.sock')), 'listening'),
      once(server.listen(localIpcPath(hostSockets, 'dispatch-host-process.sock')), 'listening'),
      once(vendorExitServer.listen(exitSockPath), 'listening')]);
    const holder = worker.options({ address: execution, mode: 'executor', kind: 'test' });
    right = createLanNode(executor, b, { ...trust(hostId, holder.remote), chunksReady: holder.chunksReady });
    const opts = host.options({ address: local, mode: 'world', kind: 'test' });
    left = createLanNode(hostId, a, { ...trust(executor, opts.remote), chunksReady: opts.chunksReady }, () => {
      const [client, server] = duplexPair(); right.acceptStream(server); return client;
    });
    await left.connect('wss://127.0.0.1', executor);
    fixture = remoteWorld(hostRoot, executor, {
      connect: (world, execution, accountRef, model, account) => call('connect', { world, execution, accountRef, model, account }),
      open(link, frame, context) { opens.push({ frame, context: context! }); return call('open', { link, frame, context }); },
      async lookup(link, original) {
        const found = await call('lookup', { link, original });
        lookups.push({ launchId: original.tree.launchId, found });
        return found;
      },
      release: (link, seat) => call('release', { link, seat }),
    }, seedDb);
  } catch (error) { await close(); throw error; }
  async function live(entry: { agent?: { pid: number }; proxy?: { pid: number } }) {
    const snapshot = await readProcessSnapshot(execRoot);
    return [entry.agent, entry.proxy].some(original => {
      const current = original && snapshot.get(original.pid);
      return !!current && sameProcess(current, original as Parameters<typeof sameProcess>[1]);
    });
  }
  async function waitTreeDead(entry: { agent?: { pid: number }; proxy?: { pid: number } }) {
    const waits: Promise<unknown>[] = [];
    if (entry.agent?.pid !== undefined) {
      const wait = vendorExits.get(entry.agent.pid);
      if (!wait) throw Error('waitTreeDead: unregistered agent pid ' + entry.agent.pid);
      waits.push(wait);
    }
    if (entry.proxy?.pid !== undefined) {
      const wait = proxyProcesses?.get(entry.proxy.pid);
      if (!wait) throw Error('waitTreeDead: unregistered proxy pid ' + entry.proxy.pid);
      waits.push(wait);
    }
    if (!waits.length) throw Error('waitTreeDead: entry has neither agent nor proxy pid');
    await Promise.all(waits);
  }
  const attemptOf = (open: Open) => open.frame.launch.permit.binding.round.attemptId;
  // A terminal either links its existing final speech or records a standalone
  // reply. Reading only the latter misses successful streamed continuations.
  function terminalReply(attemptId: string) {
    const link = fixture.row('execution.roundReplyLink', attemptId);
    const replies = fixture.rows('execution.finalEvidence').filter(row => row.value.kind === 'reply' &&
      row.value.round.attemptId === attemptId);
    if (!link) {
      expect(replies.length).toBeLessThanOrEqual(1);
      return replies[0]?.value.body;
    }
    expect(replies).toHaveLength(0);
    const speech = fixture.row('execution.finalEvidence', link.sourceId);
    expect(speech).toMatchObject({ round: { attemptId, role: { roleId: link.roleId } }, activity: { kind: 'speech' } });
    return speech.body;
  }
  return { fixture, opens, calls, lookups, callback, live, waitTreeDead, left, executor, execRoot, configDir, attemptOf, terminalReply,
    events(): Record<string, any>[] {
      const file = join(configDir, 'vendor-events');
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    },
    inventory: (): Promise<{ tree: { launchId: string }; agent: { pid: number }; proxy: { pid: number } }[]> => readInventory(execRoot),
    // The executor's own record of one launch, kept as evidence after rejection or retirement.
    launchRecord(launchId: string) {
      const dir = join(execRoot, 'peer-launches');
      return readdirSync(dir).filter(file => file.endsWith('.json')).map(file => JSON.parse(readFileSync(join(dir, file), 'utf8')))
        .find(record => record.launch.tree.launchId === launchId);
    },
    async settled(launchId: string) {
      await waitCheckpointSettled(join(execRoot, 'trees', launchId, 'driver.json'), stop.signal);
    },
    // Send one message and open its ordinary round through the formal entry. Wait for its terminal.
    async round(role: RoleAddress, body: string) {
      fixture.send(role, body);
      const count = opens.length;
      await fixture.drive(role);
      expect(opens).toHaveLength(count + 1);
      const opened = opens.at(-1)!, id = attemptOf(opened);
      await callback(v => v.launch.permit.binding.round.attemptId === id && (v.params?.report ?? v.params)?.kind === 'driver.terminal', 'terminal of ' + body);
      await waitCheckpointSettled(join(execRoot, 'trees', opened.frame.launch.tree.launchId, 'driver.json'), stop.signal);
      return { ...opened, id, reply: terminalReply(id) };
    },
    close,
  };
}
