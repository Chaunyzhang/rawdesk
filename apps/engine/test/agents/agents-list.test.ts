import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HarnessOperations } from '@rawdesk/command-runtime/harness-ports';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { LocalAgent } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { agentReaders } from '../../src/execution/agent-commands.js';
import { privateWrite } from '../../src/execution/agy-login.js';
import { publicGroups } from '../../src/runtime/operation-groups.js';
import { ceo, fixture, global, host, owner, world } from '../support/world.js';

const broker = vi.fn();

const role = sessionCaller({ ...global, role: ceo, tokenDigest: '1'.repeat(64), execution: host, revoked: false,
  occupancyGeneration: 1, sessionId: 's', tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } });
let root: string;
beforeEach(() => { broker.mockReset(); root = mkdtempSync(join(tmpdir(), 'rawdesk-i23-list-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const local = (driverId: string, state: LocalAgent['state'] = 'available'): LocalAgent => ({ name: driverId, executable: '/bin/' + driverId,
  configDir: '/config/' + driverId, state, version: '1.0.0', registration: { execution: host, driverId, authMode: 'subscription',
    configRef: 'ref-' + driverId } });

async function read<M extends 'agents.list' | 'agents.accountSettings'>(method: M, params: Record<string, unknown>, caller: typeof owner | typeof role = owner) {
  const f = fixture();
  try {
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'e', buildId: 'b',
      build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [], testBroker: broker };
    const reader = snapshotReader(f.db);
    const signal = new AbortController().signal;
    const ctx = { signal, caller, world: () => ({ changed: signal, read: async (q = {}) => reader(q) }) };
    const wire = { protocolMajor: 1, commandId: 'list', method, target: world, params };
    expect(publicGroups.find(group => method in group.operations)?.getValidator()(wire)).toBe(true);
    const values = [];
    for await (const value of agentReaders(options)[method]!(wire, ctx)) values.push(value);
    expect(values).toHaveLength(1);
    const valid = getValidator(method === 'agents.list' ? '#/definitions/LocalAgentList' : '#/definitions/AccountSettings');
    expect(valid(values[0]), JSON.stringify(valid.errors ?? values[0])).toBe(true);
    return values[0] as HarnessOperations[M]['result'];
  } finally { f.db.close(); }
}

const list = (params: Record<string, unknown>) => read('agents.list', params);

it('reads identities and usage together from one published inventory and keeps owner details private', async () => {
  const primary = local('codex');
  primary.observation = { accountRef: 'ref-codex', state: 'available', sourceRef: 'current', observedAtMs: 12 };
  const alternate: LocalAgent = { ...primary, registration: { ...primary.registration, configRef: 'work' }, configDir: '/config/work',
    observation: { accountRef: 'work', state: 'unknown', sourceRef: 'alternate', observedAtMs: 11 } };
  const details = { 'ref-codex': { email: 'personal@example.org', resetsAt: { weekly: '2027-01-01T00:00:00Z' },
    resetCredits: { availableCount: 1 } }, work: { email: 'work@example.org' } };
  broker.mockResolvedValue({ scannedAtMs: 12, agents: [primary], alternateAgents: [alternate], details });
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ localAgents: [local('claude')] }));
  await expect(read('agents.accountSettings', {}, role)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(broker).not.toHaveBeenCalled();
  const settings = await read('agents.accountSettings', {});
  expect(settings.accounts).toMatchObject([
    { configRef: 'ref-codex', email: 'personal@example.org', usage: { state: 'available', sourceRef: 'current' } },
    { configRef: 'work', email: 'work@example.org', usage: { state: 'unknown', sourceRef: 'alternate' } },
  ]);
  const catalog = (await list({ view: 'agents' })).catalog!;
  expect(catalog.find(entry => entry.agent.driverId === 'codex')!.logins).toMatchObject([
    { ...details['ref-codex'], loginRef: settings.accounts[0]!.id, state: { sourceRef: 'current' } },
  ]);
  const publicView = await read('agents.list', { view: 'agents' }, role);
  expect(JSON.stringify(publicView)).not.toMatch(/@example|resetsAt|resetCredits|observation/);
  expect(JSON.stringify(await list({}))).not.toMatch(/@example|resetsAt|resetCredits|observation/);
  expect(broker.mock.calls.map(([, call]) => call.localAgents)).toEqual(['status', 'status', 'status', 'list']);
});

it('does not present damaged private settings as an empty vault or block the public catalog', async () => {
  await privateWrite(join(root, 'agent-accounts', 'settings.json'), '{');
  broker.mockResolvedValue({ scannedAtMs: 1, agents: [local('claude')] });
  await expect(read('agents.accountSettings', {})).rejects.toThrow('Invalid account settings');
  expect((await list({ view: 'agents' })).agents).toMatchObject([{ name: 'claude' }]);
});

