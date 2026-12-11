import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { settleRound } from '@rawdesk/command-runtime/admit-round';
import { waitHandlers } from '@rawdesk/command-runtime/wait-commands';
import { skillVersionRef } from '@rawdesk/command-runtime/organization-ports';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { setServerRows } from '@rawdesk/extensions/mcp-servers';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { BUILTIN_RAW_EMPTY_WORLD_PROMPT, BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { grantRef } from '@rawdesk/privacy/grant';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { confirmTree, consumeOpenPermit, dispatchWake, markUnconfirmed, prepareDispatch, resumeRefusedRef, takeOpen, UnconfirmedOpenError } from '../../src/execution/dispatch.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { explicitProfile, refreshExecutionConfig, selectLocalLogin } from '../../src/execution/account-config.js';
import { interventionMailHandler, ingestInterventionReport } from '../../src/execution/intervene.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { roleToolServerStatus } from '../../src/execution/mcp-launch.js';
import { hostConfig } from '../../src/execution/open-round.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { preparePeerInput, type IdleRound } from '../../src/execution/round-preparation.js';
import { releaseWaitRounds } from '../../src/execution/wait-boundary.js';
import { prepareMailWake, put, refreshWake, type MailIntent } from '../../src/execution/wake.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../src/server.js';
import { borrowMemoryWorldDb } from '../support/db-pool.js';
import { business, editor, fixture, global, host, office, owner, repo, studio, world } from '../support/world.js';

function engineEnv(driverId: 'claude' | 'codex' | 'agy' = 'claude') {
  const root = mkdtempSync(join(tmpdir(), 'rd-sess-cont-'));
  const officeDir = join(root, 'office');
  const create = { method: 'organization.create', protocolMajor: 1, commandId: 'create-world', target: host,
    params: { workspace: office } } as const;
  const worldAddr = worldAddressFor(create, owner);
  const db = borrowMemoryWorldDb(worldAddr, false).db;
  onTestFinished(() => {
    try { db.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const writer = worldTransactions(db, worldAddr);
  const handlers = mailHandlers(worldAddr, root);
  expect(execute(writer, create, owner, handlers('organization.create')).status).toBe('applied');
  const send = interventionMailHandler(handlers('conversation.send'));
  const commit = worldCommit(writer, worldAddr, owner);
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'engine-1',
    buildId: 'build-1', previous: [], build: { buildId: 'build-1', artifactDigest: '1'.repeat(64) } };
  writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([
    { ...office, localPath: officeDir },
    { ...studio, localPath: join(root, 'studio') },
    { ...repo, localPath: join(root, 'repo') },
  ]));
  const profile = { driverId, executable: join(root, driverId), configDir: join(root, 'cfg-' + driverId),
    model: 'model-v1', driverVersion: 'drv-v1', currency: 'USD', estimatedMicros: 10, estimateSource: 'test',
    contextCapacity: { model: 'model-v1', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256 },
    windows: [{ windowId: 'w', reservedBps: 1 }],
    ...(driverId === 'codex' ? { reasoningEffort: 'medium', permissionMode: 'default' } : { permissionMode: 'default' }) };
  const accounts: Record<string, unknown> = { primary: profile, secondary: { ...profile, configDir: join(root, 'cfg-2') } };
  const localAgents = [{
    name: driverId, state: 'available' as const, version: '1.0.0', executable: profile.executable, configDir: profile.configDir,
    registration: { execution: host, driverId, authMode: 'subscription' as const, configRef: 'primary' },
  }, {
    name: driverId, state: 'available' as const, version: '1.0.0', executable: profile.executable, configDir: join(root, 'cfg-2'),
    registration: { execution: host, driverId, authMode: 'subscription' as const, configRef: 'secondary' },
  }];
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts, localAgents }));
  refreshExecutionConfig(root);

  let primaryRef = '', secondaryRef = '';
  writer.commit({ method: 'seed.account', protocolMajor: 1, commandId: 'reg-1', target: worldAddr, params: {} }, owner, tx => {
    const res = registerAccount(tx, { execution: host, driverId, authMode: 'subscription', configRef: 'primary' });
    tx.apply(res.changes);
    primaryRef = res.result.accountRef;
    return { commandId: 'reg-1', status: 'applied' as const, commitSequence: tx.commitSequence, result: {} };
  });
  writer.commit({ method: 'seed.account', protocolMajor: 1, commandId: 'reg-2', target: worldAddr, params: {} }, owner, tx => {
    const res = registerAccount(tx, { execution: host, driverId, authMode: 'subscription', configRef: 'secondary' });
    tx.apply(res.changes);
    secondaryRef = res.result.accountRef;
    return { commandId: 'reg-2', status: 'applied' as const, commitSequence: tx.commitSequence, result: {} };
  });

  const idle = new Map<string, IdleRound>();
  const noExternal = () => { throw Error('Unexpected service'); };
  const workers = assignmentHandlers({ settingsFor: noExternal, sessions: { revoke: noExternal }, artifacts: { registered: noExternal } });
  const closeWorker = workers['occupancy.close'];
  const resumeDispatch = workers['occupancy.resume'];
  const wait = waitHandlers({ readRows: () => [], canReadMailSource: () => false, now: () => 50 })['wakeups.wait'];
  const services: Parameters<typeof placementExecution>[3] & Pick<AccountCommandPorts, 'agentLogin'> = {
    closeWorker,
    canReadArtifact: () => true,
    agentLogin: (tx, agent, previous, loginRef) => selectLocalLogin(root, tx, agent, previous, loginRef),
    resolveTarget(_tx, target) {
      const p = target.account && explicitProfile(root, target.account, target.selection);
      if (!p) return;
      return {
        ...(target.workspace && { workspace: target.workspace }),
        accountRef: p.accountRef,
        accountConfigVersion: p.accountConfigVersion,
        driverId: target.account!.registration.driverId,
        driverVersion: p.driverVersion,
        model: p.model,
        execution: host,
        accountWindowIds: p.windows.map(w => w.windowId),
        ...(p.contextCapacity && { carry: { ...p.contextCapacity, configurationDigest: 'cfg-digest', toolDescriptions: '' } }),
      };
    },
  };
  const placement = placementExecution(db, writer, commit, services, async () => {});

  const selectAgent = async (role: RoleAddress, scope: typeof global | ReturnType<typeof business>, loginRef: string,
    extra: Record<string, unknown> = {}) => {
    const receipt = await placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: randomUUID(), method: 'occupancy.selectAgent', target: role, expectedVersion: 0,
      params: { agent: { execution: host, driverId }, loginRef, scope, occupancyGeneration: 0, ...extra },
    }, owner);
    expect(receipt).toMatchObject({ status: 'applied' });
  };

  const post = (role: RoleAddress, scope: typeof global, id: string, workspace = office) => {
    expect(execute(writer, { commandId: id, protocolMajor: 1, method: 'conversation.send', target: worldAddr,
      params: { ...scope, conversationId: 'owner/' + role.roleId, recipients: [role], messageId: id, body: id, workspace } }, owner, send).status).toBe('received');
  };

  function runRound(role: RoleAddress, vendorSessionId: string, vendorGeneration: number, settle = true) {
    const wake = prepareRound({ options, world: worldAddr, db, commit, idle, prepareWake: prepareMailWake }, role);
    if (!wake) return undefined;
    const link = { local: host, peer: host, engineLaunchId: options.launch, connectionGeneration: (wake.reuse?.generation ?? 0) + 1 };
    const dispatch = commit('test.dispatch', tx => prepareDispatch(tx, wake.intent, link, options.buildId))!;
    const { frame } = dispatch;
    const { round } = frame.permit.binding;
    const target = { round, vendorSessionId, vendorConnectionGeneration: vendorGeneration };
    writer.commit({ method: 'test.round', protocolMajor: 1, commandId: 'r-' + round.attemptId, target: worldAddr, params: {} }, owner, tx => {
      confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree: frame.tree,
        header: { ...dispatch.challenge.header, sender: dispatch.challenge.header.receiver, receiver: dispatch.challenge.header.sender },
        challenge: dispatch.challenge.challenge, bootId: 'boot', executableDigest: 'a'.repeat(64),
        fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 100 + vendorGeneration, parentPid: 99, processGroupId: 99, startedAtUnixMicros: 2 },
        proxy: { pid: 99, parentPid: 1, processGroupId: 99, startedAtUnixMicros: 1 } });
      consumeOpenPermit(tx, wake.budget, frame.permit);
      ingestInterventionReport(db, tx, wake.budget, link, frame.tree, { kind: 'driver.roundOpenedV2',
        header: { ...frame.header, requestId: 'open/' + round.attemptId }, target, openRequestId: frame.header.requestId,
        sourceRef: 'open/' + round.attemptId, workspaceIdentity: { workspace: frame.workspace, volumeId: 'v', fileId: 'f' },
        session: { tree: frame.tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
        runtime: { execution: host, driverId, platform: process.platform, authMode: 'subscription',
          accountRef: frame.permit.binding.accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion,
          actualDriverVersion: frame.permit.binding.driverVersion, configurationDigest: 'cfg' },
        actualModel: frame.permit.binding.model });
      put(tx, { domain: 'execution.hostSession', id: round.attemptId }, {
        vendorSessionId, vendorConnectionGeneration: vendorGeneration, round, tree: frame.tree,
        driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1',
      });
      const msgIds = 'inputs' in frame ? frame.inputs.flatMap(i => 'messageId' in i ? [i.messageId] : []) : [];
      if (msgIds.length) {
        ingestInterventionReport(db, tx, wake.budget, link, frame.tree, { kind: 'driver.consumed',
          header: { ...frame.header, requestId: 'echo/' + round.attemptId }, target,
          messageIds: msgIds as [string, ...string[]], vendorRequestId: 'in/' + round.attemptId, evidenceRef: 'echo/' + round.attemptId });
      }
      if (settle) {
        tx.apply(settleRound(tx, wake.budget, frame.permit.consumptionId, { header: frame.header, kind: 'driver.terminal',
          target, state: 'completed', sourceRef: 'fin/' + round.attemptId }));
        refreshWake(db, tx, role);
      }
      return { commandId: 'r-' + round.attemptId, status: 'applied' as const, commitSequence: tx.commitSequence, result: {} };
    });
    if (settle) {
      idle.set(role.roleId, { tree: frame.tree, generation: link.connectionGeneration, proxyHeader: dispatch.challenge.header,
        configuration: wake.configuration, systemPrompt: wake.systemPrompt, through: 0, cliSecret: 'sec', occupancyGeneration: round.occupancyGeneration });
    }
    return { wake, dispatch, round, target };
  }

  function finishRound(role: RoleAddress, active: NonNullable<ReturnType<typeof runRound>>) {
    writer.commit({ method: 'test.finish', protocolMajor: 1, commandId: 'fin-' + active.round.attemptId, target: worldAddr, params: {} }, owner, tx => {
      tx.apply(settleRound(tx, active.wake.budget, active.dispatch.frame.permit.consumptionId, {
        header: active.dispatch.frame.header, kind: 'driver.terminal', target: active.target,
        state: 'completed', sourceRef: 'fin/' + active.round.attemptId,
      }));
      refreshWake(db, tx, role);
      return { commandId: 'fin-' + active.round.attemptId, status: 'applied' as const, commitSequence: tx.commitSequence, result: {} };
    });
    idle.set(role.roleId, { tree: active.dispatch.frame.tree,
      generation: active.dispatch.frame.header.connectionGeneration,
      proxyHeader: active.dispatch.challenge.header,
      configuration: active.wake.configuration, systemPrompt: active.wake.systemPrompt, through: 0, cliSecret: 'sec',
      occupancyGeneration: active.round.occupancyGeneration });
  }

  return { root, worldAddr, db, writer, commit, handlers, placement: placement.handlers, placementWorker: placement, options, idle,
    primaryRef, secondaryRef, accounts, profile, localAgents, selectAgent, post, runRound, finishRound, resumeDispatch, wait };
}

