import { randomUUID } from 'node:crypto';
import type { RoleAddress } from '@rawdesk/contracts/base';
import { execution, setup as remotePlacement } from '../task-16/fixture.js';
import { openLoginItems, seat } from '../../stage-2/task-23/fixture.js';
import { scope } from '../../stage-2/task-11/fixture.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ledgerId, readLedger } from '@rawdesk/budget/limits';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { agentEnvironment, agyDataArguments, officialEnvironment, officialLogin, prepareAgentEnvironment, type LocalAgent, type LocalAgentList } from '@rawdesk/contracts/harness';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { accountBindingChange, registerAccount, readRegisteredAccount, readAgentBinding, readAccountBinding } from '@rawdesk/occupancy/accounts';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { observeDiscoveredLogin } from '../../../src/execution/account-recovery.js';
import { agentReaders, worldAgentProfiles, rescanAgents } from '../../../src/execution/agent-commands.js';
import { refreshExecutionConfig, explicitProfile, selectLocalLogin } from '../../../src/execution/account-config.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { nextMailSelection, prepareMailWake, put } from '../../../src/execution/wake.js';
import { consumeOpenPermit, takeOpen } from '../../../src/execution/dispatch.js';
import { placementExecution } from '../../../src/execution/handoff-worker.js';
import { account, business, ceo, world, editor, fixture, global, host, owner, repo } from '../../stage-2/task-4/fixture.js';

it('upgrades a version 14 database with an outstanding subscription hold, settles it and opens again', () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-upgrade-'));
  const db = openWorldDatabase({ path: join(root, 'world.sqlite'), world });
  try {
    const f = fixture(db);
    const commit = worldCommit(f.writer, world, owner);
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'e', buildId: 'b',
      presets: '', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
    const run = () => prepareRound({ options, world, db, commit, idle: new Map(), prepareWake: prepareMailWake }, ceo)!;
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
    const commands = accountHandlers({
      agentLogin(tx, _agent, _prev, loginRef) {
        const found = loginRef ? readRegisteredAccount(tx, loginRef)?.account : undefined;
        return found && { registration: found.registration, accountRef: found.accountRef };
      },
    });
    const registration = { driverId: 'codex', execution: host, authMode: 'subscription', configRef: 'manual' };
    const registered = execute(f.writer, { protocolMajor: 1, target: world, commandId: 'reg', method: 'occupancy.registerAccount',
      params: registration }, owner, commands['occupancy.registerAccount']);
    if ('error' in registered) throw registered.error;
    const { accountRef } = registered.result;
    const ceoSelect = { protocolMajor: 1, target: ceo, commandId: 'bind', expectedVersion: 0, method: 'occupancy.selectAgent',
      params: { scope: global, agent: { driverId: 'codex', execution: host }, loginRef: accountRef, model: 'old-model', occupancyGeneration: 0 } };
    expect(execute(f.writer, ceoSelect, owner, commands['occupancy.selectAgent']).status).toBe('applied');
    const secondLogin = execute(f.writer, { protocolMajor: 1, target: world, commandId: 'reg-alt', method: 'occupancy.registerAccount',
      params: { ...registration, configRef: 'second-login' } }, owner, commands['occupancy.registerAccount']);
    if ('error' in secondLogin) throw secondLogin.error;
    const alternate = secondLogin.result.accountRef;
    const editorBinding = { ...ceoSelect, commandId: 'editor-bind', target: editor,
      params: { scope: business('a'), agent: { driverId: 'codex', execution: host }, loginRef: alternate, occupancyGeneration: 0 } };
    expect(execute(f.writer, editorBinding, owner, commands['occupancy.selectAgent']).status).toBe('applied');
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
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='inbox_system_detail_time'").get()?.name).toBe('inbox_system_detail_time');
    expect(historical.all()).toEqual(before);
    expect(f.write(tx => readAgentBinding(tx, ceo, global))).toEqual({ role: ceo, scope: global,
      agent: { execution: host, driverId: 'codex' }, model: 'old-model', version: 1, occupancyGeneration: 0 });
    expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection.accountRef)).toBe(accountRef);
    expect(f.write(tx => readAgentBinding(tx, editor, business('a')))).not.toHaveProperty('model');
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
    const commit = worldCommit(f.writer, world, owner);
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
    const profile = { executable: join(root, 'claude'), configDir: join(root, '.claude'),
      model: 'manual', currency: 'USD', estimatedMicros: 10, estimateSource: 'original',
      driverVersion: 'original-sdk', windows: [{ windowId: 'week', reservedBps: 1 }] };
    const agent = { execution: host, driverId: 'claude' };
    const registration = { ...agent, configRef: profile.configDir, authMode: 'subscription' as const };
    writeFileSync(join(root, 'execution.json'), JSON.stringify({
      accounts: { [profile.configDir]: { ...profile, ...registration } },
      localAgents: [{ name: 'Claude Code', ...profile, state: 'available', registration }],
    }));
    const h = accountHandlers({ agentLogin: (tx, req, prior) => selectLocalLogin(root, tx, req, prior) });
    const first = execute(f.writer, { method: 'occupancy.selectAgent', target: ceo, commandId: 'select-1', protocolMajor: 1,
      expectedVersion: 0, params: { agent, scope: global, occupancyGeneration: 0 } }, owner, h['occupancy.selectAgent']);
    expect(first.status).toBe('applied');
    const bound = f.write(tx => readAccountBinding(tx, ceo, global)!);
    f.write(tx => tx.apply(registerAccount(tx, { ...registration, identityEvidenceRef: 'verified-login' },
      { registration, sourceRef: 'verified-login', subjectId: 'claude-user' }).changes));
    const updated = f.write(tx => readRegisteredAccount(tx, bound.selection.accountRef)!.account);
    expect(updated.version).toBe(2);
    const second = execute(f.writer, { method: 'occupancy.selectAgent', target: ceo, commandId: 'select-2', protocolMajor: 1,
      expectedVersion: 1, params: { agent, scope: global, occupancyGeneration: 0 } }, owner, h['occupancy.selectAgent']);
    expect(second.status).toBe('applied');
    expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection.accountRef)).toBe(updated.accountRef);
    const commit = worldCommit(f.writer, world, owner);
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'l', buildId: 'b',
      presets: '', build: { buildId: 'b', artifactDigest: 'a'.repeat(64) }, previous: [] };
    f.post(global, 'original-mail');
    const wake = prepareRound({ options, world, db: f.db, commit, idle: new Map(), prepareWake: prepareMailWake }, ceo);
    expect(wake?.config).toMatchObject({ ...profile, accountRef: updated.accountRef, accountConfigVersion: '2' });
    expect(explicitProfile(root, wake!.config.account!, { accountRef: updated.accountRef })?.configDir).toBe(profile.configDir);
  } finally { f.db.close(); rmSync(root, { recursive: true, force: true }); }
});

