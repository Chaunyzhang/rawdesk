import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { execute } from '@rawdesk/command-runtime/execute';
import { type AgentBindings, type HarnessSelection } from '@rawdesk/contracts/harness';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import type { SessionToken, Worker } from '@rawdesk/contracts/work';
import { accountBindingChange, accountBindingRef, readRegisteredAccount, registerAccount } from '@rawdesk/occupancy/accounts';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { groups, readTools, sessionReadContext } from '../../src/runtime/readers.js';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { missingAccountNotice } from '../../src/execution/account-config.js';
import { readOriginalAccountSnapshot } from '../../src/execution/account-recovery.js';
import { mailHandlers } from '../../src/server.js';
import { assignmentSettings, creatorAgent } from '../../src/execution/round-config.js';
import { checkRoleReadiness } from '../../src/execution/role-readiness.js';
import { roleAgent } from '../../src/execution/role-agent.js';
import { agentReaders } from '../../src/execution/agent-commands.js';
import { consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { prepareMailWake, put } from '../../src/execution/wake.js';
import { header, link } from '../support/role-commands.js';
import { business, ceo, editor, fixture, global, host, office, owner, repo, world } from '../support/world.js';

const home = business('a');
function setup(db?: DatabaseSync) {
  const f = fixture(db), root = mkdtempSync(join(tmpdir(), 'rd-f04-appointment-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'engine',
    buildId: 'build', previous: [], build: { buildId: 'build', artifactDigest: 'a'.repeat(64) } };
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
  function configure() {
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

for (const mail of ['world', 'business'] as const) {
  it(mail + ' mail uses the appointment shown by default and exact queries', async () => {
    const f = setup(), accountRef = f.configure();
    const work = mail === 'world' ? global : home, workspace = mail === 'world' ? office : repo;
    const agent = { driverId: 'codex', execution: host };
    const version = 1;
    expect(f.offer(work, 'offer', workspace, editor).status).toBe('applied');
    const before = await f.lookup();
    expect(before).toMatchObject({ scope: home, selection: { accountRef }, bindingVersion: version });
    expect(await f.lookup({ scope: home, view: 'agents' })).toMatchObject({ scope: home, agent, bindingVersion: version });
    expect(await f.lookup({ scope: global })).toMatchObject({ scope: global, source: 'missing' });

    const prepared = prepareRound(f.deps, editor)!;
    expect(prepared.config).toMatchObject({ accountRef, configDir: f.profile.configDir, model: f.profile.model });
    expect(prepared.scope).toEqual(home);
    const { intent } = prepared;
    expect(intent.messageIds).toEqual(['offer']);
    const opened = f.write(tx => {
      const frame = takeOpen(tx, intent.round.attemptId, link, { kind: 'tree.challenge', tree: intent.tree,
        header: header(intent.intentId), challenge: 'nonce' }, 'build')!;
      consumeOpenPermit(tx, prepared.budget, frame.permit);
      return frame;
    });
    expect(opened.permit.binding).toMatchObject({ ...home, accountRef: before.selection!.accountRef, execution: agent.execution });
    expect(opened.workspace).toEqual(workspace);
    expect(intent.credentials).toEqual([['ref', 1]]);
    expect(await f.lookup()).toMatchObject({ scope: home, selection: before.selection, occupancyGeneration: 1 });
    const snapshot = f.write(tx => readOriginalAccountSnapshot(tx, intent.round));
    expect(snapshot).toMatchObject({ scope: home, binding: opened.permit.binding, appointment: { accountRef, agent, scope: home, version,
      provenance: 'explicit' }, intent: { intentId: intent.intentId, workspace } });
  });
}

it('publishes one clearance with the binding and keeps adjacent roles, causes and work scopes open', async () => {
  const f = setup();
  f.write(tx => {
    for (const [role, scope] of [[editor, home], [editor, global], [ceo, home]] as const)
      tx.apply(missingAccountNotice(tx, role, scope));
    const neighbor = tx.readRow({ domain: 'owner-inbox.item', id: JSON.stringify(['execution.accountMissing', 'a', editor.roleId]) })!;
    put(tx, { domain: 'owner-inbox.item', id: 'unrelated' }, { ...neighbor.value, itemId: 'unrelated', kind: 'execution.ACCOUNT_LOGIN_REQUIRED' });
  });
  expect(await f.lookup()).toMatchObject({ source: 'missing' });
  const ref = f.configure();
  const row = (domain: string, id: string) => f.db.prepare("SELECT version,commit_sequence,value_json->>'$.status' AS status FROM current_rows WHERE domain=? AND id=?").get(domain, id);
  const notice = (businessId: string | null, roleId: string) => row('owner-inbox.item', JSON.stringify(['execution.accountMissing', businessId, roleId]));
  const commitSequence = row('occupancy.accountBinding', accountBindingRef(editor, home).id)!.commit_sequence;
  expect(notice('a', editor.roleId)).toEqual({ version: 2, commit_sequence: commitSequence, status: 'resolved' });
  expect([notice(null, editor.roleId), notice('a', ceo.roleId), row('owner-inbox.item', 'unrelated')].map(r => r?.status))
    .toEqual(['open', 'open', 'open']);
  expect(await f.lookup()).toMatchObject({ selection: { accountRef: ref } });
});

it('reads a v15 write through 016 and leaves the original admission intact across a new and then an old binding command', async () => {
  const db = openWorldDatabase({ path: ':memory:', world });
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
  expect(await f.lookup()).toMatchObject({ selection: { accountRef: original, model: 'original' } });
  const alt = { ...f.registration, configRef: 'other' };
  const handlers = accountHandlers({
    agentLogin(tx, _agent, _prev, loginRef) {
      if (loginRef) {
        const account = readRegisteredAccount(tx, loginRef)?.account;
        return account && { registration: account.registration, accountRef: account.accountRef };
      }
      return { registration: alt };
    },
  });
  const select = execute(f.writer, { protocolMajor: 1, target: ceo, commandId: 'new', method: 'occupancy.selectAgent', expectedVersion: 0,
    params: { agent: { driverId: 'codex', execution: host }, scope: global, occupancyGeneration: 0 } }, owner, handlers['occupancy.selectAgent']);
  expect(select.status).toBe('applied');
  const raw = f.write(tx => tx.readRow(accountBindingRef(ceo, global))!.value);
  expect(raw.selection).toMatchObject({ driverId: 'codex' });
  expect(raw).not.toHaveProperty('agent');
  const reselected = execute(f.writer, { protocolMajor: 1, target: ceo, commandId: 'reselect', method: 'occupancy.selectAgent', expectedVersion: 1,
    params: { scope: global, agent: { driverId: 'codex', execution: host }, loginRef: original, occupancyGeneration: 0 } }, owner, handlers['occupancy.selectAgent']);
  expect(reselected.status).toBe('applied');
  // Reappointment at the source seat must never change which login or workspace admitted the old mail.
  f.write(tx => tx.apply(accountBindingChange({ role: editor, scope: home, occupancyGeneration: 1, version: 2,
    selection: raw.selection as HarnessSelection })));
  expect((await f.lookup()).selection?.accountRef).not.toBe(original);
  expect(frozen()).toEqual(before);
  expect(prepareRound(f.deps, editor, wake.intent)?.config).toMatchObject({ accountRef: original, configDir: f.profile.configDir });
  expect(f.write(tx => readOriginalAccountSnapshot(tx, { ...wake.intent.round, occupancyGeneration: 99 }))).toBeUndefined();
  expect(ledgers.all()).toEqual(reserved);
});

function applyTeam(f: ReturnType<typeof setup>, { creator = editor, withNodeScope = false, plugin = false } = {}) {
  const caller = sessionCaller({ ...home, role: creator, execution: host, revoked: false, sessionId: 'creator',
    occupancyGeneration: 1, tokenDigest: 'a'.repeat(64), tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } });
  const org = { key: 'test-org' }, node = { key: 'team' };
  const steps = [
    { op: 'org', ...org, displayName: 'Test' },
    { op: 'node', ...node, org, displayName: 'Team', kind: 'test', carriesBudget: withNodeScope, carriesCredentials: false,
      executionScope: withNodeScope ? node : 'world' },
    ...['review', 'data'].map(key => ({ op: 'role', key, org, node, displayName: key, responsibility: key, prompt: key,
      executionScope: withNodeScope && key === 'data' ? node : 'world' })),
    { op: 'link', org, kind: 'handoff', from: { key: 'review' }, to: { key: 'data' }, responsibility: 'review data' },
  ];
  const handler = mailHandlers(world, f.root, creatorAgent(f.root),
    plugin ? () => ({ id: 'fixture', version: '1.0.0' }) : undefined)('organization.apply');
  const apply = (commandId: string) => {
    const receipt = execute(f.writer, { protocolMajor: 1, method: 'organization.apply', commandId, target: world,
      params: { requestId: 'team', steps } }, caller, handler);
    if ('error' in receipt) throw Error(JSON.stringify(receipt));
    return { keys: (receipt.result as { keys: Record<string, string> }).keys, seq: receipt.commitSequence };
  };
  const { keys, seq } = apply('create-team');
  return { review: { ...world, roleId: keys.review! }, data: { ...world, roleId: keys.data! },
    node: business(keys.team!), seq, replay: () => apply('again') };
}

function bindingTools(f: ReturnType<typeof setup>) {
  const session: SessionToken = { ...global, role: { ...world, roleId: 'raw' }, tokenDigest: 'b'.repeat(64), execution: host,
    revoked: false, occupancyGeneration: 1, sessionId: 'raw', tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } };
  const readers = agentReaders(f.deps.options), snapshot = snapshotReader(f.db);
  let reads = 0;
  const context = sessionReadContext(world, async query => { reads++; return snapshot(query); });
  const tools = createSessionTools(groups, readTools(readers, context));
  const args = (scope?: typeof global) => ({ target: world, params: { view: 'agents', ...(scope && { scope }) } });
  async function mcp(scope?: typeof global, fullResult = false) {
    const call = { name: 'agents_bindings', arguments: args(scope) };
    const params = fullResult ? { name: 'tools_call', arguments: { ...call, fullResult } } : call;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params });
    const bytesBase64 = Buffer.from('POST /fixture HTTP/1.1\r\n\r\n' + body).toString('base64');
    const before = reads;
    const response = await sessionHttpReply(tools, { bytesBase64, commandId: 'read' }, () => session);
    const reply = JSON.parse(Buffer.from(response, 'base64').toString().split('\r\n\r\n')[1]!);
    expect(reply).toMatchObject({ result: { isError: false } });
    expect(reads - before).toBe(1);
    const text = reply.result.content[0].text;
    expect(text).not.toMatch(/accountRef|configRef|configDir|credentials|loginRef|registration|selection|WORK_KEY/);
    const result = JSON.parse(text) as AgentBindings;
    return (role: typeof editor) => result.roles.find(row => row.role.roleId === role.roleId)!;
  }
  async function cli(scope: typeof global) {
    const wire = { ...args(scope), protocolMajor: 1, commandId: 'read', method: 'agents.bindings' };
    return await readTools(readers, context, 'cli').get(wire.method)!(wire, sessionCaller(session)) as AgentBindings;
  }
  return { mcp, cli };
}

