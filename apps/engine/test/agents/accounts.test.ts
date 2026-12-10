import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readBudget } from '@rawdesk/budget/limits';
import { accountHandlers, type AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { execute } from '@rawdesk/command-runtime/execute';
import { placementStatus, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, registerSessionToken, revokeSessionTokens, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { ExecutionScope, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { RoundRef, RoundTerminal } from '@rawdesk/contracts/driver';
import type { AccountRegistration, AgentSelectionReceipt, HarnessSelection, RegisteredAccount } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { accountBindingChange, readAccountBinding, readRegisteredAccount, selectAccount, type AccountIdentityEvidence } from '@rawdesk/occupancy/accounts';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { closeOccupant } from '@rawdesk/occupancy/close-worker';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { explicitProfile, missingAccountNotice, refreshExecutionConfig, resolveAccountConfig } from '../../src/execution/account-config.js';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { ingestReport } from '../../src/execution/ingest.js';
import { deliveryRef, prepareMailWake, put } from '../../src/execution/wake.js';
import { mailHandlers } from '../../src/server.js';
import { borrowMemoryWorldDb } from '../support/db-pool.js';

const local = { deviceId: 'test-mac', instanceId: 'account-test' };
const world = { ...local, worldId: 'studio' };
const owner: AuthenticatedCaller = { source: local, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const role = { ...world, roleId: 'pm' };
const scope = { worldId: world.worldId, scope: 'node', scopeId: 'original' } satisfies ExecutionScope;
const workspace = { ownerDeviceId: local.deviceId, rootId: 'workspace', relativePath: '.' };
const conversationId = 'owner/' + role.roleId;

const registration = (configRef: string, authMode: AccountRegistration['authMode'] = 'subscription'): AccountRegistration =>
  ({ execution: local, driverId: 'claude', configRef, authMode });

function outcome<T extends Record<string, unknown>>(receipt: Receipt<T>) {
  if ('error' in receipt) throw new Error(JSON.stringify(receipt.error));
  return receipt.result;
}

function fixture(directory: string, overrides?: AccountCommandPorts) {
  const db = borrowMemoryWorldDb(world, false).db;
  const writer = worldTransactions(db, world, checkSessionWrite);
  const handlers = accountHandlers({
    agentLogin(tx, _agent, _previous, loginRef) {
      const account = loginRef ? readRegisteredAccount(tx, loginRef)?.account : undefined;
      return account && { registration: account.registration, accountRef: account.accountRef };
    },
    ...overrides,
  });
  function write<T>(fn: (tx: WriteTransaction) => T): T {
    let result!: T;
    writer.commit({ protocolMajor: 1, method: 'execution.test', commandId: 'local', target: world, params: {} }, owner, tx => {
      result = fn(tx);
      return { status: 'applied', commandId: 'local', commitSequence: tx.commitSequence, result: {} };
    });
    return result;
  }
  function register(commandId: string, params: AccountRegistration, caller = owner) {
    return execute(writer, { protocolMajor: 1, method: 'occupancy.registerAccount', commandId, target: world, params },
      caller, handlers['occupancy.registerAccount']);
  }
  function bind(commandId: string, selection: HarnessSelection, expectedVersion: number,
    options: Partial<HarnessRequest<'occupancy.selectAgent'>['params']> = {}) {
    const driverId = selection.driverId ?? write(tx => readRegisteredAccount(tx, selection.accountRef)?.account.registration.driverId) ?? 'claude';
    const request: HarnessRequest<'occupancy.selectAgent'> = { protocolMajor: 1, method: 'occupancy.selectAgent',
      commandId, target: role, expectedVersion, params: { scope, agent: { execution: local, driverId }, loginRef: selection.accountRef,
        ...(selection.model !== undefined && { model: selection.model }),
        ...(selection.reasoningEffort !== undefined && { reasoningEffort: selection.reasoningEffort }),
        occupancyGeneration: 0, ...options } };
    return execute(writer, request, owner, handlers[request.method]);
  }
  function route(request: WireCommandEnvelope, method: 'occupancy.registerAccount' | 'occupancy.selectAgent', caller = owner) {
    return execute<AgentSelectionReceipt | RegisteredAccount>(writer, request, caller, handlers[method]);
  }
  function place(accountRef: string, sessionId: string) {
    write(tx => tx.apply(assignOccupant(tx, role, {
      execution: local, ...scope, accountRef, accountConfigVersion: '1', model: 'same-model',
      accountWindowIds: [], relationVersion: 1, settingsVersion: '1', ruleVersion: 0, grantVersion: 0,
      driverVersion: 'sdk', sessionId,
    }, 0)));
  }
  function send(messageId: string) {
    const request: WireCommandEnvelope = { protocolMajor: 1, method: 'conversation.send', commandId: 'send/' + messageId,
      target: world, params: { messageId, conversationId, workspace, body: '继续这件事', recipients: [role], mentions: [role] } };
    return execute(writer, request, owner, mailHandlers(world)(request.method));
  }
  try {
    write(tx => {
      put(tx, { domain: 'organization.world', id: world.worldId }, { office: workspace });
      const roots = { preferredRoot: workspace, roots: [{ kind: 'folder', workspace }] };
      put(tx, { domain: 'organization.node', id: scope.scopeId }, {
        roots, organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true, values: { executionScope: scope, roots } },
      });
      put(tx, { domain: 'organization.node', id: 'new-business' }, {
        roots, organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
          values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'new-business' }, roots } },
      });
      put(tx, { domain: 'organization.role', id: role.roleId },
        { address: role, ...scope });
      put(tx, { domain: 'organization.role', id: 'new-role' }, { ...scope });
    });
    return { db, write, register, bind, route, place, send, resolve: () => write(tx => resolveAccountConfig(tx, role, scope)) };
  } catch (error) {
    db.close();
    throw error;
  }
}

