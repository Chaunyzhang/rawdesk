import { randomUUID } from 'node:crypto';
import type { RoleAddress } from '@rawdesk/contracts/base';
import { execution, setup as remotePlacement } from '../task-16/fixture.js';
import { openLoginItems, seat } from '../../stage-2/task-23/fixture.js';
import { scope } from '../../stage-2/task-11/fixture.js';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { ledgerId, readLedger } from '@rawdesk/budget/limits';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { agentEnvironment, officialEnvironment, officialLogin, type LocalAgent, type LocalAgentList } from '@rawdesk/contracts/harness';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { accountBindingChange, registerAccount, readRegisteredAccount, readAgentBinding, readAccountBinding } from '@rawdesk/occupancy/accounts';
import { rehearseMigration } from '@rawdesk/sqlite-store/writer-epoch';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { observeDiscoveredLogin } from '../../../src/execution/account-recovery.js';
import { agentReaders, companyAgentProfiles, rescanAgents } from '../../../src/execution/agent-commands.js';
import { refreshExecutionConfig, explicitProfile, legacyAccountSelection, readLegacyExecutionConfig, selectLocalLogin } from '../../../src/execution/account-config.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { nextMailSelection, prepareMailWake, put } from '../../../src/execution/wake.js';
import { consumeOpenPermit, takeOpen } from '../../../src/execution/dispatch.js';
import { placementExecution } from '../../../src/execution/handoff-worker.js';
import { account, business, ceo, company, editor, fixture, global, host, owner, repo } from '../../stage-2/task-4/fixture.js';

const migrations = fileURLToPath(new URL('../../../../../packages/sqlite-store/migrations/', import.meta.url));

