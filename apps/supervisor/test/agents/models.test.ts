import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentModel, AgentModelTable, LocalAgent } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { agentModelsPath, modelLoginRevision, recordObservedModels, startAgentInventory, type ProbeModels } from '../../src/agent-inventory.js';
import * as accountProbe from '../../src/account-probe.js';
import * as probeProcess from '../../src/probe-process.js';
import * as records from '../../src/inventory.js';
import { holderLaunchMessages } from '../../src/host-messages.js';

const execution = { deviceId: 'device', instanceId: 'main' };
const validTable = getValidator('#/definitions/AgentModelTable');
const sonnet: AgentModel = { model: 'claude-sonnet-x', aliases: ['sonnet'], efforts: ['low', 'high'], isDefault: true };
const gpt: AgentModel = { model: 'gpt-x', efforts: ['medium'], defaultEffort: 'medium', isDefault: true };
const gemini: AgentModel = { model: 'gemini-x-high', displayName: 'Gemini X (High)', efforts: [] };
let root: string;
let stop: AbortController;

type Scan = { agent: LocalAgent; details?: { email: string }; subject?: { subjectId: string; sourceRef: string } };
function agent(driverId: string, overrides: Partial<LocalAgent> = {}): LocalAgent {
  return { name: driverId, executable: '/bin/' + driverId, configDir: '/config/' + driverId, state: 'available',
    version: '1.0.0', driverVersion: 'd1', registration: { execution, driverId, authMode: 'subscription', configRef: 'ref-' + driverId },
    ...overrides };
}

const tables = () => Object.fromEntries(Object.entries(JSON.parse(readFileSync(agentModelsPath(root), 'utf8')).entries)
  .map(([ref, entry]) => [ref, (entry as { table: AgentModelTable }).table]));

// Each inventory instance stands for one supervisor start. The scan list and probe answers are set per step.
function inventory(scan: () => Scan[] | Promise<Scan[]>, probe: ProbeModels, signal = stop.signal, changed?: (area: 'accounts' | 'catalog') => void) {
  return startAgentInventory(root, root, execution, signal, async () => (await scan()).map(({ agent, subject, details }) =>
    ({ agent: structuredClone(agent), subject, balance: undefined, windowIds: undefined, ...(details && { details }) })), probe, { testSkipSync: true, ...(changed && { changed }) });
}
const permissionModes = [{ mode: 'default', asks: true }];
const answer = (sourceRef: string) => ({ models: [sonnet], permissionModes, observedAtMs: 1, sourceRef });

async function dispatch(live: ReturnType<typeof inventory>, request: string | object) {
  const end = vi.fn();
  await live.dispatch(request, { end } as never, 'engine');
  return JSON.parse(end.mock.calls[0]![0]).value;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rawdesk-i23-models-'));
  stop = new AbortController();
  mkdirSync(join(root, 'apps/supervisor/config'), { recursive: true });
  writeFileSync(join(root, 'apps/supervisor/config/agent-profiles.json'), JSON.stringify({ models: { claude: 'sonnet', codex: 'official-default',
    agy: 'official-default' }, currency: 'USD', estimatedMicros: 1, estimateSource: 'test', reservedBps: 1 }));
});
afterEach(() => { stop.abort(); rmSync(root, { recursive: true, force: true }); });

