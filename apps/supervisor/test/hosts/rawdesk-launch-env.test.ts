import { chmod, link as linkFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { managedCliPath, managedCliPathFromSearchPath } from '@rawdesk/process-platform/managed-cli';
import { holderLaunchMessages } from '../../src/host-messages.js';
import * as hostPlatform from '../../src/host-platform.js';
import { peerExecutor } from '../../src/peer-executor.js';
import { officialPeerHost } from '../../src/peer-host.js';
import * as probeProcess from '../../src/probe-process.js';
import * as startTreeMod from '../../src/start-tree.js';
import { originalRound } from '../support/original-round.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

it('sets PATH with managed wrapper dir first and injects RAWDESK_CLI in launch environment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-sup-launch-'));
  tempDirs.push(dir);
  const workDir = join(dir, 'work');
  const treeBin = join(dir, 'trees/l1/bin');
  const sockDir = join(dir, 'sock');
  await mkdir(workDir, { recursive: true });
  await mkdir(treeBin, { recursive: true });
  await mkdir(sockDir, { recursive: true });

  const startSpy = vi.spyOn(startTreeMod, 'startTree').mockImplementation(() => ({
    pid: 99999,
    kill: () => true,
  } as never));

  const wrapperPath = `${treeBin}:/usr/bin:/bin`;
  const handlers = holderLaunchMessages({
    local: { deviceId: 'mac', instanceId: 'i1' },
    instanceRoot: dir,
    stopping: () => false,
  });

  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    connected: true,
    send: () => {},
    disconnect() {},
  });

  const session = {
    current: {
      child,
      header: { protocolMajor: 1, sender: { deviceId: 'mac', instanceId: 'i1' }, receiver: { deviceId: 'mac', instanceId: 'i1' }, engineLaunchId: 'eng', connectionGeneration: 1, requestId: 'r1' },
      seat: { role: { deviceId: 'mac', instanceId: 'i1', worldId: 'w1', roleId: 'pm' }, occupancyGeneration: 1 },
      tree: { launchId: 'l1', treeId: 't1', treeGeneration: 1 },
      registration: { deviceId: 'mac', instanceId: 'i1', engineLaunchId: 'eng' },
      generation: 1,
      verified: false,
      open: {
        header: { protocolMajor: 1, sender: { deviceId: 'mac', instanceId: 'i1' }, receiver: { deviceId: 'mac', instanceId: 'i1' }, engineLaunchId: 'eng', connectionGeneration: 1, requestId: 'r1' },
        tree: { launchId: 'l1', treeId: 't1', treeGeneration: 1 },
        permit: { binding: { round: { role: { deviceId: 'mac', instanceId: 'i1', worldId: 'w1', roleId: 'pm' }, occupancyGeneration: 1 } } },
      },
      environment: {},
      credentialNames: {},
    } as never,
    previous: undefined,
    original: {
      challenge: { kind: 'tree.challenge', header: { protocolMajor: 1, sender: { deviceId: 'mac', instanceId: 'i1' }, receiver: { deviceId: 'mac', instanceId: 'i1' }, engineLaunchId: 'eng', connectionGeneration: 1, requestId: 'r1' }, tree: { launchId: 'l1', treeId: 't1', treeGeneration: 1 }, challenge: 'ch' },
      workspace: { cwd: workDir, workspaceIdentity: { workspace: { ownerDeviceId: 'mac', rootId: 'w', relativePath: '.' }, volumeId: 'v', fileId: 'f' } },
      config: {},
      wrapperPath,
      enginePid: process.pid,
    } as never,
    versionRoot: dir,
    dir: sockDir,
    send: () => {},
  };

  void handlers.launch(session as never, {
    method: 'launch',
    id: 'launch-1',
    params: {
      cwd: workDir,
      command: '/usr/bin/true',
      args: [],
      env: { RAWDESK_SESSION_TOKEN: 'secret-1', RAWDESK_INSTANCE: 'i1' },
    },
  });
  await new Promise(r => setImmediate(r));

  const env = (session.current as { environment: Record<string, string> }).environment;
  expect(env.PATH).toBe(wrapperPath);
  expect(env.RAWDESK_CLI).toBe(managedCliPathFromSearchPath(wrapperPath));
  expect(env.RAWDESK_SESSION_TOKEN).toBe('secret-1');
  expect(env.RAWDESK_INSTANCE).toBe('i1');
  expect(startSpy).toHaveBeenCalledTimes(1);
  const launched = JSON.parse(startSpy.mock.calls[0]![2].environment.RAWDESK_TREE_LAUNCH!) as { env: Record<string, string> };
  expect(launched.env.PATH).toBe(wrapperPath);
  expect(launched.env.RAWDESK_CLI).toBe(managedCliPathFromSearchPath(wrapperPath));
});