it('upgrades a version 14 database with an outstanding subscription hold, settles it and opens again', () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-upgrade-'));
  const db = new DatabaseSync(join(root, 'company.sqlite'));
  try {
    for (const file of readdirSync(migrations).sort().filter(f => Number(f.slice(0, 3)) <= 14)) {
      db.exec(readFileSync(join(migrations, file), 'utf8'));
      if (file.startsWith('001-')) db.prepare('INSERT INTO company_state(singleton,device_id,instance_id,company_id) VALUES(1,?,?,?)')
        .run(company.deviceId, company.instanceId, company.companyId);
    }
    expect(db.prepare('PRAGMA user_version').get()!.user_version).toBe(14);
    const f = fixture(db);
    const commit = companyCommit(f.writer, company, owner);
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'e', buildId: 'b',
      presets: '', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
    const run = () => prepareRound({ options, company, db, commit, idle: new Map(), prepareWake: prepareMailWake }, ceo)!;
    const open = (wake: ReturnType<typeof run>) => f.write(tx => {
      const { round, tree } = wake.intent;
      const header = { sender: host, receiver: host, requestId: wake.intent.intentId, protocolMajor: 1, engineLaunchId: 'e', connectionGeneration: 1 };
      const frame = takeOpen(tx, round.attemptId, { ...header, local: host, peer: host }, { kind: 'tree.challenge', header, tree, challenge: 'nonce' }, 'b')!;
      consumeOpenPermit(tx, wake.budget, frame.permit);
      return frame;
    });
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { manual: { driverId: 'codex', authMode: 'subscription',
      executable: join(root, 'old-codex'), configDir: join(root, 'old-profile'), driverVersion: 'old-driver', model: 'old-model',
      estimatedMicros: 1, estimateSource: 'old-estimate', currency: 'USD', windows: [{ windowId: 'week', reservedBps: 7 }] } } }));
    const commands = accountHandlers({});
    const registration = { driverId: 'codex', execution: host, authMode: 'subscription', configRef: 'manual' };
    const registered = execute(f.writer, { protocolMajor: 1, target: company, commandId: 'reg', method: 'occupancy.registerAccount',
      params: registration }, owner, commands['occupancy.registerAccount']);
    if ('error' in registered) throw registered.error;
    const { accountRef } = registered.result;
    const oldBind = { protocolMajor: 1, target: ceo, commandId: 'bind', expectedVersion: 0, method: 'occupancy.bindAccount',
      params: { scope: global, selection: { accountRef, model: 'old-model' }, occupancyGeneration: 0 } };
    expect(execute(f.writer, oldBind, owner, commands['occupancy.bindAccount']).status).toBe('applied');
    const secondLogin = execute(f.writer, { protocolMajor: 1, target: company, commandId: 'reg-alt', method: 'occupancy.registerAccount',
      params: { ...registration, configRef: 'second-login' } }, owner, commands['occupancy.registerAccount']);
    if ('error' in secondLogin) throw secondLogin.error;
    const alternate = secondLogin.result.accountRef;
    const editorBinding = { ...oldBind, commandId: 'editor-bind', target: editor,
      params: { scope: business('a'), selection: { accountRef: alternate }, occupancyGeneration: 0 } };
    expect(execute(f.writer, editorBinding, owner, commands['occupancy.bindAccount']).status).toBe('applied');
    const window = { kind: 'accountWindow' as const, scopeId: accountRef, windowId: 'week' };
    const id = ledgerId(window);
    f.write(tx => {
      put(tx, { domain: 'budget.limit', id }, { scope: window, limit: 75 });
      put(tx, { domain: 'budget.ledger', id }, { scope: window, used: 20, reserved: 0, correction: 0, limitVersion: 1 });
    });
    const balance = () => f.write(tx => readLedger(tx, window).value);
    expect(f.post(global, 'before-upgrade').status).toBe('received');
    const first = open(run());
    f.accept(first);
    expect(balance()).toMatchObject({ used: 20, reserved: 7, limit: 75 });
    const historical = db.prepare("SELECT * FROM current_rows WHERE domain LIKE 'budget.%' ORDER BY domain,id");
    const before = historical.all();
    const migration = rehearseMigration(db);
    expect(migration.before.schemaVersion).toBe(14);
    expect(migration.after.schemaVersion).toBeGreaterThanOrEqual(16);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='inbox_system_detail_time'").get()?.name).toBe('inbox_system_detail_time');
    expect(historical.all()).toEqual(before);
    expect(f.write(tx => readAgentBinding(tx, ceo, global))).toEqual({ role: ceo, scope: global,
      agent: { execution: host, driverId: 'codex' }, model: 'old-model', version: 1, occupancyGeneration: 0 });
    expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection.accountRef)).toBe(accountRef);
    expect(f.write(tx => readAgentBinding(tx, editor, business('a')))).not.toHaveProperty('model');
    // A previous writer still using bindAccount can publish a nullable default model after upgrade.
    const oldUpdate = { ...editorBinding, expectedVersion: 1, commandId: 'legacy-editor-default',
      params: { ...editorBinding.params, selection: { accountRef: alternate, model: null } } };
    expect(execute(f.writer, oldUpdate, owner, commands['occupancy.bindAccount']).status).toBe('applied');
    expect(f.write(tx => readAgentBinding(tx, editor, business('a')))).toMatchObject({ agent: { driverId: 'codex', execution: host }, model: null, version: 2 });
    expect(f.write(tx => readAccountBinding(tx, editor, business('a'))!.selection.accountRef)).toBe(alternate);
    f.finish(first);
    expect(balance()).toMatchObject({ used: 27, reserved: 0, limit: 75 });
    expect(f.post(global, 'after-upgrade').status).toBe('received');
    const after = run();
    expect(after.config).toMatchObject({ accountRef, executable: join(root, 'old-codex'), model: 'old-model' });
    const second = open(after);
    f.accept(second);
    expect(balance()).toMatchObject({ used: 27, reserved: 7, limit: 75 });
    f.finish(second);
    expect(balance()).toMatchObject({ used: 34, reserved: 0, limit: 75 });
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='budget.ledger' AND value_json->>'$.scope.kind'='accountWindow'").get()?.n).toBe(1);
    // A legacy writer can recreate a binding while its Agent projection still exists.
    const idBefore = JSON.stringify([editor.roleId, 'business', 'a']);
    const binding = db.prepare("SELECT * FROM current_rows WHERE domain='occupancy.accountBinding' AND id=?").get(idBefore)!;
    db.prepare('DELETE FROM current_rows WHERE domain=? AND id=?').run(binding.domain!, idBefore);
    db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,?,?,?)')
      .run(binding.domain!, idBefore, binding.version!, binding.value_json!, binding.commit_sequence!);
    expect(f.write(tx => readAgentBinding(tx, editor, business('a')))?.version).toBe(2);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

