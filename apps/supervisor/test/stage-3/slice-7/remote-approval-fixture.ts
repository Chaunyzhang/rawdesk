import { execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { duplexPair } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, vi } from 'vitest';
import { type PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { identity, trust } from '../task-17/lan-fixture.js';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import type { RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { readInventory } from '../../../src/inventory.js';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';

import { peerRoundRoute } from '../../../src/peer-round-route.js';
import type { PeerLaunch, PeerOpenContext } from '../../../src/peer-executor.js';

const hostProcesses = vi.hoisted(() => new Map<ChildProcess, Promise<unknown>>());

// This sandbox hides the boot UUID and global kernel limits. The native proxy and supervisor
// share the same deterministic boot ID. Peer PIDs, process snapshots, pipes and cwd are real.
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  const wrapped = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  Object.defineProperty(wrapped, promisify.custom, { value(file: string, args: string[], ...rest: unknown[]) {
    if (file === '/usr/sbin/sysctl') return Promise.resolve({ stdout: args[1] === 'kern.bootsessionuuid' ? 'fixture-boot' : '20000\n200000\n2000' });
    return Reflect.apply(run, undefined, [file, args, ...rest]);
  } });
  return { ...actual, execFile: wrapped, fork(...args: Parameters<typeof actual.fork>) {
    const child = actual.fork(...args);
    if (Array.isArray(args[1]) && args[1].includes('--shared-host')) hostProcesses.set(child, once(child,'exit'));
    return child;
  }, spawn: (...args: Parameters<typeof actual.spawn>) => {
    const options = args[2];
    if (typeof args[0] === 'string' && args[0].endsWith('/rawdesk-tree-proxy') && options?.env)
      options.env = { ...options.env, DYLD_INSERT_LIBRARIES: join(dirname(args[0]), 'boot-probe.dylib') };
    return actual.spawn(...args);
  } };
});

