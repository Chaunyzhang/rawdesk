import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import type { LocalAgent, LocalAgentList, LoginObservationCapabilities } from '@rawdesk/contracts/harness';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { defaultLogin, discoveredLogin, explicitProfile, refreshExecutionConfig, readLegacyExecutionConfig } from '../../../src/execution/account-config.js';
import { accountProfileSnapshotRef, applyAccountBalance, captureAccountSample, observeDiscoveredLogin, resumeAccountCommand } from '../../../src/execution/account-recovery.js';
import { intentRef, put, type MailIntent } from '../../../src/execution/wake.js';
import { agentReaders } from '../../../src/execution/agent-commands.js';
import { agentBindingRef, readRegisteredAccount, registerAccount } from '@rawdesk/occupancy/accounts';
import { accountAuthenticated, accountStatusRef, observeAccountStatus, readAccountStatus } from '@rawdesk/occupancy/account-status';
import { seat } from '../../stage-2/task-23/fixture.js';
import { business, ceo, editor, fixture, global, host, office, owner, repo, world } from '../../stage-2/task-4/fixture.js';

const broker = vi.hoisted(() => vi.fn());
vi.mock('../../../src/execution/broker.js', async original => ({ ...await original<object>(), broker }));
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'rd-f04-login-'));
  const f = fixture();
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: root,
    presets: '', previous: [], build: { buildId: 'b', artifactDigest: 'a'.repeat(64) }, buildId: 'b' };
  const read = snapshotReader(f.db), signal = new AbortController().signal;
  const ctx = { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => read(q) }) };
  async function list() {
    const query = { protocolMajor: 1, method: 'agents.list', target: world, commandId: 'list', params: { view: 'agents' } };
    const result = await agentReaders(options)['agents.list']!(query, ctx)[Symbol.asyncIterator]().next();
    return (result.value as LocalAgentList).catalog!;
  }
  return { root, f, list };
}

it('R-i17-r2-01 retains the signed-in badge after a newer official report on the original live round', async () => {
  const { root, f, list } = setup();
  const live = seat(f, editor, business('a'), repo);
  const { identity, state } = live.official(100);
  const { registration } = identity;
  const agent: LocalAgent = { name: 'Codex', executable: 'fixture', configDir: root, registration, authenticated: true,
    state: 'available', observation: { ...state, accountRef: registration.configRef } };
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ localAgents: [agent], agentSubjects: { [registration.configRef]: identity } }));
  f.write(tx => observeDiscoveredLogin(tx, root, readRegisteredAccount(tx, live.accountRef)!.account, editor, business('a')));
  broker.mockResolvedValue({ scannedAtMs: 100, agents: [agent] });
  expect((await list()).find(entry => entry.agent.driverId === 'codex')?.authenticated).toBe(true);
  live.driverState({ state: 'available', observedAtMs: 200, sourceRef: 'round/limits' });
  const shown = (await list()).find(entry => entry.agent.driverId === 'codex')!;
  expect(shown.logins[0]!.state).toMatchObject({ state: 'available', sourceRef: 'round/limits' });
  expect(shown.authenticated).toBe(true);
  expect(shown.logins[0]!.authenticated).toBe(true);
});

