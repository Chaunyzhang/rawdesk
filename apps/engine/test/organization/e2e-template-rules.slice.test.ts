import { execFile, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
import type { CallPluginToolResult, PluginListResult, PluginMutationResult, RevisionList } from '@rawdesk/contracts/organization';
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
const fixturesRoot = join(repoRoot, 'plugins/template-runner/test/fixtures');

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
  previous: unknown[] = [],
) {
  const dispatchDir = socketDirectory(endpoint);
  mkdirSync(dispatchDir, { recursive: true });
  const dispatchSockets = new Set<Socket>();
  const dispatchServer = createServer(sock => {
    dispatchSockets.add(sock);
    const lines = createInterface({ input: sock });
    sock.once('close', () => lines.close());
    lines.once('line', line => {
      const workspace = JSON.parse(line).wakeHost?.checkWorkspace as WorkspaceRef | undefined;
      if (workspace) {
        const ok = workspace.ownerDeviceId === instance.deviceId && workspace.rootId === 'office' && workspace.relativePath === '.';
        sock.end(JSON.stringify({ value: { ok } }) + '\n');
      }
    });
    sock.on('error', () => {});
    sock.once('close', () => dispatchSockets.delete(sock));
  });
  await new Promise<void>(res => dispatchServer.listen(localIpcPath(dispatchDir, 'dispatch-' + launch + '.sock'), res));
  const closeDispatch = () => {
    for (const sock of dispatchSockets) sock.destroy();
    dispatchSockets.clear();
    return new Promise<void>(res => dispatchServer.close(() => res()));
  };
  cleanups.push(closeDispatch);

  const child: ChildProcess = fork(engineEntry, ['--instance=' + instance.instanceId], {
    cwd: root,
    execArgv: [],
    env: testEnvironment({ HOME: home, XDG_DATA_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, RAWDESK_INSTANCE_ROOT: root, RAWDESK_EXECUTION_LINK: '3h04-' + launch }),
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
    previous,
    build: { buildId: '3h04', artifactDigest: '1'.repeat(64) },
  });
  await Promise.race([started, closed.then(() => { throw Error(stderr || 'Engine exited early'); })]);
  writeFileSync(join(root, 'current-launch'), launch + '\n');
  return {
    client: engineAt(endpoint, launch),
    async stop() {
      await closeDispatch();
      if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    },
  };
}

function createTemplateHarness(prefix: string) {
  const home = makeTmp(prefix);
  const instanceId = 'e3h04-' + basename(home);
  const root = localInstanceRoot(home, instanceId);
  mkdirSync(root, { recursive: true });
  const instance = { deviceId: 'mac-3h04', instanceId };
  const endpoint: LocalEndpoint = { instanceRoot: root, instanceId };
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  const workspace: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const createCmd: CreateWorldRequest = {
    protocolMajor: 1, commandId: 'w-init', method: 'organization.create', target: instance, params: { workspace },
  };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const world: WorldAddress = worldAddressFor(createCmd, owner);

  const runCli = async (args: string[]) => {
    const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args], {
      env: testEnvironment({ HOME: home, XDG_DATA_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, RAWDESK_INSTANCE_ROOT: root }),
    });
    return JSON.parse(stdout.trim());
  };

  return { home, instanceId, root, instance, endpoint, workspace, createCmd, owner, world, runCli };
}

function callToolOn(client: Awaited<ReturnType<typeof bootEngine>>['client'], world: WorldAddress) {
  return async (cmdId: string, name: string, input: Record<string, unknown>) => {
    const res = await client.command({
      protocolMajor: 1, commandId: cmdId, method: 'tools.call', target: world, params: { name, input },
    }) as { status: string; commitSequence: number; result: CallPluginToolResult };
    expect(res.status).toBe('applied');
    return res;
  };
}

