import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { AgentBindings, HarnessSelection } from '@rawdesk/contracts/harness';
import { readAccountBinding, readAgentBinding, readRegisteredAccount, registerAccount } from '@rawdesk/occupancy/accounts';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { refreshExecutionConfig, resolveAccountConfig } from '../../../src/execution/account-config.js';
import { loginModelFacts } from '../../../src/execution/agent-models.js';
import { agentReaders } from '../../../src/execution/agent-commands.js';
import { worldPlacement } from '../../../src/execution/placement.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { assignmentSettings, creatorAgent } from '../../../src/execution/round-config.js';
import { prepareMailWake } from '../../../src/execution/wake.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../../src/server.js';
import type { Worker } from '@rawdesk/contracts/work';
import { business, ceo, editor, fixture, global, host, owner, world } from '../../stage-2/task-4/fixture.js';

const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
const actor = sessionCaller({ ...global, role: ceo, tokenDigest: '1'.repeat(64), execution: host, revoked: false,
  occupancyGeneration: 1, sessionId: 's', tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } });
// The login's recorded list: sonnet takes low and high, haiku takes no effort.
const table = { state: 'listed', observedAtMs: 1, sourceRef: 'claude/initialize/1', models: [
  { model: 'claude-sonnet-x', aliases: ['sonnet'], efforts: ['low', 'high'], isDefault: true },
  { model: 'claude-haiku-x', aliases: ['haiku'], efforts: [] }] };
const refused = (location: string) => ({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location } });

function setup() {
  const f = fixture(), root = mkdtempSync(join(tmpdir(), 'rd-i23-select-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const registration = { execution: host, driverId: 'claude', authMode: 'subscription' as const, configRef: 'claude' };
  const paths = { executable: join(root, 'claude'), configDir: join(root, '.claude') };
  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    // The profile launches haiku when a selection names no model; the list's default row is sonnet.
    accounts: { claude: { driverId: 'claude', ...paths, model: 'haiku', driverVersion: 'sdk', currency: 'USD', estimatedMicros: 0,
      estimateSource: 'fixture', windows: [] } },
    localAgents: [{ name: 'Claude', state: 'available', version: '1.0.0', ...paths, registration }] }));
  writeFileSync(join(root, 'agent-models.json'), JSON.stringify({ entries: { claude: { driverId: 'claude', ...paths, table } } }));
  refreshExecutionConfig(root);
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'e', buildId: 'b',
    presets: '', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
  const commit = worldCommit(f.writer, world, owner);
  const placement = worldPlacement({ options, db: f.db, writer: f.writer, commit, closeWorker: f.assignments['occupancy.close'],
    liveControls: new Map(), idle: new Map(), profilesChanged() {}, committed: { postMessage() {} }, schedule() {}, toolDescriptions: () => '' });
  const accountRef = f.write(tx => {
    const registered = registerAccount(tx, registration);
    tx.apply(registered.changes);
    return registered.result.accountRef;
  });
  const pick = (model: string): HarnessSelection => ({ accountRef, model, reasoningEffort: 'high' });
  const pinned = { accountRef, driverId: 'claude', model: 'claude-sonnet-x', reasoningEffort: 'high' };
  return { ...f, root, options, commit, placement: placement.handlers, accountRef, pick, pinned };
}

it('checks selectAgent with and without loginRef against the login list and keeps the chosen effort through to the round', async () => {
  const f = setup();
  const selectWithLogin = (commandId: string, model: string) => f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId,
    method: 'occupancy.selectAgent', target: ceo, expectedVersion: 0,
    params: { agent: { driverId: 'claude', execution: host }, loginRef: f.accountRef, scope: global, model, reasoningEffort: 'high', occupancyGeneration: 0 } }, owner);
  expect(await selectWithLogin('bind-haiku', 'haiku')).toMatchObject(refused('params.reasoningEffort'));
  expect(await selectWithLogin('bind-sonnet', 'sonnet')).toMatchObject({ status: 'applied' });
  expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection)).toEqual(f.pinned);
  expect(f.write(tx => readAgentBinding(tx, ceo, global))).toMatchObject({ model: 'claude-sonnet-x', reasoningEffort: 'high' });

  const select = (commandId: string, model: string) => f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId,
    method: 'occupancy.selectAgent', target: editor, expectedVersion: 0,
    params: { agent: { driverId: 'claude', execution: host }, scope: business('a'), model, reasoningEffort: 'high', occupancyGeneration: 0 } }, owner);
  expect(await select('select-haiku', 'haiku')).toMatchObject(refused('params.reasoningEffort'));
  expect(await select('select-sonnet', 'sonnet')).toMatchObject({ status: 'applied' });
  expect(f.write(tx => readAccountBinding(tx, editor, business('a'))?.selection)).toEqual(f.pinned);

  // The agents view shows the effort; the next round launches with it.
  const read = snapshotReader(f.db), signal = new AbortController().signal;
  const ctx = { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => read(q) }) };
  const pages: AgentBindings[] = [];
  for await (const page of agentReaders(f.options)['agents.bindings']!({ protocolMajor: 1, method: 'agents.bindings',
    params: { view: 'agents' }, target: world, commandId: 'read' }, ctx)) pages.push(page as AgentBindings);
  expect(pages[0]!.roles.find(entry => entry.role.roleId === ceo.roleId)).toMatchObject({ model: 'claude-sonnet-x', reasoningEffort: 'high' });
  expect(f.post(global, 'go').status).toBe('received');
  const wake = prepareRound({ options: f.options, world, db: f.db, commit: f.commit, idle: new Map(), prepareWake: prepareMailWake }, ceo);
  expect(wake?.config).toMatchObject({ accountRef: f.accountRef, model: 'claude-sonnet-x', reasoningEffort: 'high' });
  expect(f.write(tx => tx.readRow({ domain: 'occupancy.current', id: ceo.roleId })?.value)).toMatchObject({ reasoningEffort: 'high' });
});

