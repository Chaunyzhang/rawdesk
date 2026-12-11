import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { settleRound } from '@rawdesk/command-runtime/admit-round';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import type { RowRef, TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { limitTargetId, setLimit } from '@rawdesk/budget/limits';
import { checkRemoteOpenRound, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import type { LedgerScope } from '@rawdesk/contracts/round';
import type { RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { grantRef } from '@rawdesk/privacy/grant';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { drivePeerRound, prepareRound } from '../../src/execution/prepare-round.js';
import { confirmTree, consumeOpenPermit, prepareDispatch, resumeRefusedRef } from '../../src/execution/dispatch.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import type { PeerExecutionPort, PeerLink } from '../../src/execution/peer-placement.js';
import { seatChange } from '../../src/execution/peer-placement.js';
import { preparePeerInput, type IdleRound } from '../../src/execution/round-preparation.js';
import { pendingOccurrenceSelection, prepareMailWake, put, refreshWake } from '../../src/execution/wake.js';
import { registerPeerSession } from '../../src/mcp/peer-rpc.js';
import { mailHandlers } from '../../src/server.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { borrowDiskWorldDb, drainDbPools } from '../support/db-pool.js';

afterAll(() => { drainDbPools(); });

const setBudget = (tx: Parameters<typeof setLimit>[0], scope: LedgerScope, limit: number) =>
  setLimit(tx, { scope, limit }, {
    operation: 'budget.setLimit',
    targetId: limitTargetId(scope),
    targetVersion: 0,
    controlId: 'owner',
    decidedAtMs: 1,
    commandId: 'limit-' + scope.scopeId,
    decisionId: 'dec-' + scope.scopeId,
    challengeId: 'ch-' + scope.scopeId,
    operationDigest: 'a'.repeat(64),
  });

const host = { deviceId: 'mac', instanceId: 'instance' };
const peerHost = { deviceId: 'linux', instanceId: 'remote-1' };
const owner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const office = { ownerDeviceId: 'mac', rootId: 'office', relativePath: '.' };
const repo = { ownerDeviceId: 'mac', rootId: 'repo', relativePath: '.' };
const remoteOffice = { ownerDeviceId: 'linux', rootId: 'remote-office', relativePath: '.' };

function setupEnv() {
  const create = { protocolMajor: 1 as const, commandId: 'create', method: 'organization.create' as const, target: host, params: { workspace: office } };
  const worldAddr: WorldAddress = worldAddressFor(create, owner);
  const { root: dir, db, release } = borrowDiskWorldDb('in-session-controls:' + worldAddr.worldId, worldAddr, 'world.sqlite', [], false);
  const officeDir = join(dir, 'office');
  const repoDir = join(dir, 'repo');
  mkdirSync(officeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  const options = { instance: host, launch: 'launch-in-session', buildId: 'build-1', endpoint: { instanceId: host.instanceId, instanceRoot: dir } } as Start;
  onTestFinished(() => release());

  const claudeModels = [
    { model: 'claude-sonnet-x', aliases: ['sonnet'], efforts: ['low', 'medium', 'high'], isDefault: true },
    { model: 'claude-opus-x', aliases: ['opus'], efforts: ['low', 'medium', 'high'] },
  ];
  const codexModels = [
    { model: 'codex-base', efforts: ['low', 'medium', 'high'], isDefault: true },
    { model: 'codex-pro', efforts: ['low', 'medium', 'high'] },
  ];
  const cfgClaude = join(dir, 'cfg-claude');
  const cfgCodex = join(dir, 'cfg-codex');
  mkdirSync(cfgClaude, { recursive: true });
  mkdirSync(cfgCodex, { recursive: true });
  const executionConfig = {
    accounts: {
      primary: {
        driverId: 'claude', authMode: 'subscription', executable: 'claude', configDir: cfgClaude,
        driverVersion: '0.3.316', model: 'claude-sonnet-x', currency: 'USD', estimatedMicros: 30,
        estimateSource: 'test', windows: [{ windowId: 'w', reservedBps: 100 }],
      },
      alt: {
        driverId: 'claude', authMode: 'subscription', executable: 'claude', configDir: cfgClaude,
        driverVersion: '0.3.316', model: 'claude-opus-x', currency: 'USD', estimatedMicros: 30,
        estimateSource: 'test', windows: [{ windowId: 'w', reservedBps: 100 }],
      },
      codexCfg: {
        driverId: 'codex', authMode: 'subscription', executable: 'codex', configDir: cfgCodex,
        driverVersion: '0.5.0', model: 'codex-base', currency: 'USD', estimatedMicros: 30,
        estimateSource: 'test', windows: [{ windowId: 'w', reservedBps: 100 }],
      },
    },
  };
  return { dir, officeDir, repoDir, create, worldAddr, options, db, claudeModels, codexModels, executionConfig };
}

function buildFixture() {
  const base = setupEnv();
  const { dir, officeDir, repoDir, create, worldAddr, options, db, claudeModels, codexModels, executionConfig } = base;
  writeFileSync(join(dir, 'workspace-roots.json'), JSON.stringify([
    { ...office, localPath: officeDir },
    { ...repo, localPath: repoDir },
  ]));
  writeFileSync(join(dir, 'execution.json'), JSON.stringify(executionConfig));
  writeFileSync(join(dir, 'agent-models.json'), JSON.stringify({
    entries: {
      primary: { driverId: 'claude', table: { state: 'listed', observedAtMs: 1, sourceRef: 'claude/1', models: claudeModels } },
      codexCfg: { driverId: 'codex', table: { state: 'listed', observedAtMs: 1, sourceRef: 'codex/1', models: codexModels } },
    },
  }));
  refreshExecutionConfig(dir);

  const writer = worldTransactions(db, worldAddr, checkSessionWrite);
  const orgHandlers = organizationHandlers();
  expect(execute(writer, create, owner, orgHandlers['organization.create']).status).toBe('applied');
  const send = mailHandlers(worldAddr, dir)('conversation.send');
  const idle = new Map<string, IdleRound>();

  const commit = <T>(method: string, fn: (tx: Parameters<Parameters<typeof writer.commit>[2]>[0]) => T): T => {
    let out!: T;
    writer.commit({ method, protocolMajor: 1, commandId: randomUUID(), target: worldAddr, params: {} }, owner, tx => {
      out = fn(tx);
      return { commandId: randomUUID(), status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    return out;
  };

  let primaryRef!: string;
  let altRef!: string;
  let codexRef!: string;
  let remoteRef!: string;
  const peerSubject = {
    peer: { address: peerHost, fingerprint: 'a'.repeat(64), mode: 'executor' as const, allowedWorlds: [worldAddr] },
    connectionGeneration: 1,
  };
  commit('reg', tx => {
    const a = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'primary' });
    const b = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'alt' });
    const c = registerAccount(tx, { execution: host, driverId: 'codex', authMode: 'subscription', configRef: 'codexCfg' });
    const r = registerAccount(tx, { execution: peerHost, driverId: 'codex', authMode: 'subscription', configRef: 'codex-remote' });
    tx.apply(a.changes);
    tx.apply(b.changes);
    tx.apply(c.changes);
    tx.apply(r.changes);
    put(tx, trustRef(peerHost), { ...peerSubject, paired: true, decisionId: 'pair-peer' });
    primaryRef = a.result.accountRef;
    altRef = b.result.accountRef;
    codexRef = c.result.accountRef;
    remoteRef = r.result.accountRef;
  });

  const services: Parameters<typeof placementExecution>[3] & Pick<AccountCommandPorts, 'agentLogin' | 'modelFacts' | 'resolvedModel'> = {
    agentLogin: (_tx, agent, _prev, loginRef) => {
      if (agent.execution.instanceId === peerHost.instanceId) {
        return { registration: { execution: peerHost, driverId: 'codex', authMode: 'subscription', configRef: 'codex-remote' }, accountRef: remoteRef };
      }
      if (agent.driverId === 'codex') {
        return { registration: { execution: host, driverId: 'codex', authMode: 'subscription', configRef: 'codexCfg' }, accountRef: codexRef };
      }
      return {
        registration: { execution: host, driverId: 'claude', authMode: 'subscription', configRef: loginRef === altRef ? 'alt' : 'primary' },
        ...(loginRef && { accountRef: loginRef }),
      };
    },
    modelFacts: (_tx, account) => account.registration.driverId === 'codex'
      ? { table: { state: 'listed', observedAtMs: 1, sourceRef: 'codex/1', models: codexModels }, omitted: 'codex-base' }
      : { table: { state: 'listed', observedAtMs: 1, sourceRef: 'claude/1', models: claudeModels }, omitted: 'claude-sonnet-x' },
    resolvedModel: (_tx, account) => account.registration.driverId === 'codex' ? 'codex-base' : 'claude-sonnet-x',
    hasResumeRefusal: (_tx, occupied) => {
      const prefix = JSON.stringify([occupied.role.roleId, occupied.sessionId, occupied.occupancyGeneration]).slice(0, -1) + ',';
      return !!db.prepare("SELECT 1 FROM current_rows WHERE domain='execution.resumeRefused' AND substr(id, 1, length(?)) = ? LIMIT 1").get(prefix, prefix);
    },
    identityEvidence: () => undefined,
    closeWorker: orgHandlers['organization.archive']!,
    canReadArtifact: () => true,
    resolveTarget: (_tx, target) => {
      const driver = target.account?.registration.driverId ?? 'claude';
      const cfgRef = target.account?.registration.configRef ?? 'primary';
      const exec = target.account?.registration.execution ?? host;
      const p = driver === 'codex'
        ? executionConfig.accounts.codexCfg
        : cfgRef === 'alt' ? executionConfig.accounts.alt : executionConfig.accounts.primary;
      const selection = target.selection;
      const resolvedWorkspace = target.workspace ?? (exec.instanceId === peerHost.instanceId ? remoteOffice : undefined);
      return {
        accountRef: selection.accountRef,
        accountConfigVersion: String(target.account?.version ?? 1),
        driverId: p.driverId,
        driverVersion: p.driverVersion,
        model: typeof selection.model === 'string' ? selection.model : p.model,
        execution: exec,
        accountWindowIds: p.windows.map(w => w.windowId),
        carry: {
          configurationDigest: 'target-config', contextTokens: 6000, outputReserveTokens: 100,
          estimateMarginTokens: 50, toolDescriptions: 'memory.graph',
        },
        ...(resolvedWorkspace && { workspace: resolvedWorkspace }),
        ...(typeof selection.reasoningEffort === 'string' && { reasoningEffort: selection.reasoningEffort }),
        ...(typeof selection.permissionMode === 'string' && { permissionMode: selection.permissionMode }),
      };
    },
  };
  const placement = placementExecution(db, writer, commit, services, async () => {});

  const occupant = (roleId: string) => {
    const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id=?").get(roleId) as { value_json: string } | undefined;
    return row && JSON.parse(row.value_json);
  };
  const bindingVersion = (roleId: string, scope: { scope: 'world' | 'node'; scopeId?: string }) => {
    const id = JSON.stringify([roleId, scope.scope, scope.scope === 'node' ? scope.scopeId : null]);
    return Number((db.prepare("SELECT version FROM current_rows WHERE domain='occupancy.agentBinding' AND id=?").get(id) as { version?: number } | undefined)?.version ?? 0);
  };

  const post = (role: RoleAddress, scope: { scope: 'world'; worldId: string } | { scope: 'node'; worldId: string; scopeId: string }, msgId: string, workspace?: typeof office) => {
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'msg-' + msgId, method: 'conversation.send', target: worldAddr,
      params: { ...scope, conversationId: 'owner/' + role.roleId, recipients: [role], messageId: msgId, body: msgId, ...(workspace && { workspace }) },
    }, owner, send).status).toBe('received');
  };

  function beginRound(role: RoleAddress, vendorSessionId: string, gen: number) {
    const wake = prepareRound({ options, world: worldAddr, db, commit, idle, prepareWake: prepareMailWake }, role);
    if (!wake) return undefined;
    const link = { local: host, peer: host, engineLaunchId: options.launch, connectionGeneration: gen };
    const dispatch = commit('test.dispatch', tx => prepareDispatch(tx, wake.intent, link, options.buildId))!;
    const { frame } = dispatch;
    const { round } = frame.permit.binding;
    const finish = () => commit('test.finish', tx => {
      confirmTree(tx, round.attemptId, link, {
        kind: 'tree.identity', tree: frame.tree,
        header: { ...dispatch.challenge.header, sender: dispatch.challenge.header.receiver, receiver: dispatch.challenge.header.sender },
        challenge: dispatch.challenge.challenge, bootId: 'boot', executableDigest: 'a'.repeat(64),
        fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 200 + gen, parentPid: 99, processGroupId: 99, startedAtUnixMicros: 2 },
        proxy: { pid: 99, parentPid: 1, processGroupId: 99, startedAtUnixMicros: 1 },
      });
      consumeOpenPermit(tx, wake.budget, frame.permit);
      ingestInterventionReport(db, tx, wake.budget, link, frame.tree, {
        kind: 'driver.roundOpenedV2', header: { ...frame.header, requestId: 'open/' + round.attemptId },
        target: { round, vendorSessionId, vendorConnectionGeneration: gen }, openRequestId: frame.header.requestId,
        sourceRef: 'open/' + round.attemptId, workspaceIdentity: { workspace: frame.workspace, volumeId: 'v', fileId: 'f' },
        session: { tree: frame.tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
        runtime: {
          execution: host, driverId: frame.permit.binding.model.startsWith('codex') ? 'codex' : 'claude',
          platform: process.platform, authMode: 'subscription',
          accountRef: frame.permit.binding.accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion,
          actualDriverVersion: frame.permit.binding.driverVersion, configurationDigest: 'cfg',
        },
        actualModel: frame.permit.binding.model,
      });
      tx.apply(settleRound(tx, wake.budget, frame.permit.consumptionId, {
        header: frame.header,
        kind: 'driver.terminal',
        target: { round, vendorSessionId, vendorConnectionGeneration: gen },
        state: 'completed',
        sourceRef: 'term/' + round.attemptId,
      }));
      refreshWake(db, tx, role);
    });
    return { wake, dispatch, round, finish };
  }

  return {
    db, dir, writer, worldAddr, options, orgHandlers, executionConfig, idle, peerSubject, commit, placement,
    occupant, bindingVersion, post, beginRound, primaryRef, altRef, codexRef, remoteRef,
  };
}