const scan = vi.hoisted(() => vi.fn());
vi.mock('../../../src/execution/broker.js', async original => ({ ...await original<object>(), broker: scan }));

function publicReaders(root: string, f: ReturnType<typeof fixture>) {
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: root,
    presets: '', previous: [], build: { buildId: 'b', artifactDigest: 'a'.repeat(64) }, buildId: 'b' };
  const readers = agentReaders(options), reader = snapshotReader(f.db);
  const signal = new AbortController().signal;
  const ctx = { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => reader(q) }) };
  return { options, async read(method: 'agents.list' | 'agents.login', params: Record<string, unknown>) {
    const request = { protocolMajor: 1, method, target: world, commandId: method, params };
    for await (const value of readers[method]!(request, ctx)) return value;
  } };
}

it('opens the specified default or alternate login on a cold cache and refuses keys and foreign references', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-login-')), f = fixture();
  try {
    vi.stubEnv('HOME', root); vi.stubEnv('USERPROFILE', root);
    const { read } = publicReaders(root, f);
    const agent = { execution: host, driverId: 'claude' };
    const reg = { ...agent, configRef: 'default', authMode: 'subscription' as const };
    const profile = { configDir: join(root, 'default'), executable: join(root, 'claude'), model: 'manual',
      windows: [], driverVersion: '1', currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture' };
    const installed = { registration: reg, state: 'available', name: 'Claude Code', configDir: profile.configDir, executable: profile.executable };
    scan.mockResolvedValue({ scannedAtMs: 1, agents: [installed] });
    const known = (cfg: typeof reg | Omit<typeof reg, 'authMode'> & { authMode: 'apiKey' }) => f.write(tx => {
      const saved = registerAccount(tx, cfg);
      tx.apply(saved.changes); return saved.result.accountRef;
    });
    const alt = known({ ...reg, configRef: 'alternate' }), key = known({ ...reg, configRef: 'key', authMode: 'apiKey' });
    const foreign = known({ ...reg, driverId: 'codex' });
    const doc = { localAgents: [installed], accounts: {
      default: { ...profile, driverId: 'claude' },
      alternate: { ...profile, driverId: 'claude', configDir: join(root, 'alternate') },
      key: { ...profile, driverId: 'claude', authMode: 'apiKey' } } };
    writeFileSync(join(root, 'execution.json'), JSON.stringify(doc));
    const login = (loginRef: string) => read('agents.login', { agent, loginRef });
    const defaultAlias = known(reg);
    expect(await login(defaultAlias)).toMatchObject({ executable: profile.executable, env: { CLAUDE_CONFIG_DIR: profile.configDir } });
    expect(await login(alt)).toMatchObject({ env: { CLAUDE_CONFIG_DIR: doc.accounts.alternate.configDir } });
    await expect(login(key)).rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
    for (const ref of [foreign, 'absent']) await expect(login(ref)).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
    const list = await read('agents.list', { view: 'agents' }) as LocalAgentList;
    expect(list.catalog![0]!.logins.filter(l => l.loginRef === defaultAlias)).toHaveLength(1);

    // occupancy.selectAgent shares the same loginRef check (default, alternate, apiKey vs foreign/absent/unconfigured).
    const unconfigured = known({ ...reg, configRef: 'missing-profile' });
    refreshExecutionConfig(root);
    const h = accountHandlers({ agentLogin: (tx, req, prior, loginRef) => selectLocalLogin(root, tx, req, prior, loginRef) });
    const pick = (target: RoleAddress, scopeArg: typeof global | ReturnType<typeof business>, loginRef: string, version: number, id: string) =>
      execute(f.writer, { protocolMajor: 1, method: 'occupancy.selectAgent', commandId: id, target, expectedVersion: version,
        params: { agent, loginRef, scope: scopeArg, occupancyGeneration: 0 } }, owner, h['occupancy.selectAgent']);
    expect(pick(ceo, global, defaultAlias, 0, 'sel-def')).toMatchObject({ status: 'applied', result: { state: 'selected', occupancyGeneration: 0 } });
    expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection.accountRef)).toBe(defaultAlias);
    expect(pick(ceo, global, alt, 1, 'sel-alt')).toMatchObject({ status: 'applied', result: { state: 'selected', occupancyGeneration: 0 } });
    expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection.accountRef)).toBe(alt);
    expect(pick(editor, business('a'), key, 0, 'sel-key')).toMatchObject({ status: 'applied', result: { state: 'selected', occupancyGeneration: 0 } });
    expect(f.write(tx => readAccountBinding(tx, editor, business('a'))?.selection.accountRef)).toBe(key);
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.current', id: ceo.roleId }))).toBeUndefined();
    for (const bad of [foreign, 'absent', unconfigured]) {
      expect(pick(ceo, global, bad, 2, 'bad-' + bad)).toMatchObject({ status: 'failed', error: { code: 'NOT_FOUND', location: 'params.loginRef' } });
    }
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
        agentSubjects: { claude: { subjectId, sourceRef } },
        agentLoginObservations: { claude: { sourceRef, observedAtMs: time, capabilities: { loginOnlyRecovery: true } } } }));
      scan.mockResolvedValue({ scannedAtMs: time, agents: [agent] });
    }
    const status = async () => ((await read('agents.list', { view: 'agents' })) as LocalAgentList).catalog![0];
    sample('first', 2);
    expect(await status()).toMatchObject({ state: 'available', authenticated: true });
    expect(f.write(tx => observeDiscoveredLogin(tx, root, account, ceo, global))).toBe('available');
    sample('other', 3);
    expect(await status()).toMatchObject({ state: 'unknown' });
    f.post(global, 'pending');
    const commit = worldCommit(f.writer, world, owner);
    expect(prepareRound({ options, world, db: f.db, commit, idle: new Map(), prepareWake: prepareMailWake }, ceo)).toBeUndefined();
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
    sample('exhausted', 1);
    sample('loginRequired', 2);
    expect([status('LOGIN_REQUIRED'), status('QUOTA_EXHAUSTED')]).toEqual(['open', 'open']);
    sample('unknown', 3);
    expect([status('LOGIN_REQUIRED'), status('QUOTA_EXHAUSTED')]).toEqual(['resolved', 'open']);
    sample('available', 4);
    expect([status('LOGIN_REQUIRED'), status('QUOTA_EXHAUSTED')]).toEqual(['resolved', 'resolved']);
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