it('checks occupancy.start, organization.create and organization.spawnWorker against the same list', async () => {
  const f = setup();
  const start = (commandId: string, selection: HarnessSelection) => f.placement.get('occupancy.start')!({ protocolMajor: 1, commandId,
    method: 'occupancy.start', target: editor, params: { occupancyGeneration: 0, selection } }, owner);
  expect(await start('start-haiku', f.pick('haiku'))).toMatchObject(refused('params.selection.reasoningEffort'));
  expect(await start('start-sonnet', f.pick('sonnet'))).toMatchObject({ status: 'applied' });
  expect(f.write(tx => tx.readRow({ domain: 'occupancy.current', id: editor.roleId })?.value))
    .toMatchObject({ accountRef: f.accountRef, model: 'claude-sonnet-x', reasoningEffort: 'high' });

  const create = mailHandlers(presets, world, f.root, creatorAgent(f.root))('organization.create');
  const scope = business('b');
  const appoint = (id: string, selection: HarnessSelection) => execute(f.writer, { protocolMajor: 1, method: 'organization.create',
    commandId: id, expectedVersion: 0, target: world, params: { kind: 'role', id, displayName: id, executionScope: scope, selection } }, actor, create);
  expect(appoint('haiku-role', f.pick('haiku'))).toMatchObject(refused('params.selection.reasoningEffort'));
  expect(appoint('sonnet-role', f.pick('sonnet'))).toMatchObject({ status: 'applied' });
  f.write(tx => {
    expect(tx.readRow({ domain: 'organization.role', id: 'haiku-role' })).toBeUndefined();
    expect(readAccountBinding(tx, { ...world, roleId: 'sonnet-role' }, scope)?.selection).toEqual(f.pinned);
  });

  const spawn = assignmentHandlers({ settingsFor: assignmentSettings(f.options as never, world),
    sessions: {} as never, artifacts: {} as never })['organization.spawnWorker'];
  const worker = (id: string, selection: HarnessSelection) => execute(f.writer, { protocolMajor: 1, commandId: id,
    method: 'organization.spawnWorker', target: editor, params: { displayName: id, presetRoleKey: editor.roleId, ...host, selection } }, actor, spawn);
  expect(worker('haiku-worker', f.pick('haiku'))).toMatchObject(refused('params.selection.reasoningEffort'));
  const spawned = worker('sonnet-worker', f.pick('sonnet'));
  if (!('result' in spawned)) throw Error(JSON.stringify(spawned));
  const role = (spawned.result as Worker).role;
  f.write(tx => {
    expect(readAccountBinding(tx, role, business('a'))?.selection).toEqual(f.pinned);
    expect(tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value).toMatchObject({ model: 'claude-sonnet-x', reasoningEffort: 'high' });
  });
});

// Ruling r5 item 4 and r7 item 5: through loginModelFacts and the real execution.json, a null model is checked
// against the list's default row (sonnet) and an omitted model against the profile model (haiku).
it('checks a null model against the default row and an omitted model against the profile model on selectAgent', async () => {
  const f = setup();
  const select = (commandId: string, options: { model?: string | null; reasoningEffort?: string | null }) => f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1,
    commandId, method: 'occupancy.selectAgent', target: ceo, expectedVersion: 0,
    params: { scope: global, agent: { driverId: 'claude', execution: host }, loginRef: f.accountRef, ...options, occupancyGeneration: 0 } }, owner);
  expect(await select('null-medium', { model: null, reasoningEffort: 'medium' })).toMatchObject(refused('params.reasoningEffort'));
  expect(await select('omitted-high', { reasoningEffort: 'high' })).toMatchObject(refused('params.reasoningEffort'));
  expect(await select('null-high', { model: null, reasoningEffort: 'high' })).toMatchObject({ status: 'applied' });
  expect(f.write(tx => readAccountBinding(tx, ceo, global)?.selection)).toEqual(
    { accountRef: f.accountRef, driverId: 'claude', model: null, reasoningEffort: 'high' });
});

