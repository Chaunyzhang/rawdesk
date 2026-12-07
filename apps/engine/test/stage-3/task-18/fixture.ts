import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { AuthenticatedExecutionLink, RemoteSessionRPC } from '@rawdesk/contracts/devices/execution';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import { sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { readWorldTrust, reconnectWorldPeer, requireWorldPeer, trustRef } from '@rawdesk/privacy/device-trust';
import type { LanPorts } from '@rawdesk/device-transport/lan';
import { put } from '../../../src/execution/wake.js';
import { createSessionTools } from '../../../src/mcp/server.js';
import { peerRpcWriter, registerPeerSession, revokePeerSession } from '../../../src/mcp/peer-rpc.js';
import { worldSessions, groups } from '../../../src/runtime/readers.js';
import { A, editor, proofWorld } from '../task-9/fixture.js';
import type { Launch } from '../../../src/execution/peer-placement.js';

export { A, B, editor, proofWorld } from '../task-9/fixture.js';
export const execution = { deviceId: 'executor', instanceId: 'test-executor' };
export const host = { deviceId: A.deviceId, instanceId: A.instanceId };
export const secret = randomBytes(32).toString('base64url');
export const mcpSecret = randomBytes(32).toString('base64url');
export const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const tree = { treeId: 'original-tree', launchId: 'original-launch', treeGeneration: 1 };
export const round = { role: editor(A), sessionId: 'original-session', attemptId: 'original-attempt', roundId: 'original-round', occupancyGeneration: 1 };
export const origin = { tree, round, execution };
export const state = () => ({ active: true, relinquished: false, closing: false });

export function launchFor(treeRef = tree): Launch {
  return {
    header: { protocolMajor: 1, requestId: 'open', engineLaunchId: 'old-writer', connectionGeneration: 2, sender: host, receiver: execution },
    permit: { permitId: 'permit', consumptionId: 'consumption', intentId: 'intent', reservationId: 'reservation',
      binding: { round, execution, scope: 'world', worldId: A.worldId, accountRef: 'account', model: 'model', driverVersion: 'test',
        accountConfigVersion: '1', accountWindowIds: [], grantVersion: 0, ruleVersion: 0, relationVersion: 0, settingsVersion: '1' } },
    workspace: { ownerDeviceId: execution.deviceId, rootId: 'work', relativePath: '.' }, parameterDigest: 'a'.repeat(64), tree: treeRef,
  };
}

export function pairPorts(store: ReturnType<typeof proofWorld>, peers: readonly PeerIdentity[]) {
  const { commit, world } = store;
  for (const peer of peers) commit('test.pair', tx => put(tx, trustRef(peer.address), {
    peer, paired: true, connectionGeneration: 1, decisionId: 'test-pair',
  }));
  return {
    read(peer) { return commit('test.trust', tx => readWorldTrust(tx, peer)); },
    reconnect(subject, world) {
      return commit('devices.connection', tx => {
        tx.apply(reconnectWorldPeer(tx, subject, world));
        const record = readWorldTrust(tx, subject.peer.address)!;
        return { trustVersion: record.version, connectionGeneration: record.connectionGeneration };
      });
    },
    require(subject, world, binding) { commit('test.require', tx => requireWorldPeer(tx, subject, world, binding)); },
    changed() {}, exchange() { throw Error('test starts paired'); },
    observe() { throw Error('test starts paired'); }, disconnect() {},
  } satisfies Omit<LanPorts, 'operations' | 'deliver'>;
}

export function hostSession(store: ReturnType<typeof proofWorld>, handlers: Parameters<typeof createSessionTools>[1],
  original = launchFor(), mcp = mcpSecret) {
  const { commit, db } = store;
  const { round, execution } = original.permit.binding;
  commit('test.session', tx => {
    put(tx, { domain: 'execution.remoteLaunch', id: round.attemptId }, original);
    put(tx, { domain: 'occupancy.current', id: round.role.roleId }, {
      sessionId: round.sessionId, occupancyGeneration: round.occupancyGeneration, attemptId: round.attemptId, execution,
    });
    registerPeerSession(tx, original, sessionDigest(secret), sessionDigest(mcp));
    registerPeerSession(tx, original, sessionDigest(secret), sessionDigest(mcp));
  });
  const lifecycle = state();
  const actions = peerRpcWriter({ commit, state: lifecycle, sessions: worldSessions(db),
    tools: createSessionTools(groups, handlers) });
  return { ...actions, lifecycle, original,
    attemptState: (state: string) => commit('test.attemptState', tx => put(tx, { domain: 'occupancy.attempt', id: round.attemptId }, { state, binding: original.permit.binding })),
    revoke: () => commit('test.revoke', tx => revokePeerSession(tx, { tree: original.tree, round, execution })),
    receipts: () => db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.remoteRpc' ORDER BY id").all()
      .map(row => JSON.parse(String(row.value_json))),
  };
}

export function frameFor(link: AuthenticatedExecutionLink, command: WireCommandEnvelope): RemoteSessionRPC {
  return { kind: 'execution.rpc', origin, via: 'cli', originalRequestId: command.commandId,
    tokenDigest: sha(secret), parameterDigest: sha(canonicalJson(command)), command,
    header: { protocolMajor: 1, sender: execution, receiver: host, requestId: randomUUID(),
      connectionGeneration: link.connectionGeneration, engineLaunchId: link.engineLaunchId } };
}
