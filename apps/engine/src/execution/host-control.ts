import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import { sameInstance } from '@rawdesk/contracts/devices';
import type { HostSession, RoundRef, RuntimeIdentity } from '@rawdesk/contracts/driver';
import type { ExecutionFrame } from '@rawdesk/contracts/harness';
import { readCompanyTrust, requireCompanyPeer } from '@rawdesk/privacy/device-trust';
import { broker, BrokerNotConnected } from './broker.js';
import { launchRef, type Launch, type PeerRoute } from './peer-placement.js';
import type { Start } from '../runtime/writer-config.js';
import type { StopMeasurement } from './subagent-reports.js';

type Reader = Pick<TransactionReader, 'company' | 'readRow'>;

// Reconstruct only the authenticated route. This also works for a child whose
// parent is no longer in the live round map, and for pre-upgrade host records.
export function controlRoute(tx: Reader, round: RoundRef, tree: HostSession['tree']) {
  const launch = tx.readRow(launchRef(round.attemptId))?.value as Launch | undefined;
  if (!launch) return;
  const host = tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.value;
  const link = host?.link as AuthenticatedRoundLink | undefined;
  const { execution, accountRef } = launch.permit.binding;
  const trust = readCompanyTrust(tx, execution);
  if (!link || !trust?.paired || trust.peer.mode !== 'executor' || !isDeepStrictEqual(host?.tree, tree) ||
      !isDeepStrictEqual(launch.tree, tree) || !isDeepStrictEqual(launch.permit.binding.round, round) ||
      !sameInstance(link.local, tx.company) || !sameInstance(link.peer, execution)) throw new BrokerNotConnected('Original host is offline');
  const subject = { peer: trust.peer, connectionGeneration: link.connectionGeneration };
  const route: PeerRoute = { company: tx.company, execution, accountRef, subject, engineLaunchId: link.engineLaunchId,
    trustVersion: trust.version, connectionGeneration: link.connectionGeneration };
  try { requireCompanyPeer(tx, subject, tx.company, route); }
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

export async function measureChildStop(options: Start, company: CompanyAddress, session: HostSession, runtime: RuntimeIdentity,
  round: RoundRef, remote?: PeerRoute) {
  if (!remote && !sameInstance(runtime.execution, options.instance)) return;
  return broker<StopMeasurement | undefined>(options, remote
    ? { peerExecution: { method: 'control', action: 'childStopMeasurement', link: remote, tree: session.tree,
        round, requestId: randomUUID(), session, runtime } }
    : { wakeHost: { company, childStopMeasurement: { session, runtime } } }).catch(() => undefined);
}