it('separates exact node values from the inherited world appointment in direct and full MCP reads', async () => {
  const f = setup(), accountRef = f.configure();
  const { review, data, node } = applyTeam(f);
  const { mcp, cli } = bindingTools(f);
  const agent = { driverId: 'codex', execution: host };
  const inherited = { scope: global, source: 'explicit', bindingVersion: 1, provenance: 'inherited', agent, model: f.profile.model };
  expect(f.offer(global, 'first-offer', office, review, editor).status).toBe('applied');
  expect(prepareRound(f.deps, review)).toMatchObject({ scope: global, config: { accountRef } });
  const plain = await cli(node);
  expect(harnessValidator('#/definitions/AgentBindings')(plain)).toBe(true);
  for (const full of [false, true]) {
    const scoped = await mcp(node, full);
    for (const role of [review, data]) {
      const exact = plain.roles.find(row => row.role.roleId === role.roleId)!;
      expect(exact).toEqual({ role, displayName: role === review ? 'review' : 'data', scope: node, source: 'missing',
        bindingVersion: 0, occupancyGeneration: role === review ? 1 : 0 });
      expect(scoped(role)).toEqual({ ...exact, effective: { ...inherited, permissionMode: 'full-access' } });
    }
    expect(scoped(ceo)).toMatchObject({ effective: { scope: global, source: 'missing', bindingVersion: 0 } });
    expect(scoped(editor)).toMatchObject({ effective: { scope: home, provenance: 'explicit', agent } });
  }
  const defaults = await mcp();
  expect(defaults(data)).toMatchObject(inherited);
  expect(defaults(data)).not.toHaveProperty('effective');
  expect(defaults(ceo)).not.toHaveProperty('provenance');
  const select = accountHandlers({ agentLogin: () => ({ registration: f.registration, accountRef }) })['occupancy.selectAgent'];
  const replace = (commandId: string, { scope, bindingVersion, occupancyGeneration }: AgentBindings['roles'][number]) =>
    execute(f.writer, { protocolMajor: 1, method: 'occupancy.selectAgent', target: data, commandId, expectedVersion: bindingVersion,
      params: { scope, occupancyGeneration, agent } }, owner, select);
  expect(replace('wrong-node', (await mcp(node))(data))).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.scope.scopeId' } });
  expect(replace('wrong-generation', { ...defaults(data), occupancyGeneration: 1 }))
    .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.occupancyGeneration' } });
  expect(replace('replace', defaults(data))).toMatchObject({ status: 'applied' });
  expect(replace('stale', defaults(data))).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'expectedVersion' } });
  expect((await mcp(node, true))(data)).toMatchObject({ scope: node, source: 'missing', bindingVersion: 0,
    effective: { scope: global, source: 'explicit', provenance: 'explicit', bindingVersion: 2, agent } });
});