it('keeps RAW sessionId, promptDigest, settingsVersion, and empty-world prompt unchanged across 3 rounds of org and relation creation', async () => {
  const e = engineEnv('claude');
  const raw: RoleAddress = { ...e.worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
  const rawScope = { scope: 'world' as const, worldId: e.worldAddr.worldId };
  await e.selectAgent(raw, rawScope, e.primaryRef, { model: 'model-v1' });

  // Round 1: empty world -> chat with RAW and apply company org (which includes relation back to RAW).
  e.post(raw, rawScope, 'raw-m1');
  const r1 = e.runRound(raw, 'claude-vs-raw', 1)!;
  expect(r1.wake.request.resume).toBeUndefined();
  expect(r1.wake.systemPrompt).toContain(BUILTIN_RAW_EMPTY_WORLD_PROMPT);
  const digest1 = e.commit('read.d1', tx => settingsFor(tx, raw, { scope: rawScope }));

  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'apply-org-1', method: 'organization.apply', target: e.worldAddr,
    params: { requestId: 'org-1', steps: companyLikeApplySteps({ includeRawLink: true }) },
  }, owner, e.handlers('organization.apply')).status).toBe('applied');

  // Round 2: org created + relation attached to RAW; RAW adds a business node + Leader relation, settings/promptDigest do not drift.
  const digest2 = e.commit('read.d2', tx => settingsFor(tx, raw, { scope: rawScope }));
  expect(digest2.promptDigest).toBe(digest1.promptDigest);
  expect(digest2.settingsVersion).toBe(digest1.settingsVersion);
  expect(digest2.prompt).toContain(BUILTIN_RAW_EMPTY_WORLD_PROMPT);
  expect(digest2.prompt).not.toContain('世界统筹协作衔接');

  e.post(raw, rawScope, 'raw-m2');
  const r2 = e.runRound(raw, 'claude-vs-raw', 1)!;
  expect(r2.round.sessionId).toBe(r1.round.sessionId);
  expect(r2.round.occupancyGeneration).toBe(r1.round.occupancyGeneration);
  expect(r2.wake.reuse).toBeDefined();

  // Round 2 adds another node + role + relation pointing to RAW, then simulate process exit/restart before Round 3.
  const ids = companyLikeIds(e.worldAddr.worldId, 'org-1');
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'add-biz-node', method: 'organization.create', target: e.worldAddr, expectedVersion: 0,
    params: { kind: 'node', id: 'biz-node-2', displayName: '新业务', orgId: ids.orgId, parentNodeId: ids.nodeId,
      carriesBudget: true, carriesCredentials: true, executionScope: { scope: 'node', worldId: e.worldAddr.worldId, scopeId: 'biz-node-2' },
      relations: [{ relationId: 'rel-to-raw-2', kind: 'reportsTo', to: { kind: 'role', id: BUILTIN_RAW_ROLE_ID }, responsibility: '不应拼进RAW提示词' }] },
  }, owner, e.handlers('organization.create')).status).toBe('applied');

  e.idle.clear(); // Simulate idle release / restart between Round 2 and Round 3.
  e.post(raw, rawScope, 'raw-m3');
  const r3 = e.runRound(raw, 'claude-vs-raw', 2)!;
  const digest3 = e.commit('read.d3', tx => settingsFor(tx, raw, { scope: rawScope }));
  expect(digest3.promptDigest).toBe(digest1.promptDigest);
  expect(digest3.prompt).not.toContain('不应拼进RAW提示词');
  expect(r3.round.sessionId).toBe(r1.round.sessionId);
  expect(r3.wake.request.resume).toMatchObject({ vendorSessionId: 'claude-vs-raw', generation: 2, sourceTree: r2.dispatch.frame.tree });
});

