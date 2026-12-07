import { checkOpenRound, checkExecutionFrame, openRoundDigest, executionDigest,
  type AuthenticatedRoundLink, type LiveExecution, type OpenRoundV2 } from '@rawdesk/contracts/harness';
import type { ExecutionFrame, ManagedTransport, SessionSemantics, TrustedExecutionPort,
  CloseOccupancyResult, InterruptStatusLookup } from '@rawdesk/contracts/harness';
import type { RoundOpenedV2, State } from '@rawdesk/contracts/driver';
import type { Kind, Worker } from '@rawdesk/contracts/work';
import type { HarnessRequest, HarnessOperations } from '@rawdesk/command-runtime/harness-ports';

export function verifyOpen(link: AuthenticatedRoundLink, open: OpenRoundV2, expected: Parameters<typeof checkOpenRound>[2]) {
  return checkOpenRound(link, { ...open, parameterDigest: openRoundDigest(open) }, expected);
}

export function verifyInterrupt(link: AuthenticatedRoundLink, frame: ExecutionFrame & { intent: { kind: 'interrupt' } }, live: LiveExecution) {
  return checkExecutionFrame(link, { ...frame, parameterDigest: executionDigest(frame) }, live);
}

export function interrupt(host: SessionSemantics, frame: ExecutionFrame & { intent: { kind: 'interrupt' } }) {
  return host.interrupt(frame);
}

export function observe(transport: ManagedTransport, sequence: number) {
  return transport.observe(sequence);
}

export function execute(port: TrustedExecutionPort, frame: ExecutionFrame) {
  return port.execute(frame);
}

export function lookup(report: RoundOpenedV2): HarnessRequest<'occupancy.interruptStatus'> {
  return { protocolMajor: 1, commandId: 'query', method: 'occupancy.interruptStatus',
    target: report.target.round.role, params: { attemptId: report.target.round.attemptId } };
}

export function generation(status: HarnessOperations['occupancy.status']['result']) {
  return status.occupancyGeneration;
}

export function legacy(state: State, kind: Kind): [State, Kind] {
  return [state, kind];
}

export function closeResult(worker: Worker, query: InterruptStatusLookup): [CloseOccupancyResult, InterruptStatusLookup] {
  // @ts-expect-error A role address alone is neither a worker nor a placement receipt.
  const incomplete: CloseOccupancyResult = { role: worker.role };
  // @ts-expect-error These two closed result shapes cannot be merged.
  const ambiguous: CloseOccupancyResult = { ...worker, state: 'closed', occupancyGeneration: 2 };
  // @ts-expect-error Exactly one selector is required.
  const empty: InterruptStatusLookup = {};
  // @ts-expect-error One lookup cannot select two different records.
  const mixed: InterruptStatusLookup = { attemptId: 'a', commandId: 'c' };
  return [worker, query];
}
