import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, onTestFailed } from 'vitest';
import type { CreateWorldRequest, ExecutionScope, RoleAddress, WorldAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { CallPluginToolResult } from '@rawdesk/contracts/organization';
import { engineAt, listenLocal, localInstanceRoot, localIpcPath, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { BUILTIN_COMMON_UPFRONT_TOOLS, BUILTIN_RAW_ROLE_ID, BUILTIN_RAW_UPFRONT_TOOLS, worldAddressFor } from '@rawdesk/organization/world';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../..');
const engineEntry = join(repoRoot, 'apps/engine/target/src/main.js');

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

type McpSessionHandle = {
  roleId: string;
  packet: {
    resume?: { vendorSessionId: string; generation: number };
    open: {
      tree: { treeId: string; launchId: string; treeGeneration: number };
      workspace: WorkspaceRef;
      permit: {
        binding: {
          accountRef: string;
          accountConfigVersion: string;
          settingsVersion: string;
          round: { role: RoleAddress; attemptId: string; roundId: string; sessionId: string; occupancyGeneration: number };
        };
      };
      header: { requestId: string };
    };
  };
  call(rpcMethod: string, rpcParams: unknown): Promise<{ result?: Record<string, unknown>; error?: Record<string, unknown> }>;
  completeRound(vendorSessionId: string, generation: number): Promise<void>;
};

async function attachDispatchRound(
  endpoint: LocalEndpoint,
  instance: { deviceId: string; instanceId: string },
  dispatchSock: Socket,
  packet: McpSessionHandle['packet'] & { challenge: { challenge: string; header: Record<string, unknown> } },
  trackResource: (closeFn: () => Promise<void> | void) => void,
): Promise<McpSessionHandle> {
  const { tree, permit } = packet.open;
  const { challenge, header } = packet.challenge;
  const replyHeader = { ...header, sender: header.receiver, receiver: header.sender };
  const treeSockets = join(socketDirectory(endpoint), tree.launchId);
  mkdirSync(treeSockets, { recursive: true });

  const mcpToken = 'mcp_' + randomUUID().replace(/-/g, '');
  const pendingReplies = new Map<string, (reply: { bytesBase64: string }) => void>();
  const pendingDispatch = new Map<string, { resolve(): void; reject(err: Error): void }>();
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
        const res = pendingReplies.get(msg.commandId);
        if (res) {
          pendingReplies.delete(msg.commandId);
          res({ bytesBase64: msg.bytesBase64 });
        }
      }
    });
  });

  trackResource(async () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    await Promise.all(servers.map(srv => new Promise<void>(res => srv.close(() => res()))));
  });

  const dispatchLines = createInterface({ input: dispatchSock });
  dispatchSock.once('close', () => dispatchLines.close());
  dispatchLines.on('line', line => {
    const msg = JSON.parse(line) as { id?: string; error?: string };
    if (!msg.id) return;
    const handler = pendingDispatch.get(msg.id);
    if (!handler) return;
    pendingDispatch.delete(msg.id);
    if (msg.error) handler.reject(new Error(msg.error));
    else handler.resolve();
  });

  const sendDispatch = (id: string, method: string, params: unknown) => {
    const p = Promise.withResolvers<void>();
    pendingDispatch.set(id, p);
    dispatchSock.write(JSON.stringify({ id, method, params }) + '\n');
    return p.promise;
  };

  await sendDispatch('chk-' + tree.launchId, 'report', {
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
  });
  await sendDispatch('con-' + tree.launchId, 'consume', permit);
  await sendDispatch('cnf-' + tree.launchId, 'confirm', {
    kind: 'tree.identity',
    tree,
    challenge,
    header: replyHeader,
    bootId: 'boot-toolset',
    executableDigest: 'a'.repeat(64),
    fileDescriptorLimit: 1024,
    positions: [],
    unconfirmedBytes: 0,
    proxy: { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1 },
    agent: { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 2 },
  });

  return {
    roleId: permit.binding.round.role.roleId,
    packet,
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
      return JSON.parse(decoded.split('\r\n\r\n')[1]!) as { result?: Record<string, unknown>; error?: Record<string, unknown> };
    },
    async completeRound(vendorSessionId: string, generation: number) {
      const target = { round: permit.binding.round, vendorSessionId, vendorConnectionGeneration: generation };
      await sendDispatch('open-' + tree.launchId, 'report', {
        kind: 'driver.roundOpenedV2',
        header: { ...replyHeader, requestId: randomUUID() },
        openRequestId: packet.open.header.requestId,
        session: { tree, driverLaunchId: 'drv-' + tree.launchId, vendorInstanceId: 'vi-toolset' },
        target,
        sourceRef: 'open-' + tree.launchId,
        runtime: {
          driverId: 'claude',
          platform: process.platform,
          authMode: 'subscription',
          execution: instance,
          accountRef: permit.binding.accountRef,
          accountConfigVersion: permit.binding.accountConfigVersion,
          configurationDigest: 'cfg-digest',
          actualDriverVersion: '0.3.316',
          actualExecutableVersion: '2.1.316',
        },
        workspaceIdentity: { workspace: packet.open.workspace, volumeId: 'vol', fileId: 'file' },
        settings: { state: 'submitted', settingsVersion: permit.binding.settingsVersion, sourceRef: 'set-' + tree.launchId },
      });
      await sendDispatch('fin-' + tree.launchId, 'report', {
        kind: 'driver.terminal',
        header: { ...replyHeader, requestId: randomUUID() },
        target,
        state: 'completed',
        sourceRef: 'fin-' + tree.launchId,
      });
    },
  };
}

