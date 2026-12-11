import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { HarnessSelection } from '@rawdesk/contracts/harness';
import type { Worker } from '@rawdesk/contracts/work';
import { readAccountBinding, readAgentBinding, registerAccount } from '@rawdesk/occupancy/accounts';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { agentReaders } from '../../src/execution/agent-commands.js';
import { accountProfileSnapshotRef } from '../../src/execution/account-recovery.js';
import { worldPlacement } from '../../src/execution/placement.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { assignmentSettings, creatorAgent } from '../../src/execution/round-config.js';
import type { IdleRound } from '../../src/execution/round-preparation.js';
import { prepareAdoption } from '../../src/execution/vendor-turn.js';
import { prepareMailWake, put } from '../../src/execution/wake.js';
import { createSessionTools } from '../../src/mcp/server.js';
import { groups } from '../../src/runtime/readers.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../src/server.js';
import { business, ceo, editor, fixture, global, host, owner, world } from '../support/world.js';
import { header, link, running } from '../support/role-commands.js';

const roleActor = sessionCaller({ ...global, role: ceo, tokenDigest: '1'.repeat(64), execution: host, revoked: false,
  occupancyGeneration: 1, sessionId: 's', tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } });

const claudeTable = {
  state: 'listed', observedAtMs: 1, sourceRef: 'claude/probe',
  models: [{ model: 'claude-sonnet-x', aliases: ['sonnet'], efforts: ['high'], isDefault: true }],
  permissionModes: [
    { mode: 'default', asks: true, isDefault: true },
    { mode: 'acceptEdits', asks: true },
    { mode: 'plan', asks: true },
    { mode: 'bypassPermissions', asks: false },
  ],
};
const agyTable = {
  state: 'listed', observedAtMs: 1, sourceRef: 'acp/new',
  models: [{ model: 'gemini-x', efforts: [], isDefault: true }],
  permissionModes: [
    { mode: 'default', asks: true, isDefault: true },
    { mode: 'plan', asks: true },
  ],
};

function setup(withAgyList = false) {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), 'rd-pm-cmd-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const claudeReg = { execution: host, driverId: 'claude', authMode: 'subscription' as const, configRef: 'claude' };
  const agyReg = { execution: host, driverId: 'agy', authMode: 'subscription' as const, configRef: 'agy' };
  const claudePaths = { executable: join(root, 'claude'), configDir: join(root, '.claude') };
  const agyPaths = { executable: join(root, 'agy'), configDir: join(root, '.agy') };
  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    accounts: {
      claude: { driverId: 'claude', ...claudePaths, model: 'claude-sonnet-x', driverVersion: 'sdk', currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [],
        contextCapacity: { model: 'claude-sonnet-x', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256 } },
      agy: { driverId: 'agy', ...agyPaths, model: 'gemini-x', driverVersion: 'acp', currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [],
        contextCapacity: { model: 'gemini-x', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256 } },
    },
    localAgents: [
      { name: 'Claude', state: 'available', version: '1.0.0', ...claudePaths, registration: claudeReg },
      { name: 'Agy', state: 'available', version: '1.5.27', ...agyPaths, registration: agyReg },
    ],
  }));
  writeFileSync(join(root, 'agent-models.json'), JSON.stringify({
    entries: {
      claude: { driverId: 'claude', ...claudePaths, table: claudeTable },
      ...(withAgyList ? { agy: { driverId: 'agy', ...agyPaths, table: agyTable } } : {}),
    },
  }));
  refreshExecutionConfig(root);
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'e', buildId: 'b',
    build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
  const commit = worldCommit(f.writer, world, owner);
  const placement = worldPlacement({ options, db: f.db, writer: f.writer, commit, closeWorker: f.assignments['occupancy.close'],
    liveControls: new Map(), idle: new Map(), profilesChanged() {}, committed: { postMessage() {} }, schedule() {}, toolDescriptions: () => '' });
  const claudeRef = f.write(tx => { const r = registerAccount(tx, claudeReg); tx.apply(r.changes); return r.result.accountRef; });
  const agyRef = f.write(tx => { const r = registerAccount(tx, agyReg); tx.apply(r.changes); return r.result.accountRef; });
  return { ...f, root, options, commit, placement: placement.handlers, claudeRef, agyRef };
}

