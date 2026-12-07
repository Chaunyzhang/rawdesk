import { resumeEvidenceReportVersion } from '@rawdesk/contracts/session-resume';
import { posix } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type RecipientReceipt } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import type { OriginalSource, RoundAttempt } from '@rawdesk/contracts/round';
import { rejectRound, settleRound } from '@rawdesk/command-runtime/admit-round';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink, type BudgetPort, type DriverReport } from '@rawdesk/command-runtime/round-ports';
import { agentName, failureBody, organizationName, openReminder } from '@rawdesk/owner-inbox/system-messages';
import type { SourceKey } from '@rawdesk/memory/originals';
import { messageSource } from './message-source.js';
import { record } from '@rawdesk/owner-inbox/item';
import { observeProviderRequest, observeProviderSession, publicForm, closeProviderRequests } from './provider-requests.js';
import { advanceMailPosition, attemptRef, deliveryRef, inputRef, intentRef, put, refreshWake, requeueUnsentMail, type MailIntent } from './wake.js';

type Report = Exclude<DriverReport, D.DriverCheckpoint> | D.RoundOpenedV2 | D.FormPending | D.SubagentReport | D.UsageReport;
export const batchRef = (promptId: string) => ({ domain: 'execution.mailBatch', id: promptId });
export type MailBatch = { target: D.VendorRoundRef; promptId: string; messageIds: [string, ...string[]] };

export function sameVendorRound(a: D.VendorRoundRef, b: D.VendorRoundRef) {
  return isDeepStrictEqual(a.round, b.round) && a.vendorSessionId === b.vendorSessionId &&
    a.vendorConnectionGeneration === b.vendorConnectionGeneration &&
    (!a.vendorRoundId || !b.vendorRoundId || a.vendorRoundId === b.vendorRoundId);
}
const legacySchemas = {
  'driver.roundOpened': 'RoundOpened', 'driver.openRejected': 'OpenRoundRejected',
  'driver.accepted': 'VendorAccepted', 'driver.consumed': 'InputConsumed',
  'driver.cancelReady': 'CancelReady', 'driver.vendorReply': 'VendorReply',
  'driver.activity': 'RoundActivity', 'driver.toolProgress': 'ToolProgress', 'driver.usage': 'DriverUsage', 'driver.toolResult': 'ToolResult',
  'driver.approvalPending': 'ApprovalPending', 'driver.terminal': 'RoundTerminal',
};
const reportSchemas = { ...legacySchemas, 'driver.roundOpenedV2': 'RoundOpenedV2', 'driver.formPending': 'FormPending',
  'driver.meterReading': 'UsageReport', 'driver.subagent': 'SubagentReport' } satisfies Record<Report['kind'], string>;

export const driverHandshakeAck: D.DriverHandshakeACK = { kind: 'driver.handshakeAck', reportVersions: {
  ...Object.fromEntries(Object.keys(legacySchemas).map(kind => [kind, 1])), 'driver.controlResponse': 1,
  'driver.checkpoint': 1, 'driver.approvalPending': 2, 'driver.toolResult': 2, 'driver.terminal': 2,
} };

// The legacy control loop installs its live handle on driver.roundOpened.
// Register this advertisement with the typed session/control path.
export const harnessHandshakeAck: D.DriverHandshakeACK = { kind: 'driver.handshakeAck', reportVersions: {
  ...driverHandshakeAck.reportVersions, 'driver.roundOpenedV2': resumeEvidenceReportVersion, 'driver.formPending': 1, 'driver.subagent': 1,
  'driver.commandCapabilities': 1, 'driver.accountState': 1, 'driver.meterReading': 1, 'driver.speechDraft': 1,
} };

// The command versions belong to the connection that supplied the checkpoint.
export function hostCommandVersions(link: AuthenticatedRoundLink, checkpoint: D.DriverCheckpoint, report: D.CommandCapabilities) {
  if (!getValidator('#/definitions/CommandCapabilities')(report) || checkInboundHeader(link, report.header) ||
      checkInboundHeader(link, checkpoint.header) || report.driverLaunchId !== checkpoint.driverLaunchId ||
      !isDeepStrictEqual(report.tree, checkpoint.tree)) throw new InvalidDriverReport('Wrong host command capabilities');
  return report.commandVersions;
}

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

