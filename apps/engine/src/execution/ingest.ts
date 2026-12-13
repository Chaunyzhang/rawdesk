import { posix } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type RecipientReceipt, type RoleAddress } from '@rawdesk/contracts/base';
import type { MessageDelivery } from '@rawdesk/contracts/intervention';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import type * as D from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import type { OriginalSource, RoundAttempt } from '@rawdesk/contracts/round';
import { rejectRound, settleRound } from '@rawdesk/command-runtime/admit-round';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkInboundHeader, type AuthenticatedRoundLink, type BudgetPort, type DriverReport } from '@rawdesk/command-runtime/round-ports';
import { agentName, failureBody, organizationName, openReminder } from '@rawdesk/owner-inbox/system-messages';
import type { SourceKey } from '@rawdesk/memory/originals';
import { messageSource } from './message-source.js';
import { readSummary, summaryRef } from '@rawdesk/occupancy/handoff';
import { handoffInputRef, placementRef } from '@rawdesk/occupancy/attempt';
import { record } from '@rawdesk/owner-inbox/item';
import { endedRoundMeterSession, observeProviderRequest, observeProviderSession, publicForm, closeProviderRequests } from './provider-requests.js';
import { recordVendorTurn } from './vendor-turn.js';
import { clearUnsent } from './unsent-streak.js';
import { recordMcpServers } from './role-mcp.js';
import { attemptRef, batchRef, deliveryRef, inputRef, intentRef, openInputRef, put, refreshWake, requeueUnsentMail,
  type FrozenLetterState, type MailIntent, type RoundBatch } from './wake.js';

type Report = Exclude<DriverReport, D.DriverCheckpoint> | D.RoundOpenedV2 | D.FormPending | D.SubagentReport | D.UsageReport | D.VendorTurnReport;
export { batchRef };
export type MailBatch = { target: D.VendorRoundRef; promptId: string; messageIds: [string, ...string[]] };

export function sameVendorRound(a: D.VendorRoundRef, b: D.VendorRoundRef) {
  return isDeepStrictEqual(a.round, b.round) && a.vendorSessionId === b.vendorSessionId &&
    a.vendorConnectionGeneration === b.vendorConnectionGeneration &&
    (!a.vendorRoundId || !b.vendorRoundId || a.vendorRoundId === b.vendorRoundId);
}
const reportSchemas = {
  'driver.roundOpenedV2': 'RoundOpenedV2', 'driver.openRejected': 'OpenRoundRejected',
  'driver.accepted': 'VendorAccepted', 'driver.consumed': 'InputConsumed',
  'driver.cancelReady': 'CancelReady', 'driver.vendorReply': 'VendorReply',
  'driver.activity': 'RoundActivity', 'driver.toolProgress': 'ToolProgress', 'driver.usage': 'DriverUsage', 'driver.toolResult': 'ToolResult',
  'driver.approvalPending': 'ApprovalPending', 'driver.formPending': 'FormPending',
  'driver.meterReading': 'UsageReport', 'driver.subagent': 'SubagentReport', 'driver.terminal': 'RoundTerminal',
  'driver.vendorTurn': 'VendorTurnReport',
} satisfies Record<Report['kind'], string>;

export class InvalidDriverReport extends Error {
  override readonly name = 'InvalidDriverReport';
}
export const invalidReportItemId = (attemptId: string) => JSON.stringify(['execution.invalidReport', attemptId]);

export function resolveInvalidReport(tx: WriteTransaction, id: string, body?: string) {
  const ref = { domain: 'owner-inbox.item', id: invalidReportItemId(id) };
  const notice = tx.readRow(ref)?.value;
  if (notice?.status === 'open') put(tx, ref, { ...notice, status: 'resolved', ...(body && { body }) });
}

