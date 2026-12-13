import { execFile, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, onTestFailed } from 'vitest';
import { issueSessionToken } from '@rawdesk/command-runtime/session-caller';
import {
  platformLayout,
  type CreateWorldRequest,
  type ExecutionScope,
  type RoleAddress,
  type WorldAddress,
  type WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { CallPluginToolResult, PluginListResult, PluginToolList } from '@rawdesk/contracts/organization';
import { engineAt, listenLocal, localInstanceRoot, localIpcPath, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const execFileAsync = promisify(execFile);
const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../..');
const engineEntry = join(repoRoot, 'apps/engine/target/src/main.js');
const cliEntry = join(repoRoot, 'apps/cli/target/src/main.js');
const pluginsRoot = join(repoRoot, 'plugins');
const fixturesRoot = join(pluginsRoot, 'template-runner/test/fixtures');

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
      // Best-effort cleanup.
    }
  }
});

type McpCaller = {
  call(rpcMethod: string, rpcParams: unknown): Promise<Record<string, unknown>>;
};

async function attachTreeMcpChannel(
  endpoint: LocalEndpoint,
  dispatchSock: Socket,
  packet: {
    open: { tree: { treeId: string; launchId: string; treeGeneration: number }; permit: unknown };
    challenge: { challenge: string; header: Record<string, unknown> };
  },
  trackResource: (closeFn: () => Promise<void> | void) => void,
): Promise<McpCaller> {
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
    rl.once('line', () => {
      sock.end(JSON.stringify({ tree, positions: [], segments: [] }) + '\n');
    });
  });

  await listenUnix('m-archive.sock', sock => {
    sock.on('data', () => {});
  });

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

  trackResource(async () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    await Promise.all(servers.map(srv => new Promise<void>(res => srv.close(() => res()))));
  });

  const confirmed = Promise.withResolvers<void>();
  const dispatchLines = createInterface({ input: dispatchSock });
  dispatchSock.once('close', () => dispatchLines.close());
  dispatchLines.on('line', line => {
    const msg = JSON.parse(line) as { id?: string; error?: string };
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
  dispatchSock.write(JSON.stringify({ id: 'con-1', method: 'consume', params: permit }) + '\n');
  dispatchSock.write(JSON.stringify({
    id: 'cnf-1',
    method: 'confirm',
    params: {
      kind: 'tree.identity',
      tree,
      challenge,
      header: replyHeader,
      bootId: 'boot-3h03',
      executableDigest: 'a'.repeat(64),
      fileDescriptorLimit: 1024,
      positions: [],
      unconfirmedBytes: 0,
      proxy: { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1 },
      agent: { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 2 },
    },
  }) + '\n');

  await confirmed.promise;

  return {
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
      const bodyPart = decoded.split('\r\n\r\n')[1]!;
      return JSON.parse(bodyPart).result as Record<string, unknown>;
    },
  };
}

