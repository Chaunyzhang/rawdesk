import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { macOSLayout } from '@rawdesk/contracts/base';
import type { InstanceAddress, ProcessIdentity, TreeChallenge, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';

const execute = promisify(execFile);

/** Read LOCAL_PEERPID on the connected descriptor, including for an adopted host. */
export async function socketPeerPid(versionRoot: string, socket: Socket): Promise<number> {
  const flowing = socket.readableFlowing;
  const probe = spawn(join(versionRoot, 'bin/process-identity'), ['--peer-pid'], { stdio: [socket, 'pipe', 'ignore'] });
  let output = '';
  probe.stdout!.setEncoding('utf8').on('data', chunk => { output += chunk; });
  // Node pauses a stream inherited as stdio. The probe only calls getsockopt.
  if (flowing) socket.resume();
  const [code] = await once(probe, 'close');
  const pid = Number(output.trim());
  if (code !== 0 || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('No kernel peer identity');
  return pid;
}

/** Collect once on the execution device, then share the snapshot across inventory entries. */
export async function readProcessSamples(versionRoot: string) {
  const { stdout } = await execute(join(versionRoot, macOSLayout.versionFiles.binaries, 'process-identity'), {
    encoding: 'utf8', maxBuffer: Infinity,
  });
  const processes: (ProcessIdentity & { rssBytes: number | null })[] = JSON.parse(stdout);
  return new Map(processes.map(identity => [identity.pid, identity]));
}

export async function readProcessSnapshot(versionRoot: string): Promise<ReadonlyMap<number, ProcessIdentity>> {
  const samples = await readProcessSamples(versionRoot);
  // Inventory stores stable identities. RSS belongs to this reading only.
  return new Map(Array.from(samples, ([pid, { rssBytes, ...identity }]) => [pid, identity]));
}

export type TreeInventoryIdentity = Pick<TreeIdentityReport, 'tree' | 'bootId' | 'executableDigest' | 'proxy' | 'agent'>;

function sameAddress(a: InstanceAddress, b: InstanceAddress): boolean {
  return a.deviceId === b.deviceId && a.instanceId === b.instanceId;
}

function sameTree(a: TreeRef, b: TreeRef): boolean {
  return a.launchId === b.launchId && a.treeId === b.treeId && a.treeGeneration === b.treeGeneration;
}

export function sameProcess(a: ProcessIdentity, b: ProcessIdentity): boolean {
  // The process group is the macOS tree handle. Reparenting can change the parent PID.
  return a.pid === b.pid && a.startedAtUnixMicros === b.startedAtUnixMicros && a.processGroupId === b.processGroupId;
}

/**
 * A match carries kernel-verified process identities and the proxy-to-supervisor reply header.
 * Before reporting to the engine, the supervisor must rebuild the header for its authenticated
 * supervisor-to-engine connection, including both addresses, request ID and connection generation.
 */
export function verifyTreeIdentity(
  snapshot: ReadonlyMap<number, ProcessIdentity>,
  inventory: TreeInventoryIdentity,
  request: TreeChallenge,
  reply: TreeIdentityReport,
): TreeIdentityReport | undefined {
  const sent = request.header;
  const received = reply.header;
  if (sent.requestId !== received.requestId || sent.engineLaunchId !== received.engineLaunchId ||
      sent.protocolMajor !== received.protocolMajor || sent.connectionGeneration !== received.connectionGeneration ||
      !sameAddress(sent.receiver, received.sender) || !sameAddress(sent.sender, received.receiver) ||
      request.challenge !== reply.challenge || !sameTree(request.tree, reply.tree) ||
      !sameTree(inventory.tree, reply.tree) || inventory.bootId !== reply.bootId ||
      inventory.executableDigest !== reply.executableDigest) return undefined;

  const proxy = snapshot.get(reply.proxy.pid);
  if (!proxy || !sameProcess(proxy, reply.proxy) || !sameProcess(proxy, inventory.proxy)) return undefined;

  const agent = reply.agent && snapshot.get(reply.agent.pid);
  // The proxy starts the Agent as a direct child in its own process group (Task-8).
  if (agent && agent.parentPid !== proxy.pid) return undefined;
  if (reply.agent && (!agent || !sameProcess(agent, reply.agent))) return undefined;
  if (inventory.agent && (!agent || !sameProcess(agent, inventory.agent))) return undefined;

  return agent ? { ...reply, proxy, agent } : { ...reply, proxy };
}
