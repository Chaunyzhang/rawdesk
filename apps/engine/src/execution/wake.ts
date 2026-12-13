import { currentPlacement } from './peer-placement.js';
import { sameInstance } from '@rawdesk/contracts/devices';
import { groupFields, roleAssignmentRelations } from '@rawdesk/organization/relations';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type ExecutionScope, type Message, type RoleAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { LoopRegistration, MembershipSnapshot, ScheduleRegistration, SourceRegistration, WaitRegistration, WakeOccurrence } from '@rawdesk/contracts/collaboration';
import type { Assignment, AssignmentClaim, Worktree } from '@rawdesk/contracts/work';
import type { MessageDelivery } from '@rawdesk/contracts/intervention';
import type * as D from '@rawdesk/contracts/driver';
import type { ExecutionFrame, SendEvidence } from '@rawdesk/contracts/harness';
import type { HostSession, MCPConnection, OpenRoundV2, TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { OccupancyStatus, RoundAttempt, RoundRef, SummaryHandoffStatus } from '@rawdesk/contracts/round';
import { placementStatus } from '@rawdesk/command-runtime/harness-ports';
import { admitWorkRound, workDirectory, workScope } from '@rawdesk/command-runtime/assignment-commands';
import { admitRound, admitStartedRound } from '@rawdesk/command-runtime/admit-round';
import { organizationReadPort } from '@rawdesk/command-runtime/organization-commands';
import { readSummary, summaryRef, summaryWriteMs, type SummaryHandoff } from '@rawdesk/occupancy/handoff';
import { submitSettings } from '@rawdesk/occupancy/applied-settings';
import { type RoleInput } from './role-input.js';
import type { PendingOriginal } from './pending-recovery.js';
import type { RowRef, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { BudgetPort } from '@rawdesk/command-runtime/round-ports';
import { dispatchStatus, occupancyOf } from '@rawdesk/occupancy/close-worker';
import { seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { bind } from '@rawdesk/occupancy/attempt';
import { grantRef } from '@rawdesk/privacy/grant';
import { BUILTIN_RAW_ROLE_ID, scopeCarriesCredentials } from '@rawdesk/organization/world';
import { isClosedWorker } from '@rawdesk/organization/workers';
import { withinWorkspace } from '@rawdesk/conversations/mailbox';
import { queuedDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { requestsWake } from '@rawdesk/conversations/members';
import type { RoleReadinessIssue } from './role-readiness.js';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import { clearUnsent } from './unsent-streak.js';
import { mcpServersRef } from './role-mcp.js';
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

export type RoundBatch = {
  target?: D.VendorRoundRef;
  promptId?: string;
  vendorRequestId?: string;
  messageIds: [string, ...string[]] | string[];
  letters?: Record<string, FrozenLetterState>;
  issued?: Pick<ExecutionFrame, 'header' | 'session' | 'parameterDigest'>;
  sendEvidence?: SendEvidence;
  hostReceipt?: SendEvidence;
  vendorReply?: Pick<D.VendorReply, 'outcome' | 'sourceRef'>;
};

export const openInputRef = (attemptId: string) => ({ domain: 'execution.openInput', id: attemptId });
export const batchRef = (promptId: string) => ({ domain: 'execution.mailBatch', id: promptId });
export const attemptBatchRef = (attemptId: string, promptId: string) =>
  ({ domain: 'execution.attemptBatch', id: JSON.stringify([attemptId, promptId]) });

export function attemptBatchKeys(attemptId: string): [string, string] {
  const key = JSON.stringify([attemptId]);
  return [key.slice(0, -1) + ',', key];
}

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
  // Letters taken over from a round whose outcome is unknown. The round opens with this note before them.
  notice?: { noticeId: string; prompt: string };
  // The summary round of this handoff. Its only input is the writing request; it takes no mail.
  summary?: { handoffId: string; prompt: string };
  // A turn the vendor started on its own after round parentRound ended. The round takes no mail; the turn is its input.
  vendorTurn?: { id: string; parentRound: RoundRef };
};

// A letter the role's Agent took over from a round whose outcome is unknown (boss 2026-12-09: 待核对交给岗位 Agent).
// Keyed like its delivery. notedIn is the round that carried the note.
export const handOverRef = (deliveryId: string) => ({ domain: 'execution.handOver', id: deliveryId });
export type HandOver = { fromAttemptId: string; atMs: number; count: number; notedIn?: string };

const excerpt = (body: string) => {
  const line = body.replace(/\s+/g, ' ').trim();
  return line.length > 60 ? line.slice(0, 60) + '…' : line;
};

// The note goes with the first round that carries a taken-over letter. A round that never went out tells nobody.
function handOverNotice(tx: WriteTransaction, round: RoundRef, mail: Message[]): MailIntent['notice'] {
  const taken: Message[] = [];
  for (const message of mail) {
    const ref = handOverRef(deliveryRef(message.messageId, round.role.roleId).id);
    const row = tx.readRow(ref)?.value as HandOver | undefined;
    if (!row) continue;
    if (row.notedIn && tx.readRow(attemptRef(row.notedIn))?.value.state !== 'released') continue;
    taken.push(message);
    put(tx, ref, { ...row, notedIn: round.attemptId });
  }
  if (!taken.length) return;
  const prompt = 'RawDesk 提示：下面' + (taken.length > 1 ? '这 ' + taken.length + ' 条消息' : '这条消息') +
    '之前已经交给过这个岗位，但那一轮中途断了，没能确认处理到哪一步：\n' +
    taken.map(message => '- ' + excerpt(message.body)).join('\n') +
    '\n可能已经做完、做了一半，也可能还没开始。先核对（看文件、看记录），做过的不要重做，没做完的接着做。';
  return { noticeId: JSON.stringify(['execution.handOver', round.attemptId]), prompt };
}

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

// Wake the role when at least one returned letter requests a wake and the worker is still active.
export function wakeReturnedMail(tx: WriteTransaction, role: RoleAddress, messageIds: Iterable<string>) {
  if (isClosedWorker(tx, role)) return;
  let wakes = false;
  for (const messageId of messageIds) {
    const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
    if (!mail || tx.readRow({ domain: 'execution.mailSource', id: messageId })) continue;
    const membership = tx.readRow(membershipVersionRef(mail.conversationId, mail.memberVersion))?.value as MembershipSnapshot | undefined;
    if (requestsWake(mail, role, membership)) {
      wakes = true;
      break;
    }
  }
  if (!wakes) return;
  const ref = mailWakeupRef(role);
  const marker = tx.readRow(ref)?.value;
  if (marker && marker.status !== 'pending') put(tx, ref, { ...marker, status: 'pending' });
}

// Return just the letters still owned by this send. Preserve the latest mail watermark.
export function requeueUnsentMail(tx: WriteTransaction, intent: MailIntent, issue?: RoleReadinessIssue) {
  const { role, attemptId } = intent.round;
  if (tx.readRow(attemptRef(attemptId))?.value.state === 'released') {
    const change = returnUnsentOccurrence(tx, intent);
    if (change) tx.apply({ rows: [change] });
  }
  const returned: string[] = [];
  const open = tx.readRow(openInputRef(attemptId))?.value as RoundBatch | undefined;
  for (const messageId of intent.messageIds) {
    const receiptRef = deliveryRef(messageId, role.roleId);
    const receipt = tx.readRow(receiptRef)?.value;
    const frozen = open?.letters?.[messageId]?.state;
    if (receipt?.status === 'consumed' || receipt?.status === 'received' || frozen === 'consumed' || frozen === 'vendorAccepted') continue;
    const ref = inputRef(receiptRef);
    if (tx.readRow(ref)?.value.attemptId !== attemptId) continue;
    if (issue) {
      const delivery = roundDeliveryRef(messageId, role);
      const prior = tx.readRow(delivery)?.value as MessageDelivery | undefined;
      if (prior && (prior.evidenceRef || prior.state === 'vendorAccepted' || prior.state === 'consumed' ||
          !isDeepStrictEqual(prior.message.role, role) || prior.round && !isDeepStrictEqual(prior.round, intent.round))) continue;
      const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
      if (mail && receipt?.status === 'pending' && receipt.messageId === messageId && receipt.memberVersion === mail.memberVersion &&
          isDeepStrictEqual(receipt.recipient, role)) put(tx, delivery, { ...queuedDelivery(mail, role), ...issue });
    }
    put(tx, ref, { attemptId: null });
    returned.push(messageId);
  }
  wakeReturnedMail(tx, role, returned);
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

const mailboxAddress = ({ roleId, worldId, deviceId, instanceId }: RoleAddress) => [roleId, worldId, deviceId, instanceId];

export type InFlightMailEntry = {
  mail: Message;
  assignment?: Assignment;
  wakes: boolean;
};

export const inFlightMailboxSql = `SELECT m.value_json AS mail, d.value_json AS delivery,
    a.value_json AS assignment, mv.value_json AS membership, ms.id AS mail_source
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
    AND ${offeredToMatchesSql("d.value_json ->> '$.recipient")}
    AND NOT EXISTS (SELECT 1 FROM current_rows i WHERE i.domain='execution.mailInput' AND i.id=d.id
      AND (i.value_json ->> '$.attemptId' IS NOT NULL OR i.value_json ->> '$.waiting'=1))
  ORDER BY m.commit_sequence, m.id`;

export const roleAttemptsSql = `SELECT value_json FROM current_rows
  WHERE domain='occupancy.attempt' AND value_json ->> '$.binding.round.role.roleId'=?`;

export const attemptBatchesSql = `SELECT id FROM current_rows WHERE domain='execution.attemptBatch' AND id>=? AND id<?`;

// Locate non-consumed, unoccupied deliveries for this exact recipient RoleAddress in
// immutable send order and batch-load their membership snapshots in one pass.
export function readInFlightMailbox(db: DatabaseSync, role: RoleAddress): InFlightMailEntry[] {
  const rows = db.prepare(inFlightMailboxSql).all(...mailboxAddress(role));
  const entries: InFlightMailEntry[] = [];
  for (const row of rows) {
    const mail = JSON.parse(String(row.mail)) as Message;
    const delivery = JSON.parse(String(row.delivery)) as { messageId: string; memberVersion: number; recipient: RoleAddress; status: string };
    if (delivery.status === 'consumed' || delivery.messageId !== mail.messageId ||
        delivery.memberVersion !== mail.memberVersion || !isDeepStrictEqual(delivery.recipient, role)) continue;
    const assignment = typeof row.assignment === 'string' ? JSON.parse(row.assignment) as Assignment : undefined;
    if (assignment && !isDeepStrictEqual(assignment.offeredTo, role)) continue;
    const membership = typeof row.membership === 'string' ? JSON.parse(row.membership) as MembershipSnapshot : undefined;
    entries.push({ mail, ...(assignment && { assignment }), wakes: row.mail_source == null && requestsWake(mail, role, membership) });
  }
  return entries;
}

export function available(db: DatabaseSync, role: RoleAddress): Message[] {
  return readInFlightMailbox(db, role).map(entry => entry.mail);
}

export function hasPendingWake(db: DatabaseSync, role: RoleAddress): boolean {
  return readInFlightMailbox(db, role).some(entry => entry.wakes);
}

function clearStartFailure(tx: WriteTransaction, mail: Message, role: RoleAddress) {
  const ref = roundDeliveryRef(mail.messageId, role);
  const prior = tx.readRow(ref)?.value;
  if (prior?.state === 'queued' && (prior.reasonCode === 'workspaceUnavailable' || prior.reasonCode === 'startFailed'))
    put(tx, ref, queuedDelivery(mail, role));
}

// A retired temporary Worker receives no further rounds; mark its mail wake idle and deactivate its
// schedules/sources/loops and pending waits without deleting wakeups.occurrence or outbox history rows.
export function clearRetiredWorkerWakes(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress) {
  clearUnsent(tx, role);
  for (const { mail } of readInFlightMailbox(db, role)) clearStartFailure(tx, mail, role);
  const mailRef = mailWakeupRef(role);
  const marker = tx.readRow(mailRef);
  if (marker && marker.value.status !== 'idle') put(tx, mailRef, { ...marker.value, status: 'idle' });
  for (const row of db.prepare(`SELECT id, version, value_json FROM current_rows
      WHERE domain='wakeups.schedule' AND value_json ->> '$.active'=1 AND value_json ->> '$.role.roleId'=?`).all(role.roleId)) {
    const reg = JSON.parse(String(row.value_json)) as ScheduleRegistration;
    if (!isDeepStrictEqual(reg.role, role)) continue;
    const { nextDueAtMs: _due, ...rest } = reg;
    put(tx, { domain: 'wakeups.schedule', id: String(row.id) }, { ...rest, version: Number(row.version) + 1, active: false });
  }
  for (const row of db.prepare(`SELECT id, version, value_json FROM current_rows
      WHERE domain='wakeups.source' AND value_json ->> '$.active'=1 AND value_json ->> '$.role.roleId'=?`).all(role.roleId)) {
    const reg = JSON.parse(String(row.value_json)) as SourceRegistration;
    if (!isDeepStrictEqual(reg.role, role)) continue;
    put(tx, { domain: 'wakeups.source', id: String(row.id) }, { ...reg, version: Number(row.version) + 1, active: false });
  }
  for (const row of db.prepare(`SELECT id, version, value_json FROM current_rows
      WHERE domain='wakeups.loop' AND value_json ->> '$.loop.active'=1 AND value_json ->> '$.role.roleId'=?`).all(role.roleId)) {
    const reg = JSON.parse(String(row.value_json)) as LoopRegistration;
    if (!isDeepStrictEqual(reg.role, role)) continue;
    put(tx, { domain: 'wakeups.loop', id: String(row.id) }, { ...reg, version: Number(row.version) + 1, loop: { ...reg.loop, active: false } });
  }
  for (const row of db.prepare(`SELECT id, value_json FROM current_rows
      WHERE domain='wakeups.wait' AND value_json ->> '$.status'='pending' AND value_json ->> '$.role.roleId'=?`).all(role.roleId)) {
    const wait = JSON.parse(String(row.value_json)) as WaitRegistration;
    if (!isDeepStrictEqual(wait.role, role)) continue;
    const { nextDueAtMs: _due, ...rest } = wait;
    put(tx, { domain: 'wakeups.wait', id: String(row.id) }, { ...rest, status: 'expired' });
  }
}

// Unconfirmed input stays bound to its original attempt for reconciliation.
export function refreshWake(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress) {
  if (isClosedWorker(tx, role)) {
    clearRetiredWorkerWakes(db, tx, role);
    return false;
  }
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
  role: RoleAddress;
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
  summary?: { handoffId: string; nowMs: number };
  syncAccountWindows?: boolean;
  // Adopt this held vendor turn in the seat's current scope and under its parent command.
  vendorTurn?: { id: string; parentRound: RoundRef; commandId: string };
};

// A summary handoff waiting for its round in the original session, with a writing request ready.
export function waitingSummary(tx: Pick<TransactionReader, 'readRow'>, role: RoleAddress) {
  const summary = readSummary(tx, role)?.summary;
  if (summary?.phase === 'waiting' && !summary.outcome && summary.prompt && isDeepStrictEqual(summary.record.role, role)) return summary;
}

// The handoff decides without a round. Nothing is sent or reserved for this outcome.
export function settleSummary(tx: WriteTransaction, summary: SummaryHandoff, outcome: NonNullable<SummaryHandoff['outcome']>) {
  const row = readSummary(tx, summary.record.role);
  if (row?.summary.handoffId !== summary.handoffId || row.summary.outcome) return;
  put(tx, summaryRef(summary.record.role), { ...row.summary, outcome });
}

function mailAssignment(tx: TransactionReader, mail: Message) {
  if (mail.causeKind === 'assignment' && mail.causeId)
    return tx.readRow({ domain: 'assignments.assignment', id: mail.causeId })?.value as Assignment | undefined;
}

// Only an addressed dispatch or return for rework carries the assignment's checkout.
// Older delivery and approval letters also stored a directory, but it belonged to their source.
export function dispatchWorkspace(tx: TransactionReader, role: RoleAddress, mail: Message, db?: DatabaseSync, preloadedAssignment?: Assignment): WorkspaceRef | undefined {
  if (mail.causeKind === 'action') return;
  const seatScope = seatExecutionScope(tx, role);
  if (mail.causeKind !== 'assignment') {
    if (!mail.workspace || role.roleId === BUILTIN_RAW_ROLE_ID) return;
    readExecutionScope(tx.world.worldId, mail);
    const office = organizationReadPort.office(tx)?.value;
    if (seatScope.scope === 'world') {
      return office && withinWorkspace(office, mail.workspace) ? mail.workspace : undefined;
    }
    const node = organizationReadPort.roots(tx, seatScope)?.value;
    if (node?.roots.some(entry => withinWorkspace(entry.workspace, mail.workspace!))) return mail.workspace;
    return isDeepStrictEqual(mailScope(tx, role, mail, preloadedAssignment), seatScope) &&
        office && withinWorkspace(office, mail.workspace)
      ? mail.workspace
      : undefined;
  }
  const assignment = preloadedAssignment ?? mailAssignment(tx, mail);
  if (!assignment) return;
  if (role.roleId === BUILTIN_RAW_ROLE_ID && readExecutionScope(tx.world.worldId, assignment).scope !== 'world') return;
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

export function seatWorkspace(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, scope: ExecutionScope): WorkspaceRef {
  if (tx.readRow({ domain: 'organization.worker', id: role.roleId })) {
    const attempts = db.prepare(roleAttemptsSql).all(role.roleId);
    const intentStmt = db.prepare(`SELECT commit_sequence, value_json FROM current_rows
      WHERE domain='execution.mailIntent' AND id=?`);
    const attemptBatchStmt = db.prepare(attemptBatchesSql);
    const batchStmt = db.prepare(`SELECT commit_sequence, value_json FROM current_rows
      WHERE domain='execution.mailBatch' AND id=?`);
    const inputStmt = db.prepare(`SELECT commit_sequence, value_json FROM current_rows
      WHERE domain='execution.mailInput' AND id=?`);
    const mapStmt = db.prepare(`SELECT cause_kind, cause_id FROM memory_message_map WHERE message_id=?`);
    const pendingStmt = db.prepare(`SELECT payload_json FROM memory_pending_sources
      WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`);
    const dispatched = new Map<string, number>();
    const noteMessage = (msgId: string, attemptId: string, fallbackSeq: number) => {
      const inputRow = inputStmt.get(JSON.stringify([msgId, role.roleId])) as { commit_sequence?: unknown; value_json?: unknown } | undefined;
      const inputVal = typeof inputRow?.value_json === 'string' ? JSON.parse(inputRow.value_json) as { attemptId?: string | null } : undefined;
      if (inputVal && inputVal.attemptId !== attemptId) return;
      const seq = inputRow?.commit_sequence != null ? Number(inputRow.commit_sequence) : fallbackSeq;
      dispatched.set(msgId, Math.max(dispatched.get(msgId) ?? -1, seq));
    };
    for (const row of attempts) {
      const attempt = JSON.parse(String(row.value_json)) as RoundAttempt;
      if (attempt.state === 'released' || !isDeepStrictEqual(attempt.binding.round.role, role)) continue;
      const attemptId = attempt.binding.round.attemptId;
      const intentRow = intentStmt.get(attemptId) as { commit_sequence?: unknown; value_json?: unknown } | undefined;
      if (typeof intentRow?.value_json === 'string') {
        const intent = JSON.parse(intentRow.value_json) as MailIntent;
        for (const msgId of intent.messageIds) noteMessage(msgId, attemptId, Number(intentRow.commit_sequence));
      }
      const [lo, hi] = attemptBatchKeys(attemptId);
      for (const refRow of attemptBatchStmt.all(lo, hi)) {
        const [, promptId] = JSON.parse(String(refRow.id)) as [string, string];
        const batchRow = batchStmt.get(promptId) as { commit_sequence?: unknown; value_json?: unknown } | undefined;
        if (typeof batchRow?.value_json !== 'string') continue;
        const batch = JSON.parse(batchRow.value_json) as RoundBatch;
        if (batch.sendEvidence?.state === 'notSent') continue;
        for (const msgId of batch.messageIds) {
          if (batch.letters?.[msgId]?.state === 'nextRound') continue;
          noteMessage(msgId, attemptId, Number(batchRow.commit_sequence));
        }
      }
    }
    const candidates = [...dispatched.entries()].reverse().sort((a, b) => b[1] - a[1]);
    for (const [msgId] of candidates) {
      const mail = tx.readRow({ domain: 'conversations.message', id: msgId })?.value as Message | undefined;
      let causeKind = mail?.causeKind;
      let causeId = mail?.causeId;
      if (!mail) {
        const mapped = mapStmt.get(msgId) as { cause_kind?: unknown; cause_id?: unknown } | undefined;
        if (typeof mapped?.cause_kind === 'string' && typeof mapped?.cause_id === 'string') {
          causeKind = mapped.cause_kind as Message['causeKind'];
          causeId = mapped.cause_id;
        } else {
          const pending = pendingStmt.get(msgId) as { payload_json?: unknown } | undefined;
          if (typeof pending?.payload_json === 'string') {
            const payload = JSON.parse(pending.payload_json) as { causeKind?: Message['causeKind']; causeId?: string };
            causeKind = payload.causeKind;
            causeId = payload.causeId;
          }
        }
      }
      if (causeKind !== 'assignment' || !causeId) continue;
      const assignment = tx.readRow({ domain: 'assignments.assignment', id: causeId })?.value as Assignment | undefined;
      if (!assignment || assignment.origin.messageId !== msgId || !isDeepStrictEqual(assignment.offeredTo, role)) continue;
      if (assignment.scope !== scope.scope || (scope.scope === 'node' && assignment.scopeId !== scope.scopeId)) continue;
      return assignment.workspace;
    }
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
  const placed = currentPlacement(tx, role);
  const seatScope = seatExecutionScope(tx, role);
  const workspace = placedMailWorkspace(db, tx, role, first, placed, assignment) ?? seatWorkspace(db, tx, role, seatScope);
  const selection = first.groupId || first.relationId ? roleAssignmentRelations(tx, role, seatScope, first, 'mail') : {};
  return { role, first, selection: { scope: seatScope, workspace, ...groupFields(selection) }, readWatermark, candidates };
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
  const seatScope = seatExecutionScope(tx, role);
  const occurrenceScope = workScope(tx, occurrence.scope);
  const placed = currentPlacement(tx, role);
  const sameScope = isDeepStrictEqual(seatScope, occurrenceScope);
  const explicit = role.roleId === BUILTIN_RAW_ROLE_ID || !sameScope ? undefined : occurrence.workspace;
  const selected = placed && explicit?.ownerDeviceId !== placed.execution.deviceId ? placed.workspace : explicit;
  const workspace = occurrence.kind === 'source' && sameScope && (!placed || sameInstance(placed.execution, tx.world))
    ? workDirectory(tx, seatScope, role, selected).workspace : selected ?? seatWorkspace(db, tx, role, seatScope);
  const origin = occurrence.waitId
    ? tx.readRow({ domain: 'wakeups.waitOrigin', id: occurrence.waitId })?.value
    : occurrence.terminalAttemptId ? tx.readRow(intentRef(occurrence.terminalAttemptId))?.value : undefined;
  const conversationId = typeof origin?.conversationId === 'string' ? origin.conversationId : 'owner/' + role.roleId;
  return { occurrence, workspace, scope: seatScope, conversationId };
}

function currentMailWake(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress, preselected?: MailSelection) {
  if (!preselected || !isDeepStrictEqual(preselected.role, role) ||
      preselected.readWatermark !== watermark(db) ||
      tx.readRow(mailWakeupRef(role))?.value.status !== 'pending') return nextMail(db, tx, role);
  const firstId = preselected.first.messageId;
  const delivery = tx.readRow(deliveryRef(firstId, role.roleId))?.value as { status?: string; recipient?: RoleAddress } | undefined;
  const binding = tx.readRow(inputRef(deliveryRef(firstId, role.roleId)))?.value;
  if (!delivery || !isDeepStrictEqual(delivery.recipient, role) ||
      delivery.status === 'received' || delivery.status === 'consumed' ||
      binding?.attemptId != null) return nextMail(db, tx, role);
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
  const summary = request.summary && waitingSummary(tx, round.role);
  if (request.summary && (summary?.handoffId !== request.summary.handoffId || summary.session.sessionId !== round.sessionId ||
      summary.record.generation !== round.occupancyGeneration)) return;
  const adopting = !summary && request.vendorTurn;
  const trigger = !summary && !adopting && request.occurrence && occurrenceSelection(db, tx, round.role, request.occurrence);
  const mailWake = summary || adopting || request.occurrence ? undefined : currentMailWake(db, tx, round.role, request.mailSelection);
  // Every round—including summary handoffs and adopted vendor turns—runs in the seat's current scope.
  const seatScope = seatExecutionScope(tx, round.role);
  const selected = summary || adopting ? { scope: seatScope, workspace: request.workspace } : trigger || mailWake?.selection;
  if (!selected) return;
  const { scope, workspace } = selected;
  const { roleInput } = request;
  if (roleInput && (!isDeepStrictEqual(roleInput.scope, seatScope) || !isDeepStrictEqual(roleInput.workspace, workspace))) {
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
  const canCarryCredentials = scopeCarriesCredentials(tx, seatScope);
  const credentialOwner = request.credentialScope ?? seatScope;
  for (const credentialRef of new Set(canCarryCredentials && isDeepStrictEqual(seatScope, credentialOwner) ? request.credentialRefs : [])) {
    const grant = tx.readRow(grantRef({ ...seatScope, execution, credentialRef }));
    versions.set(credentialRef, grant?.version ?? 0);
    // The wire binding has one target. Injection also receives every frozen row version.
    if (!grantVersion && grant?.value.granted === true) grantVersion = grant.version;
  }
  // Occupancy.start includes the binding update in its admitted changes. A denied
  // reservation can still publish budget notices without changing the holder row.
  const { scope: _oldScope, worldId: _oldWorld, scopeId: _oldScopeId, ...holder } = current.value;
  const value = { ...holder, ...seatScope, grantVersion,
    ...((summary || request.syncAccountWindows) && { accountWindowIds: estimate.windows.map(w => w.windowId) }),
    ...(roleInput && { relationVersion: roleInput.relationVersion, settingsVersion: roleInput.settingsVersion }) };
  const admission: TransactionReader = {
    world: tx.world, commitSequence: tx.commitSequence, findReceipt: key => tx.findReceipt(key),
    readRow: ref => ref.domain === currentRef.domain && ref.id === currentRef.id
      ? { version: current.version, value } : tx.readRow(ref),
  };
  // Ordinary dispatch is held during a summary handoff. Only its own round is admitted, on the original account and scope.
  // An adopted turn is already running: past the limits it is recorded with no hold rather than refused.
  const decision = summary ? admitRound(admission, budget, round, estimate) :
    adopting ? admitStartedRound(admission, budget, round, estimate) : admitWorkRound(admission, budget, round, estimate);
  if ('paused' in decision) return;
  tx.apply(decision.changes);
  if (!decision.admitted) return;
  let defaultWorkspace: WorkspaceRef | undefined;
  const placed = currentPlacement(tx, round.role);
  const pool = summary || adopting ? [] : mailWake?.candidates ?? readInFlightMailbox(db, round.role);
  const selectedEntries = pool.filter(({ mail: message, assignment }) => {
    // A historical selector can be archived. Its own wake uses only current non-group duties.
    if (roleInput && message.messageId !== mailWake?.first.messageId && !matchesMailGroup(tx, round.role, seatScope, message, roleInput)) return false;
    const picked = placedMailWorkspace(db, tx, round.role, message, placed, assignment) ?? (defaultWorkspace ??= seatWorkspace(db, tx, round.role, seatScope));
    return isDeepStrictEqual(picked, workspace);
  });
  const mail = selectedEntries.map(entry => entry.mail);
  if (roleInput) tx.apply(submitSettings(tx, round, roleInput));
  const origin = summary ? { causeId: summary.handoffId, commandId: summary.record.commandId, conversationId: 'owner/' + round.role.roleId,
    summary: { handoffId: summary.handoffId, prompt: summary.prompt! } } :
    adopting ? { causeId: adopting.id, commandId: adopting.commandId, conversationId: 'owner/' + round.role.roleId,
      vendorTurn: { id: adopting.id, parentRound: adopting.parentRound } } :
    trigger ? { causeId: trigger.occurrence.occurrenceId, commandId: trigger.occurrence.receipt.commandId,
    conversationId: trigger.conversationId, occurrence: trigger.occurrence } : {
    causeId: mailWake!.first.messageId, commandId: mailWake!.first.commandId, conversationId: mailWake!.first.conversationId,
  };
  const notice = handOverNotice(tx, round, mail);
  const intent: MailIntent = { round, tree, ...(request.resume && { resume: request.resume }), execution, workspace, scope, ...(roleInput && { roleInput }), ...(request.launchProfile && { launchProfile: request.launchProfile }), ...origin,
    ...(notice && { notice }), credentials: [...versions], intentId: estimate.intentId, messageIds: mail.map(message => message.messageId) };
  const rowWrite = (ref: RowRef, value: Record<string, unknown>) => {
    const version = tx.readRow(ref)?.version ?? 0;
    return { ref, expectedVersion: version, next: { version: version + 1, value } };
  };
  const rowsToWrite = [rowWrite(intentRef(round.attemptId), intent)];
  if (trigger) rowsToWrite.push(rowWrite(occurrenceRef(trigger.occurrence.occurrenceId), { ...trigger.occurrence, round, inputPosition: 0 }));
  if (summary) rowsToWrite.push(rowWrite(summaryRef(round.role), { ...summary, phase: 'opening', attemptId: round.attemptId,
    writeUntil: request.summary!.nowMs + summaryWriteMs }));
  for (const message of mail) {
    const ref = inputRef(deliveryRef(message.messageId, round.role.roleId));
    const failures = tx.readRow(ref)?.value.rateFailures;
    rowsToWrite.push(rowWrite(ref, { attemptId: round.attemptId, ...(typeof failures === 'number' && { rateFailures: failures }) }));
    // The previous start failure describes only the time spent waiting, not this new attempt.
    clearStartFailure(tx, message, round.role);
  }
  if (marker && selectedEntries.some(entry => entry.wakes)) {
    rowsToWrite.push(rowWrite(mailWakeupRef(round.role), { ...marker.value, status: 'inRound' }));
  }
  const kind = trigger ? 'execution.openOccurrence' : 'execution.openRound';
  tx.apply({
    rows: rowsToWrite,
    outbox: [{ actionId: JSON.stringify([kind, round.attemptId]), kind,
      commandId: origin.commandId, payload: { attemptId: round.attemptId, launchId: tree.launchId } }],
  });
  return intent;
}

// A summary handoff in progress appears with its phase. Asked by ID, a closed one appears with its terminal from the receipt.
export function occupancyStatus(snapshot: WorldSnapshot, role: RoleAddress, query?: { handoffId: string; closed?: SummaryHandoffStatus }): OccupancyStatus {
  const reader = { readRow: (ref: RowRef) => snapshot.rows.find(item => item.ref.domain === ref.domain && item.ref.id === ref.id)?.row };
  const { current } = occupancyOf(reader, role, false);
  const attempt = typeof current?.attemptId === 'string'
    ? reader.readRow(attemptRef(current.attemptId))?.value as RoundAttempt | undefined : undefined;
  const { paused } = dispatchStatus(reader, role);
  const status = placementStatus(reader, { commitSequence: snapshot.watermark, role, paused, ...(attempt && { attempt }) });
  const summary = readSummary(reader, role)?.summary;
  const mcpServers = reader.readRow(mcpServersRef(role.roleId))?.value.servers as MCPConnection[] | undefined;
  const seen = mcpServers ? { ...status, mcpServers } : status;
  if (summary && isDeepStrictEqual(summary.record.role, role) && (!query || query.handoffId === summary.handoffId))
    return { ...seen, summaryHandoff: { handoffId: summary.handoffId, phase: summary.phase } };
  return query?.closed ? { ...seen, summaryHandoff: query.closed } : seen;
}

export const occupancyAssembly: EngineAssembly = {
  groups: [{ operations: { 'occupancy.status': operations['occupancy.status'] }, validate: getValidator() }],
  readers: { async *'occupancy.status'(request, context) {
    const role = request.target as RoleAddress;
    const snapshot = await context.world(role.worldId).read({ domains: ['occupancy.current', 'occupancy.attempt', 'occupancy.dispatch', 'occupancy.summary',
      mcpServersRef(role.roleId).domain] });
    yield occupancyStatus(snapshot, role);
  } },
};