// Ruling r5, item 4: replacing a seated role checks the inherited effort against the newly named model.
it('refuses a replacement that only names a model the kept effort does not fit, and accepts it with a null effort', async () => {
  const f = setup();
  const send = (commandId: string, method: string, params: Record<string, unknown>) => f.placement.get(method)!({ protocolMajor: 1, commandId,
    method, target: editor, params }, owner);
  expect(await send('start', 'occupancy.start', { occupancyGeneration: 0, selection: f.pick('sonnet') })).toMatchObject({ status: 'applied' });
  const replace = (commandId: string, selection: HarnessSelection) =>
    send(commandId, 'occupancy.replace', { occupancyGeneration: 1, selection, mode: 'clear' });
  expect(await replace('haiku', { accountRef: f.accountRef, model: 'haiku' })).toMatchObject(refused('params.selection.reasoningEffort'));
  const accepted = await replace('haiku-default', { accountRef: f.accountRef, model: 'haiku', reasoningEffort: null });
  expect(accepted).not.toHaveProperty('error');
  const successor = f.db.prepare("SELECT value_json->'$.successor.selection' AS selection FROM current_rows WHERE domain='occupancy.handoff'")
    .all().map(row => JSON.parse(String(row.selection)));
  expect(successor).toContainEqual({ accountRef: f.accountRef, driverId: 'claude', model: 'claude-haiku-x', reasoningEffort: null });
});

// Ruling r5 item 1 and r7 item 1: no list, a non-subscription login or a damaged execution.json means nothing is checked.
it('reads no launch facts without a listed table or for an API-key login, and survives a damaged execution.json', async () => {
  const f = setup();
  const account = f.write(tx => readRegisteredAccount(tx, f.accountRef))!.account;
  expect(loginModelFacts(f.root, host, account)).toEqual({ table, omitted: 'haiku' });
  const apiKey = { ...account, registration: { ...account.registration, authMode: 'apiKey' as const } };
  expect(loginModelFacts(f.root, host, apiKey)).toEqual({});
  writeFileSync(join(f.root, 'agent-models.json'), JSON.stringify({ entries: { claude: { driverId: 'claude',
    table: { state: 'unavailable', reason: 'loginRequired', models: [] } } } }));
  writeFileSync(join(f.root, 'execution.json'), '{"accounts":');
  refreshExecutionConfig(f.root);
  expect(loginModelFacts(f.root, host, account)).toEqual({});
  writeFileSync(join(f.root, 'agent-models.json'), JSON.stringify({ entries: { claude: { driverId: 'claude', table } } }));
  expect(loginModelFacts(f.root, host, account)).toEqual({});
  // medium fits neither the default row nor haiku; with the launched model unknown it is not checked.
  const create = mailHandlers(presets, world, f.root, creatorAgent(f.root))('organization.create');
  expect(execute(f.writer, { protocolMajor: 1, commandId: 'damaged', method: 'organization.create',
    target: world, expectedVersion: 0, params: { kind: 'role', id: 'damaged-role', displayName: 'damaged-role',
      executionScope: global, selection: { accountRef: f.accountRef, reasoningEffort: 'medium' } } },
  actor, create)).toMatchObject({ status: 'applied' });
});

// Ruling r5, item 2: an Agent binding whose login route is gone still shows its effort.
it('keeps the effort on a binding whose login route is missing', async () => {
  const f = setup();
  expect(await f.placement.get('occupancy.selectAgent')!({ protocolMajor: 1, commandId: 'bind', method: 'occupancy.selectAgent', target: ceo,
    expectedVersion: 0, params: { scope: global, agent: { driverId: 'claude', execution: host }, loginRef: f.accountRef, model: 'sonnet', reasoningEffort: 'high', occupancyGeneration: 0 } }, owner)).toMatchObject({ status: 'applied' });
  f.db.prepare("DELETE FROM current_rows WHERE domain='occupancy.agentLoginRoute'").run();
  expect(f.write(tx => resolveAccountConfig(tx, ceo, global))).toMatchObject(
    { source: 'unavailable', model: 'claude-sonnet-x', reasoningEffort: 'high' });
});

// Ruling r5, item 3: spawnWorker reports an unknown login before it looks at the effort, like the other entries.
it('reports an unregistered login on spawnWorker before checking its effort', () => {
  const f = setup();
  const spawn = assignmentHandlers({ settingsFor: assignmentSettings(f.options as never, world),
    sessions: {} as never, artifacts: {} as never })['organization.spawnWorker'];
  const selection = { accountRef: 'unknown', driverId: 'agy', reasoningEffort: 'high' };
  expect(execute(f.writer, { protocolMajor: 1, commandId: 'unknown-worker', method: 'organization.spawnWorker', target: editor,
    params: { displayName: 'unknown', presetRoleKey: editor.roleId, ...host, selection } }, actor, spawn))
    .toMatchObject({ status: 'failed', error: { code: 'NOT_FOUND', location: 'params.selection.accountRef' } });
});
