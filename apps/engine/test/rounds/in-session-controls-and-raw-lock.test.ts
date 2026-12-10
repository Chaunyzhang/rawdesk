import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { settleRound } from '@rawdesk/command-runtime/admit-round';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import type { RowRef, TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite } from '@rawdesk/command-runtime/session-caller';
import { limitTargetId, setLimit } from '@rawdesk/budget/limits';
import type { LedgerScope } from '@rawdesk/contracts/round';
import type { RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { confirmTree, consumeOpenPermit, prepareDispatch } from '../../src/execution/dispatch.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { prepareMailWake, refreshWake } from '../../src/execution/wake.js';
import { mailHandlers } from '../../src/server.js';
import type { IdleRound } from '../../src/execution/round-preparation.js';
import type { Start } from '../../src/runtime/writer-config.js';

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
const owner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const office = { ownerDeviceId: 'mac', rootId: 'office', relativePath: '.' };
const repo = { ownerDeviceId: 'mac', rootId: 'repo', relativePath: '.' };

function setupEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-in-sess-'));
  const officeDir = join(dir, 'office');
  const repoDir = join(dir, 'repo');
  mkdirSync(officeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  const create = { protocolMajor: 1 as const, commandId: 'create', method: 'organization.create' as const, target: host, params: { workspace: office } };
  const worldAddr: WorldAddress = worldAddressFor(create, owner);
  const options = { instance: host, launch: 'launch-in-session', buildId: 'build-1', endpoint: { instanceId: host.instanceId, instanceRoot: dir } } as Start;
  const db = openWorldDatabase({ world: worldAddr, path: join(dir, 'world.sqlite'), testSkipFullfsync: true });
  onTestFinished(() => {
    try { db.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const claudeModels = [
    { model: 'claude-sonnet-x', aliases: ['sonnet'], efforts: ['low', 'medium', 'high'], isDefault: true },
    { model: 'claude-opus-x', aliases: ['opus'], efforts: ['low', 'high'] },
  ];
  const cfg = join(dir, 'cfg-claude');
  mkdirSync(cfg, { recursive: true });
  const executionConfig = {
    accounts: {
      primary: {
        driverId: 'claude', authMode: 'subscription', executable: 'claude', configDir: cfg,
        driverVersion: '0.3.316', model: 'claude-sonnet-x', currency: 'USD', estimatedMicros: 30,
        estimateSource: 'test', windows: [{ windowId: 'w', reservedBps: 100 }],
      },
      alt: {
        driverId: 'claude', authMode: 'subscription', executable: 'claude', configDir: cfg,
        driverVersion: '0.3.316', model: 'claude-opus-x', currency: 'USD', estimatedMicros: 30,
        estimateSource: 'test', windows: [{ windowId: 'w', reservedBps: 100 }],
      },
    },
  };
  return { dir, officeDir, repoDir, create, worldAddr, options, db, claudeModels, executionConfig };
}

function buildFixture() {
  const base = setupEnv();
  const { dir, officeDir, repoDir, create, worldAddr, options, db, claudeModels, executionConfig } = base;
  writeFileSync(join(dir, 'workspace-roots.json'), JSON.stringify([
    { ...office, localPath: officeDir },
    { ...repo, localPath: repoDir },
  ]));
  writeFileSync(join(dir, 'execution.json'), JSON.stringify(executionConfig));
  writeFileSync(join(dir, 'agent-models.json'), JSON.stringify({
    entries: { primary: { driverId: 'claude', table: { state: 'listed', observedAtMs: 1, sourceRef: 'claude/1', models: claudeModels } } },
  }));
  refreshExecutionConfig(dir);

  const writer = worldTransactions(db, worldAddr, checkSessionWrite);
  const reader = (): TransactionReader => ({
    world: worldAddr,
    get commitSequence() { return watermark(db); },
    findReceipt: () => undefined,
    readRow(ref: RowRef) {
      const r = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
      return r && { version: r.version, value: JSON.parse(r.value_json) as Record<string, unknown> };
    },
  });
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
  commit('reg', tx => {
    const a = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'primary' });
    const b = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'alt' });
    tx.apply(a.changes);
    tx.apply(b.changes);
    primaryRef = a.result.accountRef;
    altRef = b.result.accountRef;
  });

  const services: Parameters<typeof placementExecution>[3] & Pick<AccountCommandPorts, 'agentLogin' | 'modelFacts' | 'resolvedModel'> = {
    agentLogin: (_tx, agent, _prev, loginRef) => ({
      registration: { execution: host, driverId: agent.driverId, authMode: 'subscription', configRef: loginRef === altRef ? 'alt' : 'primary' },
      ...(loginRef && { accountRef: loginRef }),
    }),
    modelFacts: () => ({ table: { state: 'listed', observedAtMs: 1, sourceRef: 'claude/1', models: claudeModels }, omitted: 'claude-sonnet-x' }),
    resolvedModel: () => 'claude-sonnet-x',
    hasResumeRefusal: (_tx, occupied) => {
      const prefix = JSON.stringify([occupied.role.roleId, occupied.sessionId, occupied.occupancyGeneration]).slice(0, -1) + ',';
      return !!db.prepare("SELECT 1 FROM current_rows WHERE domain='execution.resumeRefused' AND substr(id, 1, length(?)) = ? LIMIT 1").get(prefix, prefix);
    },
    identityEvidence: () => undefined,
    closeWorker: orgHandlers['organization.archive']!,
    canReadArtifact: () => true,
    resolveTarget: (_tx, target) => {
      const cfgRef = target.account?.registration.configRef ?? 'primary';
      const p = cfgRef === 'alt' ? executionConfig.accounts.alt : executionConfig.accounts.primary;
      const selection = target.selection;
      return {
        accountRef: selection.accountRef,
        accountConfigVersion: String(target.account?.version ?? 1),
        driverId: p.driverId,
        driverVersion: p.driverVersion,
        model: typeof selection.model === 'string' ? selection.model : p.model,
        execution: host,
        accountWindowIds: p.windows.map(w => w.windowId),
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
          execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription',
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
    db, dir, writer, worldAddr, orgHandlers, reader, commit, placement, occupant, bindingVersion,
    post, beginRound, primaryRef, altRef,
    accountObj: (accountRef: string): RegisteredAccount => commit('read.acc', tx => tx.readRow({ domain: 'occupancy.account', id: accountRef })!.value as RegisteredAccount),
  };
}

describe('in-session Agent configuration switches and RAW world lock', () => {
  it('propagates in-session model, effort, and permissionMode updates across round boundaries without reopening session, while accountChanged and resumeRefused reset open new sessions with reasons', async () => {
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

    // Update accountBinding selection (model/reasoningEffort/permissionMode) directly at domain boundary -> explicitSelection applies on r2 in same sessionId.
    const { accountBindingChange } = await import('@rawdesk/occupancy/accounts');
    f.commit('sel.update-params', tx => {
      tx.apply(accountBindingChange({
        role: raw, scope: worldScope, version: 2, occupancyGeneration: 1,
        selection: { accountRef: f.primaryRef, driverId: 'claude', model: 'claude-opus-x', reasoningEffort: 'high', permissionMode: 'acceptEdits' },
      }));
    });
    f.post(raw, worldScope, 'm2');
    const r2 = f.beginRound(raw, 'vs-2', 2)!;
    expect(r2.round.sessionId).toBe(s1);
    expect(r2.wake.request.resume?.vendorSessionId).toBe('vs-1');
    expect(r2.wake.config).toMatchObject({ model: 'claude-opus-x', reasoningEffort: 'high', permissionMode: 'acceptEdits' });
    expect(f.occupant(raw.roleId)).toMatchObject({ sessionId: s1, model: 'claude-opus-x', reasoningEffort: 'high', permissionMode: 'acceptEdits' });
    r2.finish();

    // Confirmed resume refusal followed by explicit occupancy.reset records sessionReason='resumeRefused'.
    const { resumeRefusedRef } = await import('../../src/execution/dispatch.js');
    f.commit('mark.refused', tx => {
      const ref = resumeRefusedRef(r2.round, 'vs-2');
      tx.apply({
        rows: [{
          ref,
          expectedVersion: 0,
          next: {
            version: 1,
            value: {
              attemptId: r2.round.attemptId,
              error: { code: 'NOT_FOUND', location: 'execution.resume.sessionMissing', correlationId: 'c', retry: 'none' },
              generation: 2,
              dispatchVersion: 0,
            },
          },
        }],
      });
    });
    const resetReceipt = await f.placement.handlers.get('occupancy.reset')!({
      protocolMajor: 1, commandId: 'reset-refused', method: 'occupancy.reset', target: raw,
      params: { occupancyGeneration: 1 },
    }, owner);
    expect(resetReceipt).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 2 } });
    expect(f.occupant(raw.roleId)).toMatchObject({ occupancyGeneration: 2, sessionReason: 'resumeRefused' });
    const s2 = f.occupant(raw.roleId).sessionId as string;
    expect(s2).not.toBe(s1);

    // Swapping to another account (altRef) WITHOUT mode STILL fails schema/command validation, and WITH mode='clear' records sessionReason='accountChanged'.
    const swapWithoutMode = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'swap-no-mode', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.altRef, scope: worldScope, occupancyGeneration: 2 },
    }, owner);
    expect(swapWithoutMode).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });

    const swapWithMode = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'swap-clear', method: 'occupancy.selectAgent', target: raw,
      expectedVersion: f.bindingVersion(raw.roleId, worldScope),
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.altRef, scope: worldScope, occupancyGeneration: 2, mode: 'clear' },
    }, owner);
    expect(swapWithMode).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 3 } });
    expect(f.occupant(raw.roleId)).toMatchObject({ occupancyGeneration: 3, accountRef: f.altRef, sessionReason: 'accountChanged' });
    expect(f.occupant(raw.roleId).sessionId).not.toBe(s2);
  });

  it('keeps RAW occupancy.current locked on world and prompt free of node rules while billing initiating node budget on node mail', async () => {
    const f = buildFixture();
    const raw: RoleAddress = { ...f.worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
    const worldScope = { scope: 'world' as const, worldId: f.worldAddr.worldId };

    // Create org + nodeA with secret rule and tight node budget (50 micros vs 30/round), plus world budget (1000 micros).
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

    f.commit('set.budgets', tx => {
      tx.apply(setBudget(tx, { kind: 'world', scopeId: f.worldAddr.worldId, currency: 'USD' }, 1000));
      tx.apply(setBudget(tx, { kind: 'node', scopeId: nodeAScope.scopeId, currency: 'USD' }, 75));
      tx.apply(setBudget(tx, { kind: 'node', scopeId: nodeBScope.scopeId, currency: 'USD' }, 1000));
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

    // RAW receives a nodeA mail: occupancy.current & workspace & prompt MUST stay on world, yet attempt/budget bill nodeA!
    f.post(raw, nodeAScope, 'raw-node-2');
    const r2 = f.beginRound(raw, 'raw-vs-2', 2)!;
    expect(r2.round.sessionId).toBe(rawSessionId);
    expect(r2.wake.request.resume?.vendorSessionId).toBe('raw-vs-1');
    expect(r2.wake.request.workspace).toEqual(office);
    expect(r2.wake.intent.roleInput!.scope).toEqual(worldScope);
    expect(r2.wake.intent.roleInput!.promptDigest).toBe(baselinePromptDigest);
    expect(f.occupant(raw.roleId)).toMatchObject({ scope: 'world', worldId: f.worldAddr.worldId, sessionId: rawSessionId });
    expect(f.occupant(raw.roleId)).not.toHaveProperty('scopeId');

    // Attempt and budget reservation charge initiating nodeA.
    const attempt2 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(r2.round.attemptId) as { value_json: string }).value_json));
    expect(attempt2.binding).toMatchObject({ scope: 'node', scopeId: nodeAScope.scopeId });
    r2.finish();

    const nodeALedger = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.ledger' AND id LIKE ?").get(`%"${nodeAScope.scopeId}"%`) as { value_json: string }).value_json));
    expect(Number(nodeALedger.used)).toBeGreaterThan(0);

    // Non-RAW role moving scope (nodeB -> nodeA) + workspace keeps sessionId and resumes vendor session!
    expect(await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1, commandId: 'pm-sel', method: 'occupancy.selectAgent', target: pmRole, expectedVersion: 0,
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: f.primaryRef, scope: nodeAScope, occupancyGeneration: 0 },
    }, owner)).toMatchObject({ status: 'applied' });
    f.post(pmRole, nodeBScope, 'pm-b1', repo);
    const pm1 = f.beginRound(pmRole, 'pm-vs-1', 1)!;
    pm1.finish();

    f.post(pmRole, nodeAScope, 'pm-a2', office);
    const pm2 = f.beginRound(pmRole, 'pm-vs-2', 2)!;
    expect(pm2.round.sessionId).toBe(pm1.round.sessionId);
    expect(pm2.wake.request.resume?.vendorSessionId).toBe('pm-vs-1');
    expect(pm2.wake.request.workspace).toEqual(office);
    expect(f.occupant(pmRole.roleId)).toMatchObject({ scope: 'node', scopeId: nodeAScope.scopeId, sessionId: pm1.round.sessionId });
    pm2.finish();

    // NodeA now spent 60 (> 50 limit): next nodeA mail to RAW is blocked by nodeA budget even though world budget is 1000!
    f.post(raw, nodeAScope, 'raw-node-3-over-limit');
    expect(f.beginRound(raw, 'raw-vs-3', 3)).toBeUndefined();
  });
});
