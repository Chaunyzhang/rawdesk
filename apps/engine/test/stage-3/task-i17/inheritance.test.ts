import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { AgentBindings } from '@rawdesk/contracts/harness';
import type { Worker } from '@rawdesk/contracts/work';
import { accountBindingChange, accountBindingRef, registerAccount } from '@rawdesk/occupancy/accounts';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { mailHandlers } from '../../../src/server.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { accountRecheckRef } from '../../../src/execution/account-recovery.js';
import { agentReaders, companyAgentProfiles } from '../../../src/execution/agent-commands.js';
import { creatorAgent, assignmentSettings } from '../../../src/execution/round-config.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { prepareMailWake, put } from '../../../src/execution/wake.js';
import { business, ceo, company, editor, fixture, global, host, office, owner } from '../../stage-2/task-4/fixture.js';
import { openLoginItems, seat } from '../../stage-2/task-23/fixture.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'rd-i17-ichain-')), f = fixture();
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: root, buildId: 'b',
    presets: fileURLToPath(new URL('../../../../../presets/', import.meta.url)), build: { buildId: 'b', artifactDigest: 'a'.repeat(64) }, previous: [] };
  return { f, root, options };
}

it.each(['explicit', 'legacy'] as const)('shows the creator’s %s Agent on both new appointments without passing a scope', async source => {
  const { f, root, options } = setup(), scope = business('a');
  const profile = { executable: 'fixture', configDir: root, model: 'creator-model', accountRef: 'legacy-agent', accountConfigVersion: '1',
    driverVersion: 'sdk', currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [] };
  writeFileSync(join(root, 'execution.json'), JSON.stringify(profile));
  const accountRef = f.write(tx => {
    for (const ref of [{ domain: 'organization.company', id: company.companyId }, { domain: 'organization.role', id: ceo.roleId }])
      put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
    if (source === 'legacy') return profile.accountRef;
    const login = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: root });
    tx.apply(login.changes);
    tx.apply(accountBindingChange({ role: ceo, scope: global, version: 1, occupancyGeneration: 0,
      selection: { accountRef: login.result.accountRef, driverId: 'claude', model: profile.model } }));
    return login.result.accountRef;
  });
  const caller = sessionCaller({ ...global, role: ceo, tokenDigest: '1'.repeat(64), execution: host, revoked: false,
    occupancyGeneration: 1, sessionId: 's', tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } });
  const role = { ...company, roleId: 'new-editor' };
  const create = execute(f.writer, { protocolMajor: 1, method: 'organization.create', commandId: 'create', target: company,
    expectedVersion: 0, params: { kind: 'role', id: role.roleId, displayName: '新编辑', executionScope: scope } }, caller,
  mailHandlers(options.presets, company, root, creatorAgent(root))('organization.create'));
  const unused = (): never => { throw Error('Unexpected worker service'); };
  const spawn = execute(f.writer, { protocolMajor: 1, commandId: 'worker', method: 'organization.spawnWorker', target: editor,
    params: { displayName: '临时编辑', presetRoleKey: editor.roleId } }, caller,
  assignmentHandlers({ settingsFor: assignmentSettings(options, company), sessions: { revoke: unused },
    artifacts: { registered: unused } })['organization.spawnWorker']);
  if ('error' in create || 'error' in spawn) throw Error(JSON.stringify([create, spawn]));
  const signal = new AbortController().signal, read = snapshotReader(f.db);
  const ctx = { signal, caller: owner, company: () => ({ changed: signal, read: async (q = {}) => read(q) }) };
  const reader = agentReaders(options)['agents.bindings']!;
  const result = await reader({ method: 'agents.bindings', protocolMajor: 1, target: company, commandId: 'read',
    params: { view: 'agents' } }, ctx)[Symbol.asyncIterator]().next();
  const rows = f.db.prepare('SELECT commit_sequence AS seq,value_json AS value FROM current_rows WHERE domain=? AND id=?');
  for (const [newRole, receipt] of [[role, create], [(spawn.result as Worker).role, spawn]] as const) {
    expect((result.value as AgentBindings).roles).toContainEqual(expect.objectContaining({ role: newRole, scope, source,
      bindingVersion: source === 'explicit' ? 1 : 0, model: profile.model, agent: { execution: host, driverId: 'claude' } }));
    const { id } = accountBindingRef(newRole, scope);
    if (source === 'explicit') {
      const route = JSON.stringify([host.deviceId, host.instanceId, 'claude', id]);
      expect(rows.get('occupancy.agentBinding', id)?.seq).toBe(receipt.commitSequence);
      expect(rows.get('occupancy.accountBinding', id)?.seq).toBe(receipt.commitSequence);
      const login = rows.get('occupancy.agentLoginRoute', route);
      expect(login?.seq).toBe(receipt.commitSequence);
      expect(JSON.parse(String(login?.value))).toEqual({ loginRef: accountRef });
    } else {
      expect(rows.get('organization.inheritedLegacyAgent', id)?.seq).toBe(receipt.commitSequence);
      expect(rows.get('occupancy.accountBinding', id)).toBeUndefined();
    }
  }
});