export function resolveInvalidReport(tx: WriteTransaction, id: string, body?: string) {
  const ref = { domain: 'owner-inbox.item', id: invalidReportItemId(id) };
  const notice = tx.readRow(ref)?.value;
  if (notice?.status === 'open') put(tx, ref, { ...notice, status: 'resolved', ...(body && { body }) });
}

function notifyFailure(tx: WriteTransaction, intent: MailIntent, permit: D.RoundPermit<'wire'>, failure: D.TerminalFailure, sourceRef: string) {
  const { binding } = permit;
  const { role, attemptId } = intent.round;
  const kind = 'execution.' + failure.code;
  const itemId = failure.code === 'VENDOR_ERROR' ? JSON.stringify([kind, attemptId]) :
    JSON.stringify([kind, 'account', binding.accountRef]);
  const driverId = intent.launchProfile?.account?.registration.driverId;
  const body = failureBody(kind, organizationName(tx, 'role', role.roleId) ?? '这个岗位', agentName(tx, binding.accountRef, driverId));
  const item = { itemId, kind, sourceId: sourceRef, body, sourceRole: role, conversationId: intent.conversationId,
    ...readExecutionScope(role.worldId, binding), status: 'open' as const, visibility: 'owner' as const };
  const details = { ...failure, attemptId, accountRef: binding.accountRef };
  tx.apply(failure.code === 'VENDOR_ERROR' ? record(tx, { ...item, details }) : openReminder(tx, item, details));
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
  const batch = tx.readRow(batchRef(report.vendorRequestId))?.value as MailBatch | undefined;
  if (batch && !sameVendorRound(batch.target, report.target))
    throw new InvalidDriverReport('Input batch belongs to another vendor round');
  const sent = batch?.messageIds ?? intent.messageIds;
  if (!batch) {
    // The host chooses the first prompt ID. Subsequent observations of this open
    // must identify that same prompt, even when it reports letters separately.
    const ref = { domain: 'execution.openInput', id: attemptId };
    const known = tx.readRow(ref);
    if (known && known.value.vendorRequestId !== report.vendorRequestId) throw new InvalidDriverReport('Original input request changed');
    if (!known) put(tx, ref, { vendorRequestId: report.vendorRequestId });
  }
  for (const id of new Set(report.messageIds)) {
    const ref = deliveryRef(id, role.roleId);
    const binding = tx.readRow(inputRef(ref))?.value;
    if (!sent.includes(id) || binding?.attemptId !== attemptId || binding.promptId !== batch?.promptId)
      throw new InvalidDriverReport('Input confirmation belongs to another attempt');
    const delivery = tx.readRow(ref)!.value as RecipientReceipt;
    if (delivery.status !== 'consumed' && (consumed || delivery.status === 'pending')) {
      put(tx, ref, { ...delivery, status: consumed ? 'consumed' : 'received', commitSequence: tx.commitSequence });
    }
  }
  if (consumed) advanceMailPosition(db, tx, role);
  if (batch) return attempt.inputState;
  const states = intent.messageIds.map(id => tx.readRow(deliveryRef(id, role.roleId))!.value.status);
  const inputState = states.every(state => state === 'consumed') ? 'consumed' :
    states.every(state => state !== 'pending') ? 'vendorAccepted' : attempt.inputState;
  return inputState;
}

