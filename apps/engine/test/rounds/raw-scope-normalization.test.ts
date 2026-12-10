import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { appointCreatedRole } from '@rawdesk/command-runtime/organization-commands';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import {
  accountBindingChange,
  accountBindingRef,
  readAccountBinding,
  registerAccount,
  seatExecutionScope,
} from '@rawdesk/occupancy/accounts';
import type { ExecutionScope, RoleAddress } from '@rawdesk/contracts/base';
import type { AgentBindings } from '@rawdesk/contracts/harness';
import type { SystemMessagePage } from '@rawdesk/contracts/owner';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { explicitProfile, refreshExecutionConfig, selectLocalLogin } from '../../src/execution/account-config.js';
import { agentReaders, worldAgentProfiles } from '../../src/execution/agent-commands.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../src/server.js';
import { host, office, owner } from '../support/world.js';

function createRawScopeEnv(agentState: 'available' | 'loginRequired' = 'available') {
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
      state: agentState,
      authenticated: agentState === 'available',
      version: '1.0.0',
      executable: profile.executable,
      configDir: profile.configDir,
      registration: { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'primary' },
      ...(agentState === 'loginRequired' && {
        observation: { accountRef: 'primary', state: 'loginRequired', observedAtMs: 1000, sourceRef: 'scan/1' },
      }),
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
    root, db, writer, handlers, commit, options, placement, worldAddr, raw, lead, worldScope, nodeScope, accountRef,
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

  it('normalizes an unknown node scope for raw on occupancy.selectAgent while returning NOT_FOUND for non-raw roles', async () => {
    const f = createRawScopeEnv();
    const select = f.placement.handlers.get('occupancy.selectAgent')!;
    const missingNode: ExecutionScope = { scope: 'node', worldId: f.worldAddr.worldId, scopeId: 'missing-node' };

    expect(await select({
      protocolMajor: 1,
      commandId: randomUUID(),
      method: 'occupancy.selectAgent',
      target: f.raw,
      expectedVersion: 0,
      params: {
        scope: missingNode,
        agent: { execution: host, driverId: 'claude' },
        model: 'model-v1',
        occupancyGeneration: 0,
      },
    }, owner)).toMatchObject({ status: 'applied', result: { state: 'selected', occupancyGeneration: 0 } });

    const signal = new AbortController().signal;
    const read = snapshotReader(f.db);
    const reader = agentReaders(f.options)['agents.bindings']!;
    const bindings = (await reader({
      method: 'agents.bindings', protocolMajor: 1, target: f.worldAddr, commandId: 'read-bindings', params: { scope: missingNode },
    }, { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => read(q) }) })[Symbol.asyncIterator]().next()).value as AgentBindings;
    expect(bindings.roles.find(r => r.role.roleId === BUILTIN_RAW_ROLE_ID)).toMatchObject({
      scope: f.worldScope,
      bindingVersion: 1,
      selection: { accountRef: f.accountRef, model: 'model-v1' },
    });

    expect(await select({
      protocolMajor: 1,
      commandId: randomUUID(),
      method: 'occupancy.selectAgent',
      target: f.lead,
      expectedVersion: 0,
      params: {
        scope: missingNode,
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
      expect(readAccountBinding(tx, f.raw, f.nodeScope)).toBeUndefined();
    });
  });

  it('attributes discovered login failures for raw with queued node-scoped mail onto world scope', async () => {
    const f = createRawScopeEnv('loginRequired');
    const select = f.placement.handlers.get('occupancy.selectAgent')!;
    expect(await select({
      protocolMajor: 1,
      commandId: randomUUID(),
      method: 'occupancy.selectAgent',
      target: f.raw,
      expectedVersion: 0,
      params: {
        scope: f.nodeScope,
        agent: { execution: host, driverId: 'claude' },
        loginRef: f.accountRef,
        occupancyGeneration: 0,
      },
    }, owner)).toMatchObject({ status: 'applied' });

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'send-node-mail-to-raw',
      method: 'conversation.send',
      target: f.worldAddr,
      params: {
        ...f.nodeScope,
        conversationId: 'owner/raw',
        recipients: [f.raw],
        messageId: 'msg-node-mail-to-raw',
        body: 'check login notice scope',
        workspace: office,
      },
    }, owner, f.handlers('conversation.send')).status).toBe('received');

    const profiles = worldAgentProfiles(f.options, f.db, f.commit, () => true, () => {});
    try {
      profiles.rescanned();
    } finally {
      profiles.close();
    }

    const read = snapshotReader(f.db);
    const sys = readWorldView(f.db, {
      world: f.worldAddr,
      readRow: ref => read({ domains: [ref.domain] }).rows.find(r => r.ref.id === ref.id)?.row,
    }, {
      request: { protocolMajor: 1, method: 'system.messages', commandId: 'read-sys', target: f.worldAddr, params: {} },
      caller: owner,
      trustedOwner: true,
    }) as SystemMessagePage;
    const loginNotice = sys.messages.find(m => m.kind === 'execution.ACCOUNT_LOGIN_REQUIRED' && m.sourceRole?.roleId === BUILTIN_RAW_ROLE_ID);
    expect(loginNotice).toMatchObject({
      kind: 'execution.ACCOUNT_LOGIN_REQUIRED',
      scope: 'world',
      state: 'active',
    });
    expect(loginNotice?.scopeId).toBeUndefined();
  });
});
