import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { appointCreatedRole } from '@rawdesk/command-runtime/organization-commands';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import {
  accountBindingChange,
  accountBindingRef,
  agentBindingRef,
  readAccountBinding,
  readAgentBinding,
  registerAccount,
  seatExecutionScope,
} from '@rawdesk/occupancy/accounts';
import type { ExecutionScope, RoleAddress } from '@rawdesk/contracts/base';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { explicitProfile, refreshExecutionConfig, selectLocalLogin } from '../../src/execution/account-config.js';
import { roleAgentBindings } from '../../src/execution/agent-commands.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { roleAgent } from '../../src/execution/role-agent.js';
import type { IdleRound } from '../../src/execution/round-preparation.js';
import { prepareMailWake } from '../../src/execution/wake.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../src/server.js';
import { host, office, owner } from '../support/world.js';

function createRawScopeEnv() {
  const root = mkdtempSync(join(tmpdir(), 'rd-raw-scope-'));
  const officeDir = join(root, 'office');
  const create = {
    method: 'organization.create',
    protocolMajor: 1,
    commandId: 'create-world',
    target: host,
    params: { workspace: office },
  } as const;
  const worldAddr = worldAddressFor(create, owner);
  const db = openWorldDatabase({ world: worldAddr, path: join(root, 'world.sqlite'), testSkipFullfsync: true });
  onTestFinished(() => {
    try { db.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const writer = worldTransactions(db, worldAddr);
  const handlers = mailHandlers(worldAddr, root);
  expect(execute(writer, create, owner, handlers('organization.create')).status).toBe('applied');

  const applyId = 'raw-scope-org';
  expect(execute(writer, {
    protocolMajor: 1,
    commandId: applyId,
    method: 'organization.apply',
    target: worldAddr,
    params: { requestId: applyId, steps: companyLikeApplySteps({ includeRawLink: true }) },
  }, owner, handlers('organization.apply')).status).toBe('applied');

  const ids = companyLikeIds(worldAddr.worldId, applyId);
  const raw: RoleAddress = { ...worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
  const lead: RoleAddress = { ...worldAddr, roleId: ids.leadId };
  const worldScope: ExecutionScope = { scope: 'world', worldId: worldAddr.worldId };
  const nodeScope: ExecutionScope = { scope: 'node', worldId: worldAddr.worldId, scopeId: ids.nodeId };

  writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...office, localPath: officeDir }]));
  const profile = {
    driverId: 'claude',
    executable: join(root, 'claude'),
    configDir: join(root, 'cfg-claude'),
    model: 'model-v1',
    driverVersion: 'drv-v1',
    currency: 'USD',
    estimatedMicros: 10,
    estimateSource: 'test',
    contextCapacity: { model: 'model-v1', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256 },
    windows: [{ windowId: 'w', reservedBps: 1 }],
    permissionMode: 'default',
  };
  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    accounts: { primary: profile },
    localAgents: [{
      name: 'claude',
      state: 'available',
      version: '1.0.0',
      executable: profile.executable,
      configDir: profile.configDir,
      registration: { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'primary' },
    }],
  }));
  refreshExecutionConfig(root);

  let accountRef = '';
  writer.commit({ method: 'seed.account', protocolMajor: 1, commandId: 'reg-1', target: worldAddr, params: {} }, owner, tx => {
    const res = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'primary' });
    tx.apply(res.changes);
    accountRef = res.result.accountRef;
    return { commandId: 'reg-1', status: 'applied' as const, commitSequence: tx.commitSequence, result: {} };
  });

  const commit = worldCommit(writer, worldAddr, owner);
  const options = {
    instance: host,
    endpoint: { instanceRoot: root, instanceId: host.instanceId },
    launch: 'engine-1',
    buildId: 'build-1',
    previous: [],
    build: { buildId: 'build-1', artifactDigest: '1'.repeat(64) },
  };
  const idle = new Map<string, IdleRound>();
  const noExternal = () => { throw Error('Unexpected service'); };
  const closeWorker = assignmentHandlers({ settingsFor: noExternal, sessions: { revoke: noExternal }, artifacts: { registered: noExternal } })['occupancy.close'];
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

  return {
    root, db, writer, handlers, commit, options, idle, placement, worldAddr, raw, lead, worldScope, nodeScope, accountRef,
  };
}