it('resumes the original vendor session with updated settings across prompt, soul, configuration, skills, rules, and non-RAW responsibility while keeping active inRound untouched', async () => {
  const e = engineEnv('codex');
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'apply-org-2', method: 'organization.apply', target: e.worldAddr,
    params: { requestId: 'org-2', steps: companyLikeApplySteps({ rules: '初始规则' }) },
  }, owner, e.handlers('organization.apply')).status).toBe('applied');
  const ids = companyLikeIds(e.worldAddr.worldId, 'org-2');
  const lead: RoleAddress = { ...e.worldAddr, roleId: ids.leadId };
  const nodeScope = { scope: 'node' as const, worldId: e.worldAddr.worldId, scopeId: ids.nodeId };

  await e.selectAgent(lead, nodeScope, e.primaryRef, { reasoningEffort: 'medium', permissionMode: 'default' });
  e.commit('seed.skill', tx => {
    tx.apply({ rows: [
      { ref: { domain: 'extensions.skillVersion', id: JSON.stringify(['skill-a', '1']) }, expectedVersion: 0,
        next: { version: 1, value: { packageId: 'skill-a', version: '1', name: '技能A', purpose: '第一版技能',
          installedPath: '/skills/a/1', digest: 'a'.repeat(64), source: office, roleIds: [] } } },
    ] });
  });

  e.post(lead, nodeScope, 'lead-r1');
  const r1 = e.runRound(lead, 'codex-thread-1', 1)!;
  const origSessionId = r1.round.sessionId;
  expect(r1.wake.request.resume).toBeUndefined();

  // Revise settings, node rules, and non-RAW responsibility via public commands after r1 completes.
  const activeVersion = e.db.prepare("SELECT version, value_json FROM current_rows WHERE domain='organization.role' AND id=?").get(lead.roleId)!;
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'rev-1', method: 'organization.reviseSettings', target: e.worldAddr, expectedVersion: Number(activeVersion.version),
    params: { subject: { kind: 'role', id: lead.roleId },
      settings: { prompt: '新版执行提示', soul: '新版人设', configurations: [{ name: 'deep', roleDescription: '深度模式说明' }], selectedConfiguration: 'deep',
        skills: [{ packageId: 'skill-a', version: '1' }] } },
  }, owner, e.handlers('organization.reviseSettings')).status).toBe('applied');

  const nodeVer = e.db.prepare("SELECT version FROM current_rows WHERE domain='organization.node' AND id=?").get(ids.nodeId)!;
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'rev-rules', method: 'organization.reviseSettings', target: e.worldAddr, expectedVersion: Number(nodeVer.version),
    params: { subject: { kind: 'node', id: ids.nodeId }, settings: { rules: '新版单元规则' } },
  }, owner, e.handlers('organization.reviseSettings')).status).toBe('applied');

  const roleVer2 = e.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(lead.roleId)!;
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'upd-resp', method: 'organization.update', target: e.worldAddr, expectedVersion: Number(roleVer2.version),
    params: { subject: { kind: 'role', id: lead.roleId }, changes: { responsibility: '新版Leader职责' } },
  }, owner, e.handlers('organization.update')).status).toBe('applied');

  // Round 2 restarts at boundary (previous idle tree returned for releaseTree) and resumes the original vendor session.
  const tree1 = r1.dispatch.frame.tree;
  e.post(lead, nodeScope, 'lead-r2');
  const r2 = e.runRound(lead, 'codex-thread-1', 2)!;
  expect(r2.round.sessionId).toBe(origSessionId);
  expect(r2.round.occupancyGeneration).toBe(1);
  expect(r2.wake.reuse).toBeUndefined();
  expect(r2.wake.previous).toMatchObject({ tree: tree1, occupancyGeneration: 1 });
  expect(r2.wake.request.resume).toEqual({ vendorSessionId: 'codex-thread-1', generation: 2, sourceTree: tree1 });
  for (const snippet of ['新版执行提示', '新版人设', '深度模式说明', '技能A（skill-a，1）', '新版单元规则', '新版Leader职责']) {
    expect(r2.wake.systemPrompt).toContain(snippet);
  }

  // Genuine inRound guard: keep r3 running (terminalSourceId = null), revise prompt + post new mail -> prepareRound must stay blocked and keep r3's settingsVersion.
  e.post(lead, nodeScope, 'lead-r3-active');
  const r3Active = e.runRound(lead, 'codex-thread-1', 3, false)!;
  expect(r3Active.round.sessionId).toBe(origSessionId);
  const curBeforeInRound = JSON.parse(String(e.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(lead.roleId)!.value_json));

  const leadVer3 = e.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(lead.roleId)!;
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'rev-during-inround', method: 'organization.reviseSettings', target: e.worldAddr, expectedVersion: Number(leadVer3.version),
    params: { subject: { kind: 'role', id: lead.roleId }, settings: { prompt: '活轮期间新提示词' } },
  }, owner, e.handlers('organization.reviseSettings')).status).toBe('applied');
  e.post(lead, nodeScope, 'lead-during-inround');
  expect(prepareRound({ options: e.options, world: e.worldAddr, db: e.db, commit: e.commit, idle: e.idle, prepareWake: prepareMailWake }, lead)).toBeUndefined();
  const curDuringInRound = JSON.parse(String(e.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(lead.roleId)!.value_json));
  expect(curDuringInRound.settingsVersion).toBe(curBeforeInRound.settingsVersion);

  // Settle r3 cleanly -> next wake applies revised prompt and resumes the same vendor session.
  e.finishRound(lead, r3Active);
  const r4 = e.runRound(lead, 'codex-thread-1', 4)!;
  expect(r4.round.sessionId).toBe(origSessionId);
  expect(r4.wake.request.resume).toEqual({ vendorSessionId: 'codex-thread-1', generation: 4, sourceTree: r3Active.dispatch.frame.tree });
  expect(r4.wake.systemPrompt).toContain('活轮期间新提示词');

  // Empty idle (engine restart) cold resume and summary handoff both expose resume.sourceTree as retiring previous tree.
  e.idle.clear();
  e.post(lead, nodeScope, 'lead-cold-restart');
  const r5 = e.runRound(lead, 'codex-thread-1', 5)!;
  expect(r5.wake.request.resume).toEqual({ vendorSessionId: 'codex-thread-1', generation: 5, sourceTree: r4.dispatch.frame.tree });
  expect(r5.wake.previous).toEqual({ tree: r4.dispatch.frame.tree, occupancyGeneration: 1 });

  e.idle.clear();
  const bVerLead = e.db.prepare("SELECT version FROM current_rows WHERE domain='occupancy.agentBinding' AND id=?").get(JSON.stringify([lead.roleId, 'node', ids.nodeId]))!;
  expect(await e.placement.get('occupancy.selectAgent')!({
    protocolMajor: 1, commandId: 'sum-cold', method: 'occupancy.selectAgent', target: lead, expectedVersion: Number(bVerLead.version),
    params: { agent: { execution: host, driverId: 'codex' }, loginRef: e.secondaryRef, scope: nodeScope,
      occupancyGeneration: 1, carryContext: false },
  }, owner)).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
  const sumWake = prepareRound({ options: e.options, world: e.worldAddr, db: e.db, commit: e.commit, idle: e.idle, prepareWake: prepareMailWake }, lead)!;
  expect(sumWake.request.resume).toEqual({ vendorSessionId: 'codex-thread-1', generation: 6, sourceTree: r5.dispatch.frame.tree });
  expect(sumWake.previous).toEqual({ tree: r5.dispatch.frame.tree, occupancyGeneration: 1 });
});

