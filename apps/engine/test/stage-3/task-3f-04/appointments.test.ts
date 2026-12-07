import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { execute } from '@rawdesk/command-runtime/execute';
import { type AgentBindings, type HarnessSelection } from '@rawdesk/contracts/harness';
import type { Worker } from '@rawdesk/contracts/work';
import { accountBindingChange, accountBindingRef, registerAccount } from '@rawdesk/occupancy/accounts';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { rehearseMigration } from '@rawdesk/sqlite-store/writer-epoch';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { missingAccountNotice } from '../../../src/execution/account-config.js';
import { readOriginalAccountSnapshot } from '../../../src/execution/account-recovery.js';
import { mailHandlers } from '../../../src/server.js';
import { assignmentSettings, creatorAgent } from '../../../src/execution/round-config.js';
import { roleAgent } from '../../../src/execution/role-agent.js';
import { agentReaders } from '../../../src/execution/agent-commands.js';
import { consumeOpenPermit, takeOpen } from '../../../src/execution/dispatch.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { prepareMailWake, put } from '../../../src/execution/wake.js';
import { header, link } from '../../stage-2/task-11/fixture.js';
import { business, ceo, editor, fixture, global, host, office, owner, repo, world } from '../../stage-2/task-4/fixture.js';

const home = business('a');
function setup(db?: DatabaseSync) {
  const f = fixture(db), root = mkdtempSync(join(tmpdir(), 'rd-f04-appointment-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'engine',
    buildId: 'build', presets: '', previous: [], build: { buildId: 'build', artifactDigest: 'a'.repeat(64) } };
  const deps = { options, world, db: f.db, commit: worldCommit(f.writer, world, owner), idle: new Map(), prepareWake: prepareMailWake };
  const registration = { driverId: 'codex', execution: host, configRef: 'installed', authMode: 'subscription' as const };
  const profile = { executable: 'fixture', configDir: join(root, 'original-directory'), accountRef: 'stage-1', accountConfigVersion: 'rev-A',
    model: 'model', driverVersion: 'fixture-driver', currency: 'USD', estimatedMicros: 7, estimateSource: 'estimate', windows: [],
    credentials: { a: { ref: 'WORK_KEY' } } };
  const read = snapshotReader(f.db), signal = new AbortController().signal;
  const ctx = { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => read(q) }) };
  async function lookup(params: { view?: 'agents'; scope?: typeof global } = {}) {
    const query = { protocolMajor: 1, method: 'agents.bindings', target: world, commandId: 'list', params };
    const result = await agentReaders(options)['agents.bindings']!(query, ctx)[Symbol.asyncIterator]().next();
    return (result.value as AgentBindings).roles.find(row => row.role.roleId === editor.roleId)!;
  }
  function configure(kind: 'legacy' | '016') {
    if (kind === 'legacy') {
      writeFileSync(join(root, 'execution.json'), JSON.stringify(profile));
      f.write(tx => {
        for (const ref of [{ domain: 'organization.world', id: world.worldId }, { domain: 'organization.role', id: editor.roleId }])
          put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
      });
      return profile.accountRef;
    }
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { installed: { ...profile, driverId: 'codex' } } }));
    const handlers = accountHandlers({ agentLogin: () => ({ registration }) });
    const receipt = execute(f.writer, { protocolMajor: 1, commandId: 'select', method: 'occupancy.selectAgent', target: editor,
      expectedVersion: 0, params: { scope: home, agent: { driverId: 'codex', execution: host }, model: profile.model, occupancyGeneration: 0 } },
    owner, handlers['occupancy.selectAgent']);
    if ('error' in receipt) throw Error(JSON.stringify(receipt));
    return f.write(tx => tx.readRow(accountBindingRef(editor, home))!.value.selection as HarnessSelection).accountRef;
  }
  return { ...f, root, profile, deps, registration, configure, lookup };
}

