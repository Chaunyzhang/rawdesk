import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import { ledgerId, limitTargetId } from '@rawdesk/budget/limits';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { createBudgetPort, settleRound } from '@rawdesk/command-runtime/admit-round';
import { execute } from '@rawdesk/command-runtime/execute';
import type { ExecutionScope, RoleAddress } from '@rawdesk/contracts/base';
import { registerAccount, accountBindingChange } from '@rawdesk/occupancy/accounts';
import { accountStatusRef } from '@rawdesk/occupancy/account-status';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { refreshExecutionConfig, windowsForAccount, type ExecutionConfig } from '../../src/execution/account-config.js';
import { accountProfileSnapshotRef } from '../../src/execution/account-recovery.js';
import { reportWithApprovals } from '../../src/execution/approval-commands.js';
import { confirmTree, consumeOpenPermit, prepareDispatch } from '../../src/execution/dispatch.js';
import { ingestReport } from '../../src/execution/ingest.js';
import { interventionMailHandler } from '../../src/execution/intervene.js';
import { remoteProfile } from '../../src/execution/peer-placement.js';
import { worldPlacement } from '../../src/execution/placement.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { drivePeerRound } from '../../src/execution/round-admission.js';
import { preparePeerInput, type IdleRound } from '../../src/execution/round-preparation.js';
import { settingsFor as roundSettingsFor } from '../../src/execution/round-config.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { prepareAdoption } from '../../src/execution/vendor-turn.js';
import { prepareMailWake, put, refreshWake } from '../../src/execution/wake.js';
import { sessionReadContext, worldReaders } from '../../src/runtime/readers.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../src/server.js';
import { host, office, owner, repo } from '../support/world.js';

