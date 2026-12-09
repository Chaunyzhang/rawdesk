import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { assignmentHandlers, peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { createWorldConstraintPort } from '@rawdesk/command-runtime/constraint-port';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import { type CreateWorldRequest, type ExecutionScope, type RoleAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { OrganizationRelation } from '@rawdesk/contracts/organization';
import { createPluginHost } from '@rawdesk/extensions/host';
import type { ConstraintQuery } from '@rawdesk/extensions/plugin-api';
import { PluginRegistryError, scanPlugins } from '@rawdesk/extensions/registry';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { assignmentSettings } from '../../../src/execution/round-config.js';
import { checkRoleReadiness } from '../../../src/execution/role-readiness.js';
import { mailHandlers } from '../../../src/runtime/mail-routes.js';
import { readOrgSnapshot, worldPluginRuntime } from '../../../src/runtime/plugins.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const fixturesRoot = join(here, 'fixtures');
const miniRunnerSrc = join(fixturesRoot, 'mini-runner');
const miniCompanySrc = join(fixturesRoot, 'mini-company');
const badTemplateSrc = join(fixturesRoot, 'bad-template-content');

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Task-H03 Plugin Registry & Host (self-contained fixtures, zero plugins/ dependency)', () => {
  it('merges preinstalled/user plugins, masks uninstalls atomically, surfaces unavailable errors, and treats unavailable as uninstalled', async () => {
    const tmp = makeTmp('rd-h03-reg-');
    const pre = join(tmp, 'preinstalled');
    const user = join(tmp, 'user');
    mkdirSync(pre, { recursive: true });
    mkdirSync(user, { recursive: true });
    cpSync(miniRunnerSrc, join(pre, 'mini-runner'), { recursive: true });
    cpSync(miniCompanySrc, join(pre, 'mini-company'), { recursive: true });

    const host = createPluginHost({ preinstalledDir: pre, userDir: user });
    await host.ready;
    expect(host.list().map(p => `${p.id}:${p.source}:${p.available}`)).toEqual([
      'mini-company:preinstalled:true',
      'mini-runner:preinstalled:true',
    ]);

    // Installing user template with same id overrides preinstalled copy.
    const overrideSrc = join(tmp, 'override-company');
    cpSync(miniCompanySrc, overrideSrc, { recursive: true });
    const overriddenManifest = JSON.parse(readFileSync(join(overrideSrc, 'plugin.json'), 'utf8'));
    overriddenManifest.version = '0.2.0';
    writeFileSync(join(overrideSrc, 'plugin.json'), JSON.stringify(overriddenManifest, null, 2));
    const installedOverride = await host.install(overrideSrc);
    expect(installedOverride).toMatchObject({ id: 'mini-company', version: '0.2.0', source: 'user', available: true });

    // Uninstalling user override removes user copy AND masks preinstalled copy.
    await host.uninstall('mini-company');
    expect(existsSync(join(user, 'mini-company'))).toBe(false);
    expect(host.list().map(p => p.id)).toEqual(['mini-runner']);
    expect(host.list(true).find(p => p.id === 'mini-company')).toMatchObject({
      id: 'mini-company',
      source: 'preinstalled',
      available: false,
    });

    // Restoring removes mask (writes .uninstalled.json via temp + renameSync) and reactivates preinstalled plugin.
    const restored = await host.restore('mini-company');
    expect(restored).toMatchObject({ id: 'mini-company', version: '0.1.0', source: 'preinstalled', available: true });

    // Ruling #3: missingRequires lists available: false + location + reason, and constraintPort treats it as not installed (allow: true).
    await host.uninstall('mini-runner');
    expect(host.list().find(p => p.id === 'mini-company')).toMatchObject({
      available: false,
      missingRequires: ['test-runner@1'],
      location: 'plugin.json.requires',
      reason: expect.stringContaining('test-runner@1'),
    });
    expect(host.constraintPort().check(
      'mini-company',
      { op: 'delegate', callerRoleId: 'r1', targetIds: ['r2'], orgId: 'o1' },
      { org: { id: 'o1', displayName: 'O1', plugin: { id: 'mini-company', version: '0.1.0' } }, nodes: [], roles: [], relations: [] },
    )).toEqual({ allow: true });
    await host.restore('mini-runner');

    // Ruling #3: Broken manifest placed in userDir is NOT silently dropped; listed with available: false + location + reason and allowed by constraints.
    const brokenManifestDir = join(user, 'broken-json-tpl');
    mkdirSync(brokenManifestDir, { recursive: true });
    writeFileSync(join(brokenManifestDir, 'plugin.json'), '{not-valid-json');
    await host.reload();
    expect(host.list().find(p => p.id === 'broken-json-tpl')).toMatchObject({
      id: 'broken-json-tpl',
      source: 'user',
      available: false,
      location: 'plugin.json',
      reason: expect.any(String),
    });
    expect(host.constraintPort().check(
      'broken-json-tpl',
      { op: 'delegate', callerRoleId: 'r1', targetIds: ['r2'], orgId: 'o1' },
      { org: { id: 'o1', displayName: 'O1', plugin: { id: 'broken-json-tpl', version: '0.0.0' } }, nodes: [], roles: [], relations: [] },
    )).toEqual({ allow: true });
    rmSync(brokenManifestDir, { recursive: true, force: true });

    // Ruling #13: Dependent template rejected by runner (e.g. broken template.json on disk) keeps location & reason.
    cpSync(badTemplateSrc, join(user, 'bad-template-content'), { recursive: true });
    await host.reload();
    expect(host.list().find(p => p.id === 'bad-template-content')).toMatchObject({
      id: 'bad-template-content',
      available: false,
      location: 'template.json:roles[0]',
      reason: expect.stringContaining('模板岗位定义不合法'),
    });
    await host.uninstall('bad-template-content');

    // Ruling #3: Corrupted .uninstalled.json never silently resets to empty set; reports error & marks preinstalled unavailable!
    await host.uninstall('mini-company');
    writeFileSync(join(user, '.uninstalled.json'), '{corrupted-marker-json');
    await host.reload();
    expect(host.errors()).toEqual([{ location: '.uninstalled.json', reason: expect.stringContaining('.uninstalled.json') }]);
    for (const pid of ['mini-company', 'mini-runner']) {
      expect(host.list().find(p => p.id === pid)).toMatchObject({
        available: false,
        location: '.uninstalled.json',
        reason: expect.stringContaining('.uninstalled.json'),
      });
    }
    await expect(host.restore('mini-company')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', location: '.uninstalled.json' });
    rmSync(join(user, '.uninstalled.json'), { force: true });
    await host.reload();
    expect(host.errors()).toEqual([]);

    expect(scanPlugins({ preinstalledDir: join(tmp, 'absent'), userDir: join(tmp, 'also-absent') }).merged.size).toBe(0);
  });

  it('rejects module install into user dir, rejects invalid template install, and prevents duplicate org on tools.call replay', async () => {
    const tmp = makeTmp('rd-h03-replay-');
    const pre = join(tmp, 'preinstalled');
    const user = join(tmp, 'user');
    mkdirSync(pre, { recursive: true });
    mkdirSync(user, { recursive: true });
    cpSync(miniRunnerSrc, join(pre, 'mini-runner'), { recursive: true });
    cpSync(miniCompanySrc, join(pre, 'mini-company'), { recursive: true });

    const host = createPluginHost({ preinstalledDir: pre, userDir: user });
    await host.ready;

    // 1. User install of kind='module' is refused.
    await expect(host.install(miniRunnerSrc)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', location: 'plugin.json.kind' });

    // 2. Invalid template.json is refused with file:location details.
    await expect(host.install(badTemplateSrc)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      location: 'template.json:roles[0]',
    });

    // 3. Ruling #11: Replaying tools.call with identical commandId calls organization.apply with derived requestId -> creates ONLY ONE org!
    const instance = { deviceId: 'dev-r', instanceId: 'inst-r' };
    const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
    const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
    const createCmd: CreateWorldRequest = {
      protocolMajor: 1, commandId: 'w-replay', method: 'organization.create', target: instance, params: { workspace: office },
    };
    const world = worldAddressFor(createCmd, owner);
    const db = openWorldDatabase({ path: ':memory:', world });
    try {
      const writer = worldTransactions(db, world);
      const runtime = worldPluginRuntime({ db, world, pluginHost: host });
      const mail = mailHandlers(world, tmp, undefined, runtime.callerPlugin, runtime.constraints);
      expect(execute(writer, createCmd, owner, mail('organization.create')).status).toBe('applied');

      const applyHandler = async (applyCmd: Parameters<ReturnType<typeof runtime.toolsCallHandler>>[0], c: AuthenticatedCaller) =>
        execute(writer, applyCmd, c, mail('organization.apply'));
      const toolsCall = runtime.toolsCallHandler(applyHandler);

      const first = await toolsCall({
        protocolMajor: 1,
        commandId: 'replay-cmd-1',
        method: 'tools.call',
        target: world,
        params: { name: 'mini.createOrg', input: { templateId: 'mini-company', name: '第一公司' } },
      }, owner);
      expect(first.status).toBe('applied');
      const orgId1 = ((first as unknown) as { result: { output: { orgId: string } } }).result.output.orgId;

      const replay = await toolsCall({
        protocolMajor: 1,
        commandId: 'replay-cmd-1',
        method: 'tools.call',
        target: world,
        params: { name: 'mini.createOrg', input: { templateId: 'mini-company', name: '第一公司' } },
      }, owner);
      expect(replay.status).toBe('applied');
      expect(((replay as unknown) as { result: { output: { orgId: string } } }).result.output.orgId).toBe(orgId1);

      const orgCount = (db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='organization.org'").get() as { n: number }).n;
      expect(orgCount).toBe(1);

      // Replaying SAME commandId with DIFFERENT args must fail with WRITE_CONFLICT and NOT create a second org.
      const conflicting = await toolsCall({
        protocolMajor: 1,
        commandId: 'replay-cmd-1',
        method: 'tools.call',
        target: world,
        params: { name: 'mini.createOrg', input: { templateId: 'mini-company', name: '改名冲突' } },
      }, owner);
      expect(conflicting).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });
      expect((db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='organization.org'").get() as { n: number }).n).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('Task-H03 ConstraintPort, SQL orgId filtering, and all constraint hooks', () => {
  it('filters org snapshots in SQL by orgId, checks all hooks (incl. peerSendHandler), allows when runner is uninstalled, and rejects unavailable checks when active', async () => {
    const tmp = makeTmp('rd-h03-constraints-');
    const pre = join(tmp, 'preinstalled');
    const user = join(tmp, 'user');
    mkdirSync(pre, { recursive: true });
    mkdirSync(user, { recursive: true });
    cpSync(miniRunnerSrc, join(pre, 'mini-runner'), { recursive: true });
    cpSync(miniCompanySrc, join(pre, 'mini-company'), { recursive: true });

    // Create a strict constraint template fixture in tmp preinstalled dir (no repo plugins/ touched).
    const strictDir = join(pre, 'strict-tpl');
    cpSync(miniCompanySrc, strictDir, { recursive: true });
    writeFileSync(join(strictDir, 'plugin.json'), JSON.stringify({
      id: 'strict-tpl',
      version: '0.1.0',
      name: 'Strict Fixture',
      description: 'Strict hierarchy fixture',
      kind: 'template',
      requires: ['test-runner@1'],
    }));
    const baseTpl = JSON.parse(readFileSync(join(miniCompanySrc, 'template.json'), 'utf8'));
    baseTpl.constraints = [
      { ops: ['delegate'], direction: 'down', allowRaw: false, reason: '严格禁止平级或越级派活' },
      { ops: ['spawnWorker'], direction: 'none', allowRaw: false, reason: '禁止建临时岗测试开关' },
      { ops: ['send'], direction: 'up', allowRaw: true, reason: '只能向上级发消息' },
      { ops: ['link', 'unlink', 'archive', 'createMember'], direction: 'none', allowRaw: false, reason: '组织变更被模板约束锁定' },
    ];
    writeFileSync(join(strictDir, 'template.json'), JSON.stringify(baseTpl, null, 2));

    // Also add an active broken-check template fixture (throws on check -> CONSTRAINT_UNAVAILABLE).
    const brokenCheckDir = join(pre, 'broken-check-tpl');
    cpSync(miniCompanySrc, brokenCheckDir, { recursive: true });
    writeFileSync(join(brokenCheckDir, 'plugin.json'), JSON.stringify({
      id: 'broken-check-tpl',
      version: '0.1.0',
      name: 'Broken Check Fixture',
      description: 'Throws during check()',
      kind: 'template',
      requires: ['test-runner@1'],
    }));
    writeFileSync(join(brokenCheckDir, 'template.json'), JSON.stringify({ ...baseTpl, throwOnCheck: true }, null, 2));

    const host = createPluginHost({ preinstalledDir: pre, userDir: user });
    await host.ready;

    const instance = { deviceId: 'dev-c', instanceId: 'inst-c' };
    const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
    const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
    const createCmd: CreateWorldRequest = {
      protocolMajor: 1, commandId: 'c-world', method: 'organization.create', target: instance, params: { workspace: office },
    };
    const world = worldAddressFor(createCmd, owner);
    const db = openWorldDatabase({ path: ':memory:', world });

    try {
      const writer = worldTransactions(db, world);
      const seenQueries: ConstraintQuery[] = [];
      const baseCheck = host.constraintPort().check;
      const constraints = createWorldConstraintPort(
        (tx, orgId) => readOrgSnapshot(db, tx, orgId),
        (orgPluginId, query, snapshot) => {
          seenQueries.push(query);
          return baseCheck(orgPluginId, query, snapshot);
        },
      );
      const runtime = worldPluginRuntime({ db, world, pluginHost: host });
      const dbReader = {
        world,
        readRow(ref: { domain: string; id: string }) {
          const r = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as
            { version: number; value_json: string } | undefined;
          return r ? { version: r.version, value: JSON.parse(r.value_json) } : undefined;
        },
      };
      const mail = mailHandlers(world, tmp, undefined, runtime.callerPlugin, constraints);
      const groups = groupHandlers({ trustedOwner: c => c.principal === 'owner', readBlindReply: () => undefined, constraints });
      const peerWorld = { deviceId: 'mac-remote', instanceId: 'inst-remote', worldId: 'world-remote' };
      const peerMailPort = {
        index: {
          lastSent: () => 0,
          receivedCommand: () => undefined,
          receivedPosition: () => ({ confirmedThrough: 0, gaps: [] }),
          intent: () => undefined,
        },
        route: (_tx: TransactionReader, destination: typeof world) =>
          destination.worldId === peerWorld.worldId ? { source: world, target: peerWorld, sourceGeneration: 1 } : undefined,
      };
      const peerSend = peerSendHandler(peerMailPort as never, constraints);

      writeFileSync(join(tmp, 'execution.json'), JSON.stringify({
        accounts: {
          prof: { driverId: 'claude', executable: 'fixture', configDir: tmp, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [], driverVersion: '1', model: 'm1' },
        },
      }));
      const assign = assignmentHandlers({
        settingsFor: assignmentSettings({ instance, endpoint: { instanceRoot: tmp } } as never, world, db),
        sessions: { revoke: () => ({ rows: [] }) } as never,
        artifacts: { registered: () => [] } as never,
        peerMail: peerMailPort as never,
        roleReadiness: (tx, role, scope) => checkRoleReadiness(tx, role, scope, { instance, instanceRoot: tmp }),
        constraints,
      });

      expect(execute(writer, createCmd, owner, mail('organization.create')).status).toBe('applied');

      // Use runtime.toolsCallHandler directly to create strict-tpl, mini-company, and broken-check-tpl orgs cleanly.
      const runApply = async (cmd: Parameters<ReturnType<typeof runtime.toolsCallHandler>>[0], c: AuthenticatedCaller) =>
        execute(writer, cmd, c, mail('organization.apply'));
      const toolsCall = runtime.toolsCallHandler(runApply);

      const strictRes = (await toolsCall({
        protocolMajor: 1, commandId: 'mk-strict', method: 'tools.call', target: world,
        params: { pluginId: 'mini-runner', name: 'mini.createOrg', input: { templateId: 'strict-tpl', name: '强约束组织' } },
      }, owner) as unknown) as { result: { output: { orgId: string; keys: Record<string, string> } } };
      const companyRes = (await toolsCall({
        protocolMajor: 1, commandId: 'mk-company', method: 'tools.call', target: world,
        params: { pluginId: 'mini-runner', name: 'mini.createOrg', input: { templateId: 'mini-company', name: '自由公司' } },
      }, owner) as unknown) as { result: { output: { orgId: string; keys: Record<string, string> } } };
      const brokenRes = (await toolsCall({
        protocolMajor: 1, commandId: 'mk-broken', method: 'tools.call', target: world,
        params: { pluginId: 'mini-runner', name: 'mini.createOrg', input: { templateId: 'broken-check-tpl', name: '坏检查组织' } },
      }, owner) as unknown) as { result: { output: { orgId: string; keys: Record<string, string> } } };

      const strictKeys = strictRes.result.output.keys;
      const orgId = strictKeys.org!;
      const leadId = strictKeys['role:lead']!;
      const coordId = strictKeys['role:coord']!;
      const helperId = strictKeys['role:helper']!;
      const bizNodeId = strictKeys['node:business']!;
      const bizScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: bizNodeId };

      const companyOrgId = companyRes.result.output.keys.org!;
      const companyLeadId = companyRes.result.output.keys['role:lead']!;
      const companyCoordId = companyRes.result.output.keys['role:coord']!;
      const companyNodeId = companyRes.result.output.keys['node:business']!;
      const companyScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: companyNodeId };

      const brokenCoordId = brokenRes.result.output.keys['role:coord']!;
      const brokenHelperId = brokenRes.result.output.keys['role:helper']!;
      const brokenScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: brokenRes.result.output.keys['node:business']! };

      for (const id of ['outsider-a', 'outsider-b']) {
        expect(execute(writer, {
          protocolMajor: 1, commandId: 'mk-' + id, method: 'organization.create', target: world, expectedVersion: 0,
          params: { kind: 'role', id, displayName: id, executionScope: { scope: 'world', worldId: world.worldId } },
        }, owner, mail('organization.create')).status).toBe('applied');
      }
      writer.commit({ protocolMajor: 1, commandId: 'bind-all', method: 'fixture.bind', target: world, params: {} }, owner, tx => {
        const reg = registerAccount(tx, { driverId: 'claude', configRef: 'prof', authMode: 'subscription', execution: instance });
        tx.apply(reg.changes);
        for (const [r, scope] of [
          [leadId, bizScope], [coordId, bizScope], [helperId, bizScope],
          [companyLeadId, companyScope], [companyCoordId, companyScope],
          [brokenCoordId, brokenScope], [brokenHelperId, brokenScope],
          ['outsider-a', { scope: 'world' as const, worldId: world.worldId }],
          ['outsider-b', { scope: 'world' as const, worldId: world.worldId }],
        ] as const) {
          tx.apply(accountBindingChange({
            role: { ...world, roleId: r }, scope, version: 1, occupancyGeneration: 1,
            selection: { accountRef: reg.result.accountRef, driverId: 'claude', model: 'm1' },
          }));
        }
        return { commandId: 'bind-all', commitSequence: tx.commitSequence, status: 'applied', result: {} };
      });

      // Spawn a temporary worker under companyOrgId then close it -> Ruling #12 SQL filter omits archived/closed workers AND other orgs!
      const spawnedTemp = execute(writer, {
        protocolMajor: 1, commandId: 'mk-tmp-w', method: 'organization.spawnWorker', target: { ...world, roleId: companyCoordId },
        params: { displayName: 'TmpW', baseRoleId: companyRes.result.output.keys['role:helper']! },
      }, owner, assign['organization.spawnWorker']);
      expect(spawnedTemp.status).toBe('applied');
      const tmpRole = ((spawnedTemp as unknown) as { result: { role: RoleAddress } }).result.role;
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'cls-tmp-w', method: 'occupancy.close', target: tmpRole, params: {},
      }, owner, assign['occupancy.close']).status).toBe('applied');

      const strictSnap = readOrgSnapshot(db, dbReader, orgId)!;
      expect(strictSnap.roles.map(r => r.id).sort()).toEqual([coordId, helperId, leadId].sort());
      expect(strictSnap.nodes.map(n => n.id)).toEqual([bizNodeId]);
      const companySnap = readOrgSnapshot(db, dbReader, companyOrgId)!;
      expect(companySnap.roles.some(r => r.id === tmpRole.roleId)).toBe(false);
      expect(companySnap.roles.some(r => r.id === coordId)).toBe(false);

      expect(execute(writer, {
        protocolMajor: 1, commandId: 'open-grp', method: 'conversation.open', target: world,
        params: { conversationId: 'strict-room', members: [leadId, coordId, helperId].map(id => ({ ...world, kind: 'role', subjectId: id })) },
      }, owner, groups['conversation.open']).status).toBe('applied');

      const roleCaller = (roleId: string, scope: ExecutionScope, sid: string) => ({
        source: instance,
        principal: 'role' as const,
        subjectId: roleId,
        sourceGeneration: 1,
        session: {
          role: { ...world, roleId },
          revoked: false,
          ...scope,
          sessionId: sid,
          occupancyGeneration: 1,
          execution: instance,
          tree: { treeId: 't-' + sid, launchId: 'l-' + sid, treeGeneration: 1 },
          tokenDigest: 'd-' + sid,
        },
      });
      const coordCaller = roleCaller(coordId, bizScope, 's-coord');
      const leadCaller: AuthenticatedCaller = { source: instance, principal: 'role', subjectId: leadId, sourceGeneration: 1 };
      const companyCoordCaller = roleCaller(companyCoordId, companyScope, 's-ccoord');
      const brokenCoordCaller = roleCaller(brokenCoordId, brokenScope, 's-bcoord');
      const outsiderCaller: AuthenticatedCaller = { source: instance, principal: 'role', subjectId: 'outsider-a', sourceGeneration: 1 };
      const rowCount = () => (db.prepare('SELECT count(*) AS n FROM current_rows').get() as { n: number }).n;

      // 1. delegate WITH `to` -> asks `delegate` ONCE; WITHOUT `to` -> asks `spawnWorker` ONCE.
      seenQueries.length = 0;
      const beforeDel = rowCount();
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'del-up', method: 'assignments.delegate',
        target: { ...world, roleId: coordId },
        params: { task: '逆向派活', prompt: '不该过', to: leadId, workspace: office },
      }, coordCaller, assign['assignments.delegate'])).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });
      expect(seenQueries).toEqual([{ op: 'delegate', callerRoleId: coordId, targetIds: [leadId], orgId }]);
      expect(rowCount()).toBe(beforeDel);

      seenQueries.length = 0;
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'del-spawn-blocked', method: 'assignments.delegate',
        target: { ...world, roleId: coordId },
        params: { task: '建临时岗被拦', prompt: '测试', workspace: office },
      }, coordCaller, assign['assignments.delegate'])).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });
      expect(seenQueries).toEqual([{ op: 'spawnWorker', callerRoleId: coordId, targetIds: [helperId], orgId }]);

      // 2. assignments.dispatch & organization.spawnWorker
      seenQueries.length = 0;
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'disp-up', method: 'assignments.dispatch',
        target: { ...world, roleId: coordId },
        params: { ...bizScope, offeredTo: { ...world, roleId: leadId }, messageId: 'm-disp-1', body: '越级派单', workspace: office },
      }, coordCaller, assign['assignments.dispatch'])).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });
      expect(seenQueries).toEqual([{ op: 'delegate', callerRoleId: coordId, targetIds: [leadId], orgId }]);

      seenQueries.length = 0;
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'spawn-blocked', method: 'organization.spawnWorker',
        target: { ...world, roleId: coordId }, params: { displayName: 'W', baseRoleId: helperId },
      }, coordCaller, assign['organization.spawnWorker'])).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });
      expect(seenQueries).toEqual([{ op: 'spawnWorker', callerRoleId: coordId, targetIds: [helperId], orgId }]);

      // 3. conversation.send (DM + group mention + peerSendHandler!)
      seenQueries.length = 0;
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'dm-down', method: 'conversation.send', target: world,
        params: { ...bizScope, recipients: [{ ...world, roleId: helperId }], messageId: 'm-dm-1', body: '往下传话', workspace: office },
      }, coordCaller, mail('conversation.send'))).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });
      expect(seenQueries).toEqual([{ op: 'send', callerRoleId: coordId, targetIds: [helperId], orgId }]);

      seenQueries.length = 0;
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'post-down', method: 'conversation.send', target: world,
        params: { kind: 'post', conversationId: 'strict-room', messageId: 'm-post-1', body: '群里点名', mentions: [{ ...world, roleId: helperId }] },
      }, leadCaller, groups['conversation.send'])).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });
      expect(seenQueries).toEqual([{ op: 'send', callerRoleId: leadId, targetIds: [helperId], orgId }]);

      // Ruling #15: peerSendHandler enforces 'send' constraint cleanly with zero writes.
      seenQueries.length = 0;
      const beforePeerSend = rowCount();
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'peer-send-down', method: 'conversation.send', target: world,
        params: {
          destination: peerWorld,
          message: {
            ...bizScope,
            conversationId: 'strict-room',
            recipients: [{ ...peerWorld, roleId: 'remote-r' }],
            mentions: [{ ...world, roleId: helperId }],
            messageId: 'm-peer-1',
            body: '对端传话点名下级',
            workspace: office,
          },
        },
      }, coordCaller, peerSend)).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });
      expect(seenQueries).toEqual([{ op: 'send', callerRoleId: coordId, targetIds: [helperId], orgId }]);
      expect(rowCount()).toBe(beforePeerSend);

      // 4. createMember, link, unlink, archive, direct apply
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'create-mem', method: 'organization.create', target: world, expectedVersion: 0,
        params: { kind: 'role', id: 'extra-in-org', orgId, displayName: 'Extra', executionScope: bizScope },
      }, coordCaller, mail('organization.create'))).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });

      const orgRow = db.prepare("SELECT version, value_json FROM current_rows WHERE domain='organization.org' AND id=?").get(orgId) as { version: number; value_json: string };
      const orgVals = JSON.parse(orgRow.value_json).organization as { values: { relations?: OrganizationRelation[] } };
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'upd-link', method: 'organization.update', target: world, expectedVersion: orgRow.version,
        params: { subject: { kind: 'org', id: orgId }, changes: { relations: [...(orgVals.values.relations ?? []), { relationId: 'ex', kind: 'link', orgId, from: { kind: 'role', id: leadId }, to: { kind: 'role', id: helperId } }] } },
      }, coordCaller, mail('organization.update'))).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'upd-unlink', method: 'organization.update', target: world, expectedVersion: orgRow.version,
        params: { subject: { kind: 'org', id: orgId }, changes: { relations: [] } },
      }, coordCaller, mail('organization.update'))).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'arch-member', method: 'organization.archive', target: world, expectedVersion: 1,
        params: { subject: { kind: 'role', id: helperId } },
      }, coordCaller, mail('organization.archive'))).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'direct-apply', method: 'organization.apply', target: world,
        params: { requestId: 'd-apply', steps: [{ op: 'role', key: 'r-new', org: { id: orgId }, displayName: 'X', executionScope: { id: bizNodeId }, responsibility: 't', prompt: 't' }] },
      }, coordCaller, mail('organization.apply'))).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-tpl' } });

      // 5. Owner & non-org bypass
      seenQueries.length = 0;
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'owner-del', method: 'assignments.delegate',
        target: { ...world, roleId: coordId }, params: { task: '老板越级', prompt: '放行', to: leadId, workspace: office },
      }, owner, assign['assignments.delegate']).status).toBe('applied');
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'nonorg-del', method: 'assignments.delegate',
        target: { ...world, roleId: 'outsider-a' }, params: { task: '外部协作', prompt: '放行', to: 'outsider-b', workspace: office },
      }, outsiderCaller, assign['assignments.delegate']).status).toBe('applied');
      expect(seenQueries).toEqual([]);

      // 6. Active plugin throwing during check() returns CONSTRAINT_UNAVAILABLE with ZERO writes!
      const rowsBeforeErr = rowCount();
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'del-crash', method: 'assignments.delegate',
        target: { ...world, roleId: brokenCoordId },
        params: { task: '异常约束', prompt: '不该写入', to: brokenHelperId, workspace: office },
      }, brokenCoordCaller, assign['assignments.delegate'])).toMatchObject({
        status: 'failed', error: { code: 'CONSTRAINT_UNAVAILABLE', location: 'broken-check-tpl', retry: 'sameCommand' },
      });
      expect(rowCount()).toBe(rowsBeforeErr);

      // 7. Ruling #3: Uninstalling mini-runner makes mini-company available: false (missing requires) -> mini-company org STILL WORKS cleanly!
      await host.uninstall('mini-runner');
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'company-after-runner-uninst-send', method: 'conversation.send', target: world,
        params: { ...companyScope, recipients: [{ ...world, roleId: companyLeadId }], messageId: 'm-free-1', body: '运行器卸载后正常传话', workspace: office },
      }, companyCoordCaller, mail('conversation.send')).status).toBe('received');
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'company-after-runner-uninst-del', method: 'assignments.delegate',
        target: { ...world, roleId: companyCoordId },
        params: { task: '运行器卸载后正常派活', prompt: '正常开工', to: companyLeadId, workspace: office },
      }, companyCoordCaller, assign['assignments.delegate']).status).toBe('applied');
      await host.restore('mini-runner');

      // 8. Uninstalling strict-tpl allows the operation (卸载后放行).
      await host.uninstall('strict-tpl');
      seenQueries.length = 0;
      const postUninstall = execute(writer, {
        protocolMajor: 1, commandId: 'del-after-uninstall', method: 'assignments.delegate',
        target: { ...world, roleId: coordId },
        params: { task: '卸载后可派', prompt: '放行', to: leadId, workspace: office },
      }, coordCaller, assign['assignments.delegate']);
      expect(postUninstall.status).toBe('applied');
      expect(seenQueries).toEqual([{ op: 'delegate', callerRoleId: coordId, targetIds: [leadId], orgId }]);
    } finally {
      db.close();
    }
  });
});
