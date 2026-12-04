import { posix } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type Message, type RecipientReceipt } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import type { OriginalSource, RoundAttempt } from '@rawdesk/contracts/round';
import { rejectRound, settleRound } from '@rawdesk/command-runtime/admit-round';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink, type BudgetPort, type DriverReport } from '@rawdesk/command-runtime/round-ports';
import { membershipRef, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { record } from '@rawdesk/owner-inbox/item';
import { advanceMailPosition, attemptRef, deliveryRef, inputRef, intentRef, put, refreshWake, requeueUnsentMail, type MailIntent } from './wake.js';

type Report = Exclude<DriverReport, D.DriverCheckpoint>;
const reportSchemas = {
  'driver.roundOpened': 'RoundOpened', 'driver.openRejected': 'OpenRoundRejected',
  'driver.accepted': 'VendorAccepted', 'driver.consumed': 'InputConsumed',
  'driver.cancelReady': 'CancelReady', 'driver.vendorReply': 'VendorReply',
  'driver.activity': 'RoundActivity', 'driver.toolProgress': 'ToolProgress', 'driver.usage': 'DriverUsage', 'driver.toolResult': 'ToolResult',
  'driver.approvalPending': 'ApprovalPending', 'driver.terminal': 'RoundTerminal',
} satisfies Record<Report['kind'], string>;

export const driverHandshakeAck: D.DriverHandshakeACK = { kind: 'driver.handshakeAck', reportVersions: {
  ...Object.fromEntries(Object.keys(reportSchemas).map(kind => [kind, 1])), 'driver.controlResponse': 1,
  'driver.checkpoint': 1, 'driver.approvalPending': 2, 'driver.toolResult': 2, 'driver.terminal': 2,
} };

// Keep the common receipt readable on a downgrade, including an ACK lost during handoff.
function receiptParts(fact: { kind: string }) {
  const base = { ...fact } as Record<string, unknown>;
  const extra: Record<string, unknown> = {};
  const fields = fact.kind === 'driver.toolRequest' ? ['toolName', 'input'] : fact.kind === 'driver.toolResult' ? ['activity'] :
    fact.kind === 'driver.terminal' ? ['activityVersion'] : [];
  for (const field of fields) if (Object.hasOwn(base, field)) {
    extra[field] = base[field];
    delete base[field];
  }
  return { base, extra };
}

export class InvalidDriverReport extends Error {}
export const invalidReportItemId = (attemptId: string) => JSON.stringify(['execution.invalidReport', attemptId]);

function notifyFailure(tx: WriteTransaction, intent: MailIntent, permit: D.RoundPermit<'wire'>, failure: D.TerminalFailure, sourceRef: string) {
  const { binding } = permit;
  const label = '账号 ' + binding.accountRef;
  const bodies = { ACCOUNT_LOGIN_REQUIRED: label + ' 需要在官方程序中重新登录。',
    ACCOUNT_QUOTA_EXHAUSTED: label + ' 的额度已用完。', VENDOR_ERROR: '厂商执行失败。' };
  const kind = 'execution.' + failure.code;
  const itemId = JSON.stringify([kind, intent.round.attemptId]);
  tx.apply(record(tx, { itemId, kind, sourceId: sourceRef, body: bodies[failure.code] + '厂商回报：' + failure.vendorReason,
    sourceRole: intent.round.role, conversationId: intent.conversationId, ...readExecutionScope(intent.round.role.companyId, binding),
    status: 'open', visibility: 'owner' }));
}

// A repeated reference must still resolve to the directory the holder previously
// identified. Persist the device's lossless IDs alongside the execution evidence.
export function confirmWorkspaceIdentity(tx: WriteTransaction, selected: D.WorkspaceRef, observed: D.ResolvedWorkspace) {
  const key = (workspace: D.WorkspaceRef) => JSON.stringify([workspace.ownerDeviceId, workspace.rootId,
    posix.normalize(workspace.relativePath).replace(/\/$/, '') || '.']);
  const id = key(selected);
  if (id !== key(observed.workspace)) throw new InvalidDriverReport('Wrong workspace reference');
  const ref = { domain: 'execution.workspaceIdentity', id };
  const prior = tx.readRow(ref);
  if (prior && (prior.value.volumeId !== observed.volumeId || prior.value.fileId !== observed.fileId))
    throw new InvalidDriverReport('Workspace directory identity changed');
  if (!prior) put(tx, ref, observed);
}

function recordInput(db: DatabaseSync, tx: WriteTransaction, intent: MailIntent, attempt: RoundAttempt<'wire'>,
  report: D.VendorAccepted | D.InputConsumed) {
  const consumed = report.kind === 'driver.consumed';
  const { role, attemptId } = intent.round;
  for (const id of new Set(report.messageIds)) {
    const ref = deliveryRef(id, role.roleId);
    if (!intent.messageIds.includes(id) || tx.readRow(inputRef(ref))?.value.attemptId !== attemptId)
      throw new InvalidDriverReport('Input confirmation belongs to another attempt');
    const delivery = tx.readRow(ref)!.value as RecipientReceipt;
    if (delivery.status !== 'consumed' && (consumed || delivery.status === 'pending')) {
      put(tx, ref, { ...delivery, status: consumed ? 'consumed' : 'received', commitSequence: tx.commitSequence });
    }
  }
  const states = intent.messageIds.map(id => tx.readRow(deliveryRef(id, role.roleId))!.value.status);
  const inputState = states.every(state => state === 'consumed') ? 'consumed' :
    states.every(state => state !== 'pending') ? 'vendorAccepted' : attempt.inputState;
  if (consumed) advanceMailPosition(db, tx, role);
  return inputState;
}

function original(tx: WriteTransaction, intent: MailIntent, attempt: RoundAttempt<'wire'>, report: Report,
  sourceRef: string, kind: 'action' | 'result' | 'reply', body: string, occurredAtMs: number, activity?: D.ActivityDetail) {
  const toolId = 'toolCallId' in report ? report.toolCallId : null;
  const sourceId = JSON.stringify([intent.round.attemptId, kind, sourceRef, toolId]);
  const owner = readExecutionScope(intent.round.role.companyId, attempt.binding);
  const source: OriginalSource<'wire'> = { ...(attempt.binding.scope && owner), sourceId, originalRef: sourceRef, commandId: intent.commandId, causeId: intent.causeId,
    holder: attempt.binding.execution, round: intent.round, settingsVersion: attempt.binding.settingsVersion };
  // Replies are already collected from their committed mailbox row. Its immutable
  // context lets the collector resolve the reply without collecting a second source.
  const ref = { domain: kind === 'reply' ? 'execution.mailSource' : 'execution.finalEvidence', id: sourceId };
  const record = { ...source, kind, body, ...(activity && { activity }), ...(owner.scope === 'business' ? { businessId: owner.businessId } : owner),
    conversationId: intent.conversationId, occurredAtMs };
  const previous = tx.readRow(ref);
  if (previous) {
    if (!isDeepStrictEqual(previous.value, { ...record, occurredAtMs: previous.value.occurredAtMs }))
      throw new InvalidDriverReport('Conflicting final source');
  } else {
    put(tx, ref, record);
    if (kind !== 'reply') put(tx, { domain: 'memory.roundSource', id: sourceId }, source);
  }
  return sourceId;
}

function reply(tx: WriteTransaction, intent: MailIntent, body: string, messageId: string) {
  const role = intent.round.role;
  const letter = tx.readRow({ domain: 'conversations.message', id: intent.causeId })!.value as Message<'wire'>;
  const membership = tx.readRow(membershipRef(letter.conversationId));
  const recipients = letter.sender.kind === 'role' && letter.sender.subjectId !== role.roleId
    ? [{ ...tx.company, roleId: letter.sender.subjectId }] : [];
  const { changes } = sendMessage({ method: 'conversation.send', protocolMajor: 1, target: tx.company, commandId: intent.commandId,
    params: { conversationId: letter.conversationId, workspace: intent.workspace, ...(intent.scope ?? {}), causeKind: 'message', causeId: letter.messageId,
      messageId, recipients, body } }, { workspace: intent.workspace, sender: { ...tx.company, kind: 'role', subjectId: role.roleId },
    hasRole: recipient => !!tx.readRow({ domain: 'organization.role', id: recipient.roleId }),
    commitSequence: tx.commitSequence,
    ...(membership && { membership: { version: membership.version, value: membership.value as ConversationMembership } }) });
  // The reply is available on the recipient's next wake from explicitly addressed mail.
  tx.apply(changes);
}

// Run on Task-5's company writer. The authenticated driver supplies its tree
// separately from the report. EngineLink.deliver completes only after COMMIT.
export function ingestReport(db: DatabaseSync, tx: WriteTransaction, budget: BudgetPort,
  link: AuthenticatedRoundLink, tree: D.TreeRef, report: Report, occurredAtMs = Date.now()): D.ReportACK {
  if (!report || typeof report !== 'object') throw new InvalidDriverReport('Invalid driver report');
  const { header, ...wireFact } = report;
  // A vendor is asking about a tool. Only the company ledger decides whether an approval is pending.
  const fact = wireFact.kind === 'driver.approvalPending' ? { ...wireFact, kind: 'driver.toolRequest' } : wireFact;
  if (link.local.deviceId !== tx.company.deviceId || link.local.instanceId !== tx.company.instanceId)
    throw new Error('Invalid driver connection');
  if (checkInboundHeader(link, header) || !Object.hasOwn(reportSchemas, report.kind) ||
      !getValidator('#/definitions/' + reportSchemas[report.kind])(report)) throw new InvalidDriverReport('Invalid driver report');
  const id = 'target' in report ? report.target.round.attemptId : report.attemptId;
  const intent = tx.readRow(intentRef(id))?.value as MailIntent | undefined;
  const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt<'wire'> | undefined;
  const send = tx.readRow({ domain: 'execution.send', id })?.value;
  if (!attempt || !intent || !send || !isDeepStrictEqual(attempt.binding.execution, link.peer) ||
      !isDeepStrictEqual(tree, intent.tree) ||
      ('target' in report && !isDeepStrictEqual(report.target.round, intent.round)))
    throw new InvalidDriverReport('Report does not address this original send');
  const receipt = { domain: 'execution.report', id: JSON.stringify([id, header.requestId]) };
  const previous = tx.readRow(receipt);
  const ack = (commitSequence: number): D.ReportACK => ({ kind: 'driver.reportAck', commitSequence,
    header: { ...header, sender: link.local, receiver: link.peer } });
  const { base, extra } = receiptParts(fact);
  if (previous) {
    const saved = receiptParts(previous.value.fact as typeof fact);
    const savedExtra = previous.value.extra as typeof extra | undefined ?? saved.extra;
    if (!isDeepStrictEqual(base, saved.base) ||
        (Object.keys(extra).length && Object.keys(savedExtra).length && !isDeepStrictEqual(extra, savedExtra))) {
      throw new InvalidDriverReport('Conflicting replayed report');
    }
    return ack(Number(previous.value.commitSequence));
  }
  const reservation = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value;
  const permit = reservation.permit as D.RoundPermit<'wire'>;
  if ('target' in report) {
    if (!send.identity || attempt.state === 'released' || !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId }))
      throw new InvalidDriverReport('No consumed permit for this driver report');
    const ref = { domain: 'execution.vendorRound', id };
    const target = tx.readRow(ref)?.value as D.VendorRoundRef | undefined;
    if (target && (target.vendorConnectionGeneration !== report.target.vendorConnectionGeneration ||
        target.vendorSessionId !== report.target.vendorSessionId ||
        (target.vendorRoundId && report.target.vendorRoundId && target.vendorRoundId !== report.target.vendorRoundId)))
      throw new InvalidDriverReport('Vendor round mismatch');
    if (!target || (!target.vendorRoundId && report.target.vendorRoundId)) put(tx, ref, report.target);
  }
  let inputState = attempt.inputState;
  switch (report.kind) {
    case 'driver.openRejected':
      tx.apply(rejectRound(tx, { permit, header: send.header as D.FrameHeader }, report));
      requeueUnsentMail(tx, intent);
      break;
    case 'driver.roundOpened':
      if (header.requestId !== intent.intentId || !isDeepStrictEqual(report.tree, tree)) throw new InvalidDriverReport('Wrong open response');
      confirmWorkspaceIdentity(tx, intent.workspace, report.workspaceIdentity);
      break;
    case 'driver.accepted':
    case 'driver.consumed':
      inputState = recordInput(db, tx, intent, attempt, report);
      break;
    case 'driver.cancelReady':
      break;
    case 'driver.vendorReply':
      original(tx, intent, attempt, report, report.sourceRef, 'result', JSON.stringify(fact), occurredAtMs, { kind: 'vendorEvent' });
      break;
    case 'driver.usage':
      if (report.reading.consumptionId !== permit.consumptionId) throw new InvalidDriverReport('Wrong usage consumption');
      tx.apply(budget.correct(tx, report.reading));
      break;
    case 'driver.toolProgress': {
      const { reading } = report;
      const ref = { domain: 'execution.toolProgress', id: JSON.stringify([id, reading.toolCallId ? 'tool' : 'task', reading.toolCallId ?? reading.taskId]) };
      const prior = tx.readRow(ref)?.value as { reading: D.ToolProgressReading; commitSequence: number } | undefined;
      if (prior && prior.reading.sourceSequence >= reading.sourceSequence) return ack(prior.commitSequence);
      put(tx, ref, { round: intent.round, reading, commitSequence: tx.commitSequence });
      return ack(tx.commitSequence);
    }
    case 'driver.activity':
      original(tx, intent, attempt, report, report.sourceRef, 'action', report.body, occurredAtMs, report.activity);
      break;
    case 'driver.toolResult':
      original(tx, intent, attempt, report, report.sourceRef, 'result', report.body, occurredAtMs,
        report.activity ?? { kind: 'toolResult', toolCallId: report.toolCallId });
      break;
    case 'driver.approvalPending':
      original(tx, intent, attempt, report, report.sourceRef, 'action', JSON.stringify(fact), occurredAtMs);
      break;
    case 'driver.terminal':
      if (attempt.terminalSourceId && attempt.terminalSourceId !== report.sourceRef) throw new InvalidDriverReport('Conflicting terminal evidence');
      if (report.reading && report.reading.consumptionId !== permit.consumptionId) throw new InvalidDriverReport('Wrong usage consumption');
      if (!attempt.terminalSourceId) {
        tx.apply(settleRound(tx, budget, permit.consumptionId, report));
        original(tx, intent, attempt, report, report.sourceRef, 'result', JSON.stringify(fact), occurredAtMs);
        if (report.error) notifyFailure(tx, intent, permit, report.error, report.sourceRef);
        if (report.finalText !== undefined) {
          const replyId = original(tx, intent, attempt, report, report.sourceRef, 'reply', report.finalText, occurredAtMs);
          reply(tx, intent, report.finalText, replyId);
        }
        refreshWake(db, tx, intent.round.role);
      }
      break;
    default:
      throw new Error('Unsupported driver report');
  }
  if (report.kind === 'driver.terminal' || report.kind === 'driver.openRejected') {
    const ref = { domain: 'owner-inbox.item', id: invalidReportItemId(id) };
    const notice = tx.readRow(ref);
    if (notice?.value.status === 'open') put(tx, ref, { ...notice.value, status: 'resolved' });
  } else if (report.kind !== 'driver.vendorReply') {
    let state = attempt.state;
    if (state === 'starting' || (state === 'needsReconciliation' && reservation.state === 'reserved')) {
      const holder = tx.readRow({ domain: 'occupancy.current', id: intent.round.role.roleId })?.value;
      if (holder?.attemptId === id && holder.occupancyGeneration === intent.round.occupancyGeneration &&
          holder.sessionId === intent.round.sessionId) state = 'inRound';
    }
    if (state !== attempt.state || inputState !== attempt.inputState)
      put(tx, attemptRef(id), { ...attempt, state, ...(inputState !== undefined && { inputState }) });
  }
  put(tx, receipt, { fact: base, ...(Object.keys(extra).length && { extra }), occurredAtMs, commitSequence: tx.commitSequence });
  return ack(tx.commitSequence);
}
