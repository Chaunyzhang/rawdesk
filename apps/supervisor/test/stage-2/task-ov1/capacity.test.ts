import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceInventoryRoot, inventoryKey, publishRecord, readRecord, saveEntry } from '../../../src/inventory.js';
import { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { hostDispatch } from '../../../src/host-dispatch.js';

import type { CapacityStatus } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import type { ProcessIdentity, TreeChallenge } from '@rawdesk/contracts/tree';
import type { Host } from '../../../src/host-session.js';
import { replyHeader } from '../../../src/control.js';

const challenge = vi.hoisted(() => vi.fn());
vi.mock('../../../src/control.js', async original =>
  ({ ...await original<typeof import('../../../src/control.js')>(), challengeTree: challenge }));
const processes = new Map<number, ProcessIdentity>();
vi.mock('@rawdesk/process-platform/darwin/process-identity', async original => ({
  ...await original<typeof import('@rawdesk/process-platform/darwin/process-identity')>(),
  readProcessSnapshot: async () => new Map(processes),
}));
const processRow = (pid: number, parentPid = 1) => ({ pid, parentPid, processGroupId: pid, startedAtUnixMicros: 1 });
const tree = (launchId: string) => ({ launchId, treeId: launchId, treeGeneration: 1 });
const local = { deviceId: 'device', instanceId: 'prod' };
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: async (program: string, args: string[]) => {
    if (program === '/usr/sbin/sysctl' && args.includes('kern.bootsessionuuid')) return { stdout: 'boot' };
    throw Error('Unexpected kernel query');
  } });
  return { ...actual, execFile };
});
type Reply = { value: CapacityStatus; error?: undefined } | { value?: undefined; error: { code: string } };
async function fixture(run: (root: string, hosts: Map<string, Host>, read: () => Promise<Reply>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'rd-ov1-capacity-'));
  const instanceRoot = join(root, 'instances', local.instanceId);
  const hosts = new Map<string, Host>();
  const serve = hostDispatch({ key: 'token', local, hosts, handlers: new Map(), instanceRoot,
    supervisor: {}, sockets: root } as never);
  async function read() {
    let reply = '';
    const socket = new Duplex({ read() {}, write(bytes, _encoding, done) { reply += bytes; done(); } });
    try {
      socket.push(JSON.stringify({ token: 'token', occupancy: { method: 'occupancy.capacity', target: local, params: {} } }) + '\n');
      await serve(socket as Socket, '/unused', 'engine');
      return JSON.parse(reply);
    } finally { socket.destroy(); }
  }
  try { await run(instanceRoot, hosts, read); }
  finally { processes.clear(); await rm(root, { recursive: true, force: true }); }
}

// Stage-2 shipped on macOS. The fixture supplies a Darwin process snapshot and boot UUID.
const macTest = it.runIf(process.platform === 'darwin');

macTest('reads live reservations without counting or changing abandoned records', () =>
  fixture(async (instanceRoot, _hosts, read) => {
    const directory = join(deviceInventoryRoot(instanceRoot, local.instanceId), 'host-pool', inventoryKey([local.deviceId]));
    const reservation = join(directory, 'tree.json');
    const entry = { tree: tree('new'), bootId: 'boot', execution: local, state: 'reserved',
      supervisor: processRow(1), openRound: { bytes: 16 } };
    processes.set(1, entry.supervisor);
    await publishRecord(reservation, entry);
    expect((await read()).value).not.toHaveProperty('reservedBytes');
    await publishRecord(reservation, { ...entry, idleTree: { bytes: 128 } });
    const stale = { ...entry, tree: tree('stale'), supervisor: processRow(2) };
    await publishRecord(join(directory, 'stale.json'), stale);
    expect((await read()).value).toMatchObject({ execution: local, activeTrees: [], queuedLaunchIds: [], reservedBytes: 144,
      availableBytes: expect.any(Number), sampledAtMs: expect.any(Number) });
    expect(await readRecord(join(directory, 'stale.json'))).toEqual(stale);
  }));

macTest('reports verified live trees through dispatch while another exits during the challenge', () =>
  fixture(async (instanceRoot, hosts, read) => {
    const header = { sender: local, receiver: local, protocolMajor: 1, engineLaunchId: 'engine', connectionGeneration: 1 };
    for (const [name, pid] of [['live', 3], ['closing', 5], ['disconnected', 7]] as const) {
      const proxy = processRow(pid), agent = processRow(pid + 1, pid);
      processes.set(pid, proxy);
      processes.set(pid + 1, agent);
      await saveEntry(instanceRoot, { tree: tree(name), controlSocket: name, bootId: 'boot', executableDigest: 'digest',
        proxy, agent, execution: local, controller: local }, true);
      hosts.set(name, { tree: tree(name), header, verified: true, child: { connected: name !== 'disconnected' } } as Host);
    }
    challenge.mockImplementation(async (socket: string, req: TreeChallenge) => {
      if (socket === 'closing') { processes.delete(6); throw Error('Agent exited'); }
      if (socket !== 'live') throw Error('Disconnected host sampled');
      return { kind: 'tree.identity', tree: req.tree, header: replyHeader(req.header), challenge: req.challenge, bootId: 'boot',
        executableDigest: 'digest', proxy: processes.get(3), agent: processes.get(4), positions: [],
        fileDescriptorLimit: 100, unconfirmedBytes: 42 };
    });
    const { value } = await read();
    expect(value?.activeTrees.map(report => report.tree)).toEqual([tree('live')]);
    expect(getValidator('#/definitions/CapacityStatus')(value)).toBe(true);
    expect(challenge.mock.calls.map(([socket]) => socket)).not.toContain('disconnected');
    challenge.mockImplementation(async (_socket: string, req: TreeChallenge) =>
      ({ kind: 'tree.identity', header: replyHeader(req.header), tree: req.tree, challenge: 'wrong' }));
    expect((await read()).error?.code).toBe('EFFECT_UNKNOWN');
  }));
