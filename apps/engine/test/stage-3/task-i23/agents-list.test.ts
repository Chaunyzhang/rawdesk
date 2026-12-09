import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LocalAgent, LocalAgentList } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { agentReaders } from '../../../src/execution/agent-commands.js';
import { publicGroups } from '../../../src/runtime/operation-groups.js';
import { fixture, host, owner, world } from '../../stage-2/task-4/fixture.js';

const broker = vi.hoisted(() => vi.fn());
vi.mock('../../../src/execution/broker.js', async importOriginal => ({ ...await importOriginal<object>(), broker }));

const validList = getValidator('#/definitions/LocalAgentList');
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'rawdesk-i23-list-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const local = (driverId: string, state: LocalAgent['state'] = 'available'): LocalAgent => ({ name: driverId, executable: '/bin/' + driverId,
  configDir: '/config/' + driverId, state, version: '1.0.0', registration: { execution: host, driverId, authMode: 'subscription',
    configRef: 'ref-' + driverId } });

async function list(params: Record<string, unknown>) {
  const f = fixture();
  try {
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'e', buildId: 'b',
      presets: '', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
    const reader = snapshotReader(f.db);
    const signal = new AbortController().signal;
    const ctx = { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => reader(q) }) };
    const wire = { protocolMajor: 1, commandId: 'list', method: 'agents.list', target: world, params };
    expect(publicGroups.find(group => 'agents.list' in group.operations)?.getValidator()(wire)).toBe(true);
    const values: LocalAgentList[] = [];
    for await (const value of agentReaders(options)['agents.list']!(wire, ctx as never)) values.push(value as LocalAgentList);
    expect(values).toHaveLength(1);
    expect(validList(values[0]), JSON.stringify(validList.errors ?? values[0])).toBe(true);
    return values[0]!;
  } finally { f.db.close(); }
}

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