function claudeEnv() {
  const root = mkdtempSync(join(tmpdir(), 'rd-win-brake-'));
  const create = { method: 'organization.create', protocolMajor: 1, commandId: 'create-world', target: host, params: { workspace: office } } as const;
  const worldAddr = worldAddressFor(create, owner);
  const db = openWorldDatabase({ world: worldAddr, path: join(root, 'world.sqlite'), testSkipFullfsync: true });
  onTestFinished(() => {
    try { db.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const writer = worldTransactions(db, worldAddr);
  const handlers = mailHandlers(worldAddr, root);
  expect(execute(writer, create, owner, handlers('organization.create')).status).toBe('applied');
  const commit = worldCommit(writer, worldAddr, owner);
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'engine-1',
    buildId: 'build-1', previous: [], build: { buildId: 'build-1', artifactDigest: '1'.repeat(64) } };
  writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([
    { ...office, localPath: join(root, 'office') },
    { ...repo, localPath: join(root, 'repo') },
  ]));
  const baseProfile = {
    driverId: 'claude', executable: join(root, 'claude'), configDir: join(root, 'cfg-a'),
    model: 'claude-sonnet', driverVersion: 'drv-1', currency: 'USD', estimatedMicros: 1, estimateSource: 'test',
    contextCapacity: { model: 'claude-sonnet', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256 },
    windows: [], permissionMode: 'default',
  };
  const accounts = { a: baseProfile, b: { ...baseProfile, configDir: join(root, 'cfg-b') },
    api: { ...baseProfile, configDir: join(root, 'cfg-api') } };
  const localAgents = [
    { name: 'claude', state: 'available' as const, version: '1.0.0', executable: baseProfile.executable, configDir: baseProfile.configDir,
      registration: { execution: host, driverId: 'claude', authMode: 'subscription' as const, configRef: 'a' } },
    { name: 'claude', state: 'available' as const, version: '1.0.0', executable: baseProfile.executable, configDir: join(root, 'cfg-b'),
      registration: { execution: host, driverId: 'claude', authMode: 'subscription' as const, configRef: 'b' } },
    { name: 'claude', state: 'available' as const, version: '1.0.0', executable: baseProfile.executable, configDir: join(root, 'cfg-api'),
      registration: { execution: host, driverId: 'claude', authMode: 'apiKey' as const, configRef: 'api' } },
  ];
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts, localAgents }));
  refreshExecutionConfig(root);

  let accountA = '', accountB = '', accountApi = '';
  commit('seed.accounts', tx => {
    const ra = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'a' });
    tx.apply(ra.changes);
    accountA = ra.result.accountRef;
    const rb = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'b' });
    tx.apply(rb.changes);
    accountB = rb.result.accountRef;
    const rc = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'apiKey', configRef: 'api' });
    tx.apply(rc.changes);
    accountApi = rc.result.accountRef;
  });

  const raw: RoleAddress = { ...worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
  const worldScope = { scope: 'world' as const, worldId: worldAddr.worldId };
  const link = { local: host, peer: host, engineLaunchId: options.launch, connectionGeneration: 1 };
  const idle = new Map();

  function selectAccount(role: RoleAddress, accountRef: string, version: number) {
    commit('test.select', tx => {
      tx.apply(accountBindingChange({ role, scope: worldScope, version, occupancyGeneration: 0,
        selection: { accountRef, driverId: 'claude', model: 'claude-sonnet' } }));
    });
  }

  const send = interventionMailHandler(handlers('conversation.send'));
  function post(role: RoleAddress, id: string, workspace?: typeof office, scope: ExecutionScope = worldScope) {
    expect(execute(writer, {
      protocolMajor: 1, commandId: id, method: 'conversation.send', target: worldAddr,
      params: { ...scope, conversationId: 'owner/' + role.roleId, recipients: [role], messageId: id, body: id, ...(workspace && { workspace }) },
    }, owner, send).status).toBe('received');
  }

  function setWindowLimit(accountRef: string, windowId: string, limit: number, commandId: string, expectedVersion = 0) {
    const scope = { kind: 'accountWindow' as const, scopeId: accountRef, windowId };
    commit('test.setLimit', tx => {
      tx.apply(createBudgetPort().setLimit(tx, { scope, limit }, {
        operation: 'budget.setLimit', targetId: limitTargetId(scope), targetVersion: expectedVersion,
        decisionId: commandId, commandId, controlId: 'owner', challengeId: 'ch/' + commandId,
        operationDigest: 'a'.repeat(64), decidedAtMs: 1,
      }));
    });
  }

  const snap = snapshotReader(db);
  const budgetReader = worldReaders({ instance: host, launch: 'unit' } as never, { localOwner: () => true } as never, {} as never)['budget.read']!;
  async function readBudgetState(accountRef: string) {
    const cmd = {
      protocolMajor: 1 as const, commandId: 'read-' + accountRef, method: 'budget.read' as const, target: worldAddr,
      params: { scope: 'world' as const, worldId: worldAddr.worldId, accountRef, includeAccountLimits: true },
    };
    const ctx = { ...sessionReadContext(worldAddr, async query => snap(query)), caller: owner };
    for await (const view of budgetReader(cmd, ctx)) return view as { accountWindows: unknown[] };
    throw new Error('No budget.read result');
  }

  function openAndDispatch(role: RoleAddress) {
    const budget = createBudgetPort();
    const wake = prepareRound({
      options, world: worldAddr, db, commit, idle,
      prepareWake: prepareMailWake,
    }, role);
    if (!wake) return undefined;
    const round = wake.intent.round;
    const target = { round, vendorSessionId: 'vs/' + round.attemptId, vendorConnectionGeneration: 1 };
    const dispatch = commit('test.dispatch', tx => prepareDispatch(tx, wake.intent, link, options.buildId))!;
    commit('test.openV2', tx => {
      confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree: dispatch.frame.tree,
        header: { ...dispatch.challenge.header, sender: dispatch.challenge.header.receiver, receiver: dispatch.challenge.header.sender },
        challenge: dispatch.challenge.challenge, bootId: 'boot', executableDigest: 'a'.repeat(64),
        fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 101, parentPid: 99, processGroupId: 99, startedAtUnixMicros: 2 },
        proxy: { pid: 99, parentPid: 1, processGroupId: 99, startedAtUnixMicros: 1 } });
      consumeOpenPermit(tx, budget, dispatch.frame.permit);
      ingestReport(db, tx, budget, link, dispatch.frame.tree, {
        kind: 'driver.roundOpenedV2', target, openRequestId: dispatch.frame.header.requestId, sourceRef: 'opened/' + round.attemptId,
        header: { ...dispatch.frame.header, requestId: 'open-v2/' + round.attemptId },
        workspaceIdentity: { workspace: dispatch.frame.workspace, volumeId: 'v', fileId: 'f' },
        session: { tree: dispatch.frame.tree, driverLaunchId: 'dl-1', vendorInstanceId: 'vi-1' },
        runtime: { driverId: 'claude', platform: process.platform, authMode: 'subscription', execution: host,
          actualDriverVersion: dispatch.frame.permit.binding.driverVersion, configurationDigest: wake.configuration,
          accountRef: dispatch.frame.permit.binding.accountRef, accountConfigVersion: dispatch.frame.permit.binding.accountConfigVersion },
      });
    });
    return { wake, round, dispatch, target, budget };
  }

  return { root, worldAddr, db, writer, commit, handlers, options, idle, raw, worldScope, link, accountA, accountB, accountApi,
    selectAccount, post, setWindowLimit, readBudgetState, openAndDispatch };
}