it('reports the seat even if a different scope has its own binding and keeps unavailable inheritance distinct from missing', async () => {
  const f = setup(), accountRef = f.configure();
  const { review, data, node } = applyTeam(f, { withNodeScope: true });
  const { mcp } = bindingTools(f);
  f.write(tx => tx.apply(accountBindingChange({ role: review, scope: node, occupancyGeneration: 0, version: 1,
    selection: { driverId: 'codex', accountRef, model: 'other' } })));
  const scoped = await mcp(node);
  expect(scoped(review)).toMatchObject({ scope: node, model: 'other', provenance: 'explicit',
    effective: { scope: global, provenance: 'inherited', model: f.profile.model } });
  expect(scoped(data)).toMatchObject({ scope: node, provenance: 'inherited', model: f.profile.model });
  expect(scoped(data)).not.toHaveProperty('effective');
  expect((await mcp(global))(data)).toMatchObject({ source: 'missing', effective: { scope: node, provenance: 'inherited' } });
  const route = { domain: 'occupancy.agentLoginRoute', id: JSON.stringify([host.deviceId, host.instanceId, 'codex', accountBindingRef(data, node).id]) };
  f.write(tx => tx.apply({ deletes: [{ ref: route, expectedVersion: 1 }] }));
  expect((await mcp(global, true))(data)).toMatchObject({ source: 'missing', bindingVersion: 0,
    effective: { scope: node, source: 'unavailable', provenance: 'inherited', bindingVersion: 1 } });
});