it('shares startup, serves completed snapshots during a refresh, and verifies agy independently', async () => {
  const account = agent('agy', { authenticated: true, observation: {
    state: 'available', observedAtMs: 10, accountRef: 'ref-agy', sourceRef: 'one' } });
  const found = [{ agent: account, details: { email: 'test@example.invalid' } }];
  const held = Promise.withResolvers<Scan[]>();
  const scan = vi.fn<() => Promise<Scan[]>>().mockResolvedValueOnce(found).mockReturnValueOnce(held.promise);
  const probe = vi.fn(async () => answer('initial'));
  const verify = vi.spyOn(accountProbe, 'installedAccountStatus').mockResolvedValue({ authenticated: true, email: 'new@example.invalid' });
  const live = inventory(scan, probe);
  try {
    const [plain, status] = await Promise.all([dispatch(live, 'list'), dispatch(live, 'status')]);
    expect(plain.agents[0]).not.toHaveProperty('observation');
    expect(plain).not.toHaveProperty('details');
    expect(plain).not.toHaveProperty('modelRevisions');
    expect(status.modelRevisions).toEqual({ 'ref-agy': await modelLoginRevision(root, 'ref-agy') });
    expect(status.agents[0].observation).toEqual(account.observation);
    expect(status.details['ref-agy']).toEqual(found[0]!.details);
    await Promise.all(Array.from({ length: 10 }, () => dispatch(live, 'status')));
    expect(scan).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
    const pending = Promise.all([dispatch(live, 'rescan'), dispatch(live, 'rescan')]);
    expect(await dispatch(live, 'status')).toEqual(status);
    expect(await dispatch(live, 'list')).toEqual(plain);
    expect(await dispatch(live, 'verifyAgy')).toEqual({ authenticated: true, email: 'new@example.invalid' });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(2);
    held.resolve([{ ...found[0]!, agent: agent('agy', { state: 'exhausted' }) }]);
    const [one, two] = await pending;
    expect(one).toEqual(two);
    expect((await dispatch(live, 'status')).agents[0].state).toBe('exhausted');
    expect(scan).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledTimes(1);
  } finally { held.resolve(found); verify.mockRestore(); }
});

it('finishes interactive login with a fresh scan even when an older manual refresh is still running', async () => {
  const account = agent('codex');
  const found = [{ agent: account }];
  const held = Promise.withResolvers<Scan[]>();
  const scan = vi.fn<() => Promise<Scan[]>>().mockResolvedValueOnce(found).mockReturnValueOnce(held.promise).mockResolvedValue(found);
  const probe = vi.fn<ProbeModels>().mockResolvedValueOnce(answer('initial')).mockResolvedValueOnce(answer('old'))
    .mockRejectedValueOnce(Error('offline'));
  const oauth = vi.spyOn(probeProcess, 'probeOutput').mockImplementation(async (_executable, _args, options) => {
    options.firstLine!(JSON.stringify({ url: 'https://login.example.invalid' }));
    return '';
  });
  try {
    const live = inventory(scan, probe);
    await live.list();
    const previous = live.rescan(true);
    const { flowId } = await dispatch(live, { login: account.registration });
    expect((await dispatch(live, { login: account.registration, flowId })).status).toBe('completed');
    const queued = live.rescan();
    held.resolve(found);
    await Promise.all([previous, queued]);
    expect(oauth).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(3);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(tables()['ref-codex']).toEqual({ state: 'unavailable', reason: 'probeFailed', models: [] });
    expect(JSON.parse(readFileSync(join(root, 'execution.json'), 'utf8')).loginCompletedAt['ref-codex']).toBeGreaterThan(0);
  } finally { held.resolve(found); oauth.mockRestore(); }
});