it('validates permissionMode on selectAgent with and without loginRef, propagates to prepareRound, and enforces M1/S6 for agy', async () => {
  const f = setup(false);
  const select = (commandId: string, params: Record<string, unknown>, target = ceo, expectedVersion = 0) =>
    f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId, method: 'occupancy.selectAgent', target, expectedVersion, params }, owner);

  // Rejects unlisted Claude mode at params.permissionMode.
  expect(await select('bad-claude', { agent: { driverId: 'claude', execution: host }, scope: global,
    permissionMode: 'nonexistent', occupancyGeneration: 0 }))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.permissionMode' } });

  // Accepts listed Claude mode with loginRef (BND1 + PR34 together) and propagates to round config & seat.
  expect(await select('ok-claude', { agent: { driverId: 'claude', execution: host }, loginRef: f.claudeRef, scope: global,
    model: 'sonnet', permissionMode: 'acceptEdits', occupancyGeneration: 0 })).toMatchObject({ status: 'applied' });
  expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection)).toMatchObject({ permissionMode: 'acceptEdits' });
  expect(f.write(tx => readAgentBinding(tx, ceo, global))).toMatchObject({ permissionMode: 'acceptEdits' });

  expect(f.post(global, 'go').status).toBe('received');
  const wake = prepareRound({ options: f.options, world, db: f.db, commit: f.commit, idle: new Map(), prepareWake: prepareMailWake }, ceo);
  expect(wake?.config).toMatchObject({ accountRef: f.claudeRef, permissionMode: 'acceptEdits' });
  expect(f.write(tx => tx.readRow({ domain: 'occupancy.current', id: ceo.roleId })?.value)).toMatchObject({ permissionMode: 'acceptEdits' });

  // S6: agy without mode list rejects permissionMode with the explicit hint.
  expect(await select('agy-no-list', { agent: { driverId: 'agy', execution: host }, scope: business('a'),
    permissionMode: 'default', occupancyGeneration: 0 }, editor))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.permissionMode' },
      hint: '先让这个 Agent 开一次会话，取得可用权限模式后再选。' });

  // M1: once agy has its mode list, plan is accepted and auto / accept-edits are rejected.
  const g = setup(true);
  const gSelect = (commandId: string, permissionMode: string) => g.placement.get('occupancy.selectAgent')!({
    protocolMajor: 1, commandId, method: 'occupancy.selectAgent', target: editor, expectedVersion: 0,
    params: { agent: { driverId: 'agy', execution: host }, scope: business('a'), permissionMode, occupancyGeneration: 0 },
  }, owner);
  expect(await gSelect('agy-auto', 'auto')).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.permissionMode' } });
  expect(await gSelect('agy-ae', 'accept-edits')).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.permissionMode' } });
  expect(await gSelect('agy-plan', 'plan')).toMatchObject({ status: 'applied' });
});