it.each(['win32', 'darwin', 'linux'] as const)('selects the native work customization directories on %s', platform => {
  const root = platform === 'win32' ? 'D:\\Raw Desk' : '/tmp/raw desk';
  const user = platform === 'win32' ? 'C:\\Users\\Owner' : '/home/owner';
  for (const driver of ['codex', 'agy'] as const) {
    const dir = platform === 'win32' ? 'D:\\Official Login' : '/tmp/official login';
    const env = agentEnvironment(driver, dir, user, root, platform);
    expect(env.HOME).toBe([root, 'agent-homes', driver].join(platform === 'win32' ? '\\' : '/'));
    if (platform === 'win32') expect(env.USERPROFILE).toBe(env.HOME);
    if (driver === 'codex') expect(env.CODEX_HOME).toBe(dir);
  }
  if (platform === 'win32')
    expect(agentEnvironment('claude', user.toUpperCase() + '\\.CLAUDE', user, root, platform)).toEqual({});
  expect(agentEnvironment('claude', root, user, root, platform)).toEqual({ CLAUDE_CONFIG_DIR: root });
});

it.each(['clear', 'carry'] as const)('publishes an occupied Agent change using the existing %s handoff', async mode => {
  const f = fixture();
  try {
    const commit = companyCommit(f.writer, company, owner);
    const generations: number[] = [];
    const services = {
      closeWorker: f.assignments['occupancy.close'],
      agentLogin: (_tx: unknown, agent: { driverId: string; execution: typeof host }) =>
        ({ registration: { ...agent, configRef: agent.driverId + '-profile', authMode: 'subscription' as const } }),
      canReadArtifact: () => true,
      resolveTarget(_tx: unknown, { selection }: { selection: { accountRef: string; driverId?: string; model?: string | null } }) {
        return { ...account, accountRef: selection.accountRef, driverId: selection.driverId!, model: selection.model!,
          carry: { configurationDigest: 'target', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256, toolDescriptions: '' } };
      },
    };
    const p = placementExecution(f.db, f.writer, commit, services, async seat => { generations.push(seat.occupancyGeneration); });
    const select = p.handlers.get('occupancy.selectAgent')!;
    const initial = { protocolMajor: 1, target: ceo, commandId: 'select-claude', method: 'occupancy.selectAgent', expectedVersion: 0,
      params: { scope: global, agent: { execution: host, driverId: 'claude' }, model: 'first-model', occupancyGeneration: 0 } };
    expect((await select(initial, owner)).status).toBe('applied');
    f.write(tx => tx.apply(assignOccupant(tx, ceo, { ...account, ...global, model: 'first-model', accountRef: readAccountBinding(tx, ceo, global)!.selection.accountRef,
      relationVersion: 1, settingsVersion: '1', sessionId: 'old-session' }, 0)));
    const request = { ...initial, commandId: 'switch', expectedVersion: 1, params: { ...initial.params,
      agent: { execution: host, driverId: 'codex' }, model: 'new-model', occupancyGeneration: 1 } };
    expect(await select({ ...request, commandId: 'no-mode' }, owner)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='occupancy.account'").get()!.n).toBe(1);
    const command = { ...request, params: { ...request.params, mode } };
    const receipt = await select(command, owner);
    expect(receipt).toMatchObject({ status: 'applied', result: { state: 'active', role: ceo, occupancyGeneration: 2 } });
    expect(await select(command, owner)).toEqual(receipt);
    expect(generations).toEqual([1]);
    expect(f.write(tx => readAgentBinding(tx, ceo, global))).toMatchObject({ version: 2, occupancyGeneration: 2, model: 'new-model', agent: request.params.agent });
  } finally { f.db.close(); }
});

it('keeps the ledger ID and configuration revision of a handwritten single-login installation when its role selects Claude', () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-handwritten-'));
  const f = fixture();
  try {
    const legacy = { executable: join(root, 'claude'), configDir: join(root, '.claude'), accountRef: 'original-ledger',
      accountConfigVersion: 'original-rev', model: 'manual', currency: 'USD', estimatedMicros: 10, estimateSource: 'original',
      driverVersion: 'original-sdk', windows: [{ windowId: 'week', reservedBps: 1 }] };
    const agent = { execution: host, driverId: 'claude' };
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ ...legacy, localAgents: [{ name: 'Claude Code', ...legacy, state: 'available',
      registration: { ...agent, configRef: 'discovery-key', authMode: 'subscription' } }] }));
    f.write(tx => {
      for (const ref of [{ domain: 'organization.company', id: company.companyId }, { domain: 'organization.role', id: ceo.roleId }])
        put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
      expect(legacyAccountSelection(tx, ceo, global, readLegacyExecutionConfig(root))).toMatchObject({ accountRef: 'original-ledger' });
    });
    const h = accountHandlers({ agentLogin: (tx, agent, prior) => selectLocalLogin(root, tx, agent, prior),
      legacySelection: (tx, role, scope) => legacyAccountSelection(tx, role, scope, readLegacyExecutionConfig(root)) });
    const receipt = execute(f.writer, { method: 'occupancy.selectAgent', target: ceo, commandId: 'select', protocolMajor: 1, expectedVersion: 0,
      params: { agent, scope: global, occupancyGeneration: 0 } }, owner, h['occupancy.selectAgent']);
    expect(receipt.status).toBe('applied');
    const commit = companyCommit(f.writer, company, owner);
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'l', buildId: 'b',
      presets: '', build: { buildId: 'b', artifactDigest: 'a'.repeat(64) }, previous: [] };
    f.post(global, 'original-mail');
    const wake = prepareRound({ options, company, db: f.db, commit, idle: new Map(), prepareWake: prepareMailWake }, ceo);
    expect(wake?.config).toMatchObject(legacy);
    expect(explicitProfile(root, wake!.config.account!, { accountRef: 'original-ledger' }, legacy)?.configDir).toBe(legacy.configDir);
  } finally { f.db.close(); rmSync(root, { recursive: true, force: true }); }
});

