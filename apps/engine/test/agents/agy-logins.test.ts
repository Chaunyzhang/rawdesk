import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountSettingsChange, LocalAgent } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { accountSettings, accountStorage, configureAccounts } from '../../src/execution/account-settings.js';
import { nativeLogin, privateWrite } from '../../src/execution/agy-login.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { fixture, host, owner, world } from '../support/world.js';

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function setup() {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-agy-login-'));
  cleanup.push(() => { f.db.close(); rmSync(root, { force: true, recursive: true }); });
  let email: string | undefined;
  function snapshot(reported = email, observedAtMs = Date.now(), resetsAt: Record<string, string> = {}) {
    const agent: LocalAgent = { registration: { execution: host, driverId: 'agy', configRef: 'shared', authMode: 'subscription' },
      name: 'agy', executable: '/bin/agy', configDir: '/config', authenticated: true, state: 'available',
      observation: { accountRef: 'shared', sourceRef: 'published', observedAtMs, state: 'available',
        windows: [{ accountRef: 'shared', windowId: 'day', usedBps: 3500, basis: { kind: 'reported', sourceRef: 'published', observedAtMs } }] } };
    return { scannedAtMs: Date.now(), agents: [agent], details: { shared: { email: reported, resetsAt } } };
  }
  let published = snapshot();
  const dispatch = vi.fn(async (_options: Start, payload: { localAgents: string }) => {
    if (payload.localAgents === 'status') return published;
    if (payload.localAgents !== 'agyChanged') throw Error('Unexpected probe');
    published = snapshot();
    return { scannedAtMs: published.scannedAtMs };
  });
  const options = { instance: host, endpoint: { instanceRoot: root }, testBroker: dispatch } as unknown as Start;
  let raw: string | undefined;
  const keychain = { async read() { return raw; }, async write(value: string) { raw = value; } };
  const native = nativeLogin(root, {}, 'darwin', keychain);
  const store = accountStorage(options, native, root);
  store.probe = async () => ({ authenticated: true, ...(email && { email }),
    state: { state: 'available', accountRef: 'agy', sourceRef: 'usage', observedAtMs: 111 } });
  const commit = worldCommit(f.writer, world, owner);
  const change = configureAccounts(options, f.writer, commit, () => {}, store);
  const run = async (params: AccountSettingsChange, commandId: string = randomUUID()) => {
    const receipt = await change({ method: 'agents.configureAccounts', target: world, commandId, params, protocolMajor: 1 }, owner);
    if ('error' in receipt) throw receipt.error;
    expect(getValidator('#/definitions/AccountSettings')(receipt.result)).toBe(true);
    return receipt.result;
  };
  return { root, native, keychain, run, change, store, dispatch, snapshot,
    publish(value: typeof published) { published = value; },
    path: join(root, 'agent-accounts', 'settings.json'),
    read: () => f.write(tx => accountSettings(options, tx, store)),
    login(name: string) {
      raw = 'go-keyring-encoded:' + Buffer.from(JSON.stringify({ token: { access_token: 'secret-' + name } })).toString('hex');
      email = name + '@example.org';
    },
    report(name: string) { email = name + '@example.org'; },
  };
}

