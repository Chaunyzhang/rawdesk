import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceInventoryRoot, inventoryKey, publishRecord } from '../../../src/inventory.js';
import { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { hostDispatch } from '../../../src/host-dispatch.js';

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
it('reads the local execution capacity through the authenticated dispatch socket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-ov1-capacity-'));
  const instanceRoot = join(root, 'instances', local.instanceId);
  const serve = hostDispatch({ key: 'token', local, hosts: new Map(), handlers: new Map(), instanceRoot,
    supervisor: {}, sockets: root } as never);
  const reservation = join(deviceInventoryRoot(instanceRoot, local.instanceId), 'host-pool', inventoryKey([local.deviceId]), 'tree.json');
  const entry = { bootId: 'boot', execution: local, state: 'reserved', openRound: { bytes: 16 } };
  async function read() {
    let reply = '';
    const socket = new Duplex({ read() {}, write(bytes, _encoding, done) { reply += bytes; done(); } });
    try {
      socket.push(JSON.stringify({ token: 'token', occupancy: { method: 'occupancy.capacity', target: local, params: {} } }) + '\n');
      await serve(socket as Socket, '/unused', 'engine');
      return JSON.parse(reply).value;
    } finally { socket.destroy(); }
  }
  try {
    await publishRecord(reservation, entry);
    expect(await read()).not.toHaveProperty('reservedBytes');
    await publishRecord(reservation, { ...entry, idleTree: { bytes: 128 } });
    expect(await read()).toMatchObject({ execution: local, activeTrees: [], queuedLaunchIds: [], reservedBytes: 144,
      availableBytes: expect.any(Number), sampledAtMs: expect.any(Number) });
  } finally { await rm(root, { recursive: true, force: true }); }
});
