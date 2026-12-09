import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { AgentBindings, HarnessSelection } from '@rawdesk/contracts/harness';
import { readAccountBinding, readAgentBinding, registerAccount } from '@rawdesk/occupancy/accounts';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { refreshExecutionConfig } from '../../../src/execution/account-config.js';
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
    accounts: { claude: { driverId: 'claude', ...paths, model: 'sonnet', driverVersion: 'sdk', currency: 'USD', estimatedMicros: 0,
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

it('checks bindAccount and selectAgent against the login list and keeps the chosen effort through to the round', async () => {
  const f = setup();
  const bind = (commandId: string, selection: HarnessSelection) => f.placement.get('occupancy.bindAccount')!({ protocolMajor: 1, commandId,
    method: 'occupancy.bindAccount', target: ceo, expectedVersion: 0, params: { scope: global, selection, occupancyGeneration: 0 } }, owner);
  expect(await bind('bind-haiku', f.pick('haiku'))).toMatchObject(refused('params.selection.reasoningEffort'));
  expect(await bind('bind-sonnet', f.pick('sonnet'))).toMatchObject({ status: 'applied' });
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