it('enforces Claude percentage brake when execution.json starts with empty windows', async () => {
  const e = claudeEnv();
  e.selectAccount(e.raw, e.accountA, 1);
  e.setWindowLimit(e.accountA, 'five_hour', 5000, 'limit-50');

  e.post(e.raw, 'm1');
  const r1 = e.openAndDispatch(e.raw)!;
  expect(r1).toBeDefined();
  expect(r1.dispatch.frame.permit.binding.accountWindowIds).toEqual(['five_hour']);

  const readings = [
    { accountRef: e.accountA, windowId: 'five_hour', usedBps: 9500, basis: { kind: 'reported' as const, sourceRef: 'rl-1', observedAtMs: 2000 } },
    { accountRef: e.accountA, windowId: 'seven_day', usedBps: 8800, basis: { kind: 'reported' as const, sourceRef: 'rl-1', observedAtMs: 2000 } },
  ];
  const header = (requestId: string) => ({ ...r1.dispatch.frame.header, requestId });
  e.commit('r1.liveUsageAndState', tx => {
    const session = { tree: r1.dispatch.frame.tree, driverLaunchId: 'dl-1', vendorInstanceId: 'vi-1' };
    ingestReport(e.db, tx, r1.budget, e.link, r1.dispatch.frame.tree, {
      kind: 'driver.meterReading', header: header('meter-1'), session, target: r1.target,
      usage: {
        parentInclusion: 'independent', meterSequence: 1, rawSourceId: 'raw-1',
        reading: { consumptionId: r1.dispatch.frame.permit.consumptionId, sourceId: 'usage-r1', model: 'claude-sonnet',
          tokens: {}, accountWindows: readings, basis: { kind: 'reported', sourceRef: 'rl-1', observedAtMs: 2000 } },
      },
    });
    reportWithApprovals(e.db, tx, r1.budget, e.link, r1.dispatch.frame.tree, {
      kind: 'driver.accountState', header: header('acct-1'), target: r1.target,
      session,
      account: { accountRef: e.accountA, state: 'available', observedAtMs: 2500, sourceRef: 'rl-state-1', windows: readings },
    });
  });
  e.commit('r1.terminal', tx => {
    tx.apply(settleRound(tx, r1.budget, r1.dispatch.frame.permit.consumptionId, {
      kind: 'driver.terminal', header: header('term-1'), target: r1.target, state: 'completed', sourceRef: 'term-1',
      reading: { consumptionId: r1.dispatch.frame.permit.consumptionId, sourceId: 'usage-r1', model: 'claude-sonnet',
        tokens: {}, accountWindows: readings, basis: { kind: 'reported', sourceRef: 'rl-1', observedAtMs: 2000 } },
    }));
    refreshWake(e.db, tx, e.raw);
  });

  const snapshot = await e.readBudgetState(e.accountA);
  expect(snapshot.accountWindows).toEqual([
    expect.objectContaining({ scope: { kind: 'accountWindow', scopeId: e.accountA, windowId: 'five_hour' }, used: 9500, reserved: 0, limit: 5000 }),
    expect.objectContaining({ scope: { kind: 'accountWindow', scopeId: e.accountA, windowId: 'seven_day' }, used: 8800, reserved: 0 }),
  ]);
  const alerts = e.db.prepare("SELECT value_json ->> '$.itemId' AS itemId FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.kind'='budget.alert'")
    .all().map(r => (JSON.parse(String(r.itemId)) as unknown[]).at(-1)).sort((a, b) => Number(a) - Number(b));
  expect(alerts).toEqual([80, 100]);

  // Round 2 must be blocked by the 50% limit even though execution.json still lists windows: [].
  e.post(e.raw, 'm2');
  expect(e.openAndDispatch(e.raw)).toBeUndefined();

  // Raising the limit above 95% admits Round 2 and preserves the existing session via hotReload.
  e.setWindowLimit(e.accountA, 'five_hour', 10000, 'limit-100', 1);
  const r2 = e.openAndDispatch(e.raw)!;
  expect(r2).toBeDefined();
  expect(r2.round.sessionId).toBe(r1.round.sessionId);
  expect(r2.dispatch.frame.permit.binding.accountWindowIds).toEqual(['five_hour', 'seven_day']);
});

