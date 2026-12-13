import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { resolveProfileCapacity, type AgentModel, type AgentModelTable, type LocalAgent, type RegisteredAccount } from '@rawdesk/contracts/harness';
import { agentModelsPath, startAgentInventory } from '../../src/agent-inventory.js';
import { officialPeerHost } from '../../src/peer-host.js';

const execution = { deviceId: 'device', instanceId: 'main' };
const claudeModelCapacities = {
  'claude-opus-5-5': { contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000, aliases: ['opus'] },
  'claude-sonnet-5-5': { contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000, aliases: ['sonnet'] },
  'claude-opus-4-6': { contextTokens: 200_000, outputReserveTokens: 64_000, estimateMarginTokens: 4_000, aliases: [] as string[] },
  'claude-sonnet-4-6': { contextTokens: 200_000, outputReserveTokens: 32_000, estimateMarginTokens: 4_000, aliases: [] as string[] },
};

it('publishes declared capacities, resolves official-default via agent-models, updates on refresh, and omits unverified drivers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-sup-profile-cap-'));
  const stop = new AbortController();
  onTestFinished(() => {
    stop.abort();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'apps/supervisor/config'), { recursive: true });
  copyFileSync(new URL('../../config/agent-profiles.json', import.meta.url), join(root, 'apps/supervisor/config/agent-profiles.json'));

  let listed: AgentModel[] = [
    { model: 'claude-opus-5-5', aliases: ['opus'], efforts: ['low', 'high'], isDefault: true },
    { model: 'claude-sonnet-5-5', aliases: ['sonnet'], efforts: ['low', 'high'] },
    { model: 'claude-opus-4-6', efforts: [] },
    { model: 'claude-sonnet-4-6', efforts: [] },
    { model: 'claude-unverified-future', efforts: [] },
  ];

  const agent = (driverId: 'claude' | 'codex' | 'agy', state: LocalAgent['state']): LocalAgent => ({
    name: driverId,
    executable: '/bin/' + driverId,
    configDir: join(root, '.' + driverId),
    state,
    version: driverId === 'claude' ? '2.1.316' : driverId === 'codex' ? '0.171.0' : '1.5.27',
    driverVersion: 'd1',
    authenticated: state === 'available',
    registration: { execution, driverId, configRef: driverId + '-local', authMode: 'subscription' },
  });

  const inventory = startAgentInventory(
    root,
    root,
    execution,
    stop.signal,
    async () => [
      { agent: agent('claude', 'available'), subject: undefined, balance: undefined, windowIds: undefined,
        modelCapacities: structuredClone(claudeModelCapacities) },
      { agent: agent('codex', 'loginRequired'), subject: undefined, balance: undefined, windowIds: undefined },
      { agent: agent('agy', 'unknown'), subject: undefined, balance: undefined, windowIds: undefined },
    ],
    async probed => {
      if (probed.registration.driverId !== 'claude') throw new Error('unexpected model probe for ' + probed.registration.driverId);
      return { models: listed, observedAtMs: 100, sourceRef: 'claude/initialize/test' };
    },
  );
  await inventory.list();

  const readExec = () => JSON.parse(readFileSync(join(root, 'execution.json'), 'utf8'));
  const initial = readExec();
  expect(initial.accounts['claude-local'].contextCapacity).toEqual({
    model: 'sonnet', contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000,
  });
  expect(initial.accounts['claude-local'].contextCapacities['claude-opus-5-5']).toEqual({
    contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000,
  });
  expect(initial.accounts['claude-local'].contextCapacities['claude-unverified-future']).toBeUndefined();
  expect(initial.accounts['codex-local']).not.toHaveProperty('contextCapacity');
  expect(initial.accounts['codex-local']).not.toHaveProperty('contextCapacities');
  expect(initial.accounts['agy-local']).not.toHaveProperty('contextCapacity');

  // official-default resolves through agent-models.json isDefault instead of leaving capacity empty.
  initial.accounts['claude-local'].model = 'official-default';
  writeFileSync(join(root, 'execution.json'), JSON.stringify(initial));
  await inventory.rescan(true);
  const afterDefault = readExec();
  expect(afterDefault.accounts['claude-local'].contextCapacity).toEqual({
    model: 'claude-opus-5-5', contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000,
  });

  // Model table refresh dropping verified sonnet alias clears stale alias capacity while preserving canonical models.
  listed = [
    { model: 'claude-opus-5-5', aliases: ['opus'], efforts: ['low', 'high'], isDefault: true },
    { model: 'claude-sonnet-6-unverified', aliases: ['sonnet'], efforts: [] },
  ];
  await inventory.rescan(true);
  const refreshed = readExec();
  expect(refreshed.accounts['claude-local'].contextCapacities.sonnet).toBeUndefined();
  expect(refreshed.accounts['claude-local'].contextCapacities['claude-opus-5-5']).toBeDefined();
});