// agy 1.5.27 reads --app-data-dir under $HOME/.gemini and exits with "must not be absolute" on an absolute path;
// it finds the macOS login through $HOME/Library/Keychains (boss 2026-12-09: the Antigravity Worker crashed 11 times).
it('names the agy data directory relative to the home each agy process runs with, and lets the private home reach the login keychain', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-agy-data-'));
  try {
    vi.stubEnv('HOME', root); vi.stubEnv('USERPROFILE', root);
    const dir = join(root, 'device-inventory', 'agy-subscription', 'pin', 'official-data');
    const login = await officialLogin({ executable: 'agy', configDir: dir, registration: { execution: host, driverId: 'agy',
      configRef: 'vendor', authMode: 'subscription' } }, root);
    const work = await officialEnvironment('agy', dir, root);
    for (const [env, args] of [[login!.env, login!.args.slice(2)], [work, agyDataArguments(work, dir)]] as const) {
      expect(args[0]).toBe('--app-data-dir');
      expect(args[1]!.startsWith('/') || /^[A-Za-z]:/.test(args[1]!)).toBe(false);
      expect(resolve(env.HOME!, '.gemini', args[1]!)).toBe(dir);
    }
    expect(login!.args.slice(0, 2)).toEqual(['acp', '--login']);
    if (process.platform !== 'win32') {
      const user = join(root, 'user');
      mkdirSync(join(user, 'Library', 'Keychains'), { recursive: true });
      const instance = join(root, 'instance');
      for (let i = 0; i < 2; i++) await prepareAgentEnvironment('agy', dir, user, instance, 'darwin');
      const keychainLink = join(instance, 'agent-homes', 'agy', 'Library', 'Keychains');
      expect(readlinkSync(keychainLink)).toBe(join(user, 'Library', 'Keychains'));

      // Replaces a symlink pointing elsewhere, but refuses and preserves an existing regular directory or file.
      rmSync(keychainLink);
      symlinkSync(join(root, 'elsewhere'), keychainLink);
      await prepareAgentEnvironment('agy', dir, user, instance, 'darwin');
      expect(readlinkSync(keychainLink)).toBe(join(user, 'Library', 'Keychains'));

      rmSync(keychainLink);
      mkdirSync(keychainLink, { recursive: true });
      writeFileSync(join(keychainLink, 'keep.txt'), 'keep');
      await expect(prepareAgentEnvironment('agy', dir, user, instance, 'darwin')).rejects.toThrow(keychainLink);
      expect(readFileSync(join(keychainLink, 'keep.txt'), 'utf8')).toBe('keep');

      rmSync(keychainLink, { recursive: true });
      writeFileSync(keychainLink, 'keep-file');
      await expect(prepareAgentEnvironment('agy', dir, user, instance, 'darwin')).rejects.toThrow(keychainLink);
      expect(readFileSync(keychainLink, 'utf8')).toBe('keep-file');
    }
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
});

