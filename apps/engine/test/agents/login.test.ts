import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import type { LocalAgentList } from '@rawdesk/contracts/harness';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { accountProfileSnapshotRef, captureAccountSample } from '../../src/execution/account-recovery.js';
import { intentRef, put, type MailIntent } from '../../src/execution/wake.js';
import { agentReaders } from '../../src/execution/agent-commands.js';
import { agentBindingRef, readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import { accountStatusRef } from '@rawdesk/occupancy/account-status';
import { seat } from '../support/login-seat.js';
import { business, editor, fixture, host, owner, repo, world } from '../support/world.js';

const broker = vi.fn();
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'rd-f04-login-'));
  const f = fixture();
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: root,
    previous: [], build: { buildId: 'b', artifactDigest: 'a'.repeat(64) }, buildId: 'b', testBroker: broker };
  const read = snapshotReader(f.db), signal = new AbortController().signal;
  const ctx = { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => read(q) }) };
  async function list() {
    const query = { protocolMajor: 1, method: 'agents.list', target: world, commandId: 'list', params: { view: 'agents' } };
    const result = await agentReaders(options)['agents.list']!(query, ctx)[Symbol.asyncIterator]().next();
    return (result.value as LocalAgentList).catalog!;
  }
  return { root, f, list };
}

it('captures only the original registration, tree and connection generation', () => {
  const { f, root } = setup(), live = seat(f, editor, business('a'), repo);
  const intent = f.write(tx => tx.readRow(intentRef(live.target.round.attemptId))!.value as MailIntent);
  const account = f.write(tx => readRegisteredAccount(tx, live.accountRef)!.account);
  const binding = live.frame.permit.binding;
  f.write(tx => put(tx, accountProfileSnapshotRef(binding), { contents: JSON.stringify({ account,
    accountRef: live.accountRef, accountConfigVersion: binding.accountConfigVersion, configDir: root }) }));
  const budget = createBudgetPort();
  const sample = { ...live.official(100), authenticated: true, ordinaryUsageAllowed: false,
    credits: { currency: 'CREDIT', balanceMicros: 80, basis: { kind: 'reported' as const, observedAtMs: 99, sourceRef: 'credits' } } };
  const read = () => f.write(tx => tx.readRow(accountStatusRef(live.accountRef))?.value);
  const capture = (s: Parameters<typeof captureAccountSample>[2]) => f.write(tx => captureAccountSample(tx, intent, s, budget));
  capture({ ...sample, session: { ...sample.session, vendorConnectionGeneration: 2 } });
  capture({ ...sample, session: { ...sample.session, accountVersion: 2 } });
  capture({ ...sample, session: { ...sample.session, tree: { ...sample.session.tree, treeGeneration: 2 } } });
  expect(read()).toBeUndefined();
  capture({ ...sample, session: { ...sample.session, vendorConnectionGeneration: 1 } });
  expect(read()).toMatchObject({ credits: sample.credits, ordinaryUsageAllowed: false });
  capture({ ...live.official(200), authenticated: true });
  expect(read()).toMatchObject({ state: 'available', authenticated: true });
  expect(read()).not.toHaveProperty('credits');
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
