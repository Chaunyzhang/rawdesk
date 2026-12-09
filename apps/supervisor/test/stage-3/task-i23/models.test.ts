import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentModel, LocalAgent } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { agentModelsPath, recordObservedModels, startAgentInventory, type ProbeModels } from '../../../src/agent-inventory.js';
import { holderLaunchMessages } from '../../../src/host-messages.js';

const execution = { deviceId: 'device', instanceId: 'main' };
const validTable = getValidator('#/definitions/AgentModelTable');
const sonnet: AgentModel = { model: 'claude-sonnet-x', aliases: ['sonnet'], efforts: ['low', 'high'], isDefault: true };
const gpt: AgentModel = { model: 'gpt-x', efforts: ['medium'], defaultEffort: 'medium', isDefault: true };
const gemini: AgentModel = { model: 'gemini-x-high', displayName: 'Gemini X (High)', efforts: [] };
let root: string;
let stop: AbortController;

type Scan = { agent: LocalAgent; subject?: { subjectId: string; sourceRef: string } };
function agent(driverId: string, overrides: Partial<LocalAgent> = {}): LocalAgent {
  return { name: driverId, executable: '/bin/' + driverId, configDir: '/config/' + driverId, state: 'available',
    version: '1.0.0', driverVersion: 'd1', registration: { execution, driverId, authMode: 'subscription', configRef: 'ref-' + driverId },
    ...overrides };
}

const tables = () => Object.fromEntries(Object.entries(JSON.parse(readFileSync(agentModelsPath(root), 'utf8')).entries)
  .map(([ref, entry]) => [ref, (entry as { table: unknown }).table]));

// Each inventory instance stands for one supervisor start. The scan list and probe answers are set per step.
function inventory(scan: () => Scan[], probe: ProbeModels) {
  return startAgentInventory(root, root, execution, stop.signal, async () => scan().map(({ agent, subject }) =>
    ({ agent: structuredClone(agent), subject, loginObservation: undefined, balance: undefined, windowIds: undefined })), probe);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rawdesk-i23-models-'));
  stop = new AbortController();
  mkdirSync(join(root, 'presets', 'default'), { recursive: true });
  writeFileSync(join(root, 'presets', 'default', 'agent-profiles.json'), JSON.stringify({ models: { claude: 'sonnet', codex: 'official-default',
    agy: 'official-default' }, currency: 'USD', estimatedMicros: 1, estimateSource: 'test', reservedBps: 1 }));
});
afterEach(() => { stop.abort(); rmSync(root, { recursive: true, force: true }); });

it('asks Claude and Codex once per login and version, reuses the list at the next start, and asks again on an explicit rescan', async () => {
  const subject = { subjectId: 'owner-a', sourceRef: 'auth' };
  const found: Scan[] = [{ agent: agent('claude'), subject }, { agent: agent('codex'), subject }, { agent: agent('agy') }];
  const probe = vi.fn<ProbeModels>(async a => ({ models: a.registration.driverId === 'claude' ? [sonnet] : [gpt],
    observedAtMs: 100, sourceRef: a.registration.driverId + '/probe' }));
  const first = inventory(() => found, probe);
  await first.list();
  expect(probe.mock.calls.map(([a]) => a.registration.driverId).sort()).toEqual(['claude', 'codex']);
  const listed = tables();
  for (const table of Object.values(listed)) expect(validTable(table), JSON.stringify(table)).toBe(true);
  expect(listed).toEqual({
    'ref-claude': { state: 'listed', models: [sonnet], observedAtMs: 100, sourceRef: 'claude/probe', executableVersion: '1.0.0' },
    'ref-codex': { state: 'listed', models: [gpt], observedAtMs: 100, sourceRef: 'codex/probe', executableVersion: '1.0.0' },
    // agy is never asked. Its list arrives with the first session.
    'ref-agy': { state: 'unavailable', reason: 'notObserved', models: [] },
  });

  probe.mockClear();
  // A restart with the same installations and login; the login can be momentarily unknown.
  await inventory(() => [{ agent: agent('claude'), subject }, { agent: agent('codex') }, found[2]!], probe).list();
  expect(probe).not.toHaveBeenCalled();
  expect(tables()).toEqual(listed);

  // The owner asks for a fresh look.
  await first.rescan(true);
  expect(probe).toHaveBeenCalledTimes(2);
});

it('keeps the last list marked stale when the same login and version cannot be asked, and retries at the next start', async () => {
  const found: Scan[] = [{ agent: agent('claude'), subject: { subjectId: 'owner-a', sourceRef: 'auth' } }];
  const probe = vi.fn<ProbeModels>().mockResolvedValueOnce({ models: [sonnet], observedAtMs: 100, sourceRef: 'first' })
    .mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce({ models: [sonnet], observedAtMs: 300, sourceRef: 'third' });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const live = inventory(() => found, probe);
    await live.list();
    await live.rescan(true);
    const stale = tables()['ref-claude'];
    expect(validTable(stale)).toBe(true);
    expect(stale).toEqual({ state: 'listed', stale: true, reason: 'probeFailed', models: [sonnet], observedAtMs: 100,
      sourceRef: 'first', executableVersion: '1.0.0' });
    await inventory(() => found, probe).list();
    expect(probe).toHaveBeenCalledTimes(3);
    expect(tables()['ref-claude']).toMatchObject({ state: 'listed', observedAtMs: 300, sourceRef: 'third' });
    expect(tables()['ref-claude']).not.toHaveProperty('stale');
  } finally { log.mockRestore(); }
});

