import { installApprovalPrograms } from '../slice-7/approval-programs.js';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { duplexPair } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { type PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { identity, trust } from '../task-17/lan-fixture.js';
import { challengeTree } from '../../../src/control.js';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import type { RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { readInventory } from '../../../src/inventory.js';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import * as peerHost from '../../../src/peer-host.js';
import { SharedTreePeer } from '../../../src/shared-tree-peer.js';
import { HostPool } from '../../../src/host-pool.js';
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
    if (process.platform === 'darwin' && file === '/usr/sbin/sysctl') return Promise.resolve({ stdout: args[1] === 'kern.bootsessionuuid' ? 'fixture-boot' : '20000\n200000\n2000' });
    return Reflect.apply(run, undefined, [file, args, ...rest]);
  } });
  return { ...actual, execFile: wrapped, fork(...args: Parameters<typeof actual.fork>) {
    const child = actual.fork(...args);
    if (Array.isArray(args[1]) && args[1].includes('--shared-host')) hostProcesses.set(child, once(child,'exit'));
    return child;
  }, spawn: (...args: Parameters<typeof actual.spawn>) => {
    const options = args[2];
    if (process.platform === 'darwin' && typeof args[0] === 'string' && args[0].endsWith('/rawdesk-tree-proxy') && options?.env)
      options.env = { ...options.env, DYLD_INSERT_LIBRARIES: join(dirname(args[0]), 'boot-probe.dylib') };
    const child = actual.spawn(...args);
    if (process.platform === 'win32' && args[0] === process.execPath && Array.isArray(args[1]) && args[1].includes('--shared-host'))
      hostProcesses.set(child, once(child, 'exit'));
    return child;
  } };
});

