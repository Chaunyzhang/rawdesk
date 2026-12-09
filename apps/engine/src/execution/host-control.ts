import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { sameInstance } from '@rawdesk/contracts/devices';
import type { HostSession, RoundRef, RuntimeIdentity } from '@rawdesk/contracts/driver';
import type { DeclineVendorTurn, ExecutionFrame } from '@rawdesk/contracts/harness';
import { readWorldTrust, requireWorldPeer } from '@rawdesk/privacy/device-trust';
import { broker, BrokerNotConnected } from './broker.js';
import { launchRef, type Launch, type PeerRoute } from './peer-placement.js';
import type { Start } from '../runtime/writer-config.js';
import type { StopMeasurement } from './subagent-reports.js';

type Reader = Pick<TransactionReader, 'world' | 'readRow'>;

// Reconstruct only the authenticated route. This also works for a child whose
// parent is no longer in the live round map, and for pre-upgrade host records.
export function controlRoute(tx: Reader, round: RoundRef, tree: HostSession['tree']) {
  const launch = tx.readRow(launchRef(round.attemptId))?.value as Launch | undefined;
  if (!launch) return;
  const host = tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.value;
  const link = host?.link as AuthenticatedRoundLink | undefined;
  const { execution, accountRef } = launch.permit.binding;
  const trust = readWorldTrust(tx, execution);
  if (!link || !trust?.paired || trust.peer.mode !== 'executor' || !isDeepStrictEqual(host?.tree, tree) ||
      !isDeepStrictEqual(launch.tree, tree) || !isDeepStrictEqual(launch.permit.binding.round, round) ||
      !sameInstance(link.local, tx.world) || !sameInstance(link.peer, execution)) throw new BrokerNotConnected('Original host is offline');
  const subject = { peer: trust.peer, connectionGeneration: link.connectionGeneration };
  const route: PeerRoute = { world: tx.world, execution, accountRef, subject, engineLaunchId: link.engineLaunchId,
    trustVersion: trust.version, connectionGeneration: link.connectionGeneration };
  try { requireWorldPeer(tx, subject, tx.world, route); }
  catch { throw new BrokerNotConnected('Original host connection changed'); }
  return route;
}

export function executeOnHost(frame: ExecutionFrame, remote?: PeerRoute) {
  if (!remote) return { control: { launchId: frame.session.tree.launchId, message: { method: 'execute', frame } } };
  if (remote.engineLaunchId !== frame.header.engineLaunchId || remote.connectionGeneration !== frame.header.connectionGeneration)
    throw new BrokerNotConnected('Command belongs to a previous host connection');
  return { peerExecution: { method: 'control', action: 'execute', link: remote, tree: frame.session.tree,
    round: frame.target.round, requestId: frame.header.requestId, frame } };
}

// A local host only: a remote execution never hands its CLI's own turn to the engine.
export function declineOnHost(frame: DeclineVendorTurn) {
  return { control: { launchId: frame.tree.launchId, message: { method: 'declineVendorTurn', frame } } };
}

export async function measureChildStop(options: Start, world: WorldAddress, session: HostSession, runtime: RuntimeIdentity,
  round: RoundRef, remote?: PeerRoute) {
  if (!remote && !sameInstance(runtime.execution, options.instance)) return;
  return broker<StopMeasurement | undefined>(options, remote
    ? { peerExecution: { method: 'control', action: 'childStopMeasurement', link: remote, tree: session.tree,
        round, requestId: randomUUID(), session, runtime } }
    : { wakeHost: { world, childStopMeasurement: { session, runtime } } }).catch(() => undefined);
}