it('R-i17-r2-02 recognizes a Windows handwritten login across path case and a trailing separator', async () => {
  const { root, f, list } = setup();
  const configDir = 'C:\\Users\\Fixture\\Claude';
  const legacy = { configDir, executable: 'fixture', accountRef: 'original-login', accountConfigVersion: 'original-version',
    model: 'chosen', driverVersion: 'fixture', currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [] };
  const installed: LocalAgent = { name: 'Claude Code', executable: 'fixture', configDir: configDir.toLowerCase() + '\\',
    registration: { driverId: 'claude', execution: host, configRef: 'discovered-slot', authMode: 'subscription' }, state: 'unknown' };
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ ...legacy, localAgents: [installed] }));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const chosen = defaultLogin(root, installed);
    expect(chosen.legacyLoginRef).toBe('original-login');
    const account = { accountRef: 'original-login', version: 1, registration: { ...installed.registration, configRef: installed.configDir } };
    expect(discoveredLogin(root, account)?.agent).toEqual(installed);
    expect(explicitProfile(root, account, { accountRef: account.accountRef }, readLegacyExecutionConfig(root)))
      .toMatchObject({ configDir, accountRef: 'original-login', accountConfigVersion: 'original-version' });
    f.write(tx => tx.apply(registerAccount(tx, account.registration, undefined, account.accountRef).changes));
    broker.mockResolvedValue({ scannedAtMs: 100, agents: [installed] });
    const catalog = (await list()).find(a => a.agent.driverId === 'claude')!;
    expect(catalog.defaultLoginRef).toBe('original-login');
    expect(catalog.logins.map(login => login.loginRef)).toEqual(['original-login']);
  } finally { Object.defineProperty(process, 'platform', platform); }
});

it('clears a verified live quota stop while the login reminder stays open until the same subject signs in', async () => {
  const { root, f, list } = setup(), scope = business('a');
  const live = seat(f, editor, scope, repo);
  const other = seat(f, ceo, global, office);
  const { identity, state } = live.official(400);
  const registration = identity.registration;
  const account = f.write(tx => readRegisteredAccount(tx, live.accountRef)!.account);
  const readNotice = (ref: string, cause: string) => f.write(tx => tx.readRow({ domain: 'owner-inbox.item',
    id: JSON.stringify(['execution.ACCOUNT_' + cause, 'account', ref]) }));
  live.driverState({ state: 'exhausted', sourceRef: 'quota-stop', observedAtMs: 100 });
  live.driverState({ state: 'loginRequired', sourceRef: 'login-stop', observedAtMs: 200 });
  other.driverState({ state: 'exhausted', sourceRef: 'other-stop', observedAtMs: 100 });
  const quota = { state: 'available' as const, sourceRef: 'quota-reset', observedAtMs: 300 };
  live.driverState(quota);
  live.driverState(quota);
  expect(live.state()).toMatchObject({ state: 'loginRequired', sourceRef: 'login-stop' });
  expect(readNotice(live.accountRef, 'QUOTA_EXHAUSTED')).toMatchObject({ version: 2, value: { status: 'resolved' } });
  expect(readNotice(live.accountRef, 'LOGIN_REQUIRED')).toMatchObject({ version: 1, value: { status: 'open' } });
  expect(readNotice(other.accountRef, 'QUOTA_EXHAUSTED')?.value.status).toBe('open');

  function scan(subjectId: string, time: number) {
    const sample = { ...state, state: 'unknown' as const, sourceRef: 'scan/' + time, observedAtMs: time };
    const agent: LocalAgent = { registration, name: 'Codex', executable: 'fixture', configDir: root, state: 'unknown', authenticated: true, observation: sample };
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ localAgents: [agent],
      agentSubjects: { [registration.configRef]: { subjectId, sourceRef: sample.sourceRef } } }));
    refreshExecutionConfig(root);
    broker.mockResolvedValue({ agents: [agent], scannedAtMs: time });
    return f.write(tx => observeDiscoveredLogin(tx, root, account, editor, scope));
  }
  scan('a-different-subject', 150);
  expect(f.write(tx => readRegisteredAccount(tx, live.accountRef)?.suspectedIdentitySourceRef)).toBeUndefined();
  expect(readNotice(live.accountRef, 'LOGIN_REQUIRED')?.value.status).toBe('open');
  scan(identity.subjectId, 400);
  expect(readNotice(live.accountRef, 'LOGIN_REQUIRED')).toMatchObject({ version: 2, value: { status: 'resolved' } });
  const shown = (await list()).find(entry => entry.agent.driverId === 'codex')!;
  expect(shown.logins.find(login => login.loginRef === live.accountRef)).toMatchObject({ authenticated: true, state: { state: 'available', sourceRef: 'quota-reset' } });
  expect(shown.logins.find(login => login.loginRef === other.accountRef)).toMatchObject({ state: { state: 'exhausted' } });
  expect(shown.logins.find(login => login.loginRef === other.accountRef)?.authenticated).toBeUndefined();
  expect(scan('a-different-subject', 500)).toBe('identityChanged');
  expect((await list()).find(entry => entry.agent.driverId === 'codex')?.authenticated).toBeUndefined();
  expect(other.state().sourceRef).toBe('other-stop');
});