const scan = vi.hoisted(() => vi.fn());
vi.mock('../../../src/execution/broker.js', async original => ({ ...await original<object>(), broker: scan }));

function publicReaders(root: string, f: ReturnType<typeof fixture>) {
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: root,
    presets: '', previous: [], build: { buildId: 'b', artifactDigest: 'a'.repeat(64) }, buildId: 'b' };
  const readers = agentReaders(options), reader = snapshotReader(f.db);
  const signal = new AbortController().signal;
  const ctx = { signal, caller: owner, company: () => ({ changed: signal, read: async (q = {}) => reader(q) }) };
  return { options, async read(method: 'agents.list' | 'agents.login', params: Record<string, unknown>) {
    const request = { protocolMajor: 1, method, target: company, commandId: method, params };
    for await (const value of readers[method]!(request, ctx)) return value;
  } };
}

it('opens the specified legacy or alternate login on a cold cache and refuses keys and foreign references', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-login-')), f = fixture();
  try {
    vi.stubEnv('HOME', root); vi.stubEnv('USERPROFILE', root);
    const { read } = publicReaders(root, f);
    const agent = { execution: host, driverId: 'claude' };
    const reg = { ...agent, configRef: 'default', authMode: 'subscription' as const };
    const profile = { configDir: join(root, 'legacy'), executable: join(root, 'legacy-cli'), model: 'manual',
      windows: [], driverVersion: '1', currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture' };
    const installed = { registration: reg, state: 'available', name: 'Claude Code', configDir: join(root, 'default'), executable: join(root, 'claude') };
    scan.mockResolvedValue({ scannedAtMs: 1, agents: [installed] });
    const known = (cfg: typeof reg | Omit<typeof reg, 'authMode'> & { authMode: 'apiKey' }) => f.write(tx => {
      const saved = registerAccount(tx, cfg);
      tx.apply(saved.changes); return saved.result.accountRef;
    });
    const alt = known({ ...reg, configRef: 'alternate' }), key = known({ ...reg, configRef: 'key', authMode: 'apiKey' });
    const foreign = known({ ...reg, driverId: 'codex' });
    expect(readLegacyExecutionConfig(root)).toBeUndefined();
    const doc = { ...profile, accountRef: 'old', accountConfigVersion: '5', localAgents: [installed], accounts: {
      alternate: { ...profile, driverId: 'claude', configDir: join(root, 'alternate') },
      key: { ...profile, driverId: 'claude', authMode: 'apiKey' } } };
    writeFileSync(join(root, 'execution.json'), JSON.stringify(doc));
    const login = (loginRef: string) => read('agents.login', { agent, loginRef });
    expect(await login('old')).toMatchObject({ executable: profile.executable, env: { CLAUDE_CONFIG_DIR: profile.configDir } });
    expect(await login(alt)).toMatchObject({ env: { CLAUDE_CONFIG_DIR: doc.accounts.alternate.configDir } });
    await expect(login(key)).rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
    for (const ref of [foreign, 'absent']) await expect(login(ref)).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
    const alias = known({ ...reg, configRef: profile.configDir });
    const list = await read('agents.list', { view: 'agents' }) as LocalAgentList;
    expect(list.catalog![0]!.logins.filter(l => l.loginRef === alias)).toHaveLength(1);
  } finally { vi.unstubAllEnvs(); f.db.close(); rmSync(root, { recursive: true, force: true }); }
});

