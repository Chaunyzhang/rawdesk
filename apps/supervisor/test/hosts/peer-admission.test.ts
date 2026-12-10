import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import { appendFile, link as linkFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import * as hostPlatform from '../../src/host-platform.js';
import { peerExecutor } from '../../src/peer-executor.js';
import { officialPeerHost } from '../../src/peer-host.js';
import * as probeProcess from '../../src/probe-process.js';
import * as startTreeMod from '../../src/start-tree.js';
import { originalRound } from '../support/original-round.js';

const launchState = {
  scriptEntryWithNode: true,
  started: [] as Array<Record<string, unknown>>,
  nextCarrier: undefined as undefined | ((message: Record<string, any>, reply: (msg: object) => void, close: () => void) => void),
};

beforeEach(() => {
  vi.spyOn(hostPlatform, 'forkDriverHost').mockImplementation(() => {
    const events = new EventEmitter();
    const carrier = Object.assign(events, {
      pid: process.pid,
      connected: true,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      unref: vi.fn(),
      disconnect() {
        if (!this.connected) return;
        this.connected = false;
        events.emit('disconnect');
      },
      kill() {
        if (this.exitCode !== null) return true;
        this.exitCode = 0;
        this.connected = false;
        queueMicrotask(() => events.emit('exit', 0, null));
        return true;
      },
      send(packet: Record<string, any>) {
        if (packet?.message?.method === 'releaseSession') {
          queueMicrotask(() => carrier.kill());
          return true;
        }
        launchState.nextCarrier?.(packet, msg => queueMicrotask(() => carrier.emit('message', { treeId: packet.treeId, message: msg })), () => carrier.kill());
        return true;
      },
    });
    return carrier as never;
  });
  vi.spyOn(probeProcess, 'runExecFile').mockImplementation((async (program: string, argsOrOpts: readonly string[] | object = []) => {
    const args = Array.isArray(argsOrOpts) ? argsOrOpts : [];
    if (program === '/usr/sbin/sysctl') return { stdout: args.includes('-n') ? '1024 4096 100' : 'boot', stderr: '' };
    if (program.endsWith('/bin/process-identity')) {
      return { stdout: args.includes('--count') ? '10' : JSON.stringify([{
        pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1, rssBytes: 1024,
      }]), stderr: '' };
    }
    return { stdout: JSON.stringify({ sharedHost: true, scriptEntryWithNode: launchState.scriptEntryWithNode }), stderr: '' };
  }) as never);
  vi.spyOn(processIdentity, 'bootId').mockResolvedValue('boot');
  vi.spyOn(processIdentity, 'readProcessSnapshot').mockResolvedValue(new Map([[process.pid, {
    pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1,
  }]]));
  vi.spyOn(startTreeMod, 'startTree').mockImplementation(async (request, expected, host) => {
    launchState.started.push(JSON.parse(host.environment.RAWDESK_TREE_LAUNCH!));
    return {
      kind: 'tree.identity',
      tree: request.tree,
      header: { ...expected, sender: expected.receiver, receiver: expected.sender },
      challenge: request.challenge,
      bootId: 'boot',
      executableDigest: '0'.repeat(64),
      fileDescriptorLimit: 1024,
      unconfirmedBytes: 0,
      positions: [],
      proxy: { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1 },
      agent: { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1 },
    };
  });
});

afterEach(() => { vi.restoreAllMocks(); });

it('registers one launch before acknowledgement and keeps the original input across concurrent replay and reconnect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-peer-'));
  const { frame, link, context } = originalRound();
  const cwd = join(root, 'work');
  const admitted = Promise.withResolvers<void>(), sent = Promise.withResolvers<void>();
  const connection = new AbortController();
  let starts = 0, consumption = 0;
  try {
    await mkdir(cwd);
    const executor = peerExecutor(root, link.execution, async (f, _context, signal, report) => {
      starts++;
      await admitted.promise;
      signal.throwIfAborted();
      await report('consume', f.launch.permit);
      await appendFile(join(cwd, 'inputs'), JSON.stringify(f.inputs) + '\n');
      sent.resolve();
    });
    const callback = async () => { consumption++; return 'consumed'; };
    const open = () => executor.open(link, frame, context, connection.signal, callback);
    const [one, duplicate] = await Promise.all([open(), open()]);
    expect([one, duplicate]).toEqual(Array(2).fill({ state: 'accepted', launch: frame.launch }));
    expect(executor.pending()).toEqual([frame.launch.tree.launchId]);
    expect(consumption).toBe(0);
    expect(await executor.lookup(link, frame.launch)).toEqual(one);
    admitted.resolve();
    await sent.promise;
    const next = { ...link, connectionGeneration: link.connectionGeneration + 1 };
    await expect(executor.open(next, frame, context, connection.signal, callback)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(await executor.lookup(next, frame.launch)).toEqual(one);
    expect(starts).toBe(1);
    expect(consumption).toBe(1);
    expect((await readFile(join(cwd, 'inputs'), 'utf8')).trim().split('\n')).toHaveLength(1);
    expect(await readdir(root)).toEqual(expect.arrayContaining(['work', 'peer-launches']));
    expect((await readdir(root)).some(name => name.includes('world'))).toBe(false);
    const restarted = peerExecutor(root, link.execution, async () => { throw Error('Unexpected relaunch'); });
    expect(await restarted.lookup(next, frame.launch)).toEqual(one);
  } finally { admitted.resolve(); connection.abort(); await rm(root, { recursive: true, force: true }); }
});