function withWorld(run: (f: ReturnType<typeof fixture>, directory: string) => void,
  options: { config?: unknown; ports?: AccountCommandPorts } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rawdesk-task-21-'));
  try {
    if (options.config !== undefined) {
      writeFileSync(join(directory, 'execution.json'), JSON.stringify(options.config));
    }
    refreshExecutionConfig(directory);
    const f = fixture(directory, options.ports);
    try { run(f, directory); }
    finally { f.db.close(); }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it('requires explicit registered selections per scope and strips credential secrets from cached profiles', () => {
  const profile = {
    driverId: 'claude', executable: '/fixture/claude', configDir: 'old-profile', model: 'old-model',
    driverVersion: 'sdk', currency: 'USD', estimatedMicros: 10, estimateSource: 'profile-estimate',
    windows: [{ windowId: 'old-window', reservedBps: 1 }],
    credentials: { original: { 'fixture-key-ref': 'VENDOR_API_KEY' } },
    password: 'fixture-password-value', refreshToken: 'fixture-refresh-value', cookie: 'fixture-cookie-value',
  };
  withWorld((f, directory) => {
    writeFileSync(join(directory, 'auth.json'), 'fixture-auth-file-marker');
    expect(f.resolve()).toEqual({ source: 'missing' });

    const first = f.register('reg-a', registration('profile-a'));
    const registeredA = outcome(first);
    const a = registeredA.accountRef;
    expect(f.register('reg-a', registration('profile-a'))).toEqual(first);
    expect(outcome(f.register('reg-a-again', registration('profile-a'))).accountRef).toBe(a);
    const b = outcome(f.register('reg-b', registration('profile-b'))).accountRef;
    const api = outcome(f.register('reg-api', registration('profile-a', 'apiKey'))).accountRef;
    expect(new Set([a, b, api]).size).toBe(3);

    const firstBinding = f.bind('bind-a', { accountRef: a, model: 'old-model' }, 0);
    expect(outcome(firstBinding)).toMatchObject({ role, occupancyGeneration: 0, state: 'selected' });
    expect(f.write(tx => readAccountBinding(tx, role, scope))).toMatchObject({ version: 1, selection: { model: 'old-model' } });
    expect(f.bind('bind-a', { accountRef: a, model: 'old-model' }, 0)).toEqual(firstBinding);
    expect(f.bind('stale', { accountRef: b }, 0)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    f.write(tx => {
      expect(resolveAccountConfig(tx, role, { ...scope, scopeId: 'new-business' }).source).toBe('missing');
      expect(resolveAccountConfig(tx, { ...role, roleId: 'new-role' }, scope).source).toBe('missing');
    });

    expect(outcome(f.bind('default', { accountRef: a, model: null }, 1))).toMatchObject({ state: 'selected' });
    expect(f.write(tx => readAccountBinding(tx, role, scope))?.selection.model).toBeNull();
    expect(outcome(f.bind('unchanged', { accountRef: a }, 2))).toMatchObject({ state: 'selected' });
    expect(f.write(tx => readAccountBinding(tx, role, scope))?.selection.model).toBeNull();
    expect(f.bind('empty-string', { accountRef: a, model: '' }, 3)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(outcome(f.bind('api', { accountRef: api, model: 'requested-model' }, 3))).toMatchObject({ state: 'selected' });
    expect(f.write(tx => readAccountBinding(tx, role, scope))?.selection.model).toBe('requested-model');
    expect(f.resolve()).toMatchObject({ source: 'explicit', binding: { version: 4, selection: { accountRef: api } },
      account: { registration: { authMode: 'apiKey' } } });
    const loaded = explicitProfile(directory, registeredA, { accountRef: a });
    expect(loaded).toMatchObject({ configDir: 'old-profile', windows: [{ windowId: 'old-window', reservedBps: 1 }],
      credentials: { original: { 'fixture-key-ref': 'VENDOR_API_KEY' } } });
    expect(JSON.stringify(loaded)).not.toMatch(/fixture-(password|refresh|cookie)-value/);
    const persisted = JSON.stringify([f.db.prepare('SELECT * FROM current_rows').all(),
      f.db.prepare('SELECT * FROM command_receipts').all()]);
    expect(persisted).not.toMatch(/fixture-(password|refresh|cookie)-value|fixture-auth-file-marker/);
    expect(readdirSync(directory).filter(name => name === 'auth.json')).toEqual(['auth.json']);
  }, { config: { accounts: { 'profile-a': profile } } });
});

it('uses trusted evidence to link aliases and holds the original binding on conflicting identity', () => {
  const evidence = new Map<string, AccountIdentityEvidence>();
  const observe = (configRef: string, sourceRef: string, subjectId: string) => {
    evidence.set(sourceRef, { sourceRef, registration: registration(configRef), subjectId });
    return { ...registration(configRef), identityEvidenceRef: sourceRef };
  };
  withWorld(f => {
    const a = outcome(f.register('verified-a', observe('profile-a', 'vendor/a', 'identity-a')));
    expect(a.registration.identityEvidenceRef).toBe('vendor/a');
    const spoof = outcome(f.register('spoof', { ...registration('profile-c'), identityEvidenceRef: 'vendor/a' }));
    expect(spoof.accountRef).not.toBe(a.accountRef);
    expect(spoof.registration.identityEvidenceRef).toBeUndefined();
    const alias = outcome(f.register('alias', observe('profile-b', 'vendor/alias', 'identity-a')));
    expect(alias).toEqual(a);
    expect(outcome(f.register('same-alias', registration('profile-b')))).toEqual(a);
    expect(outcome(f.bind('bind-before-proof', { accountRef: spoof.accountRef }, 0))).toMatchObject({ state: 'selected' });
    expect(f.write(tx => readAccountBinding(tx, role, scope))?.selection.model).toBeUndefined();
    expect(outcome(f.register('verify-later', observe('profile-c', 'vendor/c', 'identity-a')))).toEqual(a);
    expect(f.resolve()).toMatchObject({ source: 'explicit', binding: { selection: { accountRef: spoof.accountRef } },
      account: spoof });
    expect(f.bind('bind', { accountRef: a.accountRef }, 1).status).toBe('applied');
    const suspectRequest = observe('profile-a', 'vendor/conflict', 'identity-b');
    expect(f.register('changed', suspectRequest)).toMatchObject({ status: 'received', result: a });
    expect(f.resolve()).toMatchObject({ source: 'suspectedIdentityChange', binding: { version: 2 },
      suspectedIdentitySourceRef: 'vendor/conflict', account: a });
    expect(f.bind('rebind', { accountRef: a.accountRef }, 2)).toMatchObject({ error: { code: 'EFFECT_UNKNOWN' } });
    expect(f.register('restored', observe('profile-a', 'vendor/relogin', 'identity-a')).status).toBe('applied');
    expect(f.resolve()).toMatchObject({ source: 'explicit', binding: { version: 2 }, account: a });
  }, { ports: { identityEvidence: (_tx, source) => evidence.get(source) } });
});

it('preserves mailbox and budget reads when no config exists and files one notice', () => {
  withWorld(f => {
    expect(f.resolve()).toEqual({ source: 'missing' });
    expect(f.send('first').status).toBe('received');
    expect(f.send('second').status).toBe('received');
    f.write(tx => tx.apply(missingAccountNotice(tx, role, scope)));
    expect(f.write(tx => missingAccountNotice(tx, role, scope)).rows).toEqual([]);
    expect(f.write(tx => tx.readRow(mailWakeupRef(role)))?.value.status).toBe('pending');
    for (const id of ['first', 'second']) {
      expect(f.write(tx => tx.readRow(deliveryRef(id, role.roleId)))?.value.status).toBe('pending');
    }
    expect(f.db.prepare("SELECT count(*) AS total FROM current_rows WHERE domain='owner-inbox.item'").get()?.total).toBe(1);
    const id = JSON.stringify(['execution.accountMissing', scope.scopeId, role.roleId]);
    const { accountRef } = outcome(f.register('register-for-missing', registration('profile')));
    expect(f.bind('stale', { accountRef }, 1).status).toBe('failed');
    expect(f.write(tx => tx.readRow({ domain: 'owner-inbox.item', id }))?.value.status).toBe('open');
    expect(f.bind('bind', { accountRef }, 0).status).toBe('applied');
    expect(f.write(tx => tx.readRow({ domain: 'owner-inbox.item', id }))?.value.status).toBe('resolved');
    const budget = readBudget(world, 'USD', scope, { watermark: watermark(f.db), rows: [] });
    expect(budget).toMatchObject({ node: { used: 0 }, world: { used: 0 }, accountWindows: [] });
  });
});

it('keeps an exhausted account and delegates only an explicit live switch with the original binding', () => {
  const handoffs: Parameters<NonNullable<AccountCommandPorts['handoff']>>[1][] = [];
  withWorld(f => {
    const a = outcome(f.register('sub', registration('subscription'))).accountRef;
    const b = outcome(f.register('api', registration('paid', 'apiKey'))).accountRef;
    f.bind('select-a', { accountRef: a, model: 'same-model' }, 0);
    const round: RoundRef = { role, occupancyGeneration: 1, sessionId: 'session', attemptId: 'attempt', roundId: 'round' };
    f.place(a, round.sessionId);
    expect(f.send('start').status).toBe('received');
    const budget = createBudgetPort();
    const tree = { treeId: 'tree', launchId: 'launch', treeGeneration: 1 };
    const link = { local, peer: local, engineLaunchId: 'engine', connectionGeneration: 1 };
    const header = (requestId: string) => ({ sender: local, receiver: local, protocolMajor: 1,
      requestId, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration });
    f.write(tx => {
      expect(prepareMailWake(f.db, tx, budget, { round, tree, workspace, credentialRefs: [],
        estimate: { intentId: 'intent', currency: 'USD', estimatedMicros: 10, windows: [],
          basis: { kind: 'estimated', sourceRef: 'test-estimate', observedAtMs: 1 } } })).toBeDefined();
      const challenge = { kind: 'tree.challenge' as const, challenge: 'nonce', tree, header: header('verify') };
      const frame = takeOpen(tx, round.attemptId, link, challenge, 'build')!;
      expect(frame.permit.binding.accountRef).toBe(a);
      consumeOpenPermit(tx, budget, frame.permit);
      confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header: header('verify'),
        challenge: 'nonce', bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
        proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
    });
    const exhausted: RoundTerminal = { kind: 'driver.terminal', header: header('terminal'), state: 'failed', sourceRef: 'vendor/quota',
      target: { round, vendorSessionId: 'session', vendorConnectionGeneration: 1 },
      error: { code: 'ACCOUNT_QUOTA_EXHAUSTED', vendorReason: 'quota fixture', evidenceLevel: 'direct' } };
    const receive = () => f.write(tx => ingestReport(f.db, tx, budget, link, tree, exhausted, 2));
    expect(receive().kind).toBe('driver.reportAck');
    expect(receive().kind).toBe('driver.reportAck');
    expect(f.resolve()).toMatchObject({ source: 'explicit', binding: { version: 1, selection: { accountRef: a } } });
    expect(handoffs).toHaveLength(0);

    const operation = { occupancyGeneration: 1, carryContext: true } as const;
    const receipt = f.bind('switch', { accountRef: b }, 1, operation);
    expect(receipt).toMatchObject({ status: 'received', result: { state: 'pendingHandoff', handoffId: 'handoff' } });
    expect(f.bind('switch', { accountRef: b }, 1, operation)).toEqual(receipt);
    expect(handoffs).toEqual([expect.objectContaining({ carryContext: true, originalOccupant: expect.objectContaining({ accountRef: a }),
      previousSelection: expect.objectContaining({ accountRef: a }), binding: expect.objectContaining({ version: 2, selection: expect.objectContaining({ accountRef: b }) }) })]);
    expect(f.write(tx => readAccountBinding(tx, role, scope))?.selection.accountRef).toBe(a);
  }, { ports: { handoff: (_tx, intent) => {
    handoffs.push(intent);
    return { handoffId: 'handoff', changes: {} };
  } } });
});

it('treats proxy-quota-only configuration as missing account and leaves the proxy setting readable', () => {
  const proxyConfig = { treeUnconfirmedBytes: 262144 };
  withWorld((f, directory) => {
    expect(f.resolve()).toEqual({ source: 'missing' });
    expect(f.send('quota-only-mail').status).toBe('received');
    f.write(tx => tx.apply(missingAccountNotice(tx, role, scope)));
    expect(f.write(tx => tx.readRow(mailWakeupRef(role)))?.value.status).toBe('pending');
    expect(readBudget(world, 'USD', scope, { watermark: watermark(f.db), rows: [] }))
      .toMatchObject({ node: { used: 0 }, world: { used: 0 } });
    expect(JSON.parse(readFileSync(join(directory, 'execution.json'), 'utf8'))).toEqual(proxyConfig);
  }, { config: proxyConfig });
});

it('keeps the explicit world-scope role isolated and files a world-scoped missing notice for a new role', () => {
  const ceo = { ...world, roleId: 'ceo' };
  const newRole = { ...world, roleId: 'new-world-role' };
  const worldScope = { worldId: world.worldId, scope: 'world' } as const;
  withWorld(f => {
    const accountRef = outcome(f.register('reg-ceo', registration('ceo-profile'))).accountRef;
    f.write(tx => {
      put(tx, { domain: 'organization.role', id: ceo.roleId }, { address: ceo, scope: 'world' });
      put(tx, { domain: 'organization.role', id: newRole.roleId }, { address: newRole, scope: 'world' });
      tx.apply(accountBindingChange({ role: ceo, scope: worldScope, selection: { accountRef }, version: 1, occupancyGeneration: 0 }));
    });
    f.write(tx => {
      expect(resolveAccountConfig(tx, ceo, worldScope)).toMatchObject({ source: 'explicit',
        binding: { selection: { accountRef } } });
      expect(resolveAccountConfig(tx, role, worldScope).source).toBe('missing');
      expect(resolveAccountConfig(tx, newRole, worldScope).source).toBe('missing');
      const notice = missingAccountNotice(tx, newRole, worldScope);
      expect(notice.rows[0]?.next.value).toMatchObject({ worldId: world.worldId, scope: 'world',
        visibility: 'world', body: '这个岗位还没选 Agent。选好后就能开工。', sourceRole: newRole });
      expect(notice.rows[0]?.next.value).not.toHaveProperty('businessId');
      tx.apply(notice);
      expect(missingAccountNotice(tx, newRole, worldScope).rows).toEqual([]);
    });
  });
});

it('binds a closed placement with the public empty generation and rejects a stale carry request', () => {
  withWorld(f => {
    const a = outcome(f.register('reg-closed', registration('profile-closed'))).accountRef;
    f.place(a, 'closed-session');
    const closedStatus = f.write(tx => {
      tx.apply(closeOccupant(tx, role, 1));
      expect(tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value.occupancyGeneration).toBe(1);
      return placementStatus(tx, { role, paused: false, commitSequence: tx.commitSequence, occupancyGeneration: 1 });
    });
    expect(closedStatus.occupancyGeneration).toBeUndefined();
    expect(f.bind('stale-carry', { accountRef: a }, 0, { occupancyGeneration: 1, carryContext: true }))
      .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.occupancyGeneration' } });
    expect(f.bind('bind-empty', { accountRef: a }, 0, { occupancyGeneration: closedStatus.occupancyGeneration ?? 0 }))
      .toMatchObject({ status: 'applied', result: { state: 'selected', occupancyGeneration: 0 } });
    expect(f.write(tx => readAccountBinding(tx, role, scope))).toMatchObject({ version: 1, occupancyGeneration: 0 });
  }, { ports: { handoff: () => { throw new Error('The closed placement cannot start a handoff'); } } });
});

it('rejects malformed scope before a binding version lookup', () => {
  withWorld(f => {
    const request = { protocolMajor: 1, method: 'occupancy.selectAgent', commandId: 'bad-scope', target: role,
      params: { agent: { execution: local, driverId: 'claude' }, loginRef: 'account', occupancyGeneration: 0 } };
    for (const invalidScope of [undefined, null, 'business', {}]) {
      for (const expectedVersion of [0, 3]) {
        expect(() => f.route({ ...request, expectedVersion, params: { ...request.params, scope: invalidScope } },
          'occupancy.selectAgent')).toThrow(expect.objectContaining({
          error: expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params' }),
        }));
      }
    }
    expect(f.write(tx => readAccountBinding(tx, role, scope))).toBeUndefined();
  });
});

it('drops a previous driver model on a switch while honoring an explicitly requested target model', () => {
  withWorld(f => {
    const codex = outcome(f.register('reg-codex', { ...registration('codex-profile'), driverId: 'codex' })).accountRef;
    const agy = outcome(f.register('reg-agy', { ...registration('agy-profile'), driverId: 'agy' })).accountRef;
    expect(outcome(f.bind('switch-legacy-driver', { accountRef: codex }, 0))).toMatchObject({ state: 'selected' });
    expect(f.write(tx => readAccountBinding(tx, role, scope))?.selection).toEqual({ accountRef: codex, driverId: 'codex' });
    expect(outcome(f.bind('select-codex-model', { accountRef: codex, model: 'codex-model' }, 1))).toMatchObject({ state: 'selected' });
    expect(f.write(tx => readAccountBinding(tx, role, scope))?.selection.model).toBe('codex-model');
    expect(outcome(f.bind('switch-agy-driver', { accountRef: agy, model: 'agy-model' }, 2))).toMatchObject({ state: 'selected' });
    expect(f.write(tx => readAccountBinding(tx, role, scope))?.selection.model).toBe('agy-model');

    const omitted = { accountRef: agy, driverId: 'agy', model: undefined } as unknown as HarnessSelection;
    expect(selectAccount(omitted, { accountRef: codex, driverId: 'codex', model: 'codex-model' })).not.toHaveProperty('model');
  });
});

it('checks the entry method, accepts a same-world session and rejects foreign or revoked tokens', () => {
  withWorld(f => {
    const session = { role: { ...world, roleId: 'peer' }, execution: local, ...scope,
      sessionId: 'peer-session', occupancyGeneration: 1, tree: { treeId: 'peer-tree', launchId: 'peer-launch', treeGeneration: 1 } };
    const foreign = { ...session, role: { ...session.role, worldId: 'other' } };
    f.write(tx => {
      tx.apply(registerSessionToken(session, 'peer-token'));
      tx.apply(registerSessionToken(foreign, 'foreign-token'));
    });
    const agent = sessionCaller({ ...session, tokenDigest: 'peer-token', revoked: false });
    const outside = sessionCaller({ ...foreign, tokenDigest: 'foreign-token', revoked: false });
    const account = outcome(f.register('agent-register', registration('agent-profile'), agent));
    expect(getValidator('#/definitions/RegisteredAccount')(account)).toBe(true);
    const select: HarnessRequest<'occupancy.selectAgent'> = { protocolMajor: 1, method: 'occupancy.selectAgent',
      commandId: 'agent-bind', target: role, expectedVersion: 0,
      params: { scope, agent: { execution: local, driverId: 'claude' }, loginRef: account.accountRef, occupancyGeneration: 0 } };
    expect(getValidator('#/definitions/AgentSelectionReceipt')(outcome(f.route(select, select.method, agent)))).toBe(true);
    expect(() => f.route({ ...select, commandId: 'outside-bind', expectedVersion: 1 }, select.method, outside))
      .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
    f.write(tx => tx.apply(revokeSessionTokens(tx, ['peer-token'])));
    expect(() => f.register('revoked-register', registration('revoked-profile'), agent))
      .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));

    const register: HarnessRequest<'occupancy.registerAccount'> = { protocolMajor: 1, method: 'occupancy.registerAccount',
      commandId: 'wrong-entry', target: world, params: registration('misrouted-profile') };
    expect(f.route(register, 'occupancy.selectAgent')).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    const start: HarnessRequest<'occupancy.start'> = { protocolMajor: 1, method: 'occupancy.start',
      commandId: 'wrong-register-entry', target: role, params: { occupancyGeneration: 0 } };
    expect(f.route(start, 'occupancy.registerAccount')).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  });
});