async function bootLiveEngine(prefix: string) {
  const home = makeTmp(prefix);
  const instanceId = 'et-' + basename(home);
  const root = localInstanceRoot(home, instanceId);
  mkdirSync(root, { recursive: true });
  const instance = { deviceId: 'mac-et', instanceId };
  const endpoint: LocalEndpoint = { instanceRoot: root, instanceId };
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  const launch = 'launch-' + randomUUID().slice(0, 6);
  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    accounts: {
      'claude-local': {
        discovered: true,
        driverId: 'claude',
        authMode: 'subscription',
        configDir: root,
        executable: '/bin/claude',
        driverVersion: '0.3.316',
        model: 'claude-sonnet-5-5',
        currency: 'USD',
        estimatedMicros: 1,
        estimateSource: 'test',
        windows: [],
      },
    },
    localAgents: [{
      name: 'Claude Code',
      executable: '/bin/claude',
      configDir: root,
      state: 'available',
      version: '2.1.316',
      driverVersion: '0.3.316',
      authenticated: true,
      registration: { driverId: 'claude', configRef: 'claude-local', authMode: 'subscription', execution: instance },
    }],
  }));

  const dispatchDir = socketDirectory(endpoint);
  mkdirSync(dispatchDir, { recursive: true });
  const queueByRole = new Map<string, Array<PromiseWithResolvers<McpSessionHandle>>>();
  const nextSession = (roleId: string): Promise<McpSessionHandle> => {
    const q = queueByRole.get(roleId) ?? [];
    const p = Promise.withResolvers<McpSessionHandle>();
    q.push(p);
    queueByRole.set(roleId, q);
    return p.promise;
  };
  const deliverSession = (roleId: string, promise: Promise<McpSessionHandle>) => {
    const q = queueByRole.get(roleId);
    const waiter = q?.shift();
    if (waiter) {
      promise.then(waiter.resolve, waiter.reject);
    } else {
      const p = Promise.withResolvers<McpSessionHandle>();
      promise.then(p.resolve, p.reject);
      queueByRole.set(roleId, [p]);
    }
  };

  const dispatchSockets = new Set<Socket>();
  const resourceCleanups: Array<() => Promise<void> | void> = [];
  const dispatchServer = createServer(sock => {
    dispatchSockets.add(sock);
    sock.on('error', () => {});
    sock.once('close', () => dispatchSockets.delete(sock));
    const lines = createInterface({ input: sock });
    sock.once('close', () => lines.close());
    lines.once('line', line => {
      try {
        const packet = JSON.parse(line) as McpSessionHandle['packet'] & {
          challenge?: { challenge: string; header: Record<string, unknown> };
          holder?: unknown;
          wakeHost?: unknown;
        };
        if (packet.holder !== undefined || packet.wakeHost !== undefined) {
          sock.end(JSON.stringify({ value: null }) + '\n');
          return;
        }
        const roleId = packet.open?.permit?.binding?.round?.role?.roleId;
        if (roleId && packet.challenge) {
          deliverSession(roleId, attachDispatchRound(endpoint, instance, sock, packet as McpSessionHandle['packet'] & { challenge: { challenge: string; header: Record<string, unknown> } }, fn => resourceCleanups.push(fn)));
        }
      } catch {
        // Ignore teardown parse errors.
      }
    });
  });
  await new Promise<void>(res => dispatchServer.listen(localIpcPath(dispatchDir, 'dispatch-' + launch + '.sock'), res));
  const supervisorListener = await listenLocal(endpoint, 'supervisor', async function* () {
    yield { ...instance, engineLaunchId: launch };
  });

  const child: ChildProcess = fork(engineEntry, ['--instance=' + instanceId], {
    cwd: root,
    execArgv: [],
    env: testEnvironment({ HOME: home, XDG_DATA_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, RAWDESK_INSTANCE_ROOT: root, RAWDESK_EXECUTION_LINK: 'exec-' + launch }),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stopped = false;
  const closed = once(child, 'close').then(() => { stopped = true; });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  onTestFailed(() => { if (stderr) console.error(`Engine stderr (${launch}):\n${stderr}`); });

  cleanups.push(async () => {
    if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
    for (const s of dispatchSockets) s.destroy();
    dispatchSockets.clear();
    while (resourceCleanups.length) {
      try { await resourceCleanups.pop()!(); } catch { /* best-effort */ }
    }
    await supervisorListener.close();
    await new Promise<void>(res => dispatchServer.close(() => res()));
  });

  const started = once(child, 'message');
  child.send({
    instance, endpoint, launch, buildId: basename(root), previous: [],
    build: { buildId: 'toolset-slice', artifactDigest: '1'.repeat(64) },
  });
  await Promise.race([started, closed.then(() => { throw Error(stderr || 'Engine exited before registration'); })]);
  writeFileSync(join(root, 'current-launch'), launch + '\n');

  return {
    instance,
    endpoint,
    client: engineAt(endpoint, launch),
    nextSession,
    workspace: { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' } as WorkspaceRef,
  };
}

describe('Live engine upfront tool enforcement via public commands', () => {
  it('enforces Worker/RAW/default role tool lists on live MCP sessions and updates tools cleanly across rounds on settings revision', async () => {
    const live = await bootLiveEngine('rd-live-toolset-');
    const c = live.client;
    const owner = { source: live.instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };

    // 1. Create world with RAW using public command.
    const createCmd: CreateWorldRequest = {
      protocolMajor: 1, commandId: 'mk-w', method: 'organization.create', target: live.instance, params: { workspace: live.workspace },
    };
    const world: WorldAddress = worldAddressFor(createCmd, owner);
    expect((await c.command(createCmd)).status).toBe('applied');

    // 2. Build template-company org + Worker + hand-created role without preload list via ONLY public commands.
    const orgId = ((await c.command({
      protocolMajor: 1, commandId: 'mk-org', method: 'tools.call', target: world,
      params: { name: 'templates.createOrganization', input: { templateId: 'template-company', name: '公开命令测试公司' } },
    })) as { result: CallPluginToolResult }).result.output.orgId as string;

    const bizId = ((await c.command({
      protocolMajor: 1, commandId: 'mk-biz', method: 'tools.call', target: world,
      params: { name: 'templates.addNode', input: { orgId, kind: 'business', name: '主业' } },
    })) as { result: CallPluginToolResult }).result.output.nodeId as string;

    const deptId = ((await c.command({
      protocolMajor: 1, commandId: 'mk-dept', method: 'tools.call', target: world,
      params: { name: 'templates.addNode', input: { orgId, kind: 'department', name: '产研', parentNodeId: bizId } },
    })) as { result: CallPluginToolResult }).result.output.nodeId as string;

    const workerId = ((await c.command({
      protocolMajor: 1, commandId: 'mk-worker', method: 'tools.call', target: world,
      params: { name: 'templates.addRole', input: { orgId, kind: 'worker', nodeId: deptId } },
    })) as { result: CallPluginToolResult }).result.output.roleId as string;

    expect((await c.command({
      protocolMajor: 1, commandId: 'mk-plain', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'role', id: 'manual-plain', displayName: '无清单岗', executionScope: { scope: 'world', worldId: world.worldId } },
    })).status).toBe('applied');

    const worldScope: ExecutionScope = { scope: 'world', worldId: world.worldId };
    const bizScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: bizId };
    const rawAddr: RoleAddress = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
    const workerAddr: RoleAddress = { ...world, roleId: workerId };
    const plainAddr: RoleAddress = { ...world, roleId: 'manual-plain' };

    // 3. Appoint local agent to RAW, Worker, and plain role via public occupancy.selectAgent.
    for (const [role, scope, tag] of [
      [rawAddr, worldScope, 'sel-raw'],
      [workerAddr, bizScope, 'sel-worker'],
      [plainAddr, worldScope, 'sel-plain'],
    ] as const) {
      expect((await c.command({
        protocolMajor: 1, commandId: tag, method: 'occupancy.selectAgent', target: role, expectedVersion: 0,
        params: { agent: { driverId: 'claude', execution: live.instance }, scope, occupancyGeneration: 0, model: 'claude-sonnet-5-5' },
      })).status).toBe('applied');
    }

    // 4. Wake RAW, Worker, and plain role via public conversation.send -> live engine opens MCP channels.
    const rawWait = live.nextSession(BUILTIN_RAW_ROLE_ID);
    const workerWait = live.nextSession(workerId);
    const plainWait = live.nextSession('manual-plain');
    for (const [role, body, tag] of [
      [rawAddr, '查看空世界并调用模板', 'wake-raw'],
      [workerAddr, '开工', 'wake-worker'],
      [plainAddr, '开工', 'wake-plain'],
    ] as const) {
      expect((await c.command({
        protocolMajor: 1, commandId: tag, method: 'conversation.send', target: world,
        params: { recipients: [role], messageId: 'm-' + tag, body },
      })).status).toBe('received');
    }

    const [rawSess, workerSess, plainSess] = await Promise.all([rawWait, workerWait, plainWait]);

    // Check RAW: engine list (no templates_*), discovers template tools via empty-world prompt wording ("用模板工具来建") and calls templates_orgChart.
    const rawList = (await rawSess.call('tools/list', {})).result!.tools as Array<{ name: string; _meta?: object }>;
    expect(new Set(rawList.map(t => t.name))).toEqual(new Set([
      ...BUILTIN_RAW_UPFRONT_TOOLS, 'tools_search', 'tools_describe', 'tools_call',
    ]));
    expect(rawList.some(t => t.name.startsWith('templates_'))).toBe(false);
    const rawSearch = await rawSess.call('tools/call', { name: 'tools_search', arguments: { query: '用模板工具来建' } });
    expect(rawSearch.result!.isError).toBe(false);
    expect(JSON.parse((rawSearch.result!.content as Array<{ text: string }>)[0]!.text).tools.map((t: { name: string }) => t.name))
      .toContain('templates_createOrganization');
    const rawOrgChart = await rawSess.call('tools/call', {
      name: 'tools_call',
      arguments: { commandId: 'raw-chart-1', name: 'templates_orgChart', arguments: { orgId } },
    });
    expect(rawOrgChart.result!.isError).toBe(false);
    const rawChartPayload = JSON.parse((rawOrgChart.result!.content as Array<{ text: string }>)[0]!.text);
    expect(rawChartPayload.result.output.org.id).toBe(orgId);

    // Check Plain Role (no preload list): gets ONLY Common defaults + discovery tools.
    const plainList = (await plainSess.call('tools/list', {})).result!.tools as Array<{ name: string; _meta?: object }>;
    expect(new Set(plainList.map(t => t.name))).toEqual(new Set([
      ...BUILTIN_COMMON_UPFRONT_TOOLS, 'tools_search', 'tools_describe', 'tools_call',
    ]));
    for (const t of plainList) expect(t._meta).toEqual({ 'anthropic/alwaysLoad': true });

    // Check Company Worker: gets ONLY 13 Worker tools + discovery; discovers out-of-list revisions_list and calls it with error & success parity.
    const workerListR1 = (await workerSess.call('tools/list', {})).result!.tools as Array<{ name: string; _meta?: object }>;
    expect(new Set(workerListR1.map(t => t.name))).toEqual(new Set([
      ...BUILTIN_COMMON_UPFRONT_TOOLS, 'assignments_claim', 'artifacts_register', 'artifacts_read',
      'tools_search', 'tools_describe', 'tools_call',
    ]));
    for (const t of workerListR1) expect(t._meta).toEqual({ 'anthropic/alwaysLoad': true });

    const wSearch = await workerSess.call('tools/call', { name: 'tools_search', arguments: { query: 'revisions_list' } });
    expect(JSON.parse((wSearch.result!.content as Array<{ text: string }>)[0]!.text).tools.map((t: { name: string }) => t.name))
      .toContain('revisions_list');

    const wDescribe = await workerSess.call('tools/call', { name: 'tools_describe', arguments: { names: ['revisions_list'] } });
    expect((JSON.parse((wDescribe.result!.content as Array<{ text: string }>)[0]!.text).tools[0] as { inputSchema: unknown }).inputSchema).toBeDefined();

    const directOk = await workerSess.call('tools/call', {
      name: 'revisions_list',
      arguments: { params: { subject: { kind: 'role', id: workerId } } },
    });
    const viaCallOk = await workerSess.call('tools/call', {
      name: 'tools_call',
      arguments: { name: 'revisions_list', arguments: { commandId: 'rev-w-1', params: { subject: { kind: 'role', id: workerId } } } },
    });
    expect(viaCallOk.result!.isError).toBe(false);
    expect(JSON.parse((viaCallOk.result!.content as Array<{ text: string }>)[0]!.text).revisions)
      .toEqual(JSON.parse((directOk.result!.content as Array<{ text: string }>)[0]!.text).revisions);

    // Invalid args on out-of-list tool via tools_call match direct call error code & hint.
    const badDirect = await workerSess.call('tools/call', {
      name: 'revisions_list',
      arguments: { params: { subject: { kind: 'bad', id: workerId } } },
    });
    const badViaCall = await workerSess.call('tools/call', {
      name: 'tools_call',
      arguments: { name: 'revisions_list', arguments: { params: { subject: { kind: 'bad', id: workerId } } } },
    });
    expect(badViaCall.result!.isError).toBe(true);
    expect(JSON.parse((badViaCall.result!.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      error: {
        code: JSON.parse((badDirect.result!.content as Array<{ text: string }>)[0]!.text).error.code,
        location: JSON.parse((badDirect.result!.content as Array<{ text: string }>)[0]!.text).error.location,
      },
      hint: JSON.parse((badDirect.result!.content as Array<{ text: string }>)[0]!.text).hint,
    });

    // 5. Complete Worker Round 1 with vendorSessionId, revise worker settings via public command, verify next round updates tools without changing vendor session.
    const r1SessionId = workerSess.packet.open.permit.binding.round.sessionId;
    await workerSess.completeRound('vs-worker-1', 1);

    const rosterBefore = (await c.query({ protocolMajor: 1, commandId: 'q-org-1', method: 'organization.read', target: live.instance, params: {} })) as {
      worlds: Array<{ structure: { objects: Array<{ subject: { kind: string; id: string }; version: number; settings?: { prompt?: string; terminal?: boolean; upfrontTools?: string[] } }> } }>;
    };
    const workerObj = rosterBefore.worlds[0]!.structure.objects.find(o => o.subject.kind === 'role' && o.subject.id === workerId)!;
    const nextUpfront = [...(workerObj.settings?.upfrontTools ?? []).filter(n => n !== 'artifacts_read' && n !== 'activity_query'), 'revisions_list'];

    expect((await c.command({
      protocolMajor: 1, commandId: 'rev-worker-upfront', method: 'organization.reviseSettings', target: world,
      expectedVersion: workerObj.version,
      params: {
        subject: { kind: 'role', id: workerId },
        settings: { ...workerObj.settings, upfrontTools: nextUpfront },
      },
    })).status).toBe('applied');

    // Reading role settings reflects updated upfrontTools immediately.
    const rosterAfter = (await c.query({ protocolMajor: 1, commandId: 'q-org-2', method: 'organization.read', target: live.instance, params: {} })) as typeof rosterBefore;
    expect(rosterAfter.worlds[0]!.structure.objects.find(o => o.subject.kind === 'role' && o.subject.id === workerId)?.settings?.upfrontTools)
      .toEqual(nextUpfront);

    // Send round 2 wake to Worker -> resumes same vendorSessionId & sessionId with updated upfront tools!
    const workerWaitR2 = live.nextSession(workerId);
    expect((await c.command({
      protocolMajor: 1, commandId: 'wake-worker-r2', method: 'conversation.send', target: world,
      params: { recipients: [workerAddr], messageId: 'm-worker-r2', body: '第二轮按新清单工作' },
    })).status).toBe('received');

    const workerSessR2 = await workerWaitR2;
    expect(workerSessR2.packet.open.permit.binding.round.sessionId).toBe(r1SessionId);
    expect(workerSessR2.packet.resume).toMatchObject({ vendorSessionId: 'vs-worker-1', generation: 2 });

    const workerListR2 = (await workerSessR2.call('tools/list', {})).result!.tools as Array<{ name: string; _meta?: object }>;
    const r2Names = new Set(workerListR2.map(t => t.name));
    expect(r2Names.has('revisions_list')).toBe(true);
    expect(r2Names.has('artifacts_read')).toBe(false);
    expect(r2Names.has('activity_query')).toBe(false);

    // Revising settings while Round 2 is still running must NOT mutate Round 2's frozen tools/list mid-session.
    expect((await c.command({
      protocolMajor: 1, commandId: 'rev-worker-midround', method: 'organization.reviseSettings', target: world,
      expectedVersion: workerObj.version + 1,
      params: {
        subject: { kind: 'role', id: workerId },
        settings: { ...workerObj.settings, upfrontTools: [...nextUpfront, 'workspaces_list'] },
      },
    })).status).toBe('applied');
    const workerListR2Mid = (await workerSessR2.call('tools/list', {})).result!.tools as Array<{ name: string }>;
    expect(workerListR2Mid.map(t => t.name)).toEqual(workerListR2.map(t => t.name));
  }, 20_000);
});