it('uses only the agy email digest for catalog identity and rejects late reports from a switched login', async () => {
  let email = '  OWNER@example.invalid ';
  const scan = () => [{ agent: agent('agy'), ...(email && { details: { email } }) }];
  const probe = vi.fn<ProbeModels>(async () => answer('first'));
  const live = inventory(scan, probe);
  await live.list();
  const installation = { configRef: 'ref-agy', driverId: 'agy', executable: '/bin/agy', configDir: '/config/agy', driverVersion: 'd1' };
  const loginRevision = await modelLoginRevision(root, installation.configRef);
  expect(loginRevision).toBeTruthy();
  for (const path of [agentModelsPath(root), join(root, 'execution.json')]) {
    expect(readFileSync(path, 'utf8')).not.toContain('@example.invalid');
  }
  email = 'owner@example.invalid';
  const writes = vi.spyOn(records, 'publishRecord');
  try {
    await live.rescan();
    await live.rescan(true);
    await inventory(scan, probe).list();
    expect(writes.mock.calls.filter(([path]) => path === agentModelsPath(root))).toHaveLength(0);
    expect(await modelLoginRevision(root, installation.configRef)).toBe(loginRevision);
  } finally { writes.mockRestore(); }
  email = '';
  await live.rescan();
  await live.rescan();
  expect(tables()['ref-agy']).toMatchObject({ state: 'listed', stale: true, reason: 'probeFailed', sourceRef: 'first' });
  email = 'owner@example.invalid';
  await live.rescan();
  expect(tables()['ref-agy']).not.toHaveProperty('stale');
  expect(probe).toHaveBeenCalledTimes(1);
  email = 'other@example.invalid';
  probe.mockRejectedValueOnce(Error('offline'));
  await live.rescan();
  expect(tables()['ref-agy']).toEqual({ state: 'unavailable', models: [], reason: 'probeFailed' });
  probe.mockResolvedValueOnce({ ...answer('new'), models: [gemini] });
  await live.rescan();
  await recordObservedModels(root, installation, { ...answer('late'), observedAtMs: 1000 }, { testSkipSync: true, loginRevision });
  expect(tables()['ref-agy']).toMatchObject({ sourceRef: 'new', models: [gemini] });
  expect(probe).toHaveBeenCalledTimes(3);
});

it('waits for agy login evidence before opening ACP on a timer but permits a manual attempt', async () => {
  let authenticated = false;
  const scan = () => [{ agent: agent('agy', { state: 'unknown', authenticated }) }];
  const probe = vi.fn<ProbeModels>(async () => answer('manual'));
  const live = inventory(scan, probe);
  await live.list();
  await live.rescan();
  expect(tables()['ref-agy']).toEqual({ state: 'unavailable', reason: 'notObserved', models: [] });
  expect(probe).not.toHaveBeenCalled();
  authenticated = true;
  await live.rescan();
  expect(probe).toHaveBeenCalledTimes(1);
  authenticated = false;
  await live.rescan();
  await live.rescan();
  expect(probe).toHaveBeenCalledTimes(1);
  expect(tables()['ref-agy']).toMatchObject({ state: 'listed', stale: true });
  await live.rescan(true);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(tables()['ref-agy']).not.toHaveProperty('stale');
});

it('queues one post-switch check even behind a forced scan and invalidates an unnamed agy login', async () => {
  const found = [{ agent: agent('agy', { authenticated: true }) }];
  const held = Promise.withResolvers<Scan[]>();
  const scan = vi.fn<() => Promise<Scan[]>>().mockResolvedValueOnce(found).mockReturnValueOnce(held.promise).mockResolvedValue(found);
  const probe = vi.fn<ProbeModels>().mockResolvedValueOnce(answer('before')).mockResolvedValueOnce(answer('after'));
  const live = inventory(scan, probe);
  await live.list();
  const revision = await modelLoginRevision(root, 'ref-agy');
  const previousScan = live.rescan(true);
  const notified = Promise.all([dispatch(live, 'agyChanged'), dispatch(live, 'agyChanged')]);
  held.resolve(found);
  await previousScan;
  const [one, two] = await notified;
  expect(one).toEqual(two);
  expect(scan).toHaveBeenCalledTimes(3);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(tables()['ref-agy']).toMatchObject({ sourceRef: 'after' });
  const current = await modelLoginRevision(root, 'ref-agy');
  expect(current).not.toBe(revision);
  expect((await dispatch(live, 'status')).modelRevisions).toEqual({ 'ref-agy': current });
  await live.rescan(true);
  expect(probe).toHaveBeenCalledTimes(2);
});