it('installs managed rawdesk shim and preserves RAWDESK_CLI & PATH on remote peer-host executor launches', async () => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'rd-peer-cli-')));
  tempDirs.push(scratch);
  const { frame, link, context } = originalRound();
  const root = join(scratch, 'instances', link.execution.instanceId);
  const versionRoot = join(scratch, 'version');
  const work = join(scratch, 'work');
  const executable = join(scratch, 'codex');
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
  const cliJs = join(versionRoot, 'bin', 'cli.js');
  await writeFile(cliJs, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  await chmod(cliJs, 0o644);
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
  const startedLaunches: Array<Record<string, any>> = [];
  let openedWrapperPath = '';
  let openCwd = '';
  let openedEnv: Record<string, string> = {};

  vi.spyOn(hostPlatform, 'forkDriverHost').mockImplementation(() => {
    const events = new EventEmitter();
    const carrier = Object.assign(events, {
      pid: process.pid,
      connected: true,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      unref: vi.fn(),
      disconnect() { this.connected = false; events.emit('disconnect'); },
      kill() {
        if (this.exitCode !== null) return true;
        this.exitCode = 0;
        this.connected = false;
        queueMicrotask(() => events.emit('exit', 0, null));
        return true;
      },
      send(packet: Record<string, any>) {
        const msg = packet?.message;
        if (!msg) return true;
        const reply = (payload: object) => queueMicrotask(() => events.emit('message', { treeId: packet.treeId, message: payload }));
        if (msg.method === 'releaseSession') { queueMicrotask(() => carrier.kill()); return true; }
        if (msg.method === 'open') {
          openedWrapperPath = String(msg.wrapperPath ?? '');
          openCwd = String(msg.cwd ?? '');
          reply({ method: 'credentials', id: 'cred-1', params: { driverLaunchId: 'drv-1' } });
        } else if (msg.id === 'cred-1') {
          openedEnv = (msg.result?.environment ?? {}) as Record<string, string>;
          reply({ method: 'launch', id: 'launch-1', params: { command: executable, args: ['app-server'], cwd: openCwd, env: openedEnv } });
        } else if (msg.id === 'launch-1') {
          reply({ method: 'consume', id: 'cons-1', params: frame.launch.permit });
        } else if (msg.id === 'cons-1') {
          reply({ method: 'opened' });
        }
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
    return { stdout: JSON.stringify({ sharedHost: true, scriptEntryWithNode: false }), stderr: '' };
  }) as never);
  vi.spyOn(processIdentity, 'bootId').mockResolvedValue('boot');
  vi.spyOn(processIdentity, 'readProcessSnapshot').mockResolvedValue(new Map([[process.pid, {
    pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1,
  }]]));
  vi.spyOn(startTreeMod, 'startTree').mockImplementation(async (request, expected, host) => {
    startedLaunches.push(JSON.parse(host.environment.RAWDESK_TREE_LAUNCH!));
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

  const settled = Promise.withResolvers<void>();
  const connection = new AbortController();
  try {
    const host = officialPeerHost(root, link.execution, versionRoot, sockets, {
      bind: async () => {},
      unbind: async () => {},
    });
    const executor = peerExecutor(root, link.execution, async (...args) => {
      try {
        await host.run(...args);
        settled.resolve();
      } catch (err) {
        settled.reject(err);
        throw err;
      }
    }, host);
    await executor.open(link, frame, context, connection.signal, async (method, args) => {
      if (method === 'failed') settled.reject(new Error('peer launch failed: ' + JSON.stringify(args)));
      if (method === 'credentials') return { status: 'ready', environment: {}, missing: [], held: [] };
      if (method === 'consume') return 'consumed';
      return {};
    });
    await settled.promise;
    const expectedBinDir = join(root, 'trees', frame.launch.tree.launchId, 'bin');
    const expectedCli = managedCliPath(expectedBinDir, process.platform);
    expect(openedWrapperPath.startsWith(expectedBinDir)).toBe(true);
    expect(startedLaunches).toHaveLength(1);
    const launchEnv = startedLaunches[0]!.env as Record<string, string>;
    expect(launchEnv.PATH?.startsWith(expectedBinDir)).toBe(true);
    expect(launchEnv.RAWDESK_CLI).toBe(expectedCli);
    expect(openedEnv.RAWDESK_INSTANCE).toBe(link.execution.instanceId);
    expect(openedEnv.RAWDESK_INSTANCE_ROOT).toBe(root);
    expect(openedEnv.RAWDESK_SESSION_TOKEN).toBeTruthy();

    if (process.platform !== 'win32') {
      const { stdout } = await execFileAsync(expectedCli, ['assignments', 'list']);
      expect(JSON.parse(stdout)).toEqual(['assignments', 'list']);
    }

    const seat = { ...frame.launch.permit.binding.round, execution: link.execution, trees: [frame.launch.tree] };
    await executor.release(link, seat, launch => host.retire(launch));
  } finally {
    connection.abort();
    await new Promise<void>(resolve => urlServer.close(() => resolve()));
    await rm(sockets, { recursive: true, force: true });
  }
});
