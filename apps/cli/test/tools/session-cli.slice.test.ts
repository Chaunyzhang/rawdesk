import { execFile, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, onTestFailed } from 'vitest';
import {
  platformLayout,
  type ActivitySnapshot,
  type InstanceAddress,
  type WorldAddress,
  type WorkspaceRef,
} from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { engineAt, listenLocal, localIpcPath, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';

const execFileAsync = promisify(execFile);
const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../..');
const engineEntry = join(repoRoot, 'apps/engine/target/src/main.js');
const cliEntry = join(repoRoot, 'apps/cli/target/src/main.js');
const validCommandError = baseValidator('#/definitions/CommandError');

const cleanups: Array<() => Promise<void> | void> = [];
function makeTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      // Best-effort teardown of temp dirs, sockets, and child processes.
    }
  }
});

function isolatedEnv(home: string, root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    HOME: home,
    XDG_DATA_HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    APPDATA: home,
    RAWDESK_INSTANCE_ROOT: root,
    ...extra,
  };
  for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP'] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function runCli(
  args: string[],
  home: string,
  root: string,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntry, ...args], {
      cwd: repoRoot,
      env: isolatedEnv(home, root, extraEnv),
    });
    return { code: 0, stdout, stderr };
  } catch (reason) {
    const failed = reason as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failed.code === 'number' ? failed.code : 1,
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? '',
    };
  }
}

type McpCaller = {
  call(rpcMethod: string, rpcParams: unknown): Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
};

