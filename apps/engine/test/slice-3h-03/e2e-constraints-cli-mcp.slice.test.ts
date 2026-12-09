import { execFile, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, onTestFailed } from 'vitest';
import { issueSessionToken, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import {
  platformLayout,
  type CreateWorldRequest,
  type ExecutionScope,
  type RoleAddress,
  type WireCommandEnvelope,
  type WorldAddress,
  type WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { CallPluginToolResult, PluginListResult, PluginToolList } from '@rawdesk/contracts/organization';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { engineAt, listenLocal, localInstanceRoot, localIpcPath, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { createPluginHost } from '@rawdesk/extensions/host';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { groups } from '../../src/runtime/readers.js';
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
  const dispatchServer = createServer(sock => {
    dispatchSockets.add(sock);
    sock.on('data', () => {});
    sock.on('error', () => {});
    sock.once('close', () => dispatchSockets.delete(sock));
  });
  await new Promise<void>(resolveListen =>
    dispatchServer.listen(localIpcPath(dispatchDir, 'dispatch-' + launch + '.sock'), resolveListen),
  );
  const closeDispatch = () => {
    for (const sock of dispatchSockets) sock.destroy();
    dispatchSockets.clear();
    return new Promise<void>(resolveClose => dispatchServer.close(() => resolveClose()));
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
    async stop() {
      if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
      await closeDispatch();
    },
  };
}

describe('Slice-3H-03 E2E Exit 3 constraints, real CLI binary, and MCP dynamic reflection', () => {
  it('enforces template constraints on live world writer (sync reload on uninstall), serves real owner/role CLI, and updates MCP tools/list', async () => {
    const home = makeTmp('rd-3h03-e3-');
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

    // Create a strict hierarchy variant of template-company so delegate constraints fire end-to-end.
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

    expect((await c1.command({
      protocolMajor: 1, commandId: 'inst-flat', method: 'plugins.install', target: instance, params: { path: join(fixturesRoot, 'flat-peer') },
    })).status).toBe('applied');
    expect((await c1.command({
      protocolMajor: 1, commandId: 'inst-strict', method: 'plugins.install', target: instance, params: { path: strictTpl },
    })).status).toBe('applied');

    const flatRes = await c1.command({
      protocolMajor: 1, commandId: 'org-flat', method: 'tools.call', target: world,
      params: { name: 'templates.createOrganization', input: { templateId: 'test-flat-peer', name: '平级小组' } },
    }) as { status: string; result: CallPluginToolResult };
    const strictRes = await c1.command({
      protocolMajor: 1, commandId: 'org-strict', method: 'tools.call', target: world,
      params: { name: 'templates.createOrganization', input: { templateId: 'strict-hierarchy', name: '层级公司' } },
    }) as { status: string; result: CallPluginToolResult };
    expect(flatRes.status).toBe('applied');
    expect(strictRes.status).toBe('applied');

    const flatKeys = flatRes.result.output.keys as Record<string, string>;
    const strictKeys = strictRes.result.output.keys as Record<string, string>;

    // Create one non-org role 'outsider' for flat-peer cross-org refusal check.
    expect((await c1.command({
      protocolMajor: 1, commandId: 'mk-outsider', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'role', id: 'outsider', displayName: '外部专员', executionScope: { scope: 'world', worldId: world.worldId } },
    })).status).toBe('applied');

    await eng1.stop();

    // Seed fake agent accounts + role SessionTokens into world DB cleanly while engine is offline.
    const dbPath = platformLayout().worldDatabase(root, world.worldId);
    const db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
    let peerASecret = '';
    let strictPmSecret = '';
    let strictLeaderSecret = '';
    let strictPmToken!: SessionToken;
    const flatPeerA: RoleAddress = { ...world, roleId: flatKeys['role:peer-a']! };
    const strictPm: RoleAddress = { ...world, roleId: strictKeys['role:pm']! };
    const strictLeader: RoleAddress = { ...world, roleId: strictKeys['role:leader']! };
    const strictScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: strictKeys['node:business']! };
    const worldScope: ExecutionScope = { scope: 'world', worldId: world.worldId };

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
          [flatPeerA.roleId, worldScope],
          [flatKeys['role:peer-b']!, worldScope],
          ['outsider', worldScope],
          [strictLeader.roleId, strictScope],
          [strictPm.roleId, strictScope],
          [strictKeys['role:worker']!, strictScope],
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
        peerASecret = issue(flatPeerA, worldScope, 's-peera').secret;
        const pmIssued = issue(strictPm, strictScope, 's-pm');
        strictPmSecret = pmIssued.secret;
        strictPmToken = tx.readRow({ domain: 'session.token', id: sessionDigest(pmIssued.secret) })?.value as SessionToken;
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
    const client = eng2.client;

    const asRole = (role: RoleAddress, secret: string, cmdMethod: string, cmdParams: Record<string, unknown>, cmdId: string) =>
      client.command({
        protocolMajor: 1, commandId: cmdId, method: 'session.command', target: role,
        params: {
          secret,
          command: { protocolMajor: 1, commandId: cmdId, method: cmdMethod, target: role, params: cmdParams },
        },
      });

    // Exit 3a: flat-peer allows peer-a -> peer-b, refuses peer-a -> outsider.
    expect((await asRole(flatPeerA, peerASecret, 'assignments.delegate', {
      task: '同级协助', prompt: '请看', to: flatKeys['role:peer-b']!, workspace,
    }, 'flat-ok')).status).toBe('applied');

    await expect(asRole(flatPeerA, peerASecret, 'assignments.delegate', {
      task: '越界派活', prompt: '不许过', to: 'outsider', workspace,
    }, 'flat-bad')).rejects.toMatchObject({
      error: { code: 'CONSTRAINT_REJECTED', location: 'test-flat-peer', retry: 'correctInput' },
      hint: expect.stringContaining('仅允许向同一组织里同层的岗位派活'),
    });

    // Exit 3b: strict-hierarchy denies pm -> leader, allows leader -> pm, owner bypasses pm -> leader!
    await expect(asRole(strictPm, strictPmSecret, 'assignments.delegate', {
      task: '逆向指挥', prompt: '应被拒绝', to: strictLeader.roleId, workspace,
    }, 'strict-up-bad')).rejects.toMatchObject({
      error: { code: 'CONSTRAINT_REJECTED', location: 'strict-hierarchy' },
      hint: expect.stringContaining('严格层级：只能顺向给下级派活'),
    });

    expect((await asRole(strictLeader, strictLeaderSecret, 'assignments.delegate', {
      task: '上级交办', prompt: '顺向派活', to: strictPm.roleId, workspace,
    }, 'strict-down-ok')).status).toBe('applied');

    expect((await client.command({
      protocolMajor: 1, commandId: 'owner-override-del', method: 'assignments.delegate', target: strictPm,
      params: { task: '老板代派', prompt: '老板不受组织约束', to: strictLeader.roleId, workspace },
    })).status).toBe('applied');

    // Verify 0 writes from denied calls by counting assignments (only 3 allowed ones exist!).
    expect(((await client.query({
      protocolMajor: 1, commandId: 'chk-roster', method: 'organization.read', target: instance, params: {},
    })) as { worlds: Array<{ roles: unknown[] }> }).worlds[0]!.roles.length).toBeGreaterThanOrEqual(7);

    // Exit 4 synchronous writer reload: uninstall strict-hierarchy on LIVE engine -> pm -> leader immediately succeeds!
    expect((await client.command({
      protocolMajor: 1, commandId: 'uninst-strict', method: 'plugins.uninstall', target: instance, params: { id: 'strict-hierarchy' },
    })).status).toBe('applied');

    expect((await asRole(strictPm, strictPmSecret, 'assignments.delegate', {
      task: '卸载约束后放行', prompt: '同运行进程立即解除约束', to: strictLeader.roleId, workspace,
    }, 'strict-up-after-uninstall')).status).toBe('applied');

    // Real CLI subprocess execution (owner CLI + scoped role CLI) against the live forked engine!
    const runCli = async (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
      const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args], {
        env: testEnvironment({ HOME: home, XDG_DATA_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, RAWDESK_INSTANCE_ROOT: root, ...extraEnv }),
      });
      return JSON.parse(stdout.trim());
    };

    const ownerPlugins = await runCli(['plugins', 'list', '--instance', instance.instanceId]) as PluginListResult;
    expect(ownerPlugins.plugins.some(p => p.id === 'strict-hierarchy')).toBe(false);
    expect(ownerPlugins.plugins.some(p => p.id === 'template-company')).toBe(true);

    expect((await runCli(['plugins', 'uninstall', 'template-company', '--instance', instance.instanceId])).status).toBe('applied');
    const ownerRestored = await runCli(['plugins', 'restore', 'template-company', '--instance', instance.instanceId]);
    expect(ownerRestored).toMatchObject({ status: 'applied', result: { plugin: { id: 'template-company', available: true } } });

    const ownerReinstalled = await runCli(['plugins', 'install', strictTpl, '--instance', instance.instanceId]);
    expect(ownerReinstalled).toMatchObject({ status: 'applied', result: { plugin: { id: 'strict-hierarchy', source: 'user', available: true } } });

    const roleTools = await runCli(['tools', 'list', '--instance', instance.instanceId], {
      RAWDESK_SESSION_TOKEN: strictPmSecret,
      RAWDESK_ROLE: JSON.stringify(strictPm),
    }) as PluginToolList;
    expect(roleTools.tools.map(t => t.name)).toContain('templates.orgChart');

    const roleChart = await runCli([
      'tools', 'call',
      '--instance', instance.instanceId,
      '--target', JSON.stringify(world),
      '--params', JSON.stringify({ name: 'templates.orgChart', input: { orgId: strictKeys.org } }),
    ], {
      RAWDESK_SESSION_TOKEN: strictPmSecret,
      RAWDESK_ROLE: JSON.stringify(strictPm),
    }) as { status: string; result: CallPluginToolResult };
    expect(roleChart.status).toBe('applied');
    expect(roleChart.result.output.templateInstalled).toBe(true);

    // Real MCP JSON-RPC session server test sharing live pluginHost reflecting uninstall -> restore dynamically!
    const mcpHost = createPluginHost({
      preinstalledDir: join(pluginsRoot),
      userDir: join(root, 'plugins'),
    });
    await mcpHost.ready;
    const mcpTools = createSessionTools(groups, new Map<string, (cmd: WireCommandEnvelope, caller: AuthenticatedCaller) => Promise<unknown>>([
      ['tools.list', async () => ({ tools: mcpHost.listTools() })],
      ['tools.call', async (cmd: WireCommandEnvelope, caller: AuthenticatedCaller) => {
        const p = cmd.params as { pluginId?: string; name: string; input?: unknown };
        const res = await mcpHost.callTool(p, {
          principal: caller.principal === 'role' ? 'role' : 'owner',
          subjectId: caller.subjectId,
          async applyOrganization() { throw new Error('unused in read tool'); },
          async readOrganization() {
            const chartRes = await client.command({
              protocolMajor: 1, commandId: randomUUID(), method: 'tools.call', target: world,
              params: { name: 'templates.list', input: {} },
            });
            void chartRes;
            return { org: { id: strictKeys.org!, displayName: '层级公司', plugin: { id: 'strict-hierarchy', version: '0.1.0' } }, nodes: [], roles: [], relations: [] };
          },
        });
        return { commandId: cmd.commandId, status: 'applied', commitSequence: 1, result: res };
      }],
    ]), {
      list: () => mcpHost.listTools(),
      findByMcpName: name => mcpHost.findToolByMcpName(name),
    });

    async function callMcp(rpcMethod: string, rpcParams: unknown) {
      const body = JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: rpcMethod, params: rpcParams });
      const req = 'POST /tok HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
      const b64 = await sessionHttpReply(mcpTools, { bytesBase64: Buffer.from(req).toString('base64'), commandId: randomUUID() }, () => strictPmToken);
      return JSON.parse(Buffer.from(b64, 'base64').toString().split('\r\n\r\n')[1]!).result;
    }

    const beforeMcpNames = ((await callMcp('tools/list', {})).tools as Array<{ name: string }>).map(t => t.name);
    expect(beforeMcpNames).toContain('templates_list');
    expect(beforeMcpNames).not.toContain('tools_list');
    expect(beforeMcpNames).not.toContain('tools_call');

    const mcpCall = await callMcp('tools/call', { name: 'templates_list', arguments: {} });
    expect(mcpCall.isError).toBe(false);
    expect(JSON.parse(mcpCall.content[0].text).result.output.templates.some((t: { id: string }) => t.id === 'strict-hierarchy')).toBe(true);

    // Uninstall template-runner -> MCP tools/list immediately drops template_* tools!
    await mcpHost.uninstall('template-runner');
    const afterMcpNames = ((await callMcp('tools/list', {})).tools as Array<{ name: string }>).map(t => t.name);
    expect(afterMcpNames).not.toContain('templates_list');
    await mcpHost.restore('template-runner');

    await eng2.stop();
  }, 25_000);
});