it('normalizes RAW to the world seat and never lends its appointment to unbound or archived roles', async () => {
  const f = setup(), accountRef = f.configure();
  const raw = { ...world, roleId: 'raw' };
  const { review, data, node } = applyTeam(f, { creator: ceo });
  f.write(tx => {
    put(tx, { domain: 'organization.role', id: raw.roleId }, { ...global, address: raw,
      organization: { archived: false, values: { executionScope: global, displayName: 'RAW' } } });
    tx.apply(accountBindingChange({ role: raw, scope: global, occupancyGeneration: 0, version: 1,
      selection: { driverId: 'codex', accountRef, model: 'raw-model' } }));
    const ref = { domain: 'organization.role', id: data.roleId };
    const row = tx.readRow(ref)!.value;
    put(tx, ref, { ...row, organization: { ...row.organization as object, archived: true } });
  });
  const scoped = await bindingTools(f).mcp(node, true);
  expect(scoped(raw)).toMatchObject({ scope: global, model: 'raw-model', provenance: 'explicit', bindingVersion: 1 });
  expect(scoped(raw)).not.toHaveProperty('effective');
  expect(scoped(review)).toMatchObject({ scope: node, source: 'missing', bindingVersion: 0 });
  expect(scoped(review)).toHaveProperty('effective', { scope: global, source: 'missing', bindingVersion: 0 });
  expect(scoped(data)).toBeUndefined();
});

it('binds both new seats in the batch commit so the first assignment can start without a manual selection', () => {
  const f = setup(), accountRef = f.configure();
  const { review, data, seq, replay } = applyTeam(f);
  for (const role of [review, data]) {
    expect(f.write(tx => checkRoleReadiness(tx, role, global, { instance: host, instanceRoot: f.root })))
      .toMatchObject({ ready: true, account: { provenance: 'inherited', selection: { accountRef }, selectionScope: global } });
    const rows = f.db.prepare("SELECT commit_sequence FROM current_rows WHERE id=? AND domain IN ('occupancy.accountBinding','organization.inheritedAgent')");
    expect(rows.all(accountBindingRef(role, global).id)).toEqual([{ commit_sequence: seq }, { commit_sequence: seq }]);
  }
  replay();
  expect(f.offer(global, 'first-offer', office, review, editor).status).toBe('applied');
  const prepared = prepareRound(f.deps, review);
  expect(prepared?.config.accountRef).toBe(accountRef);
  expect(prepared?.intent.messageIds).toEqual(['first-offer']);
  expect(f.offer(global, 'second-offer', office, data, review).status).toBe('applied');
  const child = prepareRound(f.deps, data);
  expect(child?.config.accountRef).toBe(accountRef);
  expect(child?.intent.messageIds).toEqual(['second-offer']);
});