it('projects a verified Claude login before writer refresh and blocks a changed official subject before reservation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-identity-')), f = fixture();
  try {
    const { options, read } = publicReaders(root, f);
    const configRef = 'claude', reg = { execution: host, driverId: 'claude', configRef, authMode: 'subscription' as const };
    const account = f.write(tx => {
      const a = registerAccount(tx, reg);
      tx.apply(a.changes);
      tx.apply(accountBindingChange({ role: ceo, scope: global, occupancyGeneration: 0, version: 1, selection: { accountRef: a.result.accountRef } }));
      put(tx, { domain: 'occupancy.accountStatus', id: a.result.accountRef }, { accountRef: a.result.accountRef, state: 'loginRequired', observedAtMs: 1, sourceRef: 'failed' });
      return a.result;
    });
    const profile = { driverId: 'claude', configDir: root, executable: join(root, 'claude'), model: 'manual', windows: [],
      driverVersion: '1', currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture' };
    function sample(subjectId: string, time: number) {
      const sourceRef = 'scan/' + time;
      const agent: LocalAgent = { ...profile, name: 'Claude Code', state: 'available', registration: reg, authenticated: true,
        observation: { accountRef: configRef, state: 'unknown', observedAtMs: time, sourceRef } };
      writeFileSync(join(root, 'execution.json'), JSON.stringify({ localAgents: [agent], accounts: { claude: profile },
        agentSubjects: { claude: { subjectId, sourceRef } } }));
      scan.mockResolvedValue({ scannedAtMs: time, agents: [agent] });
    }
    const status = async () => ((await read('agents.list', { view: 'agents' })) as LocalAgentList).catalog![0];
    sample('first', 2);
    expect(await status()).toMatchObject({ state: 'available', authenticated: true });
    expect(f.write(tx => observeDiscoveredLogin(tx, root, account, ceo, global))).toBe('available');
    sample('other', 3);
    expect(await status()).toMatchObject({ state: 'unknown' });
    f.post(global, 'pending');
    const commit = companyCommit(f.writer, company, owner);
    expect(prepareRound({ options, company, db: f.db, commit, idle: new Map(), prepareWake: prepareMailWake }, ceo)).toBeUndefined();
    expect(f.write(tx => readRegisteredAccount(tx, account.accountRef)?.suspectedIdentitySourceRef)).toBe('scan/3');
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM current_rows WHERE domain='budget.reservation'").get()!.n).toBe(0);
  } finally { f.db.close(); rmSync(root, { recursive: true, force: true }); }
});