function notifyFailure(tx: WriteTransaction, intent: MailIntent, permit: D.RoundPermit, failure: D.TerminalFailure, sourceRef: string) {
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

function readBatchLetterState(tx: TransactionReader, role: RoleAddress, attemptId: string,
  batch: RoundBatch | undefined, messageId: string): FrozenLetterState | undefined {
  const frozen = batch?.letters?.[messageId];
  if (frozen?.state === 'consumed') return frozen;
  const live = tx.readRow(roundDeliveryRef(messageId, role))?.value as MessageDelivery | undefined;
  if (live && isDeepStrictEqual(live.message.role, role) && (!live.round || live.round.attemptId === attemptId)) {
    return {
      state: live.state === 'queued' ? 'dispatching' : live.state,
      ...(live.evidenceRef ? { evidenceRef: live.evidenceRef } : frozen?.evidenceRef && { evidenceRef: frozen.evidenceRef }),
    };
  }
  if (frozen) return frozen;
  const receipt = tx.readRow(deliveryRef(messageId, role.roleId))?.value as { status?: string } | undefined;
  if (receipt?.status === 'consumed') return { state: 'consumed' };
  if (receipt?.status === 'received') return { state: 'vendorAccepted' };
}

function recordInput(tx: WriteTransaction, intent: MailIntent, attempt: RoundAttempt,
  report: D.VendorAccepted | D.InputConsumed,
  ended = Boolean(attempt.terminalSourceId) || attempt.state === 'terminated' || attempt.state === 'needsReconciliation') {
  const consumed = report.kind === 'driver.consumed';
  const { role, attemptId } = intent.round;
  const batch = tx.readRow(batchRef(report.vendorRequestId))?.value as RoundBatch | undefined;
  if (batch && (!batch.target || !sameVendorRound(batch.target, report.target)))
    throw new InvalidDriverReport('Input batch belongs to another vendor round');
  if (batch?.sendEvidence?.state === 'notSent')
    throw new InvalidDriverReport('Input batch was marked notSent');
  const openRef = openInputRef(attemptId);
  const open = !batch ? tx.readRow(openRef)?.value as RoundBatch | undefined : undefined;
  if (open && open.vendorRequestId !== report.vendorRequestId)
    throw new InvalidDriverReport('Original input request changed');
  const sent = batch?.messageIds ?? open?.messageIds ?? intent.messageIds;
  const currentBatch = batch ?? open;
  const letters: Record<string, FrozenLetterState> = { ...currentBatch?.letters };
  for (const id of sent) {
    if (!letters[id]) {
      const state = readBatchLetterState(tx, role, attemptId, currentBatch, id);
      if (state) letters[id] = state;
    }
  }
  for (const id of new Set(report.messageIds)) {
    const ref = deliveryRef(id, role.roleId);
    const binding = tx.readRow(inputRef(ref))?.value;
    const frozenState = letters[id]?.state;
    const alreadyDeletedConsumed = !binding && frozenState === 'consumed';
    if (!sent.includes(id) || (!alreadyDeletedConsumed && (binding?.attemptId !== attemptId || binding.promptId !== batch?.promptId)))
      throw new InvalidDriverReport('Input confirmation belongs to another attempt');
    if (!alreadyDeletedConsumed) {
      const delivery = tx.readRow(ref)?.value as RecipientReceipt | undefined;
      if (!delivery) {
        if (frozenState !== 'consumed') throw new InvalidDriverReport('Missing delivery receipt for input confirmation');
      } else if (delivery.status !== 'consumed' && (consumed || delivery.status === 'pending')) {
        const reading = { readRound: intent.round, readMode: batch ? 'insert' : 'start', commitSequence: tx.commitSequence };
        if (consumed) put(tx, { domain: 'conversations.readInput', id: ref.id }, reading);
        put(tx, ref, { ...delivery, status: consumed ? 'consumed' : 'received', ...(consumed && reading), commitSequence: tx.commitSequence });
      }
    }
    if (frozenState !== 'consumed') {
      const reconcile = ended || Boolean(currentBatch?.vendorReply);
      letters[id] = {
        state: consumed ? 'consumed' : reconcile ? 'needsReconciliation' : 'vendorAccepted',
        evidenceRef: consumed ? report.evidenceRef : letters[id]?.evidenceRef ?? report.evidenceRef,
      };
    }
  }

  if (batch) {
    const nextBatch: RoundBatch = {
      ...batch,
      vendorRequestId: report.vendorRequestId,
      ...(Object.keys(letters).length && { letters }),
    };
    if (!isDeepStrictEqual(batch, nextBatch)) put(tx, batchRef(report.vendorRequestId), nextBatch);
  } else {
    const nextOpen: RoundBatch = {
      vendorRequestId: report.vendorRequestId,
      target: report.target,
      messageIds: [...sent],
      letters,
    };
    if (!isDeepStrictEqual(open, nextOpen)) put(tx, openRef, nextOpen);
  }
  if (batch) return attempt.inputState;
  const states = intent.messageIds.map(id => {
    if (letters[id]) return letters[id].state;
    const status = tx.readRow(deliveryRef(id, role.roleId))?.value.status as string | undefined;
    return status === 'consumed' ? 'consumed' : status === 'received' ? 'vendorAccepted' : 'dispatching';
  });
  if (states.length && states.every(state => state === 'consumed')) return 'consumed';
  if (states.some(state => state === 'consumed' || state === 'vendorAccepted' || state === 'needsReconciliation')) return 'vendorAccepted';
  return attempt.inputState;
}

function original(tx: WriteTransaction, intent: MailIntent, attempt: RoundAttempt, report: Report,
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
  const source: OriginalSource = { ...owner, sourceId, originalRef: sourceRef, commandId: intent.commandId, causeId: intent.causeId,
    holder: attempt.binding.execution, round: intent.round, settingsVersion: attempt.binding.settingsVersion };
  // A final reply has a round source and an owner-chat projection, with no mail delivery.
  const ref = { domain: 'execution.finalEvidence', id: sourceId };
  const speech = activity?.kind === 'speech' && !activity.parentToolCallId && !activity.taskId && body.length > 0;
  const record = { ...source, kind, body, ...(activity && { activity }), ...owner,
    ...(replyTo && { replyTo }), conversationId: kind === 'reply' || speech ? 'owner/' + intent.round.role.roleId : intent.conversationId, occurredAtMs };
  const previous = tx.readRow(ref);
  if (previous) {
    if (!isDeepStrictEqual(previous.value, { ...record, occurredAtMs: previous.value.occurredAtMs }))
      throw new InvalidDriverReport('Conflicting final source');
  } else {
    put(tx, ref, record);
    if (speech && !attempt.terminalSourceId) put(tx, { domain: 'execution.lastSpeech', id: intent.round.attemptId }, { sourceId });
    if (kind !== 'reply') {
      tx.apply({ rows: [{ ref: { domain: 'memory.roundSource', id: sourceId }, expectedVersion: 0, next: { version: 1, value: source } }] });
    }
  }
  return sourceId;
}

// Run on Task-5's world writer. The authenticated driver supplies its tree
// separately from the report. EngineLink.deliver completes only after COMMIT.
// A successor's first input is a system step. Once the round that claimed it has delivered it, it is removed.
function clearFirstInput(tx: WriteTransaction, round: D.RoundRef) {
  const head = tx.readRow(placementRef(round.role))?.value;
  if (typeof head?.handoffId !== 'string') return;
  const ref = handoffInputRef(head.handoffId);
  const row = tx.readRow(ref);
  if (row?.value.attemptId === round.attemptId) tx.apply({ deletes: [{ ref, expectedVersion: row.version }] });
}

// Reports that show the outgoing Agent is writing. An open before input does not count.
const writing = new Set(['driver.cancelReady', 'driver.activity', 'driver.toolResult', 'driver.toolProgress', 'driver.approvalPending',
  'driver.formPending', 'driver.subagent', 'driver.vendorReply']);

// A summary handoff follows its round's own reports. The first terminal decides it, whether or not writing was seen.
function summaryReport(tx: WriteTransaction, intent: MailIntent, attempt: RoundAttempt, report: Report) {
  const found = readSummary(tx, intent.round.role);
  const summary = found?.summary;
  if (!summary || summary.attemptId !== intent.round.attemptId || summary.outcome) return;
  if (report.kind === 'driver.terminal') {
    if (attempt.terminalSourceId) return;
    const last = tx.readRow({ domain: 'execution.lastSpeech', id: intent.round.attemptId })?.value.sourceId;
    const reply = typeof last === 'string' ? tx.readRow({ domain: 'execution.finalEvidence', id: last })?.value.body as string : report.finalText;
    const outcome = report.state === 'completed' ? (reply?.trim() ? { reply } : { reason: 'emptyReply' as const }) :
      report.state === 'interrupted' ? { reason: 'interrupted' as const } :
      { reason: report.error?.code === 'ACCOUNT_LOGIN_REQUIRED' ? 'accountOffline' as const : 'roundFailed' as const };
    put(tx, summaryRef(intent.round.role), { ...summary, outcome });
  } else if (summary.phase === 'opening' && writing.has(report.kind)) put(tx, summaryRef(intent.round.role), { ...summary, phase: 'writing' });
}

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
  const attempt = tx.readRow(attemptRef(id))?.value as RoundAttempt | undefined;
  const send = tx.readRow({ domain: 'execution.send', id })?.value;
  if (!attempt || !intent || !send || !isDeepStrictEqual(attempt.binding.execution, link.peer) ||
      !isDeepStrictEqual(tree, intent.tree) ||
      ('target' in report && !isDeepStrictEqual(report.target.round, intent.round)))
    throw new InvalidDriverReport('Report does not address this original send');
  const receipt = { domain: 'execution.report', id: JSON.stringify([id, header.requestId]) };
  const previous = tx.readRow(receipt);
  const ack = (commitSequence: number): D.ReportACK => ({ kind: 'driver.reportAck', commitSequence,
    header: { ...header, sender: link.local, receiver: link.peer } });
  if (previous) {
    if (!isDeepStrictEqual(fact, previous.value.fact)) {
      throw new InvalidDriverReport('Conflicting replayed report');
    }
    if (report.kind === 'driver.approvalPending')
      observeProviderRequest(tx, intent, report, JSON.stringify([id, 'action', report.sourceRef, report.toolCallId]));
    return ack(Number(previous.value.commitSequence));
  }
  const reservation = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value;
  const permit = reservation.permit as D.RoundPermit;
  if ('target' in report) {
    if (!send.identity || attempt.state === 'released' || !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId }))
      throw new InvalidDriverReport('No consumed permit for this driver report');
    const ref = { domain: 'execution.vendorRound', id };
    const target = tx.readRow(ref)?.value as D.VendorRoundRef | undefined;
    if (target && !sameVendorRound(target, report.target))
      throw new InvalidDriverReport('Vendor round mismatch');
    if (!target || (!target.vendorRoundId && report.target.vendorRoundId)) put(tx, ref, report.target);
  }
  // A turn the CLI started after this round ended can come from the host that serves the next round on the same tree.
  const session = report.kind === 'driver.vendorTurn' ? endedRoundMeterSession(tx, link, report) ?? report.session
    : 'session' in report ? report.session : undefined;
  if (session) observeProviderSession(tx, id, tree, session);
  let inputState = attempt.inputState;
  let nextState = attempt.state;
  if (report.kind !== 'driver.terminal' && report.kind !== 'driver.openRejected' && report.kind !== 'driver.vendorReply' &&
      (nextState === 'starting' || (nextState === 'needsReconciliation' && reservation.state === 'reserved'))) {
    const holder = tx.readRow({ domain: 'occupancy.current', id: intent.round.role.roleId })?.value;
    if (holder?.attemptId === id && holder.occupancyGeneration === intent.round.occupancyGeneration &&
        holder.sessionId === intent.round.sessionId) nextState = 'inRound';
  }
  const inputEnded = Boolean(attempt.terminalSourceId) || nextState === 'terminated' || nextState === 'needsReconciliation';
  if (intent.summary) summaryReport(tx, intent, attempt, report);
  switch (report.kind) {
    case 'driver.openRejected':
      tx.apply(rejectRound(tx, { permit, header: send.header as D.FrameHeader }, report));
      requeueUnsentMail(tx, intent);
      break;
    case 'driver.roundOpenedV2':
      if (report.openRequestId !== intent.intentId || header.requestId === intent.intentId ||
          !isDeepStrictEqual(report.runtime.execution, link.peer) || report.runtime.accountRef !== permit.binding.accountRef ||
          report.runtime.accountConfigVersion !== permit.binding.accountConfigVersion)
        throw new InvalidDriverReport('Wrong original open or account');
      confirmWorkspaceIdentity(tx, intent.workspace, report.workspaceIdentity);
      {
        const ref = { domain: 'execution.switchResume', id: intent.round.role.roleId };
        const switched = tx.readRow(ref);
        if (switched?.value.opening === id) tx.apply({ deletes: [{ ref, expectedVersion: switched.version }] });
      }
      if (report.settings?.mcpServers) recordMcpServers(tx, intent.round, report.settings.mcpServers);
      // An adopted turn has no input to wait for: the vendor already took it, as the turn's ID shows.
      if (intent.vendorTurn) inputState = 'consumed';
      // Opening a mail or occurrence round shows dispatch works again; summary and adopted turns do not count.
      if (!intent.summary && !intent.vendorTurn) clearUnsent(tx, intent.round.role);
      break;
    case 'driver.accepted':
    case 'driver.consumed':
      inputState = recordInput(tx, intent, attempt, report, inputEnded);
      break;
    case 'driver.cancelReady':
      break;
    case 'driver.vendorTurn':
      recordVendorTurn(tx, intent, report);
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
        if (source && !isDeepStrictEqual(JSON.parse(String(source.value.body)), fact))
          throw new InvalidDriverReport('Conflicting terminal evidence');
      }
      if (!attempt.terminalSourceId) {
        tx.apply(settleRound(tx, budget, permit.consumptionId, report));
        original(tx, intent, attempt, report, report.sourceRef, 'result', JSON.stringify(fact), occurredAtMs);
        tx.apply({ rows: closeProviderRequests(db, tx, intent.round.attemptId, occurredAtMs) });
        if (report.error) notifyFailure(tx, intent, permit, report.error, report.sourceRef);
        const last = tx.readRow({ domain: 'execution.lastSpeech', id })?.value.sourceId;
        if (typeof last === 'string') {
          put(tx, { domain: 'execution.roundReplyLink', id }, { sourceId: last, holder: attempt.binding.execution, roleId: intent.round.role.roleId });
        } else if (report.finalText !== undefined) {
          const replyTo = intent.occurrence || intent.summary || intent.vendorTurn ? undefined : messageSource(db, tx.world, intent.causeId);
          original(tx, intent, attempt, report, report.sourceRef, 'reply', report.finalText, occurredAtMs, undefined, replyTo);
        }
        if (tx.readRow({ domain: 'occupancy.current', id: intent.round.role.roleId })?.value.attemptId === id)
          refreshWake(db, tx, intent.round.role);
      }
      break;
    default:
      throw new Error('Unsupported driver report');
  }
  if (report.kind === 'driver.terminal' || inputState === 'consumed' || inputState === 'vendorAccepted') clearFirstInput(tx, intent.round);
  if (report.kind === 'driver.terminal' || report.kind === 'driver.openRejected') {
    resolveInvalidReport(tx, id);
  } else if (report.kind !== 'driver.vendorReply') {
    if (nextState !== attempt.state || inputState !== attempt.inputState)
      put(tx, attemptRef(id), { ...attempt, state: nextState, ...(inputState !== undefined && { inputState }) });
  }
  put(tx, receipt, { fact, header, occurredAtMs, commitSequence: tx.commitSequence });
  return ack(tx.commitSequence);
}
