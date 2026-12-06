import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { siblingEndpoint } from '@rawdesk/device-transport/local';
import { isDeepStrictEqual } from 'node:util';
import type {
  FrameHeader, InstanceAddress, ProcessIdentity, RoundRef, TreeChallenge, TreeIdentityReport, TreeRef,
} from '@rawdesk/contracts/tree';
import { bootId, readProcessSnapshot, socketPeerPid, verifyTreeIdentity } from '@rawdesk/process-platform/process-identity';
import { challengeProxy } from './start-tree.js';
import { challengeTree, replyHeader } from './control.js';
import { readInventory, recordedIdentity, type InventoryEntry } from './inventory.js';

type DeviceSnapshot = {
  execution: InstanceAddress;
  bootId: string;
  processes: ReadonlyMap<number, ProcessIdentity>;
};

// Supplied by the authenticated engine and proxy links. An idle tree has no expected round.
type ReconnectBinding = {
  request: TreeChallenge;
  expectedRound?: RoundRef;
  proxyHeader: FrameHeader;
};

export async function registerTreeController(versionRoot: string, entry: InventoryEntry, header: FrameHeader, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const socket = createConnection({ path: siblingEndpoint(entry.controlSocket, 'register.sock'), signal });
  try {
    socket.on('error', () => socket.destroy());
    await once(socket, 'connect');
    if (await socketPeerPid(versionRoot, socket) !== entry.proxy?.pid) throw new Error('Wrong registration endpoint');
    if (socket.destroyed || socket.readableEnded) throw socket.errored ?? new Error('Proxy disconnected during identity check');
    signal?.throwIfAborted();
    socket.end(JSON.stringify({ tree: entry.tree, header }) + '\n');
    let reply = '';
    for await (const chunk of socket) reply += chunk.toString();
    if (!/^\d+\n$/.test(reply)) throw new Error('Proxy refused controller registration');
    return Number(reply.trim());
  } finally { socket.destroy(); }
}

export async function reconnectTree(entry: InventoryEntry, device: DeviceSnapshot,
  binding: ReconnectBinding | (() => Promise<ReconnectBinding>), register?: (entry: InventoryEntry, header: FrameHeader) => Promise<void>,
  challengeOriginal: typeof challengeTree = challengeTree) {
  if (!isDeepStrictEqual(entry.execution, device.execution) || entry.bootId !== device.bootId)
    throw new Error('Inventory differs from the current device or boot');
  const inventory = recordedIdentity(entry);
  const proxy = device.processes.get(inventory.proxy.pid);
  if (!proxy || proxy.startedAtUnixMicros !== inventory.proxy.startedAtUnixMicros ||
      proxy.processGroupId !== inventory.proxy.processGroupId) throw new Error('Original proxy is offline');
  // Only a live inventory entry needs a new challenge from the company writer.
  const { request, expectedRound, proxyHeader } = typeof binding === 'function' ? await binding() : binding;
  if (!isDeepStrictEqual(request.tree, entry.tree) || !isDeepStrictEqual(request.header.sender, entry.controller) ||
      !isDeepStrictEqual(request.header.receiver, device.execution) ||
      !isDeepStrictEqual(proxyHeader.receiver, device.execution) || request.header.protocolMajor !== 1 ||
      proxyHeader.engineLaunchId !== request.header.engineLaunchId) {
    throw new Error('Reconnect binding differs from the inventory or current boot');
  }

  await register?.(entry, proxyHeader);
  const challenge: TreeChallenge = {
    kind: 'tree.challenge', tree: entry.tree, challenge: randomUUID(), header: proxyHeader,
  };
  const response = await challengeOriginal(entry.controlSocket, challenge);
  const identity = verifyTreeIdentity(device.processes, inventory, challenge, response);
  if (!identity || !isDeepStrictEqual(identity.activeRound, expectedRound) ||
      (expectedRound && !identity.agent)) {
    throw new Error('Original process tree or round could not be confirmed');
  }

  // The proxy link may have a different generation. Echo the company's original request.
  return { ...identity, challenge: request.challenge, header: replyHeader(request.header) };
}

// Invoke on supervisor startup on the execution device. Each successful verification reports
// immediately, independently of dead sockets or unconfirmed reservations elsewhere in the inventory.
export async function reconnectInventory(instanceRoot: string, versionRoot: string, execution: InstanceAddress, ports: {
  binding(controller: InstanceAddress, tree: TreeRef): Promise<ReconnectBinding>;
  register?(entry: InventoryEntry, header: FrameHeader): Promise<void>;
  report(identity: TreeIdentityReport): Promise<void>;
}) {
  const entries = await readInventory(instanceRoot);
  if (!entries.length) return [];
  const [processes, boot] = await Promise.all([
    readProcessSnapshot(versionRoot),
    bootId(versionRoot),
  ]);
  const device = { execution, bootId: boot, processes };
  return Promise.all(entries.map(async entry => {
    try {
      const identity = await reconnectTree(entry, device, () => ports.binding(entry.controller, entry.tree), ports.register,
        (path, challenge) => challengeProxy(versionRoot, recordedIdentity(entry).proxy.pid, path, challenge));
      await ports.report(identity);
      return { tree: entry.tree, status: 'reported' as const };
    } catch (error) {
      return { tree: entry.tree, status: 'unconfirmed' as const, reason: String(error) };
    }
  }));
}