it.each(['agy', 'codex', 'claude'])('repairs a %s table missing modes without reprobing a partial reply on every poll', async driver => {
  const scan = () => [{ agent: agent(driver) }];
  const ref = 'ref-' + driver;
  const path = agentModelsPath(root);
  const legacy = { driverId: driver, executable: '/bin/' + driver, configDir: '/config/' + driver, driverVersion: 'd1', executableVersion: '1.0.0',
    table: { state: 'listed', models: [gemini], sourceRef: 'legacy', observedAtMs: 1, permissionModes: [] } };
  writeFileSync(path, JSON.stringify({ entries: { [ref]: legacy } }));
  const probe = vi.fn<ProbeModels>().mockResolvedValueOnce({ models: [gemini], sourceRef: 'partial', observedAtMs: 2 })
    .mockResolvedValueOnce({ ...answer('complete'), observedAtMs: 3 });
  const live = inventory(scan, probe);
  await live.list();
  await live.rescan();
  await live.rescan();
  expect(probe).toHaveBeenCalledTimes(1);
  await live.rescan(true);
  expect(tables()[ref]).toMatchObject({ sourceRef: 'complete', observedAtMs: 3, permissionModes });
  await live.rescan();
  expect(probe).toHaveBeenCalledTimes(2);
});

it('automatically retries an initial agy reply without modes just once even if the repair fails', async () => {
  const scan = () => [{ agent: agent('agy') }];
  const probe = vi.fn<ProbeModels>().mockResolvedValueOnce({ models: [gemini], observedAtMs: 1, sourceRef: 'partial' })
    .mockRejectedValueOnce(Error('repair failed')).mockResolvedValueOnce({ ...answer('recovered'), models: [gemini] });
  const live = inventory(scan, probe);
  await live.list();
  await live.rescan();
  expect(tables()['ref-agy']).toMatchObject({ sourceRef: 'partial', stale: true });
  await live.rescan();
  await inventory(scan, probe).list();
  expect(probe).toHaveBeenCalledTimes(2);
  await live.rescan(true);
  expect(tables()['ref-agy']).toMatchObject({ sourceRef: 'recovered', permissionModes });
  expect(tables()['ref-agy']).not.toHaveProperty('stale');
  expect(probe).toHaveBeenCalledTimes(3);
});

it('keeps a complete table stale when the same login returns empty models or drops permission modes', async () => {
  const probe = vi.fn<ProbeModels>().mockResolvedValueOnce(answer('first'))
    .mockResolvedValueOnce({ ...answer('empty'), models: [] })
    .mockResolvedValueOnce({ models: [gemini], sourceRef: 'partial', observedAtMs: 5 });
  const live = inventory(() => [{ agent: agent('codex') }], probe);
  await live.list();
  for (let i = 0; i < 2; i++) {
    await live.rescan(true);
    expect(tables()['ref-codex']).toEqual({ ...answer('first'), state: 'listed', executableVersion: '1.0.0', stale: true, reason: 'probeFailed' });
  }
});