it('keeps a Claude quota reminder through sign-in until an official quota recovery', () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-reminders-')), f = fixture();
  try {
    const registration = { execution: host, driverId: 'claude', authMode: 'subscription' as const, configRef: 'claude' };
    const account = f.write(tx => {
      const saved = registerAccount(tx, registration);
      tx.apply(saved.changes);
      return saved.result;
    });
    const status = (suffix: string) => f.write(tx => tx.readRow({ domain: 'owner-inbox.item',
      id: JSON.stringify(['execution.ACCOUNT_' + suffix, 'account', account.accountRef]) })?.value.status);
    function sample(state: 'available' | 'exhausted' | 'loginRequired' | 'unknown', time: number) {
      const sourceRef = 'scan/' + time;
      const authenticated = state !== 'loginRequired';
      const agent: LocalAgent = { name: 'Claude Code', executable: 'fixture', configDir: root, registration,
        state, authenticated, observation: { accountRef: 'claude', state, sourceRef, observedAtMs: time } };
      writeFileSync(join(root, 'execution.json'), JSON.stringify({ localAgents: [agent],
        agentSubjects: authenticated ? { claude: { subjectId: 'original', sourceRef } } : {} }));
      refreshExecutionConfig(root);
      f.write(tx => observeDiscoveredLogin(tx, root, account, ceo, global));
    }
    const legacy = (kind: string) => JSON.stringify(['execution.ACCOUNT_' + kind, 'old-attempt']);
    const legacyStatus = (kind: string) => f.write(tx => tx.readRow({ domain: 'owner-inbox.item', id: legacy(kind) })?.value.status);
    const oldRow = f.db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,1)');
    oldRow.run('occupancy.attempt', 'old-attempt', JSON.stringify({ binding: { accountRef: account.accountRef, round: { attemptId: 'old-attempt' } } }));
    for (const kind of ['LOGIN_REQUIRED', 'QUOTA_EXHAUSTED'])
      oldRow.run('owner-inbox.item', legacy(kind), JSON.stringify({ itemId: legacy(kind), kind: 'execution.ACCOUNT_' + kind, status: 'open' }));
    sample('exhausted', 1);
    sample('loginRequired', 2);
    expect([status('LOGIN_REQUIRED'), status('QUOTA_EXHAUSTED')]).toEqual(['open', 'open']);
    sample('unknown', 3);
    expect([status('LOGIN_REQUIRED'), status('QUOTA_EXHAUSTED')]).toEqual(['resolved', 'open']);
    expect([legacyStatus('LOGIN_REQUIRED'), legacyStatus('QUOTA_EXHAUSTED')]).toEqual(['resolved', 'open']);
    sample('available', 4);
    expect([status('LOGIN_REQUIRED'), status('QUOTA_EXHAUSTED'), legacyStatus('QUOTA_EXHAUSTED')]).toEqual(['resolved', 'resolved', 'resolved']);
  } finally { f.db.close(); rmSync(root, { recursive: true, force: true }); }
});

