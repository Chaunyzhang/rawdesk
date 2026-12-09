import type { InstanceAddress, ProcessIdentity, TreeChallenge, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';

export type TreeInventoryIdentity = Pick<TreeIdentityReport, 'tree' | 'bootId' | 'executableDigest' | 'proxy' | 'agent'>;
export type ProcessSampleRow = ProcessIdentity & { rssBytes: number | null; exited?: boolean };
export type ProcessSnapshotStates = {
  live: ReadonlyMap<number, ProcessIdentity>;
  exited: ReadonlyMap<number, ProcessIdentity>;
};
export type VerifiedTreeIdentity = {
  report: TreeIdentityReport;
  agentState: 'absent' | 'live' | 'exited';
};

export function parseProcessSnapshotStates(stdout: string): ProcessSnapshotStates {
  const live = new Map<number, ProcessIdentity>();
  const exited = new Map<number, ProcessIdentity>();
  for (const { rssBytes: _rssBytes, exited: isExited, ...identity } of JSON.parse(stdout) as ProcessSampleRow[]) {
    (isExited ? exited : live).set(identity.pid, identity);
  }
  return { live, exited };
}

export function liveProcessSamples(stdout: string) {
  const live = new Map<number, ProcessIdentity & { rssBytes: number | null }>();
  for (const { exited, ...sample } of JSON.parse(stdout) as ProcessSampleRow[]) {
    if (!exited) live.set(sample.pid, sample);
  }
  return live;
}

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
  return verifyTreeProcessIdentity({ live: snapshot, exited: new Map() }, inventory, request, reply)?.report;
}

/**
 * Startup verification accepts a direct child agent that already exited before the kernel snapshot
 * ran and remains unreaped in its proxy tree, while keeping live-only checks strict everywhere else.
 */
export function verifyTreeProcessIdentity(
  states: ProcessSnapshotStates,
  inventory: TreeInventoryIdentity,
  request: TreeChallenge,
  reply: TreeIdentityReport,
): VerifiedTreeIdentity | undefined {
  const sent = request.header;
  const received = reply.header;
  if (sent.requestId !== received.requestId || sent.engineLaunchId !== received.engineLaunchId ||
      sent.protocolMajor !== received.protocolMajor || sent.connectionGeneration !== received.connectionGeneration ||
      !sameAddress(sent.receiver, received.sender) || !sameAddress(sent.sender, received.receiver) ||
      request.challenge !== reply.challenge || !sameTree(request.tree, reply.tree) ||
      !sameTree(inventory.tree, reply.tree) || inventory.bootId !== reply.bootId ||
      inventory.executableDigest !== reply.executableDigest) return undefined;

  const proxy = states.live.get(reply.proxy.pid);
  if (!proxy || !sameProcess(proxy, reply.proxy) || !sameProcess(proxy, inventory.proxy)) return undefined;

  if (!reply.agent) {
    return inventory.agent ? undefined : { report: { ...reply, proxy }, agentState: 'absent' };
  }
  const liveAgent = states.live.get(reply.agent.pid);
  const exitedAgent = liveAgent ? undefined : states.exited.get(reply.agent.pid);
  const agent = liveAgent ?? exitedAgent;
  // The proxy starts the Agent as a direct child in its own process group (Task-8).
  if (!agent || agent.parentPid !== proxy.pid || !sameProcess(agent, reply.agent)) return undefined;
  if (inventory.agent && !sameProcess(agent, inventory.agent)) return undefined;

  return { report: { ...reply, proxy, agent }, agentState: liveAgent ? 'live' : 'exited' };
}