it('uses a bound slot only with the declaration from that particular sample', () => {
  const { root, f } = setup();
  const registration = { driverId: 'agy', execution: host, authMode: 'subscription' as const, configRef: 'slot' };
  const account = f.write(tx => { const a = registerAccount(tx, registration); tx.apply(a.changes); return a.result; });
  const sourceRef = 'bound-usage', observedAtMs = 100;
  const agent: LocalAgent = { registration, executable: 'fixture', configDir: root, name: 'Antigravity', state: 'available',
    authenticated: true, observation: { accountRef: 'slot', state: 'available', sourceRef, observedAtMs } };
  function scan(capabilities?: LoginObservationCapabilities, source = sourceRef) {
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ localAgents: [agent], agentLoginObservations: {
      slot: { sourceRef: source, observedAtMs, capabilities } } }));
    refreshExecutionConfig(root);
    f.write(tx => observeDiscoveredLogin(tx, root, account, editor, business('a')));
    return f.write(tx => [readAccountStatus(tx, account.accountRef).state, accountAuthenticated(tx, account.accountRef)]);
  }
  expect(scan()).toEqual(['unknown', undefined]);
  expect(scan({ boundUsageProbe: true }, 'different-sample')).toEqual(['unknown', undefined]);
  expect(scan({ boundUsageProbe: true })).toEqual(['available', true]);
  expect(f.write(tx => tx.readRow({ domain: 'execution.accountAnchor', id: account.accountRef }))).toBeUndefined();
});

it('reads a previous writer’s recovery without showing an obsolete signed-out badge', () => {
  const { f } = setup(), live = seat(f, editor, business('a'), repo);
  live.driverState({ state: 'loginRequired', observedAtMs: 100, sourceRef: 'new-stop' });
  const ref = accountStatusRef(live.accountRef);
  const badge = () => f.write(tx => accountAuthenticated(tx, live.accountRef));
  expect(badge()).toBe(false);
  f.write(tx => put(tx, ref, { ...tx.readRow(ref)!.value, state: 'available', observedAtMs: 200, sourceRef: 'v15-quota' }));
  expect(badge()).toBeUndefined();
  f.write(tx => put(tx, ref, { ...tx.readRow(ref)!.value, observedAtMs: 300, sourceRef: 'v16-verified-login', loginOnlySourceRef: 'v16-verified-login' }));
  expect(badge()).toBe(true);
});