for (const kind of ['legacy', '016'] as const) {
  for (const mail of ['world', 'business'] as const) {
    it('U19b ' + kind + ' ' + mail + ' mail uses the appointment shown by default and exact queries', async () => {
      const f = setup(), accountRef = f.configure(kind);
      const work = mail === 'world' ? global : home, workspace = mail === 'world' ? office : repo;
      const agent = { driverId: kind === 'legacy' ? 'claude' : 'codex', execution: host };
      const version = kind === 'legacy' ? 0 : 1;
      expect(f.offer(work, 'offer', workspace, editor).status).toBe('applied');
      const before = await f.lookup();
      expect(before).toMatchObject({ scope: home, selection: { accountRef }, bindingVersion: version });
      expect(await f.lookup({ scope: home, view: 'agents' })).toMatchObject({ scope: home, agent, bindingVersion: version });
      expect(await f.lookup({ scope: global })).toMatchObject({ scope: global, source: 'missing' });

      const prepared = prepareRound(f.deps, editor)!;
      expect(prepared.config).toMatchObject({ accountRef, configDir: f.profile.configDir, model: f.profile.model });
      const { intent } = prepared;
      expect(intent.messageIds).toEqual(['offer']);
      const opened = f.write(tx => {
        const frame = takeOpen(tx, intent.round.attemptId, link, { kind: 'tree.challenge', tree: intent.tree,
          header: header(intent.intentId), challenge: 'nonce' }, 'build')!;
        consumeOpenPermit(tx, prepared.budget, frame.permit);
        return frame;
      });
      expect(opened.permit.binding).toMatchObject({ ...work, accountRef: before.selection!.accountRef, execution: agent.execution });
      expect(opened.workspace).toEqual(workspace);
      expect(intent.credentials).toEqual(mail === 'business' ? [['ref', 1]] : []);
      expect(await f.lookup()).toMatchObject({ scope: home, selection: before.selection, occupancyGeneration: 1 });
      const snapshot = f.write(tx => readOriginalAccountSnapshot(tx, intent.round));
      expect(snapshot).toMatchObject({ scope: work, binding: opened.permit.binding, appointment: { accountRef, agent, scope: home, version,
        provenance: kind === 'legacy' ? 'legacy' : 'explicit' }, intent: { intentId: intent.intentId, workspace } });
    });
  }
}

it('U11 publishes one clearance with the binding and keeps adjacent roles, causes and work scopes open', async () => {
  const f = setup();
  f.write(tx => {
    for (const [role, scope] of [[editor, home], [editor, global], [ceo, home]] as const)
      tx.apply(missingAccountNotice(tx, role, scope));
    const neighbor = tx.readRow({ domain: 'owner-inbox.item', id: JSON.stringify(['execution.accountMissing', 'a', editor.roleId]) })!;
    put(tx, { domain: 'owner-inbox.item', id: 'unrelated' }, { ...neighbor.value, itemId: 'unrelated', kind: 'execution.ACCOUNT_LOGIN_REQUIRED' });
  });
  expect(await f.lookup()).toMatchObject({ source: 'missing' });
  const ref = f.configure('016');
  const row = (domain: string, id: string) => f.db.prepare("SELECT version,commit_sequence,value_json->>'$.status' AS status FROM current_rows WHERE domain=? AND id=?").get(domain, id);
  const notice = (businessId: string | null, roleId: string) => row('owner-inbox.item', JSON.stringify(['execution.accountMissing', businessId, roleId]));
  const commitSequence = row('occupancy.accountBinding', accountBindingRef(editor, home).id)!.commit_sequence;
  expect(notice('a', editor.roleId)).toEqual({ version: 2, commit_sequence: commitSequence, status: 'resolved' });
  expect([notice(null, editor.roleId), notice('a', ceo.roleId), row('owner-inbox.item', 'unrelated')].map(r => r?.status))
    .toEqual(['open', 'open', 'open']);
  expect(await f.lookup()).toMatchObject({ selection: { accountRef: ref } });
});