it('records newly discovered windows on live accountState without initial limits, survives 429 cooldown, and isolates account switches', () => {
  const e = claudeEnv();
  e.selectAccount(e.raw, e.accountA, 1);
  e.post(e.raw, 'm1');
  const r1 = e.openAndDispatch(e.raw)!;
  expect(r1.dispatch.frame.permit.binding.accountWindowIds).toEqual([]);

  const header = (requestId: string) => ({ ...r1.dispatch.frame.header, requestId });
  e.commit('r1.liveAccountState', tx => {
    reportWithApprovals(e.db, tx, r1.budget, e.link, r1.dispatch.frame.tree, {
      kind: 'driver.accountState', header: header('acct-live'), target: r1.target,
      session: { tree: r1.dispatch.frame.tree, driverLaunchId: 'dl-1', vendorInstanceId: 'vi-1' },
      account: {
        accountRef: e.accountA, state: 'available', observedAtMs: 1500, sourceRef: 'rl-live',
        windows: [{ accountRef: e.accountA, windowId: 'five_hour', usedBps: 9200, basis: { kind: 'reported', sourceRef: 'rl-live', observedAtMs: 1500 } }],
      },
    });
    // A subsequent 429 cooldown report with no windows preserves the previously observed window readings.
    reportWithApprovals(e.db, tx, r1.budget, e.link, r1.dispatch.frame.tree, {
      kind: 'driver.accountState', header: header('acct-429'), target: r1.target,
      session: { tree: r1.dispatch.frame.tree, driverLaunchId: 'dl-1', vendorInstanceId: 'vi-1' },
      account: { accountRef: e.accountA, state: 'cooldown', retryAtMs: 9999, observedAtMs: 3000, sourceRef: '429-no-win' },
    });
  });

  expect(JSON.parse(String(e.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.ledger' AND id=?")
    .get(ledgerId({ kind: 'accountWindow', scopeId: e.accountA, windowId: 'five_hour' }))!.value_json)))
    .toMatchObject({ used: 9200, reserved: 0 });

  e.setWindowLimit(e.accountA, 'five_hour', 5000, 'late-limit');
  // A second role sharing accountA is blocked immediately while Round 1 is still running.
  const peerRole: RoleAddress = { ...e.worldAddr, roleId: companyLikeIds(e.worldAddr.worldId, 'org-concurrent').executorId };
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'org-conc', method: 'organization.apply', target: e.worldAddr,
    params: { requestId: 'org-concurrent', steps: companyLikeApplySteps({ includeRawLink: true }) },
  }, owner, e.handlers('organization.apply')).status).toBe('applied');
  e.selectAccount(peerRole, e.accountA, 1);
  e.post(peerRole, 'conc-blocked');
  expect(e.openAndDispatch(peerRole)).toBeUndefined();

  // Live Round 1 finishes without disturbance even though accountA crossed its 50% owner limit.
  e.commit('r1.close', tx => {
    tx.apply(settleRound(tx, r1.budget, r1.dispatch.frame.permit.consumptionId, {
      kind: 'driver.terminal', header: header('term-close'), target: r1.target, state: 'completed', sourceRef: 'term-close',
      reading: {
        consumptionId: r1.dispatch.frame.permit.consumptionId, sourceId: 'term-close-usage', model: 'claude-sonnet', tokens: {},
        accountWindows: [{ accountRef: e.accountA, windowId: 'five_hour', usedBps: 9200, basis: { kind: 'reported', sourceRef: 'rl-live', observedAtMs: 1500 } }],
        basis: { kind: 'reported', sourceRef: 'rl-live', observedAtMs: 1500 },
      },
    }));
    refreshWake(e.db, tx, e.raw);
  });

  e.post(e.raw, 'blocked-on-a');
  expect(e.openAndDispatch(e.raw)).toBeUndefined();

  // Switching the role to account B (also empty execution.json windows) bypasses A's stopped brake and uses a fresh session.
  e.selectAccount(e.raw, e.accountB, 2);
  const r2 = e.openAndDispatch(e.raw)!;
  expect(r2).toBeDefined();
  expect(r2.round.sessionId).not.toBe(r1.round.sessionId);
  expect(r2.dispatch.frame.permit.binding.accountRef).toBe(e.accountB);
});

