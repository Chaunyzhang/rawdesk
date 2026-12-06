import { isDeepStrictEqual as equal } from 'node:util';
import type { ErrorCode, RequestEnvelope } from '@rawdesk/contracts/base';
import type { OperationTypes as Devices } from '@rawdesk/contracts/devices';
import type * as D from '@rawdesk/contracts/driver';
import type {
  CloseOccupancyResult, ClosePlacementParams, InterruptStatusLookup, OpenedReport,
} from '@rawdesk/contracts/harness';
import type { OperationTypes as AddedOperations } from '@rawdesk/contracts/harness/operations';
import type { OperationTypes as Interventions } from '@rawdesk/contracts/intervention/operations';
import type { OccupancyStatus } from '@rawdesk/contracts/round';
import type { OperationTypes as RoundOperations } from '@rawdesk/contracts/round/operations';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { OperationTypes as WorkOperations } from '@rawdesk/contracts/work/operations';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import type { AuthenticatedCaller, TransactionReader } from './ports.js';
import { sameInstance } from './session-caller.js';

export { checkExecutionFrame, checkOpenRound, executionDigest, openRoundDigest, type LiveExecution } from '@rawdesk/contracts/harness';

export type HarnessOperations = Omit<AddedOperations, 'occupancy.start' | 'occupancy.replace'> & Pick<Devices, 'occupancy.start' | 'occupancy.replace'> & Pick<RoundOperations<'wire'>, 'occupancy.status'>
  & Pick<Interventions, 'occupancy.interrupt'> & {
    'occupancy.close': Omit<WorkOperations['occupancy.close'], 'params' | 'result'> & {
      params: WorkOperations['occupancy.close']['params'] | ClosePlacementParams;
      result: CloseOccupancyResult<'wire'>;
    };
    'occupancy.interruptStatus': Omit<Interventions['occupancy.interruptStatus'], 'params'> & {
      params: InterruptStatusLookup;
    };
  };

export type HarnessRequest<M extends keyof HarnessOperations = keyof HarnessOperations> = {
  [K in M]: RequestEnvelope<K, HarnessOperations[K]['target'], HarnessOperations[K]['params']>
    & (K extends 'occupancy.close' | 'occupancy.bindAccount' | 'occupancy.selectAgent' ? { expectedVersion: number } : unknown);
}[M];

// The receiving connection supplies the principal. Ordinary company operations
// can target another role in the company. Only single-child stop has a supervisor
// control requirement. The host resolves this from the current organization.
export function checkHarnessCaller(
  request: HarnessRequest, caller: AuthenticatedCaller & { session?: SessionToken<'wire'> },
  controlsChild?: (caller: SessionToken<'wire'>, target: D.RoleAddress) => boolean,
): ErrorCode | undefined {
  const { target } = request;
  if (request.method === 'agents.login' && caller.principal !== 'owner') return 'ACCESS_DENIED';
  if (caller.principal === 'owner') {
    if (!sameInstance(caller.source, target)) return 'INSTANCE_MISMATCH';
  } else {
    const token = caller.session;
    if (!token || token.revoked || caller.subjectId !== token.role.roleId || caller.sourceGeneration !== token.occupancyGeneration ||
        !sameInstance(caller.source, token.execution) || !sameInstance(token.role, target) ||
        ('companyId' in target && token.role.companyId !== target.companyId)) return 'ACCESS_DENIED';
    if (request.method === 'occupancy.stopSubagent' && !controlsChild?.(token, request.target)) return 'ACCESS_DENIED';
  }
  if ((request.method === 'occupancy.bindAccount' || request.method === 'occupancy.selectAgent') && request.params.scope.companyId !== request.target.companyId) return 'INVALID_ARGUMENT';
  if (request.method === 'occupancy.stopSubagent' && !equal(request.params.parent.round.role, target)) return 'INVALID_ARGUMENT';
  if ((request.method === 'occupancy.interrupt' || request.method === 'actions.reconcile') && !equal(request.params.round.role, target)) return 'INVALID_ARGUMENT';
}

// Called on a single read snapshot, including a placement which has never
// opened a round. Generation comes from the current seat even after an old
// attempt ends. The legacy status fields are preserved.
export function placementStatus(tx: Pick<TransactionReader, 'readRow'>, status: OccupancyStatus<'wire'>): OccupancyStatus<'wire'> {
  const { current: seat } = occupancyOf(tx, status.role, false);
  if (typeof seat?.sessionId !== 'string') {
    const { occupancyGeneration, ...unoccupied } = status;
    return unoccupied;
  }
  if (!equal(seat.role, status.role) || typeof seat.occupancyGeneration !== 'number' ||
      !Number.isSafeInteger(seat.occupancyGeneration) || seat.occupancyGeneration < 1) throw new Error('Invalid occupancy.current');
  return { ...status, occupancyGeneration: seat.occupancyGeneration };
}

type ChildFeature = keyof D.SubagentCapabilities;
export type CapabilityKey = keyof D.HarnessCapabilities['features'] | `subagent.${ChildFeature}`;

// Resolve the original, independently recorded observations. A version from
// configuration, a self-described "supported" flag or a source ID on its own
// does not establish an observed result for a different tested combination.
export interface HarnessEvidenceReader {
  runtime(sourceRef: string): { runtime: D.RuntimeIdentity; opened?: Pick<D.RoundOpenedV2, 'session' | 'target' | 'openRequestId'> } | undefined;
  capability(sourceRef: string): { runtime: D.RuntimeIdentity; feature: CapabilityKey; state: D.CapabilityEvidence['state'] } | undefined;
}

export function readOpened(report: OpenedReport, evidence: HarnessEvidenceReader) {
  const measured = report.kind === 'driver.roundOpenedV2' ? evidence.runtime(report.sourceRef) : undefined;
  return { report, attemptId: report.target.round.attemptId,
    verifiedRuntime: report.kind === 'driver.roundOpenedV2' && measured?.opened &&
      sameInstance(measured.runtime.execution, report.header.sender) && sameInstance(report.target.round.role, report.header.receiver) &&
      measured.opened.openRequestId === report.openRequestId && equal(measured.opened.session, report.session) &&
      equal(measured.opened.target, report.target) && equal(measured.runtime, report.runtime) ? measured.runtime : undefined };
}

export function readCapability(report: D.HarnessCapabilities, feature: CapabilityKey, evidence: HarnessEvidenceReader): D.CapabilityEvidence['state'] {
  const runtime = report.runtime;
  if (!runtime.actualHostBuild || !runtime.actualDriverVersion || !runtime.actualExecutableVersion ||
      !equal(evidence.runtime(report.runtimeSourceRef)?.runtime, runtime)) return 'unknown';
  const claim = feature.startsWith('subagent.') ? report.subagents[feature.slice('subagent.'.length) as ChildFeature]
    : report.features[feature as keyof typeof report.features];
  if (!claim?.sourceRef || claim.state === 'unknown') return 'unknown';
  const measured = evidence.capability(claim.sourceRef);
  return measured && measured.feature === feature && measured.state === claim.state && equal(measured.runtime, runtime)
    ? measured.state : 'unknown';
}
