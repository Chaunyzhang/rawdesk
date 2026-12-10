import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentModel, LocalAgent } from '@rawdesk/contracts/harness';
import type { TreeChallenge } from '@rawdesk/contracts/tree';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { agentModelsPath, recordObservedModels, startAgentInventory, type ProbeModels } from '../../src/agent-inventory.js';
import { ColdStarts, directoryIdentity } from '../../src/cold-start.js';
import { replyHeader } from '../../src/control.js';
import { holderLaunchMessages } from '../../src/host-messages.js';
import { deviceInventoryRoot, inventoryKey, readRecord, saveEntry } from '../../src/inventory.js';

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
function inventory(scan: () => Scan[] | Promise<Scan[]>, probe: ProbeModels, signal = stop.signal) {
  return startAgentInventory(root, root, execution, signal, async () => (await scan()).map(({ agent, subject }) =>
    ({ agent: structuredClone(agent), subject, loginObservation: undefined, balance: undefined, windowIds: undefined })), probe);
}
const answer = (sourceRef: string) => ({ models: [sonnet], observedAtMs: 1, sourceRef });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rawdesk-i23-models-'));
  stop = new AbortController();
  mkdirSync(join(root, 'apps/supervisor/config'), { recursive: true });
  writeFileSync(join(root, 'apps/supervisor/config/agent-profiles.json'), JSON.stringify({ models: { claude: 'sonnet', codex: 'official-default',
    agy: 'official-default' }, currency: 'USD', estimatedMicros: 1, estimateSource: 'test', reservedBps: 1 }));
});
afterEach(() => { stop.abort(); rmSync(root, { recursive: true, force: true }); });

