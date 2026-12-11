import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import type { LocalAgent } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import type { ProcessIdentity, TreeChallenge } from '@rawdesk/contracts/tree';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { agentModelsPath, startAgentInventory } from '../../src/agent-inventory.js';
import { ColdStarts } from '../../src/cold-start.js';
import { replyHeader } from '../../src/control.js';
import { saveEntry } from '../../src/inventory.js';

const { snapshot } = vi.hoisted(() => ({ snapshot: vi.fn<() => Promise<ReadonlyMap<number, ProcessIdentity>>>() }));
vi.mock('@rawdesk/process-platform/process-identity', async importOriginal => ({
  ...await importOriginal<typeof import('@rawdesk/process-platform/process-identity')>(),
  bootId: async () => 'boot',
  readProcessSnapshot: snapshot,
}));

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const wireVendorSource = fileURLToPath(new URL('../support/wire-vendor.cjs', import.meta.url));
const validTable = getValidator('#/definitions/AgentModelTable');
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const cleanups: (() => void)[] = [];
const pids: number[] = [];

function waitFor(condition: () => boolean, dir: string) {
  if (condition()) return Promise.resolve();
  return new Promise<void>(resolve => {
    const watcher = watch(dir, () => {
      if (condition()) {
        watcher.close();
        resolve();
      }
    });
    if (condition()) { watcher.close(); resolve(); }
  });
}

const waitForFile = (dir: string, file: string) => waitFor(() => existsSync(join(dir, file)), dir);
const waitForCount = (dir: string, count: number) => waitFor(() => existsSync(dir) && readdirSync(dir).filter(name => name.endsWith('.json')).length >= count, dir);

afterEach(() => {
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const cleanup of cleanups.splice(0)) cleanup();
});