it('does not pair one agy login with a model list published for another login', async () => {
  const table = { state: 'listed', observedAtMs: 5, sourceRef: 'acp/new', models: [{ model: 'gemini-x-high', efforts: [] }] };
  const write = (loginRevision?: string) => writeFileSync(join(root, 'agent-models.json'), JSON.stringify({
    entries: { 'ref-agy': { driverId: 'agy', loginRevision, table } },
  }));
  const status = (modelRevisions: Record<string, string>) => broker.mockResolvedValue({ scannedAtMs: 7, agents: [local('agy')], modelRevisions });
  const models = async () => {
    const result = await list({ view: 'agents' });
    expect(JSON.stringify(result)).not.toMatch(/modelRevisions|loginRevision|private-/);
    return result.catalog!.find(entry => entry.agent.driverId === 'agy')!.models;
  };
  const missing = { state: 'unavailable', reason: 'probeFailed', models: [] };
  write();
  status({});
  expect(await models()).toEqual(missing);
  write('private-b');
  status({ 'ref-agy': 'private-a' });
  expect(await models()).toEqual(missing);
  status({ 'ref-agy': 'private-b' });
  expect(await models()).toEqual(table);
});

it('gives each Agent in the catalog its model list or the reason there is none', async () => {
  broker.mockResolvedValue({ scannedAtMs: 1, agents: [local('claude'), local('codex', 'loginRequired')] });
  const listed = { state: 'listed', observedAtMs: 10, sourceRef: 'claude/initialize/1', executableVersion: '1.0.0',
    models: [{ model: 'claude-sonnet-x', aliases: ['sonnet'], efforts: ['low', 'high'], isDefault: true, displayName: 'Sonnet X' }] };
  writeFileSync(join(root, 'agent-models.json'), JSON.stringify({ entries: {
    'ref-claude': { driverId: 'claude', executable: '/bin/claude', configDir: '/config/claude', executableVersion: '1.0.0', table: listed },
    'ref-codex': { driverId: 'codex', executable: '/bin/codex', configDir: '/config/codex', table: { state: 'unavailable', reason: 'loginRequired', models: [] } },
  } }));
  const { catalog } = await list({ view: 'agents' });
  expect(Object.fromEntries(catalog!.map(entry => [entry.agent.driverId, entry.models]))).toEqual({
    claude: listed,
    codex: { state: 'unavailable', reason: 'loginRequired', models: [] },
    agy: { state: 'unavailable', reason: 'notInstalled', models: [] },
  });
});

it('reads a list recorded after the previous query, and reports no list when the file is missing or damaged', async () => {
  broker.mockResolvedValue({ scannedAtMs: 1, agents: [local('agy')] });
  const none = { state: 'unavailable', reason: 'probeFailed', models: [] };
  expect((await list({ view: 'agents' })).catalog!.find(entry => entry.agent.driverId === 'agy')!.models).toEqual(none);
  const reported = { state: 'listed', observedAtMs: 5, sourceRef: 'acp/new', models: [{ model: 'gemini-x-high', efforts: [] }] };
  writeFileSync(join(root, 'agent-models.json'), JSON.stringify({ entries: { 'ref-agy': { driverId: 'agy', table: reported } } }));
  expect((await list({ view: 'agents' })).catalog!.find(entry => entry.agent.driverId === 'agy')!.models).toEqual(reported);
  writeFileSync(join(root, 'agent-models.json'), '{"entries":');
  expect((await list({ view: 'agents' })).catalog!.find(entry => entry.agent.driverId === 'agy')!.models).toEqual(none);
});

it('leaves the default list call without a catalog', async () => {
  broker.mockResolvedValue({ scannedAtMs: 1, agents: [local('claude')] });
  expect(await list({})).not.toHaveProperty('catalog');
});

it('reports no list for an entry that is not a well-formed record, without failing the whole catalog', async () => {
  broker.mockResolvedValue({ scannedAtMs: 1, agents: [local('claude'), local('codex'), local('agy')] });
  const listed = { state: 'listed', observedAtMs: 5, sourceRef: 'acp/new', models: [{ model: 'gemini-x-high', efforts: [] }] };
  writeFileSync(join(root, 'agent-models.json'), JSON.stringify({ entries: {
    'ref-claude': null,
    // A listed table must say where and when it was obtained.
    'ref-codex': { driverId: 'codex', table: { state: 'listed', models: [{ model: 'gpt-x', efforts: ['medium'] }] } },
    'ref-agy': { driverId: 'agy', table: listed },
  } }));
  const none = { state: 'unavailable', reason: 'probeFailed', models: [] };
  const { catalog } = await list({ view: 'agents' });
  expect(Object.fromEntries(catalog!.map(entry => [entry.agent.driverId, entry.models]))).toEqual({ claude: none, codex: none, agy: listed });
});