it('keeps sessionId across remote settings changes in preparePeerInput', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const remoteExec = { deviceId: 'peer-dev', instanceId: 'peer-inst' };
  const remoteRole: RoleAddress = { ...world, roleId: 'remote-editor' };
  const nodeScope = business('a');
  const peerWorkspace = { ownerDeviceId: remoteExec.deviceId, rootId: 'builds', relativePath: '.' };
  let origSessionId = '';
  f.write(tx => {
    put(tx, { domain: 'organization.role', id: remoteRole.roleId }, {
      address: remoteRole, ...nodeScope,
      organization: { archived: false, settingsVersion: 1, settings: { prompt: 'remote v1' },
        values: { executionScope: nodeScope, displayName: 'Remote', relations: [] } },
    });
    const subject = { peer: { address: remoteExec, fingerprint: 'a'.repeat(64), mode: 'executor' as const,
      allowedWorlds: [world] }, connectionGeneration: 1 };
    put(tx, trustRef(remoteExec), { ...subject, paired: true, decisionId: 'pair' });
    const reg = registerAccount(tx, { execution: remoteExec, driverId: 'codex', authMode: 'subscription', configRef: 'remote' });
    tx.apply(reg.changes);
    tx.apply(accountBindingChange({ role: remoteRole, scope: nodeScope, version: 1, occupancyGeneration: 0,
      selection: { accountRef: reg.result.accountRef, driverId: 'codex', model: 'm1' } }));
    const link = {
      execution: remoteExec, accountRef: reg.result.accountRef, world, subject, trustVersion: 1,
      engineLaunchId: 'e1', connectionGeneration: 1, commandVersions: { 'execution.openRound': 1 },
      driverVersion: 'drv-1', estimate: { estimatedMicros: 10, windows: [] },
    } as never;
    const p1 = preparePeerInput(f.db, tx, remoteRole, link, {
      role: remoteRole, sessionId: 'seed', occupancyGeneration: 1, ...nodeScope, execution: remoteExec,
      accountRef: reg.result.accountRef, accountConfigVersion: String(reg.result.version), accountWindowIds: [],
      model: 'm1', driverVersion: 'drv-1', relationVersion: 1, settingsVersion: '1', grantVersion: 0, ruleVersion: 0,
    } as never, { scope: nodeScope, workspace: peerWorkspace })!;
    origSessionId = p1.round.sessionId;
    put(tx, { domain: 'organization.role', id: remoteRole.roleId }, {
      address: remoteRole, ...nodeScope,
      organization: { archived: false, settingsVersion: 2, settings: { prompt: 'remote v2' },
        values: { executionScope: nodeScope, displayName: 'Remote', relations: [] } },
    });
    const cur = tx.readRow({ domain: 'occupancy.current', id: remoteRole.roleId })!.value;
    const p2 = preparePeerInput(f.db, tx, remoteRole, link, cur as never, { scope: nodeScope, workspace: peerWorkspace })!;
    expect(p2.round.sessionId).toBe(origSessionId);
    expect(p2.input.prompt).toContain('remote v2');
  });
});