it('reads a v15 write through 016 and leaves the original admission intact across a new and then an old binding command', async () => {
  const db = new DatabaseSync(':memory:');
  const migrations = new URL('../../../../../packages/sqlite-store/migrations/', import.meta.url);
  for (const path of readdirSync(migrations).sort().filter(path => Number(path.slice(0, 3)) <= 15)) {
    db.exec(readFileSync(new URL(path, migrations), 'utf8'));
    if (path.startsWith('001-')) db.prepare('INSERT INTO world_state(singleton,device_id,instance_id,world_id) VALUES(1,?,?,?)')
      .run(world.deviceId, world.instanceId, world.worldId);
  }
  const f = setup(db);
  writeFileSync(join(f.root, 'execution.json'), JSON.stringify({ accounts: { installed: { ...f.profile, driverId: 'codex' } } }));
  const original = f.write(tx => {
    const login = registerAccount(tx, f.registration);
    tx.apply(login.changes);
    tx.apply(accountBindingChange({ role: editor, scope: home, occupancyGeneration: 0, version: 1,
      selection: { accountRef: login.result.accountRef, model: 'original' } }));
    return login.result.accountRef;
  });
  expect(f.post(home, 'original-mail', repo, editor).status).toBe('received');
  const wake = prepareRound(f.deps, editor)!;
  const frozen = () => f.write(tx => readOriginalAccountSnapshot(tx, wake.intent.round));
  const before = frozen()!;
  expect(before).toMatchObject({ account: { accountRef: original }, binding: { grantVersion: 1, accountRef: original },
    profile: { configDir: f.profile.configDir }, intent: { workspace: repo, credentials: [['ref', 1]] } });
  const ledgers = db.prepare("SELECT * FROM current_rows WHERE domain LIKE 'budget.%' ORDER BY domain,id");
  const reserved = ledgers.all();
  const migration = rehearseMigration(db);
  expect(migration.before.schemaVersion).toBe(15);
  expect(migration.after.schemaVersion).toBeGreaterThanOrEqual(16);
  expect(await f.lookup()).toMatchObject({ selection: { accountRef: original, model: 'original' } });
  const alt = { ...f.registration, configRef: 'other' };
  const handlers = accountHandlers({ agentLogin: () => ({ registration: alt }) });
  const select = execute(f.writer, { protocolMajor: 1, target: ceo, commandId: 'new', method: 'occupancy.selectAgent', expectedVersion: 0,
    params: { agent: { driverId: 'codex', execution: host }, scope: home, occupancyGeneration: 0 } }, owner, handlers['occupancy.selectAgent']);
  expect(select.status).toBe('applied');
  const raw = f.write(tx => tx.readRow(accountBindingRef(ceo, home))!.value);
  expect(raw.selection).toMatchObject({ driverId: 'codex' });
  expect(raw).not.toHaveProperty('agent');
  const old = execute(f.writer, { protocolMajor: 1, target: ceo, commandId: 'old', method: 'occupancy.bindAccount', expectedVersion: 1,
    params: { scope: home, selection: { accountRef: original }, occupancyGeneration: 0 } }, owner, handlers['occupancy.bindAccount']);
  expect(old.status).toBe('applied');
  // Reappointment at the source seat must never change which login or workspace admitted the old mail.
  f.write(tx => tx.apply(accountBindingChange({ role: editor, scope: home, occupancyGeneration: 1, version: 2,
    selection: raw.selection as HarnessSelection })));
  expect((await f.lookup()).selection?.accountRef).not.toBe(original);
  expect(frozen()).toEqual(before);
  expect(prepareRound(f.deps, editor, wake.intent)?.config).toMatchObject({ accountRef: original, configDir: f.profile.configDir });
  expect(f.write(tx => readOriginalAccountSnapshot(tx, { ...wake.intent.round, occupancyGeneration: 99 }))).toBeUndefined();
  expect(ledgers.all()).toEqual(reserved);
});

it('keeps the creation provenance on both the new role and Worker until an explicit reappointment', () => {
  const f = setup(), accountRef = f.configure('016');
  const options = { ...f.deps.options, presets: fileURLToPath(new URL('../../../../../presets/', import.meta.url)) };
  const caller = sessionCaller({ ...home, role: editor, execution: host, revoked: false, sessionId: 'creator',
    occupancyGeneration: 1, tokenDigest: 'a'.repeat(64), tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } });
  const role = { ...world, roleId: 'new-role' };
  const create = execute(f.writer, { protocolMajor: 1, method: 'organization.create', commandId: 'new-role', target: world,
    expectedVersion: 0, params: { kind: 'role', id: role.roleId, displayName: '编辑', executionScope: home } }, caller,
  mailHandlers(options.presets, world, f.root, creatorAgent(f.root))('organization.create'));
  const unused = (): never => { throw Error('Unexpected worker service'); };
  const spawn = execute(f.writer, { protocolMajor: 1, commandId: 'worker', method: 'organization.spawnWorker', target: editor,
    params: { displayName: '临时编辑', presetRoleKey: editor.roleId } }, caller,
  assignmentHandlers({ settingsFor: assignmentSettings(options, world), sessions: { revoke: unused }, artifacts: { registered: unused } })['organization.spawnWorker']);
  if ('error' in create || 'error' in spawn) throw Error(JSON.stringify([create, spawn]));
  for (const [seat, receipt] of [[role, create], [(spawn.result as Worker).role, spawn]] as const) {
    expect(f.write(tx => roleAgent(tx, seat))).toMatchObject({ provenance: 'inherited', version: 1, selectionScope: home,
      execution: host, selection: { accountRef } });
    const rows = f.db.prepare("SELECT DISTINCT commit_sequence FROM current_rows WHERE id=? AND domain IN ('occupancy.accountBinding','organization.inheritedAgent')");
    expect(rows.all(accountBindingRef(seat, home).id)).toEqual([{ commit_sequence: receipt.commitSequence }]);
  }
  const replace = execute(f.writer, { protocolMajor: 1, method: 'occupancy.bindAccount', commandId: 'reappoint', target: role,
    expectedVersion: 1, params: { scope: home, selection: { accountRef }, occupancyGeneration: 0 } }, owner, accountHandlers({})['occupancy.bindAccount']);
  expect(replace.status).toBe('applied');
  expect(f.write(tx => roleAgent(tx, role))).toMatchObject({ provenance: 'explicit', version: 2, selection: { accountRef } });
});