it('rejects role callers supplying permissionMode (string or null) at all four entries while preserving inherited mode (M2)', async () => {
  const f = setup(false);
  // Owner gives ceo permissionMode='default'.
  expect(await f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId: 'owner-set', method: 'occupancy.selectAgent',
    target: ceo, expectedVersion: 0, params: { agent: { driverId: 'claude', execution: host }, scope: global,
      model: 'sonnet', permissionMode: 'default', occupancyGeneration: 0 } }, owner)).toMatchObject({ status: 'applied' });

  // 1. occupancy.selectAgent by role: string & null -> ACCESS_DENIED; omitted succeeds & keeps inherited mode.
  for (const [id, permissionMode] of [['sel-str', 'bypassPermissions'], ['sel-null', null]] as const) {
    expect(await f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId: id, method: 'occupancy.selectAgent',
      target: ceo, expectedVersion: 1, params: { agent: { driverId: 'claude', execution: host }, scope: global,
        permissionMode, occupancyGeneration: 0 } }, roleActor))
      .toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'params.permissionMode' } });
  }
  expect(await f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId: 'sel-omit', method: 'occupancy.selectAgent',
    target: ceo, expectedVersion: 1, params: { agent: { driverId: 'claude', execution: host }, scope: global,
      model: 'sonnet', occupancyGeneration: 0 } }, roleActor)).toMatchObject({ status: 'applied' });
  expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection)).toMatchObject({ permissionMode: 'default' });
  // r1 M1: role switching to another vendor cannot clear the owner's permissionMode; binding & mode stay unchanged.
  expect(await f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId: 'sel-switch-driver', method: 'occupancy.selectAgent',
    target: ceo, expectedVersion: 2, params: { agent: { driverId: 'agy', execution: host }, scope: global,
      occupancyGeneration: 0 } }, roleActor))
    .toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'params.agent' } });
  expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection))
    .toMatchObject({ accountRef: f.claudeRef, driverId: 'claude', permissionMode: 'default' });

  // r2 M1: role calling occupancy.start on an idle role with another vendor cannot clear the owner's permissionMode.
  const editorActor = sessionCaller({ ...business('a'), role: editor, tokenDigest: '2'.repeat(64), execution: host, revoked: false,
    occupancyGeneration: 1, sessionId: 's-ed', tree: { treeId: 't2', launchId: 'l2', treeGeneration: 1 } });
  expect(await f.placement.get('occupancy.start')!({ protocolMajor: 1, commandId: 'start-switch-driver', method: 'occupancy.start',
    target: ceo, params: { occupancyGeneration: 0, selection: { accountRef: f.agyRef } } }, editorActor))
    .toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'params.selection.accountRef' } });
  expect(f.write(tx => tx.readRow({ domain: 'occupancy.current', id: ceo.roleId })?.value)).toBeUndefined();
  expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection))
    .toMatchObject({ accountRef: f.claudeRef, driverId: 'claude', permissionMode: 'default' });

  // 2. occupancy.replace by role: string & null -> ACCESS_DENIED; switching vendor also -> ACCESS_DENIED.
  expect(await f.placement.get('occupancy.start')!({ protocolMajor: 1, commandId: 'start-ceo', method: 'occupancy.start',
    target: ceo, params: { occupancyGeneration: 0, selection: { accountRef: f.claudeRef, model: 'sonnet', permissionMode: 'default' } } }, owner))
    .toMatchObject({ status: 'applied' });
  // Cross-scope selectAgent on ceo is rejected with INVALID_ARGUMENT, and same-scope driver switch by role rejects ACCESS_DENIED.
  expect(await f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId: 'sel-cross-scope', method: 'occupancy.selectAgent',
    target: ceo, expectedVersion: 0, params: { agent: { driverId: 'agy', execution: host }, scope: business('a'),
      occupancyGeneration: 1, carryContext: true } }, editorActor))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.scope.scopeId' } });
  const globalBindingVersion = f.write(tx => readAccountBinding(tx, ceo, global)!.version);
  expect(await f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId: 'sel-cross-actor-driver', method: 'occupancy.selectAgent',
    target: ceo, expectedVersion: globalBindingVersion, params: { agent: { driverId: 'agy', execution: host }, scope: global,
      occupancyGeneration: 1, carryContext: true } }, editorActor))
    .toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'params.agent' } });
  expect(f.write(tx => tx.readRow({ domain: 'occupancy.current', id: ceo.roleId })?.value))
    .toMatchObject({ accountRef: f.claudeRef, permissionMode: 'default' });
  expect(f.write(tx => readAccountBinding(tx, ceo, business('a')))).toBeUndefined();
  for (const [id, permissionMode] of [['rep-str', 'bypassPermissions'], ['rep-null', null]] as const) {
    expect(await f.placement.get('occupancy.replace')!({ protocolMajor: 1, commandId: id, method: 'occupancy.replace',
      target: ceo, params: { occupancyGeneration: 1, carryContext: true, selection: { accountRef: f.claudeRef, permissionMode } } }, roleActor))
      .toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'params.selection.permissionMode' } });
  }
  expect(await f.placement.get('occupancy.replace')!({ protocolMajor: 1, commandId: 'rep-switch-driver', method: 'occupancy.replace',
    target: ceo, params: { occupancyGeneration: 1, carryContext: true, selection: { accountRef: f.agyRef } } }, roleActor))
    .toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'params.selection.accountRef' } });
  expect(f.write(tx => tx.readRow({ domain: 'occupancy.current', id: ceo.roleId })?.value))
    .toMatchObject({ accountRef: f.claudeRef, permissionMode: 'default' });
  expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection))
    .toMatchObject({ accountRef: f.claudeRef, driverId: 'claude', permissionMode: 'default' });

  // r1 M1: owner switching vendor is unaffected on both selectAgent and replace (clears old vendor's permissionMode).
  const ownerReplace = await f.placement.get('occupancy.replace')!({ protocolMajor: 1, commandId: 'owner-rep-switch', method: 'occupancy.replace',
    target: ceo, params: { occupancyGeneration: 1, carryContext: true, selection: { accountRef: f.agyRef } } }, owner);
  expect(ownerReplace).not.toHaveProperty('error');
  const successor = f.db.prepare("SELECT value_json->'$.successor.selection' AS selection FROM current_rows WHERE domain='occupancy.handoff'")
    .all().map(row => JSON.parse(String(row.selection)));
  expect(successor).toContainEqual({ accountRef: f.agyRef, driverId: 'agy' });

  expect(await f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId: 'owner-editor-set', method: 'occupancy.selectAgent',
    target: editor, expectedVersion: 0, params: { agent: { driverId: 'claude', execution: host }, scope: business('a'),
      model: 'sonnet', permissionMode: 'default', occupancyGeneration: 0 } }, owner)).toMatchObject({ status: 'applied' });
  expect(await f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId: 'owner-editor-switch', method: 'occupancy.selectAgent',
    target: editor, expectedVersion: 1, params: { agent: { driverId: 'agy', execution: host }, scope: business('a'),
      occupancyGeneration: 0 } }, owner)).toMatchObject({ status: 'applied' });
  const switchedEditor = f.write(tx => readAccountBinding(tx, editor, business('a'))?.selection);
  expect(switchedEditor).toMatchObject({ accountRef: f.agyRef, driverId: 'agy' });
  expect(switchedEditor).not.toHaveProperty('permissionMode');

  // 3. organization.create (kind='role') by role: string & null -> ACCESS_DENIED; omitted inherits ceo's mode.
  const create = mailHandlers(world, f.root, creatorAgent(f.root))('organization.create');
  const scope = business('b');
  for (const [id, permissionMode] of [['create-str', 'bypassPermissions'], ['create-null', null]] as const) {
    expect(execute(f.writer, { protocolMajor: 1, commandId: id, expectedVersion: 0, target: world, method: 'organization.create',
      params: { kind: 'role', id, displayName: id, executionScope: scope, selection: { accountRef: f.claudeRef, permissionMode } } }, roleActor, create))
      .toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'params.selection.permissionMode' } });
  }
  expect(execute(f.writer, { protocolMajor: 1, commandId: 'create-inh', expectedVersion: 0, target: world, method: 'organization.create',
    params: { kind: 'role', id: 'inherited-role', displayName: 'Inherited', executionScope: scope } }, roleActor, create))
    .toMatchObject({ status: 'applied' });
  expect(f.write(tx => readAccountBinding(tx, { ...world, roleId: 'inherited-role' }, scope)?.selection))
    .toMatchObject({ accountRef: f.claudeRef, permissionMode: 'default' });

  // 4. organization.spawnWorker by role: string & null -> ACCESS_DENIED; omitted inherits ceo's mode.
  const spawn = assignmentHandlers({ settingsFor: assignmentSettings(f.options as never, world),
    sessions: {} as never, artifacts: {} as never })['organization.spawnWorker'];
  const spawnWith = (id: string, selection?: HarnessSelection) => execute(f.writer, { protocolMajor: 1, commandId: id,
    method: 'organization.spawnWorker', target: ceo,
    params: { displayName: id, baseRoleId: editor.roleId, ...(selection ? { ...host, selection } : {}) } }, roleActor, spawn);
  for (const [id, permissionMode] of [['spawn-str', 'bypassPermissions'], ['spawn-null', null]] as const) {
    expect(spawnWith(id, { accountRef: f.claudeRef, permissionMode }))
      .toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'params.selection.permissionMode' } });
  }
  const spawned = spawnWith('spawn-inh');
  if (!('result' in spawned)) throw Error(JSON.stringify(spawned));
  const workerRole = (spawned.result as Worker).role;
  expect(f.write(tx => readAccountBinding(tx, workerRole, global)?.selection)).toMatchObject({ permissionMode: 'default' });
  expect(f.write(tx => tx.readRow({ domain: 'occupancy.current', id: workerRole.roleId })?.value)).toMatchObject({ permissionMode: 'default' });
});