it('drops the old list on another login, a new version, a logout or an uninstall, even when asking fails', async () => {
  let found: Scan[] = [{ agent: agent('claude'), subject: { subjectId: 'owner-a', sourceRef: 'auth' } }, { agent: agent('codex') }];
  const probe = vi.fn<ProbeModels>(async () => ({ models: [sonnet], observedAtMs: 100, sourceRef: 'probe' }));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const live = inventory(() => found, probe);
    await live.list();
    probe.mockRejectedValue(Error('offline'));
    found = [{ agent: agent('claude'), subject: { subjectId: 'owner-b', sourceRef: 'auth' } }, { agent: agent('codex', { version: '2.0.0' }) }];
    await live.rescan();
    expect(tables()).toEqual({ 'ref-claude': { state: 'unavailable', reason: 'probeFailed', models: [] },
      'ref-codex': { state: 'unavailable', reason: 'probeFailed', models: [] } });

    probe.mockClear();
    found = [{ agent: agent('claude', { state: 'loginRequired', authenticated: false }) },
      { agent: agent('codex', { state: 'unavailable', reason: '找到程序了，但读不到它的版本。' }) }];
    await live.rescan(true);
    // Neither is asked: one is signed out and the other cannot be started.
    expect(probe).not.toHaveBeenCalled();
    expect(tables()).toEqual({ 'ref-claude': { state: 'unavailable', reason: 'loginRequired', models: [] },
      'ref-codex': { state: 'unavailable', reason: 'probeFailed', models: [] } });

    found = [];
    await live.rescan(true);
    expect(tables()).toEqual({});
  } finally { log.mockRestore(); }
});

it('records the list an agy session reported, keeps it across starts of the same version, and forgets it after an upgrade', async () => {
  let found: Scan[] = [{ agent: agent('agy', { version: '1.5.27' }) }];
  const probe = vi.fn<ProbeModels>();
  const live = inventory(() => found, probe);
  await live.list();
  const installation = { configRef: 'ref-agy', driverId: 'agy', executable: '/bin/agy', configDir: '/config/agy', driverVersion: 'd1' };
  // A session scan and a reported list land in either order without losing the other's change.
  await Promise.all([
    recordObservedModels(root, installation, { models: [gemini], sourceRef: 'acp/new', observedAtMs: 50, executableVersion: '1.5.27' }),
    live.rescan(true),
  ]);
  // A restored session without a list leaves the recorded one alone.
  await recordObservedModels(root, installation, { models: [], sourceRef: 'acp/load', observedAtMs: 60, executableVersion: '1.5.27' });
  await inventory(() => found, probe).list();
  const table = tables()['ref-agy'];
  expect(validTable(table)).toBe(true);
  expect(table).toEqual({ state: 'listed', models: [gemini], observedAtMs: 50, sourceRef: 'acp/new', executableVersion: '1.5.27' });
  expect(probe).not.toHaveBeenCalled();

  found = [{ agent: agent('agy', { version: '1.5.28' }) }];
  await live.rescan(true);
  expect(tables()['ref-agy']).toEqual({ state: 'unavailable', reason: 'notObserved', models: [] });
});

it('sets a damaged list file aside and rebuilds it', async () => {
  writeFileSync(agentModelsPath(root), '{"entries":');
  const probe = vi.fn<ProbeModels>(async () => ({ models: [gpt], observedAtMs: 1, sourceRef: 'probe' }));
  await inventory(() => [{ agent: agent('codex') }], probe).list();
  expect(tables()['ref-codex']).toMatchObject({ state: 'listed', models: [gpt] });
  const aside = readdirSync(root).filter(name => name.startsWith('agent-models.json.corrupt-'));
  expect(aside).toHaveLength(1);
  expect(readFileSync(join(root, aside[0]!), 'utf8')).toBe('{"entries":');
});

it('passes a session\'s reported list to its vendor allocation and answers the driver host', async () => {
  const models = vi.fn(async () => {});
  const sent: unknown[] = [];
  const { resource } = holderLaunchMessages({ local: execution, instanceRoot: root, stopping: () => false });
  const observed = { models: [gemini], sourceRef: 'acp/new', observedAtMs: 1, executableVersion: '1.5.27' };
  const current = { vendor: { models, milestone: vi.fn(), sample: vi.fn() }, child: { send: (message: unknown) => sent.push(message) } };
  await resource({ current } as never, { id: 'm1', method: 'resource', params: { models: observed } } as never);
  expect(models).toHaveBeenCalledWith(observed);
  expect(current.vendor.milestone).not.toHaveBeenCalled();
  expect(sent).toEqual([{ id: 'm1', result: true }]);
});
