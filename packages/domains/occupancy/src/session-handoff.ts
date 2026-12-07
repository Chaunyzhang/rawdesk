import type { ResumeEvidence } from '@rawdesk/contracts/session-resume';
import { isDeepStrictEqual as equal } from 'node:util';
import type { HandoffStatus, HostSession, LiveResource, RoundRef, RuntimeIdentity, StreamPosition, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { ProcessIdentity } from '@rawdesk/contracts/tree';
import type { BuildRef } from '@rawdesk/contracts/update';
import type { WorkspaceRef } from '@rawdesk/contracts/base';
import { currentRef, handoffInputRef, placementRef, type Occupant } from './attempt.js';
import { dispatchRef, dispatchStatus, occupancyOf } from './close-worker.js';
import type { FirstInput } from './handoff.js';

export type SessionVersion = {
  build: BuildRef;
  driverVersion: string;
  executable: { path: string; digest: string; version: string };
};
export type SessionConnection = {
  session: HostSession;
  vendorSessionId: string;
  generation: number;
  version: SessionVersion;
  runtime: RuntimeIdentity;
  resumeEvidence?: ResumeEvidence;
  bootId: string;
  agent: ProcessIdentity;
};
export type BoundaryIntent = {
  handoffId: string;
  mode: 'idle' | 'upgrade';
  target: VendorRoundRef;
  original: SessionConnection;
  candidate: SessionVersion;
};
export type SessionCut = {
  terminalSourceId: string;
  sourceWatermark: number;
  positions: StreamPosition[];
  pendingMessageIds: string[];
  pendingActionIds: string[];
  workspace: WorkspaceRef;
  settingsVersion: string;
};
export type RestoreClaim = {
  tree: HostSession['tree'];
  destination: 'candidate' | 'previous' | 'carry';
  sessionId: string;
  version: SessionVersion;
};
export type SessionTransfer = BoundaryIntent & {
  phase: 'oldHeld' | 'releasing' | 'released' | 'restoring' | 'pendingRecovery' | 'committed' | 'continued';
  probe?: { compatible: boolean; sourceRef: string };
  blockers: LiveResource[];
  observedPositions?: StreamPosition[];
  reason?: string;
  cut?: SessionCut;
  releaseRef?: string;
  claim?: RestoreClaim;
  failure?: { reason: string; sourceRef: string };
  restored?: SessionConnection;
};
type Reader = Parameters<typeof occupancyOf>[0];
export const sessionHandoffRef = (id: string) => ({ domain: 'occupancy.sessionHandoff', id });
export const sessionBoundaryRef = (role: Occupant['role']) => ({ domain: 'occupancy.sessionBoundary', id: role.roleId });
const releaseRef = (attemptId: string) => ({ domain: 'occupancy.sessionRelease', id: attemptId });

function conflict(): never {
  throw Object.assign(new Error('Session handoff no longer owns this boundary'), { code: 'WRITE_CONFLICT' });
}

export function sessionTransfer(tx: Reader, id: string) {
  return tx.readRow(sessionHandoffRef(id))?.value as SessionTransfer | undefined;
}

// Read-only projection for occupancy.status. The target and session describe
// the original round throughout its handoff, including while its holder is gone.
export function sessionBoundaryStatus(tx: Reader, role: Occupant['role']): HandoffStatus | undefined {
  const id = tx.readRow(placementRef(role))?.value.sessionBoundaryId;
  const record = typeof id === 'string' ? sessionTransfer(tx, id) : undefined;
  if (!record || sessionBoundarySuperseded(tx, record)) return;
  let state: HandoffStatus['state'] = 'active';
  if (record.phase === 'pendingRecovery' || (record.phase === 'restoring' && record.reason)) state = 'pendingRecovery';
  else if (record.releaseRef) state = 'released';
  else if (record.phase === 'releasing' || record.reason || record.blockers.length) state = 'blocked';
  return { state, target: record.target, session: record.original.session, blockers: record.blockers,
    positions: record.cut?.positions ?? record.observedPositions ?? [] };
}

// A later boundary on this role must not obscure the release of a wait's original round.
export function releasedSessionBoundary(tx: Reader, round: RoundRef): string | undefined {
  const id = tx.readRow(releaseRef(round.attemptId))?.value.handoffId;
  const record = typeof id === 'string' ? sessionTransfer(tx, id) : undefined;
  if (record && equal(record.target.round, round)) return record.releaseRef;
}

function change(tx: Reader, ref: ReturnType<typeof currentRef>, value: Record<string, unknown>) {
  const version = tx.readRow(ref)?.version ?? 0;
  return { ref, expectedVersion: version, next: { version: version + 1, value } };
}

export function matchesVersion(connection: SessionConnection, version: SessionVersion) {
  const { runtime } = connection;
  return equal(connection.version, version) && runtime.actualHostBuild === version.build.buildId &&
    runtime.actualDriverVersion === version.driverVersion && runtime.actualExecutableVersion === version.executable.version;
}

function checkSeat(tx: Reader, intent: BoundaryIntent) {
  const { round, vendorSessionId, vendorConnectionGeneration } = intent.target;
  const { current, attempt } = occupancyOf(tx, round.role);
  const { original } = intent;
  if (!current || !equal(current.role, round.role) || current.sessionId !== round.sessionId ||
      current.occupancyGeneration !== round.occupancyGeneration || !equal(attempt?.binding.round, round) ||
      current.accountRef !== original.runtime.accountRef || current.accountConfigVersion !== original.runtime.accountConfigVersion ||
      !equal(current.execution, original.runtime.execution) || original.generation !== vendorConnectionGeneration ||
      original.vendorSessionId !== vendorSessionId) return conflict();
  return current;
}

export function sessionBoundarySuperseded(tx: Reader, record: SessionTransfer) {
  if (!['oldHeld', 'released', 'pendingRecovery'].includes(record.phase)) return false;
  const role = record.target.round.role;
  const current = tx.readRow(currentRef(role))?.value;
  return tx.readRow(placementRef(role))?.value.sessionBoundaryId === record.handoffId &&
    current?.occupancyGeneration === record.target.round.occupancyGeneration &&
    (current.sessionId !== record.target.round.sessionId || current.accountConfigVersion !== record.original.runtime.accountConfigVersion);
}

// Reserve the next admission using the pause already understood by retained engines.
// Leave the live attempt bound so the old host can still answer its original callbacks.
export function reserveSessionBoundary(tx: Reader, intent: BoundaryIntent) {
  checkSeat(tx, intent);
  const role = intent.target.round.role;
  const previous = tx.readRow(sessionBoundaryRef(role))?.value.handoffId;
  const active = typeof previous === 'string' ? sessionTransfer(tx, previous) : undefined;
  const placement = tx.readRow(placementRef(role))?.value;
  if ((active && (placement?.sessionBoundaryId === active.handoffId ||
      (active.phase === 'committed' && equal(active.target.round, intent.target.round)))) || placement?.state === 'pendingHandoff' ||
      placement?.state === 'closed' || sessionTransfer(tx, intent.handoffId) ||
      !matchesVersion(intent.original, intent.original.version) ||
      (intent.mode === 'idle' && !equal(intent.candidate, intent.original.version))) return conflict();
  const dispatch = dispatchStatus(tx, role);
  const version = dispatch.version + (dispatch.paused ? 0 : 1);
  const record: SessionTransfer = { ...intent, phase: 'oldHeld', blockers: [] };
  return { rows: [change(tx, sessionHandoffRef(intent.handoffId), record),
    change(tx, sessionBoundaryRef(role), { handoffId: intent.handoffId }),
    ...(dispatch.paused ? [] : [change(tx, dispatchRef(role), { role, paused: true, version })]),
    change(tx, placementRef(role), { ...placement, state: 'active', sessionBoundaryId: intent.handoffId,
      dispatchAfterRelease: { paused: dispatch.paused, version } })] };
}

// Each I/O reply is applied to exactly the durable step which issued it. H-3–6
// can supersede a candidate while the original seat is still fully operational.
export function saveSessionTransfer(tx: Reader, previous: SessionTransfer, next: SessionTransfer) {
  const { handoffId, target: { round } } = previous;
  const superseded = next.phase === 'continued' && sessionBoundarySuperseded(tx, previous);
  const current = superseded ? undefined : checkSeat(tx, previous);
  const placement = tx.readRow(placementRef(round.role))?.value;
  if (!equal(sessionTransfer(tx, handoffId), previous) || next.handoffId !== handoffId ||
      placement?.sessionBoundaryId !== handoffId || !equal(tx.readRow(sessionBoundaryRef(round.role))?.value.handoffId, handoffId))
    return conflict();
  const rows = [change(tx, sessionHandoffRef(handoffId), next)];
  if (next.phase === 'released' && next.releaseRef) rows.push(change(tx, releaseRef(round.attemptId), { handoffId }));
  const finished = next.phase === 'continued' || next.phase === 'committed';
  if (finished) {
    const carry = next.phase === 'committed' && next.claim?.destination === 'carry';
    const material = carry ? tx.readRow(handoffInputRef(handoffId))?.value.input as FirstInput | undefined : undefined;
    if (carry && (material?.mode !== 'carry' || material.handoffId !== handoffId)) return conflict();
    const { sessionBoundaryId, dispatchAfterRelease, ...rest } = placement;
    const dispatch = dispatchStatus(tx, round.role);
    const desired = dispatchAfterRelease as { paused: boolean; version: number };
    if (!dispatch.paused || desired.version !== dispatch.version) return conflict();
    if (!desired.paused) rows.push(change(tx, dispatchRef(round.role), { role: round.role, paused: false, version: dispatch.version + 1 }));
    rows.push(change(tx, placementRef(round.role), { ...rest, state: 'active', ...(carry && { handoffId }) }));
    if (next.phase === 'committed') {
      if (!next.restored || !next.claim || !previous.cut || !previous.releaseRef ||
          !matchesVersion(next.restored, next.claim.version) || !equal(next.restored.session.tree, next.claim.tree) ||
          next.restored.generation !== previous.original.generation + 1) return conflict();
      rows.push(change(tx, currentRef(round.role), { ...current, sessionId: next.claim.sessionId,
        driverVersion: next.claim.version.driverVersion }));
    }
  } else {
    // A proven vacant session can be closed or replaced through the ordinary
    // placement commands, even if it receives no new mail for months.
    const transferring = next.phase === 'releasing' || next.phase === 'restoring';
    const state = transferring ? 'pendingHandoff' : 'active';
    if (placement.state !== state) rows.push(change(tx, placementRef(round.role), { ...placement, state }));
  }
  return { rows };
}

// These positions describe the retained history, before the next tree starts
// its own sequence space. Order on the wire does not identify a stream.
export function sameSessionPositions(left: StreamPosition[], right: StreamPosition[]) {
  const ordered = (positions: StreamPosition[]) => positions.map(p => ({
    ...p, gaps: [...p.gaps].sort((a, b) => a.first - b.first),
  })).sort((a, b) => (a.stream + a.consumer).localeCompare(b.stream + b.consumer));
  const valid = (positions: StreamPosition[]) => {
    const streams = new Set<string>();
    return positions.every(p => {
      const key = p.consumer + '/' + p.stream;
      if (streams.has(key) || !Number.isSafeInteger(p.contiguousThrough) || p.contiguousThrough < 0) return false;
      streams.add(key);
      return p.gaps.every((g, i) => Number.isSafeInteger(g.first) && Number.isSafeInteger(g.last) &&
        g.first > (i ? p.gaps[i - 1]!.last : p.contiguousThrough) && g.last >= g.first);
    });
  };
  const a = ordered(left);
  const b = ordered(right);
  return valid(a) && valid(b) && equal(a, b);
}