it('reports every server a role on another computer chose as not connected there', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const remoteExec = { deviceId: 'peer-dev', instanceId: 'peer-inst' };
  const remoteRole: RoleAddress = { ...world, roleId: 'remote-editor' };
  const nodeScope = business('a');
  const status = f.write(tx => {
    tx.apply({ rows: setServerRows(tx, { name: 'files', transport: 'stdio', command: 'files-mcp' }) });
    put(tx, { domain: 'organization.role', id: remoteRole.roleId }, {
      address: remoteRole, ...nodeScope,
      organization: { archived: false, settingsVersion: 1, settings: { mcpServers: ['files'] },
        values: { executionScope: nodeScope, displayName: 'Remote', relations: [] } },
    });
    const subject = { peer: { address: remoteExec, fingerprint: 'a'.repeat(64), mode: 'executor' as const,
      allowedWorlds: [world] }, connectionGeneration: 1 };
    put(tx, trustRef(remoteExec), { ...subject, paired: true, decisionId: 'pair' });
    const reg = registerAccount(tx, { execution: remoteExec, driverId: 'codex', authMode: 'subscription', configRef: 'remote' });
    tx.apply(reg.changes);
    tx.apply(accountBindingChange({ role: remoteRole, scope: nodeScope, version: 1, occupancyGeneration: 0,
      selection: { accountRef: reg.result.accountRef, driverId: 'codex', model: 'm1' } }));
    const link = {
      execution: remoteExec, accountRef: reg.result.accountRef, world, subject, trustVersion: 1,
      engineLaunchId: 'e1', connectionGeneration: 1, commandVersions: { 'execution.openRound': 1 },
      driverVersion: 'drv-1', estimate: { estimatedMicros: 10, windows: [] },
    } as never;
    expect(preparePeerInput(f.db, tx, remoteRole, link, {
      role: remoteRole, sessionId: 'seed', occupancyGeneration: 1, ...nodeScope, execution: remoteExec,
      accountRef: reg.result.accountRef, accountConfigVersion: String(reg.result.version), accountWindowIds: [],
      model: 'm1', driverVersion: 'drv-1', relationVersion: 1, settingsVersion: '1', grantVersion: 0, ruleVersion: 0,
    } as never, { scope: nodeScope, workspace: { ownerDeviceId: remoteExec.deviceId, rootId: 'builds', relativePath: '.' } })).toBeDefined();
    return roleToolServerStatus(tx, remoteRole.roleId, ['files']);
  });
  expect(status).toEqual({ roleId: remoteRole.roleId, chosen: ['files'], connected: [], skipped: [{ name: 'files', reason: 'executor' }] });
});

