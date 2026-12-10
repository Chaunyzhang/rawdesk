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
import type { CallPluginToolResult, RevisionList } from '@rawdesk/contracts/organization';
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
    sock.on('data', () => {});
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

describe('Slice-3H-04 E2E template rules only, addNode/addRole, replay/collision-free IDs, Exits 2/4/5', () => {
  it('proves empty org creation, incremental addNode/addRole with requestId-derived IDs, replay idempotency, owner terminal edit, Exit 2 delegation, Exit 4 uninstall, and Exit 5 invalid fixtures', async () => {
    const home = makeTmp('rd-3h04-e2e-');
    const instanceId = 'e3h04-' + basename(home);
    const root = localInstanceRoot(home, instanceId);
    mkdirSync(root, { recursive: true });
    const instance = { deviceId: 'mac-3h04', instanceId };
    const endpoint = { instanceRoot: root, instanceId };
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    const workspace: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };

    const eng1 = await bootEngine(home, root, instance, endpoint, 'h04-launch-1');
    const c1 = eng1.client;

    const createCmd: CreateWorldRequest = {
      protocolMajor: 1, commandId: 'w-init', method: 'organization.create', target: instance, params: { workspace },
    };
    const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const world: WorldAddress = worldAddressFor(createCmd, owner);
    expect((await c1.command(createCmd)).status).toBe('applied');

    const callTool = async (cli: typeof c1, cmdId: string, name: string, input: Record<string, unknown>) => {
      const res = await cli.command({
        protocolMajor: 1, commandId: cmdId, method: 'tools.call', target: world, params: { name, input },
      }) as { status: string; commitSequence: number; result: CallPluginToolResult };
      expect(res.status).toBe('applied');
      return res;
    };

    // templates.list exposes nodeKinds with parents, roleKinds with placedIn/terminal, and hierarchy.
    const listed = await callTool(c1, 'tpl-list', 'templates.list', {});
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
    expect(companyMeta.hierarchy.map(h => `${h.from}->${h.to}`)).toEqual(['raw->leader', 'leader->pm', 'pm->worker']);

    // Exit 2: Create two EMPTY orgs ("跨境电商" and "内容").
    const orgARes = await callTool(c1, 'mk-org-a', 'templates.createOrganization', { templateId: 'template-company', name: '跨境电商' });
    const orgBRes = await callTool(c1, 'mk-org-b', 'templates.createOrganization', { templateId: 'template-company', name: '内容' });
    const orgIdA = orgARes.result.output.orgId as string;
    const orgIdB = orgBRes.result.output.orgId as string;

    const readWorld = async (cli: typeof c1, cmdId: string) => {
      const r = await cli.query({
        protocolMajor: 1, commandId: cmdId, method: 'organization.read', target: instance, params: {},
      }) as { worlds: CreatedOrganization[] };
      return r.worlds[0]!;
    };
    const worldEmptyOrgs = await readWorld(c1, 'r-empty-orgs');
    expect(worldEmptyOrgs.structure?.orgs).toHaveLength(2);
    expect(worldEmptyOrgs.structure?.orgs?.map(o => o.displayName)).toEqual(expect.arrayContaining(['跨境电商', '内容']));
    expect(worldEmptyOrgs.structure?.objects.filter(o => o.subject.kind === 'node' || (o.subject.kind === 'role' && o.subject.id !== 'raw'))).toEqual([]);

    // Populate 跨境电商 + add worker TWICE + test exact tools.call replay on addNode & addRole!
    const bizARes = await callTool(c1, 'a-biz', 'templates.addNode', { orgId: orgIdA, kind: 'business', name: '北美业务' });
    const bizA = bizARes.result.output.nodeId as string;
    const deptARes = await callTool(c1, 'a-dept', 'templates.addNode', { orgId: orgIdA, kind: 'department', name: '选品部', parentNodeId: bizA });
    const deptA = deptARes.result.output.nodeId as string;

    // Replay addNode with same commandId -> returns original nodeId and zero commitSequence increment!
    const deptReplay = await callTool(c1, 'a-dept', 'templates.addNode', { orgId: orgIdA, kind: 'department', name: '选品部', parentNodeId: bizA });
    expect(deptReplay.result.output).toEqual(deptARes.result.output);
    expect(deptReplay.commitSequence).toBe(deptARes.commitSequence);

    const leaderA = (await callTool(c1, 'a-leader', 'templates.addRole', { orgId: orgIdA, kind: 'leader', nodeId: bizA })).result.output.roleId as string;
    const pmARes = await callTool(c1, 'a-pm', 'templates.addRole', { orgId: orgIdA, kind: 'pm', nodeId: deptA });
    const pmA = pmARes.result.output.roleId as string;

    // Replay addRole with same commandId -> identical output, zero new writes!
    const pmReplay = await callTool(c1, 'a-pm', 'templates.addRole', { orgId: orgIdA, kind: 'pm', nodeId: deptA });
    expect(pmReplay.result.output).toEqual(pmARes.result.output);
    expect(pmReplay.commitSequence).toBe(pmARes.commitSequence);

    // Add Worker TWICE in the same org -> distinct roleIds, zero collision!
    const workerA1 = (await callTool(c1, 'a-w1', 'templates.addRole', { orgId: orgIdA, kind: 'worker', nodeId: deptA, name: '选品专员甲' })).result.output.roleId as string;
    const workerA2 = (await callTool(c1, 'a-w2', 'templates.addRole', { orgId: orgIdA, kind: 'worker', nodeId: deptA, name: '选品专员乙' })).result.output.roleId as string;
    expect(workerA1).not.toBe(workerA2);

    // Populate 内容
    const bizB = (await callTool(c1, 'b-biz', 'templates.addNode', { orgId: orgIdB, kind: 'business', name: '短视频' })).result.output.nodeId as string;
    const deptB = (await callTool(c1, 'b-dept', 'templates.addNode', { orgId: orgIdB, kind: 'department', name: '编导部', parentNodeId: bizB })).result.output.nodeId as string;
    const leaderB = (await callTool(c1, 'b-leader', 'templates.addRole', { orgId: orgIdB, kind: 'leader', nodeId: bizB })).result.output.roleId as string;
    const pmB = (await callTool(c1, 'b-pm', 'templates.addRole', { orgId: orgIdB, kind: 'pm', nodeId: deptB })).result.output.roleId as string;
    const workerB = (await callTool(c1, 'b-w1', 'templates.addRole', { orgId: orgIdB, kind: 'worker', nodeId: deptB })).result.output.roleId as string;

    // Verify organization.read objects (parentId, nodeId, kind, terminal, defaultHelperRoleId), exact hierarchy links & isolation, plus orgChart trees
    const worldPopulated = await readWorld(c1, 'r-populated');
    const objMap = new Map(worldPopulated.structure!.objects.map(o => [o.subject.id, o]));
    expect(objMap.get(deptA)).toMatchObject({ parentId: bizA, values: { executionScope: { scope: 'node', scopeId: bizA } } });
    expect(objMap.get(leaderA)).toMatchObject({ kind: 'leader', nodeId: bizA, settings: { terminal: false, defaultHelperRoleId: workerA1 } });
    expect(objMap.get(pmA)).toMatchObject({ kind: 'pm', nodeId: deptA, settings: { terminal: false, defaultHelperRoleId: workerA1 } });
    expect(objMap.get(workerA1)).toMatchObject({ kind: 'worker', nodeId: deptA, settings: { terminal: true } });
    expect(objMap.get(workerA2)).toMatchObject({ kind: 'worker', nodeId: deptA, settings: { terminal: true } });

    const relsA = objMap.get(orgIdA)?.values.relations ?? [];
    const relsB = objMap.get(orgIdB)?.values.relations ?? [];
    expect(relsA).toHaveLength(4);
    expect(relsA.map(r => `${r.from.id}->${r.to.id}`)).toEqual(expect.arrayContaining([
      `raw->${leaderA}`,
      `${leaderA}->${pmA}`,
      `${pmA}->${workerA1}`,
      `${pmA}->${workerA2}`,
    ]));
    expect(relsB).toHaveLength(3);
    expect(relsB.map(r => `${r.from.id}->${r.to.id}`)).toEqual(expect.arrayContaining([
      `raw->${leaderB}`,
      `${leaderB}->${pmB}`,
      `${pmB}->${workerB}`,
    ]));
    const rolesA = new Set([leaderA, pmA, workerA1, workerA2]);
    const rolesB = new Set([leaderB, pmB, workerB]);
    const allRelations = worldPopulated.structure!.objects.flatMap(o => o.values.relations ?? []);
    expect(allRelations.some(r =>
      (rolesA.has(r.from.id) && rolesB.has(r.to.id)) ||
      (rolesB.has(r.from.id) && rolesA.has(r.to.id)),
    )).toBe(false);

    const chartA = await callTool(c1, 'chart-a', 'templates.orgChart', { orgId: orgIdA });
    const chartB = await callTool(c1, 'chart-b', 'templates.orgChart', { orgId: orgIdB });
    expect(chartA.result.output.trees).toMatchObject([{
      roleId: leaderA,
      kind: 'leader',
      nodeId: bizA,
      children: [{
        roleId: pmA,
        kind: 'pm',
        nodeId: deptA,
        children: expect.arrayContaining([
          expect.objectContaining({ roleId: workerA1, kind: 'worker', nodeId: deptA, children: [] }),
          expect.objectContaining({ roleId: workerA2, kind: 'worker', nodeId: deptA, children: [] }),
        ]),
      }],
    }]);
    expect((chartA.result.output.trees as Array<{ children: Array<{ children: unknown[] }> }>)[0]!.children[0]!.children).toHaveLength(2);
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

    // Reject misplaced role/node with clear reason & zero writes
    const countBeforeReject = worldPopulated.structure!.objects.length;
    await expect(c1.command({
      protocolMajor: 1, commandId: 'bad-pm-in-biz', method: 'tools.call', target: world,
      params: { name: 'templates.addRole', input: { orgId: orgIdA, kind: 'pm', nodeId: bizA } },
    })).rejects.toMatchObject({ hint: expect.stringContaining('department') });
    await expect(c1.command({
      protocolMajor: 1, commandId: 'bad-dept-no-parent', method: 'tools.call', target: world,
      params: { name: 'templates.addNode', input: { orgId: orgIdA, kind: 'department', name: '孤立部门' } },
    })).rejects.toMatchObject({ hint: expect.stringContaining('business') });
    expect((await readWorld(c1, 'r-after-reject')).structure!.objects.length).toBe(countBeforeReject);

    // Owner edits PM settings.terminal -> true via organization.reviseSettings (before seeding PM delegation test)
    const pmObjBefore = objMap.get(pmA)!;
    const revRcpt = await c1.command({
      protocolMajor: 1, commandId: 'revise-pm-term', method: 'organization.reviseSettings', target: world, expectedVersion: pmObjBefore.version,
      params: {
        subject: { kind: 'role', id: pmA },
        settings: { ...pmObjBefore.settings, terminal: true },
      },
    }) as { status: string; result: { changedFields: string[] } };
    expect(revRcpt.status).toBe('applied');
    expect(revRcpt.result.changedFields).toEqual(['settings.terminal']);
    const pmRevs = await c1.query({
      protocolMajor: 1, commandId: 'q-pm-revs', method: 'revisions.list', target: world, params: { subject: { kind: 'role', id: pmA } },
    }) as RevisionList;
    expect(pmRevs.revisions[0]!.changedFields).toEqual(['settings.terminal']);

    // Stop engine briefly to bind PM/Worker agents & issue session token so PM can delegate without baseRoleId
    await eng1.stop();
    const dbPath = platformLayout().worldDatabase(root, world.worldId);
    const db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
    let pmSecret = '';
    const pmRole: RoleAddress = { ...world, roleId: pmA };
    const scopeA: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: bizA };
    try {
      writeFileSync(join(root, 'execution.json'), JSON.stringify({
        accounts: {
          prof: { driverId: 'claude', executable: 'fixture', configDir: root, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [], driverVersion: '1', model: 'm1' },
        },
      }));
      const writer = worldTransactions(db, world);
      writer.commit({ protocolMajor: 1, commandId: 'seed-h04', method: 'fixture.seed', target: world, params: {} }, owner, tx => {
        const reg = registerAccount(tx, { driverId: 'claude', configRef: 'prof', authMode: 'subscription', execution: instance });
        tx.apply(reg.changes);
        for (const rId of [pmA, workerA1]) {
          tx.apply(accountBindingChange({
            role: { ...world, roleId: rId }, scope: scopeA, version: 1, occupancyGeneration: 1,
            selection: { accountRef: reg.result.accountRef, driverId: 'claude', model: 'm1' },
          }));
        }
        const tok = issueSessionToken({
          role: pmRole, execution: instance, sessionId: 'h04-pm', occupancyGeneration: 1,
          ...scopeA, tree: { treeId: 't-h04', launchId: 'l-h04', treeGeneration: 1 },
        });
        pmSecret = tok.secret;
        tx.apply(tok.changes);
        return { commandId: 'seed-h04', status: 'applied', commitSequence: tx.commitSequence, result: {} };
      });
    } finally {
      db.close();
    }

    const eng2 = await bootEngine(home, root, instance, endpoint, 'h04-launch-2', [
      { world, build: { buildId: '3h04', artifactDigest: '1'.repeat(64) }, engineLaunchId: 'h04-launch-1', writerEpoch: 1 },
    ]);
    const c2 = eng2.client;
    const supervisorListener = await listenLocal(endpoint, 'supervisor', async function* () {
      yield { ...instance, engineLaunchId: 'h04-launch-2' };
    });
    cleanups.push(() => supervisorListener.close());

    // PM delegates without baseRoleId -> spawns org-local worker from workerA1!
    const delRcpt = await c2.command({
      protocolMajor: 1, commandId: 'pm-del', method: 'session.command', target: pmRole,
      params: {
        secret: pmSecret,
        command: {
          protocolMajor: 1, commandId: 'pm-del', method: 'assignments.delegate', target: pmRole,
          params: { task: '整理目录', prompt: '按选品流程执行', workspace },
        },
      },
    }) as { status: string; result: { worker: RoleAddress } };
    expect(delRcpt.status).toBe('applied');
    const workersList = await c2.query({
      protocolMajor: 1, commandId: 'w-list', method: 'organization.listWorkers', target: world, params: {},
    }) as { workers: Array<{ worker: { role: RoleAddress; baseRoleId: string } }> };
    expect(workersList.workers.find(w => w.worker.role.roleId === delRcpt.result.worker.roleId)?.worker.baseRoleId).toBe(workerA1);

    // Exit 4 via real CLI: uninstall template-company -> templates.addRole fails, generic organization.create role SUCCEEDS, restore brings template-company back!
    const runCli = async (args: string[]) => {
      const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args], {
        env: testEnvironment({ HOME: home, XDG_DATA_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, RAWDESK_INSTANCE_ROOT: root }),
      });
      return JSON.parse(stdout.trim());
    };
    expect((await runCli(['plugins', 'uninstall', 'template-company', '--instance', instance.instanceId])).status).toBe('applied');

    await expect(c2.command({
      protocolMajor: 1, commandId: 'add-after-uninst', method: 'tools.call', target: world,
      params: { name: 'templates.addRole', input: { orgId: orgIdA, kind: 'pm', nodeId: deptA } },
    })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

    const genericRole = await c2.command({
      protocolMajor: 1, commandId: 'generic-role', method: 'organization.create', target: world, expectedVersion: 0,
      params: { kind: 'role', id: 'role-generic-free', orgId: orgIdA, displayName: '自由岗位', executionScope: scopeA },
    });
    expect(genericRole.status).toBe('applied');

    const chartFlat = await callTool(c2, 'chart-flat', 'templates.orgChart', { orgId: orgIdA });
    expect(chartFlat.result.output.templateInstalled).toBe(false);

    expect((await runCli(['plugins', 'restore', 'template-company', '--instance', instance.instanceId])).status).toBe('applied');

    // Exit 5 via real CLI: install custom template with placedIn=["org"], add role omitting nodeId, reject 4 invalid fixtures.
    const customDir = makeTmp('rd-3h04-custom-');
    cpSync(join(fixturesRoot, 'flat-peer'), customDir, { recursive: true });
    const cm = JSON.parse(readFileSync(join(customDir, 'plugin.json'), 'utf8'));
    cm.id = 'custom-h04-studio';
    writeFileSync(join(customDir, 'plugin.json'), JSON.stringify(cm, null, 2));
    expect((await runCli(['plugins', 'install', customDir, '--instance', instance.instanceId])).status).toBe('applied');

    const customOrg = await runCli([
      'tools', 'call', 'templates.createOrganization',
      '--instance', instance.instanceId, '--world', world.worldId,
      '--input', JSON.stringify({ templateId: 'custom-h04-studio', name: '极简团队' }),
    ]) as { status: string; result: CallPluginToolResult };
    const customOrgId = customOrg.result.output.orgId as string;
    const customPeer = await runCli([
      'tools', 'call', 'templates.addRole',
      '--instance', instance.instanceId, '--world', world.worldId,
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
      await expect(c2.command({
        protocolMajor: 1, commandId: 'bad-' + fixtureDir, method: 'plugins.install', target: instance,
        params: { path: join(fixturesRoot, fixtureDir) },
      })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: expectedLoc } });
    }

    await eng2.stop();
  }, 25_000);
});