it('merges observed and limited windows for remote peers and stops knownPeerBrake before connecting', async () => {
  const e = claudeEnv();
  const remoteExec = { deviceId: 'linux-peer', instanceId: 'peer-1' };
  const ids = companyLikeIds(e.worldAddr.worldId, 'org-remote');
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'org-apply', method: 'organization.apply', target: e.worldAddr,
    params: { requestId: 'org-remote', steps: companyLikeApplySteps({ includeRawLink: true }) },
  }, owner, e.handlers('organization.apply')).status).toBe('applied');
  const remoteRole: RoleAddress = { ...e.worldAddr, roleId: ids.executorId };
  const nodeScope = { scope: 'node' as const, worldId: e.worldAddr.worldId, scopeId: ids.nodeId };
  const peerWorkspace = { ownerDeviceId: remoteExec.deviceId, rootId: 'builds', relativePath: '.' };

  let remoteAccount = '';
  e.commit('seed.remote', tx => {
    const subject = { peer: { address: remoteExec, fingerprint: 'a'.repeat(64), mode: 'executor' as const,
      allowedWorlds: [e.worldAddr] }, connectionGeneration: 1 };
    put(tx, trustRef(remoteExec), { ...subject, paired: true, decisionId: 'pair' });
    const reg = registerAccount(tx, { execution: remoteExec, driverId: 'claude', authMode: 'subscription', configRef: 'remote-a' });
    tx.apply(reg.changes);
    remoteAccount = reg.result.accountRef;
    tx.apply(accountBindingChange({ role: remoteRole, scope: nodeScope, version: 1, occupancyGeneration: 0,
      selection: { accountRef: remoteAccount, driverId: 'claude', model: 'claude-sonnet' } }));
    put(tx, accountStatusRef(remoteAccount), {
      accountRef: remoteAccount, state: 'available', sourceRef: 'peer-status', observedAtMs: 500,
      windows: [{ accountRef: remoteAccount, windowId: 'five_hour', usedBps: 4000, basis: { kind: 'reported', sourceRef: 'peer-status', observedAtMs: 500 } }],
    });
  });

  // Remote executor describes empty windows: [], yet world's remoteProfile & preparePeerInput still bind five_hour.
  e.commit('prepare.remote', tx => {
    const reg = tx.readRow({ domain: 'occupancy.account', id: remoteAccount })!.value as Parameters<typeof remoteProfile>[6];
    const profile = remoteProfile(e.db, tx, remoteRole, 'cmd-remote', remoteExec,
      { accountRef: remoteAccount, driverId: 'claude', model: 'claude-sonnet' }, reg, peerWorkspace);
    expect('error' in profile).toBe(false);
    if ('error' in profile) return;
    expect(profile.accountWindowIds).toEqual(['five_hour']);

    const input = settingsFor(tx, remoteRole, { scope: nodeScope, workspace: peerWorkspace });
    const seatSettings = roundSettingsFor(remoteExec, {
      accountRef: remoteAccount, accountConfigVersion: '1', model: 'claude-sonnet', driverVersion: 'drv-1',
      currency: 'USD', estimatedMicros: 1, estimateSource: 'peer', windows: [], executable: '', configDir: '',
    } as ExecutionConfig, 1, 1);
    prepareRoleSession(e.db, tx, remoteRole, input, seatSettings, { hotReload: true, selectedModel: 'claude-sonnet' });
    const seat = tx.readRow({ domain: 'occupancy.current', id: remoteRole.roleId })!.value as Parameters<typeof preparePeerInput>[4];
    expect(seat.accountWindowIds).toEqual([]);

    const link = {
      execution: remoteExec, accountRef: remoteAccount, world: e.worldAddr, trustVersion: 1, engineLaunchId: 'e1',
      connectionGeneration: 1, commandVersions: { 'execution.openRound': 1 }, driverVersion: 'drv-1',
      subject: { peer: { address: remoteExec, fingerprint: 'a'.repeat(64), mode: 'executor' as const, allowedWorlds: [e.worldAddr] }, connectionGeneration: 1 },
      estimate: { estimatedMicros: 1, windows: [] },
    } as never;
    const prepared = preparePeerInput(e.db, tx, remoteRole, link, seat, { scope: nodeScope, workspace: peerWorkspace });
    expect(prepared?.windows).toEqual([{ windowId: 'five_hour', reservedBps: 1 }]);
    expect(tx.readRow({ domain: 'occupancy.current', id: remoteRole.roleId })!.value.accountWindowIds).toEqual(['five_hour']);
  });

  // Set limit below current usage (9500 >= 5000), fire 100% alert via observeWindows, and confirm knownPeerBrake stops before connecting.
  e.setWindowLimit(remoteAccount, 'five_hour', 5000, 'remote-limit');
  e.commit('remote.overLimit', tx => {
    const budget = createBudgetPort();
    tx.apply(budget.observeWindows(tx, remoteAccount, [
      { accountRef: remoteAccount, windowId: 'five_hour', usedBps: 9500, basis: { kind: 'reported', sourceRef: 'peer-hi', observedAtMs: 900 } },
    ], {
      role: remoteRole, worldId: nodeScope.worldId, scope: 'node', scopeId: nodeScope.scopeId,
      intentId: 'remote-i1', consumptionId: 'round/remote-1', sourceId: 'peer-hi',
    }));
    // Even if the seat started before five_hour was known (seat.accountWindowIds: []), knownPeerBrake still sees the window.
    const seatRow = tx.readRow({ domain: 'occupancy.current', id: remoteRole.roleId })!.value;
    put(tx, { domain: 'occupancy.current', id: remoteRole.roleId }, { ...seatRow, accountWindowIds: [] });
  });
  e.post(remoteRole, 'peer-m1', undefined, nodeScope);
  let attemptedPeerConnect = false;
  const result = await drivePeerRound({
    world: e.worldAddr, db: e.db, commit: e.commit, options: e.options,
    state: { active: true, closing: false, relinquished: false },
    peer: { connect: () => { attemptedPeerConnect = true; throw new Error('must not dial braked peer'); } } as never,
    prepareWake: (d, t, b, r) => prepareMailWake(d, t, b, r),
  }, remoteRole);
  expect(result).toBe('handled');
  expect(attemptedPeerConnect).toBe(false);
});