it('captures only the original registration, tree and connection generation and merges balances by field time', () => {
  const { f, root } = setup(), live = seat(f, editor, business('a'), repo);
  const intent = f.write(tx => tx.readRow(intentRef(live.target.round.attemptId))!.value as MailIntent);
  const account = f.write(tx => readRegisteredAccount(tx, live.accountRef)!.account);
  const binding = live.frame.permit.binding;
  f.write(tx => put(tx, accountProfileSnapshotRef(binding), { contents: JSON.stringify({ account,
    accountRef: live.accountRef, accountConfigVersion: binding.accountConfigVersion, configDir: root }) }));
  const budget = createBudgetPort(() => undefined);
  const sample = { ...live.official(100), authenticated: true, ordinaryUsageAllowed: false,
    credits: { currency: 'CREDIT', balanceMicros: 80, basis: { kind: 'reported' as const, observedAtMs: 99, sourceRef: 'credits' } } };
  const read = () => f.write(tx => tx.readRow(accountStatusRef(live.accountRef))?.value);
  const capture = (s: Parameters<typeof captureAccountSample>[2]) => f.write(tx => captureAccountSample(tx, intent, s, budget));
  capture({ ...sample, session: { ...sample.session, vendorConnectionGeneration: 2 } });
  capture({ ...sample, session: { ...sample.session, accountVersion: 2 } });
  capture({ ...sample, session: { ...sample.session, tree: { ...sample.session.tree, treeGeneration: 2 } } });
  capture({ ...sample, authenticated: false });
  expect(read()).toBeUndefined();
  capture({ ...sample, session: { ...sample.session, vendorConnectionGeneration: 1 } });
  expect(read()).toMatchObject({ credits: sample.credits, ordinaryUsageAllowed: false });
  const balance = (time: number, ordinaryUsageAllowed: boolean) => f.write(tx => applyAccountBalance(tx, live.accountRef,
    { state: { ...sample.state, observedAtMs: time }, ordinaryUsageAllowed }, budget));
  balance(300, false);
  balance(250, true);
  capture({ ...live.official(200), authenticated: true });
  expect(read()).toMatchObject({ credits: sample.credits, ordinaryUsageAllowed: false, ordinaryObservedAtMs: 300 });
  balance(400, true);
  expect(read()).toMatchObject({ credits: sample.credits, ordinaryUsageAllowed: true });
  f.write(tx => put(tx, { domain: 'occupancy.account', id: live.accountRef }, { ...account, version: account.version + 1 }));
  capture({ ...live.official(500), authenticated: true, ordinaryUsageAllowed: false });
  live.driverState({ state: 'loginRequired', sourceRef: 'old-registration', observedAtMs: 600 });
  expect(read()).toMatchObject({ state: 'available', ordinaryUsageAllowed: true, sourceRef: 'reset/200' });
});

it.each([
  ['Claude', 'cooldown', 'Continue'], ['Claude', 'exhausted', 'Continue'],
  ['Claude', 'cooldown', 'expiry'], ['Codex', 'exhausted', 'Continue'],
] as const)('R1-retry %s %s + %s resumes the original pending mail and retires the stop', async (driver, stopped, trigger) => {
    const { f } = setup(), live = seat(f, editor, business('a'), repo);
    const claude = driver === 'Claude', timed = trigger === 'expiry';
    const stop = { state: stopped,
      sourceRef: 'quota-stop', observedAtMs: 100, ...(timed && { retryAtMs: 200 }) };
    live.driverState(stop);
    if (!claude) {
      f.write(tx => applyAccountBalance(tx, live.accountRef, { state: { ...stop, accountRef: live.accountRef }, ordinaryUsageAllowed: false }, f.budget));
      live.driverState({ state: 'loginRequired', sourceRef: 'logout', observedAtMs: 150 });
    }
    f.finish(live.frame);
    live.mail('waiting-mail');
    const sample = live.official(300);
    if (!timed) expect(execute(f.writer, { protocolMajor: 1, method: 'occupancy.resume', target: editor,
      expectedVersion: 0, params: {}, commandId: 'owner-continue' }, owner,
      resumeAccountCommand(f.assignments['occupancy.resume'])).status).toBe('applied');
    const observed = { ...sample, authenticated: true, ...(claude && { loginObservation: { loginOnlyRecovery: true } }),
      state: { ...sample.state, state: 'unknown' as const, ...(!claude && { windows: [] }) } };
    const intent = await live.recheck(live.request(), async () => observed);
    expect(live.state()).toMatchObject({ state: 'available', sourceRef: sample.state.sourceRef });
    expect(intent?.messageIds).toEqual(['waiting-mail']);
    const notice = f.write(tx => tx.readRow({ domain: 'owner-inbox.item',
      id: JSON.stringify(['execution.ACCOUNT_QUOTA_EXHAUSTED', 'account', live.accountRef]) }));
    expect(notice?.value.status).toBe('resolved');
    f.write(tx => tx.apply(observeAccountStatus(tx, { ...stop, accountRef: live.accountRef }).changes));
    expect(live.state().state).toBe('available');
  });

