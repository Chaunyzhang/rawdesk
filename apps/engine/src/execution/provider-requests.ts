import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { approvalFor, approvalIdFor, approvalRef } from '@rawdesk/approvals/decision';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import { consumeManagedAction, interceptManagedAction, refreshManagedApproval, type LiveManagedAction } from '@rawdesk/command-runtime/managed-action';
import type { DomainChanges, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { ActionResult, ApprovalDecision, ManagedAction } from '@rawdesk/contracts/approval';
import { readExecutionScope } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import { checkExecutionFrame, type ExecutionFrame, type FormAnswer, type LiveExecution, type Reconciliation,
  type SendEvidence } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import type { InterruptReceipt } from '@rawdesk/contracts/intervention';
import { interruptCommandRef, interruptRef } from '@rawdesk/occupancy/interrupt';
import { record } from '@rawdesk/owner-inbox/item';
import { grantRef } from '@rawdesk/privacy/grant';
import { attemptRef, intentRef, put, reconnectRef, type MailIntent } from './wake.js';

type Form = Omit<D.FormPending, 'header'>;
type RequestRow = {
  attemptId: string;
  actionId?: string;
  toolCallId?: string;
  parameterDigest?: string;
  child?: D.SubagentRef;
  form?: Form;
  closed?: Pick<D.VendorReply, 'outcome' | 'sourceRef'>;
  answer?: Pick<ExecutionFrame, 'header' | 'session' | 'target'> & { receipt?: SendEvidence };
};
const requestRef = (id: string, requestId: string) =>
  ({ domain: 'execution.providerRequest', id: JSON.stringify([id, requestId]) });
const sessionRef = (id: string) => ({ domain: 'execution.hostSession', id });
const formItemId = (id: string) => JSON.stringify(['execution.formPending', id]);

export function publicForm<T extends Form>(form: T): T {
  return { ...form, fields: form.fields.map(field => field.kind === 'secret'
    ? { kind: field.kind, fieldId: field.fieldId, label: field.fieldId } : field) };
}

export function observeProviderSession(tx: WriteTransaction, id: string, tree: D.TreeRef, session: D.HostSession) {
  if (!equal(session.tree, tree)) throw new Error('Wrong provider tree');
  const ref = sessionRef(id);
  const prior = tx.readRow(ref)?.value as D.HostSession | undefined;
  if (equal(prior, session)) return;
  if (prior && (session.vendorInstanceId !== prior.vendorInstanceId ||
      tx.readRow(reconnectRef(id))?.value.driverLaunchId !== session.driverLaunchId))
    throw new Error('Wrong provider session');
  put(tx, ref, session);
}

function resolvedForm(tx: TransactionReader, id: string) {
  const ref = { domain: 'owner-inbox.item', id: formItemId(id) };
  const row = tx.readRow(ref);
  return row?.value.status === 'open' ? [{ ref, expectedVersion: row.version, next: { version: row.version + 1,
    value: { ...row.value, status: 'resolved' } } }] : [];
}

type Change = NonNullable<DomainChanges['rows']>[number];

// All compound IDs for an attempt sort between its first comma and closing bracket in the existing primary key.
function attemptKeys(attemptId: string): [string, string] {
  const key = JSON.stringify([attemptId]);
  return [key.slice(0, -1) + ',', key];
}

export function closeProviderRequests(db: DatabaseSync, tx: TransactionReader, attemptId: string, nowMs: number): Change[] {
  const rows: Change[] = [];
  const requests = db.prepare(`SELECT id, value_json ->> '$.actionId' AS action, json_type(value_json,'$.form') AS form
    FROM current_rows WHERE domain='execution.providerRequest' AND id>=? AND id<?`).all(...attemptKeys(attemptId));
  for (const request of requests) {
    if (request.form) rows.push(...resolvedForm(tx, String(request.id)));
    if (typeof request.action === 'string') {
      const id = approvalIdFor(request.action);
      if (tx.readRow(approvalRef(id))) rows.push(...(refreshManagedApproval(tx, id, () => undefined, nowMs).rows ?? []));
    }
  }
  return rows;
}

// Index the original observation; the approval, decision and consumption still belong to the action ledger.
export function observeProviderRequest(tx: WriteTransaction, intent: MailIntent,
  report: D.ApprovalPending | D.FormPending | D.VendorReply | D.SubagentReport, actionId?: string) {
  const { attemptId } = intent.round;
  const requestId = report.kind === 'driver.subagent' ? report.requestId : report.vendorRequestId;
  if (!requestId) throw new Error('Missing original provider request');
  const ref = requestRef(attemptId, requestId);
  const previous = tx.readRow(ref)?.value as RequestRow | undefined;
  const entry = { ...previous, attemptId };
  switch (report.kind) {
    case 'driver.subagent':
      if (entry.form || (entry.child && !equal(entry.child, report.child))) throw new Error('Conflicting child request');
      entry.child = report.child;
      break;
    case 'driver.approvalPending':
      if (entry.form || (entry.actionId && (entry.actionId !== actionId || entry.parameterDigest !== report.parameterDigest ||
          entry.toolCallId !== report.toolCallId))) throw new Error('Conflicting permission request');
      Object.assign(entry, { actionId, parameterDigest: report.parameterDigest, toolCallId: report.toolCallId });
      break;
    case 'driver.formPending': {
      const { header, ...fields } = report;
      const form = publicForm(fields);
      if (entry.actionId || entry.child || (entry.form && !equal(entry.form, form))) throw new Error('Conflicting form request');
      entry.form = form;
      const attempt = tx.readRow(attemptRef(attemptId))!.value as RoundAttempt<'wire'>;
      if (!previous?.form && !entry.closed && !attempt.terminalSourceId && attempt.state !== 'terminated') {
        const body = form.fields.map(field => field.kind === 'secret' ? field.fieldId + '（待处理）' :
          field.label + (field.options ? '（' + field.options.map(o => o.label).join('、') + '）' : '')).join('\n');
        tx.apply(record(tx, { ...readExecutionScope(tx.company.companyId, attempt.binding), itemId: formItemId(ref.id),
          kind: 'execution.formPending', sourceId: report.sourceRef, sourceRole: intent.round.role,
          conversationId: intent.conversationId, status: 'open', visibility: 'owner', body }));
      }
      break;
    }
    case 'driver.vendorReply':
      if (entry.closed?.outcome !== 'acknowledged')
        entry.closed = { outcome: report.outcome, sourceRef: report.sourceRef };
      if (entry.form) tx.apply({ rows: resolvedForm(tx, ref.id) });
      if (entry.actionId && tx.readRow(approvalRef(approvalIdFor(entry.actionId))))
        tx.apply(refreshManagedApproval(tx, approvalIdFor(entry.actionId), () => undefined));
      break;
  }
  if (!equal(previous, entry)) put(tx, ref, entry);
}

type ReplyRequest = D.ApprovalPending | D.FormPending;
export function currentRoundLink(tx: TransactionReader, attemptId: string, link: AuthenticatedRoundLink) {
  const reconnect = tx.readRow(reconnectRef(attemptId));
  const header = reconnect ? (reconnect.value.identity as TreeIdentityReport | undefined)?.header :
    tx.readRow({ domain: 'execution.send', id: attemptId })?.value.header as D.FrameHeader | undefined;
  return header?.engineLaunchId === link.engineLaunchId && header.connectionGeneration === link.connectionGeneration;
}

function originalRequest(tx: WriteTransaction, link: AuthenticatedRoundLink, session: D.HostSession, request: ReplyRequest) {
  const { target, vendorRequestId } = request;
  const { round } = target;
  const ref = requestRef(round.attemptId, vendorRequestId);
  const entry = tx.readRow(ref)?.value as RequestRow | undefined;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt<'wire'> | undefined;
  const holder = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
  if (!entry || entry.closed || !intent || !attempt || !equal(attempt.binding.round, round) || attempt.terminalSourceId ||
      !['inRound', 'waitingOwner'].includes(attempt.state) || holder?.attemptId !== round.attemptId ||
      holder.sessionId !== round.sessionId || holder.occupancyGeneration !== round.occupancyGeneration ||
      tx.readRow({ domain: 'occupancy.interrupt', id: round.attemptId }) ||
      link.local.instanceId !== tx.company.instanceId || link.local.deviceId !== tx.company.deviceId ||
      !currentRoundLink(tx, round.attemptId, link) ||
      !equal(link.peer, intent.execution) || !equal(session, tx.readRow(sessionRef(round.attemptId))?.value) ||
      !equal(target, tx.readRow({ domain: 'execution.vendorRound', id: round.attemptId })?.value))
    throw new Error('Provider request is no longer live on this round');
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value.permit as D.RoundPermit<'wire'>;
  return { ref, entry, intent, permit };
}

function checkedReply(link: AuthenticatedRoundLink, requestId: string, live: LiveExecution) {
  const frame: ExecutionFrame = { kind: 'harness.execute', header: { protocolMajor: 1, requestId,
    sender: link.local, receiver: link.peer, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration },
    session: live.session, target: live.target, permit: live.permit, intent: live.intent,
    originalRequestId: live.originalRequestId, parameterDigest: live.parameterDigest };
  const error = checkExecutionFrame({ ...link, local: link.peer, peer: link.local }, frame, live);
  if (error) throw new Error(error);
  return { frame, live };
}

// The host supplies its still-pending form. Only the reference goes to its protected credential resolver.
export function takeFormReply(tx: WriteTransaction, link: AuthenticatedRoundLink, form: D.FormPending, requestId: string, answers: FormAnswer[]) {
  const { header, ...observed } = form;
  const { ref, entry, intent, permit } = originalRequest(tx, link, form.session, form);
  if (!equal(publicForm(observed), entry.form)) throw new Error('Form differs from original request');
  if (entry.answer && entry.answer.receipt?.state !== 'notSent') return;
  const fields = new Set<string>();
  const selected = new Map(intent.credentials);
  for (const answer of answers) {
    if (fields.has(answer.fieldId)) throw new Error('Duplicate answer field');
    fields.add(answer.fieldId);
    if (answer.credentialRef !== undefined) {
      const { businessId, execution } = permit.binding;
      const grant = businessId && tx.readRow(grantRef({ businessId, execution, credentialRef: answer.credentialRef }));
      if (!grant || grant.value.granted !== true || grant.version !== selected.get(answer.credentialRef))
        throw new Error('Credential reference is not authorized for the original request');
    }
  }
  const reply = checkedReply(link, requestId, { header: { requestId }, session: form.session, target: form.target, permit,
    originalRequestId: form.vendorRequestId, parameterDigest: form.parameterDigest, form, intent: { kind: 'formReply', answers } });
  if (form.fields.some(field => field.kind === 'secret' && !fields.has(field.fieldId))) return;
  put(tx, ref, { ...entry, answer: { header: reply.frame.header, session: form.session, target: form.target } });
  return reply;
}

export function recordProviderReply(tx: WriteTransaction, frame: ExecutionFrame, receipt: SendEvidence) {
  const ref = requestRef(frame.target.round.attemptId, frame.originalRequestId);
  const row = tx.readRow(ref)?.value as RequestRow | undefined;
  if (!row?.answer || !equal(row.answer.header, frame.header) || !equal(row.answer.session, frame.session) ||
      !equal(row.answer.target, frame.target)) throw new Error('Wrong provider reply');
  const valid = frame.intent.kind === 'formReply' ? row.form?.parameterDigest === frame.parameterDigest :
    frame.intent.kind === 'permissionReply' && row.actionId === frame.intent.actionId && row.toolCallId === frame.intent.toolCallId &&
    row.parameterDigest === frame.parameterDigest && equal(row.child, frame.intent.child);
  if (!valid) throw new Error('Wrong provider request');
  const prior = row.answer.receipt;
  if (equal(prior, receipt) || prior?.state === 'vendorAccepted') return;
  if (prior?.state === 'notSent') throw new Error('Conflicting provider reply receipt');
  put(tx, ref, { ...row, answer: { ...row.answer, receipt } });
  if (row.form && receipt.state === 'vendorAccepted') tx.apply({ rows: resolvedForm(tx, ref.id) });
}

// Called in the company writer with the holder's fresh observation of the operation and its exact target.
// Commit the returned authority before handing the frame to the trusted session.
export function takePermissionReply(tx: WriteTransaction, link: AuthenticatedRoundLink, session: D.HostSession,
  request: D.ApprovalPending, liveAction: LiveManagedAction, child: D.SubagentRef | undefined, requestId: string, nowMs: number) {
  const { ref, entry, intent, permit } = originalRequest(tx, link, session, request);
  const { binding } = liveAction;
  const { actionId, originalAction } = binding;
  if (entry.actionId !== actionId || entry.parameterDigest !== request.parameterDigest || entry.toolCallId !== request.toolCallId ||
      binding.parameterDigest !== request.parameterDigest || !equal(entry.child, child) || !equal(originalAction.round, request.target.round) ||
      originalAction.sourceId !== actionId || originalAction.originalRef !== request.sourceRef ||
      originalAction.commandId !== intent.commandId || originalAction.causeId !== intent.causeId ||
      originalAction.settingsVersion !== permit.binding.settingsVersion || !equal(originalAction.holder, link.peer) ||
      !equal(binding.mailbox.role, request.target.round.role) || binding.mailbox.conversationId !== intent.conversationId ||
      !equal(readExecutionScope(tx.company.companyId, binding), readExecutionScope(tx.company.companyId, permit.binding)) ||
      !equal(binding.execution, link.peer) || !equal(binding.request, { kind: 'vendor', target: request.target,
        vendorRequestId: request.vendorRequestId, toolCallId: request.toolCallId })) throw new Error('Permission differs from original action');
  if (entry.answer && entry.answer.receipt?.state !== 'notSent') return;

  const live = { header: { requestId }, permit, session, target: request.target, originalRequestId: request.vendorRequestId,
    parameterDigest: request.parameterDigest };
  const tool = { kind: 'permissionReply' as const, actionId, toolCallId: request.toolCallId, ...(child && { child }) };
  function claim(authority: LiveExecution) {
    const reply = checkedReply(link, requestId, authority);
    put(tx, ref, { ...entry, answer: { header: reply.frame.header, session, target: request.target } });
    return reply;
  }
  const fromRequest = (basis: 'expired' | 'invalid' | 'notListed') => claim({ ...live,
    intent: { ...tool, basis, decision: basis === 'notListed' ? 'allow' : 'deny' }, permission: { basis, request, ...(child && { child }) } });
  const approvalId = approvalIdFor(actionId);
  const lookup = (_tx: unknown, id: string) => id === actionId ? liveAction : undefined;
  if (!tx.readRow(approvalRef(approvalId))) {
    if (nowMs >= binding.expiresAtMs) return fromRequest('expired');
    const opened = interceptManagedAction(tx, liveAction, nowMs);
    if (!opened) return fromRequest('notListed');
    tx.apply(opened.changes);
    return;
  }
  tx.apply(refreshManagedApproval(tx, approvalId, lookup, nowMs));
  const { value } = approvalFor(tx, approvalId);
  if (value.state === 'pending' || value.consumptionId) return;
  if (value.state === 'expired') return fromRequest('expired');
  if (!value.decisionId || (value.state !== 'approved' && value.state !== 'rejected')) return fromRequest('invalid');
  const decision = tx.readRow({ domain: 'approvals.decision', id: value.decisionId })!.value as ApprovalDecision;
  const action = tx.readRow({ domain: 'approvals.action', id: actionId })!.value as ManagedAction<'wire'>;
  const permission = { basis: 'ownerDecision' as const, binding: action.binding, decision, nowMs, ...(child && { child }) };
  if (decision.outcome === 'rejected') return claim({ ...live, permission,
    intent: { ...tool, basis: permission.basis, decision: 'deny', decisionId: decision.decisionId } });
  const role = request.target.round.role;
  const used = consumeManagedAction({ commit: (_cmd, _source, run) => run(tx) }, {
    protocolMajor: 1, method: 'approvals.consume', target: tx.company, commandId: requestId,
    params: { approvalId, decisionId: decision.decisionId } }, { source: link.peer, principal: 'role',
    subjectId: role.roleId, sourceGeneration: request.target.round.occupancyGeneration }, lookup, () => nowMs);
  if (!used.dispatch) return;
  return claim({ ...live, permission: { ...permission, consumption: used.dispatch.consumption },
    intent: { ...tool, basis: permission.basis, decision: 'allow', decisionId: decision.decisionId } });
}

type Finding = Pick<Reconciliation, 'state' | 'sourceRef'>;
function requestFinding(db: DatabaseSync, tx: TransactionReader, params: HarnessRequest<'actions.reconcile'>['params'],
  attempt: RoundAttempt<'wire'>, intent: MailIntent): Finding | undefined {
  const { round, originalRequestId, actionId } = params;
  const entry = tx.readRow(requestRef(round.attemptId, originalRequestId))?.value as RequestRow | undefined;
  if (actionId) {
    const action = tx.readRow({ domain: 'approvals.action', id: actionId })?.value as ManagedAction<'wire'> | undefined;
    if (!action || !equal(action.binding.originalAction.round, round)) return;
    const request = action.binding.request;
    if ((request.kind === 'session' ? request.requestId : request.vendorRequestId) !== originalRequestId ||
        (entry?.actionId && entry.actionId !== actionId)) return;
    const approval = approvalFor(tx, approvalIdFor(actionId)).value;
    const result = tx.readRow({ domain: 'approvals.result', id: actionId })?.value as ActionResult | undefined;
    if (result) return { state: result.state, sourceRef: result.evidenceRef ?? JSON.stringify(['approvals.result', actionId]) };
    if (approval.consumptionId) return { state: 'unknown', sourceRef: approval.consumptionId };
    if (approval.state === 'rejected' || approval.state === 'expired' || approval.state === 'targetChanged' ||
        approval.state === 'requestClosed' || entry?.closed || attempt.terminalSourceId)
      return { state: 'notApplied', sourceRef: approval.decisionId ?? entry?.closed?.sourceRef ?? attempt.terminalSourceId ?? approval.approvalId };
    return { state: 'pending', sourceRef: approval.approvalId };
  }
  if (originalRequestId === intent.intentId) {
    if (attempt.terminalSourceId) return { state: 'confirmed', sourceRef: attempt.terminalSourceId };
    const noticeId = JSON.stringify(['execution.invalidReport', round.attemptId]);
    const notice = tx.readRow({ domain: 'owner-inbox.item', id: noticeId });
    if (attempt.state === 'released') {
      const hold = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value;
      const interrupt = tx.readRow(interruptRef(round.attemptId))?.value as InterruptReceipt | undefined;
      const sourceRef = typeof hold.rejectedRequestId === 'string' ? hold.rejectedRequestId :
        interrupt?.commandId ?? (notice ? noticeId : intent.intentId);
      return { state: 'notApplied', sourceRef };
    }
    if (attempt.state === 'needsReconciliation' || attempt.state === 'terminated') return { state: 'unknown', ...(notice && { sourceRef: noticeId }) };
    return { state: 'pending' };
  }
  if (tx.readRow(interruptCommandRef(round.role, originalRequestId))?.value.attemptId === round.attemptId) {
    const receipt = tx.readRow(interruptRef(round.attemptId))!.value as InterruptReceipt;
    if (receipt.cancelState === 'withdrawnBeforeSend') return { state: 'notApplied', sourceRef: receipt.commandId };
    if (receipt.cancelState === 'vendorAcknowledged') return { state: 'confirmed', sourceRef: receipt.replyRef! };
    return { state: receipt.cancelState === 'unconfirmed' || receipt.terminal ? 'unknown' : 'pending',
      ...(receipt.replyRef && { sourceRef: receipt.replyRef }) };
  }
  const batch = tx.readRow({ domain: 'execution.mailBatch', id: originalRequestId })?.value as
    { target: D.VendorRoundRef; messageIds: string[]; sendEvidence?: SendEvidence; vendorReply?: Pick<D.VendorReply, 'sourceRef' | 'outcome'> } | undefined;
  const open = tx.readRow({ domain: 'execution.openInput', id: round.attemptId });
  const initial = open ? open.value.vendorRequestId === originalRequestId : !batch && db.prepare(
    `SELECT 1 FROM current_rows WHERE domain='execution.report' AND id>=? AND id<?
     AND value_json ->> '$.fact.vendorRequestId'=? AND value_json ->> '$.fact.kind' IN ('driver.accepted','driver.consumed') LIMIT 1`
  ).get(...attemptKeys(round.attemptId), originalRequestId);
  if (batch || initial) {
    if (batch && !equal(batch.target.round, round)) return;
    if (batch?.sendEvidence?.state === 'notSent') return { state: 'notApplied', sourceRef: batch.sendEvidence.sourceRef };
    const ids = batch?.messageIds ?? intent.messageIds;
    const letters = ids.map(id => tx.readRow({ domain: 'conversations.roundDelivery', id: JSON.stringify([id, round.role.roleId]) })?.value);
    if (letters.length && letters.every(mail => equal(mail?.round, round) && mail?.state === 'consumed'))
      return { state: 'confirmed', sourceRef: String(letters[0]!.evidenceRef) };
    if (batch?.vendorReply || attempt.terminalSourceId || letters.some(mail => mail?.state === 'needsReconciliation'))
      return { state: 'unknown', sourceRef: batch?.vendorReply?.sourceRef ?? attempt.terminalSourceId ?? originalRequestId };
    return { state: 'pending' };
  }
  if (!entry) return;
  if (entry.closed) {
    // A reply settles the vendor request. It does not prove the external tool's result.
    return { state: entry.closed.outcome === 'acknowledged' ? 'confirmed' : 'unknown', sourceRef: entry.closed.sourceRef };
  }
  if (entry.answer?.receipt?.state === 'vendorAccepted') return { state: 'confirmed', sourceRef: entry.answer.receipt.sourceRef };
  return { state: (entry.answer && entry.answer.receipt?.state !== 'notSent') || attempt.terminalSourceId ||
    attempt.state === 'needsReconciliation' || attempt.state === 'terminated' ? 'unknown' : 'pending',
    ...(entry.form && { sourceRef: entry.form.sourceRef }) };
}

const validReconcile = getValidator();
export const reconcileAction = (db: DatabaseSync): CommandHandler<Reconciliation> => ({ decide(tx, wire, caller) {
  const request = wire as HarnessRequest<'actions.reconcile'>;
  const failed = (code: 'INVALID_ARGUMENT' | 'ACCESS_DENIED' | 'INSTANCE_MISMATCH' | 'WRITE_CONFLICT', location: string) =>
    ({ commandId: wire.commandId, status: 'failed', error: { code, location, correlationId: wire.commandId,
      retry: code === 'WRITE_CONFLICT' ? 'reconcileFirst' : code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none' } } as const);
  if (wire.method !== 'actions.reconcile' || !validReconcile(wire)) return failed('INVALID_ARGUMENT', 'params');
  const error = checkHarnessCaller(request, caller);
  if (error) return failed(error === 'INSTANCE_MISMATCH' || error === 'INVALID_ARGUMENT' ? error : 'ACCESS_DENIED', 'source');
  const { round, originalRequestId, actionId, disposition, sourceRef } = request.params;
  if (disposition === 'abandon' && caller.principal !== 'owner') return failed('ACCESS_DENIED', 'params.disposition');
  const ref = attemptRef(round.attemptId);
  const row = tx.readRow(ref);
  const attempt = row?.value as RoundAttempt<'wire'> | undefined;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  if (!row || !attempt || !intent || !equal(attempt.binding.round, round) || !equal(intent.round, round))
    return failed('INVALID_ARGUMENT', 'params.round');
  const finding = requestFinding(db, tx, request.params, attempt, intent);
  if (!finding) return failed('INVALID_ARGUMENT', 'params.originalRequestId');
  const key = { domain: 'execution.reconciliation', id: JSON.stringify([round.attemptId, originalRequestId, actionId ?? null]) };
  const abandoned = tx.readRow(key)?.value.decision as Reconciliation | undefined;
  const result: Reconciliation = { round, originalRequestId, ...(actionId && { actionId }), ...finding };
  if (disposition === 'check') {
    if (sourceRef && sourceRef !== finding.sourceRef && sourceRef !== abandoned?.sourceRef) return failed('INVALID_ARGUMENT', 'params.sourceRef');
    return { status: 'applied', changes: {}, result: abandoned && (finding.state === 'unknown' || finding.state === 'pending') ? abandoned : result };
  }
  if (abandoned) return { status: 'applied', changes: {}, result: abandoned };
  if (finding.state !== 'unknown') return failed('WRITE_CONFLICT', 'reconciliation.state');
  const decision: Reconciliation = { ...result, state: 'abandoned', sourceRef: sourceRef ?? wire.commandId };
  const rows: Change[] = [{ ref: key, expectedVersion: 0, next: { version: 1, value: { decision, externalEffect: finding } as Record<string, unknown> } }];
  if (!actionId && originalRequestId === intent.intentId) {
    rows.push(...closeProviderRequests(db, tx, round.attemptId, Date.now()));
    rows.push({ ref, expectedVersion: row.version, next: { version: row.version + 1, value: { ...attempt, state: 'terminated' } } });
    const itemRef = { domain: 'owner-inbox.item', id: JSON.stringify(['execution.invalidReport', round.attemptId]) };
    const item = tx.readRow(itemRef);
    if (item) rows.push({ ref: itemRef, expectedVersion: item.version, next: { version: item.version + 1,
      value: { ...item.value, status: 'resolved', body: item.value.body + '\n已显式放弃该尝试，外部效果仍待核实。' } } });
  }
  return { status: 'applied', result: decision, changes: { rows, events: [{ eventId: key.id, kind: key.domain, target: round.role,
    commandId: wire.commandId, causeId: originalRequestId, data: { ...decision, externalEffect: finding, subjectId: caller.subjectId } }] } };
} });