it('asks all installed Agents once per login and version, reuses lists at the next start, and skips agy on an explicit rescan', async () => {
  const subject = { subjectId: 'owner-a', sourceRef: 'auth' };
  const found: Scan[] = [{ agent: agent('claude'), subject }, { agent: agent('codex'), subject }, { agent: agent('agy'), subject }];
  const probe = vi.fn<ProbeModels>(async a => ({
    models: a.registration.driverId === 'claude' ? [sonnet] : a.registration.driverId === 'codex' ? [gpt] : [gemini],
    observedAtMs: 100, sourceRef: a.registration.driverId + '/probe',
  }));
  const first = inventory(() => found, probe);
  await first.list();
  expect(probe.mock.calls.map(([a]) => a.registration.driverId).sort()).toEqual(['agy', 'claude', 'codex']);
  const listed = tables();
  for (const table of Object.values(listed)) expect(validTable(table), JSON.stringify(table)).toBe(true);
  expect(listed).toEqual({
    'ref-claude': { state: 'listed', models: [sonnet], observedAtMs: 100, sourceRef: 'claude/probe', executableVersion: '1.0.0' },
    'ref-codex': { state: 'listed', models: [gpt], observedAtMs: 100, sourceRef: 'codex/probe', executableVersion: '1.0.0' },
    'ref-agy': { state: 'listed', models: [gemini], observedAtMs: 100, sourceRef: 'agy/probe', executableVersion: '1.0.0' },
  });

  probe.mockClear();
  // A restart with the same installations and login; the login can be momentarily unknown.
  await inventory(() => [{ agent: agent('claude'), subject }, { agent: agent('codex') }, { agent: agent('agy') }], probe).list();
  expect(probe).not.toHaveBeenCalled();
  expect(tables()).toEqual(listed);

  // The owner asks for a fresh look: Claude and Codex re-query, while agy keeps its current list without another empty session.
  await first.rescan(true);
  expect(probe.mock.calls.map(([a]) => a.registration.driverId).sort()).toEqual(['claude', 'codex']);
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

it('records the list an agy session reported, skips rescan while current, and re-queries after an upgrade or login change', async () => {
  const ownerA = { subjectId: 'owner-a', sourceRef: 'auth' };
  const ownerB = { subjectId: 'owner-b', sourceRef: 'auth' };
  let found: Scan[] = [{ agent: agent('agy', { version: '1.5.27' }), subject: ownerA }];
  const probe = vi.fn<ProbeModels>()
    .mockResolvedValueOnce({ models: [gemini], observedAtMs: 10, sourceRef: 'agy/session/new/init' })
    .mockResolvedValueOnce({ models: [{ ...gemini, isDefault: true }], observedAtMs: 80, sourceRef: 'agy/session/new/upgraded' })
    .mockResolvedValueOnce({ models: [gemini], observedAtMs: 90, sourceRef: 'agy/session/new/owner-b' });
  const live = inventory(() => found, probe);
  await live.list();
  expect(probe).toHaveBeenCalledTimes(1);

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
  expect(probe).toHaveBeenCalledTimes(1);

  found = [{ agent: agent('agy', { version: '1.5.28' }), subject: ownerA }];
  await live.rescan(true);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(tables()['ref-agy']).toEqual({ state: 'listed', models: [{ ...gemini, isDefault: true }], observedAtMs: 80,
    sourceRef: 'agy/session/new/upgraded', executableVersion: '1.5.28' });

  found = [{ agent: agent('agy', { version: '1.5.28' }), subject: ownerB }];
  await live.rescan();
  expect(probe).toHaveBeenCalledTimes(3);
  expect(tables()['ref-agy']).toEqual({ state: 'listed', models: [gemini], observedAtMs: 90,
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

it('serializes agy ColdStarts.withProbe against a managed cold start on the same shared root without timers', async () => {
  const instanceA = join(root, 'instances', 'a');
  const instanceB = join(root, 'instances', 'b');
  const official = join(root, 'official-agy');
  const alias = join(root, 'alias-agy');
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(instanceA, { recursive: true });
  mkdirSync(instanceB, { recursive: true });
  mkdirSync(official, { recursive: true });
  symlinkSync(official, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const source = nativeProgram();
  const target = nativeProgram(root);
  if (process.platform === 'win32') {
    try { linkSync(source, target); } catch { copyFileSync(source, target); }
  } else {
    symlinkSync(source, target);
  }
  const own = { pid: process.pid, startedAtUnixMicros: 9, processGroupId: process.pid, parentPid: 1 };
  const proxy = { pid: 201, startedAtUnixMicros: 10, processGroupId: 201, parentPid: 1 };
  const vendor = { pid: 202, startedAtUnixMicros: 11, processGroupId: 202, parentPid: 201 };
  const processes = new Map([[own.pid, own], [proxy.pid, proxy], [vendor.pid, vendor]]);
  const localA = { execution: { deviceId: 'device', instanceId: 'a' }, instanceRoot: instanceA, versionRoot: root, bootId: 'boot', processes: async () => processes };
  const localB = { execution: { deviceId: 'device', instanceId: 'b' }, instanceRoot: instanceB, versionRoot: root, bootId: 'boot', processes: async () => processes };
  const managed = new ColdStarts(localA);
  const probing = new ColdStarts(localB);
  const holderFile = async () => {
    const key = inventoryKey(['device', 'agy', ...await directoryIdentity(official)]);
    return readRecord<{ tree: { launchId: string; treeId: string } }>(
      join(deviceInventoryRoot(instanceA, 'a'), 'agy-cold-start', key, 'holder.json'));
  };

  // Managed cold start acquires first: probe waits without running until phase reaches ready.
  const seatTree = { launchId: 'seat-launch', treeId: 'seat-tree', treeGeneration: 1 };
  expect((await managed.claim(seatTree, official, 'agy')).kind).toBe('start');
  const order: string[] = [];
  let probeRan = false;
  const probeDone = probing.withProbe(alias, 'agy', async () => {
    probeRan = true;
    order.push('probe');
    return 'probed';
  });
  await Promise.resolve();
  expect(probeRan).toBe(false);
  expect(await holderFile()).toMatchObject({ tree: seatTree });

  // Aborting a second waiter exits with its abort reason and leaves the managed holder intact.
  const aborted = new AbortController();
  const abortReason = Error('scan stopped');
  const blockedAbort = probing.withProbe(alias, 'agy', async () => {
    order.push('aborted-should-not-run');
  }, aborted.signal);
  const abortExpectation = expect(blockedAbort).rejects.toBe(abortReason);
  aborted.abort(abortReason);
  await abortExpectation;
  expect(await holderFile()).toMatchObject({ tree: seatTree });

  const controlSocket = join(root, 'p.sock');
  const server = createServer(socket => {
    createInterface({ input: socket }).once('line', line => {
      const challenge: TreeChallenge = JSON.parse(line);
      socket.end(JSON.stringify({
        kind: 'tree.identity', tree: challenge.tree, bootId: 'boot', proxy, agent: vendor,
        challenge: challenge.challenge, executableDigest: 'd', header: replyHeader(challenge.header),
        positions: [], fileDescriptorLimit: 1024, unconfirmedBytes: 0,
      }) + '\n');
    });
  });
  server.listen(controlSocket);
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const proof = {
      binding: {
        request: { kind: 'tree.challenge' as const, tree: seatTree, challenge: 'c', header: {
          protocolMajor: 1, sender: localA.execution, receiver: localA.execution, engineLaunchId: 'e', connectionGeneration: 1, requestId: 'r',
        } },
        proxyHeader: {
          protocolMajor: 1, sender: localA.execution, receiver: localA.execution, engineLaunchId: 'e', connectionGeneration: 1, requestId: 'r',
        },
      },
    };
    await saveEntry(instanceA, { tree: seatTree, execution: localA.execution, controller: localA.execution, proxy, agent: vendor,
      bootId: 'boot', controlSocket, executableDigest: 'd' }, true);
    await managed.advance(seatTree.launchId, { phase: 'created' }, proof);
    await managed.advance(seatTree.launchId, { phase: 'initialized', sourceRef: 'init' }, proof);
    await managed.advance(seatTree.launchId, { phase: 'sessionReady', sourceRef: 'open', vendorSessionId: 's1' }, proof);
    expect(probeRan).toBe(false);
    await managed.advance(seatTree.launchId, { phase: 'ready', sourceRef: 'ready' }, proof);
    order.push('managed-ready');
    expect(await probeDone).toBe('probed');
    expect(order).toEqual(['managed-ready', 'probe']);
    expect(await holderFile()).toBeUndefined();

    // Probe acquires first: a managed cold start on the same root is queued until the probe finishes.
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const runningProbe = probing.withProbe(official, 'agy', async () => {
      entered.resolve();
      await gate.promise;
      return 'done';
    });
    await entered.promise;
    expect(await holderFile()).toMatchObject({ tree: { treeId: 'model-probe' } });
    const nextSeat = { launchId: 'seat-next', treeId: 'seat-next', treeGeneration: 1 };
    expect((await managed.claim(nextSeat, alias, 'agy')).kind).toBe('queued');
    gate.resolve();
    expect(await runningProbe).toBe('done');
    expect(await holderFile()).toBeUndefined();
    expect((await managed.claim(nextSeat, alias, 'agy')).kind).toBe('start');
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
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
    recordObservedModels(root, installation, { models, sourceRef, observedAtMs: 1, executableVersion });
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