function original(tx: WriteTransaction, intent: MailIntent, attempt: RoundAttempt<'wire'>, report: Report,
  sourceRef: string, kind: 'action' | 'result' | 'reply', body: string, occurredAtMs: number, activity?: D.ActivityDetail, replyTo?: SourceKey) {
  const toolId = 'toolCallId' in report ? report.toolCallId : null;
  const identity = [intent.round.attemptId, kind, sourceRef, toolId];
  if (report.kind === 'driver.formPending') identity.push(report.kind, report.vendorRequestId);
  if (report.kind === 'driver.subagent') {
    identity.push(report.kind, JSON.stringify(report.child), report.event);
    if (report.requestId) identity.push(report.requestId);
  }
  const sourceId = JSON.stringify(identity);
  const owner = readExecutionScope(intent.round.role.worldId, attempt.binding);
  const source: OriginalSource<'wire'> = { ...(attempt.binding.scope && owner), sourceId, originalRef: sourceRef, commandId: intent.commandId, causeId: intent.causeId,
    holder: attempt.binding.execution, round: intent.round, settingsVersion: attempt.binding.settingsVersion };
  // A final reply has a round source and an owner-chat projection, with no mail delivery.
  const ref = { domain: 'execution.finalEvidence', id: sourceId };
  const record = { ...source, kind, body, ...(activity && { activity }), ...(owner.scope === 'business' ? { businessId: owner.businessId } : owner),
    ...(replyTo && { replyTo }), conversationId: kind === 'reply' ? 'owner/' + intent.round.role.roleId : intent.conversationId, occurredAtMs };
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

// Run on Task-5's world writer. The authenticated driver supplies its tree
// separately from the report. EngineLink.deliver completes only after COMMIT.
export function ingestReport(db: DatabaseSync, tx: WriteTransaction, budget: BudgetPort & Partial<Pick<import('@rawdesk/command-runtime/pricing-ports').PricingPort, 'recordMeter'>>,
  link: AuthenticatedRoundLink, tree: D.TreeRef, report: Report, occurredAtMs = Date.now()): D.ReportACK {
  if (!report || typeof report !== 'object') throw new InvalidDriverReport('Invalid driver report');
  const { header, ...wireFact } = report;
  if (link.local.deviceId !== tx.world.deviceId || link.local.instanceId !== tx.world.instanceId)
    throw new Error('Invalid driver connection');
  if (checkInboundHeader(link, header) || !Object.hasOwn(reportSchemas, report.kind) ||
      !getValidator('#/definitions/' + reportSchemas[report.kind])(report)) throw new InvalidDriverReport('Invalid driver report');
  // A vendor is asking about a tool. Only the world ledger decides whether an approval is pending.
  const fact = wireFact.kind === 'driver.approvalPending' ? { ...wireFact, kind: 'driver.toolRequest' } :
    wireFact.kind === 'driver.formPending' ? publicForm(wireFact) : wireFact;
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
    // An in-flight host can replay a receipt written before the request indexes existed.
    if ((report.kind === 'driver.accepted' || report.kind === 'driver.consumed') &&
        !tx.readRow(batchRef(report.vendorRequestId)) && !tx.readRow({ domain: 'execution.openInput', id }) &&
        report.messageIds.every(messageId => intent.messageIds.includes(messageId)))
      put(tx, { domain: 'execution.openInput', id }, { vendorRequestId: report.vendorRequestId });
    if (report.kind === 'driver.approvalPending')
      observeProviderRequest(tx, intent, report, JSON.stringify([id, 'action', report.sourceRef, report.toolCallId]));
    return ack(Number(previous.value.commitSequence));
  }
  const reservation = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value;
  const permit = reservation.permit as D.RoundPermit<'wire'>;
  if ('target' in report) {
    if (!send.identity || attempt.state === 'released' || !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId }))
      throw new InvalidDriverReport('No consumed permit for this driver report');
    const ref = { domain: 'execution.vendorRound', id };
    const target = tx.readRow(ref)?.value as D.VendorRoundRef | undefined;
    if (target && !sameVendorRound(target, report.target))
      throw new InvalidDriverReport('Vendor round mismatch');
    if (!target || (!target.vendorRoundId && report.target.vendorRoundId)) put(tx, ref, report.target);
  }
  if ('session' in report) observeProviderSession(tx, id, tree, report.session);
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
    case 'driver.roundOpenedV2':
      if (report.openRequestId !== intent.intentId || header.requestId === intent.intentId ||
          !isDeepStrictEqual(report.runtime.execution, link.peer) || report.runtime.accountRef !== permit.binding.accountRef ||
          report.runtime.accountConfigVersion !== permit.binding.accountConfigVersion)
        throw new InvalidDriverReport('Wrong original open or account');
      confirmWorkspaceIdentity(tx, intent.workspace, report.workspaceIdentity);
      break;
    case 'driver.accepted':
    case 'driver.consumed':
      inputState = recordInput(db, tx, intent, attempt, report);
      break;
    case 'driver.cancelReady':
      break;
    case 'driver.vendorReply':
      observeProviderRequest(tx, intent, report);
      original(tx, intent, attempt, report, report.sourceRef, 'result', JSON.stringify(fact), occurredAtMs, { kind: 'vendorEvent' });
      break;
    case 'driver.meterReading':
      if (report.usage.reading.consumptionId !== permit.consumptionId || !budget.recordMeter)
        throw new InvalidDriverReport('Meter does not address the original consumption');
      tx.apply(budget.recordMeter(tx, report.usage));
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
    case 'driver.approvalPending': {
      const actionId = original(tx, intent, attempt, report, report.sourceRef, 'action', JSON.stringify(fact), occurredAtMs);
      observeProviderRequest(tx, intent, report, actionId);
      break;
    }
    case 'driver.formPending': {
      const body = JSON.stringify(publicForm(report).fields.map(field => field.kind === 'secret'
        ? { fieldId: field.fieldId, status: '待处理' } : field));
      original(tx, intent, attempt, report, report.sourceRef, 'action', body, occurredAtMs, { kind: 'vendorEvent' });
      observeProviderRequest(tx, intent, report);
      break;
    }
    case 'driver.subagent':
      original(tx, intent, attempt, report, report.sourceRef, 'action', JSON.stringify(fact), occurredAtMs,
        { kind: 'subagent', taskId: report.child.taskId });
      if (report.event === 'approvalPending') observeProviderRequest(tx, intent, report);
      break;
    case 'driver.terminal':
      if (attempt.terminalSourceId && attempt.terminalSourceId !== report.sourceRef) throw new InvalidDriverReport('Conflicting terminal evidence');
      if (report.reading && report.reading.consumptionId !== permit.consumptionId) throw new InvalidDriverReport('Wrong usage consumption');
      if (attempt.terminalSourceId) {
        const source = tx.readRow({ domain: 'execution.finalEvidence', id: JSON.stringify([id, 'result', report.sourceRef, null]) });
        if (source && !isDeepStrictEqual(receiptParts(JSON.parse(String(source.value.body))).base, base))
          throw new InvalidDriverReport('Conflicting terminal evidence');
      }
      if (!attempt.terminalSourceId) {
        tx.apply(settleRound(tx, budget, permit.consumptionId, report));
        original(tx, intent, attempt, report, report.sourceRef, 'result', JSON.stringify(fact), occurredAtMs);
        tx.apply({ rows: closeProviderRequests(db, tx, intent.round.attemptId, occurredAtMs) });
        if (report.error) notifyFailure(tx, intent, permit, report.error, report.sourceRef);
        if (report.finalText !== undefined) {
          original(tx, intent, attempt, report, report.sourceRef, 'reply', report.finalText, occurredAtMs, undefined,
            intent.occurrence ? undefined : messageSource(db, tx.world, intent.causeId));
        }
        if (tx.readRow({ domain: 'occupancy.current', id: intent.round.role.roleId })?.value.attemptId === id)
          refreshWake(db, tx, intent.round.role);
      }
      break;
    default:
      throw new Error('Unsupported driver report');
  }
  if (report.kind === 'driver.terminal' || report.kind === 'driver.openRejected') {
    resolveInvalidReport(tx, id);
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
  put(tx, receipt, { fact: base, header, ...(Object.keys(extra).length && { extra }), occurredAtMs, commitSequence: tx.commitSequence });
  return ack(tx.commitSequence);
}