it('R1-balance clears absent credits on a newer full limits read and ignores stale balance replay', () => {
  const { f } = setup(), live = seat(f, editor, business('a'), repo);
  const budget = createBudgetPort(() => undefined);
  const credits = { currency: 'CREDIT', balanceMicros: 70, basis: { kind: 'reported' as const, observedAtMs: 100, sourceRef: 'credits' } };
  const apply = (time: number, allowed: boolean, reported?: typeof credits) => f.write(tx =>
    applyAccountBalance(tx, live.accountRef, { state: { ...live.official(time).state, state: allowed ? 'available' : 'exhausted',
      windows: [] }, ordinaryUsageAllowed: allowed, ...(reported && { credits: reported }) }, budget));
  const row = () => f.write(tx => tx.readRow(accountStatusRef(live.accountRef))!.value);
  apply(100, false, credits);
  apply(100, true);
  apply(150, false);
  expect(row().credits).toEqual(credits);
  apply(200, true);
  expect(row()).not.toHaveProperty('credits');
  apply(170, false, { ...credits, basis: { ...credits.basis, observedAtMs: 170 } });
  expect(row()).not.toHaveProperty('credits');
  const replenished = { ...credits, basis: { ...credits.basis, observedAtMs: 250 } };
  apply(250, false, replenished);
  expect(row().credits).toEqual(replenished);
});

it('shows only effective placements when an agent binding disagrees with its login', async () => {
  const { f, list } = setup(), scope = business('a');
  const live = seat(f, editor, scope, repo);
  broker.mockResolvedValue({ scannedAtMs: 100, agents: [] });
  const login = async () => (await list()).flatMap(agent => agent.logins).find(item => item.loginRef === live.accountRef);
  expect((await login())?.placements).toEqual([{ role: editor, scope }]);
  f.write(tx => put(tx, agentBindingRef(editor, scope), { role: editor, scope, version: 1,
    agent: { driverId: 'claude', execution: host } }));
  expect(await login()).not.toHaveProperty('placements');
});

it('records verified login from an older live host that omitted authenticated', () => {
  const { f, root } = setup(), live = seat(f, editor, business('a'), repo);
  const intent = f.write(tx => tx.readRow(intentRef(live.target.round.attemptId))!.value as MailIntent);
  const account = f.write(tx => readRegisteredAccount(tx, live.accountRef)!.account);
  const binding = live.frame.permit.binding;
  f.write(tx => put(tx, accountProfileSnapshotRef(binding), { contents: JSON.stringify({ account,
    accountRef: live.accountRef, accountConfigVersion: binding.accountConfigVersion, configDir: root }) }));
  f.write(tx => captureAccountSample(tx, intent, live.official(100), f.budget));
  expect(f.write(tx => accountAuthenticated(tx, live.accountRef))).toBe(true);
});

it('passive login recovery keeps an independent quota stop until Continue', async () => {
  const { f } = setup(), live = seat(f, editor, business('a'), repo);
  live.driverState({ state: 'exhausted', sourceRef: 'quota-stop', observedAtMs: 100 });
  live.driverState({ state: 'loginRequired', sourceRef: 'logout', observedAtMs: 200 });
  f.finish(live.frame);
  live.mail('queued');
  const sample = live.official(300);
  expect(await live.recheck(live.request(), async () => ({ ...sample, state: { ...sample.state, state: 'unknown' },
    authenticated: true, loginObservation: { loginOnlyRecovery: true } }))).toBeUndefined();
  expect(live.state()).toMatchObject({ state: 'exhausted', sourceRef: 'quota-stop' });
  const notice = (kind: string) => f.write(tx => tx.readRow({ domain: 'owner-inbox.item',
    id: JSON.stringify(['execution.ACCOUNT_' + kind, 'account', live.accountRef]) })?.value.status);
  expect(notice('LOGIN_REQUIRED')).toBe('resolved');
  expect(notice('QUOTA_EXHAUSTED')).toBe('open');
});
