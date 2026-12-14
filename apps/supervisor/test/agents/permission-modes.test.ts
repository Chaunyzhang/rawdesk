import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentModel, AgentPermissionMode, LocalAgent } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { agentModelsPath, modelLoginRevision, recordObservedModels, startAgentInventory, type ProbeModels } from '../../src/agent-inventory.js';

const execution = { deviceId: 'device', instanceId: 'main' };
const validTable = getValidator('#/definitions/AgentModelTable');
const sonnet: AgentModel = { model: 'claude-sonnet-x', efforts: ['high'], isDefault: true };
const gpt: AgentModel = { model: 'gpt-5', efforts: ['medium'], isDefault: true };
const gemini: AgentModel = { model: 'gemini-x', efforts: [] };
const claudeModes: AgentPermissionMode[] = [
  { mode: 'default', displayName: 'Default', asks: true, isDefault: true },
  { mode: 'bypassPermissions', displayName: 'Bypass', asks: false },
];
const codexModes: AgentPermissionMode[] = [
  { mode: 'read-only', displayName: 'Read Only', asks: true },
  { mode: 'auto', displayName: 'Auto', asks: true, isDefault: true },
  { mode: 'full-access', displayName: 'Full Access', asks: false },
];
const agyModes: AgentPermissionMode[] = [
  { mode: 'default', displayName: 'Default', asks: true, isDefault: true },
  { mode: 'plan', displayName: 'Plan', asks: true },
];

let root: string;
let stop: AbortController;

function agent(driverId: string, overrides: Partial<LocalAgent> = {}): LocalAgent {
  return { name: driverId, executable: '/bin/' + driverId, configDir: '/config/' + driverId, state: 'available',
    version: '1.0.0', driverVersion: 'd1', registration: { execution, driverId, authMode: 'subscription', configRef: 'ref-' + driverId },
    ...overrides };
}

const tables = () => Object.fromEntries(Object.entries(JSON.parse(readFileSync(agentModelsPath(root), 'utf8')).entries)
  .map(([ref, entry]) => [ref, (entry as { table: Record<string, unknown> }).table]));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rawdesk-pm-models-'));
  stop = new AbortController();
  mkdirSync(join(root, 'apps/supervisor/config'), { recursive: true });
  writeFileSync(join(root, 'apps/supervisor/config/agent-profiles.json'), JSON.stringify({ models: { claude: 'sonnet', codex: 'official-default',
    agy: 'official-default' }, currency: 'USD', estimatedMicros: 1, estimateSource: 'test', reservedBps: 1 }));
});
afterEach(() => { stop.abort(); rmSync(root, { recursive: true, force: true }); });

it('writes permissionModes into agent-models.json from probes and from observed agy sessions', async () => {
  const subject = { subjectId: 'owner-a', sourceRef: 'auth' };
  const probe = vi.fn<ProbeModels>(async a => a.registration.driverId === 'claude'
    ? { models: [sonnet], permissionModes: claudeModes, observedAtMs: 100, sourceRef: 'claude/probe' }
    : { models: [gpt], permissionModes: codexModes, observedAtMs: 100, sourceRef: 'codex/probe' });
  const live = startAgentInventory(root, root, execution, stop.signal, async () => [
    { agent: agent('claude'), subject, balance: undefined, windowIds: undefined },
    { agent: agent('codex'), subject, balance: undefined, windowIds: undefined },
    { agent: agent('agy', { version: '1.5.27' }), subject: undefined, balance: undefined, windowIds: undefined },
  ], probe);
  await live.list();
  const listed = tables();
  expect(validTable(listed['ref-claude'])).toBe(true);
  expect(validTable(listed['ref-codex'])).toBe(true);
  expect(listed['ref-claude']!.permissionModes).toEqual(claudeModes);
  expect(listed['ref-codex']!.permissionModes).toEqual(codexModes);

  const installation = { configRef: 'ref-agy', driverId: 'agy', executable: '/bin/agy', configDir: '/config/agy', driverVersion: 'd1' };
  const loginRevision = await modelLoginRevision(root, installation.configRef);
  await recordObservedModels(root, installation, { models: [gemini], permissionModes: agyModes,
    sourceRef: 'acp/new', observedAtMs: 200, executableVersion: '1.5.27' }, { testSkipSync: true, loginRevision });
  expect(validTable(tables()['ref-agy'])).toBe(true);
  expect(tables()['ref-agy']!.permissionModes).toEqual(agyModes);
});

it('preserves prior agy permissionModes and isDefault markers when a later session omits them (S11)', async () => {
  const installation = { configRef: 'ref-agy', driverId: 'agy', executable: '/bin/agy', configDir: '/config/agy', driverVersion: 'd1' };
  // First new session records full models + permissionModes with isDefault.
  await recordObservedModels(root, installation, { models: [gemini], permissionModes: agyModes,
    sourceRef: 'acp/new', observedAtMs: 100, executableVersion: '1.5.27' }, { testSkipSync: true });
  expect(tables()['ref-agy']!.permissionModes).toEqual(agyModes);

  // Later session of the same version reports models without permissionModes -> keep previous permissionModes.
  await recordObservedModels(root, installation, { models: [gemini],
    sourceRef: 'acp/load', observedAtMs: 200, executableVersion: '1.5.27' }, { testSkipSync: true });
  expect(tables()['ref-agy']!.permissionModes).toEqual(agyModes);

  // Resumed session reports modes without isDefault -> preserve prior isDefault on matching mode.
  const withoutDefault: AgentPermissionMode[] = [
    { mode: 'default', displayName: 'Default', asks: true },
    { mode: 'plan', displayName: 'Plan', asks: true },
  ];
  await recordObservedModels(root, installation, { models: [gemini], permissionModes: withoutDefault,
    sourceRef: 'acp/resume', observedAtMs: 300, executableVersion: '1.5.27' }, { testSkipSync: true });
  expect(tables()['ref-agy']!.permissionModes).toEqual(agyModes);
  expect(validTable(tables()['ref-agy'])).toBe(true);
});
