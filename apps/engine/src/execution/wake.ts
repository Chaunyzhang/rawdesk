import { currentPlacement } from './peer-placement.js';
import { sameInstance } from '@rawdesk/contracts/devices';
import { groupFields, roleAssignmentRelations } from '@rawdesk/organization/relations';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type ExecutionScope, type Message, type RoleAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { MembershipSnapshot, WakeOccurrence } from '@rawdesk/contracts/collaboration';
import type { Assignment, AssignmentClaim, Worktree } from '@rawdesk/contracts/work';
import type { OpenRound, TreeRef } from '@rawdesk/contracts/driver';
import type { OccupancyStatus, RoundAttempt, RoundRef } from '@rawdesk/contracts/round';
import { placementStatus } from '@rawdesk/command-runtime/harness-ports';
import { admitWorkRound, workDirectory, workScope } from '@rawdesk/command-runtime/assignment-commands';
import { submitSettings } from '@rawdesk/occupancy/applied-settings';
import { type RoleInput } from './role-input.js';
import type { RowRef, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { BudgetPort } from '@rawdesk/command-runtime/round-ports';
import { dispatchStatus, occupancyOf } from '@rawdesk/occupancy/close-worker';
import { bind } from '@rawdesk/occupancy/attempt';
import { grantRef } from '@rawdesk/privacy/grant';
import { membershipRef, sendMessage, withinWorkspace, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { addressedMembers, asMember, requestsWake } from '@rawdesk/conversations/members';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { occurrenceRef } from '@rawdesk/wakeups/occurrences';
import type { EngineAssembly } from '../server.js';
import { operations } from '@rawdesk/contracts/round/operations';
import { getValidator } from '@rawdesk/contracts/round/validate';
import type { CompanySnapshot } from '@rawdesk/sqlite-store/read-worker';
import { mailWakesRole } from '@rawdesk/sqlite-store/group-read';
import { occurrenceReady, recordTerminalLoops, type SafeBoundary } from './triggers.js';

export function put(tx: WriteTransaction, ref: RowRef, value: Record<string, unknown>) {
  const version = tx.readRow(ref)?.version ?? 0;
  tx.apply({ rows: [{ ref, expectedVersion: version, next: { version: version + 1, value } }] });
}

export type MailIntent = {
  round: RoundRef;
  tree: TreeRef;
  execution: OpenRound['header']['receiver'];
  conversationId: string;
  causeId: string;
  commandId: string;
  intentId: string;
  workspace: OpenRound['workspace'];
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

export function lostRoundHost(tx: TransactionReader, attempt: Pick<RoundAttempt<'wire'>, 'state' | 'binding'>) {
  return sameInstance(tx.company, attempt.binding.execution) && attempt.state === 'needsReconciliation' &&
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
  for (const messageId of intent.messageIds) {
    const ref = inputRef(deliveryRef(messageId, role.roleId));
    if (tx.readRow(ref)?.value.attemptId !== attemptId) continue;
    put(tx, ref, { attemptId: null });
    const mail = tx.readRow({ domain: 'conversations.message', id: messageId })?.value as Message<'wire'> | undefined;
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

// Use the same SQLite connection as the active company write transaction. Message
// sequence is immutable. A delivery's last-update commit changes on late evidence.
// An assignment's origin copy is visible history. Its offered role has the input obligation.
const assignmentOrigin = `LEFT JOIN current_rows a ON a.domain='assignments.assignment'
  AND a.id=m.value_json ->> '$.causeId' AND a.value_json ->> '$.origin.messageId'=m.id`;

const mailRows = `FROM current_rows d JOIN current_rows m
  ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
  ${assignmentOrigin}
  WHERE d.domain='conversations.delivery' AND d.value_json ->> '$.recipient.roleId'=?
  AND d.value_json ->> '$.recipient.companyId'=? AND d.value_json ->> '$.recipient.deviceId'=?
  AND d.value_json ->> '$.recipient.instanceId'=?
  AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
  AND (a.id IS NULL OR a.value_json ->> '$.offeredTo.roleId'=d.value_json ->> '$.recipient.roleId')`;

const cursorRef = (role: RoleAddress) => ({ domain: 'conversations.consumePosition', id: role.roleId });
const mailboxAddress = ({ roleId, companyId, deviceId, instanceId }: RoleAddress) => [roleId, companyId, deviceId, instanceId];

export function advanceMailPosition(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress) {
  const ref = cursorRef(role);
  const previous = Number(tx.readRow(ref)?.value.throughSequence ?? 0);
  const gap = db.prepare(`SELECT min(m.commit_sequence) AS seq FROM current_rows m
    JOIN json_each(m.value_json, '$.recipients') r
    LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
      AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
      AND (d.value_json ->> '$.recipient.roleId', d.value_json ->> '$.recipient.companyId',
           d.value_json ->> '$.recipient.deviceId', d.value_json ->> '$.recipient.instanceId') =
          (r.value ->> '$.roleId', r.value ->> '$.companyId', r.value ->> '$.deviceId', r.value ->> '$.instanceId')
    ${assignmentOrigin}
    WHERE m.domain='conversations.message' AND (a.id IS NULL OR a.value_json ->> '$.offeredTo.roleId'=r.value ->> '$.roleId')
    AND (r.value ->> '$.roleId', r.value ->> '$.companyId',
      r.value ->> '$.deviceId', r.value ->> '$.instanceId')=(?,?,?,?)
      AND d.value_json ->> '$.status' IS NOT 'consumed'`).get(role.roleId, ...mailboxAddress(role))?.seq ?? null;
  const last = db.prepare(`SELECT max(m.commit_sequence) AS seq ${mailRows}
    AND m.commit_sequence > ? AND (? IS NULL OR m.commit_sequence < ?)`).get(...mailboxAddress(role), previous, gap, gap);
  if (last?.seq != null) put(tx, ref, { throughSequence: Number(last.seq) });
}

export function available(db: DatabaseSync, role: RoleAddress): Message<'wire'>[] {
  // Per-letter evidence also covers non-contiguous consumption and older
  // cursors that were advanced past mail that did not itself request a wake.
  const rows = db.prepare(`SELECT m.value_json AS mail ${mailRows}
    AND d.value_json ->> '$.status' <> 'consumed'
    AND NOT EXISTS (SELECT 1 FROM current_rows i WHERE i.domain='execution.mailInput' AND i.id=d.id
      AND i.value_json ->> '$.attemptId' IS NOT NULL)
    ORDER BY m.commit_sequence, m.id`).all(...mailboxAddress(role));
  return rows.map(row => JSON.parse(String(row.mail)) as Message<'wire'>);
}

// Unconfirmed input stays bound to its original attempt for reconciliation.
export function refreshWake(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress) {
  recordTerminalLoops(db, tx, role);
  const ref = mailWakeupRef(role);
  const marker = tx.readRow(ref);
  if (!marker) return false;
  const pending = available(db, role).some(mail => mailWakesRole(db, role, mail));
  const status = pending ? 'pending' : 'idle';
  if (marker.value.status !== status) put(tx, ref, { ...marker.value, status });
  return pending;
}

export type WakeRequest = {
  replacesPrepared?: TreeRef;
  round: RoundRef;
  tree: TreeRef;
  workspace: WorkspaceRef;
  estimate: Parameters<typeof admitWorkRound>[3];
  credentialRefs: readonly string[];
  credentialBusinessId?: string;
  roleInput?: RoleInput;
  resume?: { vendorSessionId: string; generation: number; sourceTree?: TreeRef };
  launchProfile?: import('./account-config.js').LaunchProfile;
  occurrence?: {
    id: string;
    nowMs: number;
    generation?: string;
    boundary: SafeBoundary;
    commandVersions: Readonly<Record<string, number>>;
  };
};

function mailAssignment(tx: TransactionReader, mail: Message<'wire'>) {
  if (mail.causeKind === 'assignment' && mail.causeId)
    return tx.readRow({ domain: 'assignments.assignment', id: mail.causeId })?.value as Assignment<'wire'> | undefined;
}

// Only an addressed dispatch or return for rework carries the assignment's checkout.
// Older delivery and approval letters also stored a directory, but it belonged to their source.
export function dispatchWorkspace(tx: TransactionReader, role: RoleAddress, mail: Message<'wire'>, db?: DatabaseSync): WorkspaceRef | undefined {
  if (mail.causeKind === 'action') return;
  if (mail.causeKind !== 'assignment') return mail.scope || mail.businessId ? mail.workspace : undefined;
  const assignment = mailAssignment(tx, mail);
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

export function mailScope(tx: TransactionReader, role: RoleAddress, mail: Message<'wire'>, legacy?: ExecutionScope) {
  const source = mailAssignment(tx, mail) ?? mail;
  if (source.scope || source.businessId) return readExecutionScope(tx.company.companyId, source);
  const context = tx.readRow({ domain: 'execution.mailContext', id: mail.messageId })?.value as Message<'wire'> | undefined;
  if (context && (context.scope || context.businessId)) return readExecutionScope(tx.company.companyId, context);
  if (legacy) return legacy;
  const current = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value as RoundAttempt<'wire'>['binding'] | undefined;
  return current && (current.scope || current.businessId) ? readExecutionScope(tx.company.companyId, current) : workScope(tx, {}, role);
}

function seatWorkspace(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, scope: ExecutionScope): WorkspaceRef {
  if (tx.readRow({ domain: 'organization.worker', id: role.roleId })) {
    const last = db.prepare(`SELECT a.value_json -> '$.workspace' AS workspace FROM current_rows a
      JOIN current_rows i ON i.domain='execution.mailInput' AND i.id=json_array(a.value_json ->> '$.origin.messageId', ?)
      WHERE a.domain='assignments.assignment' AND a.value_json ->> '$.offeredTo.roleId'=? AND i.value_json ->> '$.attemptId' IS NOT NULL
      AND a.value_json ->> '$.businessId' IS ?
      ORDER BY i.commit_sequence DESC, i.id DESC LIMIT 1`).get(role.roleId, role.roleId, scope.businessId ?? null);
    if (last) return JSON.parse(String(last.workspace));
  }
  const directory = workDirectory(tx, scope, role);
  if (scope.scope === 'company') return directory.workspace;
  const trees = db.prepare(`SELECT value_json FROM current_rows WHERE domain='workspaces.worktree'
    AND value_json ->> '$.worker.roleId'=? AND value_json ->> '$.state'='active' ORDER BY commit_sequence DESC, id`).iterate(role.roleId);
  for (const row of trees) {
    const tree: Worktree = JSON.parse(String(row.value_json));
    if (tree.assignmentId) {
      const assignment = tx.readRow({ domain: 'assignments.assignment', id: tree.assignmentId })?.value;
      if (assignment?.businessId !== scope.businessId) continue;
    }
    if (directory.roots.some(root => withinWorkspace(root, tree.repository.workspace) || withinWorkspace(root, tree.checkout.workspace)))
      return tree.checkout.workspace;
  }
  return directory.workspace;
}

function placedMailWorkspace(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, mail: Message<'wire'>) {
  const placed = currentPlacement(tx, role);
  const selected = dispatchWorkspace(tx, role, mail, db);
  if (!placed || selected?.ownerDeviceId === placed.execution.deviceId) return selected;
  return placed.workspace;
}

function nextMail(db: DatabaseSync, tx: TransactionReader, role: RoleAddress) {
  if (tx.readRow(mailWakeupRef(role))?.value.status !== 'pending') return;
  const first = available(db, role).find(mail => mailWakesRole(db, role, mail));
  if (!first) return;
  const scope = mailScope(tx, role, first);
  const workspace = placedMailWorkspace(db, tx, role, first) ?? seatWorkspace(db, tx, role, scope);
  const selection = first.groupId || first.relationId ? roleAssignmentRelations(tx, role, scope, first, 'mail') : {};
  return { first, selection: { scope, workspace, ...groupFields(selection) } };
}

export function matchesMailGroup(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope, mail: Message<'wire'>, frozen?: RoleInput) {
  if (!mail.groupId && !mail.relationId) return !frozen?.groupId && !frozen?.relationId;
  const selected = roleAssignmentRelations(tx, role, scope, mail, 'mail');
  if (selected.unresolved) return false;
  return isDeepStrictEqual(groupFields(selected), groupFields(frozen ?? {}));
}

export function nextMailSelection(db: DatabaseSync, tx: TransactionReader, role: RoleAddress) {
  return nextMail(db, tx, role)?.selection;
}

export function roleWorkspace(db: DatabaseSync, tx: TransactionReader, role: RoleAddress, businessId: string): WorkspaceRef {
  return nextMailSelection(db, tx, role)?.workspace ?? currentPlacement(tx, role)?.workspace ?? seatWorkspace(db, tx, role, readExecutionScope(tx.company.companyId, { businessId }));
}

function supportsOccurrence(tx: TransactionReader, role: RoleAddress, versions: Readonly<Record<string, number>>) {
  const placed = currentPlacement(tx, role);
  return (versions[placed && !sameInstance(placed.execution, tx.company) ? 'execution.openRound' : 'driver.openRoundV2'] ?? 0) >= 1;
}

export function occurrenceSelection(db: DatabaseSync, tx: TransactionReader, role: RoleAddress,
  request: NonNullable<WakeRequest['occurrence']>) {
  if (!supportsOccurrence(tx, role, request.commandVersions)) return;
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
  const workspace = occurrence.kind === 'source' && (!placed || sameInstance(placed.execution, tx.company))
    ? workDirectory(tx, scope, role, selected).workspace : selected ?? seatWorkspace(db, tx, role, scope);
  const origin = occurrence.waitId
    ? tx.readRow({ domain: 'wakeups.waitOrigin', id: occurrence.waitId })?.value
    : occurrence.terminalAttemptId ? tx.readRow(intentRef(occurrence.terminalAttemptId))?.value : undefined;
  const conversationId = typeof origin?.conversationId === 'string' ? origin.conversationId : 'owner/' + role.roleId;
  return { occurrence, workspace, scope, conversationId };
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
    if (original.occurrence && (request.occurrence?.id !== original.occurrence.occurrenceId ||
        !supportsOccurrence(tx, round.role, request.occurrence.commandVersions))) return;
    const attempt = tx.readRow(attemptRef(round.attemptId))?.value;
    return attempt?.state === 'starting' && attempt.inputState === 'intentRecorded' ? original : undefined;
  }
  const marker = tx.readRow(mailWakeupRef(round.role));
  const trigger = request.occurrence && occurrenceSelection(db, tx, round.role, request.occurrence);
  const mailWake = request.occurrence ? undefined : nextMail(db, tx, round.role);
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
  const active = typeof previousId === 'string' ? tx.readRow(attemptRef(previousId))?.value as RoundAttempt<'wire'> : undefined;
  // A lost host cannot receive fresh mail. Its original inputs remain claimed.
  if (active && !active.terminalSourceId && active.state !== 'released' && active.state !== 'terminated' &&
      !lostRoundHost(tx, active)) return;
  if (active && active.state !== 'released' && trigger && !request.occurrence!.boundary(active.binding.round)) return;
  if (workspace.ownerDeviceId !== execution.deviceId) throw new Error('Workspace differs from the execution device');
  const versions = new Map<string, number>();
  let grantVersion = 0;
  const credentialOwner = request.credentialBusinessId ?? binding.businessId;
  for (const credentialRef of new Set(scope.scope === 'business' && scope.businessId === credentialOwner ? request.credentialRefs : [])) {
    const grant = tx.readRow(grantRef({ businessId: scope.businessId!, execution, credentialRef }));
    versions.set(credentialRef, grant?.version ?? 0);
    // The wire binding has one target. Injection also receives every frozen row version.
    if (!grantVersion && grant?.value.granted === true) grantVersion = grant.version;
  }
  // Occupancy.start includes the binding update in its admitted changes. A denied
  // reservation can still publish budget notices without changing the holder row.
  const { scope: oldKind, companyId: _company, businessId: _business, ...holder } = current.value;
  const ownership = oldKind === undefined && mailWake && !mailWake.first.scope && scope.scope === 'business' ? { businessId: scope.businessId } : scope;
  const value = { ...holder, ...ownership, grantVersion, ...(roleInput && {
    relationVersion: roleInput.relationVersion, settingsVersion: roleInput.settingsVersion }) };
  const admission: TransactionReader = {
    company: tx.company, commitSequence: tx.commitSequence, findReceipt: key => tx.findReceipt(key),
    readRow: ref => ref.domain === currentRef.domain && ref.id === currentRef.id
      ? { version: current.version, value } : tx.readRow(ref),
  };
  const decision = admitWorkRound(admission, budget, round, estimate);
  if ('paused' in decision) return;
  tx.apply(decision.changes);
  if (!decision.admitted) return;
  let defaultWorkspace: WorkspaceRef | undefined;
  const mail = available(db, round.role).filter(message => {
    if (!isDeepStrictEqual(mailScope(tx, round.role, message), scope)) return false;
    // A historical selector can be archived. Its own wake uses only current non-group duties.
    if (roleInput && message.messageId !== mailWake?.first.messageId && !matchesMailGroup(tx, round.role, scope, message, roleInput)) return false;
    const selected = placedMailWorkspace(db, tx, round.role, message) ?? (defaultWorkspace ??= seatWorkspace(db, tx, round.role, scope));
    return isDeepStrictEqual(selected, workspace);
  });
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
  if (marker && mail.some(message => mailWakesRole(db, round.role, message)))
    put(tx, mailWakeupRef(round.role), { ...marker.value, status: 'inRound' });
  return intent;
}

// The terminal ingestion path supplies the triggering letter, never a letter that
// was picked up on the side. Explicit groups keep the triggering audience.
export function terminalMail(tx: TransactionReader, intent: MailIntent, messageId: string, body: string) {
  const { role } = intent.round;
  const sender = asMember(role);
  const origin = intent.occurrence ? undefined :
    tx.readRow({ domain: 'conversations.message', id: intent.causeId })?.value as Message<'wire'> | undefined;
  if (!intent.occurrence && origin?.conversationId !== intent.conversationId) throw new Error('Missing triggering letter');
  const snapshot = origin && tx.readRow(membershipVersionRef(origin.conversationId, origin.memberVersion))?.value as MembershipSnapshot | undefined;
  const legacy = tx.readRow(membershipRef(intent.conversationId));
  const membership = snapshot ? { version: snapshot.memberVersion, value: snapshot } :
    legacy && { version: legacy.version, value: legacy.value as ConversationMembership };
  const recipients = membership?.value.kind ? addressedMembers(membership.value, sender) : origin?.sender.kind === 'role' && origin.sender.subjectId !== role.roleId
    ? [{ ...tx.company, roleId: origin.sender.subjectId }] : [];
  return sendMessage({ method: 'conversation.send', protocolMajor: 1, target: tx.company, commandId: intent.commandId,
    params: { conversationId: intent.conversationId, workspace: intent.workspace, ...(intent.scope ?? {}), causeKind: origin ? 'message' : 'action',
      causeId: intent.causeId, messageId, recipients, body } }, {
    workspace: intent.workspace, sender, commitSequence: tx.commitSequence, ...(membership && { membership }),
    hasRole: recipient => !!tx.readRow({ domain: 'organization.role', id: recipient.roleId }),
  }).changes;
}

export function occupancyStatus(snapshot: CompanySnapshot, role: RoleAddress): OccupancyStatus<'wire'> {
  const reader = { readRow: (ref: RowRef) => snapshot.rows.find(item => item.ref.domain === ref.domain && item.ref.id === ref.id)?.row };
  const { current } = occupancyOf(reader, role, false);
  const attempt = typeof current?.attemptId === 'string'
    ? reader.readRow(attemptRef(current.attemptId))?.value as RoundAttempt<'wire'> | undefined : undefined;
  const { paused } = dispatchStatus(reader, role);
  return placementStatus(reader, { commitSequence: snapshot.watermark, role, paused, ...(attempt && { attempt }) });
}

export const occupancyAssembly: EngineAssembly = {
  groups: [{ operations: { 'occupancy.status': operations['occupancy.status'] }, validate: getValidator() }],
  readers: { async *'occupancy.status'(request, context) {
    const role = request.target as RoleAddress;
    const snapshot = await context.company(role.companyId).read({ domains: ['occupancy.current', 'occupancy.attempt', 'occupancy.dispatch'] });
    yield occupancyStatus(snapshot, role);
  } },
};