it('ignores stale execution.json alias capacity after agent-models remaps alias or file is malformed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-sup-peer-cap-'));
  const peer = officialPeerHost(root, execution, root, root);
  onTestFinished(() => {
    peer.detach();
    rmSync(root, { recursive: true, force: true });
  });

  const staleCapacities = {
    sonnet: { contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
    haiku: { contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
    'claude-sonnet-4-6': { contextTokens: 200_000, outputReserveTokens: 32_000, estimateMarginTokens: 4_000 },
  };
  const remappedTable: AgentModelTable = {
    state: 'listed',
    observedAtMs: 200,
    sourceRef: 'claude/session/remapped',
    models: [
      { model: 'claude-sonnet-4-6', aliases: ['sonnet'], efforts: [], isDefault: true },
      { model: 'claude-sonnet-6-unverified', aliases: ['haiku'], efforts: [] },
    ],
  };

  expect(resolveProfileCapacity({
    model: 'sonnet',
    contextCapacity: { model: 'sonnet', contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
    contextCapacities: staleCapacities,
  }, remappedTable)).toEqual({
    targetModel: 'sonnet',
    canonicalModel: 'claude-sonnet-4-6',
    capacity: { model: 'sonnet', contextTokens: 200_000, outputReserveTokens: 32_000, estimateMarginTokens: 4_000 },
  });
  expect(resolveProfileCapacity({
    model: 'haiku',
    contextCapacity: { model: 'haiku', contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
    contextCapacities: staleCapacities,
  }, remappedTable)).toEqual({
    targetModel: 'haiku',
    canonicalModel: 'claude-sonnet-6-unverified',
  });

  writeFileSync(join(root, 'execution.json'), JSON.stringify({
    accounts: {
      'claude-local': {
        driverId: 'claude', authMode: 'subscription', executable: '/bin/claude', configDir: join(root, '.claude'),
        model: 'sonnet', driverVersion: '0.3.316', estimatedMicros: 5, windows: [],
        contextCapacity: { model: 'sonnet', contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
        contextCapacities: staleCapacities,
      },
    },
  }));
  const account: RegisteredAccount = {
    accountRef: 'acc-1', version: 1,
    registration: { execution, driverId: 'claude', configRef: 'claude-local', authMode: 'subscription' },
  };
  writeFileSync(agentModelsPath(root), JSON.stringify({
    entries: { 'claude-local': { driverId: 'claude', table: remappedTable } },
  }));
  expect((await peer.describe(account, 'sonnet')).contextCapacity).toEqual({
    model: 'sonnet', contextTokens: 200_000, outputReserveTokens: 32_000, estimateMarginTokens: 4_000,
  });
  expect((await peer.describe(account, 'official-default')).contextCapacity).toEqual({
    model: 'claude-sonnet-4-6', contextTokens: 200_000, outputReserveTokens: 32_000, estimateMarginTokens: 4_000,
  });

  // Malformed listed entry (missing required models array) fails validTable cleanly instead of throwing.
  writeFileSync(agentModelsPath(root), JSON.stringify({
    entries: { 'claude-local': { driverId: 'claude', table: { state: 'listed' } } },
  }));
  expect((await peer.describe(account, 'official-default')).contextCapacity).toBeUndefined();
});

it('publishes the installed Codex window, refreshes it and drops stale cache values without losing explicit settings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-codex-cap-'));
  const stop = new AbortController();
  onTestFinished(() => { stop.abort(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, 'apps/supervisor/config'), { recursive: true });
  copyFileSync(new URL('../../config/agent-profiles.json', import.meta.url), join(root, 'apps/supervisor/config/agent-profiles.json'));
  const write = (n: number, version = '0.177.3') => writeFileSync(join(root, 'models_cache.json'), JSON.stringify({
    client_version: version, models: ['visible', 'hidden'].map(slug => ({ slug, context_window: n,
      max_context_window: 872000, effective_context_window_percent: 95 })),
  }));
  const agent: LocalAgent = { name: 'Codex', executable: '/bin/codex', configDir: root, state: 'available',
    authenticated: true, version: '0.177.3', driverVersion: 'd1',
    registration: { execution, driverId: 'codex', configRef: 'local', authMode: 'subscription' } };
  const inventory = startAgentInventory(root, root, execution, stop.signal,
    async () => [{ agent, subject: undefined, balance: undefined, windowIds: undefined }],
    async () => ({ models: [{ model: 'visible', isDefault: true, efforts: [] }], observedAtMs: 100, sourceRef: 'test' }));
  const path = join(root, 'execution.json');
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  write(272000);
  await inventory.list();
  const config = read();
  expect(config.accounts.local.contextCapacities).toEqual({
    visible: { contextTokens: 272000, outputReserveTokens: 64600, estimateMarginTokens: 13600 },
  });
  config.accounts.local.contextCapacities.manual = config.accounts.local.contextCapacities.visible;
  writeFileSync(path, JSON.stringify(config));
  write(500000);
  await inventory.rescan(true);
  expect(read().accounts.local.contextCapacities.visible.contextTokens).toBe(500000);
  write(500000, 'old');
  await inventory.rescan(true);
  expect(Object.keys(read().accounts.local.contextCapacities)).toEqual(['manual']);
});