describe('Template-based organization creation, uninstall preservation, and custom template rules', () => {
  it('builds isolated org hierarchies via template tools with replay idempotency, misplaced-node rejection, owner terminal edit, and delegation', async () => {
    const h = createTemplateHarness('rd-3h04-build-');
    const eng1 = await bootEngine(h.home, h.root, h.instance, h.endpoint, 'h04-build-1');
    const c1 = eng1.client;
    const callTool = callToolOn(c1, h.world);

    const listedPlugins = await c1.query({
      protocolMajor: 1, commandId: 'p-list', method: 'plugins.list', target: h.instance, params: {},
    }) as PluginListResult;
    expect(listedPlugins.plugins.map(p => `${p.id}:${p.source}:${p.available}`)).toEqual([
      'template-company:preinstalled:true',
      'template-runner:preinstalled:true',
    ]);

    expect((await c1.command(h.createCmd)).status).toBe('applied');

    const listed = await callTool('tpl-list', 'templates.list', {});
    const companyMeta = (listed.result.output.templates as Array<{
      id: string;
      nodeKinds: Array<{ kind: string; parents: string[] }>;
      roleKinds: Array<{ kind: string; placedIn: string[]; terminal: boolean }>;
      hierarchy: Array<{ from: string; to: string }>;
    }>).find(t => t.id === 'template-company')!;
    expect(companyMeta.nodeKinds.map(n => `${n.kind}:${n.parents.join(',')}`)).toEqual([
      'business:org',
      'department:business',
    ]);
    expect(companyMeta.roleKinds.map(r => `${r.kind}:${r.placedIn.join(',')}:${r.terminal}`)).toEqual([
      'leader:business:false',
      'pm:department:false',
      'worker:department:true',
    ]);
    expect(companyMeta.hierarchy.map(edge => `${edge.from}->${edge.to}`)).toEqual(['raw->leader', 'leader->pm', 'pm->worker']);

    const orgARes = await callTool('mk-org-a', 'templates.createOrganization', { templateId: 'template-company', name: '跨境电商' });
    const orgBRes = await callTool('mk-org-b', 'templates.createOrganization', { templateId: 'template-company', name: '内容' });
    const orgIdA = orgARes.result.output.orgId as string;
    const orgIdB = orgBRes.result.output.orgId as string;

    const orgAReplay = await callTool('mk-org-a', 'templates.createOrganization', { templateId: 'template-company', name: '跨境电商' });
    expect(orgAReplay.result.output.orgId).toBe(orgIdA);
    await expect(c1.command({
      protocolMajor: 1, commandId: 'mk-org-a', method: 'tools.call', target: h.world,
      params: { pluginId: 'template-runner', name: 'templates.createOrganization', input: { templateId: 'template-company', name: '不同名字冲突' } },
    })).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });

    const readWorld = async (cli: typeof c1, cmdId: string) => {
      const r = await cli.query({
        protocolMajor: 1, commandId: cmdId, method: 'organization.read', target: h.instance, params: {},
      }) as { worlds: CreatedOrganization[] };
      return r.worlds[0]!;
    };
    const worldEmptyOrgs = await readWorld(c1, 'r-empty-orgs');
    expect(worldEmptyOrgs.structure?.orgs?.map(o => ({ displayName: o.displayName, plugin: o.plugin })).sort((a, b) => a.displayName.localeCompare(b.displayName))).toEqual([
      { displayName: '内容', plugin: { id: 'template-company', version: '0.1.0' } },
      { displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' } },
    ]);
    expect(worldEmptyOrgs.structure?.objects.filter(o => o.subject.kind === 'node' || (o.subject.kind === 'role' && o.subject.id !== 'raw'))).toEqual([]);

    const bizA = (await callTool('a-biz', 'templates.addNode', { orgId: orgIdA, kind: 'business', name: '北美业务' })).result.output.nodeId as string;
    const deptARes = await callTool('a-dept', 'templates.addNode', { orgId: orgIdA, kind: 'department', name: '选品部', parentNodeId: bizA });
    const deptA = deptARes.result.output.nodeId as string;

    const deptReplay = await callTool('a-dept', 'templates.addNode', { orgId: orgIdA, kind: 'department', name: '选品部', parentNodeId: bizA });
    expect(deptReplay.result.output).toEqual(deptARes.result.output);
    expect(deptReplay.commitSequence).toBe(deptARes.commitSequence);

    const leaderA = (await callTool('a-leader', 'templates.addRole', { orgId: orgIdA, kind: 'leader', nodeId: bizA })).result.output.roleId as string;
    const pmARes = await callTool('a-pm', 'templates.addRole', { orgId: orgIdA, kind: 'pm', nodeId: deptA });
    const pmA = pmARes.result.output.roleId as string;

    const pmReplay = await callTool('a-pm', 'templates.addRole', { orgId: orgIdA, kind: 'pm', nodeId: deptA });
    expect(pmReplay.result.output).toEqual(pmARes.result.output);
    expect(pmReplay.commitSequence).toBe(pmARes.commitSequence);

    const workerA1 = (await callTool('a-w1', 'templates.addRole', { orgId: orgIdA, kind: 'worker', nodeId: deptA, name: '选品专员甲' })).result.output.roleId as string;
    const workerA2 = (await callTool('a-w2', 'templates.addRole', { orgId: orgIdA, kind: 'worker', nodeId: deptA, name: '选品专员乙' })).result.output.roleId as string;
    expect(workerA1).not.toBe(workerA2);

    const bizB = (await callTool('b-biz', 'templates.addNode', { orgId: orgIdB, kind: 'business', name: '短视频' })).result.output.nodeId as string;
    const deptB = (await callTool('b-dept', 'templates.addNode', { orgId: orgIdB, kind: 'department', name: '编导部', parentNodeId: bizB })).result.output.nodeId as string;
    const leaderB = (await callTool('b-leader', 'templates.addRole', { orgId: orgIdB, kind: 'leader', nodeId: bizB })).result.output.roleId as string;
    const pmB = (await callTool('b-pm', 'templates.addRole', { orgId: orgIdB, kind: 'pm', nodeId: deptB })).result.output.roleId as string;
    const workerB = (await callTool('b-w1', 'templates.addRole', { orgId: orgIdB, kind: 'worker', nodeId: deptB })).result.output.roleId as string;

    const worldPopulated = await readWorld(c1, 'r-populated');
    const objMap = new Map(worldPopulated.structure!.objects.map(o => [o.subject.id, o]));
    expect(objMap.get(deptA)).toMatchObject({ parentId: bizA, values: { executionScope: { scope: 'node', scopeId: bizA } } });
    expect(objMap.get(leaderA)).toMatchObject({ kind: 'leader', nodeId: bizA, settings: { terminal: false, defaultHelperRoleId: workerA1 } });
    expect(objMap.get(pmA)).toMatchObject({ kind: 'pm', nodeId: deptA, settings: { terminal: false, defaultHelperRoleId: workerA1 } });
    expect(objMap.get(workerA1)).toMatchObject({ kind: 'worker', nodeId: deptA, settings: { terminal: true } });
    expect(objMap.get(workerA2)).toMatchObject({ kind: 'worker', nodeId: deptA, settings: { terminal: true } });

    const relsA = objMap.get(orgIdA)?.values.relations ?? [];
    const relsB = objMap.get(orgIdB)?.values.relations ?? [];
    expect(relsA.map(r => `${r.from.id}->${r.to.id}`)).toEqual([
      `raw->${leaderA}`,
      `${leaderA}->${pmA}`,
      `${pmA}->${workerA1}`,
      `${pmA}->${workerA2}`,
    ]);
    expect(relsB.map(r => `${r.from.id}->${r.to.id}`)).toEqual([
      `raw->${leaderB}`,
      `${leaderB}->${pmB}`,
      `${pmB}->${workerB}`,
    ]);
    const rolesA = new Set([leaderA, pmA, workerA1, workerA2]);
    const rolesB = new Set([leaderB, pmB, workerB]);
    const allRelations = worldPopulated.structure!.objects.flatMap(o => o.values.relations ?? []);
    expect(allRelations.filter(r =>
      (rolesA.has(r.from.id) && rolesB.has(r.to.id)) ||
      (rolesB.has(r.from.id) && rolesA.has(r.to.id)),
    )).toEqual([]);

    const chartA = await callTool('chart-a', 'templates.orgChart', { orgId: orgIdA });
    const chartB = await callTool('chart-b', 'templates.orgChart', { orgId: orgIdB });
    expect(chartA.result.output).toMatchObject({
      templateInstalled: true,
      org: { id: orgIdA, displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' } },
      trees: [{
        roleId: leaderA,
        kind: 'leader',
        nodeId: bizA,
        children: [{
          roleId: pmA,
          kind: 'pm',
          nodeId: deptA,
          children: [
            expect.objectContaining({ roleId: workerA1, kind: 'worker', nodeId: deptA, children: [] }),
            expect.objectContaining({ roleId: workerA2, kind: 'worker', nodeId: deptA, children: [] }),
          ],
        }],
      }],
    });
    expect(chartB.result.output.trees).toMatchObject([{
      roleId: leaderB,
      kind: 'leader',
      nodeId: bizB,
      children: [{
        roleId: pmB,
        kind: 'pm',
        nodeId: deptB,
        children: [{ roleId: workerB, kind: 'worker', nodeId: deptB, children: [] }],
      }],
    }]);

    const countBeforeReject = worldPopulated.structure!.objects.length;
    await expect(c1.command({
      protocolMajor: 1, commandId: 'bad-pm-in-biz', method: 'tools.call', target: h.world,
      params: { name: 'templates.addRole', input: { orgId: orgIdA, kind: 'pm', nodeId: bizA } },
    })).rejects.toMatchObject({ hint: expect.stringContaining('department') });
    await expect(c1.command({
      protocolMajor: 1, commandId: 'bad-dept-no-parent', method: 'tools.call', target: h.world,
      params: { name: 'templates.addNode', input: { orgId: orgIdA, kind: 'department', name: '孤立部门' } },
    })).rejects.toMatchObject({ hint: expect.stringContaining('business') });
    expect((await readWorld(c1, 'r-after-reject')).structure!.objects.length).toBe(countBeforeReject);

    const pmObjBefore = objMap.get(pmA)!;
    const revRcpt = await c1.command({
      protocolMajor: 1, commandId: 'revise-pm-term', method: 'organization.reviseSettings', target: h.world, expectedVersion: pmObjBefore.version,
      params: {
        subject: { kind: 'role', id: pmA },
        settings: { ...pmObjBefore.settings, terminal: true },
      },
    }) as { status: string; result: { changedFields: string[] } };
    expect(revRcpt.status).toBe('applied');
    expect(revRcpt.result.changedFields).toEqual(['settings.terminal']);
    const pmRevs = await c1.query({
      protocolMajor: 1, commandId: 'q-pm-revs', method: 'revisions.list', target: h.world, params: { subject: { kind: 'role', id: pmA } },
    }) as RevisionList;
    expect(pmRevs.revisions[0]!.changedFields).toEqual(['settings.terminal']);

    await eng1.stop();
    const dbPath = platformLayout().worldDatabase(h.root, h.world.worldId);
    const db = openWorldDatabase({ path: dbPath, world: h.world, testSkipFullfsync: true });
    let pmSecret = '';
    const pmRole: RoleAddress = { ...h.world, roleId: pmA };
    const scopeA: ExecutionScope = { scope: 'node', worldId: h.world.worldId, scopeId: bizA };
    try {
      writeFileSync(join(h.root, 'execution.json'), JSON.stringify({
        accounts: {
          prof: { driverId: 'claude', executable: 'fixture', configDir: h.root, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [], driverVersion: '1', model: 'm1' },
        },
      }));
      const writer = worldTransactions(db, h.world);
      writer.commit({ protocolMajor: 1, commandId: 'seed-h04', method: 'fixture.seed', target: h.world, params: {} }, h.owner, tx => {
        const reg = registerAccount(tx, { driverId: 'claude', configRef: 'prof', authMode: 'subscription', execution: h.instance });
        tx.apply(reg.changes);
        for (const rId of [pmA, workerA1]) {
          tx.apply(accountBindingChange({
            role: { ...h.world, roleId: rId }, scope: scopeA, version: 1, occupancyGeneration: 1,
            selection: { accountRef: reg.result.accountRef, driverId: 'claude', model: 'm1' },
          }));
        }
        const tok = issueSessionToken({
          role: pmRole, execution: h.instance, sessionId: 'h04-pm', occupancyGeneration: 1,
          ...scopeA, tree: { treeId: 't-h04', launchId: 'l-h04', treeGeneration: 1 },
        });
        pmSecret = tok.secret;
        tx.apply(tok.changes);
        return { commandId: 'seed-h04', status: 'applied', commitSequence: tx.commitSequence, result: {} };
      });
    } finally {
      db.close();
    }

    const eng2 = await bootEngine(h.home, h.root, h.instance, h.endpoint, 'h04-build-2', [
      { world: h.world, build: { buildId: '3h04', artifactDigest: '1'.repeat(64) }, engineLaunchId: 'h04-build-1', writerEpoch: 1 },
    ]);
    const c2 = eng2.client;
    const refused = c2.command({
      protocolMajor: 1, commandId: 'bad-path', method: 'session.command', target: pmRole,
      params: { secret: pmSecret, command: {
        protocolMajor: 1, commandId: 'bad-path', method: 'assignments.delegate', target: pmRole,
        params: { task: '整理目录', prompt: '按选品流程执行', workspace: { ...h.workspace, relativePath: 'missing' } },
      } },
    });
    await expect(refused).rejects.toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: 'params.workspace.relativePath' }, hint: expect.stringContaining('未派单'),
    });
    const delRcpt = await c2.command({
      protocolMajor: 1, commandId: 'pm-del', method: 'session.command', target: pmRole,
      params: {
        secret: pmSecret,
        command: {
          protocolMajor: 1, commandId: 'pm-del', method: 'assignments.delegate', target: pmRole,
          params: { task: '整理目录', prompt: '按选品流程执行', workspace: h.workspace },
        },
      },
    }) as { status: string; result: { created: boolean; worker: RoleAddress } };
    expect(delRcpt.status).toBe('applied');
    expect(delRcpt.result.created).toBe(true);
    const workersList = await c2.query({
      protocolMajor: 1, commandId: 'w-list', method: 'organization.listWorkers', target: h.world, params: {},
    }) as { workers: Array<{ worker: { role: RoleAddress; baseRoleId: string } }> };
    expect(workersList.workers.find(w => w.worker.role.roleId === delRcpt.result.worker.roleId)?.worker.baseRoleId).toBe(workerA1);

    await eng2.stop();
  }, 15_000);

  it('preserves orgs, bindings, workers, and chat history across template uninstall and restore while allowing generic roles', async () => {
    const h = createTemplateHarness('rd-3h04-uninst-');
    const eng1 = await bootEngine(h.home, h.root, h.instance, h.endpoint, 'h04-u1');
    const c1 = eng1.client;
    const callTool1 = callToolOn(c1, h.world);

    expect((await c1.command(h.createCmd)).status).toBe('applied');
    const orgIdA = (await callTool1('mk-org-a', 'templates.createOrganization', { templateId: 'template-company', name: '跨境电商' })).result.output.orgId as string;
    const bizA = (await callTool1('a-biz', 'templates.addNode', { orgId: orgIdA, kind: 'business', name: '北美业务' })).result.output.nodeId as string;
    const deptA = (await callTool1('a-dept', 'templates.addNode', { orgId: orgIdA, kind: 'department', name: '选品部', parentNodeId: bizA })).result.output.nodeId as string;
    const pmA = (await callTool1('a-pm', 'templates.addRole', { orgId: orgIdA, kind: 'pm', nodeId: deptA })).result.output.roleId as string;
    const workerA = (await callTool1('a-w', 'templates.addRole', { orgId: orgIdA, kind: 'worker', nodeId: deptA })).result.output.roleId as string;
    await eng1.stop();

    const dbPath = platformLayout().worldDatabase(h.root, h.world.worldId);
    const db = openWorldDatabase({ path: dbPath, world: h.world, testSkipFullfsync: true });
    let pmSecret = '';
    const pmRole: RoleAddress = { ...h.world, roleId: pmA };
    const workerRoleA: RoleAddress = { ...h.world, roleId: workerA };
    const scopeA: ExecutionScope = { scope: 'node', worldId: h.world.worldId, scopeId: bizA };
    try {
      writeFileSync(join(h.root, 'execution.json'), JSON.stringify({
        accounts: {
          prof: { driverId: 'claude', executable: 'fixture', configDir: h.root, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [], driverVersion: '1', model: 'm1' },
        },
      }));
      const writer = worldTransactions(db, h.world);
      writer.commit({ protocolMajor: 1, commandId: 'seed-u4', method: 'fixture.seed', target: h.world, params: {} }, h.owner, tx => {
        const reg = registerAccount(tx, { driverId: 'claude', configRef: 'prof', authMode: 'subscription', execution: h.instance });
        tx.apply(reg.changes);
        for (const rId of [pmA, workerA]) {
          tx.apply(accountBindingChange({
            role: { ...h.world, roleId: rId }, scope: scopeA, version: 1, occupancyGeneration: 1,
            selection: { accountRef: reg.result.accountRef, driverId: 'claude', model: 'm1' },
          }));
        }
        const tok = issueSessionToken({
          role: pmRole, execution: h.instance, sessionId: 'h04-pm-u', occupancyGeneration: 1,
          ...scopeA, tree: { treeId: 't-u', launchId: 'l-u', treeGeneration: 1 },
        });
        pmSecret = tok.secret;
        tx.apply(tok.changes);
        return { commandId: 'seed-u4', status: 'applied', commitSequence: tx.commitSequence, result: {} };
      });
    } finally {
      db.close();
    }

    const eng2 = await bootEngine(h.home, h.root, h.instance, h.endpoint, 'h04-u2', [
      { world: h.world, build: { buildId: '3h04', artifactDigest: '1'.repeat(64) }, engineLaunchId: 'h04-u1', writerEpoch: 1 },
    ]);
    const c2 = eng2.client;
    const callTool2 = callToolOn(c2, h.world);
    const supervisorListener = await listenLocal(h.endpoint, 'supervisor', async function* () {
      yield { ...h.instance, engineLaunchId: 'h04-u2' };
    });
    cleanups.push(() => supervisorListener.close());

    const delRcpt = await c2.command({
      protocolMajor: 1, commandId: 'pm-del-u', method: 'session.command', target: pmRole,
      params: {
        secret: pmSecret,
        command: {
          protocolMajor: 1, commandId: 'pm-del-u', method: 'assignments.delegate', target: pmRole,
          params: { task: '整理目录', prompt: '按选品流程执行', workspace: h.workspace },
        },
      },
    });
    expect(delRcpt.status).toBe('applied');

    const chatSendRcpt = await c2.command({
      protocolMajor: 1, commandId: 'pm-chat-e4', method: 'session.command', target: h.world,
      params: {
        secret: pmSecret,
        command: {
          protocolMajor: 1, commandId: 'pm-chat-e4', method: 'conversation.send', target: h.world,
          params: { ...scopeA, recipients: [workerRoleA], messageId: 'msg-exit4-keep', body: '卸载前聊天记录留痕', workspace: h.workspace },
        },
      },
    });
    expect(chatSendRcpt.status).toBe('received');

    const stripSnapshot = (snap: unknown) => {
      if (!snap || typeof snap !== 'object') return snap;
      const { resumeAfter: _r, ...obj } = snap as Record<string, unknown>;
      if (!obj.position || typeof obj.position !== 'object') return obj;
      const { snapshotId: _s, watermark: _w, ...posRest } = obj.position as Record<string, unknown>;
      return { ...obj, position: posRest };
    };
    const orgBefore = stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-org-0', method: 'organization.read', target: h.instance, params: {} }));
    const bindingsBefore = stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-ag-0', method: 'agents.bindings', target: h.world, params: {} }));
    const workersBefore = stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-wk-0', method: 'organization.listWorkers', target: h.world, params: {} }));
    const chatPmBefore = stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-cp-0', method: 'conversation.read', target: pmRole, params: {} })) as {
      entries: Array<{ kind?: string; value?: { messageId?: string; body?: string } }>;
    };
    const chatWorkerBefore = stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-cw-0', method: 'conversation.read', target: workerRoleA, params: {} })) as {
      entries: Array<{ kind?: string; value?: { messageId?: string; body?: string } }>;
    };
    expect(chatPmBefore.entries.filter(e => e.kind === 'message').map(e => e.value?.body)).toEqual([
      '整理目录\n\n按选品流程执行',
      '卸载前聊天记录留痕',
    ]);
    expect(chatWorkerBefore.entries.filter(e => e.kind === 'message').map(e => ({ id: e.value?.messageId, body: e.value?.body }))).toEqual([
      { id: 'msg-exit4-keep', body: '卸载前聊天记录留痕' },
    ]);

    expect((await h.runCli(['plugins', 'uninstall', 'template-company', '--instance', h.instance.instanceId])).status).toBe('applied');
    expect(((await c2.query({
      protocolMajor: 1, commandId: 'p-list-after', method: 'plugins.list', target: h.instance, params: {},
    })) as PluginListResult).plugins.map(p => p.id)).toEqual(['template-runner']);
    expect((await callTool2('t-list-after', 'templates.list', {})).result.output.templates).toEqual([]);

    await expect(c2.command({
      protocolMajor: 1, commandId: 'add-after-uninst', method: 'tools.call', target: h.world,
      params: { name: 'templates.addRole', input: { orgId: orgIdA, kind: 'pm', nodeId: deptA } },
    })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

    const chartFlat = await callTool2('chart-flat', 'templates.orgChart', { orgId: orgIdA });
    expect(chartFlat.result.output).toMatchObject({ templateInstalled: false, hierarchyLinkKinds: [], trees: [] });

    const workerMeta = (snap: unknown) =>
      ((snap as { workers: Array<{ worker: unknown }> }).workers).map(w => w.worker);
    expect(stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-org-1', method: 'organization.read', target: h.instance, params: {} }))).toEqual(orgBefore);
    expect(stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-ag-1', method: 'agents.bindings', target: h.world, params: {} }))).toEqual(bindingsBefore);
    expect(workerMeta(await c2.query({ protocolMajor: 1, commandId: 'e4-wk-1', method: 'organization.listWorkers', target: h.world, params: {} }))).toEqual(workerMeta(workersBefore));
    expect(stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-cp-1', method: 'conversation.read', target: pmRole, params: {} }))).toEqual(chatPmBefore);
    expect(stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-cw-1', method: 'conversation.read', target: workerRoleA, params: {} }))).toEqual(chatWorkerBefore);

    const genericRole = await c2.command({
      protocolMajor: 1, commandId: 'generic-role', method: 'organization.create', target: h.world, expectedVersion: 0,
      params: { kind: 'role', id: 'role-generic-free', orgId: orgIdA, displayName: '自由岗位', executionScope: scopeA },
    });
    expect(genericRole.status).toBe('applied');

    const restored = await h.runCli(['plugins', 'restore', 'template-company', '--instance', h.instance.instanceId]) as {
      status: string; result: PluginMutationResult;
    };
    expect(restored.status).toBe('applied');
    expect(restored.result.plugin).toMatchObject({ id: 'template-company', available: true });
    expect((await callTool2('chart-rest', 'templates.orgChart', { orgId: orgIdA })).result.output).toMatchObject({ templateInstalled: true });

    const bindingsRestored = stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-ag-2', method: 'agents.bindings', target: h.world, params: {} })) as {
      roles: Array<{ role: { roleId: string } }>;
    };
    expect(bindingsRestored.roles.filter(r => r.role.roleId !== 'role-generic-free')).toEqual(
      (bindingsBefore as { roles: unknown[] }).roles,
    );
    expect(workerMeta(await c2.query({ protocolMajor: 1, commandId: 'e4-wk-2', method: 'organization.listWorkers', target: h.world, params: {} }))).toEqual(workerMeta(workersBefore));
    expect(stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-cp-2', method: 'conversation.read', target: pmRole, params: {} }))).toEqual(chatPmBefore);
    expect(stripSnapshot(await c2.query({ protocolMajor: 1, commandId: 'e4-cw-2', method: 'conversation.read', target: workerRoleA, params: {} }))).toEqual(chatWorkerBefore);

    await eng2.stop();
  }, 15_000);

  it('installs valid custom templates and rejects malformed templates with file and location', async () => {
    const h = createTemplateHarness('rd-3h04-custom-');
    const eng = await bootEngine(h.home, h.root, h.instance, h.endpoint, 'h04-custom-1');
    const c = eng.client;
    const supervisorListener = await listenLocal(h.endpoint, 'supervisor', async function* () {
      yield { ...h.instance, engineLaunchId: 'h04-custom-1' };
    });
    cleanups.push(() => supervisorListener.close());
    expect((await c.command(h.createCmd)).status).toBe('applied');

    const customDir = makeTmp('rd-3h04-tpl-');
    cpSync(join(fixturesRoot, 'flat-peer'), customDir, { recursive: true });
    const cm = JSON.parse(readFileSync(join(customDir, 'plugin.json'), 'utf8'));
    cm.id = 'custom-h04-studio';
    cm.name = '自建工作室';
    writeFileSync(join(customDir, 'plugin.json'), JSON.stringify(cm, null, 2));

    const instRes = await h.runCli(['plugins', 'install', customDir, '--instance', h.instance.instanceId]) as {
      status: string; result: PluginMutationResult;
    };
    expect(instRes.status).toBe('applied');
    expect(instRes.result.plugin).toMatchObject({ id: 'custom-h04-studio', source: 'user', available: true });

    const customOrg = await h.runCli([
      'tools', 'call', 'templates.createOrganization',
      '--instance', h.instance.instanceId, '--world', h.world.worldId,
      '--input', JSON.stringify({ templateId: 'custom-h04-studio', name: '极简团队' }),
    ]) as { status: string; result: CallPluginToolResult };
    expect(customOrg.status).toBe('applied');
    expect(customOrg.result.output.templateId).toBe('custom-h04-studio');
    const customOrgId = customOrg.result.output.orgId as string;

    const customPeer = await h.runCli([
      'tools', 'call', 'templates.addRole',
      '--instance', h.instance.instanceId, '--world', h.world.worldId,
      '--input', JSON.stringify({ orgId: customOrgId, kind: 'peer-a' }),
    ]) as { status: string; result: CallPluginToolResult };
    expect(customPeer.status).toBe('applied');
    expect(customPeer.result.output.kind).toBe('peer-a');
    expect(customPeer.result.output.nodeId).toBeUndefined();

    for (const [fixtureDir, expectedLoc] of [
      ['invalid-key-mismatch', 'template.json:hierarchy[0].to'],
      ['invalid-hierarchy-cycle', 'template.json:hierarchy[1]'],
      ['invalid-node-cycle', 'template.json:nodeKinds.layer-b.parents'],
      ['invalid-constraint', 'template.json:constraints[0].direction'],
    ] as const) {
      await expect(c.command({
        protocolMajor: 1, commandId: 'bad-' + fixtureDir, method: 'plugins.install', target: h.instance,
        params: { path: join(fixturesRoot, fixtureDir) },
      })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: expectedLoc } });
    }

    await eng.stop();
  }, 15_000);
});