it('uses each new seat’s own scope and preserves a later explicit appointment when the request replays', () => {
  const f = setup(), accountRef = f.configure();
  const { review, data, node, replay } = applyTeam(f, { withNodeScope: true });
  expect(f.write(tx => roleAgent(tx, review))).toMatchObject({ selectionScope: global, provenance: 'inherited' });
  expect(f.write(tx => roleAgent(tx, data))).toMatchObject({ selectionScope: node, provenance: 'inherited' });
  expect(f.write(tx => roleAgent(tx, data, global)).source).toBe('missing');
  const selected = execute(f.writer, { protocolMajor: 1, method: 'occupancy.selectAgent', commandId: 'explicit', target: data,
    expectedVersion: 1, params: { scope: node, agent: { driverId: 'codex', execution: host }, occupancyGeneration: 0 } },
  owner, accountHandlers({ agentLogin: () => ({ registration: f.registration, accountRef }) })['occupancy.selectAgent']);
  expect(selected.status).toBe('applied');
  replay();
  expect(f.write(tx => roleAgent(tx, data))).toMatchObject({ provenance: 'explicit', version: 2, selectionScope: node });
});

it('does not pick another seat’s account when the creator has no appointment', () => {
  const f = setup();
  f.configure();
  const { review, data } = applyTeam(f, { creator: ceo });
  for (const role of [review, data]) expect(f.write(tx => roleAgent(tx, role)).source).toBe('missing');
});

it('does not extend a role session’s appointment to seats created by a plugin', () => {
  const f = setup();
  f.configure();
  const { review, data } = applyTeam(f, { plugin: true });
  for (const role of [review, data]) expect(f.write(tx => roleAgent(tx, role)).source).toBe('missing');
});

it('keeps the creation provenance on both the new role and Worker until an explicit reappointment', () => {
  const f = setup(), accountRef = f.configure();
  const options = { ...f.deps.options };
  const caller = sessionCaller({ ...home, role: editor, execution: host, revoked: false, sessionId: 'creator',
    occupancyGeneration: 1, tokenDigest: 'a'.repeat(64), tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } });
  const role = { ...world, roleId: 'new-role' };
  const create = execute(f.writer, { protocolMajor: 1, method: 'organization.create', commandId: 'new-role', target: world,
    expectedVersion: 0, params: { kind: 'role', id: role.roleId, displayName: '编辑', executionScope: home } }, caller,
  mailHandlers(world, f.root, creatorAgent(f.root))('organization.create'));
  const unused = (): never => { throw Error('Unexpected worker service'); };
  const spawn = execute(f.writer, { protocolMajor: 1, commandId: 'worker', method: 'organization.spawnWorker', target: editor,
    params: { displayName: '临时编辑', baseRoleId: editor.roleId } }, caller,
  assignmentHandlers({ settingsFor: assignmentSettings(options, world), sessions: { revoke: unused }, artifacts: { registered: unused } })['organization.spawnWorker']);
  if ('error' in create || 'error' in spawn) throw Error(JSON.stringify([create, spawn]));
  for (const [seat, receipt] of [[role, create], [(spawn.result as Worker).role, spawn]] as const) {
    expect(f.write(tx => roleAgent(tx, seat))).toMatchObject({ provenance: 'inherited', version: 1, selectionScope: home,
      execution: host, selection: { accountRef } });
    const rows = f.db.prepare("SELECT DISTINCT commit_sequence FROM current_rows WHERE id=? AND domain IN ('occupancy.accountBinding','organization.inheritedAgent')");
    expect(rows.all(accountBindingRef(seat, home).id)).toEqual([{ commit_sequence: receipt.commitSequence }]);
  }
  const replace = execute(f.writer, { protocolMajor: 1, method: 'occupancy.selectAgent', commandId: 'reappoint', target: role,
    expectedVersion: 1, params: { scope: home, agent: { driverId: 'codex', execution: host }, loginRef: accountRef, occupancyGeneration: 0 } },
  owner, accountHandlers({ agentLogin: () => ({ registration: f.registration, accountRef }) })['occupancy.selectAgent']);
  expect(replace.status).toBe('applied');
  expect(f.write(tx => roleAgent(tx, role))).toMatchObject({ provenance: 'explicit', version: 2, selection: { accountRef } });
});
