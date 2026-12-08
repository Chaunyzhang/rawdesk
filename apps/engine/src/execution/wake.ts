import { currentPlacement } from './peer-placement.js';
import { sameInstance } from '@rawdesk/contracts/devices';
import { groupFields, roleAssignmentRelations } from '@rawdesk/organization/relations';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type ExecutionScope, type Message, type RoleAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { MembershipSnapshot, WakeOccurrence } from '@rawdesk/contracts/collaboration';
import type { Assignment, AssignmentClaim, Worktree } from '@rawdesk/contracts/work';
import type * as D from '@rawdesk/contracts/driver';
import type { ExecutionFrame, SendEvidence } from '@rawdesk/contracts/harness';
import type { HostSession, OpenRoundV2, TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { OccupancyStatus, RoundAttempt, RoundRef } from '@rawdesk/contracts/round';
import type { SourceKey } from '@rawdesk/memory/originals';
import { placementStatus } from '@rawdesk/command-runtime/harness-ports';
import { admitWorkRound, workDirectory, workScope } from '@rawdesk/command-runtime/assignment-commands';
import { submitSettings } from '@rawdesk/occupancy/applied-settings';
import { type RoleInput } from './role-input.js';
import type { PendingOriginal } from './pending-recovery.js';
import type { RowRef, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { BudgetPort } from '@rawdesk/command-runtime/round-ports';
import { dispatchStatus, occupancyOf } from '@rawdesk/occupancy/close-worker';
import { bind } from '@rawdesk/occupancy/attempt';
import { grantRef } from '@rawdesk/privacy/grant';
import { canCarryCredentialGrant, readInstalledPresets, readNodeScopeCapabilities } from '@rawdesk/organization/world-preset';
import { withinWorkspace } from '@rawdesk/conversations/mailbox';
import { requestsWake } from '@rawdesk/conversations/members';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { occurrenceRef } from '@rawdesk/wakeups/occurrences';
import type { EngineAssembly } from '../server.js';
import { operations } from '@rawdesk/contracts/round/operations';
import { getValidator } from '@rawdesk/contracts/round/validate';
import type { WorldSnapshot } from '@rawdesk/sqlite-store/read-worker';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { occurrenceReady, recordTerminalLoops, type SafeBoundary } from './triggers.js';

export type FrozenLetterState = {
  state: 'dispatching' | 'vendorAccepted' | 'consumed' | 'needsReconciliation' | 'nextRound';
  evidenceRef?: string;
};

export type FrozenMailInput = {
  messageId: string;
  body: string;
  conversationId: string;
  recipients: Message['recipients'];
  sender: Message['sender'];
  workspace?: Message['workspace'];
  causeId?: string;
  causeKind?: Message['causeKind'];
};

export type RoundBatch = {
  attemptId?: string;
  round?: RoundRef;
  target?: D.VendorRoundRef;
  promptId?: string;
  vendorRequestId?: string;
  messageIds: [string, ...string[]] | string[];
  letters?: Record<string, FrozenLetterState>;
  inputs?: FrozenMailInput[];
  causeReplyTo?: SourceKey;
  issued?: Pick<ExecutionFrame, 'header' | 'session' | 'parameterDigest'>;
  sendEvidence?: SendEvidence;
  hostReceipt?: SendEvidence;
  vendorReply?: Pick<D.VendorReply, 'outcome' | 'sourceRef'>;
};

export const openInputRef = (attemptId: string) => ({ domain: 'execution.openInput', id: attemptId });
export const batchRef = (promptId: string) => ({ domain: 'execution.mailBatch', id: promptId });

export function put(tx: WriteTransaction, ref: RowRef, value: Record<string, unknown>) {
  const version = tx.readRow(ref)?.version ?? 0;
  tx.apply({ rows: [{ ref, expectedVersion: version, next: { version: version + 1, value } }] });
}

export type MailIntent = {
  round: RoundRef;
  tree: TreeRef;
  execution: OpenRoundV2['header']['receiver'];
  conversationId: string;
  causeId: string;
  commandId: string;
  intentId: string;
  workspace: OpenRoundV2['workspace'];
  messageIds: string[];
  credentials: [string, number][];
  scope?: ExecutionScope;
  roleInput?: RoleInput;
  resume?: { vendorSessionId: string; generation: number; sourceTree?: TreeRef };
  launchProfile?: import('./account-config.js').LaunchProfile;
  occurrence?: WakeOccurrence;
};

export const intentRef = (attemptId: string) => ({ domain: 'execution.mailIntent', id: attemptId });
export const attemptRef = (attemptId: string) => ({ domain: 'occupancy.attempt', id: attemptId });
export const reconnectRef = (id: string) => ({ domain: 'execution.reconnect', id });
export const deliveryRef = (messageId: string, roleId: string) =>
  ({ domain: 'conversations.delivery', id: JSON.stringify([messageId, roleId]) });
export const inputRef = (delivery: RowRef) => ({ domain: 'execution.mailInput', id: delivery.id });

type WaitRelease<S extends HostSession | undefined> = PendingOriginal<'wakeups.finishRound', { target: VendorRoundRef; session: S }>;

export function pendingWaitRelease<S extends HostSession | undefined>(tx: TransactionReader, target: VendorRoundRef, session: S): WaitRelease<S> | undefined {
  const { round } = target, id = round.attemptId;
  const wait = tx.readRow({ domain: 'wakeups.finishRound', id });
  const seat = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
  if (!wait || wait.value.disposition || !isDeepStrictEqual(wait.value.round, round) ||
      seat?.attemptId !== id || seat.sessionId !== round.sessionId || seat.occupancyGeneration !== round.occupancyGeneration ||
      !isDeepStrictEqual(tx.readRow({ domain: 'execution.vendorRound', id })?.value, target) ||
      !isDeepStrictEqual(tx.readRow({ domain: 'execution.hostSession', id })?.value, session)) return;
  return { domain: 'wakeups.finishRound', world: tx.world, originalId: id, generation: round.occupancyGeneration,
    identity: { target, session }, version: wait.version, evidenceRefs: session ? [target.vendorSessionId, session.tree.launchId] : [target.vendorSessionId] };
}

export function currentWaitRelease(tx: TransactionReader, original: WaitRelease<HostSession>) {
  const { target, session } = original.identity;
  return isDeepStrictEqual(pendingWaitRelease(tx, target, session), original);
}

export function lostRoundHost(tx: TransactionReader, attempt: Pick<RoundAttempt, 'state' | 'binding'>) {
  return sameInstance(tx.world, attempt.binding.execution) && attempt.state === 'needsReconciliation' &&
    tx.readRow(reconnectRef(attempt.binding.round.attemptId))?.value.hostLost === true;
}

// A never-sent attempt returns the same occurrence and its original receipt.
export function returnUnsentOccurrence(tx: TransactionReader, intent: MailIntent) {
  if (!intent.occurrence) return;
  const ref = occurrenceRef(intent.occurrence.occurrenceId);
  const row = tx.readRow(ref);
  const current = row?.value as WakeOccurrence | undefined;
  if (!row || current?.round?.attemptId !== intent.round.attemptId) return;
  const { round: _round, inputPosition: _position, ...original } = current;
  return { ref, expectedVersion: row.version, next: { version: row.version + 1, value: { ...original, status: 'pending' } } };
}

// Return just the letters still owned by this send. Preserve the latest mail watermark.
export function requeueUnsentMail(tx: WriteTransaction, intent: MailIntent) {
  const { role, attemptId } = intent.round;
  if (tx.readRow(attemptRef(attemptId))?.value.state === 'released') {
    const change = returnUnsentOccurrence(tx, intent);
    if (change) tx.apply({ rows: [change] });
  }
  let returned = false;
  const open = tx.readRow(openInputRef(attemptId))?.value as RoundBatch | undefined;
  for (const messageId of intent.messageIds) {
    const receiptRef = deliveryRef(messageId, role.roleId);
    const receiptStatus = tx.readRow(receiptRef)?.value.status;
    const frozen = open?.letters?.[messageId]?.state;
    if (receiptStatus === 'consumed' || receiptStatus === 'received' || frozen === 'consumed' || frozen === 'vendorAccepted') continue;
    const ref = inputRef(receiptRef);
    if (tx.readRow(ref)?.value.attemptId !== attemptId) continue;
    put(tx, ref, { attemptId: null });
    const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
    if (mail && !tx.readRow({ domain: 'execution.mailSource', id: messageId })) {
      const membership = tx.readRow(membershipVersionRef(mail.conversationId, mail.memberVersion))?.value as MembershipSnapshot | undefined;
      returned ||= requestsWake(mail, role, membership);
    }
  }
  if (returned) {
    const ref = mailWakeupRef(role);
    const marker = tx.readRow(ref)?.value;
    if (marker && marker.status !== 'pending') put(tx, ref, { ...marker, status: 'pending' });
  }
}

// Use the same SQLite connection as the active world write transaction. Message
// sequence is immutable. A delivery's last-update commit changes on late evidence.
// An assignment's origin copy is visible history. Its offered role has the input obligation.
const assignmentOrigin = `LEFT JOIN current_rows a ON a.domain='assignments.assignment'
  AND a.id=m.value_json ->> '$.causeId' AND a.value_json ->> '$.origin.messageId'=m.id`;

const offeredToMatchesSql = (recipientExpr: string) => `(a.id IS NULL OR (
  a.value_json ->> '$.offeredTo.roleId'=${recipientExpr}.roleId'
  AND a.value_json ->> '$.offeredTo.worldId'=${recipientExpr}.worldId'
  AND a.value_json ->> '$.offeredTo.deviceId'=${recipientExpr}.deviceId'
  AND a.value_json ->> '$.offeredTo.instanceId'=${recipientExpr}.instanceId'
))`;

const mailRows = `FROM current_rows d JOIN current_rows m
  ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
  ${assignmentOrigin}
  WHERE d.domain='conversations.delivery' AND d.value_json ->> '$.recipient.roleId'=?
  AND d.value_json ->> '$.recipient.worldId'=? AND d.value_json ->> '$.recipient.deviceId'=?
  AND d.value_json ->> '$.recipient.instanceId'=?
  AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
  AND ${offeredToMatchesSql("d.value_json ->> '$.recipient")}`;

const cursorRef = (role: RoleAddress) => ({ domain: 'conversations.consumePosition', id: role.roleId });
const mailboxAddress = ({ roleId, worldId, deviceId, instanceId }: RoleAddress) => [roleId, worldId, deviceId, instanceId];

export function advanceMailPosition(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress) {
  const ref = cursorRef(role);
  const previous = Number(tx.readRow(ref)?.value.throughSequence ?? 0);
  const gap = db.prepare(`SELECT min(m.commit_sequence) AS seq FROM current_rows m
    JOIN json_each(m.value_json, '$.recipients') r
    LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
      AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
      AND (d.value_json ->> '$.recipient.roleId', d.value_json ->> '$.recipient.worldId',
           d.value_json ->> '$.recipient.deviceId', d.value_json ->> '$.recipient.instanceId') =
          (r.value ->> '$.roleId', r.value ->> '$.worldId', r.value ->> '$.deviceId', r.value ->> '$.instanceId')
    ${assignmentOrigin}
    WHERE m.domain='conversations.message' AND ${offeredToMatchesSql("r.value ->> '$")}
    AND (r.value ->> '$.roleId', r.value ->> '$.worldId',
      r.value ->> '$.deviceId', r.value ->> '$.instanceId')=(?,?,?,?)
      AND d.value_json ->> '$.status' IS NOT 'consumed'`).get(role.roleId, ...mailboxAddress(role))?.seq ?? null;
  const last = db.prepare(`SELECT max(m.commit_sequence) AS seq ${mailRows}
    AND m.commit_sequence > ? AND (? IS NULL OR m.commit_sequence < ?)`).get(...mailboxAddress(role), previous, gap, gap);
  if (last?.seq != null) put(tx, ref, { throughSequence: Number(last.seq) });
}

export type InFlightMailEntry = {
  mail: Message;
  assignment?: Assignment;
  wakes: boolean;
};

// Locate non-consumed, unoccupied deliveries for this exact recipient RoleAddress in
// immutable send order and batch-load their membership snapshots in one pass.
export function readInFlightMailbox(db: DatabaseSync, role: RoleAddress): InFlightMailEntry[] {
  const rows = db.prepare(`SELECT m.value_json AS mail, d.value_json AS delivery,
      a.value_json AS assignment, mv.value_json AS membership
    FROM current_rows d
    JOIN current_rows m ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
    ${assignmentOrigin}
    LEFT JOIN current_rows ms ON ms.domain='execution.mailSource' AND ms.id=m.id
    LEFT JOIN current_rows mv ON mv.domain='conversations.membershipVersion'
      AND mv.id=json_array(m.value_json ->> '$.conversationId', m.value_json ->> '$.memberVersion')
    WHERE d.domain='conversations.delivery'
      AND d.value_json ->> '$.recipient.roleId'=?
      AND d.value_json ->> '$.recipient.worldId'=?
      AND d.value_json ->> '$.recipient.deviceId'=?
      AND d.value_json ->> '$.recipient.instanceId'=?
      AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
      AND d.value_json ->> '$.status' <> 'consumed'
      AND ms.id IS NULL
      AND ${offeredToMatchesSql("d.value_json ->> '$.recipient")}
      AND NOT EXISTS (SELECT 1 FROM current_rows i WHERE i.domain='execution.mailInput' AND i.id=d.id
        AND i.value_json ->> '$.attemptId' IS NOT NULL)
    ORDER BY m.commit_sequence, m.id`).all(...mailboxAddress(role));
  const entries: InFlightMailEntry[] = [];
  for (const row of rows) {
    const mail = JSON.parse(String(row.mail)) as Message;
    const delivery = JSON.parse(String(row.delivery)) as { messageId: string; memberVersion: number; recipient: RoleAddress; status: string };
    if (delivery.status === 'consumed' || delivery.messageId !== mail.messageId ||
        delivery.memberVersion !== mail.memberVersion || !isDeepStrictEqual(delivery.recipient, role)) continue;
    const assignment = typeof row.assignment === 'string' ? JSON.parse(row.assignment) as Assignment : undefined;
    if (assignment && !isDeepStrictEqual(assignment.offeredTo, role)) continue;
    const membership = typeof row.membership === 'string' ? JSON.parse(row.membership) as MembershipSnapshot : undefined;
    entries.push({ mail, ...(assignment && { assignment }), wakes: requestsWake(mail, role, membership) });
  }
  return entries;
}

export function available(db: DatabaseSync, role: RoleAddress): Message[] {
  return readInFlightMailbox(db, role).map(entry => entry.mail);
}

export function hasPendingWake(db: DatabaseSync, role: RoleAddress): boolean {
  return readInFlightMailbox(db, role).some(entry => entry.wakes);
}

// Unconfirmed input stays bound to its original attempt for reconciliation.
export function refreshWake(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress) {
  recordTerminalLoops(db, tx, role);
  const ref = mailWakeupRef(role);
  const marker = tx.readRow(ref);
  if (!marker) return false;
  const pending = hasPendingWake(db, role);
  const status = pending ? 'pending' : 'idle';
  if (marker.value.status !== status) put(tx, ref, { ...marker.value, status });
  return pending;
}

export type MailSelection = {
  first: Message;
  selection: {
    scope: ExecutionScope;
    workspace: WorkspaceRef;
    groupId?: string;
    relationId?: string;
  };
  readWatermark: number;
  candidates: InFlightMailEntry[];
};

export type WakeRequest = {
  round: RoundRef;
  tree: TreeRef;
  workspace: WorkspaceRef;
  estimate: Parameters<typeof admitWorkRound>[3];
  credentialRefs: readonly string[];
  credentialScope?: ExecutionScope;
  roleInput?: RoleInput;
  mailSelection?: MailSelection;
  resume?: { vendorSessionId: string; generation: number; sourceTree?: TreeRef };
  launchProfile?: import('./account-config.js').LaunchProfile;
  occurrence?: {
    id: string;
    nowMs: number;
    generation?: string;
    boundary: SafeBoundary;
  };
};

function mailAssignment(tx: TransactionReader, mail: Message) {
  if (mail.causeKind === 'assignment' && mail.causeId)
    return tx.readRow({ domain: 'assignments.assignment', id: mail.causeId })?.value as Assignment | undefined;
}

// Only an addressed dispatch or return for rework carries the assignment's checkout.
// Older delivery and approval letters also stored a directory, but it belonged to their source.
export function dispatchWorkspace(tx: TransactionReader, role: RoleAddress, mail: Message, db?: DatabaseSync, preloadedAssignment?: Assignment): WorkspaceRef | undefined {
  if (mail.causeKind === 'action') return;
  if (mail.causeKind !== 'assignment') {
    readExecutionScope(tx.world.worldId, mail);
    return mail.workspace;
  }
  const assignment = preloadedAssignment ?? mailAssignment(tx, mail);
  if (!assignment) return;
  if (assignment.origin.messageId === mail.messageId) {
    return isDeepStrictEqual(assignment.offeredTo, role) ? assignment.workspace : undefined;
  }
  if (!mail.workspace || !mail.recipients.some(recipient => isDeepStrictEqual(role, recipient))) return;
  const claim = tx.readRow({ domain: 'assignments.claim', id: assignment.assignmentId })?.value as AssignmentClaim | undefined;
  // With only the row reader, the direction distinguishes a return to a different
  // claimant. The wake and intervention paths can verify the exact originating command even for self-assignments.
  if (!db) {
    const state = tx.readRow({ domain: 'assignments.state', id: assignment.assignmentId })?.value;
    return isDeepStrictEqual(state?.assignee ?? claim?.claimant.role, role) && !isDeepStrictEqual(assignment.origin.role, role)
      ? assignment.workspace : undefined;
  }
  const rework = db.prepare(`SELECT 1 FROM command_receipts WHERE commit_sequence=? AND command_id=?
    AND request_json ->> '$.method'='assignments.returnForRework' AND request_json ->> '$.params.assignmentId'=?
    AND request_json ->> '$.params.messageId'=?`).get(mail.commitSequence, mail.commandId, assignment.assignmentId, mail.messageId);
  return rework ? assignment.workspace : undefined;
}

export function mailScope(tx: TransactionReader, _role: RoleAddress, mail: Message, preloadedAssignment?: Assignment): ExecutionScope {
  const source = preloadedAssignment ?? mailAssignment(tx, mail) ?? mail;
  return readExecutionScope(tx.world.worldId, source);
}

function seatWorkspace(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, scope: ExecutionScope): WorkspaceRef {
  if (tx.readRow({ domain: 'organization.worker', id: role.roleId })) {
    const roleAddr = mailboxAddress(role);
    const scopeId = scope.scope === 'node' ? scope.scopeId : null;
    const last = db.prepare(`SELECT workspace FROM (
      SELECT a.value_json -> '$.workspace' AS workspace, a.rowid AS ord,
        coalesce(i.commit_sequence, (
          SELECT max(mi.commit_sequence) FROM current_rows mi
          JOIN current_rows att ON att.domain='occupancy.attempt' AND att.id=mi.id
          JOIN json_each(mi.value_json, '$.messageIds') msg
          WHERE mi.domain='execution.mailIntent' AND att.value_json ->> '$.state' <> 'released'
            AND msg.value=a.value_json ->> '$.origin.messageId'
            AND mi.value_json ->> '$.round.role.roleId'=? AND mi.value_json ->> '$.round.role.worldId'=?
            AND mi.value_json ->> '$.round.role.deviceId'=? AND mi.value_json ->> '$.round.role.instanceId'=?
        ), (
          SELECT max(mb.commit_sequence) FROM current_rows mb
          JOIN json_each(mb.value_json, '$.messageIds') msg
          WHERE mb.domain='execution.mailBatch' AND coalesce(mb.value_json ->> '$.sendEvidence.state','') <> 'notSent'
            AND msg.value=a.value_json ->> '$.origin.messageId'
            AND mb.value_json ->> '$.target.round.role.roleId'=? AND mb.value_json ->> '$.target.round.role.worldId'=?
            AND mb.value_json ->> '$.target.round.role.deviceId'=? AND mb.value_json ->> '$.target.round.role.instanceId'=?
        )) AS dispatched_seq
      FROM current_rows a
      LEFT JOIN current_rows i ON i.domain='execution.mailInput' AND i.id=json_array(a.value_json ->> '$.origin.messageId', ?)
        AND i.value_json ->> '$.attemptId' IS NOT NULL
      WHERE a.domain='assignments.assignment'
        AND a.value_json ->> '$.offeredTo.roleId'=? AND a.value_json ->> '$.offeredTo.worldId'=?
        AND a.value_json ->> '$.offeredTo.deviceId'=? AND a.value_json ->> '$.offeredTo.instanceId'=?
        AND a.value_json ->> '$.scope' = ? AND a.value_json ->> '$.scopeId' IS ?
    ) WHERE dispatched_seq IS NOT NULL ORDER BY dispatched_seq DESC, ord DESC LIMIT 1`).get(
      ...roleAddr, ...roleAddr, role.roleId, ...roleAddr, scope.scope, scopeId);
    if (last) return JSON.parse(String(last.workspace));
  }
  const directory = workDirectory(tx, scope, role);
  if (scope.scope === 'world') return directory.workspace;
  const trees = db.prepare(`SELECT value_json FROM current_rows WHERE domain='workspaces.worktree'
    AND value_json ->> '$.worker.roleId'=? AND value_json ->> '$.state'='active' ORDER BY commit_sequence DESC, id`).iterate(role.roleId);
  for (const row of trees) {
    const tree: Worktree = JSON.parse(String(row.value_json));
    if (!isDeepStrictEqual(tree.worker, role)) continue;
    if (tree.assignmentId) {
      const assignment = tx.readRow({ domain: 'assignments.assignment', id: tree.assignmentId })?.value;
      if (assignment?.scope !== 'node' || assignment?.scopeId !== scope.scopeId) continue;
    }
    if (directory.roots.some(root => withinWorkspace(root, tree.repository.workspace) || withinWorkspace(root, tree.checkout.workspace)))
      return tree.checkout.workspace;
  }
  return directory.workspace;
}

function placedMailWorkspace(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, mail: Message,
  preloadedPlaced?: ReturnType<typeof currentPlacement>, preloadedAssignment?: Assignment) {
  const placed = preloadedPlaced === undefined ? currentPlacement(tx, role) : preloadedPlaced;
  const selected = dispatchWorkspace(tx, role, mail, db, preloadedAssignment);
  if (!placed || selected?.ownerDeviceId === placed.execution.deviceId) return selected;
  return placed.workspace;
}

export function nextMail(db: DatabaseSync, tx: TransactionReader, role: RoleAddress): MailSelection | undefined {
  if (tx.readRow(mailWakeupRef(role))?.value.status !== 'pending') return;
  const readWatermark = watermark(db);
  const candidates = readInFlightMailbox(db, role);
  const firstEntry = candidates.find(entry => entry.wakes);
  if (!firstEntry) return;
  const { mail: first, assignment } = firstEntry;
  const scope = mailScope(tx, role, first, assignment);
  const placed = currentPlacement(tx, role);
  const workspace = placedMailWorkspace(db, tx, role, first, placed, assignment) ?? seatWorkspace(db, tx, role, scope);
  const selection = first.groupId || first.relationId ? roleAssignmentRelations(tx, role, scope, first, 'mail') : {};
  return { first, selection: { scope, workspace, ...groupFields(selection) }, readWatermark, candidates };
}

export function matchesMailGroup(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope, mail: Message, frozen?: RoleInput) {
  if (!mail.groupId && !mail.relationId) return !frozen?.groupId && !frozen?.relationId;
  const selected = roleAssignmentRelations(tx, role, scope, mail, 'mail');
  if (selected.unresolved) return false;
  return isDeepStrictEqual(groupFields(selected), groupFields(frozen ?? {}));
}

export function nextMailSelection(db: DatabaseSync, tx: TransactionReader, role: RoleAddress) {
  return nextMail(db, tx, role)?.selection;
}

export function roleWorkspace(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, scope: ExecutionScope): WorkspaceRef {
  return nextMailSelection(db, tx, role)?.workspace ?? currentPlacement(tx, role)?.workspace ?? seatWorkspace(db, tx, role, scope);
}

export function occurrenceSelection(db: DatabaseSync, tx: TransactionReader, role: RoleAddress,
  request: NonNullable<WakeRequest['occurrence']>) {
  return pendingOccurrenceSelection(db, tx, role, request);
}

export function pendingOccurrenceSelection(db: DatabaseSync, tx: TransactionReader, role: RoleAddress,
  request: Pick<NonNullable<WakeRequest['occurrence']>, 'id' | 'nowMs' | 'boundary'>) {
  const occurrence = tx.readRow(occurrenceRef(request.id))?.value as WakeOccurrence | undefined;
  if (!occurrence || occurrence.round || occurrence.dueAtMs > request.nowMs || !isDeepStrictEqual(occurrence.role, role) ||
      !occurrenceReady(db, tx, occurrence, request.boundary)) return;
  const scope = workScope(tx, occurrence.scope);
  const placed = currentPlacement(tx, role);
  const explicit = occurrence.workspace;
  const selected = placed && explicit?.ownerDeviceId !== placed.execution.deviceId ? placed.workspace : explicit;
  const workspace = occurrence.kind === 'source' && (!placed || sameInstance(placed.execution, tx.world))
    ? workDirectory(tx, scope, role, selected).workspace : selected ?? seatWorkspace(db, tx, role, scope);
  const origin = occurrence.waitId
    ? tx.readRow({ domain: 'wakeups.waitOrigin', id: occurrence.waitId })?.value
    : occurrence.terminalAttemptId ? tx.readRow(intentRef(occurrence.terminalAttemptId))?.value : undefined;
  const conversationId = typeof origin?.conversationId === 'string' ? origin.conversationId : 'owner/' + role.roleId;
  return { occurrence, workspace, scope, conversationId };
}

function currentMailWake(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress, preselected?: MailSelection) {
  if (!preselected || preselected.readWatermark !== watermark(db) ||
      tx.readRow(mailWakeupRef(role))?.value.status !== 'pending') return nextMail(db, tx, role);
  const firstId = preselected.first.messageId;
  const delivery = tx.readRow(deliveryRef(firstId, role.roleId))?.value as { status?: string } | undefined;
  const binding = tx.readRow(inputRef(deliveryRef(firstId, role.roleId)))?.value;
  if (!delivery || delivery.status === 'consumed' || binding?.attemptId != null) return nextMail(db, tx, role);
  return preselected;
}

export function prepareMailWake(db: DatabaseSync, tx: WriteTransaction, budget: BudgetPort, request: WakeRequest) {
  const { round, tree, estimate } = request;
  const binding = bind(tx, round);
  const { execution } = binding;
  const original = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  if (original) {
    if (!isDeepStrictEqual(original.round, round) || !isDeepStrictEqual(original.tree, tree) ||
        original.intentId !== estimate.intentId)
      throw new Error('Wake intent mismatch');
    if (original.occurrence && request.occurrence?.id !== original.occurrence.occurrenceId) return;
    const attempt = tx.readRow(attemptRef(round.attemptId))?.value;
    return attempt?.state === 'starting' && attempt.inputState === 'intentRecorded' ? original : undefined;
  }
  const marker = tx.readRow(mailWakeupRef(round.role));
  const trigger = request.occurrence && occurrenceSelection(db, tx, round.role, request.occurrence);
  const mailWake = request.occurrence ? undefined : currentMailWake(db, tx, round.role, request.mailSelection);
  const selected = trigger ?? mailWake?.selection;
  if (!selected) return;
  const { scope, workspace } = selected;
  const { roleInput } = request;
  if (roleInput && (!isDeepStrictEqual(roleInput.scope, scope) || !isDeepStrictEqual(roleInput.workspace, workspace))) {
    throw new Error('Configured role input differs from the selected wake');
  }
  const currentRef = { domain: 'occupancy.current', id: round.role.roleId };
  const current = tx.readRow(currentRef)!;
  const previousId = current.value.attemptId;
  const active = typeof previousId === 'string' ? tx.readRow(attemptRef(previousId))?.value as RoundAttempt : undefined;
  // A lost host cannot receive fresh mail. Its original inputs remain claimed.
  if (active && !active.terminalSourceId && active.state !== 'released' && active.state !== 'terminated' &&
      !lostRoundHost(tx, active)) return;
  if (active && active.state !== 'released' && trigger && !request.occurrence!.boundary(active.binding.round)) return;
  if (workspace.ownerDeviceId !== execution.deviceId) throw new Error('Workspace differs from the execution device');
  const versions = new Map<string, number>();
  let grantVersion = 0;
  const installed = readInstalledPresets(tx);
  const canCarryCredentials = installed.length > 0
    ? (scope.scope === 'world' ? canCarryCredentialGrant(installed, { kind: 'world' }) : readNodeScopeCapabilities(tx, scope.scopeId)?.canCarryCredential ?? false)
    : scope.scope === 'node';
  const credentialOwner = request.credentialScope ?? readExecutionScope(tx.world.worldId, binding);
  for (const credentialRef of new Set(canCarryCredentials && isDeepStrictEqual(scope, credentialOwner) ? request.credentialRefs : [])) {
    const grant = tx.readRow(grantRef({ ...scope, execution, credentialRef }));
    versions.set(credentialRef, grant?.version ?? 0);
    // The wire binding has one target. Injection also receives every frozen row version.
    if (!grantVersion && grant?.value.granted === true) grantVersion = grant.version;
  }
  // Occupancy.start includes the binding update in its admitted changes. A denied
  // reservation can still publish budget notices without changing the holder row.
  const { scope: _oldScope, worldId: _oldWorld, scopeId: _oldScopeId, ...holder } = current.value;
  const value = { ...holder, ...scope, grantVersion, ...(roleInput && {
    relationVersion: roleInput.relationVersion, settingsVersion: roleInput.settingsVersion }) };
  const admission: TransactionReader = {
    world: tx.world, commitSequence: tx.commitSequence, findReceipt: key => tx.findReceipt(key),
    readRow: ref => ref.domain === currentRef.domain && ref.id === currentRef.id
      ? { version: current.version, value } : tx.readRow(ref),
  };
  const decision = admitWorkRound(admission, budget, round, estimate);
  if ('paused' in decision) return;
  tx.apply(decision.changes);
  if (!decision.admitted) return;
  let defaultWorkspace: WorkspaceRef | undefined;
  const placed = currentPlacement(tx, round.role);
  const pool = mailWake?.candidates ?? readInFlightMailbox(db, round.role);
  const selectedEntries = pool.filter(({ mail: message, assignment }) => {
    if (!isDeepStrictEqual(mailScope(tx, round.role, message, assignment), scope)) return false;
    // A historical selector can be archived. Its own wake uses only current non-group duties.
    if (roleInput && message.messageId !== mailWake?.first.messageId && !matchesMailGroup(tx, round.role, scope, message, roleInput)) return false;
    const picked = placedMailWorkspace(db, tx, round.role, message, placed, assignment) ?? (defaultWorkspace ??= seatWorkspace(db, tx, round.role, scope));
    return isDeepStrictEqual(picked, workspace);
  });
  const mail = selectedEntries.map(entry => entry.mail);
  if (roleInput) tx.apply(submitSettings(tx, round, roleInput));
  const origin = trigger ? { causeId: trigger.occurrence.occurrenceId, commandId: trigger.occurrence.receipt.commandId,
    conversationId: trigger.conversationId, occurrence: trigger.occurrence } : {
    causeId: mailWake!.first.messageId, commandId: mailWake!.first.commandId, conversationId: mailWake!.first.conversationId,
  };
  const intent: MailIntent = { round, tree, ...(request.resume && { resume: request.resume }), execution, workspace, scope, ...(roleInput && { roleInput }), ...(request.launchProfile && { launchProfile: request.launchProfile }), ...origin,
    credentials: [...versions], intentId: estimate.intentId, messageIds: mail.map(message => message.messageId) };
  put(tx, intentRef(round.attemptId), intent);
  const kind = trigger ? 'execution.openOccurrence' : 'execution.openRound';
  tx.apply({ outbox: [{ actionId: JSON.stringify([kind, round.attemptId]), kind,
    commandId: origin.commandId, payload: { attemptId: round.attemptId, launchId: tree.launchId } }] });
  if (trigger) put(tx, occurrenceRef(trigger.occurrence.occurrenceId), { ...trigger.occurrence, round, inputPosition: 0 });
  for (const message of mail) {
    put(tx, inputRef(deliveryRef(message.messageId, round.role.roleId)), { attemptId: round.attemptId });
  }
  if (marker && selectedEntries.some(entry => entry.wakes))
    put(tx, mailWakeupRef(round.role), { ...marker.value, status: 'inRound' });
  return intent;
}

export function occupancyStatus(snapshot: WorldSnapshot, role: RoleAddress): OccupancyStatus {
  const reader = { readRow: (ref: RowRef) => snapshot.rows.find(item => item.ref.domain === ref.domain && item.ref.id === ref.id)?.row };
  const { current } = occupancyOf(reader, role, false);
  const attempt = typeof current?.attemptId === 'string'
    ? reader.readRow(attemptRef(current.attemptId))?.value as RoundAttempt | undefined : undefined;
  const { paused } = dispatchStatus(reader, role);
  return placementStatus(reader, { commitSequence: snapshot.watermark, role, paused, ...(attempt && { attempt }) });
}

export const occupancyAssembly: EngineAssembly = {
  groups: [{ operations: { 'occupancy.status': operations['occupancy.status'] }, validate: getValidator() }],
  readers: { async *'occupancy.status'(request, context) {
    const role = request.target as RoleAddress;
    const snapshot = await context.world(role.worldId).read({ domains: ['occupancy.current', 'occupancy.attempt', 'occupancy.dispatch'] });
    yield occupancyStatus(snapshot, role);
  } },
};
