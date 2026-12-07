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
import type { AccountBinding, AccountRegistration, HarnessSelection, RegisteredAccount } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { selectAccount, readAccountBinding, type AccountIdentityEvidence } from '@rawdesk/occupancy/accounts';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { closeOccupant } from '@rawdesk/occupancy/close-worker';
import { openCompanyDatabase, watermark } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { legacyAccountSelection, missingAccountNotice, readLegacyExecutionConfig, resolveAccountConfig,
  type LegacyExecutionConfig } from '../../../src/execution/account-config.js';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../../src/execution/dispatch.js';
import { ingestReport } from '../../../src/execution/ingest.js';
import { deliveryRef, prepareMailWake, put } from '../../../src/execution/wake.js';
import { mailHandlers } from '../../../src/server.js';

const local = { deviceId: 'test-mac', instanceId: 'account-test' };
const company = { ...local, companyId: 'studio' };
const owner: AuthenticatedCaller = { source: local, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const role = { ...company, roleId: 'pm' };
const scope = { companyId: company.companyId, scope: 'business', businessId: 'original' } satisfies ExecutionScope;
const workspace = { ownerDeviceId: local.deviceId, rootId: 'workspace', relativePath: '.' };
const conversationId = 'owner/' + role.roleId;

const registration = (configRef: string, authMode: AccountRegistration['authMode'] = 'subscription'): AccountRegistration =>
  ({ execution: local, driverId: 'claude', configRef, authMode });

function outcome<T extends Record<string, unknown>>(receipt: Receipt<T>) {
  if ('error' in receipt) throw new Error(JSON.stringify(receipt.error));
  return receipt.result;
}

function fixture(directory: string, legacy?: LegacyExecutionConfig, overrides?: AccountCommandPorts) {
  const db = openCompanyDatabase({ company, path: join(directory, 'company.sqlite') });
  const writer = companyTransactions(db, company, checkSessionWrite);
  const handlers = accountHandlers({
    legacySelection: (tx, role, scope) => legacyAccountSelection(tx, role, scope, legacy), ...overrides,
  });
  function write<T>(fn: (tx: WriteTransaction) => T): T {
    let result!: T;
    writer.commit({ protocolMajor: 1, method: 'execution.test', commandId: 'local', target: company, params: {} }, owner, tx => {
      result = fn(tx);
      return { status: 'applied', commandId: 'local', commitSequence: tx.commitSequence, result: {} };
    });
    return result;
  }
  function register(commandId: string, params: AccountRegistration, caller = owner) {
    return execute(writer, { protocolMajor: 1, method: 'occupancy.registerAccount', commandId, target: company, params },
      caller, handlers['occupancy.registerAccount']);
  }
  function bind(commandId: string, selection: HarnessSelection, expectedVersion: number,
    options: Partial<HarnessRequest<'occupancy.bindAccount'>['params']> = {}) {
    const request: HarnessRequest<'occupancy.bindAccount'> = { protocolMajor: 1, method: 'occupancy.bindAccount',
      commandId, target: role, expectedVersion, params: { scope, selection, occupancyGeneration: 0, ...options } };
    return execute(writer, request, owner, handlers[request.method]);
  }
  function route(request: WireCommandEnvelope, method: 'occupancy.registerAccount' | 'occupancy.bindAccount', caller = owner) {
    return execute<AccountBinding | RegisteredAccount>(writer, request, caller, handlers[method]);
  }
  function place(accountRef: string, sessionId: string) {
    write(tx => tx.apply(assignOccupant(tx, role, {
      execution: local, businessId: scope.businessId, accountRef, accountConfigVersion: '1', model: 'same-model',
      accountWindowIds: [], relationVersion: 1, settingsVersion: '1', ruleVersion: 0, grantVersion: 0,
      driverVersion: 'sdk', sessionId,
    }, 0)));
  }
  function send(messageId: string) {
    const request: WireCommandEnvelope = { protocolMajor: 1, method: 'conversation.send', commandId: 'send/' + messageId,
      target: company, params: { messageId, conversationId, workspace, body: '继续这件事', recipients: [role], mentions: [role] } };
    return execute(writer, request, owner, mailHandlers(fileURLToPath(new URL('../../../../../presets', import.meta.url)), company)(request.method));
  }
  try {
    write(tx => {
      put(tx, { domain: 'organization.company', id: company.companyId }, { businessId: scope.businessId, presetId: 'default' });
      put(tx, { domain: 'organization.business', id: scope.businessId }, { workspace });
      put(tx, { domain: 'organization.business', id: 'new-business' }, { workspace });
      put(tx, { domain: 'organization.role', id: role.roleId },
        { address: role, businessId: scope.businessId, presetId: 'default' });
      put(tx, { domain: 'organization.role', id: 'new-role' }, { businessId: scope.businessId });
    });
    return { db, write, register, bind, route, place, send, resolve: () => write(tx => resolveAccountConfig(tx, role, scope, legacy)) };
  } catch (error) {
    db.close();
    throw error;
  }
}

function withCompany(run: (f: ReturnType<typeof fixture>, directory: string, legacy: LegacyExecutionConfig | undefined) => void,
  options: { legacy?: boolean; config?: unknown; ports?: AccountCommandPorts } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rawdesk-task-21-'));
  try {
    if (options.legacy) {
      writeFileSync(join(directory, 'execution.json'), JSON.stringify({
        executable: '/fixture/claude', configDir: 'old-profile', model: 'old-model', accountRef: 'old-ledger-id',
        accountConfigVersion: 'original-cfg', driverVersion: 'sdk', currency: 'USD', estimatedMicros: 10,
        estimateSource: 'legacy-estimate', windows: [{ windowId: 'old-window', reservedBps: 1 }],
        credentials: { original: { 'fixture-key-ref': 'VENDOR_API_KEY' } },
        password: 'fixture-password-value', refreshToken: 'fixture-refresh-value', cookie: 'fixture-cookie-value',
      }));
      writeFileSync(join(directory, 'auth.json'), 'fixture-auth-file-marker');
    } else if (options.config !== undefined) {
      writeFileSync(join(directory, 'execution.json'), JSON.stringify(options.config));
    }
    const legacy = readLegacyExecutionConfig(directory);
    const f = fixture(directory, legacy, options.ports);
    try { run(f, directory, legacy); }
    finally { f.db.close(); }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it('retains the old account and org scope, then applies only explicit, versioned selections', () => {
  withCompany((f, directory, legacy) => {
    expect(f.resolve()).toMatchObject({ source: 'legacy', selection: { accountRef: 'old-ledger-id', model: 'old-model' },
      config: { accountConfigVersion: 'original-cfg', windows: [{ windowId: 'old-window', reservedBps: 1 }],
        credentials: { original: { 'fixture-key-ref': 'VENDOR_API_KEY' } } } });
    f.write(tx => {
      expect(resolveAccountConfig(tx, role, { ...scope, businessId: 'new-business' }, legacy).source).toBe('missing');
      expect(resolveAccountConfig(tx, { ...role, roleId: 'new-role' }, scope, legacy).source).toBe('missing');
    });

    const first = f.register('reg-a', registration('profile-a'));
    const a = outcome(first).accountRef;
    expect(f.register('reg-a', registration('profile-a'))).toEqual(first);
    expect(outcome(f.register('reg-a-again', registration('profile-a'))).accountRef).toBe(a);
    const b = outcome(f.register('reg-b', registration('profile-b'))).accountRef;
    const api = outcome(f.register('reg-api', registration('profile-a', 'apiKey'))).accountRef;
    expect(new Set([a, b, api]).size).toBe(3);
    expect(f.resolve().source).toBe('legacy');
    const firstBinding = f.bind('bind-a', { accountRef: a }, 0);
    expect(outcome(firstBinding)).toMatchObject({ version: 1, selection: { model: 'old-model' } });
    expect(f.bind('bind-a', { accountRef: a }, 0)).toEqual(firstBinding);
    expect(f.bind('stale', { accountRef: b }, 0)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });

    expect(outcome(f.bind('default', { accountRef: a, model: null }, 1)).selection.model).toBeNull();
    expect(outcome(f.bind('unchanged', { accountRef: a }, 2)).selection.model).toBeNull();
    expect(f.bind('empty-string', { accountRef: a, model: '' }, 3)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(outcome(f.bind('api', { accountRef: api, model: 'requested-model' }, 3)).selection.model).toBe('requested-model');
    expect(f.resolve()).toMatchObject({ source: 'explicit', binding: { version: 4, selection: { accountRef: api } },
      account: { registration: { authMode: 'apiKey' } } });
    expect(JSON.stringify(legacy)).not.toMatch(/fixture-(password|refresh|cookie)-value/);
    const persisted = JSON.stringify([f.db.prepare('SELECT * FROM current_rows').all(),
      f.db.prepare('SELECT * FROM command_receipts').all()]);
    expect(persisted).not.toMatch(/fixture-(password|refresh|cookie)-value|fixture-auth-file-marker/);
    expect(readdirSync(directory).filter(name => name === 'auth.json')).toEqual(['auth.json']);
  }, { legacy: true });
});

it('uses trusted evidence to link aliases and holds the original binding on conflicting identity', () => {
  const evidence = new Map<string, AccountIdentityEvidence>();
  const observe = (configRef: string, sourceRef: string, subjectId: string) => {
    evidence.set(sourceRef, { sourceRef, registration: registration(configRef), subjectId });
    return { ...registration(configRef), identityEvidenceRef: sourceRef };
  };
  withCompany(f => {
    const a = outcome(f.register('verified-a', observe('profile-a', 'vendor/a', 'identity-a')));
    expect(a.registration.identityEvidenceRef).toBe('vendor/a');
    const spoof = outcome(f.register('spoof', { ...registration('profile-c'), identityEvidenceRef: 'vendor/a' }));
    expect(spoof.accountRef).not.toBe(a.accountRef);
    expect(spoof.registration.identityEvidenceRef).toBeUndefined();
    const alias = outcome(f.register('alias', observe('profile-b', 'vendor/alias', 'identity-a')));
    expect(alias).toEqual(a);
    expect(outcome(f.register('same-alias', registration('profile-b')))).toEqual(a);
    expect(outcome(f.bind('bind-before-proof', { accountRef: spoof.accountRef }, 0)).selection.model).toBeUndefined();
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
  withCompany(f => {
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
    const id = JSON.stringify(['execution.accountMissing', scope.businessId, role.roleId]);
    const { accountRef } = outcome(f.register('register-for-missing', registration('profile')));
    expect(f.bind('stale', { accountRef }, 1).status).toBe('failed');
    expect(f.write(tx => tx.readRow({ domain: 'owner-inbox.item', id }))?.value.status).toBe('open');
    expect(f.bind('bind', { accountRef }, 0).status).toBe('applied');
    expect(f.write(tx => tx.readRow({ domain: 'owner-inbox.item', id }))?.value.status).toBe('resolved');
    const budget = readBudget(company, 'USD', { businessId: scope.businessId }, { watermark: watermark(f.db), rows: [] });
    expect(budget).toMatchObject({ business: { used: 0 }, company: { used: 0 }, accountWindows: [] });
  });
});

it('keeps an exhausted account and delegates only an explicit live switch with the original binding', () => {
  const handoffs: Parameters<NonNullable<AccountCommandPorts['handoff']>>[1][] = [];
  withCompany(f => {
    const a = outcome(f.register('sub', registration('subscription'))).accountRef;
    const b = outcome(f.register('api', registration('paid', 'apiKey'))).accountRef;
    f.bind('select-a', { accountRef: a, model: 'same-model' }, 0);
    const round: RoundRef = { role, occupancyGeneration: 1, sessionId: 'session', attemptId: 'attempt', roundId: 'round' };
    f.place(a, round.sessionId);
    expect(f.send('start').status).toBe('received');
    const budget = createBudgetPort(() => undefined);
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

    const operation = { occupancyGeneration: 1, mode: 'carry' } as const;
    const receipt = f.bind('switch', { accountRef: b }, 1, operation);
    expect(receipt).toMatchObject({ status: 'received', result: { handoffId: 'handoff', selection: { accountRef: b } } });
    expect(f.bind('switch', { accountRef: b }, 1, operation)).toEqual(receipt);
    expect(handoffs).toEqual([expect.objectContaining({ mode: 'carry', originalOccupant: expect.objectContaining({ accountRef: a }),
      previousSelection: expect.objectContaining({ accountRef: a }), binding: expect.objectContaining({ version: 2 }) })]);
    expect(f.write(tx => readAccountBinding(tx, role, scope))?.selection.accountRef).toBe(a);
  }, { ports: { handoff: (_tx, intent) => {
    handoffs.push(intent);
    return { handoffId: 'handoff', changes: {} };
  } } });
});

it('treats proxy-quota-only configuration as missing account and leaves the proxy setting readable', () => {
  const proxyConfig = { treeUnconfirmedBytes: 262144 };
  withCompany((f, directory, legacy) => {
    expect(legacy).toBeUndefined();
    expect(f.resolve()).toEqual({ source: 'missing' });
    expect(f.send('quota-only-mail').status).toBe('received');
    f.write(tx => tx.apply(missingAccountNotice(tx, role, scope)));
    expect(f.write(tx => tx.readRow(mailWakeupRef(role)))?.value.status).toBe('pending');
    expect(readBudget(company, 'USD', { businessId: scope.businessId }, { watermark: watermark(f.db), rows: [] }))
      .toMatchObject({ business: { used: 0 }, company: { used: 0 } });
    expect(JSON.parse(readFileSync(join(directory, 'execution.json'), 'utf8'))).toEqual(proxyConfig);
  }, { config: proxyConfig });
});

it('keeps the upgraded company-scope preset role on the original account and files a notice for the new role', () => {
  const ceo = { ...company, roleId: 'ceo' };
  const newRole = { ...company, roleId: 'new-company-role' };
  const companyScope = { companyId: company.companyId, scope: 'company' } as const;
  withCompany((f, _directory, legacy) => {
    f.write(tx => {
      put(tx, { domain: 'organization.role', id: ceo.roleId }, { address: ceo, scope: 'company', presetId: 'default' });
      put(tx, { domain: 'organization.role', id: newRole.roleId }, { address: newRole, scope: 'company' });
    });
    f.write(tx => {
      expect(resolveAccountConfig(tx, ceo, companyScope, legacy)).toMatchObject({ source: 'legacy',
        selection: { accountRef: 'old-ledger-id' }, config: { accountConfigVersion: 'original-cfg' } });
      expect(resolveAccountConfig(tx, role, companyScope, legacy).source).toBe('missing');
      expect(resolveAccountConfig(tx, newRole, companyScope, legacy).source).toBe('missing');
      const notice = missingAccountNotice(tx, newRole, companyScope);
      expect(notice.rows[0]?.next.value).toMatchObject({ companyId: company.companyId, scope: 'company',
        visibility: 'company', body: '这个岗位还没选 Agent。选好后就能开工。', sourceRole: newRole });
      expect(notice.rows[0]?.next.value).not.toHaveProperty('businessId');
      tx.apply(notice);
      expect(missingAccountNotice(tx, newRole, companyScope).rows).toEqual([]);
    });
  }, { legacy: true });
});

it('binds a closed placement with the public empty generation and rejects a stale carry request', () => {
  withCompany(f => {
    const a = outcome(f.register('reg-closed', registration('profile-closed'))).accountRef;
    f.place(a, 'closed-session');
    const closedStatus = f.write(tx => {
      tx.apply(closeOccupant(tx, role, 1));
      expect(tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value.occupancyGeneration).toBe(1);
      return placementStatus(tx, { role, paused: false, commitSequence: tx.commitSequence, occupancyGeneration: 1 });
    });
    expect(closedStatus.occupancyGeneration).toBeUndefined();
    expect(f.bind('stale-carry', { accountRef: a }, 0, { occupancyGeneration: 1, mode: 'carry' }))
      .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.occupancyGeneration' } });
    expect(f.bind('bind-empty', { accountRef: a }, 0, { occupancyGeneration: closedStatus.occupancyGeneration ?? 0 }))
      .toMatchObject({ status: 'applied', result: { version: 1, occupancyGeneration: 0 } });
  }, { ports: { handoff: () => { throw new Error('The closed placement cannot start a handoff'); } } });
});

it('rejects malformed scope before a binding version lookup', () => {
  withCompany(f => {
    const request = { protocolMajor: 1, method: 'occupancy.bindAccount', commandId: 'bad-scope', target: role,
      params: { selection: { accountRef: 'account' }, occupancyGeneration: 0 } };
    for (const invalidScope of [undefined, null, 'business', {}]) {
      for (const expectedVersion of [0, 3]) {
        expect(() => f.route({ ...request, expectedVersion, params: { ...request.params, scope: invalidScope } },
          'occupancy.bindAccount')).toThrow(expect.objectContaining({
          error: expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params' }),
        }));
      }
    }
    expect(f.write(tx => readAccountBinding(tx, role, scope))).toBeUndefined();
  });
});

it('drops a previous driver model on a switch while honoring an explicitly requested target model', () => {
  withCompany(f => {
    const codex = outcome(f.register('reg-codex', { ...registration('codex-profile'), driverId: 'codex' })).accountRef;
    const agy = outcome(f.register('reg-agy', { ...registration('agy-profile'), driverId: 'agy' })).accountRef;
    const receipt = outcome(f.bind('switch-legacy-driver', { accountRef: codex }, 0));
    expect(receipt.selection).toEqual({ accountRef: codex, driverId: 'codex' });
    expect(outcome(f.bind('select-codex-model', { accountRef: codex, model: 'codex-model' }, 1)).selection.model).toBe('codex-model');
    expect(outcome(f.bind('switch-agy-driver', { accountRef: agy, model: 'agy-model' }, 2)).selection.model).toBe('agy-model');

    const omitted = { accountRef: agy, driverId: 'agy', model: undefined } as unknown as HarnessSelection;
    expect(selectAccount(omitted, { accountRef: codex, driverId: 'codex', model: 'codex-model' })).not.toHaveProperty('model');
  }, { legacy: true });
});

it('checks the entry method, accepts a same-company session and rejects foreign or revoked tokens', () => {
  withCompany(f => {
    const session = { role: { ...company, roleId: 'peer' }, execution: local, businessId: scope.businessId,
      sessionId: 'peer-session', occupancyGeneration: 1, tree: { treeId: 'peer-tree', launchId: 'peer-launch', treeGeneration: 1 } };
    const foreign = { ...session, role: { ...session.role, companyId: 'other' } };
    f.write(tx => {
      tx.apply(registerSessionToken(session, 'peer-token'));
      tx.apply(registerSessionToken(foreign, 'foreign-token'));
    });
    const agent = sessionCaller({ ...session, tokenDigest: 'peer-token', revoked: false });
    const outside = sessionCaller({ ...foreign, tokenDigest: 'foreign-token', revoked: false });
    const account = outcome(f.register('agent-register', registration('agent-profile'), agent));
    expect(getValidator('#/definitions/RegisteredAccount')(account)).toBe(true);
    const bind: HarnessRequest<'occupancy.bindAccount'> = { protocolMajor: 1, method: 'occupancy.bindAccount',
      commandId: 'agent-bind', target: role, expectedVersion: 0,
      params: { scope, selection: { accountRef: account.accountRef }, occupancyGeneration: 0 } };
    expect(getValidator('#/definitions/AccountBinding')(outcome(f.route(bind, bind.method, agent)))).toBe(true);
    expect(() => f.route({ ...bind, commandId: 'outside-bind', expectedVersion: 1 }, bind.method, outside))
      .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
    f.write(tx => tx.apply(revokeSessionTokens(tx, ['peer-token'])));
    expect(() => f.register('revoked-register', registration('revoked-profile'), agent))
      .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));

    const register: HarnessRequest<'occupancy.registerAccount'> = { protocolMajor: 1, method: 'occupancy.registerAccount',
      commandId: 'wrong-entry', target: company, params: registration('misrouted-profile') };
    expect(f.route(register, 'occupancy.bindAccount')).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    const start: HarnessRequest<'occupancy.start'> = { protocolMajor: 1, method: 'occupancy.start',
      commandId: 'wrong-register-entry', target: role, params: { occupancyGeneration: 0 } };
    expect(f.route(start, 'occupancy.registerAccount')).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  });
});