it('defaults to off, rejects role callers and preserves an owner choice on command replay', async () => {
  const h = setup();
  expect(await h.read()).toEqual({ accounts: [], automaticAccountSwitching: false });
  const enable = { action: 'automatic', enabled: true } as const;
  await expect(h.change({ method: 'agents.configureAccounts', target: world, params: enable, commandId: 'denied', protocolMajor: 1 },
    { ...owner, principal: 'role' })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  await h.run(enable);
  await h.run({ ...enable, enabled: false }, 'off');
  await h.run(enable);
  await h.run({ ...enable, enabled: false }, 'off');
  expect((await h.read()).automaticAccountSwitching).toBe(true);
});

it('saves private logins, verifies and orders them, protects the active one and erases deleted secrets', async () => {
  const h = setup();
  h.login('A');
  const a = (await h.run({ action: 'saveAgy' })).accounts[0]!.id;
  h.login('B');
  const b = (await h.run({ action: 'saveAgy' })).accounts[1]!.id;
  if (process.platform !== 'win32') expect(statSync(h.path).mode & 0o777).toBe(0o600);
  await h.run({ action: 'order', driverId: 'agy', ids: [b, a] });
  h.report('A');
  const result = await h.run({ action: 'selectAgy', id: a });
  expect(JSON.stringify(result)).not.toContain('secret');
  expect((await h.native.snapshot()).contents).toContain('secret-A');
  expect((await h.read()).accounts).toMatchObject([{ id: b, current: false }, { id: a, email: 'a@example.org',
    current: true, usage: { accountRef: a, sourceRef: 'published' } }]);
  await expect(h.run({ action: 'deleteAgy', id: a })).rejects.toMatchObject({ error: { location: 'agy.currentAccount' } });
  await h.run({ action: 'deleteAgy', id: b });
  expect(readFileSync(h.path, 'utf8')).not.toContain('secret-B');
  expect((await h.read()).accounts.map(item => item.id)).toEqual([a]);
  expect(h.dispatch.mock.calls.map(([, call]) => call.localAgents)).toEqual(['agyChanged', 'agyChanged', 'agyChanged', 'status', 'status']);
});

it('reads only the published shared login, even after an external switch, without rewriting the vault', async () => {
  const h = setup();
  h.login('A');
  const a = (await h.run({ action: 'saveAgy' })).accounts[0]!.id;
  h.login('B');
  const b = (await h.run({ action: 'saveAgy' })).accounts[1]!.id;
  const contents = readFileSync(h.path, 'utf8');
  const native = vi.spyOn(h.native, 'snapshot').mockRejectedValue(Error('Locked'));
  const probe = vi.spyOn(h.store, 'probe').mockRejectedValue(Error('Unavailable'));
  h.dispatch.mockClear();
  const retryAtMs = Date.now() + 60000;
  const snapshot = h.snapshot('  A@Example.Org ', Date.now(), { day: new Date(retryAtMs).toISOString() });
  snapshot.agents[0]!.observation!.state = snapshot.agents[0]!.state = 'exhausted';
  h.publish(snapshot);
  const views = await Promise.all([h.read(), h.read()]);
  expect(views[0]).toEqual(views[1]);
  expect(views[0]!.accounts).toMatchObject([
    { id: a, current: true, usage: { accountRef: a, sourceRef: 'published', retryAtMs, windows: [{ accountRef: a, usedBps: 3500 }] } },
    { id: b, current: false, usage: { accountRef: b, sourceRef: 'usage', observedAtMs: 111 } },
  ]);
  expect(JSON.stringify(views)).not.toContain('secret');
  expect(h.dispatch.mock.calls.map(([, call]) => call.localAgents)).toEqual(['status', 'status']);
  expect(native).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  expect(readFileSync(h.path, 'utf8')).toBe(contents);
});

it('does not assign an unconfirmed, missing, foreign or pre-switch reading to the last selected account', async () => {
  const h = setup();
  h.login('A');
  await h.run({ action: 'saveAgy' });
  const unauthenticated = h.snapshot();
  unauthenticated.agents[0]!.authenticated = false;
  const otherInstance = h.snapshot();
  otherInstance.agents[0]!.registration.execution = { ...host, instanceId: 'other' };
  const mixed = h.snapshot();
  mixed.agents[0]!.observation!.windows![0]!.accountRef = 'another';
  for (const snapshot of [unauthenticated, otherInstance, mixed, h.snapshot(''), h.snapshot('B@example.org'), h.snapshot('A@example.org', 112)]) {
    h.publish(snapshot);
    expect((await h.read()).accounts).toMatchObject([{ current: false, usage: { sourceRef: 'usage', observedAtMs: 111 } }]);
  }
  h.dispatch.mockRejectedValueOnce(Error('Offline'));
  expect((await h.read()).accounts).toMatchObject([{ current: false, usage: { sourceRef: 'usage' } }]);
  const settings = await h.store.load();
  settings.agy.push({ ...settings.agy[0]!, id: 'duplicate' });
  await h.store.save(settings);
  h.publish(h.snapshot());
  expect((await h.read()).accounts.map(item => item.current)).toEqual([false, false]);
});

it('does not undo a verified switch or run it again when the follow-up inventory refresh fails', async () => {
  const h = setup();
  h.login('A');
  const a = (await h.run({ action: 'saveAgy' })).accounts[0]!.id;
  h.login('B');
  await h.run({ action: 'saveAgy' });
  h.report('A');
  h.dispatch.mockClear().mockRejectedValueOnce(Error('Offline'));
  const params = { action: 'selectAgy', id: a } as const;
  const result = await h.run(params, 'select');
  expect(result.accounts[0]).toMatchObject({ id: a, current: true });
  expect(await h.run(params, 'select')).toEqual(result);
  expect(h.dispatch).toHaveBeenCalledTimes(1);
  expect((await h.native.snapshot()).contents).toContain('secret-A');
});

it('restores the previous login if agy reports a different identity after the write', async () => {
  const h = setup();
  h.login('A');
  const a = (await h.run({ action: 'saveAgy' })).accounts[0]!.id;
  h.login('B');
  await h.run({ action: 'saveAgy' });
  await expect(h.run({ action: 'selectAgy', id: a })).rejects.toMatchObject({ error: { code: 'EFFECT_UNKNOWN' } });
  expect((await h.native.snapshot()).contents).toContain('secret-B');
  expect(h.dispatch).toHaveBeenCalledTimes(2);
  expect((await h.read()).accounts.map(item => item.current)).toEqual([false, true]);
});

it('uses the file on forced hosts but prefers an existing macOS item otherwise', async () => {
  const h = setup();
  const file = join(h.root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  await privateWrite(file, '{"access_token":"file"}');
  expect((await h.native.snapshot()).contents).toContain('file');
  h.login('keychain');
  const forced = nativeLogin(h.root, { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }, 'darwin', h.keychain);
  await forced.replace(await forced.snapshot(), '{"access_token":"next"}');
  expect((await forced.snapshot()).contents).toContain('next');
  expect((await h.native.snapshot()).contents).toContain('secret-keychain');
});