it('rescans the business Agent and rechecks the original company-scope session after login', () => {
  const { f, root, options } = setup(), home = business('a');
  const a = seat(f, editor, global, office, { bindingScope: home });
  a.terminal('ACCOUNT_LOGIN_REQUIRED');
  expect(openLoginItems(f)).toContainEqual(expect.objectContaining({ sourceRole: editor, ...global }));
  const { identity, state } = a.official(2000);
  const local = { name: 'Codex', executable: 'fixture', configDir: root, registration: identity.registration,
    authenticated: true, state: 'available', observation: state };
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ localAgents: [local], agentSubjects: { [identity.registration.configRef]: identity } }));
  const profiles = companyAgentProfiles(options, f.db, companyCommit(f.writer, company, owner), () => true, () => {});
  try {
    profiles.rescanned();
    expect(openLoginItems(f)).toHaveLength(0);
    expect(a.state().state).toBe('available');
    const pending = (scope: typeof global) => accountRecheckRef(editor, a.target.round.sessionId, scope, a.accountRef);
    f.write(tx => {
      expect(tx.readRow(pending(global))?.value.pending).toBe(true);
      expect(tx.readRow(pending(home))).toBeUndefined();
    });
  } finally { profiles.close(); }
});


it('files the discovered login and clears the missing Agent for the same queued work scope', () => {
  const { f, root, options } = setup(), home = business('a');
  const commit = companyCommit(f.writer, company, owner);
  const open = () => prepareRound({ options, db: f.db, company, commit, idle: new Map(), prepareWake: prepareMailWake }, editor);
  expect(f.offer(global, 'unassigned', office, editor).status).toBe('applied');
  expect(open()).toBeUndefined();
  const registration = { execution: host, driverId: 'codex', configRef: 'official', authMode: 'subscription' as const };
  f.write(tx => {
    const login = registerAccount(tx, registration);
    tx.apply(login.changes);
    tx.apply(accountBindingChange({ role: editor, scope: home, version: 1, occupancyGeneration: 0,
      selection: { accountRef: login.result.accountRef, driverId: 'codex' } }));
  });
  const profile = { driverId: 'codex', executable: 'fixture', configDir: root, model: 'work', driverVersion: 'test',
    currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [] };
  const agent = { ...profile, registration, name: 'Codex', authenticated: false, state: 'loginRequired',
    observation: { accountRef: 'official', state: 'loginRequired', observedAtMs: 1000, sourceRef: 'scan/1' } };
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ localAgents: [agent], accounts: { official: profile } }));
  const missing = f.db.prepare("SELECT value_json ->> '$.status' AS status FROM current_rows WHERE domain='owner-inbox.item' AND id=?");
  const reminder = JSON.stringify(['execution.accountMissing', null, editor.roleId]);
  expect(missing.get(reminder)?.status).toBe('open');
  const profiles = companyAgentProfiles(options, f.db, commit, () => true, () => {});
  try {
    profiles.rescanned();
    expect(open()).toBeUndefined();
    expect(missing.get(reminder)?.status).toBe('resolved');
    expect(openLoginItems(f)).toEqual([expect.objectContaining({ sourceRole: editor, ...global })]);
  } finally { profiles.close(); }
});