it('keeps sessionId across workspace, accountConfigVersion, and driverVersion changes, and opens a new session on execution change or placement handoff (clear/carry/summary)', async () => {
  const e = engineEnv('claude');
  const raw: RoleAddress = { ...e.worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
  const rawScope = { scope: 'world' as const, worldId: e.worldAddr.worldId };
  await e.selectAgent(raw, rawScope, e.primaryRef, { model: 'model-v1' });

  e.post(raw, rawScope, 'm1', office);
  const r1 = e.runRound(raw, 'claude-vs-1', 1)!;
  const s1 = r1.round.sessionId;

  // 1. Changing workspace (cwd) preserves sessionId and resumes vendor session with new cwd.
  const worldVer = e.db.prepare("SELECT version FROM current_rows WHERE domain='organization.world' AND id=?").get(e.worldAddr.worldId)!;
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'upd-office', method: 'organization.update', target: e.worldAddr, expectedVersion: Number(worldVer.version),
    params: { subject: { kind: 'world', id: e.worldAddr.worldId }, changes: { office: repo } },
  }, owner, e.handlers('organization.update')).status).toBe('applied');
  e.post(raw, rawScope, 'm2', repo);
  const r2 = e.runRound(raw, 'claude-vs-1', 2)!;
  expect(r2.round.sessionId).toBe(s1);
  expect(r2.wake.request.resume).toMatchObject({ vendorSessionId: 'claude-vs-1', generation: 2 });
  expect(r2.wake.previous).toMatchObject({ tree: r1.dispatch.frame.tree, occupancyGeneration: 1 });

  // 2. Bumping accountConfigVersion keeps sessionId and resumes previous vendor session.
  e.commit('bump.acct', tx => {
    const registration = { execution: host, driverId: 'claude', authMode: 'subscription' as const, configRef: 'primary' };
    const reg = registerAccount(tx, { ...registration, identityEvidenceRef: 'verified/acct-v2' },
      { sourceRef: 'verified/acct-v2', registration, subjectId: 'claude-subject-1' });
    tx.apply(reg.changes);
  });
  e.post(raw, rawScope, 'm3', repo);
  const r3 = e.runRound(raw, 'claude-vs-1', 3)!;
  expect(r3.round.sessionId).toBe(s1);
  expect(r3.wake.request.resume).toMatchObject({ vendorSessionId: 'claude-vs-1', generation: 3 });

  // 3. Changing driverVersion preserves sessionId; changing execution opens a new session with sessionReason='executionChanged'.
  const latestOcc = JSON.parse(String(e.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(raw.roleId)!.value_json)) as {
    sessionId: string; accountRef: string; accountConfigVersion: string; accountWindowIds: string[]; model: string; driverVersion: string;
  };
  const switchedDriver = e.commit('drv.change', tx => prepareRoleSession(e.db, tx, raw, settingsFor(tx, raw, { scope: rawScope }), {
    execution: host, accountRef: latestOcc.accountRef, accountConfigVersion: latestOcc.accountConfigVersion,
    accountWindowIds: latestOcc.accountWindowIds, model: latestOcc.model, driverVersion: 'drv-v2', grantVersion: 0, ruleVersion: 0,
  }, { hotReload: true }))!;
  expect(switchedDriver.sessionId).toBe(latestOcc.sessionId);
  expect(switchedDriver.retiredSessionId).toBeUndefined();

  const remoteHost = { deviceId: 'peer-dev', instanceId: 'peer-inst' };
  const switchedExec = e.commit('exec.change', tx => prepareRoleSession(e.db, tx, raw, settingsFor(tx, raw, { scope: rawScope }), {
    execution: remoteHost, accountRef: latestOcc.accountRef, accountConfigVersion: latestOcc.accountConfigVersion,
    accountWindowIds: latestOcc.accountWindowIds, model: latestOcc.model, driverVersion: latestOcc.driverVersion, grantVersion: 0, ruleVersion: 0,
  }, { hotReload: true }))!;
  expect(switchedExec.sessionId).not.toBe(switchedDriver.sessionId);
  expect(switchedExec.retiredSessionId).toBe(switchedDriver.sessionId);
  const execOcc = JSON.parse(String(e.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(raw.roleId)!.value_json)) as {
    sessionReason?: string;
  };
  expect(execOcc.sessionReason).toBe('executionChanged');

  // 4. Switching accountRef via occupancy.selectAgent handoff (carryContext true / false) and resetting via occupancy.reset open new occupancyGeneration & sessionId.
  for (const step of ['reset', 'carry', 'summary'] as const) {
    const cur = e.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(raw.roleId)!;
    const occ = JSON.parse(String(cur.value_json)) as { occupancyGeneration: number; sessionId: string };
    const bVer = e.db.prepare("SELECT version FROM current_rows WHERE domain='occupancy.agentBinding' AND id=?").get(JSON.stringify([raw.roleId, 'world', null]))!;
    const accountRef = step === 'carry' ? e.primaryRef : e.secondaryRef;
    const receipt = step === 'reset'
      ? await e.placement.get('occupancy.reset')!({
          protocolMajor: 1, commandId: 'handoff-' + step, method: 'occupancy.reset', target: raw,
          params: { occupancyGeneration: occ.occupancyGeneration },
        }, owner)
      : await e.placement.get('occupancy.selectAgent')!({
          protocolMajor: 1, commandId: 'handoff-' + step, method: 'occupancy.selectAgent', target: raw, expectedVersion: Number(bVer.version),
          params: { agent: { execution: host, driverId: 'claude' }, loginRef: accountRef, scope: rawScope,
            occupancyGeneration: occ.occupancyGeneration, carryContext: step === 'carry' },
        }, owner);
    if (step === 'summary') {
      // summary handoff prepares in the old session with resume when idle is empty, then transitions on completion.
      e.idle.clear();
      const sumWake = prepareRound({ options: e.options, world: e.worldAddr, db: e.db, commit: e.commit, idle: e.idle, prepareWake: prepareMailWake }, raw)!;
      expect(sumWake.request.round.sessionId).toBe(occ.sessionId);
      expect(sumWake.request.resume).toBeDefined();
      expect(receipt).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
      continue;
    }
    if (receipt.status === 'received') {
      expect(receipt).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
      await e.placementWorker.resume(String((receipt as { actionId: string }).actionId));
    } else {
      expect(receipt).toMatchObject({ status: 'applied', result: { state: 'active' } });
    }
    const nextCur = e.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(raw.roleId)!;
    const nextOcc = JSON.parse(String(nextCur.value_json)) as { occupancyGeneration: number; sessionId: string };
    expect(nextOcc.occupancyGeneration).toBe(occ.occupancyGeneration + 1);
    expect(nextOcc.sessionId).not.toBe(occ.sessionId);
    e.post(raw, rawScope, 'after-' + step, repo);
    const nextRound = e.runRound(raw, 'claude-vs-' + step, 1)!;
    expect(nextRound.round.sessionId).toBe(nextOcc.sessionId);
    expect(nextRound.wake.request.resume).toBeUndefined();
  }
});