async function attachTreeSession(
  endpoint: LocalEndpoint,
  dispatchSock: Socket,
  packet: {
    open: { tree: { treeId: string; launchId: string; treeGeneration: number }; permit: unknown };
    challenge: { challenge: string; header: Record<string, unknown> };
  },
) {
  const { tree, permit } = packet.open;
  const { challenge, header } = packet.challenge;
  const replyHeader = { ...header, sender: header.receiver, receiver: header.sender };
  const treeSockets = join(socketDirectory(endpoint), tree.launchId);
  mkdirSync(treeSockets, { recursive: true });

  const mcpToken = 'mcp_' + randomUUID().replace(/-/g, '');
  const pendingReplies = new Map<string, (reply: { bytesBase64: string }) => void>();
  let engineConn: Socket | undefined;
  let mcpSeq = 0;

  const sockets = new Set<Socket>();
  const servers: Server[] = [];

  const listenUnix = async (name: string, onConn: (sock: Socket) => void) => {
    const srv = createServer(sock => {
      sockets.add(sock);
      sock.on('error', () => {});
      sock.once('close', () => sockets.delete(sock));
      onConn(sock);
    });
    await new Promise<void>(res => srv.listen(localIpcPath(treeSockets, name), res));
    servers.push(srv);
  };

  await listenUnix('seal.sock', sock => {
    const rl = createInterface({ input: sock });
    sock.once('close', () => rl.close());
    rl.once('line', () => sock.end(JSON.stringify({ tree, positions: [], segments: [] }) + '\n'));
  });
  await listenUnix('m-archive.sock', sock => sock.on('data', () => {}));
  await listenUnix('m-engine.sock', sock => {
    engineConn = sock;
    sock.write(`http://127.0.0.1/${mcpToken}\n`);
    const rl = createInterface({ input: sock });
    sock.once('close', () => rl.close());
    rl.on('line', line => {
      const msg = JSON.parse(line) as { kind?: string; commandId?: string; bytesBase64?: string };
      if (msg.kind === 'tree.mcpReply' && msg.commandId && typeof msg.bytesBase64 === 'string') {
        const resolve = pendingReplies.get(msg.commandId);
        if (resolve) {
          pendingReplies.delete(msg.commandId);
          resolve({ bytesBase64: msg.bytesBase64 });
        }
      }
    });
  });

  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    await Promise.all(servers.map(srv => new Promise<void>(res => srv.close(() => res()))));
  });

  const confirmed = Promise.withResolvers<void>();
  const credentials = Promise.withResolvers<Record<string, string>>();
  const dispatchLines = createInterface({ input: dispatchSock });
  dispatchSock.once('close', () => dispatchLines.close());
  dispatchLines.on('line', line => {
    const msg = JSON.parse(line) as { id?: string; error?: string; result?: Record<string, string> };
    if (msg.id === 'crd-1') {
      if (msg.error || !msg.result) credentials.reject(new Error(msg.error ?? 'Missing credentials'));
      else credentials.resolve(msg.result);
    }
    if (msg.id === 'cnf-1') {
      if (msg.error) confirmed.reject(new Error(msg.error));
      else confirmed.resolve();
    }
  });

  dispatchSock.write(JSON.stringify({
    id: 'chk-1',
    method: 'report',
    params: {
      kind: 'driver.checkpoint',
      tree,
      challenge,
      driverLaunchId: 'drv-' + tree.launchId,
      header: replyHeader,
      positions: [],
      capabilities: {
        accountIdentityAnchor: false, accountProbe: false, formReply: false,
        interrupt: false, intervene: false, permissionReply: false, stopSubagent: false,
      },
    },
  }) + '\n');
  dispatchSock.write(JSON.stringify({ id: 'crd-1', method: 'credentials', params: {} }) + '\n');
  dispatchSock.write(JSON.stringify({ id: 'con-1', method: 'consume', params: permit }) + '\n');
  dispatchSock.write(JSON.stringify({
    id: 'cnf-1',
    method: 'confirm',
    params: {
      kind: 'tree.identity',
      tree,
      challenge,
      header: replyHeader,
      bootId: 'boot-cli-sess',
      executableDigest: 'a'.repeat(64),
      fileDescriptorLimit: 1024,
      positions: [],
      unconfirmedBytes: 0,
      proxy: { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1 },
      agent: { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 2 },
    },
  }) + '\n');

  const [, sessionEnv] = await Promise.all([confirmed.promise, credentials.promise]);

  const mcp: McpCaller = {
    async call(rpcMethod: string, rpcParams: unknown) {
      if (!engineConn) throw new Error('Engine did not connect to m-engine.sock');
      const seq = ++mcpSeq;
      const commandId = `mcp-${seq}-${randomUUID()}`;
      const body = JSON.stringify({ jsonrpc: '2.0', id: commandId, method: rpcMethod, params: rpcParams });
      const httpReq = `POST /${mcpToken} HTTP/1.1\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
      const replyPromise = new Promise<{ bytesBase64: string }>(res => pendingReplies.set(commandId, res));
      engineConn.write(JSON.stringify({
        kind: 'tree.mcpRequest',
        header: replyHeader,
        tree,
        sequence: seq,
        commandId,
        bytesBase64: Buffer.from(httpReq).toString('base64'),
      }) + '\n');
      const reply = await replyPromise;
      const decoded = Buffer.from(reply.bytesBase64, 'base64').toString('utf8');
      return JSON.parse(decoded.split('\r\n\r\n')[1]!).result;
    },
  };

  return { sessionEnv, mcp };
}

async function startRealEngine(instance: InstanceAddress, workspace: WorkspaceRef) {
  const home = makeTmp('rd-cli-sess-');
  const root = platformLayout().instanceRoot(home, instance.instanceId, home);
  const workDir = join(home, 'work');
  const acctDir = join(home, 'acct');
  mkdirSync(root, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(acctDir, { recursive: true });

  const endpoint: LocalEndpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const launch = 'eng-cli';
  const key = randomUUID();
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key }));
  writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...workspace, localPath: workDir }]));
  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    accounts: {
      acct1: {
        driverId: 'codex', executable: process.execPath, configDir: acctDir,
        driverVersion: '1', model: 'm1', currency: 'USD', estimatedMicros: 1, estimateSource: 'test', windows: [],
      },
    },
  }));

  const socketDir = socketDirectory(endpoint);
  cleanups.push(() => rmSync(socketDir, { recursive: true, force: true }));

  const discovery = await listenLocal(endpoint, 'supervisor', async function* (frame) {
    if (frame.kind === 'discover') yield { ...instance, engineLaunchId: launch };
  });
  cleanups.push(() => discovery.close());

  const opened = Promise.withResolvers<{ sessionEnv: Record<string, string>; mcp: McpCaller }>();
  const dispatchSockets = new Set<Socket>();
  const dispatchServer = createServer(sock => {
    dispatchSockets.add(sock);
    sock.on('error', () => {});
    sock.once('close', () => dispatchSockets.delete(sock));
    const lines = createInterface({ input: sock });
    sock.once('close', () => lines.close());
    lines.once('line', line => {
      try {
        const packet = JSON.parse(line) as {
          wakeHost?: { resolve?: unknown };
          open?: { tree: { treeId: string; launchId: string; treeGeneration: number }; permit: unknown };
          challenge?: { challenge: string; header: Record<string, unknown> };
        };
        if (packet.wakeHost) {
          const value = packet.wakeHost.resolve
            ? { ownerDeviceId: instance.deviceId, rootId: workspace.rootId, localPath: workDir, exists: true }
            : { ready: true, generation: 'g1' };
          sock.end(JSON.stringify({ value }) + '\n');
          return;
        }
        if (packet.open && packet.challenge) {
          attachTreeSession(endpoint, sock, { open: packet.open, challenge: packet.challenge })
            .then(opened.resolve, opened.reject);
        }
      } catch (err) {
        opened.reject(err);
      }
    });
  });
  await new Promise<void>(res => dispatchServer.listen(localIpcPath(socketDir, 'dispatch-' + launch + '.sock'), res));
  cleanups.push(async () => {
    for (const sock of dispatchSockets) sock.destroy();
    dispatchSockets.clear();
    await new Promise<void>(res => dispatchServer.close(() => res()));
  });

  const child: ChildProcess = fork(engineEntry, ['--instance=' + instance.instanceId], {
    cwd: root,
    execArgv: [],
    env: isolatedEnv(home, root, { RAWDESK_EXECUTION_LINK: key }),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  onTestFailed(() => { if (stderr) console.error('Engine stderr:\n' + stderr); });
  let stopped = false;
  const closed = once(child, 'close').then(() => { stopped = true; });
  cleanups.push(async () => {
    if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
  });

  const started = once(child, 'message');
  child.send({
    instance,
    endpoint,
    launch,
    buildId: basename(root),
    previous: [],
    build: { buildId: 'cli-slice', artifactDigest: '1'.repeat(64) },
  });
  await Promise.race([started, closed.then(() => { throw new Error(stderr || 'Engine exited early'); })]);

  return { home, root, endpoint, client: engineAt(endpoint, launch), waitForSession: () => opened.promise };
}

function parseErrorJson(text: string) {
  const lines = text.trim().split('\n').filter(line => line && !line.startsWith('RawDesk · '));
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

describe('real-engine session CLI parity with MCP and exit codes', () => {
  it('matches MCP defaults, target completion, structured errors, hints, and exit codes while preserving owner CLI', async () => {
    const instance: InstanceAddress = { deviceId: 'dev-cli-e2e', instanceId: 'i1' };
    const workspace: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
    const { home, root, client, waitForSession } = await startRealEngine(instance, workspace);

    const created = await client.command({
      protocolMajor: 1, commandId: 'mk-world', method: 'organization.create', target: instance, params: { workspace },
    }) as { status: string; result: { world: WorldAddress } };
    expect(created.status).toBe('applied');
    const world = created.result.world;

    expect((await client.command({
      protocolMajor: 1, commandId: 'mk-node', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'node', id: 'lab', displayName: 'Lab', carriesBudget: true, carriesCredentials: true, executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'lab' } },
    })).status).toBe('applied');
    expect((await client.command({
      protocolMajor: 1, commandId: 'mk-role', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'role', id: 'lead', displayName: 'Lead', executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'lab' } },
    })).status).toBe('applied');

    const acct = await client.command({
      protocolMajor: 1, commandId: 'reg-acct', method: 'occupancy.registerAccount', target: world,
      params: { execution: instance, driverId: 'codex', configRef: 'acct1', authMode: 'subscription' },
    }) as { status: string; result: { accountRef: string } };
    expect(acct.status).toBe('applied');

    expect((await client.command({
      protocolMajor: 1, commandId: 'bind-lead', method: 'occupancy.selectAgent', target: { ...world, roleId: 'lead' }, expectedVersion: 0,
      params: { scope: { scope: 'node', worldId: world.worldId, scopeId: 'lab' }, occupancyGeneration: 0, agent: { execution: instance, driverId: 'codex' }, loginRef: acct.result.accountRef, model: 'm1' },
    })).status).toBe('applied');

    // Emit > 20 events so default activity.query cap (20) visibly bounds scoped results while owner reads stay unbounded.
    for (let i = 1; i <= 21; i++) {
      expect((await client.command({
        protocolMajor: 1, commandId: 'msg-' + i, method: 'conversation.send', target: world,
        params: {
          conversationId: 'owner/lead',
          recipients: [{ ...world, roleId: 'lead' }],
          messageId: 'seed-msg-' + i,
          body: 'ping ' + i,
          causeKind: 'message',
          causeId: 'c-' + i,
        },
      })).status).toMatch(/^(applied|received)$/);
    }

    const { sessionEnv, mcp } = await waitForSession();

    // CLI discovery only needs the scoped session, even when MCP isn't reachable.
    const search = await runCli(['tools', 'search', 'assignments_delegate', '--instance', instance.instanceId], home, root, sessionEnv);
    expect(search.code, search.stderr).toBe(0);
    expect(JSON.parse(search.stdout).tools[0]).toMatchObject({ name: 'assignments_delegate' });
    expect(search.stdout).not.toContain('inputSchema');
    const describeTool = await runCli(['tools', 'describe', 'assignments_delegate', '--instance', instance.instanceId], home, root, sessionEnv);
    expect(describeTool.code, describeTool.stderr).toBe(0);
    expect(JSON.parse(describeTool.stdout)).toMatchObject({ defaultTarget: 'role', command: 'rawdesk assignments delegate',
      inputSchema: { properties: { params: { type: 'object' } } } });

    // 1. Scoped self-inspection succeeds without --target.
    const orgRead = await runCli(['organization', 'read', '--instance', instance.instanceId], home, root, sessionEnv);
    expect(orgRead.code, orgRead.stderr).toBe(0);
    expect(JSON.parse(orgRead.stdout)).toMatchObject({ worlds: [expect.objectContaining({ world })] });

    const listAssignments = await runCli(['assignments', 'list', '--instance', instance.instanceId], home, root, sessionEnv);
    expect(listAssignments.code, listAssignments.stderr).toBe(0);
    expect(JSON.parse(listAssignments.stdout)).toHaveProperty('assignments');

    // 2. Scoped activity.query without --target or --params applies MCP limits and matches MCP result bounds.
    const scopedAct = await runCli(['activity', 'query', '--instance', instance.instanceId], home, root, sessionEnv);
    expect(scopedAct.code, scopedAct.stderr).toBe(0);
    expect(Buffer.byteLength(scopedAct.stdout)).toBeLessThanOrEqual(16000);
    const scopedSnap = JSON.parse(scopedAct.stdout) as ActivitySnapshot;
    expect(scopedSnap.events).toHaveLength(20);
    expect(scopedSnap.events.some(e => e.kind === 'activity.roleSnapshot')).toBe(false);
    expect(scopedSnap.events.some(e => e.kind === 'conversations.roundDelivery')).toBe(false);

    const mcpActReply = await mcp.call('tools/call', { name: 'activity_query', arguments: { params: {} } });
    expect(mcpActReply.isError).toBe(false);
    const mcpSnap = JSON.parse(mcpActReply.content[0]!.text) as ActivitySnapshot;
    expect(scopedSnap.events.map(e => e.eventId)).toEqual(mcpSnap.events.map(e => e.eventId));

    const roundsRead = await runCli(
      ['conversation', 'read-rounds', '--instance', instance.instanceId, '--target', JSON.stringify({ ...world, roleId: 'lead' })],
      home, root, sessionEnv,
    );
    expect(roundsRead.code, roundsRead.stderr).toBe(0);
    expect(JSON.parse(roundsRead.stdout)).toMatchObject({ rounds: expect.any(Array), position: { complete: true } });

    // 3. Non-defaulted targets still fail cleanly with structured INVALID_ARGUMENT on /target and no Node stack trace.
    const missingReadTarget = await runCli(
      ['conversation', 'delivery-status', '--instance', instance.instanceId, '--params', JSON.stringify({ commandId: 'a1' })],
      home, root, sessionEnv,
    );
    expect(missingReadTarget.code).toBe(1);
    expect(missingReadTarget.stdout).toBe('');
    const missingTargetErr = parseErrorJson(missingReadTarget.stderr);
    expect(validCommandError(missingTargetErr.error)).toBe(true);
    expect(missingTargetErr.error).toMatchObject({ code: 'INVALID_ARGUMENT', location: '/target', retry: 'correctInput' });
    expect(missingReadTarget.stderr).not.toContain('    at ');

    // 4. Invalid CLI option and offline host return structured JSON errors without Node stack traces.
    const badOpt = await runCli(
      ['assignments', 'list', '--instance', instance.instanceId, '--command-id', 'bad-opt-1', '--bogus'],
      home, root, sessionEnv,
    );
    expect(badOpt.code).toBe(1);
    expect(badOpt.stdout).toBe('');
    expect(parseErrorJson(badOpt.stderr)).toEqual({
      error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'local', correlationId: 'bad-opt-1' },
    });

    const missingHome = makeTmp('rd-cli-offline-');
    const offlineRoot = join(missingHome, instance.instanceId);
    mkdirSync(offlineRoot, { recursive: true });
    const offline = await runCli(
      ['assignments', 'list', '--instance', instance.instanceId, '--command-id', 'offline-1'],
      missingHome, offlineRoot,
      { ...sessionEnv, RAWDESK_INSTANCE_ROOT: offlineRoot },
    );
    expect(offline.code).toBe(1);
    expect(parseErrorJson(offline.stderr)).toMatchObject({
      error: { code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'local', correlationId: expect.any(String) },
    });
    expect(offline.stderr).not.toContain('    at ');

    // 5. Validation and failed-receipt Chinese hints match MCP.
    const noVerParams = { kind: 'node', id: 'n2', displayName: 'N2', carriesBudget: true, carriesCredentials: true, executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'n2' } };
    const cliNoVer = await runCli(
      ['organization', 'create', '--instance', instance.instanceId, '--params', JSON.stringify(noVerParams)],
      home, root, sessionEnv,
    );
    const mcpNoVer = await mcp.call('tools/call', { name: 'organization_create', arguments: { params: noVerParams } });
    expect(cliNoVer.code).toBe(1);
    expect(mcpNoVer.isError).toBe(true);
    const cliNoVerErr = parseErrorJson(cliNoVer.stderr);
    const mcpNoVerErr = JSON.parse(mcpNoVer.content[0]!.text) as { error: Record<string, unknown>; hint?: string };
    expect(cliNoVerErr.hint).toBeTruthy();
    expect(cliNoVerErr.hint).toBe(mcpNoVerErr.hint);
    expect(cliNoVer.stderr).not.toContain('    at ');

    const officeParams = { subject: { kind: 'node', id: 'lab' }, changes: { office: workspace } };
    const cliOffice = await runCli(
      ['organization', 'update', '--instance', instance.instanceId, '--expected-version', '1', '--params', JSON.stringify(officeParams)],
      home, root, sessionEnv,
    );
    const mcpOffice = await mcp.call('tools/call', {
      name: 'organization_update',
      arguments: { expectedVersion: 1, params: officeParams },
    });
    expect(cliOffice.code).toBe(1);
    expect(mcpOffice.isError).toBe(true);
    const cliOfficeErr = parseErrorJson(cliOffice.stderr);
    const mcpOfficeErr = JSON.parse(mcpOffice.content[0]!.text) as { error: Record<string, unknown>; hint?: string };
    expect(cliOfficeErr).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: 'params.changes.office' },
      hint: '给节点设工作目录请用 changes.roots，填写 preferredRoot 和 roots 列表。',
    });
    expect(cliOfficeErr.hint).toBe(mcpOfficeErr.hint);

    // 6. Owner CLI (without RAWDESK_SESSION_TOKEN) keeps unfiltered activity results and original error format.
    const ownerAct = await runCli(
      ['activity', 'query', '--instance', instance.instanceId, '--target', JSON.stringify(world), '--params', '{}'],
      home, root,
    );
    expect(ownerAct.code, ownerAct.stderr).toBe(0);
    const ownerSnap = JSON.parse(ownerAct.stdout) as ActivitySnapshot;
    expect(ownerSnap.events.length).toBeGreaterThan(20);
    expect(ownerSnap.events.some(e => e.kind === 'activity.roleSnapshot')).toBe(true);

    const ownerBadTarget = await runCli(
      ['organization', 'read', '--instance', instance.instanceId, '--target', '{bad'],
      home, root,
    );
    expect(ownerBadTarget.code).not.toBe(0);
    expect(ownerBadTarget.stderr).toContain('SyntaxError');
  });

  it('prints failed and needsReconciliation receipts to stdout and still exits non-zero', async () => {
    const home = makeTmp('rd-cli-receipt-exit-');
    const instance: InstanceAddress = { deviceId: 'dev-exec-exit', instanceId: 'i1' };
    const root = platformLayout().instanceRoot(home, instance.instanceId, home);
    const endpoint: LocalEndpoint = { instanceId: instance.instanceId, instanceRoot: root };
    const world: WorldAddress = { ...instance, worldId: 'w-exec' };
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    writeFileSync(join(root, 'instance-config.json'), JSON.stringify({ mode: 'executor', address: instance, kind: 'test' }));

    const socketDir = socketDirectory(endpoint);
    cleanups.push(() => rmSync(socketDir, { recursive: true, force: true }));

    const failedReceipt = {
      status: 'failed',
      commandId: 'exec-fail-1',
      error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'params.changes.office', correlationId: 'exec-fail-1' },
      hint: '给节点设工作目录请用 changes.roots，填写 preferredRoot 和 roots 列表。',
    };

    const supervisor = await listenLocal(endpoint, 'supervisor', async function* (frame) {
      if (frame.kind === 'executorSession') {
        yield failedReceipt;
        return;
      }
      if (frame.kind === 'discover') {
        yield { ...instance, engineLaunchId: 'eng-drop' };
      }
    });
    cleanups.push(() => supervisor.close());

    const execFail = await runCli(
      [
        'organization', 'update',
        '--instance', instance.instanceId,
        '--expected-version', '1',
        '--params', JSON.stringify({ subject: { kind: 'node', id: 'n1' }, changes: { office: { ownerDeviceId: instance.deviceId, rootId: 'r', relativePath: '.' } } }),
      ],
      home, root,
      { RAWDESK_SESSION_TOKEN: 'secret-exec', RAWDESK_ROLE: JSON.stringify({ ...world, roleId: 'lead' }) },
    );
    expect(execFail.code).toBe(1);
    expect(JSON.parse(execFail.stdout)).toEqual(failedReceipt);
    expect(execFail.stderr).not.toContain('    at ');

    // Also cover connectLocal returning needsReconciliation when a command socket drops after sending.
    writeFileSync(join(root, 'instance-config.json'), JSON.stringify({ mode: 'world', address: instance, kind: 'test' }));
    const dropEngine = await listenLocal(endpoint, 'eng-drop', async function* () {
      // Acknowledge receipt at socket level then close without yielding a command receipt.
    });
    cleanups.push(() => dropEngine.close());

    const recon = await runCli(
      [
        'assignments', 'delegate',
        '--instance', instance.instanceId,
        '--command-id', 'recon-1',
        '--params', JSON.stringify({ task: 'ping', prompt: 'run' }),
      ],
      home, root,
      { RAWDESK_SESSION_TOKEN: 'secret-local', RAWDESK_ROLE: JSON.stringify({ ...world, roleId: 'lead' }) },
    );
    expect(recon.code).toBe(1);
    expect(JSON.parse(recon.stdout)).toMatchObject({
      status: 'needsReconciliation',
      commandId: 'recon-1',
      error: { code: 'EFFECT_UNKNOWN', retry: 'sameCommand', location: 'local', correlationId: 'recon-1' },
    });
    expect(recon.stderr).not.toContain('    at ');
  });
});