it('rejects a Windows agy data directory on a different drive from home', () => {
  expect(agyDataArguments({ USERPROFILE: 'D:\\Users\\Owner' }, 'D:\\Raw Desk\\official-data', 'win32'))
    .toEqual(['--app-data-dir', '..\\..\\..\\Raw Desk\\official-data']);
  expect(() => agyDataArguments({ USERPROFILE: 'C:\\Users\\Owner' }, 'D:\\Raw Desk\\official-data', 'win32'))
    .toThrow('数据目录和主目录不在同一个盘');
});

it('keeps the writer alive when a login refresh races its handoff', () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i17-handoff-')), f = fixture();
  const { options } = publicReaders(root, f), changed = vi.fn();
  const profiles = worldAgentProfiles(options, f.db, () => { throw { code: 'WRITE_CONFLICT' }; }, () => true, changed);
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
  const profiles = worldAgentProfiles(options, f.db, worldCommit(f.writer, world, owner), () => true, changed);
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
    const rescan = rescanAgents(options, f.writer, worldCommit(f.writer, world, owner), profiles.publish);
    const receipt = await rescan({ protocolMajor: 1, target: world, commandId: 'rescan', method: 'agents.rescan', params: {} }, owner);
    expect(receipt.status).toBe('applied');
    expect(a.state().state).toBe(expectedState);
    if (!lostLogin) expect(quotaItem()?.status).toBe('resolved');
    expect(openLoginItems(f)).toHaveLength(0);
    const signal = new AbortController().signal;
    const reader = snapshotReader(f.db);
    const ctx = { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => reader(q) }) };
    const list = agentReaders(options)['agents.list']!({ protocolMajor: 1, target: world, commandId: 'list',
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
  const binding = f.row('occupancy.agentBinding', JSON.stringify([editor.roleId, 'node', 'a']));
  const carried = await select(editor, { model: 'carry-model', occupancyGeneration: 1, mode: 'carry' }, binding.version);
  expect(f.connects.at(-1)).toBe('carry-model');
  expect(carried, JSON.stringify(carried)).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 2 } });
  const another = f.commit('registerAlt', tx => {
    const saved = registerAccount(tx, { execution, driverId: 'codex', authMode: 'subscription', configRef: 'another' });
    tx.apply(saved.changes);
    return saved.result.accountRef;
  });
  expect(await select(ceo, { occupancyGeneration: 0 }, 0)).toMatchObject({ error: { code: 'NOT_FOUND' } });
  expect(await select(ceo, { loginRef: another, occupancyGeneration: 0 }, 0)).toMatchObject({ status: 'applied', result: { state: 'selected', occupancyGeneration: 0 } });
  expect(f.commit('readAlt', tx => readAccountBinding(tx, ceo, business('a'))?.selection.accountRef)).toBe(another);
  expect(await select(ceo, { loginRef: 'absent', occupancyGeneration: 0 }, 1)).toMatchObject({ error: { code: 'NOT_FOUND', location: 'params.loginRef' } });
});