it('retries logged-out Agents after 30 seconds, slows down after login and stops on shutdown', async () => {
  vi.useFakeTimers();
  try {
    const scan = vi.fn(() => [{ agent: agent('codex', { state: 'available' }) }]);
    scan.mockReturnValueOnce([{ agent: agent('codex', { state: 'loginRequired' }) }]);
    const probe = vi.fn(async () => answer('models-' + Date.now()));
    const local = inventory(scan, probe);
    await local.list();
    expect(probe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(29999);
    expect(scan).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await local.rescan(); // join the timer's scan, while list() still serves the previous snapshot
    expect((await local.list()).agents[0]?.state).toBe('available');
    const afterLogin = tables();
    expect(afterLogin['ref-codex']).toMatchObject({ state: 'listed' });
    await vi.advanceTimersByTimeAsync(299999);
    expect(scan).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await local.rescan();
    expect(scan).toHaveBeenCalledTimes(3);
    // A scheduled account check must leave the original model observation intact.
    expect(tables()).toEqual(afterLogin);
    expect(probe).toHaveBeenCalledTimes(1);
    stop.abort();
    await vi.advanceTimersByTimeAsync(300000);
    expect(scan).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it('asks all installed Agents once per login and version, reuses lists at the next start, and skips agy on an explicit rescan', async () => {
  const subject = { subjectId: 'owner-a', sourceRef: 'auth' };
  const found: Scan[] = [{ agent: agent('claude'), subject }, { agent: agent('codex'), subject }, { agent: agent('agy'), subject }];
  const probe = vi.fn<ProbeModels>(async a => ({
    models: a.registration.driverId === 'claude' ? [sonnet] : a.registration.driverId === 'codex' ? [gpt] : [gemini],
    permissionModes, observedAtMs: 100, sourceRef: a.registration.driverId + '/probe',
  }));
  const first = inventory(() => found, probe);
  await first.list();
  expect(probe.mock.calls.map(([a]) => a.registration.driverId).sort()).toEqual(['agy', 'claude', 'codex']);
  const listed = tables();
  for (const table of Object.values(listed)) expect(validTable(table), JSON.stringify(table)).toBe(true);
  expect(listed).toEqual({
    'ref-claude': { state: 'listed', models: [sonnet], permissionModes, observedAtMs: 100, sourceRef: 'claude/probe', executableVersion: '1.0.0' },
    'ref-codex': { state: 'listed', models: [gpt], permissionModes, observedAtMs: 100, sourceRef: 'codex/probe', executableVersion: '1.0.0' },
    'ref-agy': { state: 'listed', models: [gemini], permissionModes, observedAtMs: 100, sourceRef: 'agy/probe', executableVersion: '1.0.0' },
  });

  probe.mockClear();
  // A restart with the same installations and login; the login can be momentarily unknown.
  await inventory(() => [{ agent: agent('claude'), subject }, { agent: agent('codex') }, { agent: agent('agy') }], probe).list();
  expect(probe).not.toHaveBeenCalled();
  expect(tables()).toEqual({
    'ref-claude': listed['ref-claude'],
    'ref-codex': { ...listed['ref-codex'], stale: true, reason: 'probeFailed' },
    'ref-agy': { ...listed['ref-agy'], stale: true, reason: 'probeFailed' },
  });

  // The owner asks for a fresh look: Claude and Codex re-query, while agy keeps its current list without another empty session.
  await first.rescan(true);
  expect(probe.mock.calls.map(([a]) => a.registration.driverId).sort()).toEqual(['claude', 'codex']);
  expect(tables()).toEqual(listed);
});

it('keeps the last list marked stale when the same login and version cannot be asked, and retries at the next start', async () => {
  const found: Scan[] = [{ agent: agent('claude'), subject: { subjectId: 'owner-a', sourceRef: 'auth' } }];
  const probe = vi.fn<ProbeModels>().mockResolvedValueOnce({ models: [sonnet], permissionModes, observedAtMs: 100, sourceRef: 'first' })
    .mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce({ models: [sonnet], permissionModes, observedAtMs: 300, sourceRef: 'third' });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const live = inventory(() => found, probe);
    await live.list();
    await live.rescan(true);
    const stale = tables()['ref-claude'];
    expect(validTable(stale)).toBe(true);
    expect(stale).toEqual({ state: 'listed', stale: true, reason: 'probeFailed', models: [sonnet], permissionModes, observedAtMs: 100,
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

it('records the list an agy session reported, skips rescan while current, and re-queries after an upgrade or login change', async () => {
  const ownerA = { subjectId: 'owner-a', sourceRef: 'auth' };
  const ownerB = { subjectId: 'owner-b', sourceRef: 'auth' };
  let found: Scan[] = [{ agent: agent('agy', { version: '1.5.27' }), subject: ownerA }];
  const probe = vi.fn<ProbeModels>()
    .mockResolvedValueOnce({ models: [gemini], permissionModes, observedAtMs: 10, sourceRef: 'agy/session/new/init' })
    .mockResolvedValueOnce({ models: [{ ...gemini, isDefault: true }], permissionModes, observedAtMs: 80, sourceRef: 'agy/session/new/upgraded' })
    .mockResolvedValueOnce({ models: [gemini], permissionModes, observedAtMs: 90, sourceRef: 'agy/session/new/owner-b' });
  const live = inventory(() => found, probe);
  await live.list();
  expect(probe).toHaveBeenCalledTimes(1);

  const installation = { configRef: 'ref-agy', driverId: 'agy', executable: '/bin/agy', configDir: '/config/agy', driverVersion: 'd1' };
  const loginRevision = await modelLoginRevision(root, installation.configRef);
  // A session scan and a reported list land in either order without losing the other's change.
  await Promise.all([
    recordObservedModels(root, installation, { models: [gemini], sourceRef: 'acp/new', observedAtMs: 50, executableVersion: '1.5.27' }, { testSkipSync: true, loginRevision }),
    live.rescan(true),
  ]);
  // A restored session without a list leaves the recorded one alone.
  await recordObservedModels(root, installation, { models: [], sourceRef: 'acp/load', observedAtMs: 60, executableVersion: '1.5.27' }, { testSkipSync: true, loginRevision });
  await inventory(() => found, probe).list();
  const table = tables()['ref-agy'];
  expect(validTable(table)).toBe(true);
  expect(table).toEqual({ state: 'listed', models: [gemini], permissionModes, observedAtMs: 50, sourceRef: 'acp/new', executableVersion: '1.5.27' });
  expect(probe).toHaveBeenCalledTimes(1);

  found = [{ agent: agent('agy', { version: '1.5.28' }), subject: ownerA }];
  await live.rescan(true);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(tables()['ref-agy']).toEqual({ state: 'listed', models: [{ ...gemini, isDefault: true }], permissionModes, observedAtMs: 80,
    sourceRef: 'agy/session/new/upgraded', executableVersion: '1.5.28' });

  found = [{ agent: agent('agy', { version: '1.5.28' }), subject: ownerB }];
  await live.rescan();
  expect(probe).toHaveBeenCalledTimes(3);
  expect(tables()['ref-agy']).toEqual({ state: 'listed', models: [gemini], permissionModes, observedAtMs: 90,
    sourceRef: 'agy/session/new/owner-b', executableVersion: '1.5.28' });
});

it('does not query loginRequired or unavailable agy, and marks failed initial or changed agy probes probeFailed', async () => {
  let found: Scan[] = [
    { agent: agent('agy', { state: 'loginRequired', authenticated: false }) },
  ];
  const probe = vi.fn<ProbeModels>().mockRejectedValue(Error('agy offline'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const live = inventory(() => found, probe);
    await live.list();
    expect(probe).not.toHaveBeenCalled();
    expect(tables()['ref-agy']).toEqual({ state: 'unavailable', reason: 'loginRequired', models: [] });

    found = [{ agent: agent('agy', { state: 'unavailable', reason: '找不到目录' }) }];
    await live.rescan(true);
    expect(probe).not.toHaveBeenCalled();
    expect(tables()['ref-agy']).toEqual({ state: 'unavailable', reason: 'probeFailed', models: [] });

    found = [{ agent: agent('agy', { state: 'available', version: '1.5.27' }) }];
    await live.rescan();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(tables()['ref-agy']).toEqual({ state: 'unavailable', reason: 'probeFailed', models: [] });

    // Once listed, logging out and back in drops the list during loginRequired and re-queries on return.
    probe.mockResolvedValueOnce({ models: [gemini], observedAtMs: 200, sourceRef: 'agy/session/new/first' })
      .mockResolvedValueOnce({ models: [{ ...gemini, isDefault: true }], observedAtMs: 300, sourceRef: 'agy/session/new/relogin' });
    await live.rescan();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(tables()['ref-agy']).toMatchObject({ state: 'listed', sourceRef: 'agy/session/new/first' });

    found = [{ agent: agent('agy', { state: 'loginRequired', authenticated: false, version: '1.5.27' }) }];
    await live.rescan();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(tables()['ref-agy']).toEqual({ state: 'unavailable', reason: 'loginRequired', models: [] });

    found = [{ agent: agent('agy', { state: 'available', version: '1.5.27' }) }];
    await live.rescan();
    expect(probe).toHaveBeenCalledTimes(3);
    expect(tables()['ref-agy']).toMatchObject({ state: 'listed', sourceRef: 'agy/session/new/relogin' });
  } finally { log.mockRestore(); }
});

it('sets a damaged list file aside and rebuilds it', async () => {
  const probe = vi.fn<ProbeModels>(async () => ({ models: [gpt], observedAtMs: 1, sourceRef: 'probe' }));
  const damaged = ['{"entries":', '{"entries":{"ref-codex":null}}',
    // A listed table must say where and when it was obtained.
    JSON.stringify({ entries: { 'ref-codex': { driverId: 'codex', executable: '/bin/codex', configDir: '/config/codex',
      executableVersion: '1.0.0', driverVersion: 'd1', table: { state: 'listed', models: [gpt] } } } })];
  for (const contents of damaged) {
    writeFileSync(agentModelsPath(root), contents);
    await inventory(() => [{ agent: agent('codex') }], probe).list();
    expect(tables()['ref-codex']).toMatchObject({ state: 'listed', models: [gpt], sourceRef: 'probe' });
    const aside = readdirSync(root).filter(name => name.startsWith('agent-models.json.corrupt-'));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(root, aside[0]!), 'utf8')).toBe(contents);
    rmSync(join(root, aside[0]!));
  }
});

it('runs an explicit rescan that arrives during the startup scan, whether or not that scan has begun asking', async () => {
  const found: Scan[] = [{ agent: agent('claude') }, { agent: agent('codex') }];
  const probe = vi.fn<ProbeModels>(async a => answer(a.registration.driverId + '/first'));
  await inventory(() => found, probe).list();
  probe.mockClear();

  // Before asking: the startup scan is still looking for Agents, so the rescan joins it and makes it ask.
  const looking = Promise.withResolvers<void>();
  const early = inventory(async () => { await looking.promise; return found; }, probe);
  const joined = early.rescan(true);
  looking.resolve();
  await joined;
  expect(probe.mock.calls.map(([a]) => a.registration.driverId).sort()).toEqual(['claude', 'codex']);
  probe.mockClear();

  // While asking: the startup scan asks only for the new Codex and skips the current Claude list.
  // The rescan then runs once more after it and asks both.
  const codex: Scan = { agent: agent('codex', { version: '2.0.0' }) };
  const asking = Promise.withResolvers<void>();
  const held = Promise.withResolvers<Awaited<ReturnType<ProbeModels>>>();
  probe.mockImplementationOnce(async () => { asking.resolve(); return held.promise; });
  const late = inventory(() => [found[0]!, codex], probe);
  await asking.promise;
  const after = late.rescan(true);
  held.resolve(answer('codex/startup'));
  await after;
  expect(probe.mock.calls.map(([a]) => a.registration.driverId)).toEqual(['codex', 'claude', 'codex']);
  expect(tables()['ref-claude']).toMatchObject({ sourceRef: 'claude/first', observedAtMs: 1 });

  // Ordinary scans at the same time still make one scan, which asks once for the Codex now back at 1.0.0.
  probe.mockClear();
  const scans = vi.fn(() => found);
  const plain = inventory(scans, probe);
  await Promise.all([plain.rescan(), plain.rescan(), plain.list()]);
  expect(scans).toHaveBeenCalledTimes(1);
  expect(probe.mock.calls.map(([a]) => a.registration.driverId)).toEqual(['codex']);
});

it('leaves the list file as it was when the supervisor stops while an Agent is being asked', async () => {
  await inventory(() => [{ agent: agent('claude') }], async () => answer('first')).list();
  const before = readFileSync(agentModelsPath(root), 'utf8');
  const stopping = new AbortController();
  const asking = Promise.withResolvers<void>();
  const probe = vi.fn<ProbeModels>(() => new Promise((_, reject) => {
    asking.resolve();
    stopping.signal.addEventListener('abort', () => reject(Error('probe killed')));
  }));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const scan = inventory(() => [{ agent: agent('claude', { version: '2.0.0' }) }], probe, stopping.signal).list();
    await asking.promise;
    const reason = Error('supervisor stopping');
    stopping.abort(reason);
    await expect(scan).rejects.toBe(reason);
    expect(readFileSync(agentModelsPath(root), 'utf8')).toBe(before);
    expect(log).not.toHaveBeenCalled();
  } finally { log.mockRestore(); }
});

it('on Windows reuses a list whose paths differ only in letter case or a trailing separator', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const at = (executable: string, configDir: string) => [{ agent: agent('claude', { executable, configDir }) }];
    const probe = vi.fn<ProbeModels>(async () => answer('first'));
    await inventory(() => at('C:\\Tools\\claude.exe', 'C:\\Users\\Owner\\.claude'), probe).list();
    await inventory(() => at('c:\\tools\\Claude.exe', 'C:\\Users\\owner\\.claude\\'), probe).list();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(tables()['ref-claude']).toMatchObject({ state: 'listed', sourceRef: 'first' });
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});

it('keeps the default a new agy session reported when a restored session lists the same model without one', async () => {
  const installation = { configRef: 'ref-agy', driverId: 'agy', executable: '/bin/agy', configDir: '/config/agy', driverVersion: 'd1' };
  const low: AgentModel = { model: 'gemini-x-low', efforts: [] };
  const record = (models: AgentModel[], sourceRef: string, executableVersion = '1.5.27') =>
    recordObservedModels(root, installation, { models, sourceRef, observedAtMs: 1, executableVersion }, { testSkipSync: true });
  const models = () => (tables()['ref-agy'] as { models: AgentModel[] }).models;
  await record([{ ...gemini, isDefault: true }, low], 'acp/new');
  await record([gemini, low], 'acp/load');
  expect(models()).toEqual([{ ...gemini, isDefault: true }, low]);
  // The default model is gone from the list, or the Agent was upgraded: no default is carried over.
  await record([low], 'acp/load');
  expect(models()).toEqual([low]);
  await record([{ ...gemini, isDefault: true }, low], 'acp/new');
  await record([gemini, low], 'acp/load', '1.5.28');
  expect(models()).toEqual([gemini, low]);
});

it('passes a session\'s reported list to its vendor allocation and answers the driver host', async () => {
  const models = vi.fn(async () => {});
  const sent: unknown[] = [];
  const { resource } = holderLaunchMessages({ local: execution, instanceRoot: root, stopping: () => false });
  const observed = { models: [gemini], sourceRef: 'acp/new', observedAtMs: 1, executableVersion: '1.5.27' };
  const child = { connected: true, send: (message: unknown) => { if (!child.connected) throw Error('Channel closed'); sent.push(message); } };
  const current = { vendor: { models, milestone: vi.fn(), sample: vi.fn() }, child };
  await resource({ current } as never, { id: 'm1', method: 'resource', params: { models: observed } } as never);
  expect(models).toHaveBeenCalledWith(observed);
  expect(current.vendor.milestone).not.toHaveBeenCalled();
  expect(sent).toEqual([{ id: 'm1', result: true }]);

  // The host closes while the list is being written, and again while a failed write is being answered.
  models.mockImplementationOnce(async () => { child.connected = false; });
  await resource({ current } as never, { id: 'm2', method: 'resource', params: { models: observed } } as never);
  models.mockImplementationOnce(async () => { child.connected = false; throw Error('disk full'); });
  await resource({ current } as never, { id: 'm3', method: 'resource', params: { models: observed } } as never);
  expect(sent).toEqual([{ id: 'm1', result: true }]);
});

it('publishes in-memory account changes once, without emitting credentials or the scan clock', async () => {
  let email = 'one@example.invalid';
  const changed = vi.fn();
  const live = inventory(() => [{ agent: agent('claude'), details: { email } }], async () => answer('stable'), stop.signal, changed);
  await live.list();
  expect(changed.mock.calls).toEqual([['catalog']]);
  await live.rescan();
  expect(changed).toHaveBeenCalledTimes(1);
  email = 'two@example.invalid';
  await live.rescan();
  expect(changed.mock.calls[1]).toEqual(['accounts']);
  expect((await live.list()).details['ref-claude']?.email).toBe(email);
});