it('omits permissionMode from MCP tool schemas and descriptions (M2)', () => {
  type Tool = { name: string; description: string; inputSchema: Record<string, unknown> };
  const methods = new Set(groups.flatMap(group => Object.keys(group.operations)));
  const sessionTools = createSessionTools(groups, new Map([...methods].map(method => [method, async () => ({})])));
  const listed = new Map((sessionTools.tools as Tool[]).map(tool => [tool.name, tool]));
  for (const name of ['occupancy_select_agent', 'occupancy_replace', 'occupancy_start', 'organization_create', 'organization_spawn_worker']) {
    const tool = listed.get(name);
    if (!tool) continue;
    expect(JSON.stringify(tool.inputSchema)).not.toContain('permissionMode');
    expect(tool.description).not.toContain('permissionMode');
  }
});

it('preserves seat permissionMode in prepareAdoption config for adopted vendorTurns (M4, S5)', () => {
  const f = running();
  const { tree } = f.frame;
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end-A'), state: 'completed', sourceRef: 'end-A', finalText: 'done' });
  const profile = { accountRef: f.frame.permit.binding.accountRef, accountConfigVersion: f.frame.permit.binding.accountConfigVersion,
    executable: '/bin/claude', configDir: '/config', model: 'base', driverVersion: 'test', permissionMode: 'bypassPermissions',
    currency: 'USD', estimatedMicros: 20, estimateSource: 'estimate', windows: [{ windowId: 'w', reservedBps: 1 }] };
  f.write(tx => {
    const ref = accountProfileSnapshotRef(profile);
    put(tx, ref, { contents: canonicalOwnerJSON(profile) });
    const seat = tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value;
    put(tx, { domain: 'occupancy.current', id: editor.roleId }, { ...seat, permissionMode: 'default' });
    put(tx, { domain: 'execution.hostCommands', id: tree.launchId }, { tree, driverLaunchId: 'host-1', link, capabilities: {} });
  });
  f.report({ kind: 'driver.vendorTurn', header: header('vt-1'), session: f.session, target: f.target,
    vendorTurnId: 'vendor/turn-pm', event: 'started', cause: { taskIds: ['task-1'], runIds: ['task-1'] }, sourceRef: 'vendor/turn-pm' });
  const idle = new Map<string, IdleRound>([[editor.roleId, { tree, generation: 1, proxyHeader: f.frame.header, configuration: 'same',
    systemPrompt: 'prompt', through: 0, cliSecret: 'secret', occupancyGeneration: f.round.occupancyGeneration }]]);
  const plan = f.write(tx => prepareAdoption({ db: f.db, idle, prepareWake: prepareMailWake }, tx, editor));
  if (typeof plan !== 'object') throw Error('Expected adoption plan');
  // Config uses the seat's permissionMode ('default'), not the profile's ('bypassPermissions').
  expect(plan.config).toMatchObject({ permissionMode: 'default' });
});

