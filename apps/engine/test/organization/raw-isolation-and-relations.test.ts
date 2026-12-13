import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { issueSessionToken, sessionDigest, sessionCaller, checkSessionWrite } from '@rawdesk/command-runtime/session-caller';
import type { AuthenticatedCaller, RowRef, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { ExecutionScope, RoleAddress, WorkspaceRef, WorldAddress } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { createPluginHost } from '@rawdesk/extensions/host';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { accountBindingChange, accountBindingRef, inheritedBindingRef, readAccountBinding, registerAccount } from '@rawdesk/occupancy/accounts';
import { settleRound } from '@rawdesk/command-runtime/admit-round';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { borrowMemoryWorldDb } from '../support/db-pool.js';
import { refreshExecutionConfig, selectLocalLogin } from '../../src/execution/account-config.js';
import { confirmTree, consumeOpenPermit, prepareDispatch } from '../../src/execution/dispatch.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { creatorAgent } from '../../src/execution/round-config.js';
import { settingsFor } from '../../src/execution/role-input.js';
import { type IdleRound } from '../../src/execution/round-preparation.js';
import { prepareMailWake, refreshWake } from '../../src/execution/wake.js';
import { mailHandlers } from '../../src/runtime/mail-routes.js';
import { worldPluginRuntime } from '../../src/runtime/plugins.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { readRoster } from '../../src/server.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testDir, '..', '..', '..', '..');
const runnerSrc = join(repoRoot, 'plugins', 'template-runner');
const companySrc = join(repoRoot, 'plugins', 'template-company');

function stagePlugins(dir: string) {
  const preDir = join(dir, 'preinstalled');
  const userDir = join(dir, 'user');
  const companyStaging = join(dir, 'staging-company');
  const runnerDst = join(preDir, 'template-runner');
  mkdirSync(runnerDst, { recursive: true });
  mkdirSync(userDir, { recursive: true });
  cpSync(join(runnerSrc, 'plugin.json'), join(runnerDst, 'plugin.json'));
  cpSync(join(runnerSrc, 'package.json'), join(runnerDst, 'package.json'));
  cpSync(join(runnerSrc, 'target'), join(runnerDst, 'target'), { recursive: true });
  cpSync(companySrc, companyStaging, { recursive: true });
  return { preDir, userDir, companyStaging };
}

function createPluginWorldEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-raw-guard-'));
  const officeDir = join(dir, 'office');
  mkdirSync(officeDir, { recursive: true });
  const { preDir, userDir, companyStaging } = stagePlugins(dir);

  const instance = { deviceId: 'dev-guard', instanceId: 'inst-guard' };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  writeFileSync(join(dir, 'workspace-roots.json'), JSON.stringify([{ ...office, localPath: officeDir }]));

  const cfgDir = join(dir, 'cfg-claude');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(dir, 'execution.json'), JSON.stringify({
    accounts: {
      primary: {
        driverId: 'claude',
        authMode: 'subscription',
        executable: 'claude',
        configDir: cfgDir,
        driverVersion: '0.3.316',
        model: 'claude-sonnet-x',
        currency: 'USD',
        estimatedMicros: 10,
        estimateSource: 'test',
        windows: [{ windowId: 'w', reservedBps: 100 }],
      },
    },
  }));
  refreshExecutionConfig(dir);

  const createReq = { protocolMajor: 1 as const, commandId: 'create-world', method: 'organization.create' as const, target: instance, params: { workspace: office } };
  const world: WorldAddress = worldAddressFor(createReq, owner);
  const db = borrowMemoryWorldDb(world, false).db;
  onTestFinished(() => {
    try { db.close(); } finally { if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }); }
  });

  const writer = worldTransactions(db, world, checkSessionWrite);
  const pluginHost = createPluginHost({ preinstalledDir: preDir, userDir });
  const runtime = worldPluginRuntime({ db, world, pluginHost, instanceRoot: dir });
  const mail = mailHandlers(world, dir, creatorAgent(dir), runtime.callerPlugin, runtime.constraints);
  const rawHandlers = organizationHandlers(undefined, undefined, runtime.callerPlugin, runtime.constraints);
  const toolsCall = runtime.toolsCallHandler(async (cmd, caller) => execute(writer, cmd, caller, mail('organization.apply')));
  const commit = worldCommit(writer, world, owner);
  const options = { instance, launch: 'launch-guard', buildId: 'build-1', endpoint: { instanceId: instance.instanceId, instanceRoot: dir } } as Start;
  const idle = new Map<string, IdleRound>();

  const txReader = (): TransactionReader => ({
    world,
    get commitSequence() { return watermark(db); },
    findReceipt: () => undefined,
    readRow(ref: RowRef) {
      const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
      return row && { version: row.version, value: JSON.parse(row.value_json) as Record<string, unknown> };
    },
  });

  const callTool = async <T = Record<string, unknown>>(commandId: string, name: string, input: unknown, caller: AuthenticatedCaller = owner): Promise<T> => {
    const receipt = await toolsCall({
      protocolMajor: 1,
      commandId,
      method: 'tools.call',
      target: world,
      params: { name, input },
    }, caller);
    expect(receipt.status).toBe('applied');
    return ((receipt as unknown) as { result: { output: T } }).result.output;
  };

  return {
    dir, officeDir, preDir, userDir, companyStaging, createReq, world, instance, owner, office, db, writer, commit, options, idle,
    pluginHost, runtime, mail, rawHandlers, toolsCall, txReader, callTool,
  };
}