it.each(['codex', 'agy'])('prepares work directories before first use and retains host browser paths for %s login', async driver => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-env-'));
  try {
    vi.stubEnv('HOME', root); vi.stubEnv('USERPROFILE', root);
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(key, join(root, 'browser', key));
    const dir = join(root, 'vendor');
    const home = join(root, 'agent-homes', driver);
    expect(existsSync(home)).toBe(false);
    const launch = await officialLogin({ executable: driver, configDir: dir, registration: { execution: host, driverId: driver,
      configRef: 'vendor', authMode: 'subscription' } }, root);
    expect(launch?.env).toMatchObject({ HOME: root, USERPROFILE: root, APPDATA: join(root, 'browser', 'APPDATA'),
      LOCALAPPDATA: join(root, 'browser', 'LOCALAPPDATA'), XDG_CONFIG_HOME: join(root, 'browser', 'XDG_CONFIG_HOME'), XDG_DATA_HOME: join(root, 'browser', 'XDG_DATA_HOME') });
    const subdirs = process.platform === 'win32' ? ['AppData/Roaming', 'AppData/Local'] : ['.config', '.local/share'];
    for (const path of subdirs) expect(existsSync(join(home, path))).toBe(true);
    rmSync(home, { recursive: true });
    const work = await officialEnvironment(driver, dir, root);
    expect(work.HOME).toBe(home);
    for (const path of subdirs) expect(existsSync(join(home, path))).toBe(true);
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
});

it('keeps the writer alive when a login refresh races its handoff', () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-handoff-')), f = fixture();
  const { options } = publicReaders(root, f), changed = vi.fn();
  const profiles = companyAgentProfiles(options, f.db, () => { throw { code: 'WRITE_CONFLICT' }; }, () => true, changed);
  try {
    expect(() => profiles.publish()).not.toThrow();
    expect(changed).not.toHaveBeenCalled();
  } finally { profiles.close(); f.db.close(); rmSync(root, { recursive: true, force: true }); }
});