it('displays real Full Access in agents.bindings (view: agents) when permissionMode is omitted without changing saved default', async () => {
  const f = setup(true);
  const codexReg = { execution: host, driverId: 'codex', authMode: 'subscription' as const, configRef: 'codex' };
  const codexPaths = { executable: join(f.root, 'codex'), configDir: join(f.root, '.codex') };
  const curExec = JSON.parse(readFileSync(join(f.root, 'execution.json'), 'utf8'));
  writeFileSync(join(f.root, 'execution.json'), JSON.stringify({
    accounts: {
      ...curExec.accounts,
      codex: { driverId: 'codex', ...codexPaths, model: 'gpt-5', driverVersion: '0.171.0', currency: 'USD', estimatedMicros: 0,
        estimateSource: 'fixture', windows: [], contextCapacity: { model: 'gpt-5', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256 } },
    },
    localAgents: [...curExec.localAgents, { name: 'Codex', state: 'available', version: '0.171.0', ...codexPaths, registration: codexReg }],
  }));
  refreshExecutionConfig(f.root);
  const codexRef = f.write(tx => { const r = registerAccount(tx, codexReg); tx.apply(r.changes); return r.result.accountRef; });
  const select = (commandId: string, params: Record<string, unknown>, target = ceo, expectedVersion = 0) =>
    f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId, method: 'occupancy.selectAgent', target, expectedVersion, params }, owner);

  expect(await select('sel-claude-omit', { agent: { driverId: 'claude', execution: host }, loginRef: f.claudeRef,
    scope: global, occupancyGeneration: 0 }, ceo, 0)).toMatchObject({ status: 'applied' });
  expect(await select('sel-codex-omit', { agent: { driverId: 'codex', execution: host }, loginRef: codexRef,
    scope: business('a'), occupancyGeneration: 0 }, editor, 0)).toMatchObject({ status: 'applied' });

  const create = mailHandlers(world, f.root, creatorAgent(f.root))('organization.create');
  expect(execute(f.writer, { protocolMajor: 1, commandId: 'create-def', expectedVersion: 0, target: world, method: 'organization.create',
    params: { kind: 'role', id: 'def-role', displayName: 'DefRole', executionScope: business('b'),
      selection: { accountRef: f.agyRef, permissionMode: 'default' } } }, owner, create)).toMatchObject({ status: 'applied' });

  const signal = new AbortController().signal;
  const rows = () => f.db.prepare('SELECT domain, id, commit_sequence, version, value_json FROM current_rows').all()
    .map((r: any) => ({ commitSequence: r.commit_sequence, ref: { domain: r.domain, id: r.id }, row: { version: r.version, value: JSON.parse(r.value_json) } }));
  const reader = (q: any = {}) => ({ watermark: 1, rows: rows().filter((r: any) => !q.domains || q.domains.includes(r.ref.domain)) });
  const ctx = { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => reader(q) }) };

  const viewAgents = async (view?: 'agents') => {
    const req = { protocolMajor: 1, commandId: 'read-' + (view ?? 'raw'), method: 'agents.bindings', target: world, params: view ? { view } : {} };
    for await (const page of agentReaders(f.options)['agents.bindings']!(req as any, ctx as any)) return page;
  };

  const rawView = await viewAgents(undefined) as any;
  const uiView = await viewAgents('agents') as any;

  expect(uiView.roles.find((r: any) => r.role.roleId === ceo.roleId)).toMatchObject({ permissionMode: 'bypassPermissions' });
  expect(rawView.roles.find((r: any) => r.role.roleId === ceo.roleId)?.selection).not.toHaveProperty('permissionMode');

  expect(uiView.roles.find((r: any) => r.role.roleId === editor.roleId)).toMatchObject({ permissionMode: 'full-access' });
  expect(rawView.roles.find((r: any) => r.role.roleId === editor.roleId)?.selection).not.toHaveProperty('permissionMode');

  expect(uiView.roles.find((r: any) => r.role.roleId === 'def-role')).toMatchObject({ permissionMode: 'default' });
  expect(rawView.roles.find((r: any) => r.role.roleId === 'def-role')?.selection).toMatchObject({ permissionMode: 'default' });
});