describe('in-session Agent configuration switches and RAW world lock', () => {
  it('switches model, effort, and permissionMode separately via public occupancy.selectAgent without mode, preserves session across cross-scope edits, updates remote preparePeerInput and drivePeerRound, and opens new sessions on accountChanged, agentChanged, or resumeRefused', async () => {
    const f = buildFixture();
    const raw: RoleAddress = { ...f.worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
    const worldScope = { scope: 'world' as const, worldId: f.worldAddr.worldId };

    // Initial selection on unoccupied seat succeeds without mode.
    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'sel-init', method: 'occupancy.selectAgent', target: raw, expectedVersion: 0,
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.primaryRef, scope: worldScope, occupancyGeneration: 0 },
    }, owner)).toMatchObject({ status: 'applied', result: { state: 'selected' } });

    f.post(raw, worldScope, 'm1');
    const r1 = f.beginRound(raw, 'vs-1', 1)!;
    const s1 = r1.round.sessionId;
    expect(f.occupant(raw.roleId)).toMatchObject({ sessionId: s1, sessionReason: 'initial', model: 'claude-sonnet-x' });
    r1.finish();

    // 1. Public occupancy.selectAgent WITHOUT mode changes ONLY model -> active in same sessionId -> next round launches new model!
    const selModel = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'sel-model', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: host, driverId: 'claude' }, scope: worldScope, occupancyGeneration: 1, model: 'claude-opus-x' },
    }, owner);
    expect(selModel).toMatchObject({ status: 'applied', result: { state: 'active', sessionId: s1 } });
    expect(selModel).not.toHaveProperty('actionId');
    f.post(raw, worldScope, 'm2');
    const r2 = f.beginRound(raw, 'vs-1', 2)!;
    expect(r2.round.sessionId).toBe(s1);
    expect(r2.wake.request.resume).toMatchObject({ vendorSessionId: 'vs-1', generation: 2 });
    expect(r2.wake.config).toMatchObject({ model: 'claude-opus-x' });
    r2.finish();

    // 2. Public occupancy.selectAgent WITHOUT mode changes ONLY reasoningEffort -> preserves model & sessionId -> next round uses new effort!
    const selEffort = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'sel-effort', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: host, driverId: 'claude' }, scope: worldScope, occupancyGeneration: 1, reasoningEffort: 'high' },
    }, owner);
    expect(selEffort).toMatchObject({ status: 'applied', result: { state: 'active', sessionId: s1 } });
    f.post(raw, worldScope, 'm3');
    const r3 = f.beginRound(raw, 'vs-1', 3)!;
    expect(r3.round.sessionId).toBe(s1);
    expect(r3.wake.request.resume).toMatchObject({ vendorSessionId: 'vs-1', generation: 3 });
    expect(r3.wake.config).toMatchObject({ model: 'claude-opus-x', reasoningEffort: 'high' });
    r3.finish();

    // 3. Public occupancy.selectAgent WITHOUT mode changes ONLY permissionMode (and clears effort with null) -> preserves sessionId!
    const selMode = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'sel-perm', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: {
        agent: { execution: host, driverId: 'claude' }, scope: worldScope, occupancyGeneration: 1,
        reasoningEffort: null, permissionMode: 'acceptEdits',
      },
    }, owner);
    expect(selMode).toMatchObject({ status: 'applied', result: { state: 'active', sessionId: s1 } });
    f.post(raw, worldScope, 'm4');
    const r4 = f.beginRound(raw, 'vs-1', 4)!;
    expect(r4.round.sessionId).toBe(s1);
    expect(r4.wake.request.resume).toMatchObject({ vendorSessionId: 'vs-1', generation: 4 });
    expect(r4.wake.config).toMatchObject({ model: 'claude-opus-x', permissionMode: 'acceptEdits' });
    expect(r4.wake.config.reasoningEffort).toBeUndefined();
    r4.finish();

    // 4. Non-RAW home binding edited without mode AFTER handling a cross-scope nodeB round MUST keep sessionId (no hidden sameScope handoff).
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'apply-cross', method: 'organization.apply', target: f.worldAddr,
      params: {
        requestId: 'cross-scope',
        steps: [
          { op: 'org', key: 'org', displayName: 'CrossOrg' },
          { op: 'node', key: 'nodeA', org: { key: 'org' }, displayName: 'NodeA', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'nodeA' } },
          { op: 'node', key: 'nodeB', org: { key: 'org' }, displayName: 'NodeB', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'nodeB' } },
          { op: 'role', key: 'pm', org: { key: 'org' }, node: { key: 'nodeA' }, displayName: 'PM', executionScope: { key: 'nodeA' }, responsibility: 'Lead', prompt: 'PM base' },
          { op: 'role', key: 'worker', org: { key: 'org' }, node: { key: 'nodeA' }, displayName: 'RemoteWorker', executionScope: { key: 'nodeA' }, responsibility: 'Build', prompt: 'Worker base' },
        ],
      },
    }, owner, f.orgHandlers['organization.apply']).status).toBe('applied');
    const nodeAId = (f.db.prepare("SELECT id FROM current_rows WHERE domain='organization.node' AND value_json->>'$.organization.values.displayName'='NodeA'").get() as { id: string }).id;
    const nodeBId = (f.db.prepare("SELECT id FROM current_rows WHERE domain='organization.node' AND value_json->>'$.organization.values.displayName'='NodeB'").get() as { id: string }).id;
    const nodeAScope = { scope: 'node' as const, worldId: f.worldAddr.worldId, scopeId: nodeAId };
    const nodeBScope = { scope: 'node' as const, worldId: f.worldAddr.worldId, scopeId: nodeBId };
    const nodeAVer = Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='organization.node' AND id=?").get(nodeAId) as { version: number }).version);
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'upd-nodeA-roots', method: 'organization.update', target: f.worldAddr, expectedVersion: nodeAVer,
      params: { subject: { kind: 'node', id: nodeAId }, changes: { roots: { preferredRoot: office, roots: [{ kind: 'folder', workspace: office }, { kind: 'folder', workspace: remoteOffice }] } } },
    }, owner, f.orgHandlers['organization.update']).status).toBe('applied');
    const pmRole: RoleAddress = { ...f.worldAddr, roleId: (f.db.prepare("SELECT id FROM current_rows WHERE domain='organization.role' AND value_json->>'$.organization.values.displayName'='PM'").get() as { id: string }).id };
    const remoteRole: RoleAddress = { ...f.worldAddr, roleId: (f.db.prepare("SELECT id FROM current_rows WHERE domain='organization.role' AND value_json->>'$.organization.values.displayName'='RemoteWorker'").get() as { id: string }).id };

    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'pm-home-sel', method: 'occupancy.selectAgent', target: pmRole, expectedVersion: 0,
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.primaryRef, scope: nodeAScope, occupancyGeneration: 0 },
    }, owner)).toMatchObject({ status: 'applied' });
    f.post(pmRole, nodeBScope, 'pm-cross-b');
    const pmCross = f.beginRound(pmRole, 'pm-vs-1', 1)!;
    const pmSession = pmCross.round.sessionId;
    expect(f.occupant(pmRole.roleId)).toMatchObject({ scope: 'node', scopeId: nodeAId, sessionId: pmSession });
    pmCross.finish();

    const pmEditHome = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'pm-edit-home', method: 'occupancy.selectAgent', target: pmRole,
      expectedVersion: f.bindingVersion(pmRole.roleId, nodeAScope),
      params: { agent: { execution: host, driverId: 'claude' }, scope: nodeAScope, occupancyGeneration: 1, model: 'claude-opus-x' },
    }, owner);
    expect(pmEditHome).toMatchObject({ status: 'applied', result: { state: 'active', sessionId: pmSession } });
    f.post(pmRole, nodeAScope, 'pm-home-next');
    const pmHomeNext = f.beginRound(pmRole, 'pm-vs-1', 2)!;
    expect(pmHomeNext.round.sessionId).toBe(pmSession);
    expect(pmHomeNext.wake.request.resume?.vendorSessionId).toBe('pm-vs-1');
    expect(pmHomeNext.wake.config.model).toBe('claude-opus-x');
    pmHomeNext.finish();

    // 4b. During an active summary handoff (occupancy.summary exists while occupancy.placement is still active),
    // omitted-mode occupancy.selectAgent MUST fail with WRITE_CONFLICT and NOT advance binding version or mutate seat!
    const pmStartSummary = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'pm-summary-start', method: 'occupancy.selectAgent', target: pmRole,
      expectedVersion: f.bindingVersion(pmRole.roleId, nodeAScope),
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.altRef, scope: nodeAScope, occupancyGeneration: 1, carryContext: false },
    }, owner);
    expect(pmStartSummary).toMatchObject({ status: 'received', result: { state: 'pendingHandoff', occupancyGeneration: 1 } });
    expect(f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.summary' AND id=?").get(pmRole.roleId)).toBeDefined();
    expect(JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.placement' AND id=?").get(pmRole.roleId) as { value_json: string }).value_json)).state).toBe('active');
    const pmBindingVerDuringSummary = f.bindingVersion(pmRole.roleId, nodeAScope);
    const pmSeatDuringSummary = f.occupant(pmRole.roleId);
    const pmEditDuringSummary = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'pm-edit-during-summary', method: 'occupancy.selectAgent', target: pmRole,
      expectedVersion: pmBindingVerDuringSummary,
      params: { agent: { execution: host, driverId: 'claude' }, scope: nodeAScope, occupancyGeneration: 1, reasoningEffort: 'high' },
    }, owner);
    expect(pmEditDuringSummary).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'params.occupancyGeneration' } });
    expect(f.bindingVersion(pmRole.roleId, nodeAScope)).toBe(pmBindingVerDuringSummary);
    expect(f.occupant(pmRole.roleId)).toEqual(pmSeatDuringSummary);

    // pendingHandoff placement state ALSO rejects omitted-carryContext occupancy.selectAgent with WRITE_CONFLICT (not params.carryContext).
    f.commit('seed-pending-handoff', tx => {
      put(tx, { domain: 'occupancy.placement', id: pmRole.roleId }, { state: 'pendingHandoff' });
    });
    const pmEditPendingHandoff = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'pm-edit-pending-handoff', method: 'occupancy.selectAgent', target: pmRole,
      expectedVersion: pmBindingVerDuringSummary,
      params: { agent: { execution: host, driverId: 'claude' }, scope: nodeAScope, occupancyGeneration: 1, reasoningEffort: 'medium' },
    }, owner);
    expect(pmEditPendingHandoff).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'params.occupancyGeneration' } });

    // 5. Confirmed resume refusal + occupancy.reset records sessionReason='resumeRefused' with a new sessionId.
    f.commit('mark.refused', tx => {
      tx.apply({
        rows: [{
          ref: resumeRefusedRef(r4.round, 'vs-1'),
          expectedVersion: 0,
          next: {
            version: 1,
            value: {
              attemptId: r4.round.attemptId,
              error: { code: 'NOT_FOUND', location: 'execution.resume.sessionMissing', correlationId: 'c', retry: 'none' },
              generation: 4,
              dispatchVersion: 0,
            },
          },
        }],
      });
    });
    expect(await f.placement.handlers.get('occupancy.reset')!({
      protocolMajor: 1, commandId: 'reset-refused', method: 'occupancy.reset', target: raw,
      params: { occupancyGeneration: 1 },
    }, owner)).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 2 } });
    expect(f.occupant(raw.roleId)).toMatchObject({ occupancyGeneration: 2, sessionReason: 'resumeRefused' });
    const s2 = f.occupant(raw.roleId).sessionId as string;
    expect(s2).not.toBe(s1);

    // 6. Switching to another account (altRef) OR another Agent/driver (codex) without carryContext is refused at params.carryContext; old mode:'clear' is rejected by contract validation; WITH carryContext:true opens new session.
    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'swap-acct-nomode', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.altRef, scope: worldScope, occupancyGeneration: 2 },
    }, owner)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.carryContext' } });

    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'swap-acct-legacy-clear', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.altRef, scope: worldScope, occupancyGeneration: 2, mode: 'clear' },
    }, owner)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params' } });

    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'swap-acct-carry', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.altRef, scope: worldScope, occupancyGeneration: 2, carryContext: true },
    }, owner)).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 3 } });
    const s3 = f.occupant(raw.roleId).sessionId as string;
    expect(s3).not.toBe(s2);
    expect(f.occupant(raw.roleId)).toMatchObject({ occupancyGeneration: 3, accountRef: f.altRef, sessionReason: 'accountChanged' });

    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'swap-driver-nomode', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: host, driverId: 'codex' }, loginRef: f.codexRef, scope: worldScope, occupancyGeneration: 3 },
    }, owner)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.carryContext' } });

    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'swap-driver-carry', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: host, driverId: 'codex' }, loginRef: f.codexRef, scope: worldScope, occupancyGeneration: 3, carryContext: true },
    }, owner)).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 4 } });
    expect(f.occupant(raw.roleId)).toMatchObject({ occupancyGeneration: 4, accountRef: f.codexRef, sessionReason: 'accountChanged' });
    expect(f.occupant(raw.roleId).sessionId).not.toBe(s3);

    // 7. Remote preparePeerInput & drivePeerRound pick up in-session selectAgent updates while preserving sessionId.
    const remoteSession = 'remote-sess-1';
    f.commit('seed-remote-seat', tx => {
      tx.apply(accountBindingChange({
        role: remoteRole, scope: nodeAScope, version: 1, occupancyGeneration: 1,
        selection: { accountRef: f.remoteRef, driverId: 'codex', model: 'codex-base' },
      }));
      tx.apply(assignOccupant(tx, remoteRole, {
        ...nodeAScope, execution: peerHost, accountRef: f.remoteRef, accountConfigVersion: '1',
        driverVersion: '0.5.0', model: 'codex-base', accountWindowIds: [], settingsVersion: '1', relationVersion: 1,
        grantVersion: 0, ruleVersion: 0, sessionId: remoteSession,
      }, 0, 'start', 'initial'));
      tx.apply(seatChange(tx, remoteRole, 1, peerHost, remoteOffice));
    });
    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'remote-upd-controls', method: 'occupancy.selectAgent', target: remoteRole,
      expectedVersion: f.bindingVersion(remoteRole.roleId, nodeAScope),
      params: {
        agent: { execution: peerHost, driverId: 'codex' }, scope: nodeAScope, occupancyGeneration: 1,
        model: 'codex-pro', reasoningEffort: 'high', permissionMode: 'plan',
      },
    }, owner)).toMatchObject({ status: 'applied', result: { state: 'active', sessionId: remoteSession } });
    expect(f.occupant(remoteRole.roleId)).toMatchObject({
      sessionId: remoteSession, model: 'codex-pro', reasoningEffort: 'high', permissionMode: 'plan',
    });

    const peerLink: PeerLink = {
      accountRef: f.remoteRef, world: f.worldAddr, execution: peerHost, subject: f.peerSubject,
      trustVersion: 1, engineLaunchId: f.options.launch, connectionGeneration: 1,
      commandVersions: { 'execution.openRound': 1 }, driverVersion: '0.5.0',
      estimate: { estimatedMicros: 15, windows: [] },
    };
    const peerPrepared = f.commit('peer-prepare-check', tx =>
      preparePeerInput(f.db, tx, remoteRole, peerLink, f.occupant(remoteRole.roleId), { scope: nodeAScope, workspace: remoteOffice }))!;
    expect(peerPrepared.round.sessionId).toBe(remoteSession);
    expect(f.occupant(remoteRole.roleId)).toMatchObject({
      sessionId: remoteSession, model: 'codex-pro', reasoningEffort: 'high', permissionMode: 'plan',
    });

    // Simulate seat still holding old model until drivePeerRound queries roleAgent -> peer.connect receives updated model!
    f.commit('seed-stale-model-seat', tx => {
      put(tx, { domain: 'occupancy.current', id: remoteRole.roleId }, { ...f.occupant(remoteRole.roleId), model: 'codex-base' });
    });
    f.post(remoteRole, nodeAScope, 'remote-connect-check', remoteOffice);
    const connectedModels: (string | undefined)[] = [];
    const peerPort: PeerExecutionPort = {
      async connect(_w, _e, _ref, model) {
        connectedModels.push(model);
        return peerLink;
      },
      async open(_channel, frame) { return { state: 'accepted', launch: frame.launch }; },
      async lookup() { throw new Error('Unused'); },
      async release() { throw new Error('Unused'); },
    };
    await drivePeerRound({
      world: f.worldAddr, db: f.db, commit: f.commit, peer: peerPort,
      options: { buildId: f.options.buildId }, state: { active: true, closing: false, relinquished: false }, prepareWake: prepareMailWake,
    }, remoteRole);
    expect(connectedModels).toEqual(['codex-pro']);
  });

  it('keeps RAW occupancy.current, session.token scope, credentials, and occurrence workspace locked on world while billing initiating node budget on local and remote paths', async () => {
    const f = buildFixture();
    const raw: RoleAddress = { ...f.worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
    const worldScope = { scope: 'world' as const, worldId: f.worldAddr.worldId };

    // Create org + nodeA with secret rule and tight node budget (75 micros vs 30/round), plus world budget (1000 micros).
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'apply-biz', method: 'organization.apply', target: f.worldAddr,
      params: {
        requestId: 'raw-node-budget',
        steps: [
          { op: 'org', key: 'org', displayName: 'Biz' },
          { op: 'node', key: 'bizA', org: { key: 'org' }, displayName: 'BizA', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'bizA' }, rules: 'SecretNodeRuleNotForRaw' },
          { op: 'node', key: 'bizB', org: { key: 'org' }, displayName: 'BizB', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'bizB' }, rules: 'BizBRule' },
          { op: 'role', key: 'pm', org: { key: 'org' }, node: { key: 'bizA' }, displayName: 'PM', executionScope: { key: 'bizA' }, responsibility: 'Run PM', prompt: 'PM base' },
        ],
      },
    }, owner, f.orgHandlers['organization.apply']).status).toBe('applied');

    const bizANode = (f.db.prepare("SELECT id FROM current_rows WHERE domain='organization.node' AND value_json->>'$.organization.values.displayName'='BizA'").get() as { id: string }).id;
    const bizBNode = (f.db.prepare("SELECT id FROM current_rows WHERE domain='organization.node' AND value_json->>'$.organization.values.displayName'='BizB'").get() as { id: string }).id;
    const nodeAScope = { scope: 'node' as const, worldId: f.worldAddr.worldId, scopeId: bizANode };
    const nodeBScope = { scope: 'node' as const, worldId: f.worldAddr.worldId, scopeId: bizBNode };
    const pmRow = f.db.prepare("SELECT id FROM current_rows WHERE domain='organization.role' AND value_json->>'$.organization.values.displayName'='PM'").get() as { id: string };
    const pmRole: RoleAddress = { ...f.worldAddr, roleId: pmRow.id };

    for (const nodeId of [nodeAScope.scopeId, nodeBScope.scopeId]) {
      const ver = Number((f.db.prepare("SELECT version FROM current_rows WHERE domain='organization.node' AND id=?").get(nodeId) as { version: number }).version);
      expect(execute(f.writer, {
        protocolMajor: 1, commandId: 'upd-' + nodeId, method: 'organization.update', target: f.worldAddr, expectedVersion: ver,
        params: { subject: { kind: 'node', id: nodeId }, changes: { roots: { preferredRoot: office, roots: [{ kind: 'folder', workspace: office }, { kind: 'repository', workspace: repo }] } } },
      }, owner, f.orgHandlers['organization.update']).status).toBe('applied');
    }

    // Configure node-scoped credentials and grant them on nodeA + nodeB to prove RAW never receives them.
    writeFileSync(join(f.dir, 'execution.json'), JSON.stringify({
      accounts: {
        ...f.executionConfig.accounts,
        primary: {
          ...f.executionConfig.accounts.primary,
          credentials: {
            [nodeAScope.scopeId]: { 'node-secret': 'ENV_NODE_SECRET' },
            [nodeBScope.scopeId]: { 'node-secret': 'ENV_NODE_SECRET' },
          },
        },
      },
    }));
    refreshExecutionConfig(f.dir);

    f.commit('set.budgets-and-grants', tx => {
      tx.apply(setBudget(tx, { kind: 'world', scopeId: f.worldAddr.worldId, currency: 'USD' }, 1000));
      tx.apply(setBudget(tx, { kind: 'node', scopeId: nodeAScope.scopeId, currency: 'USD' }, 75));
      tx.apply(setBudget(tx, { kind: 'node', scopeId: nodeBScope.scopeId, currency: 'USD' }, 1000));
      for (const s of [nodeAScope, nodeBScope]) {
        put(tx, grantRef({ ...s, execution: host, resourceKind: 'credential', credentialRef: 'node-secret' }),
          { ...s, execution: host, resourceKind: 'credential', credentialRef: 'node-secret', granted: true, decisionId: 'dec-' + s.scopeId });
        put(tx, grantRef({ ...s, execution: peerHost, resourceKind: 'credential', credentialRef: 'node-secret' }),
          { ...s, execution: peerHost, resourceKind: 'credential', credentialRef: 'node-secret', granted: true, decisionId: 'dec-p-' + s.scopeId });
      }
    });

    // RAW round 1 in world scope.
    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'raw-sel', method: 'occupancy.selectAgent', target: raw, expectedVersion: 0,
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.primaryRef, scope: worldScope, occupancyGeneration: 0 },
    }, owner)).toMatchObject({ status: 'applied' });

    f.post(raw, worldScope, 'raw-world-1');
    const r1 = f.beginRound(raw, 'raw-vs-1', 1)!;
    const rawSessionId = r1.round.sessionId;
    const baselinePromptDigest = r1.wake.intent.roleInput!.promptDigest;
    expect(r1.wake.intent.roleInput!.prompt).not.toContain('SecretNodeRuleNotForRaw');
    r1.finish();

    // RAW receives nodeA mail locally: occupancy.current, workspace, prompt, session.token, attempt binding, AND budget stay locked on world!
    f.post(raw, nodeAScope, 'raw-node-2');
    const r2 = f.beginRound(raw, 'raw-vs-1', 2)!;
    expect(r2.round.sessionId).toBe(rawSessionId);
    expect(r2.wake.request.resume).toMatchObject({ vendorSessionId: 'raw-vs-1', generation: 2 });
    expect(r2.wake.request.workspace).toEqual(office);
    expect(r2.wake.scope).toEqual(worldScope);
    expect(r2.wake.credentials).toEqual({});
    expect(r2.wake.intent.credentials).toEqual([]);
    expect(r2.wake.intent.roleInput!.scope).toEqual(worldScope);
    expect(r2.wake.intent.roleInput!.promptDigest).toBe(baselinePromptDigest);
    expect(f.occupant(raw.roleId)).toMatchObject({ scope: 'world', worldId: f.worldAddr.worldId, sessionId: rawSessionId });
    expect(f.occupant(raw.roleId)).not.toHaveProperty('scopeId');

    const attempt2 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(r2.round.attemptId) as { value_json: string }).value_json));
    expect(attempt2.binding).toMatchObject({ scope: 'world', worldId: f.worldAddr.worldId });
    expect(attempt2.binding).not.toHaveProperty('scopeId');
    r2.finish();

    const readNodeLedger = (nodeId: string) => JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.ledger' AND id LIKE ?").get(`%"${nodeId}"%`) as { value_json: string } | undefined)?.value_json ?? '{"used":0}'));
    expect(Number(readNodeLedger(nodeAScope.scopeId).used)).toBe(0);

    // RAW occurrence wake with nodeA scope & node workspace (repo) locks workspace back to world (office).
    f.commit('seed-raw-occurrence', tx => {
      put(tx, { domain: 'wakeups.occurrence', id: 'occ-raw-node' }, {
        occurrenceId: 'occ-raw-node',
        actionId: JSON.stringify(['wakeups.dispatch', 'occ-raw-node']),
        kind: 'source',
        sourceId: 'src-raw-1',
        eventId: 'ev-raw-1',
        role: raw,
        scope: nodeAScope,
        workspace: repo,
        occurredAt: 1,
        dueAtMs: 1,
        status: 'pending',
        reason: 'source event',
        receipt: { commandId: 'src-cmd', commitSequence: 1 },
      });
    });
    const rawOccSel = f.commit('check-raw-occ', tx => pendingOccurrenceSelection(f.db, tx, raw, {
      id: 'occ-raw-node', nowMs: 100, boundary: () => true,
    }));
    expect(rawOccSel?.workspace).toEqual(office);

    // Non-RAW role stays on nodeA across nodeB/nodeA mails until moved via organization.update, which preserves sessionId on nodeB!
    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'pm-sel', method: 'occupancy.selectAgent', target: pmRole, expectedVersion: 0,
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.primaryRef, scope: nodeAScope, occupancyGeneration: 0 },
    }, owner)).toMatchObject({ status: 'applied' });
    f.post(pmRole, nodeBScope, 'pm-b1', repo);
    const pm1 = f.beginRound(pmRole, 'pm-vs-1', 1)!;
    expect(f.occupant(pmRole.roleId)).toMatchObject({ scope: 'node', scopeId: nodeAScope.scopeId, sessionId: pm1.round.sessionId });
    pm1.finish();

    f.post(pmRole, nodeAScope, 'pm-a2', office);
    const pm2 = f.beginRound(pmRole, 'pm-vs-1', 2)!;
    expect(pm2.round.sessionId).toBe(pm1.round.sessionId);
    expect(pm2.wake.request.resume).toMatchObject({ vendorSessionId: 'pm-vs-1', generation: 2 });
    expect(pm2.wake.request.workspace).toEqual(office);
    expect(f.occupant(pmRole.roleId)).toMatchObject({ scope: 'node', scopeId: nodeAScope.scopeId, sessionId: pm1.round.sessionId });
    pm2.finish();

    // NodeA has spent 60 of 75 micros across pm1+pm2: pmRole is blocked on pm-node-over regardless of sender/message scope!
    f.post(pmRole, worldScope, 'pm-node-over', office);
    expect(f.beginRound(pmRole, 'pm-vs-1', 3)).toBeUndefined();
    expect(Number(readNodeLedger(nodeAScope.scopeId).used)).toBe(60);

    // Moving pmRole from nodeA -> nodeB via organization.update migrates its Agent binding and opens the pending round on nodeB while keeping sessionId!
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'move-pm-b', method: 'organization.update', target: f.worldAddr, expectedVersion: 1,
      params: { subject: { kind: 'role', id: pmRole.roleId }, changes: { executionScope: nodeBScope } },
    }, owner, f.orgHandlers['organization.update']).status).toBe('applied');
    const pm3 = f.beginRound(pmRole, 'pm-vs-1', 3)!;
    expect(pm3.round.sessionId).toBe(pm1.round.sessionId);
    expect(pm3.wake.request.resume).toMatchObject({ vendorSessionId: 'pm-vs-1', generation: 3 });
    expect(f.occupant(pmRole.roleId)).toMatchObject({ scope: 'node', scopeId: nodeBScope.scopeId, sessionId: pm1.round.sessionId });
    pm3.finish();

    // Remote RAW on nodeB mail: prepareRemote MUST freeze zero node credentials AND bind world scope (not nodeB)!
    const rawRemoteLink: PeerLink = {
      accountRef: f.remoteRef, world: f.worldAddr, execution: peerHost, subject: f.peerSubject,
      trustVersion: 1, engineLaunchId: f.options.launch, connectionGeneration: 1,
      commandVersions: { 'execution.openRound': 1 }, driverVersion: '0.5.0',
      estimate: { estimatedMicros: 25, windows: [] },
      credentialRefs: { [nodeBScope.scopeId]: ['node-secret'] },
      credentialNames: { [nodeBScope.scopeId]: { 'node-secret': 'ENV_NODE_SECRET' } },
    };
    const rawRemoteFrames: RemoteOpenRound[] = [];
    const rawPeerPort: PeerExecutionPort = {
      async connect() { return rawRemoteLink; },
      async open(channel, frame) {
        expect(checkRemoteOpenRound(channel, frame.launch, frame)).toBeUndefined();
        rawRemoteFrames.push(frame);
        return { state: 'accepted', launch: frame.launch };
      },
      async lookup() { throw new Error('Unused'); },
      async release() { throw new Error('Unused'); },
    };
    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'raw-place-remote', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: peerHost, driverId: 'codex' }, loginRef: f.remoteRef, scope: worldScope, occupancyGeneration: 1, carryContext: true },
    }, owner)).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 2 } });
    f.post(raw, nodeBScope, 'raw-remote-nodeB');
    await drivePeerRound({
      world: f.worldAddr, db: f.db, commit: f.commit, peer: rawPeerPort,
      options: { buildId: f.options.buildId }, state: { active: true, closing: false, relinquished: false }, prepareWake: prepareMailWake,
    }, raw);
    expect(rawRemoteFrames).toHaveLength(1);
    const remoteAttemptId = rawRemoteFrames[0]!.launch.permit.binding.round.attemptId;
    const frozenSelection = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.peerGrantSelection' AND id=?").get(remoteAttemptId) as { value_json: string }).value_json));
    const peerOpenCtx = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.peerOpenContext' AND id=?").get(remoteAttemptId) as { value_json: string }).value_json));
    expect(frozenSelection.resources).toEqual([]);
    expect(peerOpenCtx.credentialNames).toEqual({});
    expect(rawRemoteFrames[0]!.launch.permit.binding).toMatchObject({ scope: 'world', worldId: f.worldAddr.worldId });
    expect(rawRemoteFrames[0]!.launch.permit.binding).not.toHaveProperty('scopeId');
    const rawCliDigest = sessionDigest('raw-remote-cli');
    const rawMcpDigest = sessionDigest('raw-remote-mcp');
    f.commit('register-remote-raw-session', tx => {
      registerPeerSession(tx, rawRemoteFrames[0]!.launch, rawCliDigest, rawMcpDigest);
    });
    for (const digest of [rawCliDigest, rawMcpDigest]) {
      const tokenRow = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='session.token' AND id=?").get(digest) as { value_json: string }).value_json));
      expect(tokenRow).toMatchObject({ scope: 'world', worldId: f.worldAddr.worldId, role: raw, revoked: false });
      expect(tokenRow).not.toHaveProperty('scopeId');
    }
    expect(f.occupant(raw.roleId)).toMatchObject({ scope: 'world', worldId: f.worldAddr.worldId });
    expect(f.occupant(raw.roleId)).not.toHaveProperty('scopeId');

    // Even when nodeA budget is exhausted (60/75 used), RAW receiving nodeA mail STILL runs on world budget (1000)!
    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'raw-back-local', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.primaryRef, scope: worldScope, occupancyGeneration: 2, carryContext: true },
    }, owner)).toMatchObject({ status: 'applied' });
    f.post(raw, nodeAScope, 'raw-node-3-allowed');
    const r3 = f.beginRound(raw, 'raw-vs-1', 3)!;
    expect(r3).toBeDefined();
    expect(r3.wake.scope).toEqual(worldScope);
    r3.finish();
    expect(Number(readNodeLedger(nodeAScope.scopeId).used)).toBe(60);
  });
});