it.each([
  { reassigned: false, code: 'ACCOUNT_LOGIN_REQUIRED' as const, quotaUnknown: false },
  { reassigned: false, code: 'ACCOUNT_LOGIN_REQUIRED' as const, quotaUnknown: true },
  { reassigned: true, code: 'ACCOUNT_LOGIN_REQUIRED' as const, quotaUnknown: false },
  { reassigned: true, code: 'ACCOUNT_QUOTA_EXHAUSTED' as const, quotaUnknown: false },
])('rescans a terminal stop without pending mail ($code, reassigned=$reassigned, unknown quota=$quotaUnknown)', async ({ reassigned, code, quotaUnknown }) => {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-terminal-'));
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId },
    launch: root, buildId: 'b', presets: '', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
  const changed = vi.fn();
  const broker = scan.mockResolvedValue({ scannedAtMs: 2000 });
  const profiles = companyAgentProfiles(options, f.db, companyCommit(f.writer, company, owner), () => true, changed);
  try {
    const a = seat(f, editor, scope, repo);
    a.terminal(code);
    const lostLogin = code === 'ACCOUNT_LOGIN_REQUIRED';
    const quotaItem = () => f.write(tx => tx.readRow({ domain: 'owner-inbox.item',
      id: JSON.stringify(['execution.ACCOUNT_QUOTA_EXHAUSTED', 'account', a.accountRef]) }))?.value;
    expect(a.state().state).toBe(lostLogin ? 'loginRequired' : 'exhausted');
    if (!lostLogin) expect(quotaItem()?.status).toBe('open');
    expect(openLoginItems(f)).toHaveLength(lostLogin ? 1 : 0);
    expect(f.write(tx => nextMailSelection(f.db, tx, editor))).toBeUndefined();
    if (reassigned) f.write(tx => {
      const replacement = registerAccount(tx, { driverId: 'agy', execution: host, authMode: 'subscription', configRef: 'agy' });
      tx.apply(replacement.changes);
      const accountRef = replacement.result.accountRef;
      tx.apply(assignOccupant(tx, editor, { ...account, ...scope, accountRef, relationVersion: 1,
        settingsVersion: '1', sessionId: 'replacement' }, 1));
      tx.apply(accountBindingChange({ role: editor, scope, version: 2, occupancyGeneration: 2,
        selection: { accountRef, driverId: 'agy' } }));
    });
    const { identity, state } = a.official(2000);
    const expectedState = quotaUnknown ? 'unknown' : 'available';
    const localAgents = [{ name: 'Codex', executable: 'codex', configDir: root, registration: identity.registration,
      authenticated: true, state: expectedState, observation: { ...state, state: expectedState } }];
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ localAgents, agentSubjects: { [identity.registration.configRef]: identity } }));
    broker.mockResolvedValue({ scannedAtMs: 2000, agents: localAgents });
    const rescan = rescanAgents(options, f.writer, companyCommit(f.writer, company, owner), profiles.publish);
    const receipt = await rescan({ protocolMajor: 1, target: company, commandId: 'rescan', method: 'agents.rescan', params: {} }, owner);
    expect(receipt.status).toBe('applied');
    expect(a.state().state).toBe(expectedState);
    if (!lostLogin) expect(quotaItem()?.status).toBe('resolved');
    expect(openLoginItems(f)).toHaveLength(0);
    const signal = new AbortController().signal;
    const reader = snapshotReader(f.db);
    const ctx = { signal, caller: owner, company: () => ({ changed: signal, read: async (q = {}) => reader(q) }) };
    const list = agentReaders(options)['agents.list']!({ protocolMajor: 1, target: company, commandId: 'list',
      method: 'agents.list', params: { view: 'agents' } }, ctx);
    const { value } = await list[Symbol.asyncIterator]().next();
    const agent = (value as LocalAgentList).catalog!.find(entry => entry.agent.driverId === 'codex');
    expect(agent).toMatchObject({ state: expectedState, authenticated: true, defaultLoginRef: a.accountRef });
    if (reassigned) expect(agent!.logins[0]!.placements).toBeUndefined();
    else expect(a.recovery().state).toBe('rechecking');
    changed.mockClear();
    profiles.publish();
    expect(changed).not.toHaveBeenCalled();
  } finally { profiles.close(); f.db.close(); rmSync(root, { recursive: true, force: true }); }
});

it('selects the unique remote login, probes carry capacity, and rejects ambiguous new bindings', async () => {
  const f = remotePlacement();
  const agent = { execution, driverId: 'codex' };
  const select = (target: RoleAddress, params: Record<string, unknown>, version: number) =>
    f.run('occupancy.selectAgent', target, { agent, scope: business('a'), ...params }, randomUUID(), version);
  expect(await select(editor, { occupancyGeneration: 0 }, 0)).toMatchObject({ status: 'applied', result: { state: 'selected' } });
  expect(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 })).toMatchObject({ status: 'applied' });
  f.link.contextCapacity = { model: 'carry-model', contextTokens: 20000, outputReserveTokens: 1000, estimateMarginTokens: 1000 };
  const binding = f.row('occupancy.agentBinding', JSON.stringify([editor.roleId, 'business', 'a']));
  const carried = await select(editor, { model: 'carry-model', occupancyGeneration: 1, mode: 'carry' }, binding.version);
  expect(f.connects.at(-1)).toBe('carry-model');
  expect(carried, JSON.stringify(carried)).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 2 } });
  f.commit('registerAlt', tx => tx.apply(registerAccount(tx, { execution, driverId: 'codex', authMode: 'subscription',
    configRef: 'another' }).changes));
  expect(await select(ceo, { occupancyGeneration: 0 }, 0)).toMatchObject({ error: { code: 'NOT_FOUND' } });
});