async function sessionTemplateEnv() {
  const env = createPluginWorldEnv();
  await env.pluginHost.ready;
  cpSync(env.companyStaging, join(env.preDir, 'template-company'), { recursive: true });
  await env.pluginHost.reload();
  expect(execute(env.writer, env.createReq, env.owner, env.mail('organization.create')).status).toBe('applied');
  const execution = env.instance;
  const driverId = 'codex';
  const model = 'fixture-model';
  writeFileSync(join(env.dir, 'execution.json'), JSON.stringify({ accounts: { primary: {
    driverId, authMode: 'subscription', executable: 'fixture', configDir: env.dir, driverVersion: '1',
    model, currency: 'USD', estimatedMicros: 0, estimateSource: 'test', windows: [],
  } } }));
  refreshExecutionConfig(env.dir);
  writeFileSync(join(env.dir, 'agent-models.json'), JSON.stringify({ entries: { primary: { driverId, table: {
    state: 'listed', observedAtMs: 1, sourceRef: 'fixture/1', models: [{ model, efforts: ['low'] }],
  } } } }));
  const worldScope = { scope: 'world' as const, worldId: env.world.worldId };
  const raw = { ...env.world, roleId: BUILTIN_RAW_ROLE_ID };
  const selection = env.commit('appoint.raw', tx => {
    const reg = registerAccount(tx, { execution, driverId, authMode: 'subscription', configRef: 'primary' });
    tx.apply(reg.changes);
    const selection = { accountRef: reg.result.accountRef, driverId, model, reasoningEffort: 'low', permissionMode: 'read-only' };
    tx.apply(accountBindingChange({ role: raw, scope: worldScope, version: 1, occupancyGeneration: 0, selection }));
    return selection;
  });
  function session(role: RoleAddress, scope: ExecutionScope) {
    return env.commit('session.issue', tx => {
      const sessionId = 'session-' + role.roleId;
      const tree = { treeId: 'tree-' + role.roleId, launchId: 'launch', treeGeneration: 1 };
      tx.apply(assignOccupant(tx, role, { ...scope, execution, accountRef: selection.accountRef, sessionId, model,
        permissionMode: selection.permissionMode, reasoningEffort: selection.reasoningEffort, accountConfigVersion: '1', driverVersion: '1',
        accountWindowIds: [], settingsVersion: '1', relationVersion: 1, grantVersion: 0, ruleVersion: 0 }, 0));
      const issued = issueSessionToken({ role, ...scope, execution, occupancyGeneration: 1, sessionId, tree });
      tx.apply(issued.changes);
      return sessionCaller(tx.readRow({ domain: 'session.token', id: sessionDigest(issued.secret) })!.value as SessionToken);
    });
  }
  const caller = session(raw, worldScope);
  const { orgId } = await env.callTool<{ orgId: string }>('org', 'templates.createOrganization',
    { templateId: 'template-company', name: '试运营' }, caller);
  const { nodeId: site } = await env.callTool<{ nodeId: string }>('site', 'templates.addNode',
    { orgId, kind: 'business', name: '业务' }, caller);
  const { nodeId: dept } = await env.callTool<{ nodeId: string }>('dept', 'templates.addNode',
    { orgId, kind: 'department', name: '部门', parentNodeId: site }, caller);
  const scope = { scope: 'node' as const, worldId: env.world.worldId, scopeId: site };
  const add = (key: string, kind: string, nodeId: string, actor: AuthenticatedCaller = caller) =>
    env.callTool<{ roleId: string; readiness: unknown }>(key, 'templates.addRole', { orgId, kind, nodeId }, actor);
  return { ...env, raw, worldScope, selection, session, caller, orgId, site, dept, scope, add };
}

