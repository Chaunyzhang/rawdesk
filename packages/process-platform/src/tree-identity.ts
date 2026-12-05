import type { InstanceAddress, ProcessIdentity, TreeChallenge, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';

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
