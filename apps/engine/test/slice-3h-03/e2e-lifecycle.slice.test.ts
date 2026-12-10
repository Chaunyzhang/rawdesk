import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, onTestFailed } from 'vitest';
import { issueSessionToken } from '@rawdesk/command-runtime/session-caller';
import {
  platformLayout,
  type CreateWorldRequest,
  type CreatedOrganization,
  type ExecutionScope,
  type RoleAddress,
  type WorldAddress,
  type WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { PluginListResult, PluginMutationResult, PluginToolList, CallPluginToolResult } from '@rawdesk/contracts/organization';
import { engineAt, localInstanceRoot, localIpcPath, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { settingsFor } from '../../src/execution/role-input.js';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../..');
const engineEntry = join(repoRoot, 'apps/engine/target/src/main.js');
const fixturesRoot = join(repoRoot, 'plugins/template-runner/test/fixtures');

// e3bde546 baseline RAW texts (Responsibility + raw->leader link + DefaultPrompt).
const E3_RAW_RESPONSIBILITY =
  '承接老板交办，作为贴身管家主动跟进世界内各事项进展，及时提醒待办、阻塞与需要老板拍板的事。';
const E3_RAW_DEFAULT_PROMPT = [
  '你是这个世界的贴身管家 RAW。保持贴身管家口吻，主动跟进事务进展，及时汇报结果并提醒待办、阻塞和需要拍板的事项。',
  '本轮正式回复只进入你与老板的对话（owner/raw）。开工前先向老板说清还缺哪些材料；遇到需要老板判断的冲突或不可逆动作前，先在聊天里汇报做了什么、为什么这样做、结果和风险。要老板拿主意、做选择时，用 inbox_ask 给老板发提问卡，把选项写清；不用厂商自带的提问框（老板那边答不了）；老板答了会叫醒你。',
  '需要细节时再查历史原文，不编造未核实的事实。',
  '',
  '关注这个世界的整体目标和各项业务的进展摘要。要帮手时用 assignments_delegate 派 Worker：一次调用就派出去，老板看得见、能插话，做完会叫醒你；通常不推荐使用厂商原生子代理。派出的临时 Worker 交货后不再需要，就用 occupancy_close 收回。派活时对方还没连 Agent（派单回执会写明），不要让老板自己去连：用 inbox_ask 给老板发提问卡问想给它用哪个 Agent，选项可以列 agents_list 给出的本机能用的 Agent；老板答了会叫醒你，你再用 occupancy_selectAgent 给它连上，连上后单子会自动开工。给其他岗位（包括叫醒你的岗位）传结果，用 conversation_send 写明收件人；在群里发言用 conversation_send 的 kind=post。回老板的话：第一句先说结论，办到哪了、要老板做什么。用大白话，不写文件路径、行号、代码里的名字、内部状态名和编号，老板要看再给。多件事分点，每段不超过四句，长的加小标题。Worker 或子代理交回的技术笔记，先消化，再用自己的话转述，不原样转。',
].join('\n');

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
      // Best-effort cleanup of temp roots and engine children.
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
    env: testEnvironment({ HOME: home, XDG_DATA_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, RAWDESK_INSTANCE_ROOT: root, RAWDESK_EXECUTION_LINK: '3h03-link-' + launch }),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stopped = false;
  const closed = once(child, 'close').then(() => { stopped = true; });
  cleanups.push(async () => {
    await closeDispatch();
    if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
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
  return {
    client: engineAt(endpoint, launch),
    async stop() {
      await closeDispatch();
      if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    },
  };
}

describe('Slice-3H-03 E2E Exits 1, 2, 4, 5 on real engine process', () => {
  it('Exit 1: boots cleanly without plugins/ dir, creates RAW-only world, persists across restart, and rejects presetId', async () => {
    const home = makeTmp('rd-3h03-e1-');
    const instanceId = 'e1-' + basename(home);
    const root = localInstanceRoot(home, instanceId);
    mkdirSync(root, { recursive: true });
    const instance = { deviceId: 'mac-e1', instanceId };
    const endpoint = { instanceRoot: root, instanceId };
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    const workspace: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };

    const missingPlugins = join(home, 'absent-plugins');
    const eng1 = await bootEngine(home, root, instance, endpoint, 'e1-launch-1', { pluginsDir: missingPlugins });
    const c1 = eng1.client;

    const plugins = await c1.query({
      protocolMajor: 1, commandId: 'q-p', method: 'plugins.list', target: instance, params: {},
    }) as PluginListResult;
    expect(plugins.plugins).toEqual([]);

    const tools = await c1.query({
      protocolMajor: 1, commandId: 'q-t', method: 'tools.list', target: instance, params: {},
    }) as PluginToolList;
    expect(tools.tools).toEqual([]);

    // Reject legacy presetId field cleanly at protocol validation.
    await expect(c1.command({
      protocolMajor: 1, commandId: 'bad-preset', method: 'organization.create', target: instance,
      params: { presetId: 'default', workspace },
    } as never)).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

    const created = await c1.command({
      protocolMajor: 1, commandId: 'mk-world', method: 'organization.create', target: instance, params: { workspace },
    });
    expect(created.status).toBe('applied');

    const rosterBefore = await c1.query({
      protocolMajor: 1, commandId: 'r1', method: 'organization.read', target: instance, params: {},
    }) as { worlds: CreatedOrganization[] };
    expect(rosterBefore.worlds).toHaveLength(1);
    const w = rosterBefore.worlds[0]!.world;
    expect(rosterBefore.worlds[0]!.structure?.orgs).toEqual([]);
    expect(rosterBefore.worlds[0]!.roles.map(r => r.address.roleId)).toEqual([BUILTIN_RAW_ROLE_ID]);

    await eng1.stop();

    const eng2 = await bootEngine(home, root, instance, endpoint, 'e1-launch-2', {
      pluginsDir: missingPlugins,
      previous: [{ world: w, build: { buildId: '3h03', artifactDigest: '1'.repeat(64) }, engineLaunchId: 'e1-launch-1', writerEpoch: 1 }],
    });
    const rosterAfter = await eng2.client.query({
      protocolMajor: 1, commandId: 'r2', method: 'organization.read', target: instance, params: {},
    }) as { worlds: CreatedOrganization[] };
    expect(rosterAfter.worlds[0]!.roles.map(r => r.address.roleId)).toEqual([BUILTIN_RAW_ROLE_ID]);
    await eng2.stop();
  }, 20_000);

  it('Exits 2, 4 & 5: creates two isolated orgs with template-company, matches e3bde546 RAW prompt, delegates without baseRoleId, survives uninstall/restore, and installs custom/rejects invalid templates', async () => {
    const home = makeTmp('rd-3h03-e245-');
    const instanceId = 'e2-' + basename(home);
    const root = localInstanceRoot(home, instanceId);
    mkdirSync(root, { recursive: true });
    const instance = { deviceId: 'mac-e2', instanceId };
    const endpoint = { instanceRoot: root, instanceId };
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    const workspace: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };

    const eng1 = await bootEngine(home, root, instance, endpoint, 'e245-1');
    const client = eng1.client;

    // Exit 2: default preinstalled plugins loaded.
    const listedPlugins = await client.query({
      protocolMajor: 1, commandId: 'p-list', method: 'plugins.list', target: instance, params: {},
    }) as PluginListResult;
    expect(listedPlugins.plugins.map(p => `${p.id}:${p.source}:${p.available}`)).toEqual([
      'template-company:preinstalled:true',
      'template-runner:preinstalled:true',
    ]);

    const createWorldCmd: CreateWorldRequest = {
      protocolMajor: 1, commandId: 'w-init', method: 'organization.create', target: instance, params: { workspace },
    };
    const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const world: WorldAddress = worldAddressFor(createWorldCmd, owner);
    expect((await client.command(createWorldCmd)).status).toBe('applied');

    // Call templates.list & create two orgs via template-company.
    const tplList = await client.command({
      protocolMajor: 1, commandId: 't-list', method: 'tools.call', target: world,
      params: { name: 'templates.list', input: {} },
    }) as { status: string; result: CallPluginToolResult };
    expect(tplList.status).toBe('applied');
    expect((tplList.result.output.templates as Array<{ id: string }>).map(t => t.id)).toEqual(['template-company']);

    const cOrgA = await client.command({
      protocolMajor: 1, commandId: 'org-a', method: 'tools.call', target: world,
      params: { pluginId: 'template-runner', name: 'templates.createOrganization', input: { templateId: 'template-company', name: '跨境电商' } },
    }) as { status: string; result: CallPluginToolResult };
    expect(cOrgA.status).toBe('applied');
    const orgIdA = cOrgA.result.output.orgId as string;

    const addNode = async (cli: typeof client, cmdId: string, orgId: string, kind: string, name: string, parentNodeId?: string) => {
      const res = await cli.command({
        protocolMajor: 1, commandId: cmdId, method: 'tools.call', target: world,
        params: { pluginId: 'template-runner', name: 'templates.addNode', input: { orgId, kind, name, ...(parentNodeId && { parentNodeId }) } },
      }) as { status: string; result: CallPluginToolResult };
      expect(res.status).toBe('applied');
      return res.result.output.nodeId as string;
    };
    const addRole = async (cli: typeof client, cmdId: string, orgId: string, kind: string, nodeId?: string) => {
      const res = await cli.command({
        protocolMajor: 1, commandId: cmdId, method: 'tools.call', target: world,
        params: { pluginId: 'template-runner', name: 'templates.addRole', input: { orgId, kind, ...(nodeId && { nodeId }) } },
      }) as { status: string; result: CallPluginToolResult };
      expect(res.status).toBe('applied');
      return res.result.output.roleId as string;
    };

    const bizA = await addNode(client, 'org-a-biz', orgIdA, 'business', '主业务');
    const deptA = await addNode(client, 'org-a-dept', orgIdA, 'department', '研发部', bizA);
    const leaderA = await addRole(client, 'org-a-leader', orgIdA, 'leader', bizA);
    const pmA = await addRole(client, 'org-a-pm', orgIdA, 'pm', deptA);
    const workerA = await addRole(client, 'org-a-worker', orgIdA, 'worker', deptA);

    // Verify exact e3bde546 baseline RAW prompt right after first leader joins template-company org!
    await eng1.stop();
    const dbPath = platformLayout().worldDatabase(root, world.worldId);
    const dbCheck1 = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
    try {
      const writerCheck = worldTransactions(dbCheck1, world);
      writerCheck.commit({ protocolMajor: 1, commandId: 'chk-raw', method: 'fixture.checkRaw', target: world, params: {} }, owner, tx => {
        const rawSettings = settingsFor(tx, { ...world, roleId: BUILTIN_RAW_ROLE_ID }, { scope: { scope: 'world', worldId: world.worldId } });
        expect(rawSettings.prompt).toBe([E3_RAW_RESPONSIBILITY, '协调业务目标与进展汇报', E3_RAW_DEFAULT_PROMPT].join('\n\n'));
        return { commandId: 'chk-raw', status: 'applied', commitSequence: tx.commitSequence, result: {} };
      });
    } finally {
      dbCheck1.close();
    }

    const eng1b = await bootEngine(home, root, instance, endpoint, 'e245-1b', {
      previous: [{ world, build: { buildId: '3h03', artifactDigest: '1'.repeat(64) }, engineLaunchId: 'e245-1', writerEpoch: 1 }],
    });
    const client1b = eng1b.client;

    const cOrgB = await client1b.command({
      protocolMajor: 1, commandId: 'org-b', method: 'tools.call', target: world,
      params: { pluginId: 'template-runner', name: 'templates.createOrganization', input: { templateId: 'template-company', name: '内容' } },
    }) as { status: string; result: CallPluginToolResult };
    expect(cOrgB.status).toBe('applied');
    const orgIdB = cOrgB.result.output.orgId as string;
    const bizB = await addNode(client1b, 'org-b-biz', orgIdB, 'business', '内容业务');
    const deptB = await addNode(client1b, 'org-b-dept', orgIdB, 'department', '编辑部', bizB);
    await addRole(client1b, 'org-b-leader', orgIdB, 'leader', bizB);
    const pmB = await addRole(client1b, 'org-b-pm', orgIdB, 'pm', deptB);
    const workerB = await addRole(client1b, 'org-b-worker', orgIdB, 'worker', deptB);

    // Replay tools.call with identical commandId -> returns original orgId without creating a duplicate org.
    const replayFirst = await client1b.command({
      protocolMajor: 1, commandId: 'org-replay-same', method: 'tools.call', target: world,
      params: { pluginId: 'template-runner', name: 'templates.createOrganization', input: { templateId: 'template-company', name: '幂等验证' } },
    }) as { status: string; result: CallPluginToolResult };
    const replaySecond = await client1b.command({
      protocolMajor: 1, commandId: 'org-replay-same', method: 'tools.call', target: world,
      params: { pluginId: 'template-runner', name: 'templates.createOrganization', input: { templateId: 'template-company', name: '幂等验证' } },
    }) as { status: string; result: CallPluginToolResult };
    expect(replayFirst.status).toBe('applied');
    expect(replaySecond.status).toBe('applied');
    expect(replaySecond.result.output.orgId).toBe(replayFirst.result.output.orgId);
    await expect(client1b.command({
      protocolMajor: 1, commandId: 'org-replay-same', method: 'tools.call', target: world,
      params: { pluginId: 'template-runner', name: 'templates.createOrganization', input: { templateId: 'template-company', name: '不同名字冲突' } },
    })).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });

    const keysA: Record<string, string> = {
      org: orgIdA,
      'node:business': bizA,
      'role:leader': leaderA,
      'role:pm': pmA,
      'role:worker': workerA,
    };
    expect(orgIdA).not.toBe(orgIdB);
    expect(pmA).not.toBe(pmB);
    expect(workerA).not.toBe(workerB);

    // Verify organization.read shows three distinct orgs (two initial + one idempotent replay) with plugin metadata.
    const roster = await client1b.query({
      protocolMajor: 1, commandId: 'r-two', method: 'organization.read', target: instance, params: {},
    }) as { worlds: CreatedOrganization[] };
    const orgs = roster.worlds[0]!.structure!.orgs!;
    expect(orgs).toHaveLength(3);
    expect(orgs.map(o => ({ displayName: o.displayName, plugin: o.plugin }))).toEqual(
      expect.arrayContaining([
        { displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' } },
        { displayName: '内容', plugin: { id: 'template-company', version: '0.1.0' } },
        { displayName: '幂等验证', plugin: { id: 'template-company', version: '0.1.0' } },
      ]),
    );

    // Verify templates.orgChart returns separate hierarchy trees for each org.
    const chartA = await client1b.command({
      protocolMajor: 1, commandId: 'chart-a', method: 'tools.call', target: world,
      params: { name: 'templates.orgChart', input: { orgId: orgIdA } },
    }) as { status: string; result: CallPluginToolResult };
    expect(chartA.result.output).toMatchObject({
      templateInstalled: true,
      org: { id: orgIdA, displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' } },
    });
    expect(JSON.stringify(chartA.result.output.trees)).toContain(keysA['role:leader']!);

    // Stop engine temporarily to seed fake agent + pm session token.
    await eng1b.stop();
    const seededDb = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
    let pmSecret = '';
    const pmRole: RoleAddress = { ...world, roleId: keysA['role:pm']! };
    const pmScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: keysA['node:business']! };
    try {
      writeFileSync(join(root, 'execution.json'), JSON.stringify({
        accounts: {
          prof: { driverId: 'claude', executable: 'fixture', configDir: root, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [], driverVersion: '1', model: 'm1' },
        },
      }));
      const writer = worldTransactions(seededDb, world);
      writer.commit({ protocolMajor: 1, commandId: 'seed-bind', method: 'fixture.bind', target: world, params: {} }, owner, tx => {
        const reg = registerAccount(tx, { driverId: 'claude', configRef: 'prof', authMode: 'subscription', execution: instance });
        tx.apply(reg.changes);
        for (const rId of [keysA['role:pm']!, keysA['role:worker']!]) {
          tx.apply(accountBindingChange({
            role: { ...world, roleId: rId },
            scope: pmScope,
            version: 1,
            occupancyGeneration: 1,
            selection: { accountRef: reg.result.accountRef, driverId: 'claude', model: 'm1' },
          }));
        }
        const tok = issueSessionToken({
          role: pmRole, execution: instance, sessionId: 'pm-sess', occupancyGeneration: 1,
          ...pmScope, tree: { treeId: 'pm-t', launchId: 'pm-l', treeGeneration: 1 },
        });
        pmSecret = tok.secret;
        tx.apply(tok.changes);
        return { commandId: 'seed-bind', status: 'applied', commitSequence: tx.commitSequence, result: {} };
      });
    } finally {
      seededDb.close();
    }

    const eng2 = await bootEngine(home, root, instance, endpoint, 'e245-2', {
      previous: [{ world, build: { buildId: '3h03', artifactDigest: '1'.repeat(64) }, engineLaunchId: 'e245-1b', writerEpoch: 1 }],
    });
    const client2 = eng2.client;

    // Org A PM delegates WITHOUT baseRoleId -> creates org-local worker from Org A's worker (not Org B's!).
    const delRcpt = await client2.command({
      protocolMajor: 1,
      commandId: 'pm-del-no-base',
      method: 'session.command',
      target: pmRole,
      params: {
        secret: pmSecret,
        command: {
          protocolMajor: 1,
          commandId: 'pm-del-no-base',
          method: 'assignments.delegate',
          target: pmRole,
          params: { task: '整理商品明细', prompt: '按跨境电商标准整理', workspace },
        },
      },
    }) as { status: string; result: { created: boolean; worker: RoleAddress } };
    expect(delRcpt.status).toBe('applied');
    expect(delRcpt.result.created).toBe(true);

    const workersRoster = await client2.query({
      protocolMajor: 1, commandId: 'w-list', method: 'organization.listWorkers', target: world, params: {},
    }) as { workers: Array<{ worker: { role: RoleAddress; baseRoleId: string } }> };
    const spawnedWorker = workersRoster.workers.find(w => w.worker.role.roleId === delRcpt.result.worker.roleId);
    expect(spawnedWorker?.worker.baseRoleId).toBe(keysA['role:worker']!);

    // Send a real DM before uninstalling template-company, then snapshot roster, bindings, and chats.
    const workerRoleA: RoleAddress = { ...world, roleId: keysA['role:worker']! };
    const chatSendRcpt = await client2.command({
      protocolMajor: 1,
      commandId: 'pm-chat-e4',
      method: 'session.command',
      target: world,
      params: {
        secret: pmSecret,
        command: {
          protocolMajor: 1,
          commandId: 'pm-chat-e4',
          method: 'conversation.send',
          target: world,
          params: { ...pmScope, recipients: [workerRoleA], messageId: 'msg-exit4-keep', body: '卸载前聊天记录留痕', workspace },
        },
      },
    });
    expect(chatSendRcpt.status).toBe('received');

    const stripSnapshot = (snap: unknown) => {
      if (!snap || typeof snap !== 'object') return snap;
      const obj = snap as Record<string, unknown>;
      if (!obj.position || typeof obj.position !== 'object') return obj;
      const { snapshotId: _s, watermark: _w, ...posRest } = obj.position as Record<string, unknown>;
      return { ...obj, position: posRest };
    };
    const orgBefore = stripSnapshot(await client2.query({
      protocolMajor: 1, commandId: 'e4-org-before', method: 'organization.read', target: instance, params: {},
    }));
    const bindingsBefore = stripSnapshot(await client2.query({
      protocolMajor: 1, commandId: 'e4-agents-before', method: 'agents.bindings', target: world, params: {},
    }));
    const workersBefore = stripSnapshot(await client2.query({
      protocolMajor: 1, commandId: 'e4-workers-before', method: 'organization.listWorkers', target: world, params: {},
    }));
    const chatPmBefore = stripSnapshot(await client2.query({
      protocolMajor: 1, commandId: 'e4-chat-pm-before', method: 'conversation.read', target: pmRole, params: {},
    })) as { entries: Array<{ kind?: string; value?: { messageId?: string; body?: string } }> };
    const chatWorkerBefore = stripSnapshot(await client2.query({
      protocolMajor: 1, commandId: 'e4-chat-w-before', method: 'conversation.read', target: workerRoleA, params: {},
    })) as { entries: Array<{ kind?: string; value?: { messageId?: string; body?: string } }> };
    expect(chatPmBefore.entries.some(e => e.kind === 'message' && e.value?.messageId === 'msg-exit4-keep' && e.value?.body === '卸载前聊天记录留痕')).toBe(true);
    expect(chatWorkerBefore.entries.some(e => e.kind === 'message' && e.value?.messageId === 'msg-exit4-keep' && e.value?.body === '卸载前聊天记录留痕')).toBe(true);

    // Exit 4: Uninstall template-company -> orgs/roles/bindings/workers/chats untouched item by item, list reflects uninstall, orgChart flat, then restore!
    const uninstalled = await client2.command({
      protocolMajor: 1, commandId: 'p-uninst', method: 'plugins.uninstall', target: instance, params: { id: 'template-company' },
    });
    expect(uninstalled.status).toBe('applied');

    expect(((await client2.query({
      protocolMajor: 1, commandId: 'p-list-after', method: 'plugins.list', target: instance, params: {},
    })) as PluginListResult).plugins.map(p => p.id)).toEqual(['template-runner']);

    const tplAfterUninstall = await client2.command({
      protocolMajor: 1, commandId: 't-list-after', method: 'tools.call', target: world, params: { name: 'templates.list', input: {} },
    }) as { status: string; result: CallPluginToolResult };
    expect(tplAfterUninstall.result.output.templates).toEqual([]);

    const flatChart = await client2.command({
      protocolMajor: 1, commandId: 'chart-flat', method: 'tools.call', target: world, params: { name: 'templates.orgChart', input: { orgId: orgIdA } },
    }) as { status: string; result: CallPluginToolResult };
    expect(flatChart.result.output).toMatchObject({
      templateInstalled: false,
      hierarchyLinkKinds: [],
      trees: [],
    });

    expect(stripSnapshot(await client2.query({ protocolMajor: 1, commandId: 'e4-org-uninst', method: 'organization.read', target: instance, params: {} }))).toEqual(orgBefore);
    expect(stripSnapshot(await client2.query({ protocolMajor: 1, commandId: 'e4-agents-uninst', method: 'agents.bindings', target: world, params: {} }))).toEqual(bindingsBefore);
    expect(stripSnapshot(await client2.query({ protocolMajor: 1, commandId: 'e4-workers-uninst', method: 'organization.listWorkers', target: world, params: {} }))).toEqual(workersBefore);
    expect(stripSnapshot(await client2.query({ protocolMajor: 1, commandId: 'e4-chat-pm-uninst', method: 'conversation.read', target: pmRole, params: {} }))).toEqual(chatPmBefore);
    expect(stripSnapshot(await client2.query({ protocolMajor: 1, commandId: 'e4-chat-w-uninst', method: 'conversation.read', target: workerRoleA, params: {} }))).toEqual(chatWorkerBefore);

    const restored = await client2.command({
      protocolMajor: 1, commandId: 'p-rest', method: 'plugins.restore', target: instance, params: { id: 'template-company' },
    }) as { status: string; result: PluginMutationResult };
    expect(restored.status).toBe('applied');
    expect(restored.result.plugin).toMatchObject({ id: 'template-company', available: true });

    const chartRestored = await client2.command({
      protocolMajor: 1, commandId: 'chart-rest', method: 'tools.call', target: world, params: { name: 'templates.orgChart', input: { orgId: orgIdA } },
    }) as { status: string; result: CallPluginToolResult };
    expect(chartRestored.result.output).toMatchObject({ templateInstalled: true });

    expect(stripSnapshot(await client2.query({ protocolMajor: 1, commandId: 'e4-org-rest', method: 'organization.read', target: instance, params: {} }))).toEqual(orgBefore);
    expect(stripSnapshot(await client2.query({ protocolMajor: 1, commandId: 'e4-agents-rest', method: 'agents.bindings', target: world, params: {} }))).toEqual(bindingsBefore);
    expect(stripSnapshot(await client2.query({ protocolMajor: 1, commandId: 'e4-workers-rest', method: 'organization.listWorkers', target: world, params: {} }))).toEqual(workersBefore);
    expect(stripSnapshot(await client2.query({ protocolMajor: 1, commandId: 'e4-chat-pm-rest', method: 'conversation.read', target: pmRole, params: {} }))).toEqual(chatPmBefore);
    expect(stripSnapshot(await client2.query({ protocolMajor: 1, commandId: 'e4-chat-w-rest', method: 'conversation.read', target: workerRoleA, params: {} }))).toEqual(chatWorkerBefore);

    // Exit 5: Install new valid custom template folder & create org; 3 invalid fixtures fail cleanly with file + location.
    const customTpl = makeTmp('rd-3h03-custom-');
    cpSync(join(fixturesRoot, 'flat-peer'), customTpl, { recursive: true });
    const cm = JSON.parse(readFileSync(join(customTpl, 'plugin.json'), 'utf8'));
    cm.id = 'custom-studio-tpl';
    cm.name = '自建工作室';
    writeFileSync(join(customTpl, 'plugin.json'), JSON.stringify(cm, null, 2));

    const instCustom = await client2.command({
      protocolMajor: 1, commandId: 'p-inst-ok', method: 'plugins.install', target: instance, params: { path: customTpl },
    }) as { status: string; result: PluginMutationResult };
    expect(instCustom.status).toBe('applied');
    expect(instCustom.result.plugin).toMatchObject({ id: 'custom-studio-tpl', source: 'user', available: true });

    const createCustomOrg = await client2.command({
      protocolMajor: 1, commandId: 'org-c', method: 'tools.call', target: world,
      params: { name: 'templates.createOrganization', input: { templateId: 'custom-studio-tpl', name: '独立工作室' } },
    }) as { status: string; result: CallPluginToolResult };
    expect(createCustomOrg.status).toBe('applied');
    expect(createCustomOrg.result.output.templateId).toBe('custom-studio-tpl');

    for (const [fixtureDir, expectedLoc] of [
      ['invalid-key-mismatch', 'template.json:hierarchy[0].to'],
      ['invalid-hierarchy-cycle', 'template.json:hierarchy[1]'],
      ['invalid-node-cycle', 'template.json:nodeKinds.layer-b.parents'],
      ['invalid-constraint', 'template.json:constraints[0].direction'],
    ] as const) {
      await expect(client2.command({
        protocolMajor: 1, commandId: 'bad-' + fixtureDir, method: 'plugins.install', target: instance,
        params: { path: join(fixturesRoot, fixtureDir) },
      })).rejects.toMatchObject({
        error: { code: 'INVALID_ARGUMENT', location: expectedLoc },
      });
    }

    await eng2.stop();
  }, 25_000);
});