it('records local Resume refused (sessionMissing), returns mail to queue without retrying or opening a blank session, and settles summary handoffs cleanly', async () => {
  const e = engineEnv('claude');
  const raw: RoleAddress = { ...e.worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
  const rawScope = { scope: 'world' as const, worldId: e.worldAddr.worldId };
  await e.selectAgent(raw, rawScope, e.primaryRef, { model: 'model-v1' });

  e.post(raw, rawScope, 'm1');
  const r1 = e.runRound(raw, 'missing-vs-1', 1)!;

  // Trigger a settings change -> Round 2 tries to resume 'missing-vs-1' -> vendor refuses missingSession locally.
  const roleVer = e.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(raw.roleId)!;
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'rev-raw', method: 'organization.reviseSettings', target: e.worldAddr, expectedVersion: Number(roleVer.version),
    params: { subject: { kind: 'role', id: raw.roleId }, settings: { prompt: 'new prompt' } },
  }, owner, e.handlers('organization.reviseSettings')).status).toBe('applied');

  e.post(raw, rawScope, 'm2-needs-resume');
  const wake2 = prepareRound({ options: e.options, world: e.worldAddr, db: e.db, commit: e.commit, idle: e.idle, prepareWake: prepareMailWake }, raw)!;
  expect(wake2.request.resume).toMatchObject({ vendorSessionId: 'missing-vs-1', generation: 2 });
  const link = { local: host, peer: host, engineLaunchId: e.options.launch, connectionGeneration: 1 };
  const d2 = e.commit('dispatch.2', tx => prepareDispatch(tx, wake2.intent, link, e.options.buildId))!;

  await expect(dispatchWake(d2, {
    async open() { throw new UnconfirmedOpenError('Resume refused: missingSession', true); },
    async unconfirmed(send) { e.commit('local.refusal', tx => markUnconfirmed(tx, send)); },
  })).rejects.toThrow('Resume refused: missingSession');

  // Verify refusal recorded, attempt & budget released, mail queued again, owner-inbox item opened, and NO unsent retry reminder.
  const ref = resumeRefusedRef(r1.round, 'missing-vs-1');
  const refusedRow = e.commit('read.ref', tx => ({
    refused: tx.readRow(ref)?.value,
    attempt: tx.readRow({ domain: 'occupancy.attempt', id: wake2.intent.round.attemptId })?.value,
    reservation: tx.readRow({ domain: 'budget.reservation', id: wake2.intent.intentId })?.value,
    delivery: tx.readRow({ domain: 'conversations.delivery', id: JSON.stringify(['m2-needs-resume', raw.roleId]) })?.value,
    items: e.db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item'").all().map(r => JSON.parse(String(r.value_json))),
  }));
  expect(refusedRow.refused).toMatchObject({ generation: 2, error: { code: 'NOT_FOUND', location: 'execution.resume.sessionMissing' } });
  expect(refusedRow.attempt).toMatchObject({ state: 'released' });
  expect(refusedRow.reservation).toMatchObject({ state: 'released' });
  expect(refusedRow.delivery).toMatchObject({ status: 'pending' });
  const invalidReports = refusedRow.items.filter(i => i.kind === 'execution.invalidReport');
  expect(invalidReports).toEqual([expect.objectContaining({ kind: 'execution.invalidReport', status: 'open' })]);
  expect(invalidReports[0].body).toContain('执行机上的厂商找不到原会话');

  // Subsequent wake must remain blocked rather than opening a blank session or retrying endlessly.
  expect(prepareRound({ options: e.options, world: e.worldAddr, db: e.db, commit: e.commit, idle: e.idle, prepareWake: prepareMailWake }, raw)).toBeUndefined();

  // Resuming dispatch via occupancy.resume allows a retry; if summary handoff hits refusal, summary settles as sessionUnavailable.
  const bVer = e.db.prepare("SELECT version FROM current_rows WHERE domain='occupancy.agentBinding' AND id=?").get(JSON.stringify([raw.roleId, 'world', null]))!;
  expect(await e.placement.get('occupancy.selectAgent')!({
    protocolMajor: 1, commandId: 'sum-refused', method: 'occupancy.selectAgent', target: raw, expectedVersion: Number(bVer.version),
    params: { agent: { execution: host, driverId: 'claude' }, loginRef: e.secondaryRef, scope: rawScope,
      occupancyGeneration: 1, carryContext: false },
  }, owner)).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
  expect(prepareRound({ options: e.options, world: e.worldAddr, db: e.db, commit: e.commit, idle: new Map(), prepareWake: prepareMailWake }, raw)).toBeUndefined();
  expect(JSON.parse(String(e.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.summary' AND id=?").get(raw.roleId)!.value_json)))
    .toMatchObject({ outcome: { reason: 'sessionUnavailable' } });
});

it('clears resolved execution.resumeRefused and avoids deadlock when a recovered round releases its tree via wakeups.wait', async () => {
  const e = engineEnv('claude');
  const raw: RoleAddress = { ...e.worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
  const rawScope = { scope: 'world' as const, worldId: e.worldAddr.worldId };
  await e.selectAgent(raw, rawScope, e.primaryRef, { model: 'model-v1' });

  e.post(raw, rawScope, 'w-r1');
  const r1 = e.runRound(raw, 'vs-recover', 1)!;

  // Trigger missingSession on gen 2 -> records execution.resumeRefused { generation: 2, dispatchVersion: 0 }.
  const roleVer = e.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(raw.roleId)!;
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'rev-wait', method: 'organization.reviseSettings', target: e.worldAddr, expectedVersion: Number(roleVer.version),
    params: { subject: { kind: 'role', id: raw.roleId }, settings: { prompt: 'wait恢复测试' } },
  }, owner, e.handlers('organization.reviseSettings')).status).toBe('applied');
  e.post(raw, rawScope, 'w-r2-refused');
  const wakeRefused = prepareRound({ options: e.options, world: e.worldAddr, db: e.db, commit: e.commit, idle: e.idle, prepareWake: prepareMailWake }, raw)!;
  const link = { local: host, peer: host, engineLaunchId: e.options.launch, connectionGeneration: 1 };
  const dRefused = e.commit('dispatch.ref', tx => prepareDispatch(tx, wakeRefused.intent, link, e.options.buildId))!;
  await expect(dispatchWake(dRefused, {
    async open() { throw new UnconfirmedOpenError('Resume refused: missingSession', true); },
    async unconfirmed(send) { e.commit('refusal', tx => markUnconfirmed(tx, send)); },
  })).rejects.toThrow('Resume refused: missingSession');

  // Resume dispatch -> gen 2 runs -> registers wakeups.wait -> settles -> releases tree at wait boundary!
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'resume-disp', method: 'occupancy.resume', target: raw, expectedVersion: 0, params: {},
  }, owner, e.resumeDispatch).status).toBe('applied');
  const r2 = e.runRound(raw, 'vs-recover', 2, false)!;
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'reg-wait', method: 'wakeups.wait', target: raw,
    params: { waitId: 'wait-rel', scope: rawScope, condition: { kind: 'deadline', atMs: 110 } },
  }, { ...owner, principal: 'role', subjectId: raw.roleId, sourceGeneration: r2.round.occupancyGeneration }, e.wait).status).toBe('applied');
  e.finishRound(raw, r2);
  await releaseWaitRounds(e.db, e.commit, {
    active: () => true,
    release: async (target, session) => ({
      disposition: 'released', sourceRef: 'wait/released',
      resume: { vendorSessionId: target.vendorSessionId, generation: target.vendorConnectionGeneration + 1, sourceTree: session.tree },
    }),
    forget() {},
  });

  // Next mail enters releasedResume branch (last = undefined); prepareLocalInput must see verified gen-2 round, clear resumeRefused, and admit gen 3!
  e.idle.clear();
  e.post(raw, rawScope, 'w-r3-after-wait');
  const wake3 = prepareRound({ options: e.options, world: e.worldAddr, db: e.db, commit: e.commit, idle: e.idle, prepareWake: prepareMailWake }, raw);
  expect(wake3).toBeDefined();
  expect(wake3!.request.resume).toMatchObject({ vendorSessionId: 'vs-recover', generation: 3, sourceTree: r2.dispatch.frame.tree });
  const staleRefusal = e.commit('check.ref', tx => tx.readRow(resumeRefusedRef(r1.round, 'vs-recover'))?.value);
  expect(staleRefusal).toBeUndefined();
});