const memory = vi.hoisted(() => ({ available: 1024 ** 3 }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), freemem: () => memory.available }));
type Node = ReturnType<typeof createLanNode>;
function route(node: Node): ReturnType<Parameters<typeof peerRoundRoute>[2]> {
  return { live: node.live, request: (peer, gen, kind, wire, signal) => node.request(peer, kind, wire, undefined, signal, gen) };
}
it.each(['codex', 'claude-js', 'claude-native'])('opens %s on its original executor tree', async scenario => {
  const claude = scenario.startsWith('claude');
  const driverId = claude ? 'claude' : 'codex';
  const checkout = fileURLToPath(new URL('../../../../../', import.meta.url));
  const { companyForPeer } = await import(pathToFileURL(join(checkout, 'apps/engine/test/stage-3/task-17/company.ts')).href);
  const root = mkdtempSync(join(tmpdir(), 'rd-p-')), hostRoot = join(root, 'company-device','instances','instance'), execRoot = join(root, 'executor-device','instances','blue');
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
  const recoveryProbes: string[] = [];
  const server = createServer(socket => {
    const line = createInterface({ input: socket });
    line.once('line', value => { line.close();
      const envelope = JSON.parse(value);
      const request = envelope.peerExecution ?? envelope;
      if (request.probe?.recovery) recoveryProbes.push(request.probe.session.round.attemptId);
      void dispatch(request, socket, 'host-process'); });
  });
  const pending: { link: { connectionGeneration: number }; frame: RemoteOpenRound; context: PeerOpenContext }[] = [];
  let completed = Promise.withResolvers<void>();
  let revokeBeforeInput = false, cancellingQueue = false, controlAcks = 0;
  const queued = Promise.withResolvers<string>();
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
  const refused = Promise.withResolvers<void>();
  void refused.promise.catch(() => {});
  let callbackError: unknown;
  const dispatch = hostRoute.companyDispatch(async (_company, launch, value: any) => {
    try {
      const { round } = value.launch.permit.binding;
      if (value.method === 'consume') {
        expect(fixture.row('execution.send', round.attemptId).identity.tree).toEqual(value.launch.tree);
        expect(fixture.row('budget.permitUse', value.launch.permit.permitId)).toBeUndefined();
        if (revokeBeforeInput) fixture.grant(false);
      }
      const result = await fixture.callback(value.peer, value.launch, value.method, value.params);
      if ((value.method === 'consume' && result === 'consumed') || (value.method === 'failed' && !value.params.uncertain)) {
        expect.soft(fixture.row('owner-inbox.item', fixture.invalidReportItemId(round.attemptId))?.status).toBe('resolved');
      }
      if (value.params?.kind === 'driver.roundOpenedV2' || value.params?.kind === 'driver.roundOpened')
        expect.soft(fixture.liveControls.has(round.role.roleId)).toBe(false);
      if (value.params?.kind === 'driver.controlResponse') {
        expect(result.kind).toBe('driver.reportAck');
        controlAcks++;
      }
      if (value.method === 'report' && value.params.kind === 'driver.consumed') completed.resolve();
      if (value.method === 'credentials' && result.environment.SOURCE_ALLOWED) {
        expect(fixture.audits(round.attemptId)).toContain('effectUnknown');
        expect(fixture.audits(round.attemptId)).not.toContain('injected');
      }
      if (value.method === 'confirm' && value.params.names.includes('SOURCE_ALLOWED')) {
        expect(fixture.audits(round.attemptId)).toContain('injected');
        expect(fixture.audits(round.attemptId)).not.toContain('effectUnknown');
      }
      if (value.method === 'failed') {
        if (cancellingQueue && !value.params.uncertain) return result;
        if (revokeBeforeInput && value.params.uncertain === false) refused.resolve();
        else completed.reject(Error('Driver reported failed admission'));
      }
      return result;
    } catch (error) { callbackError = error; completed.reject(error); refused.reject(error); throw error; }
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
  try {
    const source = join(checkout, 'apps/supervisor/test/stage-2/task-wire');
    installApprovalPrograms(checkout, bin);
    writeFileSync(join(bin,'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(join(checkout,'apps/driver-host/target/src/main.js')).href) + ');');
    const wrapped = process.platform === 'win32' && scenario !== 'claude-js';
    const executable = join(bin, scenario === 'claude-js' ? 'cli.js' : wrapped ? 'vendor.exe' : 'vendor');
    writeFileSync(wrapped ? join(bin, 'vendor.cjs') : executable, '#!' + process.execPath + '\n' + readFileSync(join(source, claude ? 'claude-account.cjs' : 'vendor.cjs'), 'utf8'), { mode: 0o700 });
    const driverVersion = claude ? createRequire(join(checkout,'apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk').claudeDriverVersion : 'observed-1';
    writeFileSync(join(execRoot,'workspace-roots.json'), JSON.stringify([{ ownerDeviceId: execution.deviceId, rootId: 'builds', localPath: cwd }]));
    writeFileSync(join(execRoot,'execution.json'), JSON.stringify({ accounts: { official: { executable, configDir: accountRoot,
      driverId, driverVersion, authMode: 'subscription', estimatedMicros: 5, windows: [],
      credentials: { a: { sample: 'SOURCE_ALLOWED' } }, resources: { a: [{ credentialRef: 'missing-browser', resourceKind: 'browserIdentity' }] } } } }));
    process.env[secretKey] = 'fixture-allowed';
    await Promise.all([once(guardian.listen(localIpcPath(sockets, 's.sock')),'listening'), once(server.listen(localIpcPath(hostSockets,'dispatch-host-process.sock')),'listening')]);
    right = createLanNode(executor, b, trust(owner, holder.remote!));
    left = createLanNode(owner, a, trust(executor, hostRoute.options({ address: local, mode: 'company', kind: 'test' }).remote!), () => {
      const [client, server] = duplexPair(); right.acceptStream(server); return client;
    });
    await left.connect('wss://127.0.0.1', executor);
    fixture = companyForPeer(hostRoot, executor, 2, {
      connect: (company: object, execution: object, accountRef: string, model: string, account: object) => call('connect', { company, execution, accountRef, model, account }),
      async open(link: { connectionGeneration: number }, frame: RemoteOpenRound, context: PeerOpenContext) {
        if (recoveryProbes.length && launches.length === 1)
          expect(fixture.row('occupancy.accountStatus', fixture.account)?.state).toBe('available');
        pending.push({ link, frame, context });
        launches.push(frame.launch);
        const receipt = await call('open', { link, frame, context });
        expect(receipt.state).toBe('accepted');
        expect(await call('open', { link, frame, context })).toEqual(receipt);
        throw Error('Dropped acknowledgement after durable registration');
      },
      lookup: (link: object, original: PeerLaunch) => call('lookup', { link, original }),
    }, driverId);
    for (const allowed of (claude ? [true] : [true,false])) {
      completed = Promise.withResolvers<void>();
      void completed.promise.catch(() => {});
      if (!allowed) fixture.grant(false);
      await fixture.wake();
      const launch = launches.at(-1)!;
      expect(launch).toBeDefined();
      const deadline = setTimeout(() => completed.reject(Error('No consumed report after durable registration')), 8000);
      try { await completed.promise; } finally { clearTimeout(deadline); }
      expect(callbackError).toBeUndefined();
      expect(fixture.row('budget.permitUse', launch.permit.permitId)).toMatchObject({ attemptId: launch.permit.binding.round.attemptId });
      expect(fixture.row('execution.send', launch.permit.binding.round.attemptId).identity.tree).toEqual(launch.tree);
      if (claude) {
        expect(controlAcks).toBeGreaterThan(0);
        const prompts = readFileSync(join(accountRoot,'prompts'),'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(prompts).toHaveLength(1);
        expect(await admittedPid(prompts[0].pid)).toBe(fixture.row('execution.send', launch.permit.binding.round.attemptId).identity.agent.pid);
        await fixture.probes.pending(launch.permit.binding.round.role.roleId);
        const inventory = await readInventory(execRoot);
        expect(inventory).toHaveLength(1);
        const seat = { ...launch.permit.binding.round, execution, trees: [launch.tree] };
        expect(await call('release', { company, execution, seat })).toEqual({ released: seat });
        expect(await holder.metrics!()).toMatchObject({ activeSessions: 0, reservedBytes: 0, queuedLaunchIds: [] });
        await expectExited(inventory);
        return;
      }
      const inputs = readFileSync(join(cwd, 'vendor-inputs'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(inputs).toHaveLength(allowed ? 1 : 2);
      expect(inputs.at(-1).grants).toEqual([allowed,false]);
      if (allowed) {
        const session = fixture.row('execution.vendorRound', launch.permit.binding.round.attemptId);
        const account = pending.at(-1)!.context.account;
        await fixture.probes.pending(session.round.role.roleId);
        expect(fixture.row('execution.accountAnchor', account.accountRef)).toMatchObject({ registration: account.registration });
        expect(await holder.metrics!({ ...company, companyId: 'other' })).toMatchObject({ logins: [] });
        expect(await holder.metrics!(company)).toMatchObject({ logins: [{ accountRef: account.accountRef, driverId: 'codex', state: 'loggedIn' }] });
        writeFileSync(join(accountRoot,'fixture-login'), '');
        fixture.probes.observe(session);
        await fixture.probes.pending(session.round.role.roleId);
        expect(fixture.row('occupancy.accountStatus', fixture.account)).toMatchObject({ state: 'loginRequired' });
        rmSync(join(accountRoot,'fixture-login'));
      } else {
        expect(recoveryProbes).toContain(launches[0]!.permit.binding.round.attemptId);
      }
      expect(await admittedPid(inputs.at(-1).pid)).toBe(fixture.row('execution.send', launch.permit.binding.round.attemptId).identity.agent.pid);
      expect(await call('lookup', { link: pending.at(-1)!.link, original: launch })).toEqual({ launch, state: 'accepted' });
      expect(fixture.audits(launch.permit.binding.round.attemptId).includes('injected')).toBe(allowed);
      const settings = readFileSync(join(cwd,'session-settings'), 'utf8').trim().split('\n').at(-1)!;
      expect(settings).toContain('missing-browser');
      expect(settings).toContain('尚无浏览实例运行时');
    }
    memory.available = 0;
    cancellingQueue = true;
    await fixture.wake();
    const waiting = launches.at(-1)!;
    expect(await queued.promise).toBe(waiting.tree.launchId);
    expect(await holder.metrics!()).toMatchObject({ activeSessions: 2, queuedLaunchIds: [waiting.tree.launchId] });
    expect(fixture.row('budget.permitUse',waiting.permit.permitId)).toBeUndefined();
    const seat = { ...waiting.permit.binding.round, execution, trees: [waiting.tree] };
    await call('release', { company, execution, seat });
    expect(fixture.row('budget.reservation',waiting.permit.intentId).state).toBe('released');
    expect(await holder.metrics!()).toMatchObject({ activeSessions: 2, queuedLaunchIds: [], reservedBytes: 0 });
    memory.available = 1024 ** 3;
    cancellingQueue = false;
    fixture.grant(true);
    revokeBeforeInput = true;
    await fixture.wake();
    const revoked = launches.at(-1)!;
    const deadline = setTimeout(() => refused.reject(Error('Missing pre-input rejection')), 8000);
    try { await refused.promise; } finally { clearTimeout(deadline); }
    expect(fixture.row('budget.reservation', revoked.permit.intentId).state).toBe('released');
    expect(fixture.row('budget.permitUse', revoked.permit.permitId)).toBeUndefined();
    expect(await holder.metrics!()).toMatchObject({ activeSessions: 2, queuedLaunchIds: [] });
    const original = pending[0]!;
    await left.connect('wss://127.0.0.1', executor);
    const generation = left.live(execution)!.connectionGeneration;
    expect(generation).toBeGreaterThan(original.link.connectionGeneration);
    await expect(call('open', original)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
    const link = { ...original.link, connectionGeneration: generation };
    await expect(call('open', { ...original, link })).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(await call('lookup', { link, original: original.frame.launch })).toEqual({ state: 'accepted', launch: original.frame.launch });
    expect(readFileSync(join(cwd,'vendor-inputs'), 'utf8').trim().split('\n')).toHaveLength(2);
    const inventory = await readInventory(execRoot);
    const firstTree = inventory.find(entry => entry.tree.launchId === original.frame.launch.tree.launchId)!;
    const challenge = { tree: firstTree.tree, kind: 'tree.challenge' as const, challenge: randomUUID(),
      header: { ...original.frame.launch.header, requestId: randomUUID(), connectionGeneration: generation } };
    const reply = await challengeTree(firstTree.controlSocket, challenge);
    expect(reply.challenge).toBe(challenge.challenge);
    expect(reply.agent).toEqual(firstTree.agent);
    for (const launch of launches) {
      const seat = { ...launch.permit.binding.round, execution, trees: [launch.tree] };
      expect(await call('release', { company, execution, seat })).toEqual({ released: seat });
    }
    expect(await holder.metrics!()).toMatchObject({ activeSessions: 0, reservedBytes: 0, queuedLaunchIds: [] });
    await expectExited(inventory);
    for (const path of [hostRoot, join(execRoot,'peer-launches'), join(execRoot,'tree-inventory')]) {
      for (const file of readdirSync(path, { withFileTypes: true }).filter(f => f.isFile()))
        expect(readFileSync(join(path,file.name)).includes(Buffer.from('fixture-allowed'))).toBe(false);
    }
    await expect(call('open', { link, frame: null, context: {} })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    await expect(call('accountProbe', { company, execution, probe: {} })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    await expect(call('connect', { company, execution, account: {} })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(readdirSync(execRoot).some(name => /compan|sqlite/.test(name))).toBe(false);
    expect(launches[0]!.tree.launchId).not.toBe(launches[1]!.tree.launchId);
  } finally {
    memory.available = 1024 ** 3;
    pool.mockRestore();
    for (const launch of launches) {
      await call('release', { company, execution, seat: { ...launch.permit.binding.round, execution, trees: [launch.tree] } }).catch(() => {});
    }
    retire.mockRestore();
    watchHost.mockRestore();
    if (originalSecret === undefined) delete process.env[secretKey]; else process.env[secretKey] = originalSecret;
    await left?.close(); await right?.close();
    await execRoute.close(); await hostRoute.close();
    await Promise.all([guardian,server].map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
    fixture?.close();
    // Only children forked by this fixture. Proxies and official CLIs are retired by verified tree identity above.
    for (const child of hostProcesses.keys()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(hostProcesses.values());
    hostProcesses.clear();
    for (const dir of [sockets,hostSockets,root]) rmSync(dir, { recursive: true, force: true });
  }
}, 25_000);