it('preserves seat windows across summary handoffs, vendor adoptions, local placement, and apiKey isolation', async () => {
  const e = claudeEnv();
  const ids = companyLikeIds(e.worldAddr.worldId, 'org-handoff');
  expect(execute(e.writer, {
    protocolMajor: 1, commandId: 'org-h', method: 'organization.apply', target: e.worldAddr,
    params: { requestId: 'org-handoff', steps: companyLikeApplySteps({ includeRawLink: true }) },
  }, owner, e.handlers('organization.apply')).status).toBe('applied');
  const lead: RoleAddress = { ...e.worldAddr, roleId: ids.leadId };
  const coord: RoleAddress = { ...e.worldAddr, roleId: ids.coordinatorId };

  e.setWindowLimit(e.accountA, 'five_hour', 8000, 'sum-limit');
  const noExternal = () => { throw Error('Unexpected service'); };
  const closeWorker = assignmentHandlers({ settingsFor: noExternal, sessions: { revoke: noExternal }, artifacts: { registered: noExternal } })['occupancy.close'];
  const placement = worldPlacement({
    db: e.db, writer: e.writer, commit: e.commit, options: e.options,
    closeWorker, committed: { postMessage() {} },
    schedule: () => {}, toolDescriptions: () => '', liveControls: new Map(), idle: e.idle, profilesChanged: () => {},
  });

  // Initial local placement resolveTarget includes five_hour despite windows: [].
  expect(await placement.handlers.get('occupancy.selectAgent')!({
    protocolMajor: 1, commandId: 'sel-raw', method: 'occupancy.selectAgent', target: e.raw, expectedVersion: 0,
    params: { agent: { execution: host, driverId: 'claude' }, loginRef: e.accountA, scope: e.worldScope, occupancyGeneration: 0, model: 'claude-sonnet' },
  }, owner)).toMatchObject({ status: 'applied' });

  e.post(e.raw, 'setup-r1');
  const r1 = e.openAndDispatch(e.raw)!;
  expect(r1.dispatch.frame.permit.binding.accountWindowIds).toEqual(['five_hour']);
  e.commit('r1.fin', tx => {
    tx.apply(settleRound(tx, r1.budget, r1.dispatch.frame.permit.consumptionId, {
      kind: 'driver.terminal', header: { ...r1.dispatch.frame.header, requestId: 'fin-1' }, target: r1.target,
      state: 'completed', sourceRef: 'fin-1',
    }));
    refreshWake(e.db, tx, e.raw);
  });
  e.idle.set(e.raw.roleId, { tree: r1.dispatch.frame.tree, generation: 1, proxyHeader: r1.dispatch.challenge.header,
    configuration: r1.wake.configuration, systemPrompt: r1.wake.systemPrompt, through: 0, cliSecret: 'sec', occupancyGeneration: 1 } as IdleRound);

  // Trigger summary handoff while seat already binds ['five_hour'] and execution.json has windows: [].
  const bVer = e.db.prepare("SELECT version FROM current_rows WHERE domain='occupancy.agentBinding' AND id=?")
    .get(JSON.stringify([e.raw.roleId, 'world', null])) as { version: number };
  expect(await placement.handlers.get('occupancy.selectAgent')!({
    protocolMajor: 1, commandId: 'sum-1', method: 'occupancy.selectAgent', target: e.raw, expectedVersion: bVer.version,
    params: { agent: { execution: host, driverId: 'claude' }, loginRef: e.accountB, scope: e.worldScope, occupancyGeneration: 1, mode: 'summary' },
  }, owner)).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
  const sumWake = prepareRound({ options: e.options, world: e.worldAddr, db: e.db, commit: e.commit, idle: e.idle, prepareWake: prepareMailWake }, e.raw)!;
  expect(sumWake.intent.round.attemptId).toBeTruthy();

  // Verify prepareAdoption preserves seat.accountWindowIds on an already-bound Claude seat (windows: []).
  e.selectAccount(coord, e.accountA, 1);
  e.post(coord, 'coord-r1');
  const rc = e.openAndDispatch(coord)!;
  e.commit('rc.fin', tx => {
    tx.apply(settleRound(tx, rc.budget, rc.dispatch.frame.permit.consumptionId, {
      kind: 'driver.terminal', header: { ...rc.dispatch.frame.header, requestId: 'fin-c1' }, target: rc.target,
      state: 'completed', sourceRef: 'fin-c1',
    }));
    refreshWake(e.db, tx, coord);
  });
  e.idle.set(coord.roleId, { tree: rc.dispatch.frame.tree, generation: 1, proxyHeader: rc.dispatch.challenge.header,
    configuration: rc.wake.configuration, systemPrompt: rc.wake.systemPrompt, through: 0, cliSecret: 'sec', occupancyGeneration: 1 } as IdleRound);
  e.commit('adopt.turn', tx => {
    const reg = tx.readRow({ domain: 'occupancy.account', id: e.accountA })!.value;
    const snap = { account: reg, accountRef: e.accountA, accountConfigVersion: '1', configDir: join(e.root, 'cfg-a') };
    put(tx, accountProfileSnapshotRef({ accountRef: e.accountA, accountConfigVersion: '1' }), { contents: canonicalOwnerJSON(snap) });
    const session = { tree: rc.dispatch.frame.tree, driverLaunchId: 'dl-1', vendorInstanceId: 'vi-1' };
    put(tx, { domain: 'execution.hostCommands', id: rc.dispatch.frame.tree.launchId }, { tree: rc.dispatch.frame.tree, driverLaunchId: 'dl-1', link: e.link, capabilities: {} });
    ingestReport(e.db, tx, rc.budget, e.link, rc.dispatch.frame.tree, {
      kind: 'driver.vendorTurn', header: { ...rc.dispatch.frame.header, requestId: 'vt-1' }, session, target: rc.target,
      vendorTurnId: 'vt-1', event: 'started', cause: { taskIds: ['t1'], runIds: ['t1'] }, sourceRef: 'vt-1',
    });
    const adopted = prepareAdoption({ db: e.db, idle: e.idle, prepareWake: prepareMailWake }, tx, coord);
    expect(typeof adopted).toBe('object');
    if (typeof adopted === 'object') {
      const res = tx.readRow({ domain: 'budget.reservation', id: adopted.intent.intentId })?.value as { windows: unknown[] };
      expect(res.windows).toEqual([expect.objectContaining({ windowId: 'five_hour' })]);
    }
  });

  // ApiKey accounts remain unaffected by accountWindow rows even when present.
  e.selectAccount(lead, e.accountApi, 1);
  e.commit('check.apikey', tx => {
    expect(windowsForAccount(tx, e.db, e.accountApi, [], 'apiKey')).toEqual([]);
  });
  e.post(lead, 'api-mail');
  const rApi = e.openAndDispatch(lead)!;
  expect(rApi.dispatch.frame.permit.binding.accountWindowIds).toEqual([]);
});