async function bootEngine(
  home: string,
  root: string,
  instance: { deviceId: string; instanceId: string },
  endpoint: LocalEndpoint,
  launch: string,
  extra: { pluginsDir?: string; previous?: unknown[] } = {},
) {
  const dispatchDir = socketDirectory(endpoint);
  mkdirSync(dispatchDir, { recursive: true });
  const dispatchSockets = new Set<Socket>();
  const extraCleanups: Array<() => Promise<void> | void> = [];
  const mcpChannels = new Map<string, PromiseWithResolvers<McpCaller>>();
  const ensureChannel = (roleId: string) => {
    let deferred = mcpChannels.get(roleId);
    if (!deferred) {
      deferred = Promise.withResolvers<McpCaller>();
      mcpChannels.set(roleId, deferred);
    }
    return deferred;
  };

  const dispatchServer = createServer(sock => {
    dispatchSockets.add(sock);
    sock.on('error', () => {});
    sock.once('close', () => dispatchSockets.delete(sock));
    const lines = createInterface({ input: sock });
    sock.once('close', () => lines.close());
    lines.once('line', line => {
      try {
        const packet = JSON.parse(line) as {
          wakeHost?: { checkWorkspace?: WorkspaceRef };
          open: {
            tree: { treeId: string; launchId: string; treeGeneration: number };
            permit: { binding?: { round?: { role?: { roleId?: string } } } };
          };
          challenge: { challenge: string; header: Record<string, unknown> };
        };
        const workspace = packet.wakeHost?.checkWorkspace;
        if (workspace) {
          const ok = workspace.ownerDeviceId === instance.deviceId && workspace.rootId === 'office' && workspace.relativePath === '.';
          sock.end(JSON.stringify({ value: { ok } }) + '\n');
          return;
        }
        const roleId = packet.open?.permit?.binding?.round?.role?.roleId;
        if (roleId && packet.open?.tree && packet.challenge) {
          const deferred = ensureChannel(roleId);
          attachTreeMcpChannel(endpoint, sock, packet, fn => extraCleanups.push(fn))
            .then(deferred.resolve, deferred.reject);
        }
      } catch {
        // Ignore malformed packets on teardown.
      }
    });
  });
  await new Promise<void>(resolveListen =>
    dispatchServer.listen(localIpcPath(dispatchDir, 'dispatch-' + launch + '.sock'), resolveListen),
  );
  const closeDispatch = async () => {
    for (const sock of dispatchSockets) sock.destroy();
    dispatchSockets.clear();
    while (extraCleanups.length) {
      try {
        await extraCleanups.pop()!();
      } catch {
        // Best-effort cleanup.
      }
    }
    await new Promise<void>(resolveClose => dispatchServer.close(() => resolveClose()));
  };
  cleanups.push(closeDispatch);

  const child: ChildProcess = fork(engineEntry, ['--instance=' + instance.instanceId], {
    cwd: root,
    execArgv: [],
    env: testEnvironment({ HOME: home, XDG_DATA_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, RAWDESK_INSTANCE_ROOT: root, RAWDESK_EXECUTION_LINK: '3h03-c-' + launch }),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stopped = false;
  const closed = once(child, 'close').then(() => { stopped = true; });
  cleanups.push(async () => {
    if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
    await closeDispatch();
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  onTestFailed(() => { if (stderr) console.error(`Engine stderr (${launch}):\n${stderr}`); });
  const started = once(child, 'message');
  child.send({
    instance,
    endpoint,
    launch,
    buildId: basename(root),
    previous: extra.previous ?? [],
    ...(extra.pluginsDir !== undefined && { pluginsDir: extra.pluginsDir }),
    build: { buildId: '3h03', artifactDigest: '1'.repeat(64) },
  });
  await Promise.race([started, closed.then(() => { throw Error(stderr || 'Engine exited before registration'); })]);
  writeFileSync(join(root, 'current-launch'), launch + '\n');
  return {
    client: engineAt(endpoint, launch),
    waitForMcpChannel(roleId: string): Promise<McpCaller> {
      return ensureChannel(roleId).promise;
    },
    async stop() {
      if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
      await closeDispatch();
    },
  };
}

function createStrictTemplateCopy(): string {
  const strictTpl = makeTmp('rd-3h03-strict-');
  cpSync(join(pluginsRoot, 'template-company'), strictTpl, { recursive: true });
  const sm = JSON.parse(readFileSync(join(strictTpl, 'plugin.json'), 'utf8'));
  sm.id = 'strict-hierarchy';
  sm.name = '严格层级模板';
  writeFileSync(join(strictTpl, 'plugin.json'), JSON.stringify(sm, null, 2));
  const st = JSON.parse(readFileSync(join(strictTpl, 'template.json'), 'utf8'));
  st.constraints = [
    { ops: ['delegate'], direction: 'down', allowRaw: false, reason: '严格层级：只能顺向给下级派活' },
  ];
  writeFileSync(join(strictTpl, 'template.json'), JSON.stringify(st, null, 2));
  return strictTpl;
}

async function setupStrictOrgEnvironment(prefix: string, options: { withFlatPeer?: boolean } = {}) {
  const home = makeTmp(prefix);
  const instanceId = 'e3-' + basename(home);
  const root = localInstanceRoot(home, instanceId);
  mkdirSync(root, { recursive: true });
  const instance = { deviceId: 'mac-e3', instanceId };
  const endpoint = { instanceRoot: root, instanceId };
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  const workspace: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };

  const eng1 = await bootEngine(home, root, instance, endpoint, 'e3-launch-1');
  const c1 = eng1.client;
  const createCmd: CreateWorldRequest = {
    protocolMajor: 1, commandId: 'mk-w', method: 'organization.create', target: instance, params: { workspace },
  };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const world: WorldAddress = worldAddressFor(createCmd, owner);
  expect((await c1.command(createCmd)).status).toBe('applied');

  const strictTpl = createStrictTemplateCopy();
  if (options.withFlatPeer) {
    expect((await c1.command({
      protocolMajor: 1, commandId: 'inst-flat', method: 'plugins.install', target: instance, params: { path: join(fixturesRoot, 'flat-peer') },
    })).status).toBe('applied');
  }
  expect((await c1.command({
    protocolMajor: 1, commandId: 'inst-strict', method: 'plugins.install', target: instance, params: { path: strictTpl },
  })).status).toBe('applied');

  const callTool = async (cmdId: string, name: string, input: Record<string, unknown>) => {
    const r = await c1.command({
      protocolMajor: 1, commandId: cmdId, method: 'tools.call', target: world, params: { name, input },
    }) as { status: string; result: CallPluginToolResult };
    expect(r.status).toBe('applied');
    return r.result.output;
  };

  let flatPeerA: RoleAddress | undefined;
  let flatPeerBRoleId: string | undefined;
  if (options.withFlatPeer) {
    const flatOrg = await callTool('org-flat', 'templates.createOrganization', { templateId: 'test-flat-peer', name: '平级小组' });
    const flatOrgId = flatOrg.orgId as string;
    flatPeerA = { ...world, roleId: (await callTool('add-peer-a', 'templates.addRole', { orgId: flatOrgId, kind: 'peer-a' })).roleId as string };
    flatPeerBRoleId = (await callTool('add-peer-b', 'templates.addRole', { orgId: flatOrgId, kind: 'peer-b' })).roleId as string;
    expect((await c1.command({
      protocolMajor: 1, commandId: 'mk-outsider', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'role', id: 'outsider', displayName: '外部专员', executionScope: { scope: 'world', worldId: world.worldId } },
    })).status).toBe('applied');
  }

  const strictOrgId = (await callTool('org-strict', 'templates.createOrganization', { templateId: 'strict-hierarchy', name: '层级公司' })).orgId as string;
  const strictBizId = (await callTool('add-strict-biz', 'templates.addNode', { orgId: strictOrgId, kind: 'business', name: '主业务' })).nodeId as string;
  const strictDeptId = (await callTool('add-strict-dept', 'templates.addNode', { orgId: strictOrgId, kind: 'department', name: '执行部', parentNodeId: strictBizId })).nodeId as string;
  const strictLeader: RoleAddress = { ...world, roleId: (await callTool('add-strict-leader', 'templates.addRole', { orgId: strictOrgId, kind: 'leader', nodeId: strictBizId })).roleId as string };
  const strictPm: RoleAddress = { ...world, roleId: (await callTool('add-strict-pm', 'templates.addRole', { orgId: strictOrgId, kind: 'pm', nodeId: strictDeptId })).roleId as string };
  const strictWorkerRoleId = (await callTool('add-strict-worker', 'templates.addRole', { orgId: strictOrgId, kind: 'worker', nodeId: strictDeptId })).roleId as string;

  await eng1.stop();

  const dbPath = platformLayout().worldDatabase(root, world.worldId);
  const db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
  const strictScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: strictBizId };
  const worldScope: ExecutionScope = { scope: 'world', worldId: world.worldId };
  let peerASecret = '';
  let strictPmSecret = '';
  let strictLeaderSecret = '';

  try {
    writeFileSync(join(root, 'execution.json'), JSON.stringify({
      accounts: {
        prof: { driverId: 'claude', executable: 'fixture', configDir: root, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [], driverVersion: '1', model: 'm1' },
      },
    }));
    const writer = worldTransactions(db, world);
    writer.commit({ protocolMajor: 1, commandId: 'seed-e3', method: 'fixture.seed', target: world, params: {} }, owner, tx => {
      const reg = registerAccount(tx, { driverId: 'claude', configRef: 'prof', authMode: 'subscription', execution: instance });
      tx.apply(reg.changes);
      const seats: Array<[string, ExecutionScope]> = [
        [strictLeader.roleId, strictScope],
        [strictPm.roleId, strictScope],
        [strictWorkerRoleId, strictScope],
        ...(options.withFlatPeer ? [[flatPeerA!.roleId, worldScope], [flatPeerBRoleId!, worldScope], ['outsider', worldScope]] as Array<[string, ExecutionScope]> : []),
      ];
      for (const [roleId, scope] of seats) {
        tx.apply(accountBindingChange({
          role: { ...world, roleId }, scope, version: 1, occupancyGeneration: 1,
          selection: { accountRef: reg.result.accountRef, driverId: 'claude', model: 'm1' },
        }));
      }
      const issue = (role: RoleAddress, scope: ExecutionScope, sid: string) => {
        const issued = issueSessionToken({
          role, execution: instance, sessionId: sid, occupancyGeneration: 1,
          ...scope, tree: { treeId: 't-' + sid, launchId: 'l-' + sid, treeGeneration: 1 },
        });
        tx.apply(issued.changes);
        return issued;
      };
      if (options.withFlatPeer) peerASecret = issue(flatPeerA!, worldScope, 's-peera').secret;
      strictPmSecret = issue(strictPm, strictScope, 's-pm').secret;
      strictLeaderSecret = issue(strictLeader, strictScope, 's-leader').secret;
      return { commandId: 'seed-e3', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
  } finally {
    db.close();
  }

  const eng2 = await bootEngine(home, root, instance, endpoint, 'e3-launch-2', {
    previous: [{ world, build: { buildId: '3h03', artifactDigest: '1'.repeat(64) }, engineLaunchId: 'e3-launch-1', writerEpoch: 1 }],
  });
  const supervisorListener = await listenLocal(endpoint, 'supervisor', async function* () {
    yield { ...instance, engineLaunchId: 'e3-launch-2' };
  });
  cleanups.push(() => supervisorListener.close());

  return {
    home, root, instance, endpoint, world, workspace, strictTpl,
    strictOrgId, strictLeader, strictPm, strictPmSecret, strictLeaderSecret,
    flatPeerA, flatPeerBRoleId, peerASecret,
    eng2,
    client: eng2.client,
    asRole: (role: RoleAddress, secret: string, cmdMethod: string, cmdParams: Record<string, unknown>, cmdId: string) =>
      eng2.client.command({
        protocolMajor: 1, commandId: cmdId, method: 'session.command', target: role,
        params: {
          secret,
          command: { protocolMajor: 1, commandId: cmdId, method: cmdMethod, target: role, params: cmdParams },
        },
      }),
    runCli: async (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
      const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args], {
        env: testEnvironment({ HOME: home, XDG_DATA_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, RAWDESK_INSTANCE_ROOT: root, ...extraEnv }),
      });
      return JSON.parse(stdout.trim());
    },
  };
}

describe('Template constraints, owner/role CLI subcommands, and live engine MCP tool updates', () => {
  it('enforces template constraints with zero writes, allows owner bypass, and clears constraints immediately on uninstall', async () => {
    const ctx = await setupStrictOrgEnvironment('rd-3h03-constr-', { withFlatPeer: true });
    const outsiderRole: RoleAddress = { ...ctx.world, roleId: 'outsider' };

    expect((await ctx.asRole(ctx.flatPeerA!, ctx.peerASecret, 'assignments.delegate', {
      task: '同级协助', prompt: '请看', to: ctx.flatPeerBRoleId!, workspace: ctx.workspace,
    }, 'flat-ok')).status).toBe('applied');

    const outsiderAssignBefore = (await ctx.client.query({
      protocolMajor: 1, commandId: 'q-out-0', method: 'assignments.list', target: outsiderRole, params: {},
    })) as { assignments: unknown[] };
    await expect(ctx.asRole(ctx.flatPeerA!, ctx.peerASecret, 'assignments.delegate', {
      task: '越界派活', prompt: '不许过', to: 'outsider', workspace: ctx.workspace,
    }, 'flat-bad')).rejects.toMatchObject({
      error: { code: 'CONSTRAINT_REJECTED', location: 'test-flat-peer', retry: 'correctInput' },
      hint: expect.stringContaining('仅允许向同一组织里同层的岗位派活'),
    });
    expect(((await ctx.client.query({
      protocolMajor: 1, commandId: 'q-out-1', method: 'assignments.list', target: outsiderRole, params: {},
    })) as { assignments: unknown[] }).assignments).toEqual(outsiderAssignBefore.assignments);

    const leaderAssignBefore = (await ctx.client.query({
      protocolMajor: 1, commandId: 'q-lead-0', method: 'assignments.list', target: ctx.strictLeader, params: {},
    })) as { assignments: unknown[] };
    await expect(ctx.asRole(ctx.strictPm, ctx.strictPmSecret, 'assignments.delegate', {
      task: '逆向指挥', prompt: '应被拒绝', to: ctx.strictLeader.roleId, workspace: ctx.workspace,
    }, 'strict-up-bad')).rejects.toMatchObject({
      error: { code: 'CONSTRAINT_REJECTED', location: 'strict-hierarchy' },
      hint: expect.stringContaining('严格层级：只能顺向给下级派活'),
    });
    expect(((await ctx.client.query({
      protocolMajor: 1, commandId: 'q-lead-1', method: 'assignments.list', target: ctx.strictLeader, params: {},
    })) as { assignments: unknown[] }).assignments).toEqual(leaderAssignBefore.assignments);

    expect((await ctx.asRole(ctx.strictLeader, ctx.strictLeaderSecret, 'assignments.delegate', {
      task: '上级交办', prompt: '顺向派活', to: ctx.strictPm.roleId, workspace: ctx.workspace,
    }, 'strict-down-ok')).status).toBe('applied');

    expect((await ctx.client.command({
      protocolMajor: 1, commandId: 'owner-override-del', method: 'assignments.delegate', target: ctx.strictPm,
      params: { task: '老板代派', prompt: '老板不受组织约束', to: ctx.strictLeader.roleId, workspace: ctx.workspace },
    })).status).toBe('applied');

    const leadAssignments = ((await ctx.client.query({
      protocolMajor: 1, commandId: 'q-lead-2', method: 'assignments.list', target: ctx.strictLeader, params: {},
    })) as { assignments: Array<{ offeredTo?: RoleAddress }> }).assignments;
    expect(leadAssignments).toHaveLength(2);
    expect(leadAssignments.filter(a => a.offeredTo?.roleId === ctx.strictLeader.roleId)).toHaveLength(1);

    expect((await ctx.client.command({
      protocolMajor: 1, commandId: 'uninst-strict', method: 'plugins.uninstall', target: ctx.instance, params: { id: 'strict-hierarchy' },
    })).status).toBe('applied');

    expect((await ctx.asRole(ctx.strictPm, ctx.strictPmSecret, 'assignments.delegate', {
      task: '卸载约束后放行', prompt: '同运行进程立即解除约束', to: ctx.strictLeader.roleId, workspace: ctx.workspace,
    }, 'strict-up-after-uninstall')).status).toBe('applied');

    await ctx.eng2.stop();
  }, 15_000);

  it('serves owner and scoped role plugins and tools CLI commands against a live engine', async () => {
    const ctx = await setupStrictOrgEnvironment('rd-3h03-cli-');

    const ownerPlugins = await ctx.runCli(['plugins', 'list', '--instance', ctx.instance.instanceId]) as PluginListResult;
    expect(ownerPlugins.plugins.map(p => p.id).sort()).toEqual(['strict-hierarchy', 'template-company', 'template-runner']);

    expect((await ctx.runCli(['plugins', 'uninstall', 'strict-hierarchy', '--instance', ctx.instance.instanceId])).status).toBe('applied');
    expect(((await ctx.runCli(['plugins', 'list', '--instance', ctx.instance.instanceId])) as PluginListResult).plugins.map(p => p.id).sort()).toEqual([
      'template-company', 'template-runner',
    ]);

    expect((await ctx.runCli(['plugins', 'uninstall', 'template-company', '--instance', ctx.instance.instanceId])).status).toBe('applied');
    const ownerRestored = await ctx.runCli(['plugins', 'restore', 'template-company', '--instance', ctx.instance.instanceId]);
    expect(ownerRestored).toMatchObject({ status: 'applied', result: { plugin: { id: 'template-company', available: true } } });

    const ownerReinstalled = await ctx.runCli(['plugins', 'install', ctx.strictTpl, '--instance', ctx.instance.instanceId]);
    expect(ownerReinstalled).toMatchObject({ status: 'applied', result: { plugin: { id: 'strict-hierarchy', source: 'user', available: true } } });

    const roleTools = await ctx.runCli(['tools', 'list', '--instance', ctx.instance.instanceId], {
      RAWDESK_SESSION_TOKEN: ctx.strictPmSecret,
      RAWDESK_ROLE: JSON.stringify(ctx.strictPm),
    }) as PluginToolList;
    expect(roleTools.tools.map(t => t.name)).toContain('templates.orgChart');

    const roleChart = await ctx.runCli([
      'tools', 'call',
      '--instance', ctx.instance.instanceId,
      '--target', JSON.stringify(ctx.world),
      '--params', JSON.stringify({ name: 'templates.orgChart', input: { orgId: ctx.strictOrgId } }),
    ], {
      RAWDESK_SESSION_TOKEN: ctx.strictPmSecret,
      RAWDESK_ROLE: JSON.stringify(ctx.strictPm),
    }) as { status: string; result: CallPluginToolResult };
    expect(roleChart.status).toBe('applied');
    expect(roleChart.result.output.templateInstalled).toBe(true);

    await ctx.eng2.stop();
  }, 15_000);

  it('keeps live engine MCP tools/list frozen per role preload list across plugin uninstall and restore while discovery tools track active plugins', async () => {
    const ctx = await setupStrictOrgEnvironment('rd-3h03-mcp-');

    expect((await ctx.asRole(ctx.strictLeader, ctx.strictLeaderSecret, 'assignments.delegate', {
      task: '开启MCP回合', prompt: '激活会话通道', to: ctx.strictPm.roleId, workspace: ctx.workspace,
    }, 'wake-pm-mcp')).status).toBe('applied');

    const liveMcp = await ctx.eng2.waitForMcpChannel(ctx.strictPm.roleId);
    const beforeMcpNames = ((await liveMcp.call('tools/list', {})).tools as Array<{ name: string }>).map(t => t.name);
    expect(beforeMcpNames).not.toContain('templates_list');
    expect(beforeMcpNames).not.toContain('tools_list');
    expect(beforeMcpNames).toContain('tools_search');
    expect(beforeMcpNames).toContain('tools_describe');
    expect(beforeMcpNames).toContain('tools_call');
    expect(beforeMcpNames).toContain('assignments_delegate');
    expect(beforeMcpNames).not.toContain('assignments_dispatch');
    const dispatch = await liveMcp.call('tools/call', { name: 'tools_describe', arguments: { names: ['assignments_dispatch'] } }) as { content: Array<{ text: string }> };
    expect(JSON.parse(dispatch.content[0]!.text).tools).toMatchObject([{ name: 'assignments_dispatch' }]);

    const searchBefore = await liveMcp.call('tools/call', { name: 'tools_search', arguments: { query: 'templates_list' } }) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(searchBefore.isError).toBe(false);
    expect((JSON.parse(searchBefore.content[0]!.text).tools as Array<{ name: string }>).map(t => t.name)).toContain('templates_list');

    const mcpCall = await liveMcp.call('tools/call', { name: 'tools_call', arguments: { name: 'templates_list', arguments: {} } }) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(mcpCall.isError).toBe(false);
    expect((JSON.parse(mcpCall.content[0]!.text).result.output.templates as Array<{ id: string }>).map(t => t.id).sort()).toEqual([
      'strict-hierarchy',
      'template-company',
    ]);

    expect((await ctx.client.command({
      protocolMajor: 1, commandId: 'uninst-runner-live', method: 'plugins.uninstall', target: ctx.instance, params: { id: 'template-runner' },
    })).status).toBe('applied');
    // Session tools/list stays frozen mid-session so prompt cache is not invalidated.
    const afterMcpNames = ((await liveMcp.call('tools/list', {})).tools as Array<{ name: string }>).map(t => t.name);
    expect(afterMcpNames).toEqual(beforeMcpNames);
    const searchAfter = await liveMcp.call('tools/call', { name: 'tools_search', arguments: { query: 'templates_list' } }) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(searchAfter.isError).toBe(false);
    expect(JSON.parse(searchAfter.content[0]!.text).tools).toEqual([]);

    expect((await ctx.client.command({
      protocolMajor: 1, commandId: 'rest-runner-live', method: 'plugins.restore', target: ctx.instance, params: { id: 'template-runner' },
    })).status).toBe('applied');
    const restoredMcpNames = ((await liveMcp.call('tools/list', {})).tools as Array<{ name: string }>).map(t => t.name);
    expect(restoredMcpNames).toEqual(beforeMcpNames);
    const callRestored = await liveMcp.call('tools/call', { name: 'tools_call', arguments: { name: 'templates_list', arguments: {} } }) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(callRestored.isError).toBe(false);
    expect((JSON.parse(callRestored.content[0]!.text).result.output.templates as Array<{ id: string }>).map(t => t.id).sort()).toEqual([
      'strict-hierarchy',
      'template-company',
    ]);

    await ctx.eng2.stop();
  }, 15_000);
});