describe('built-in raw scope normalization', () => {
  it('normalizes raw onto world scope in shared helper while leaving non-raw scopes intact', () => {
    const world = { deviceId: 'd', instanceId: 'i', worldId: 'w-1' };
    const raw: RoleAddress = { ...world, roleId: 'raw' };
    const lead: RoleAddress = { ...world, roleId: 'lead-role' };
    const nodeScope: ExecutionScope = { scope: 'node', worldId: 'w-1', scopeId: 'n-1' };
    const worldScope: ExecutionScope = { scope: 'world', worldId: 'w-1' };

    expect(seatExecutionScope(raw, nodeScope)).toEqual(worldScope);
    expect(seatExecutionScope(raw, worldScope)).toEqual(worldScope);
    expect(seatExecutionScope(lead, nodeScope)).toEqual(nodeScope);
    expect(seatExecutionScope(lead, worldScope)).toEqual(worldScope);
  });

  it('normalizes node-scoped selectAgent writes for raw onto world, clears missing reminder, and keeps session on model change', async () => {
    const f = createRawScopeEnv();
    const select = f.placement.handlers.get('occupancy.selectAgent')!;

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'send-before-account',
      method: 'conversation.send',
      target: f.worldAddr,
      params: {
        ...f.nodeScope,
        conversationId: 'owner/raw',
        recipients: [f.raw],
        messageId: 'msg-before-account',
        body: 'check missing account notice',
        workspace: office,
      },
    }, owner, f.handlers('conversation.send')).status).toBe('received');

    expect(prepareRound({
      options: f.options, world: f.worldAddr, db: f.db, commit: f.commit, idle: f.idle, prepareWake: prepareMailWake,
    }, f.raw)).toBeUndefined();

    const missingId = JSON.stringify(['execution.accountMissing', null, BUILTIN_RAW_ROLE_ID]);
    expect(f.commit('read.missing', tx => tx.readRow({ domain: 'owner-inbox.item', id: missingId })?.value.status)).toBe('open');

    // Assigning RAW while passing a business node scope stores at world scope and clears the world reminder.
    const first = await select({
      protocolMajor: 1,
      commandId: randomUUID(),
      method: 'occupancy.selectAgent',
      target: f.raw,
      expectedVersion: 0,
      params: {
        scope: f.nodeScope,
        agent: { execution: host, driverId: 'claude' },
        model: 'model-v1',
        occupancyGeneration: 0,
      },
    }, owner);
    expect(first).toMatchObject({ status: 'applied', result: { state: 'selected', occupancyGeneration: 0 } });

    f.commit('check.rows', tx => {
      expect(readAccountBinding(tx, f.raw, f.worldScope)).toMatchObject({
        scope: f.worldScope,
        version: 1,
        selection: { accountRef: f.accountRef, model: 'model-v1' },
      });
      expect(readAgentBinding(tx, f.raw, f.worldScope)).toMatchObject({
        scope: f.worldScope,
        version: 1,
      });
      expect(tx.readRow(accountBindingRef(f.raw, f.nodeScope))).toBeUndefined();
      expect(tx.readRow(agentBindingRef(f.raw, f.nodeScope))).toBeUndefined();
      expect(tx.readRow({ domain: 'owner-inbox.item', id: missingId })?.value.status).toBe('resolved');
      expect(roleAgent(tx, f.raw, f.nodeScope)).toMatchObject({
        selectionScope: f.worldScope,
        version: 1,
      });
    });

    const bindings = roleAgentBindings(f.root, f.worldAddr, {
      watermark: watermark(f.db),
      events: [],
      rows: f.db.prepare('SELECT domain, id, version, commit_sequence, value_json FROM current_rows').all().map((row: any) => ({
        ref: { domain: String(row.domain), id: String(row.id) },
        row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
        commitSequence: Number(row.commit_sequence),
      })),
    }, f.nodeScope, true);
    expect(bindings.roles.find(r => r.role.roleId === BUILTIN_RAW_ROLE_ID)).toMatchObject({
      scope: f.worldScope,
      bindingVersion: 1,
      model: 'model-v1',
    });

    // Version check uses normalized world row even when called with a node scope.
    expect(await select({
      protocolMajor: 1,
      commandId: randomUUID(),
      method: 'occupancy.selectAgent',
      target: f.raw,
      expectedVersion: 0,
      params: {
        scope: f.nodeScope,
        agent: { execution: host, driverId: 'claude' },
        model: 'model-v1',
        occupancyGeneration: 0,
      },
    }, owner)).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });

    // Even when occupied at world scope, model-only change via node scope preserves sessionId.
    f.commit('seed.occupant', tx => {
      tx.apply(assignOccupant(tx, f.raw, {
        scope: f.worldScope.scope,
        worldId: f.worldScope.worldId,
        model: 'model-v1',
        execution: host,
        accountRef: f.accountRef,
        accountConfigVersion: '1',
        accountWindowIds: ['w'],
        driverVersion: 'drv-v1',
        grantVersion: 0,
        relationVersion: 1,
        ruleVersion: 0,
        settingsVersion: '1',
        sessionId: 'raw-session-1',
      }, 0));
    });

    const modelUpdate = await select({
      protocolMajor: 1,
      commandId: randomUUID(),
      method: 'occupancy.selectAgent',
      target: f.raw,
      expectedVersion: 1,
      params: {
        scope: f.nodeScope,
        agent: { execution: host, driverId: 'claude' },
        model: 'claude-opus-4-6',
        occupancyGeneration: 1,
      },
    }, owner);
    expect(modelUpdate).toMatchObject({
      status: 'applied',
      result: { state: 'active', sessionId: 'raw-session-1', occupancyGeneration: 1 },
    });

    f.commit('check.updated', tx => {
      expect(readAccountBinding(tx, f.raw, f.worldScope)).toMatchObject({
        scope: f.worldScope,
        version: 2,
        selection: { accountRef: f.accountRef, model: 'claude-opus-4-6' },
      });
      expect(tx.readRow(accountBindingRef(f.raw, f.nodeScope))).toBeUndefined();
    });

    // Unknown node scopeId is still normalized for raw (no new error), while non-raw roles still reject it.
    expect(await select({
      protocolMajor: 1,
      commandId: randomUUID(),
      method: 'occupancy.selectAgent',
      target: f.raw,
      expectedVersion: 2,
      params: {
        scope: { scope: 'node', worldId: f.worldAddr.worldId, scopeId: 'missing-node' },
        agent: { execution: host, driverId: 'claude' },
        model: 'model-v1',
        occupancyGeneration: 1,
      },
    }, owner)).toMatchObject({ status: 'applied' });

    expect(await select({
      protocolMajor: 1,
      commandId: randomUUID(),
      method: 'occupancy.selectAgent',
      target: f.lead,
      expectedVersion: 0,
      params: {
        scope: { scope: 'node', worldId: f.worldAddr.worldId, scopeId: 'missing-node' },
        agent: { execution: host, driverId: 'claude' },
        model: 'model-v1',
        occupancyGeneration: 0,
      },
    }, owner)).toMatchObject({ status: 'failed', error: { code: 'NOT_FOUND' } });
  });

  it('normalizes direct occupancy and appointment binding helpers for raw onto world scope', () => {
    const f = createRawScopeEnv();
    f.commit('helper.normalize', tx => {
      const change = accountBindingChange({
        role: f.raw,
        scope: f.nodeScope,
        selection: { accountRef: f.accountRef, model: 'model-v1' },
        version: 1,
        occupancyGeneration: 0,
      });
      expect(change.rows[0]?.ref).toEqual(accountBindingRef(f.raw, f.worldScope));
      expect(change.rows[0]?.next.value).toMatchObject({ scope: f.worldScope });

      const appointed = appointCreatedRole(tx, 'cmd-appoint', f.raw, f.nodeScope, { accountRef: f.accountRef }, 0);
      expect('error' in appointed).toBe(false);
      if (!('error' in appointed)) {
        expect(appointed.rows[0]?.ref).toEqual(accountBindingRef(f.raw, f.worldScope));
        tx.apply(appointed);
      }
      expect(readAccountBinding(tx, f.raw, f.worldScope)).toMatchObject({ scope: f.worldScope, version: 1 });
      expect(tx.readRow(accountBindingRef(f.raw, f.nodeScope))).toBeUndefined();
    });
  });
});