it.skipIf(process.platform === 'win32')('probes agy once per version and login, skips rescans, serializes with managed cold starts, and reaps processes', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'rd-agy-models-')));
  const root = join(base, 'instances', 'main');
  const otherRoot = join(base, 'instances', 'other');
  const official = join(base, 'official-agy');
  const alias = join(base, 'alias-agy');
  const bin = join(base, 'bin');
  const stop = new AbortController();
  cleanups.push(() => {
    stop.abort();
    rmSync(base, { recursive: true, force: true });
  });

  for (const dir of [root, otherRoot, official, bin, join(root, 'bin'), join(otherRoot, 'bin'), join(root, 'apps/supervisor/config')]) {
    mkdirSync(dir, { recursive: true });
  }
  symlinkSync(official, alias, 'dir');
  symlinkSync(nativeProgram(), nativeProgram(root));
  symlinkSync(nativeProgram(), nativeProgram(otherRoot));
  copyFileSync(join(checkout, 'apps/supervisor/config/agent-profiles.json'), join(root, 'apps/supervisor/config/agent-profiles.json'));
  writeFileSync(
    join(root, 'bin/driver-host.js'),
    `await import(${JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href)});\n`,
  );
  const agyExe = join(bin, 'agy');
  writeFileSync(agyExe, '#!' + process.execPath + '\nrequire(' + JSON.stringify(wireVendorSource) + ');\n');
  chmodSync(agyExe, 0o700);
  writeFileSync(join(root, 'agy-probe'), '');

  const execution = { deviceId: 'device', instanceId: 'main' };
  const otherExecution = { deviceId: 'device', instanceId: 'other' };
  const own = { pid: process.pid, startedAtUnixMicros: 9, processGroupId: process.pid, parentPid: 1 };
  const managedProxy = { pid: 201, startedAtUnixMicros: 10, processGroupId: 201, parentPid: 1 };
  const managedAgent = { pid: 202, startedAtUnixMicros: 11, processGroupId: 202, parentPid: 201 };
  snapshot.mockImplementation(async () => new Map([
    [own.pid, own], [managedProxy.pid, managedProxy], [managedAgent.pid, managedAgent],
  ]));

  let version = '1.5.27';
  let subject = { subjectId: 'owner-a', sourceRef: 'auth' };
  const scanAgent = (): LocalAgent => ({
    name: 'Antigravity',
    executable: agyExe,
    configDir: official,
    state: 'available',
    version,
    driverVersion: '0.1.0',
    authenticated: true,
    registration: { execution, driverId: 'agy', authMode: 'subscription', configRef: 'ref-agy' },
  });
  const discover = async () => [{
    agent: scanAgent(),
    subject,
    loginObservation: undefined,
    balance: undefined,
    windowIds: undefined,
  }];

  const logFile = join(root, 'agy-log.ndjson');
  const readLog = () => existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    : [];
  const starts = () => readLog().filter(entry => typeof entry.pid === 'number');
  const readTables = () => JSON.parse(readFileSync(agentModelsPath(root), 'utf8')).entries as Record<string, { table: Record<string, unknown> }>;

  // 1. First scan queries agy once via initialize + session/new (no prompt) and reaps the process.
  const inventory = startAgentInventory(root, root, execution, stop.signal, discover);
  await inventory.list();
  expect(starts()).toHaveLength(1);
  const firstPid = starts()[0]!.pid as number;
  pids.push(firstPid);
  expect(alive(firstPid)).toBe(false);
  expect(readLog().filter(entry => entry.received).map(entry => entry.received)).toEqual(['initialize', 'session/new']);
  expect(readLog().filter(entry => entry.violation)).toEqual([]);

  const table = readTables()['ref-agy']!.table;
  expect(validTable(table)).toBe(true);
  expect(table).toMatchObject({
    state: 'listed',
    executableVersion: '1.5.27',
    sourceRef: expect.stringMatching(/^agy\/session\/new\//),
    models: [
      { model: 'gemini-4-hydrogen-high', efforts: [], displayName: 'Gemini 4 Hydrogen (High)', description: 'reasoning', isDefault: true },
      { model: 'gemini-4-carbon-medium', efforts: [], displayName: 'Gemini 4 Carbon (Medium)' },
    ],
    permissionModes: [
      { mode: 'default', asks: true, displayName: 'Default', description: 'Ask before irreversible actions', isDefault: true },
      { mode: 'plan', asks: true, displayName: 'Plan', description: 'Read-only planning' },
      { mode: 'auto', asks: true, displayName: 'Auto', description: 'Unverified mode' },
      { mode: 'full-access', asks: false, displayName: 'Full Access',
        description: '这一档下 Antigravity 自己执行的命令不经审批' },
    ],
  });

  // 2. Subsequent normal scan, explicit rescan(true), and restarted inventory do not re-spawn agy.
  await inventory.rescan();
  await inventory.rescan(true);
  const restarted = startAgentInventory(root, root, execution, stop.signal, discover);
  await restarted.list();
  expect(starts()).toHaveLength(1);

  // 3. Version change and login change each re-query agy once and leave no running process.
  version = '1.5.28';
  await inventory.rescan();
  expect(starts()).toHaveLength(2);
  pids.push(starts()[1]!.pid as number);
  expect(alive(starts()[1]!.pid as number)).toBe(false);
  expect(readTables()['ref-agy']!.table.executableVersion).toBe('1.5.28');

  subject = { subjectId: 'owner-b', sourceRef: 'auth' };
  await inventory.rescan();
  expect(starts()).toHaveLength(3);
  pids.push(starts()[2]!.pid as number);
  expect(alive(starts()[2]!.pid as number)).toBe(false);

  // 4. In-flight probe blocks managed cold start on the same shared root until probe exits.
  const otherCold = new ColdStarts({ execution: otherExecution, instanceRoot: otherRoot, versionRoot: root, bootId: 'boot', processes: snapshot });
  writeFileSync(join(root, 'agy-hold'), '');
  version = '1.5.29';
  const heldScan = inventory.rescan();
  cleanups.push(() => { void heldScan.catch(() => {}); });
  await waitForFile(root, 'agy-holding');
  const heldPid = Number(readFileSync(join(root, 'agy-holding'), 'utf8'));
  pids.push(heldPid);
  expect(alive(heldPid)).toBe(true);

  const seatTree = { launchId: 'seat-launch', treeId: 'seat-tree', treeGeneration: 1 };
  expect((await otherCold.claim(seatTree, alias, 'agy')).kind).toBe('queued');

  writeFileSync(join(root, 'agy-release'), '');
  await heldScan;
  expect(starts()).toHaveLength(4);
  expect(alive(heldPid)).toBe(false);
  rmSync(join(root, 'agy-hold'));
  rmSync(join(root, 'agy-holding'));
  rmSync(join(root, 'agy-release'));

  // 5. Active managed cold start on the same root blocks probe until phase advances to ready.
  expect((await otherCold.claim(seatTree, alias, 'agy')).kind).toBe('start');
  const controlSocket = join(base, 'p.sock');
  const server = createServer(socket => {
    createInterface({ input: socket }).once('line', line => {
      const challenge: TreeChallenge = JSON.parse(line);
      socket.end(JSON.stringify({
        kind: 'tree.identity', tree: challenge.tree, bootId: 'boot', proxy: managedProxy, agent: managedAgent,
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
          protocolMajor: 1, sender: otherExecution, receiver: otherExecution, engineLaunchId: 'e', connectionGeneration: 1, requestId: 'r',
        } },
        proxyHeader: {
          protocolMajor: 1, sender: otherExecution, receiver: otherExecution, engineLaunchId: 'e', connectionGeneration: 1, requestId: 'r',
        },
      },
    };
    await saveEntry(otherRoot, { tree: seatTree, execution: otherExecution, controller: otherExecution, proxy: managedProxy,
      agent: managedAgent, bootId: 'boot', controlSocket, executableDigest: 'd' }, true);
    await otherCold.advance(seatTree.launchId, { phase: 'created' }, proof);
    await otherCold.advance(seatTree.launchId, { phase: 'initialized', sourceRef: 'init' }, proof);
    await otherCold.advance(seatTree.launchId, { phase: 'sessionReady', sourceRef: 'open', vendorSessionId: 's1' }, proof);

    version = '1.5.30';
    const launchesDir = join(base, 'device-inventory', 'agy-cold-start', 'launches');
    const queuedScan = inventory.rescan();
    cleanups.push(() => { void queuedScan.catch(() => {}); });
    // Wait until the probe actually enters ColdStarts and parks behind the active holder.
    await waitForCount(launchesDir, 2);
    expect((await otherCold.read(seatTree.launchId))?.phase).toBe('sessionReady');
    expect(starts()).toHaveLength(4);

    // Aborting a queued probe enters waitForHolder, rejects with its abort reason, and leaves the managed holder intact.
    const aborted = new AbortController();
    const abortReason = Error('scan stopped');
    const wait = ColdStarts.prototype as unknown as { waitForHolder(directory: string, signal?: AbortSignal): Promise<void> };
    const originalWait = wait.waitForHolder;
    let probeWait: Promise<void> | undefined;
    const parked = Promise.withResolvers<void>();
    const waitSpy = vi.spyOn(wait, 'waitForHolder').mockImplementation(function (this: ColdStarts, directory, signal) {
      const result = originalWait.call(this, directory, signal);
      if (signal === aborted.signal) {
        probeWait = result;
        void probeWait.catch(() => {});
        parked.resolve();
      }
      return result;
    });
    try {
      const abortedProbe = startAgentInventory(root, root, execution, aborted.signal, discover).list();
      const abortOutcome = abortedProbe.then(() => undefined, error => error);
      await waitForCount(launchesDir, 3);
      await parked.promise;
      aborted.abort(abortReason);
      await expect(probeWait).rejects.toBe(abortReason);
      expect(await abortOutcome).toBe(abortReason);
    } finally {
      waitSpy.mockRestore();
    }
    expect(readdirSync(launchesDir).filter(name => name.endsWith('.json'))).toHaveLength(2);
    expect((await otherCold.read(seatTree.launchId))?.phase).toBe('sessionReady');

    await otherCold.advance(seatTree.launchId, { phase: 'ready', sourceRef: 'ready' }, proof);
    await queuedScan;
    expect(starts()).toHaveLength(5);
    pids.push(starts()[4]!.pid as number);
    expect(alive(starts()[4]!.pid as number)).toBe(false);
    expect(readTables()['ref-agy']!.table.executableVersion).toBe('1.5.30');
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20_000);