it('resumes the original vendor session when role prompt changes during a retained resident-child wait', async () => {
  const e = engineEnv('claude');
  const raw: RoleAddress = { ...e.worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
  const rawScope = { scope: 'world' as const, worldId: e.worldAddr.worldId };
  await e.selectAgent(raw, rawScope, e.primaryRef, { model: 'model-v1' });

  e.post(raw, rawScope, 'res-wait-1');
  const r1 = e.runRound(raw, 'vs-resident', 1, false)!;
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'reg-resident-wait', method: 'wakeups.wait', target: raw,
    params: { waitId: 'wait-res', scope: rawScope, condition: { kind: 'deadline', atMs: 110 } },
  }, { ...owner, principal: 'role', subjectId: raw.roleId, sourceGeneration: r1.round.occupancyGeneration }, e.wait).status).toBe('applied');
  e.finishRound(raw, r1);

  let forgot = false;
  await releaseWaitRounds(e.db, e.commit, {
    active: () => true,
    release: async () => ({ disposition: 'retained', sourceRef: 'wait/resident', forgetTree: false }),
    forget() { forgot = true; },
  });
  expect(forgot).toBe(false);
  expect(e.idle.get(raw.roleId)).toBeDefined();

  const roleVer = e.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(raw.roleId)!;
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'rev-res-wait', method: 'organization.reviseSettings', target: e.worldAddr, expectedVersion: Number(roleVer.version),
    params: { subject: { kind: 'role', id: raw.roleId }, settings: { prompt: '等待期间改提示词' } },
  }, owner, e.handlers('organization.reviseSettings')).status).toBe('applied');

  e.post(raw, rawScope, 'res-wait-2');
  const wake2 = prepareRound({ options: e.options, world: e.worldAddr, db: e.db, commit: e.commit, idle: e.idle, prepareWake: prepareMailWake }, raw);
  expect(wake2).toBeDefined();
  expect(wake2!.reuse).toBeUndefined();
  expect(wake2!.request.resume).toMatchObject({
    vendorSessionId: 'vs-resident',
    generation: 2,
    sourceTree: r1.dispatch.frame.tree,
  });
});

it('connects the MCP servers the role chose from its next launch, and starts a new process when the choice changes', async () => {
  const e = engineEnv('claude');
  const raw: RoleAddress = { ...e.worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
  const rawScope = { scope: 'world' as const, worldId: e.worldAddr.worldId };
  await e.selectAgent(raw, rawScope, e.primaryRef, { model: 'model-v1' });
  const servers: ToolServer[] = [
    { name: 'files', transport: 'stdio', command: 'files-mcp', args: ['--root', '.'] },
    { name: 'notes', transport: 'http', url: 'http://127.0.0.1:9/mcp' },
    // RAW works for the whole world, and the world carries no credentials: a server that needs one is left out.
    { name: 'github', transport: 'stdio', command: 'gh-mcp', env: [{ name: 'TOKEN', credentialRef: 'github' }] }];
  e.commit('mcp.register', tx => tx.apply({ rows: servers.flatMap(server => setServerRows(tx, server)) }));
  const choose = (mcpServers: string[]) => {
    const { version } = e.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(raw.roleId)!;
    expect(execute(e.writer, { protocolMajor: 1, commandId: randomUUID(), method: 'organization.reviseSettings', target: e.worldAddr,
      expectedVersion: Number(version), params: { subject: { kind: 'role', id: raw.roleId }, settings: { mcpServers } },
    }, owner, e.handlers('organization.reviseSettings')).status).toBe('applied');
  };
  const status = () => e.commit('read.mcp', tx => roleToolServerStatus(tx, raw.roleId, []));
  choose(['files', 'github']);

  e.post(raw, rawScope, 'm1', office);
  const r1 = e.runRound(raw, 'claude-vs-1', 1)!;
  expect(r1.wake.toolServers).toEqual([{ name: 'files', transport: 'stdio', command: 'files-mcp', args: ['--root', '.'], env: [] }]);
  expect(r1.wake.request.credentialRefs).toEqual([]);
  expect(status()).toMatchObject({ connected: ['files'], skipped: [{ name: 'github', reason: 'noCredentials', credentialRef: 'github' }] });

  // An unchanged choice keeps the running process.
  e.post(raw, rawScope, 'm2', office);
  const r2 = e.runRound(raw, 'claude-vs-1', 1)!;
  expect(r2.wake.reuse).toBeDefined();
  // A changed choice takes effect with the next launch, in the same session.
  choose(['files', 'notes']);
  e.post(raw, rawScope, 'm3', office);
  const r3 = e.runRound(raw, 'claude-vs-1', 2)!;
  expect(r3.wake.reuse).toBeUndefined();
  expect(r3.round.sessionId).toBe(r1.round.sessionId);
  expect(r3.wake.toolServers?.map(server => server.name)).toEqual(['files', 'notes']);
  expect(status()).toMatchObject({ connected: ['files', 'notes'], skipped: [] });
  // A changed server, with the choice as it was, also starts a new process.
  e.commit('mcp.change', tx => tx.apply({ rows: setServerRows(tx, { ...servers[0]!, args: ['--root', 'docs'] } as ToolServer) }));
  e.post(raw, rawScope, 'm4', office);
  const r4 = e.runRound(raw, 'claude-vs-1', 3)!;
  expect(r4.wake.reuse).toBeUndefined();
  expect(r4.wake.toolServers?.[0]).toMatchObject({ args: ['--root', 'docs'] });
  // The driver host gets the servers and Skills with the launch settings; with none the fields stay out.
  const skills = [{ name: 's', packageId: 'p', installedPath: '/p' }];
  expect(hostConfig(r3.wake.config, 'v', 'prompt', { skills, toolServers: r3.wake.toolServers })).toMatchObject({ skills, toolServers: r3.wake.toolServers });
  expect(hostConfig(r3.wake.config, 'v', 'prompt', { skills: [], toolServers: [] })).not.toHaveProperty('toolServers');
  expect(hostConfig(r3.wake.config, 'v', 'prompt')).not.toHaveProperty('skills');
});
