import { randomUUID } from 'node:crypto';
import { orderedUuid } from '@rawdesk/command-runtime/round-ports';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { ExecutionScope, RoleAddress } from '@rawdesk/contracts/base';
import type { HostSession, RoundRef, TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { DeclineVendorTurn, VendorTurnReport } from '@rawdesk/contracts/harness';
import type { VendorTurnCause } from '@rawdesk/contracts/original';
import type { RoundAttempt, RoundPermit } from '@rawdesk/contracts/round';
import { currentRef, placementRef, releaseUnsentAttempt, type Occupant } from '@rawdesk/occupancy/attempt';
import { seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { releaseUnsentPermit } from '@rawdesk/budget/reserve';
import { scopeCarriesCredentials } from '@rawdesk/organization/world';
import { windowsForIds } from './account-config.js';
import { accountProfileSnapshotRef, readOriginalAccountSnapshot } from './account-recovery.js';
import { InvalidDriverReport } from './ingest.js';
import type { IdleRound } from './round-preparation.js';
import { budgetFor } from './round-config.js';
import { attemptRef, intentRef, put, type MailIntent, type prepareMailWake, type WakeRequest } from './wake.js';

export type DeclineReason = DeclineVendorTurn['reason'];

// One turn the CLI started on its own after its round ended, as the host announced it on that round.
export type VendorTurnRow = {
  vendorTurnId: string;
  parentRound: RoundRef;
  tree: TreeRef;
  hostSession: HostSession;
  cause: VendorTurnReport['cause'];
  sourceRef: string;
  state: 'pending' | 'adopted' | 'joined' | 'declined' | 'ended';
  // An adoption whose open was released is tried once more.
  retried: boolean;
  adoptedAttemptId?: string;
  joinedRound?: RoundRef;
  decline?: { reason: DeclineReason; delivered: boolean };
};

export const vendorTurnRef = (vendorTurnId: string) => ({ domain: 'execution.vendorTurn', id: vendorTurnId });
// The cause a round shows: the turn it was opened for, or the turn the host ran on it.
export const roundVendorTurnRef = (attemptId: string) => ({ domain: 'execution.roundVendorTurn', id: attemptId });

function recordRoundCause(tx: WriteTransaction, round: RoundRef, row: VendorTurnRow, disposition: VendorTurnCause['disposition']) {
  const cause: VendorTurnCause & { round: RoundRef } = { round, parentRound: row.parentRound, vendorTurnId: row.vendorTurnId,
    taskIds: row.cause.taskIds, disposition };
  const ref = roundVendorTurnRef(round.attemptId);
  if (!isDeepStrictEqual(tx.readRow(ref)?.value, cause)) put(tx, ref, cause);
}

// T1. The caller has verified the report natively against its ended round: intent, send, consumed permit,
// vendor round and host session. Whether that round's seat, tree or occupant still serves is decided later.
export function recordVendorTurn(tx: WriteTransaction, intent: MailIntent, report: VendorTurnReport) {
  const ref = vendorTurnRef(report.vendorTurnId);
  const row = tx.readRow(ref)?.value as VendorTurnRow | undefined;
  if (row && (!isDeepStrictEqual(row.parentRound, intent.round) || !isDeepStrictEqual(row.tree, intent.tree)))
    throw new InvalidDriverReport('Vendor turn belongs to another round');
  const base: VendorTurnRow = row ?? { vendorTurnId: report.vendorTurnId, parentRound: intent.round, tree: intent.tree,
    hostSession: report.session, cause: report.cause, sourceRef: report.sourceRef, state: 'pending', retried: false };
  if (report.event === 'started') {
    if (!row) put(tx, ref, base);
    // A host that reattached announces its held turn again. A decline it did not apply goes out again.
    else if (row.state === 'declined' && row.decline?.delivered) put(tx, ref, { ...row, decline: { ...row.decline, delivered: false } });
    return;
  }
  if (report.event === 'joined') {
    const joined = report.joinedRound;
    const owner = joined && tx.readRow(intentRef(joined.attemptId))?.value as MailIntent | undefined;
    if (!joined || !owner || !isDeepStrictEqual(owner.round, joined) || !isDeepStrictEqual(owner.tree, intent.tree) ||
        joined.sessionId !== intent.round.sessionId || joined.occupancyGeneration !== intent.round.occupancyGeneration)
      throw new InvalidDriverReport('Vendor turn joined another session');
    if (row?.state === 'joined' && !isDeepStrictEqual(row.joinedRound, joined)) throw new InvalidDriverReport('Vendor turn joined twice');
    const next: VendorTurnRow = { ...base, state: 'joined', joinedRound: joined };
    if (!isDeepStrictEqual(row, next)) put(tx, ref, next);
    recordRoundCause(tx, joined, next, 'joined');
    return;
  }
  // The vendor exited before any round took the turn. Its speech is on the ended round.
  if (!row) put(tx, ref, { ...base, state: 'ended' });
  else if (row.state === 'pending' || (row.state === 'adopted' && released(tx, row))) put(tx, ref, { ...row, state: 'ended' });
}

function released(tx: TransactionReader, row: VendorTurnRow) {
  const attempt = row.adoptedAttemptId ? tx.readRow(attemptRef(row.adoptedAttemptId))?.value as RoundAttempt | undefined : undefined;
  return attempt?.state === 'released';
}

const live = (attempt: RoundAttempt | undefined) => !!attempt && !attempt.terminalSourceId &&
  attempt.state !== 'released' && attempt.state !== 'terminated';

export type VendorTurnDecision =
  | { kind: 'adopt'; role: RoleAddress; retry: boolean }
  | { kind: 'wait'; role: RoleAddress }
  | { kind: 'decline'; role: RoleAddress; reason: DeclineReason }
  | { kind: 'done' };

// What the engine does with a held turn now. The seat, its occupant and its tree decide it, never the host.
export function decideVendorTurn(tx: TransactionReader, row: VendorTurnRow): VendorTurnDecision {
  const { role, sessionId, occupancyGeneration } = row.parentRound;
  if (row.state === 'declined') return row.decline && !row.decline.delivered ? { kind: 'decline', role, reason: row.decline.reason } : { kind: 'done' };
  if (row.state === 'joined' || row.state === 'ended') return { kind: 'done' };
  if (row.state === 'adopted') {
    if (!released(tx, row)) return { kind: 'done' };
    if (row.retried) return { kind: 'decline', role, reason: 'openFailed' };
  }
  const seat = tx.readRow(currentRef(role))?.value as Occupant | undefined;
  if (!seat || seat.sessionId !== sessionId || seat.occupancyGeneration !== occupancyGeneration) return { kind: 'decline', role, reason: 'roleChanged' };
  if (tx.readRow(placementRef(role))?.value.state === 'pendingHandoff') return { kind: 'decline', role, reason: 'handoff' };
  const currentId = typeof seat.attemptId === 'string' ? seat.attemptId : undefined;
  const current = currentId ? tx.readRow(attemptRef(currentId))?.value as RoundAttempt | undefined : undefined;
  const tree = currentId && current?.state !== 'released' ? (tx.readRow(intentRef(currentId))?.value as MailIntent | undefined)?.tree : undefined;
  if (tree && !isDeepStrictEqual(tree, row.tree)) return { kind: 'decline', role, reason: 'treeChanged' };
  // A round on the same tree takes the turn on the host before its own input.
  if (live(current) && currentId !== row.adoptedAttemptId) return { kind: 'wait', role };
  return { kind: 'adopt', role, retry: row.state === 'adopted' };
}

function decline(tx: WriteTransaction, row: VendorTurnRow, reason: DeclineReason) {
  put(tx, vendorTurnRef(row.vendorTurnId), { ...row, state: 'declined', decline: { reason, delivered: false } });
}

// The scheduler's step for one held turn. A decline is recorded here and sent after the commit.
export function settleVendorTurn(tx: WriteTransaction, vendorTurnId: string) {
  const row = tx.readRow(vendorTurnRef(vendorTurnId))?.value as VendorTurnRow | undefined;
  if (!row) return { kind: 'done' } as const;
  const decision = decideVendorTurn(tx, row);
  if (decision.kind === 'decline' && row.state !== 'declined') decline(tx, row, decision.reason);
  return decision;
}

// The turns the scheduler still has to adopt, retry or decline.
export function vendorTurnWork(db: DatabaseSync) {
  return db.prepare(`SELECT t.id FROM current_rows t
    LEFT JOIN current_rows w ON w.domain='occupancy.attempt' AND w.id=t.value_json->>'$.adoptedAttemptId'
    WHERE t.domain='execution.vendorTurn' AND (t.value_json->>'$.state'='pending'
      OR t.value_json->>'$.state'='adopted' AND w.value_json->>'$.state'='released'
      OR t.value_json->>'$.state'='declined' AND t.value_json->>'$.decline.delivered'=0)
    ORDER BY t.commit_sequence, t.id`).all().map(row => String(row.id));
}

export function pendingVendorTurn(db: DatabaseSync, role: RoleAddress) {
  const row = db.prepare(`SELECT t.id FROM current_rows t
    LEFT JOIN current_rows w ON w.domain='occupancy.attempt' AND w.id=t.value_json->>'$.adoptedAttemptId'
    WHERE t.domain='execution.vendorTurn' AND t.value_json->>'$.parentRound.role.roleId'=?
      AND (t.value_json->>'$.state'='pending' OR t.value_json->>'$.state'='adopted' AND w.value_json->>'$.state'='released')
    ORDER BY t.commit_sequence, t.id LIMIT 1`).get(role.roleId);
  return row ? String(row.id) : undefined;
}

// The frame that tells the host to keep the turn's speech on the ended round. It goes on the host's link to this engine.
// It stays undelivered until the host answers it: a host on an older engine's link announces the turn again when it reconnects.
export function takeDecline(tx: TransactionReader, vendorTurnId: string, engineLaunchId: string): DeclineVendorTurn | undefined {
  const row = tx.readRow(vendorTurnRef(vendorTurnId))?.value as VendorTurnRow | undefined;
  if (row?.state !== 'declined' || !row.decline || row.decline.delivered) return;
  const target = tx.readRow({ domain: 'execution.vendorRound', id: row.parentRound.attemptId })?.value as VendorRoundRef | undefined;
  const link = tx.readRow({ domain: 'execution.hostCommands', id: row.tree.launchId })?.value.link as AuthenticatedRoundLink | undefined;
  if (!target || !link || link.engineLaunchId !== engineLaunchId) return;
  return { kind: 'driver.declineVendorTurn', header: { protocolMajor: 1, requestId: randomUUID(), sender: link.local, receiver: link.peer,
    engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration },
  target, tree: row.tree, vendorTurnId, reason: row.decline.reason };
}

// The host answered the decline frame: it applied it, or it no longer holds the turn.
export function confirmDecline(tx: WriteTransaction, frame: DeclineVendorTurn) {
  const ref = vendorTurnRef(frame.vendorTurnId);
  const row = tx.readRow(ref)?.value as VendorTurnRow | undefined;
  if (row?.state !== 'declined' || !row.decline || row.decline.delivered || row.decline.reason !== frame.reason) return;
  put(tx, ref, { ...row, decline: { ...row.decline, delivered: true } });
}

// Whether the adoption of this turn is still between its decision and W's open. Once W opened, ended or was released,
// the role's other work goes on as usual.
export function adoptionOpening(db: DatabaseSync, vendorTurnId: string) {
  const row = db.prepare(`SELECT t.value_json->>'$.state' AS state, w.value_json->>'$.state' AS attempt,
      w.value_json->>'$.terminalSourceId' AS terminal FROM current_rows t
    LEFT JOIN current_rows w ON w.domain='occupancy.attempt' AND w.id=t.value_json->>'$.adoptedAttemptId'
    WHERE t.domain='execution.vendorTurn' AND t.id=?`).get(vendorTurnId);
  return row?.state === 'pending' || (row?.state === 'adopted' && row.attempt === 'starting' && row.terminal === null);
}

// A recorded W that never left, and can no longer be sent: release it and its zero hold, then decline the turn.
// The seat is free for the role's next input at once.
function withdrawUnsent(tx: WriteTransaction, row: VendorTurnRow, unsent: MailIntent, reason: DeclineReason) {
  const attempt = tx.readRow(attemptRef(unsent.round.attemptId))?.value as RoundAttempt | undefined;
  if (!attempt || attempt.state !== 'starting' || attempt.inputState !== 'intentRecorded' || attempt.terminalSourceId) return false;
  const reservation = tx.readRow({ domain: 'budget.reservation', id: unsent.intentId })?.value;
  const permit = reservation?.permit as RoundPermit | undefined;
  if (!permit || reservation?.state !== 'reserved' || tx.readRow({ domain: 'budget.permitUse', id: permit.permitId })) return false;
  const budget = releaseUnsentPermit(tx, permit, { interruptCommandId: row.vendorTurnId + '/withdrawn' });
  tx.apply({ rows: [...budget.rows, ...releaseUnsentAttempt(tx, unsent.round).rows], events: budget.events });
  decline(tx, row, reason);
  return 'declined' as const;
}

type AdoptionDeps = { db: DatabaseSync; idle: Map<string, IdleRound>; prepareWake: typeof prepareMailWake; now?(): number };

// T2. Open round W on the idle tree that runs the turn. A tree no longer idle in this engine cannot be adopted:
// a new tree would start another CLI, which cannot take over the running turn.
// Returns undefined when this role has no turn to adopt, 'declined' when this step declined it, false when it must wait.
export function prepareAdoption({ db, idle, prepareWake, now = Date.now }: AdoptionDeps, tx: WriteTransaction,
  role: RoleAddress, unsent?: MailIntent) {
  const vendorTurnId = unsent ? unsent.vendorTurn?.id : pendingVendorTurn(db, role);
  if (!vendorTurnId) return;
  const ref = vendorTurnRef(vendorTurnId);
  const row = tx.readRow(ref)?.value as VendorTurnRow | undefined;
  if (!row || !isDeepStrictEqual(row.parentRound.role, role)) return false;
  if (unsent) {
    // A recorded intent that never left: send it as it was recorded.
    if (row.state !== 'adopted' || row.adoptedAttemptId !== unsent.round.attemptId) return false;
  } else {
    const decision = decideVendorTurn(tx, row);
    if (decision.kind === 'decline' && row.state !== 'declined') {
      decline(tx, row, decision.reason);
      return 'declined' as const;
    }
    if (decision.kind !== 'adopt') return false;
  }
  const seat = tx.readRow(currentRef(role))?.value as Occupant | undefined;
  const reuse = idle.get(role.roleId);
  const parent = readOriginalAccountSnapshot(tx, row.parentRound);
  const profile = parent?.profile;
  if (unsent && (!seat || seat.attemptId !== unsent.round.attemptId || seat.sessionId !== unsent.round.sessionId ||
      seat.occupancyGeneration !== unsent.round.occupancyGeneration)) return withdrawUnsent(tx, row, unsent, 'roleChanged');
  if (!seat || !reuse || !isDeepStrictEqual(reuse.tree, row.tree) || reuse.occupancyGeneration !== seat.occupancyGeneration || !parent || !profile) {
    // After an engine restart no idle tree is known: the recorded W cannot reach the CLI that runs the turn.
    if (unsent) return withdrawUnsent(tx, row, unsent, 'openFailed');
    decline(tx, row, 'openFailed');
    return 'declined' as const;
  }
  const seatScope = seatExecutionScope(tx, role);
  const { workspace } = parent.intent;
  const canCarryCredentials = scopeCarriesCredentials(tx, seatScope);
  const credentials = canCarryCredentials ? profile.credentials?.[seatScope.scope === 'world' ? 'world' : seatScope.scopeId] ?? {} : {};
  const round = unsent?.round ?? { role, attemptId: orderedUuid(), roundId: orderedUuid(), sessionId: seat.sessionId,
    occupancyGeneration: seat.occupancyGeneration };
  const request: WakeRequest = {
    round, tree: row.tree, workspace, ...(parent.intent.launchProfile && { launchProfile: parent.intent.launchProfile }),
    credentialRefs: Object.keys(credentials), credentialScope: seatScope, vendorTurn: { id: vendorTurnId, parentRound: row.parentRound,
      commandId: parent.intent.commandId },
    estimate: {
      intentId: unsent?.intentId ?? orderedUuid(), currency: profile.currency, estimatedMicros: profile.estimatedMicros,
      ...(profile.estimatedCredits && { estimatedCredits: profile.estimatedCredits }),
      windows: windowsForIds(seat.accountWindowIds, profile.windows),
      basis: { kind: 'estimated', observedAtMs: now(), confidence: 'low', reason: '本机 Agent 的轮前用量预估', sourceRef: profile.estimateSource },
    },
  };
  const budget = budgetFor();
  const intent = prepareWake(db, tx, budget, request);
  if (!intent) {
    // A recorded W that already left is reconciled with its host as any other open.
    if (unsent) return false;
    decline(tx, row, 'openFailed');
    return 'declined' as const;
  }
  if (!unsent) {
    put(tx, ref, { ...row, state: 'adopted', adoptedAttemptId: round.attemptId, retried: row.retried || row.state === 'adopted' });
    recordRoundCause(tx, round, row, 'adopted');
    // The parent's wait for its background work is over: the work's own turn now runs as W.
    const currentId = seat.attemptId;
    const wait = typeof currentId === 'string' ? tx.readRow({ domain: 'wakeups.finishRound', id: currentId })?.value : undefined;
    if (typeof currentId === 'string' && currentId !== round.attemptId && wait && !wait.disposition)
      put(tx, { domain: 'wakeups.finishRound', id: currentId }, { ...wait, disposition: 'retained' });
  }
  const snapshot = accountProfileSnapshotRef(profile);
  if (!tx.readRow(snapshot)) tx.apply({ rows: [{ ref: snapshot, expectedVersion: 0, next: { version: 1,
    value: { contents: canonicalOwnerJSON(profile) } } }] });
  const { reasoningEffort: _profileEffort, permissionMode: _profileMode, ...rest } = profile;
  const config = { ...rest, model: seat.model,
    ...(typeof seat.reasoningEffort === 'string' && { reasoningEffort: seat.reasoningEffort }),
    ...(typeof seat.permissionMode === 'string' && { permissionMode: seat.permissionMode }) };
  return { intent, scope: seatScope, request, credentials, configuration: reuse.configuration, reuse, previous: undefined,
    systemPrompt: reuse.systemPrompt, ...(reuse.skills?.length && { skills: reuse.skills }), mcp: reuse.mcp ?? { servers: [], withheld: [] }, config, budget };
}