const memory = vi.hoisted(() => ({ available: 1024 ** 3 }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), freemem: () => memory.available }));
type Node = ReturnType<typeof createLanNode>;
function route(node: Node): ReturnType<Parameters<typeof peerRoundRoute>[2]> {
  return { live: node.live, chunk: (peer, gen, wire, bytes, signal) => node.request(peer, 'chunk', wire, bytes, signal, gen), request: (peer, gen, kind, wire, signal) => node.request(peer, kind, wire, undefined, signal, gen) };
}
export async function runRemoteApproval(scenario: string) {
  const driverId = scenario.startsWith('codex') ? 'codex' : scenario.startsWith('agy') ? 'agy' : 'claude';
  const native = driverId !== 'claude';
  const lostBefore = scenario === 'disconnected' || scenario === 'agy disconnect';
  const checkout = fileURLToPath(new URL('../../../../../', import.meta.url));
  const { companyForPeer } = await import(pathToFileURL(join(checkout, 'apps/engine/test/stage-3/task-17/company.ts')).href);
  const root = mkdtempSync(join(tmpdir(), 'rd-ap-')), hostRoot = join(root, 'company-device','instances','instance'), execRoot = join(root, 'executor-device','instances','blue');
  const cwd = join(execRoot, 'workspace'), accountRoot = join(execRoot, 'profile'), bin = join(execRoot, 'bin');
  for (const dir of [hostRoot, cwd, accountRoot, bin]) mkdirSync(dir, { recursive: true });
  const company = { deviceId: 'mac', instanceId: 'instance', companyId: 'studio' };
  const local = { deviceId: 'mac', instanceId: 'instance' }, execution = { deviceId: 'worker', instanceId: 'blue' };
  const a = identity(), b = identity();
  const owner: PeerIdentity = { mode: 'company', address: local, companyId: company.companyId, fingerprint: a.fingerprint };
  const executor: PeerIdentity = { mode: 'executor', address: execution, allowedCompanies: [company], fingerprint: b.fingerprint };
  const endpoint = { instanceRoot: execRoot, instanceId: execution.instanceId }, hostEndpoint = { instanceRoot: hostRoot, instanceId: local.instanceId };
  const sockets = socketDirectory(endpoint), guardian = createServer(peer => peer.end());
  const hostSockets = socketDirectory(hostEndpoint);
  const secretKey = 'RAWDESK_CREDENTIAL_' + createHash('sha256').update(JSON.stringify(['studio','a','worker','blue','sample'])).digest('hex');
  const originalSecret = process.env[secretKey];
  const launches: PeerLaunch[] = [];
  let left!: Node, right!: Node, fixture: ReturnType<typeof companyForPeer>;
  const hostRoute = peerRoundRoute(hostEndpoint, hostRoot, () => route(left)), execRoute = peerRoundRoute(endpoint, execRoot, () => route(right));

  const { approvalCompany } = await import(pathToFileURL(join(checkout, 'apps/engine/test/stage-3/task-19/company.ts')).href);
  let home: ReturnType<typeof approvalCompany>;
  const pending = Promise.withResolvers<string>(), ended = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const watcher = createServer(socket => { events.push('vendor replied'); socket.end(); answer.resolve(); });
  const answerPath = localIpcPath(sockets, 'answer.sock');
  writeFileSync(join(accountRoot, 'listener'), answerPath);
  const server = createServer(socket => {
    createInterface({ input: socket }).once('line', line => {
      const envelope = JSON.parse(line);
      if (envelope.approval) socket.end('{}\n');
      else void dispatch(envelope.peerExecution ?? envelope, socket, 'host-process');
    });
  });
  const holder = execRoute.options({ address: execution, mode: 'executor', kind: 'test' });
  const dispatch = hostRoute.companyDispatch(async (_company, _engine, value: any) => {
    if (value.method === 'peerDisconnected') {
      if (!home) return {};
      events.push('link closed');
      home.lost(execution, value.peer.connectionGeneration);
      events.push('home settled');
      disconnected.resolve();
      return {};
    }
    events.push(value.method === 'report' ? value.params.kind : value.method);
    let result;
    try { result = await fixture.callback(value.peer, value.launch, value.method, value.params); }
    catch (error) { failed.reject(error); throw error; }
    if (scenario === 'agy old host' && value.params?.kind === 'driver.commandCapabilities') {
      const { remoteApprovalVersion, ...previousReply } = result;
      expect(remoteApprovalVersion).toBe(1);
      return previousReply;
    }
    if (native && value.method === 'report' && value.params.kind === 'driver.approvalPending')
      pending.resolve(JSON.stringify([value.params.target.round.attemptId, 'action', value.params.sourceRef, value.params.toolCallId]));
    if (value.method === 'report' && value.params.kind === 'driver.terminal') ended.resolve();
    return result;
  }, local, () => ({ engineLaunchId: 'host-process' }));
  let expire = false, releases = 0;
  const events: string[] = [];
  let failure: unknown;
  const failed = Promise.withResolvers<never>();
  void failed.promise.catch(() => {});
  hostRoute.rpcWriter({ current: () => 'host-process', async call(_company, _launch, action, packet: any) {
    events.push(packet?.value?.method ?? action);
    if (action !== 'peerManagedTool') throw Error('Unexpected writer call');
    if (packet.value.method === 'record' && scenario === 'lost receipt' && packet.value.result.state === 'confirmed') {
      left.disconnect(executor); right.disconnect(owner);
      throw Error('Dropped original exit receipt');
    }
    const jump = expire && packet.value.method === 'admit' ? vi.spyOn(Date, 'now').mockReturnValue(packet.value.source.binding.expiresAtMs + 1) : undefined;
    try {
      const gate = await home.action(packet);
      if (gate?.kind === 'card' && gate.card.approval.state === 'pending') pending.resolve(packet.value.source.binding.actionId);
      if (gate?.kind === 'dispatch') releases++;
      return gate;
    } catch (error) { failure = error; failed.reject(error); throw error; }
    finally { jump?.mockRestore(); }
  } });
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
  async function expectExited(inventory: Awaited<ReturnType<typeof readInventory>>) {
    const remaining = await readProcessSnapshot(execRoot);
    for (const entry of inventory) {
      for (const original of [entry.proxy, entry.agent]) {
        const current = original && remaining.get(original.pid);
        expect(current && sameProcess(current, original!)).toBeFalsy();
      }
    }
  }
  try {
    const source = join(checkout, 'apps/supervisor/test/stage-2/task-wire');
    symlinkSync(join(checkout, 'apps/tree-proxy/target/release/rawdesk-tree-proxy'), join(bin,'rawdesk-tree-proxy'));
    execFileSync('xcrun', ['clang','-std=c17',join(checkout,'packages/process-platform/native/macos/process-identity.c'),'-lproc','-o',join(bin,'process-identity')]);
    execFileSync('xcrun', ['clang','-dynamiclib',join(source,'boot-probe.c'),'-o',join(bin,'boot-probe.dylib')]);
    writeFileSync(join(bin,'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(join(checkout,'apps/driver-host/target/src/main.js')).href) + ');');

    symlinkSync(join(checkout, 'apps/cli/target/src/main.js'), join(bin, 'cli.js'));
    const executable = join(bin, 'vendor');
    writeFileSync(executable, '#!' + process.execPath + '\n' + readFileSync(new URL(native ? './native-permission.cjs' : './approval-vendor.cjs', import.meta.url), 'utf8'), { mode: 0o700 });
    const git = (args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'fixture@example.invalid']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'commit.gpgsign', 'false']);
    writeFileSync(join(cwd, '.git/hooks/post-commit'), '#!/bin/sh\necho effect >> count\n', { mode: 0o700 });
    const driverVersion = native ? 'observed-1' : createRequire(join(checkout,'apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk').claudeDriverVersion;
    writeFileSync(join(execRoot,'workspace-roots.json'), JSON.stringify([{ ownerDeviceId: execution.deviceId, rootId: 'builds', localPath: cwd }]));
    writeFileSync(join(execRoot,'execution.json'), JSON.stringify({ accounts: { official: { executable, configDir: accountRoot, ...(driverId === 'agy' && { sharedRoot: accountRoot }),
      driverId, driverVersion, authMode: 'subscription', estimatedMicros: 5, windows: [],
      credentials: { a: { sample: 'SOURCE_ALLOWED' } }, resources: { a: [{ credentialRef: 'missing-browser', resourceKind: 'browserIdentity' }] } } } }));
    process.env[secretKey] = 'fixture-allowed';
    await Promise.all([once(watcher.listen(answerPath), 'listening'), once(guardian.listen(localIpcPath(sockets, 's.sock')),'listening'), once(server.listen(localIpcPath(hostSockets,'dispatch-host-process.sock')),'listening')]);
    right = createLanNode(executor, b, trust(owner, holder.remote!));
    left = createLanNode(owner, a, trust(executor, hostRoute.options({ address: local, mode: 'company', kind: 'test' }).remote!), () => {
      const [client, server] = duplexPair(); right.acceptStream(server); return client;
    });
    await left.connect('wss://127.0.0.1', executor);
    fixture = companyForPeer(hostRoot, executor, 2, {
      connect: (company: object, execution: object, accountRef: string, model: string, account: object) => call('connect', { company, execution, accountRef, model, account }),
      async open(link: { connectionGeneration: number }, frame: RemoteOpenRound, context: PeerOpenContext) {
        launches.push(frame.launch);
        return call('open', { link, frame, context });
      },
      lookup: (link: object, original: PeerLaunch) => call('lookup', { link, original }),
    }, driverId);

    home = approvalCompany(hostRoot, false, fixture.liveControls);
    expect(await home.rules(driverId === 'codex' ? 'item/commandExecution/requestApproval' : driverId === 'agy' ? 'shell' : 'git.commit')).toMatchObject({ status: 'applied' });
    await fixture.wake();
    const timeout = AbortSignal.timeout(8000);
    const overdue = new Promise<never>((_, reject) => timeout.addEventListener('abort', () => reject(Error('Missing original approval or vendor reply: ' + scenario + ' ' + events.join(',') + ' ' + (existsSync(join(accountRoot, 'answer')) ? readFileSync(join(accountRoot,'answer'),'utf8') : ''))), { once: true }));
    void overdue.catch(() => {});
    if (!launches.length) throw Error('No remote launch registered: ' + JSON.stringify(fixture.row('occupancy.accountStatus', fixture.account)));
    const wait = <T>(promise: Promise<T>) => Promise.race([promise, overdue, failed.promise]);
    const id = await wait(pending.promise);
    const launch = launches[0]!;
    if (scenario !== 'agy old host') expect(home.card(id).approval.state).toBe('pending');
    if (scenario === 'approved') {
      expect(await home.publicCard(id, pathToFileURL(join(checkout, 'apps/engine/target/src/main.js'))))
        .toMatchObject({ approval: { state: 'pending' }, action: { binding: { execution } } });
    }
    const notify = () => call('approval', { company, execution, query: { actionId: id, changed: true } });
    if (scenario === 'expired') { expire = true; await notify(); }
    else if (lostBefore) {
      const signedBeforeLoss = home.decision(id);
      left.disconnect(executor); right.disconnect(owner); await wait(disconnected.promise);
      expect(await home.send(signedBeforeLoss)).toMatchObject({ status: 'failed' });
    }
    else if (scenario !== 'agy old host') {
      const command = home.decision(id, scenario === 'rejected' ? '这次提交先留在工作区' : undefined);
      expect(await home.send(command)).toMatchObject({ status: 'applied' });
      if (scenario === 'approved') { await home.send(command); await notify(); }
    }
    await wait(answer.promise);
    const response = JSON.parse(readFileSync(join(accountRoot, 'answer'), 'utf8'));
    const applied = scenario === 'approved' || scenario === 'lost receipt' || scenario === 'codex approve';
    expect(response.decision, JSON.stringify(response)).toBe(applied ? 'allow' : 'deny');
    expect(releases).toBe(applied && !native ? 1 : 0);
    if (scenario === 'lost receipt' || lostBefore) {
      await wait(disconnected.promise);
      expect((await readProcessSnapshot(execRoot)).has(response.pid)).toBe(true);
      const card = home.card(id);
      if (scenario === 'lost receipt') {
        expect(card.result?.state).toBe('unknown');
        expect(fixture.row('owner-inbox.item', card.approval.itemId).status).toBe('open');
      } else {
        expect(card.approval.state).toBe('requestClosed');
        if (driverId === 'claude') {
          const state = JSON.parse(readFileSync(join(execRoot, 'trees', launch.tree.launchId, 'driver.json'), 'utf8'));
          expect(state.active?.live.pendingRequests ?? []).toHaveLength(0);
          expect(state.reports.some((r: { report: { outcome?: string } }) => r.report.outcome === 'disconnected')).toBe(true);
        }
      }
      await left.connect('wss://127.0.0.1', executor);
      home.reconnect(execution, left.live(execution)!.connectionGeneration);
    } else await wait(ended.promise);
    if (scenario === 'codex approve') {
      // This vendor returns no tool result. Its permission response and terminal cannot prove the effect.
      expect((await home.check(id)).state).toBe('unknown');
      expect(fixture.row('owner-inbox.item', home.card(id).approval.itemId).status).toBe('open');
    }
    if (scenario === 'agy old host') expect(home.card(id).approval.state).toBe('requestClosed');
    if (scenario === 'expired') expect(home.card(id).approval.state).toBe('expired');
    if (scenario === 'rejected') {
      expect(response.reason).toBe('这次提交先留在工作区');
      expect(home.card(id).decision.reason).toBe(response.reason);
    }
    if (applied && !native) {
      expect(await home.check(id)).toMatchObject({ state: 'confirmed' });
      expect(await home.check(id)).toMatchObject({ state: 'confirmed' });
    }
    const counter = join(cwd, 'count');
    const count = existsSync(counter) ? readFileSync(counter, 'utf8').trim().split('\n').length : 0;
    expect(count).toBe(applied ? 1 : 0);
    expect(failure).toBeUndefined();
    const inventory = await readInventory(execRoot);
    await call('release', { company, execution, seat: { ...launch.permit.binding.round, execution, trees: [launch.tree] } });
    await expectExited(inventory);
  } finally {
    memory.available = 1024 ** 3;
    watcher.close();
    if (left && !left.live(execution)) await left.connect('wss://127.0.0.1', executor).catch(() => {});
    const remainingTrees = await readInventory(execRoot);
    for (const launch of launches) {
      await call('release', { company, execution, seat: { ...launch.permit.binding.round, execution, trees: [launch.tree] } }).catch(() => {});
    }

    if (originalSecret === undefined) delete process.env[secretKey]; else process.env[secretKey] = originalSecret;
    await left?.close(); await right?.close();
    execRoute.close(); hostRoute.close();
    await Promise.all([guardian,server].map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
    home?.close(); fixture?.close();
    // Only children forked by this fixture. Proxies and official CLIs are retired by verified tree identity above.
    for (const child of hostProcesses.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(hostProcesses.values());
    hostProcesses.clear();
    try { await expectExited(remainingTrees); }
    finally { for (const dir of [sockets,hostSockets,root]) rmSync(dir, { recursive: true, force: true }); }
  }
}