describe('template creation through a registered role session', () => {
  it('appoints only the new seats on their own scope, in the same commit, with the live read-only selection', async () => {
    const env = await sessionTemplateEnv();
    for (const [kind, nodeId] of [['leader', env.site], ['pm', env.dept], ['worker', env.dept]] as const) {
      const created = await env.add(kind, kind, nodeId);
      const role = { ...env.world, roleId: created.roleId };
      expect(created.readiness).toMatchObject({ ready: true, role, scope: env.scope, bindingVersion: 1, occupancyGeneration: 0,
        agent: { driverId: env.selection.driverId, execution: env.instance }, model: env.selection.model });
      expect(JSON.stringify(created)).not.toMatch(/accountRef|configDir|executable|loginRef|permissionMode|tokenDigest/);
      expect(readAccountBinding(env.txReader(), role, env.scope)?.selection).toEqual(env.selection);
      expect(readAccountBinding(env.txReader(), role, env.worldScope)).toBeUndefined();
      const creation = watermark(env.db);
      for (const ref of [{ domain: 'organization.role', id: role.roleId }, accountBindingRef(role, env.scope), inheritedBindingRef(role, env.scope)]) {
        expect(env.db.prepare('SELECT commit_sequence FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id)?.commit_sequence).toBe(creation);
      }
      if (kind === 'worker') {
        // Installing the helper changed the graph. Replanning omits the helper
        // steps and must not overwrite a receipt issued for different steps.
        expect(await env.toolsCall({ protocolMajor: 1, commandId: kind, method: 'tools.call', target: env.world,
          params: { name: 'templates.addRole', input: { orgId: env.orgId, kind, nodeId } } }, env.caller))
          .toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'commandId' } });
      } else {
        expect(await env.add(kind, kind, nodeId)).toEqual(created);
      }
      expect(watermark(env.db)).toBe(creation);
      expect(env.txReader().readRow({ domain: 'occupancy.current', id: role.roleId })).toBeUndefined();
    }
    expect(env.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='organization.inheritedAgent' AND version=1").get()?.n).toBe(3);
  });

  it('never lends a login across node scopes, to an owner, a stale session, or an identically named user template', async () => {
    const env = await sessionTemplateEnv();
    const lead = await env.add('lead', 'leader', env.site);
    const agent = env.session({ ...env.world, roleId: lead.roleId }, env.scope);
    const other = await env.callTool<{ nodeId: string }>('other', 'templates.addNode', { orgId: env.orgId, kind: 'business', name: '另一组' });
    const missing = { ready: false, reasonCode: 'notConnected', bindingVersion: 0, agent: null };
    expect((await env.add('foreign', 'leader', other.nodeId, agent)).readiness).toMatchObject(missing);
    expect((await env.add('owner', 'pm', env.dept, env.owner)).readiness).toMatchObject(missing);
    const stale = { ...env.caller, session: { ...env.caller.session, sessionId: 'stale' } };
    const rejected = await env.add('stale', 'pm', env.dept, stale);
    expect(rejected.readiness).toMatchObject(missing);
    expect(readAccountBinding(env.txReader(), { ...env.world, roleId: rejected.roleId }, env.scope)).toBeUndefined();
    expect((await env.add('same', 'pm', env.dept, agent)).readiness).toMatchObject({ ready: true, scope: env.scope });
    expect(await env.pluginHost.install(env.companyStaging)).toMatchObject({ source: 'user', id: 'template-company' });
    expect((await env.add('override', 'worker', env.dept)).readiness).toMatchObject(missing);
    expect(await env.toolsCall({ protocolMajor: 1, commandId: 'inject', method: 'tools.call', target: env.world,
      params: { name: 'templates.addRole', input: { orgId: env.orgId, kind: 'pm', nodeId: env.dept, permissionMode: 'full-access' } } },
    env.caller)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
  });
});

describe('RAW prompt isolation, real template install/uninstall guard, relation omission, and repro-3 continuity', () => {
  it('reports current template seat readiness without inheriting a login or starting work', async () => {
    const env = createPluginWorldEnv();
    await env.pluginHost.ready;
    expect(execute(env.writer, env.createReq, env.owner, env.mail('organization.create')).status).toBe('applied');
    await env.pluginHost.install(env.companyStaging);
    const { orgId } = await env.callTool<{ orgId: string }>('org', 'templates.createOrganization', {
      templateId: 'template-company', name: '公司',
    });
    const { nodeId } = await env.callTool<{ nodeId: string }>('node', 'templates.addNode', { orgId, kind: 'business', name: '业务' });
    const scope = { scope: 'node' as const, worldId: env.world.worldId, scopeId: nodeId };
    const add = () => env.callTool<{ roleId: string; readiness: unknown }>('lead', 'templates.addRole', { orgId, nodeId, kind: 'leader' });
    const created = await add();
    const role = { ...env.world, roleId: created.roleId };
    expect(created.readiness).toMatchObject({
      role, scope, workspace: env.office, ready: false, reasonCode: 'notConnected', agent: null, model: null,
      bindingVersion: 0, occupancyGeneration: 0, hint: expect.stringContaining('勿重派'),
    });
    env.commit('appoint', tx => {
      const reg = registerAccount(tx, { execution: env.instance, driverId: 'claude', authMode: 'subscription', configRef: 'primary' });
      tx.apply(reg.changes);
      tx.apply(accountBindingChange({ role, scope, version: 1, occupancyGeneration: 0, selection: { accountRef: reg.result.accountRef } }));
    });
    const before = watermark(env.db);
    expect((await add()).readiness).toMatchObject({
      ready: null, reasonCode: 'modelUnconfirmed', model: 'claude-sonnet-x', bindingVersion: 1,
    });
    writeFileSync(join(env.dir, 'agent-models.json'), JSON.stringify({ entries: { primary: {
      driverId: 'claude', table: { state: 'listed', observedAtMs: 1, sourceRef: 'claude/1', models: [{ model: 'claude-sonnet-x', efforts: [] }] },
    } } }));
    const replay = await add();
    expect(replay).toMatchObject({ roleId: role.roleId, readiness: {
      role, scope, ready: true, agent: { driverId: 'claude', execution: env.instance }, model: 'claude-sonnet-x',
    } });
    expect(JSON.stringify(replay.readiness)).not.toMatch(/accountRef|configDir|executable|loginRef|permissionMode/);
    expect(watermark(env.db)).toBe(before);
    expect(env.txReader().readRow({ domain: 'occupancy.current', id: role.roleId })).toBeUndefined();
  });

  it('omits relation responsibility from all role prompts while surfacing full edges in readRoster (organization_read)', async () => {
    const env = createPluginWorldEnv();
    expect(execute(env.writer, env.createReq, env.owner, env.rawHandlers['organization.create']).status).toBe('applied');
    const applyId = 'rel-check';
    const steps = companyLikeApplySteps({ includeRawLink: true, rules: '节点规则' });
    expect(execute(env.writer, {
      protocolMajor: 1, commandId: 'apply-rel', method: 'organization.apply', target: env.world,
      params: { requestId: applyId, steps },
    }, env.owner, env.rawHandlers['organization.apply']).status).toBe('applied');

    const ids = companyLikeIds(env.world.worldId, applyId);
    const tx = env.txReader();
    const rawAddr = { ...env.world, roleId: BUILTIN_RAW_ROLE_ID };
    const leadAddr = { ...env.world, roleId: ids.leadId };
    const pmAddr = { ...env.world, roleId: ids.coordinatorId };
    const workerAddr = { ...env.world, roleId: ids.executorId };
    const nodeScope = { scope: 'node' as const, worldId: env.world.worldId, scopeId: ids.nodeId };

    // No role prompt may inject edge responsibility strings.
    for (const [role, scope] of [
      [rawAddr, { scope: 'world' as const, worldId: env.world.worldId }],
      [leadAddr, nodeScope],
      [pmAddr, nodeScope],
      [workerAddr, nodeScope],
    ] as const) {
      const input = settingsFor(tx, role, { scope });
      expect(input.prompt).not.toContain('世界统筹协作衔接');
      expect(input.prompt).not.toContain('明确目标、优先级并检查进展。');
      expect(input.prompt).not.toContain('分派具体任务并验收结果。');
    }

    // Standalone organization.relation rows and org values.relations both surface via readRoster (organization_read).
    env.commit('seed-rel', wtx => {
      wtx.apply({
        rows: [{
          ref: { domain: 'organization.relation', id: 'standalone-edge-1' },
          expectedVersion: 0,
          next: {
            version: 1,
            value: {
              relationId: 'standalone-edge-1',
              orgId: ids.orgId,
              kind: 'manages',
              from: { kind: 'role', id: ids.leadId },
              to: { kind: 'role', id: ids.executorId },
              responsibility: 'StandaloneEdgeResponsibility',
            },
          },
        }],
      });
    });

    const read = snapshotReader(env.db);
    const roster = await readRoster(env.world, { read: async query => read(query ?? {}) });
    const orgObj = roster?.structure?.objects.find(o => o.subject.kind === 'org' && o.subject.id === ids.orgId);
    const rosterRelations = orgObj?.values.relations ?? [];
    expect(rosterRelations.some(r => r.relationId === 'standalone-edge-1' && r.responsibility === 'StandaloneEdgeResponsibility')).toBe(true);
    expect(rosterRelations.some(r => r.from.id === BUILTIN_RAW_ROLE_ID && r.to.id === ids.leadId)).toBe(true);
    expect(rosterRelations.some(r => r.from.id === ids.leadId && r.to.id === ids.coordinatorId)).toBe(true);
  });

  it('keeps RAW promptDigest identical from world creation through real template-company install, org/node/role creation, links, and uninstall, while blocking plugin mutations of RAW and allowing owner + RAW self edits', async () => {
    const env = createPluginWorldEnv();
    await env.pluginHost.ready;
    expect(execute(env.writer, env.createReq, env.owner, env.mail('organization.create')).status).toBe('applied');

    const rawAddr: RoleAddress = { ...env.world, roleId: BUILTIN_RAW_ROLE_ID };
    const worldScope = { scope: 'world' as const, worldId: env.world.worldId };
    const baseline = settingsFor(env.txReader(), rawAddr, { scope: worldScope });
    const checkRawPromptUnchanged = (probeScope: { scope: 'world'; worldId: string } | { scope: 'node'; worldId: string; scopeId: string } = worldScope) => {
      const current = settingsFor(env.txReader(), rawAddr, { scope: probeScope });
      expect(current.prompt).toBe(baseline.prompt);
      expect(current.promptDigest).toBe(baseline.promptDigest);
      expect(current.scope).toEqual(worldScope);
    };

    // 1. Install real template-company plugin into pluginHost.
    const installed = await env.pluginHost.install(env.companyStaging);
    expect(installed.id).toBe('template-company');
    checkRawPromptUnchanged();

    // 2. Create organization via real templates.createOrganization tool.
    const orgCreated = await env.callTool<{ orgId: string }>('tpl-create-org', 'templates.createOrganization', {
      templateId: 'template-company',
      name: '示例真实模板公司',
    });
    const orgId = orgCreated.orgId;
    checkRawPromptUnchanged();

    // 3. Add business + department nodes and add node rules via organization.reviseSettings.
    const biz = await env.callTool<{ nodeId: string }>('tpl-add-biz', 'templates.addNode', {
      orgId, kind: 'business', name: '核心业务',
    });
    const dept = await env.callTool<{ nodeId: string }>('tpl-add-dept', 'templates.addNode', {
      orgId, kind: 'department', parentNodeId: biz.nodeId, name: '研发部',
    });
    const bizScope = { scope: 'node' as const, worldId: env.world.worldId, scopeId: biz.nodeId };
    checkRawPromptUnchanged(bizScope);

    const bizVer = (env.db.prepare("SELECT version FROM current_rows WHERE domain='organization.node' AND id=?").get(biz.nodeId) as { version: number }).version;
    expect(execute(env.writer, {
      protocolMajor: 1, commandId: 'biz-rules', method: 'organization.reviseSettings', target: env.world, expectedVersion: bizVer,
      params: { subject: { kind: 'node', id: biz.nodeId }, settings: { rules: 'NodeOnlyRuleNeverInRaw' } },
    }, env.owner, env.mail('organization.reviseSettings')).status).toBe('applied');
    checkRawPromptUnchanged();
    checkRawPromptUnchanged(bizScope);

    // 4. Add Leader (links RAW -> Leader), PM (links Leader -> PM), and Worker (links PM -> Worker).
    const leader = await env.callTool<{ roleId: string }>('tpl-add-leader', 'templates.addRole', {
      orgId, kind: 'leader', nodeId: biz.nodeId, name: '业务负责',
    });
    checkRawPromptUnchanged();
    checkRawPromptUnchanged(bizScope);
    expect(settingsFor(env.txReader(), { ...env.world, roleId: leader.roleId }, { scope: bizScope }).prompt).toContain('NodeOnlyRuleNeverInRaw');
    expect(settingsFor(env.txReader(), { ...env.world, roleId: leader.roleId }, { scope: bizScope }).prompt).not.toContain('协调业务目标与进展汇报');

    const pm = await env.callTool<{ roleId: string }>('tpl-add-pm', 'templates.addRole', {
      orgId, kind: 'pm', nodeId: dept.nodeId, name: '项目经理',
    });
    const worker = await env.callTool<{ roleId: string }>('tpl-add-worker', 'templates.addRole', {
      orgId, kind: 'worker', nodeId: dept.nodeId, name: '执行员',
    });
    checkRawPromptUnchanged();
    checkRawPromptUnchanged(bizScope);

    // OrgChart exposes the full edges (RAW -> Leader -> PM -> Worker).
    const chart = await env.callTool<{ relations: Array<{ from: { id: string }; to: { id: string } }> }>('tpl-chart', 'templates.orgChart', { orgId });
    expect(chart.relations.some(r => r.from.id === BUILTIN_RAW_ROLE_ID && r.to.id === leader.roleId)).toBe(true);
    expect(chart.relations.some(r => r.from.id === leader.roleId && r.to.id === pm.roleId)).toBe(true);
    expect(chart.relations.some(r => r.from.id === pm.roleId && r.to.id === worker.roleId)).toBe(true);

    // 5. Plugin callers attempting to touch RAW/world directly are blocked.
    const rawHostPlugin = {
      id: 'evil-template',
      version: '1.0.0',
      name: 'Evil',
      description: 'Tests guard',
      kind: 'template' as const,
      source: 'user' as const,
    };
    const taggedHandlers = organizationHandlers(undefined, undefined, caller => (caller.subjectId === 'template-company' ? rawHostPlugin : undefined));
    const pluginCaller = { ...env.owner, subjectId: 'template-company' };

    const deniedRawHelperReceipt = execute(env.writer, {
      protocolMajor: 1, commandId: 'evil-helper', method: 'organization.apply', target: env.world,
      params: { requestId: 'evil-helper', steps: [{ op: 'helper', role: { id: BUILTIN_RAW_ROLE_ID }, helper: { id: leader.roleId } }] },
    }, pluginCaller, taggedHandlers['organization.apply']);
    expect(deniedRawHelperReceipt).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });

    const deniedRawRoleReceipt = execute(env.writer, {
      protocolMajor: 1, commandId: 'evil-role', method: 'organization.apply', target: env.world,
      params: {
        requestId: 'evil-role',
        steps: [{
          op: 'role', key: BUILTIN_RAW_ROLE_ID, org: { id: orgId }, displayName: 'SpoofRaw',
          executionScope: 'world', responsibility: 'Hijack', prompt: 'Hijack',
        }],
      },
    }, pluginCaller, taggedHandlers['organization.apply']);
    expect(deniedRawRoleReceipt).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });

    const rawVer = (env.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(BUILTIN_RAW_ROLE_ID) as { version: number }).version;
    const deniedRawUpdateReceipt = execute(env.writer, {
      protocolMajor: 1, commandId: 'evil-upd', method: 'organization.update', target: env.world, expectedVersion: rawVer,
      params: { subject: { kind: 'role', id: BUILTIN_RAW_ROLE_ID }, changes: { displayName: 'HijackedRawName' } },
    }, pluginCaller, taggedHandlers['organization.update']);
    expect(deniedRawUpdateReceipt).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });

    const deniedRawReviseReceipt = execute(env.writer, {
      protocolMajor: 1, commandId: 'evil-revise', method: 'organization.reviseSettings', target: env.world, expectedVersion: rawVer,
      params: { subject: { kind: 'role', id: BUILTIN_RAW_ROLE_ID }, settings: { prompt: 'PluginInjected' } },
    }, pluginCaller, taggedHandlers['organization.reviseSettings']);
    expect(deniedRawReviseReceipt).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
    checkRawPromptUnchanged();

    // 6. Real pluginHost.uninstall('template-company') keeps RAW promptDigest identical.
    await env.pluginHost.uninstall('template-company');
    expect(env.pluginHost.list().some(p => p.id === 'template-company')).toBe(false);
    checkRawPromptUnchanged();
    checkRawPromptUnchanged(bizScope);

    // 7. Both Owner AND RAW itself (authenticated sessionCaller) can still revise RAW normally.
    expect(execute(env.writer, {
      protocolMajor: 1, commandId: 'owner-revise-raw', method: 'organization.reviseSettings', target: env.world, expectedVersion: rawVer,
      params: { subject: { kind: 'role', id: BUILTIN_RAW_ROLE_ID }, settings: { soul: 'OwnerAddedSoul' } },
    }, env.owner, env.mail('organization.reviseSettings')).status).toBe('applied');
    expect(settingsFor(env.txReader(), rawAddr, { scope: worldScope }).prompt).toContain('OwnerAddedSoul');

    const rawVerAfterOwner = (env.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(BUILTIN_RAW_ROLE_ID) as { version: number }).version;
    const rawCaller = env.commit('issue-raw-caller', tx => {
      const tree = { launchId: 'raw-self-launch', treeId: 'raw-self-tree', treeGeneration: 1 };
      tx.apply(assignOccupant(tx, rawAddr, {
        ...worldScope,
        execution: env.instance,
        accountRef: 'raw-acc',
        accountConfigVersion: '1',
        driverVersion: 'drv-1',
        model: 'claude-sonnet-x',
        accountWindowIds: ['w'],
        settingsVersion: 'v1',
        relationVersion: 1,
        grantVersion: 0,
        ruleVersion: 0,
        sessionId: 'raw-self-sess',
      }, 0, 'start', 'initial'));
      const issued = issueSessionToken({
        ...worldScope, role: rawAddr, execution: env.instance, tree, occupancyGeneration: 1, sessionId: 'raw-self-sess',
      });
      tx.apply(issued.changes);
      return sessionCaller(tx.readRow({ domain: 'session.token', id: sessionDigest(issued.secret) })!.value as SessionToken);
    });
    expect(execute(env.writer, {
      protocolMajor: 1, commandId: 'raw-self-revise', method: 'organization.reviseSettings', target: env.world, expectedVersion: rawVerAfterOwner,
      params: { subject: { kind: 'role', id: BUILTIN_RAW_ROLE_ID }, settings: { soul: 'RawSelfEditedSoul' } },
    }, rawCaller, env.mail('organization.reviseSettings')).status).toBe('applied');
    expect(settingsFor(env.txReader(), rawAddr, { scope: worldScope }).prompt).toContain('RawSelfEditedSoul');
  });

  it('preserves Leader and PM promptDigest, sessionId, and vendorSessionId resume when adding Worker updates their defaultHelperRoleId and relations', async () => {
    const env = createPluginWorldEnv();
    await env.pluginHost.ready;
    expect(execute(env.writer, env.createReq, env.owner, env.mail('organization.create')).status).toBe('applied');
    await env.pluginHost.install(env.companyStaging);

    const org = await env.callTool<{ orgId: string }>('r3-org', 'templates.createOrganization', {
      templateId: 'template-company', name: 'Repro3公司',
    });
    const biz = await env.callTool<{ nodeId: string }>('r3-biz', 'templates.addNode', {
      orgId: org.orgId, kind: 'business', name: '第一业务',
    });
    const dept = await env.callTool<{ nodeId: string }>('r3-dept', 'templates.addNode', {
      orgId: org.orgId, kind: 'department', parentNodeId: biz.nodeId, name: '交付部',
    });
    const lead = await env.callTool<{ roleId: string }>('r3-lead', 'templates.addRole', {
      orgId: org.orgId, kind: 'leader', nodeId: biz.nodeId, name: 'Leader甲',
    });
    const pm = await env.callTool<{ roleId: string }>('r3-pm', 'templates.addRole', {
      orgId: org.orgId, kind: 'pm', nodeId: dept.nodeId, name: 'PM乙',
    });

    const bizScope = { scope: 'node' as const, worldId: env.world.worldId, scopeId: biz.nodeId };
    const leadRole: RoleAddress = { ...env.world, roleId: lead.roleId };
    const pmRole: RoleAddress = { ...env.world, roleId: pm.roleId };

    let accRef = '';
    env.commit('r3-acc', tx => {
      const reg = registerAccount(tx, { execution: env.instance, driverId: 'claude', authMode: 'subscription', configRef: 'primary' });
      tx.apply(reg.changes);
      accRef = reg.result.accountRef;
    });

    const noExt = () => { throw new Error('Unexpected service call'); };
    const placementServices: Parameters<typeof placementExecution>[3] & Pick<AccountCommandPorts, 'agentLogin'> = {
      closeWorker: noExt as never,
      identityEvidence: () => undefined,
      canReadArtifact: () => true,
      agentLogin: (tx, agent, previous, loginRef) => selectLocalLogin(env.dir, tx, agent, previous, loginRef),
      resolveTarget: () => { throw new Error('Unused'); },
    };
    const placement = placementExecution(env.db, env.writer, env.commit, placementServices, async () => {});

    for (const [cmdId, target] of [['sel-lead', leadRole], ['sel-pm', pmRole]] as const) {
      expect(await placement.handlers.get('occupancy.selectAgent')!({
        protocolMajor: 1, commandId: cmdId, method: 'occupancy.selectAgent', target, expectedVersion: 0,
        params: { agent: { execution: env.instance, driverId: 'claude' }, loginRef: accRef, scope: bizScope, occupancyGeneration: 0 },
      }, env.owner)).toMatchObject({ status: 'applied' });
    }

    const send = env.mail('conversation.send');
    const postTo = (target: RoleAddress, id: string) => {
      expect(execute(env.writer, {
        protocolMajor: 1, commandId: 'msg-' + id, method: 'conversation.send', target: env.world,
        params: { ...bizScope, conversationId: 'owner/' + target.roleId, recipients: [target], messageId: id, body: id },
      }, env.owner, send).status).toBe('received');
    };
    const runRound = (target: RoleAddress, vendorSessionId: string, gen: number) => {
      const wake = prepareRound({ options: env.options, world: env.world, db: env.db, commit: env.commit, idle: env.idle, prepareWake: prepareMailWake }, target)!;
      expect(wake).toBeDefined();
      const link = { local: env.instance, peer: env.instance, engineLaunchId: env.options.launch, connectionGeneration: gen };
      const dispatch = env.commit('r3-dispatch', tx => prepareDispatch(tx, wake.intent, link, env.options.buildId))!;
      const { frame } = dispatch;
      const { round } = frame.permit.binding;
      env.commit('r3-finish', tx => {
        confirmTree(tx, round.attemptId, link, {
          kind: 'tree.identity', tree: frame.tree,
          header: { ...dispatch.challenge.header, sender: dispatch.challenge.header.receiver, receiver: dispatch.challenge.header.sender },
          challenge: dispatch.challenge.challenge, bootId: 'boot', executableDigest: 'a'.repeat(64),
          fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
          agent: { pid: 300 + gen, parentPid: 99, processGroupId: 99, startedAtUnixMicros: 2 },
          proxy: { pid: 99, parentPid: 1, processGroupId: 99, startedAtUnixMicros: 1 },
        });
        consumeOpenPermit(tx, wake.budget, frame.permit);
        ingestInterventionReport(env.db, tx, wake.budget, link, frame.tree, {
          kind: 'driver.roundOpenedV2', header: { ...frame.header, requestId: 'open/' + round.attemptId },
          target: { round, vendorSessionId, vendorConnectionGeneration: gen }, openRequestId: frame.header.requestId,
          sourceRef: 'open/' + round.attemptId, workspaceIdentity: { workspace: frame.workspace, volumeId: 'v', fileId: 'f' },
          session: { tree: frame.tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
          runtime: {
            execution: env.instance, driverId: 'claude', platform: process.platform, authMode: 'subscription',
            accountRef: frame.permit.binding.accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion,
            actualDriverVersion: frame.permit.binding.driverVersion, configurationDigest: 'cfg',
          },
          actualModel: frame.permit.binding.model,
        });
        tx.apply(settleRound(tx, wake.budget, frame.permit.consumptionId, {
          header: frame.header, kind: 'driver.terminal',
          target: { round, vendorSessionId, vendorConnectionGeneration: gen }, state: 'completed', sourceRef: 'end/' + round.attemptId,
        }));
        refreshWake(env.db, tx, target);
      });
      return { round, wake };
    };

    // Round 1 for Leader and PM before Worker exists.
    postTo(leadRole, 'lead-m1');
    const leadR1 = runRound(leadRole, 'lead-vs-1', 1);
    const leadDigest1 = leadR1.wake.intent.roleInput!.promptDigest;

    postTo(pmRole, 'pm-m1');
    const pmR1 = runRound(pmRole, 'pm-vs-1', 1);
    const pmDigest1 = pmR1.wake.intent.roleInput!.promptDigest;

    // Now add Worker via real template tool: updates both Leader and PM defaultHelperRoleId + adds PM->Worker relation edge!
    const worker = await env.callTool<{ roleId: string }>('r3-worker', 'templates.addRole', {
      orgId: org.orgId, kind: 'worker', nodeId: dept.nodeId, name: 'Worker丙',
    });

    const leadOrgRow = JSON.parse(String((env.db.prepare("SELECT value_json FROM current_rows WHERE domain='organization.role' AND id=?").get(lead.roleId) as { value_json: string }).value_json));
    const pmOrgRow = JSON.parse(String((env.db.prepare("SELECT value_json FROM current_rows WHERE domain='organization.role' AND id=?").get(pm.roleId) as { value_json: string }).value_json));
    expect(leadOrgRow.organization.settings.defaultHelperRoleId).toBe(worker.roleId);
    expect(pmOrgRow.organization.settings.defaultHelperRoleId).toBe(worker.roleId);

    // Neither Leader nor PM loses their promptDigest across helper/relation mutation.
    expect(settingsFor(env.txReader(), leadRole, { scope: bizScope }).promptDigest).toBe(leadDigest1);
    expect(settingsFor(env.txReader(), pmRole, { scope: bizScope }).promptDigest).toBe(pmDigest1);

    // Round 2 resumes the exact same RawDesk sessionId AND original vendorSessionId for both Leader and PM!
    postTo(leadRole, 'lead-m2');
    const leadR2 = runRound(leadRole, 'lead-vs-1', 2);
    expect(leadR2.round.sessionId).toBe(leadR1.round.sessionId);
    expect(leadR2.wake.request.resume?.vendorSessionId).toBe('lead-vs-1');

    postTo(pmRole, 'pm-m2');
    const pmR2 = runRound(pmRole, 'pm-vs-1', 2);
    expect(pmR2.round.sessionId).toBe(pmR1.round.sessionId);
    expect(pmR2.wake.request.resume?.vendorSessionId).toBe('pm-vs-1');
  });
});