it.each(['release', 'disconnect', 'failure', 'startup deadline'])('releases an unspent queued launch on %s', async cause => {
  const root = await mkdtemp(join(tmpdir(), 'rd-peer-'));
  const { frame, context, link } = originalRound();
  const connection = new AbortController(), failed = Promise.withResolvers<void>(), idle = Promise.withResolvers<void>();
  let occupied = 0;
  try {
    const executor = peerExecutor(root, link.execution, async (_f, _c, signal) => {
      occupied++;
      try {
        if (cause === 'release' || cause === 'disconnect') await once(signal, 'abort');
        if (cause === 'startup deadline') throw new DOMException('Startup deadline', 'TimeoutError');
        throw Error('Interrupted before input');
      } finally { occupied--; idle.resolve(); }
    });
    await executor.open(link, frame, context, connection.signal, async method => {
      if (method === 'failed') failed.resolve();
    });
    const seat = { ...frame.launch.permit.binding.round, execution: link.execution, trees: [frame.launch.tree] };
    if (cause === 'release') await executor.release(link, seat, async () => {});
    else if (cause === 'disconnect') connection.abort();
    await idle.promise;
    if (cause !== 'disconnect') await failed.promise;
    await executor.release(link, seat, async () => {});
    expect(occupied).toBe(0);
    expect(executor.pending()).toEqual([]);
    expect(await executor.lookup(link, frame.launch)).toMatchObject({ state: 'rejected', rejection: { dispatch: 'notSent' } });
  } finally { connection.abort(); await rm(root, { recursive: true, force: true }); }
});

async function runHostLaunchAdmission({ executableName, scriptEntryWithNode, launchCommand, launchArgsFor }: {
  executableName: string;
  scriptEntryWithNode: boolean;
  launchCommand: string | ((executable: string) => string);
  launchArgsFor: (executable: string) => string[];
}) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'rd-k288a-')));
  const { frame, link, context } = originalRound();
  const root = join(scratch, 'instances', link.execution.instanceId);
  const versionRoot = join(scratch, 'version');
  const work = join(scratch, 'work'), executable = join(scratch, executableName);
  await Promise.all([
    mkdir(join(root, 'cfg'), { recursive: true }),
    mkdir(versionRoot, { recursive: true }),
    mkdir(work, { recursive: true }),
  ]);
  const sockets = socketDirectory({ instanceId: link.execution.instanceId, instanceRoot: root });
  await writeFile(executable, '');
  const lockHelper = nativeProgram(versionRoot);
  await mkdir(dirname(lockHelper), { recursive: true });
  const builtHelper = nativeProgram();
  if (process.platform === 'win32') await linkFile(builtHelper, lockHelper).catch((e: NodeJS.ErrnoException) => e.code === 'EXDEV' ? undefined : Promise.reject(e));
  else await symlink(builtHelper, lockHelper);
  await writeFile(join(versionRoot, 'bin', 'cli.js'), '');
  await writeFile(join(root, 'workspace-roots.json'), JSON.stringify([
    { rootId: frame.launch.workspace.rootId, ownerDeviceId: link.execution.deviceId, localPath: work },
  ]));
  await writeFile(join(root, 'execution.json'), JSON.stringify({
    accounts: {
      [context.account.registration.configRef]: {
        driverId: context.account.registration.driverId,
        configDir: join(root, 'cfg'),
        executable,
        driverVersion: frame.launch.permit.binding.driverVersion,
        estimatedMicros: 1,
        windows: [],
        authMode: context.account.registration.authMode,
      },
    },
  }));

  const treeSockets = join(sockets, frame.launch.tree.launchId);
  await mkdir(treeSockets, { recursive: true });
  const urlServer = createServer(sock => sock.end('http://127.0.0.1:4321/mcp-secret\n'));
  await new Promise<void>(resolve => urlServer.listen(localIpcPath(treeSockets, 'm-url.sock'), resolve));

  launchState.scriptEntryWithNode = scriptEntryWithNode;
  launchState.started = [];
  const callbacks: string[] = [];
  const launchErrors: string[] = [];
  const settled = Promise.withResolvers<void>();
  const connection = new AbortController();

  const trace: string[] = [];
  let openCwd = '';
  launchState.nextCarrier = (packet, reply) => {
    const msg = packet?.message;
    if (!msg) return;
    trace.push(msg.method ?? msg.id ?? JSON.stringify(msg));
    if (msg.method === 'open') {
      openCwd = msg.cwd;
      reply({ method: 'credentials', id: 'cred-1', params: { driverLaunchId: 'drv-1' } });
    } else if (msg.id === 'cred-1') {
      const command = typeof launchCommand === 'function' ? launchCommand(executable) : launchCommand;
      reply({
        method: 'launch',
        id: 'launch-1',
        params: { command, args: launchArgsFor(executable), cwd: openCwd, env: msg.result?.environment ?? {} },
      });
    } else if (msg.id === 'launch-1') {
      if (msg.error) launchErrors.push(msg.error);
      else reply({ method: 'consume', id: 'cons-1', params: frame.launch.permit });
    } else if (msg.id === 'cons-1') {
      reply({ method: 'opened' });
    }
  };

  try {
    const host = officialPeerHost(root, link.execution, versionRoot, sockets);
    const executor = peerExecutor(root, link.execution, async (...args) => {
      await host.run(...args);
      settled.resolve();
    }, host);
    const receipt = await executor.open(link, frame, context, connection.signal, async method => {
      callbacks.push(method);
      if (method === 'failed') settled.resolve();
      if (method === 'credentials') return { status: 'ready', environment: {}, missing: [], held: [] };
      if (method === 'consume') return 'consumed';
      return {};
    });
    await settled.promise;
    const lookup = await executor.lookup(link, frame.launch);
    const seat = { ...frame.launch.permit.binding.round, execution: link.execution, trees: [frame.launch.tree] };
    await executor.release(link, seat, launch => host.retire(launch));
    return { receipt, lookup, callbacks, launchErrors, started: [...launchState.started] };
  } finally {
    connection.abort();
    await new Promise<void>(resolve => urlServer.close(() => resolve()));
    await rm(sockets, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

it('starts a remote JS entry through node when the driver declares it', async () => {
  const result = await runHostLaunchAdmission({
    executableName: 'claude-entry.mjs',
    scriptEntryWithNode: true,
    launchCommand: 'node',
    launchArgsFor: executable => [executable, '--headless'],
  });
  expect(result.receipt.state).toBe('accepted');
  expect(result.launchErrors).toEqual([]);
  expect(result.callbacks).toContain('confirm');
  expect(result.started[0]?.command).toBe(process.execPath);
});

it('admits an official executable directly without script-entry wrapping', async () => {
  const native = await runHostLaunchAdmission({
    executableName: 'claude',
    scriptEntryWithNode: false,
    launchCommand: executable => executable,
    launchArgsFor: () => ['--headless'],
  });
  expect(native.receipt.state).toBe('accepted');
  expect(native.launchErrors).toEqual([]);
  expect(native.started).toHaveLength(1);
});

it('rejects a JS entry with node when the driver forbids script-entry wrapping', async () => {
  const disallowed = await runHostLaunchAdmission({
    executableName: 'claude-entry.mjs',
    scriptEntryWithNode: false,
    launchCommand: 'node',
    launchArgsFor: executable => [executable],
  });
  expect(disallowed.started).toEqual([]);
  expect(disallowed.launchErrors).toEqual(['Remote driver request failed']);
  expect(disallowed.lookup).toMatchObject({ state: 'rejected', rejection: { dispatch: 'notSent' } });
});

it('rejects an unauthorized interpreter command for a JS entry', async () => {
  const rejected = await runHostLaunchAdmission({
    executableName: 'claude-entry.mjs',
    scriptEntryWithNode: true,
    launchCommand: 'python',
    launchArgsFor: executable => [executable],
  });
  expect(rejected.started).toEqual([]);
  expect(rejected.launchErrors).toEqual(['Remote driver request failed']);
  expect(rejected.lookup).toMatchObject({ state: 'rejected', rejection: { dispatch: 'notSent' } });
});
