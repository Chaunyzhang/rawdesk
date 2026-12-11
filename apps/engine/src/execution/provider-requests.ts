import { isCredentialKind } from '@rawdesk/privacy/grant';
import { reconcileReservation } from '@rawdesk/budget/settle';
import { revokeSessionTokens, sameInstance } from '@rawdesk/command-runtime/session-caller';
import { closeOccupant } from '@rawdesk/occupancy/close-worker';
import { placementRef } from '@rawdesk/occupancy/attempt';
import { peerId } from '@rawdesk/devices/routes';
import { readWorldTrust } from '@rawdesk/privacy/device-trust';
import { canCarryScopeCredentials, scopedCredentialValue } from './peer-grants.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { approvalFor, approvalIdFor, approvalRef, consume, rules, matchesRule } from '@rawdesk/approvals/decision';
import { checkHarnessCaller, type HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import { currentHandoff, currentWriter } from '@rawdesk/command-runtime/activation';
import { recheckManagedApproval, interceptManagedAction, refreshManagedApproval, retainedRequestLiveness, type LiveManagedAction } from '@rawdesk/command-runtime/managed-action';
import type { DomainChanges, TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { ActionResult, ApprovalDecision, ManagedAction } from '@rawdesk/contracts/approval';
import { localFailure } from '@rawdesk/device-transport/local';
import { readExecutionScope, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import { checkExecutionFrame, type ExecutionFrame, type FormAnswer, type LiveExecution, type Reconciliation,
  type SendEvidence } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import type { InterruptReceipt, MessageDelivery } from '@rawdesk/contracts/intervention';
import { interruptCommandRef, interruptRef } from '@rawdesk/occupancy/interrupt';
import { record } from '@rawdesk/owner-inbox/item';
import { findSubagent } from '@rawdesk/occupancy/subagents';
import { readResource, sameResourceRound } from '@rawdesk/occupancy/live-resources';
import { grantRef } from '@rawdesk/privacy/grant';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { attemptRef, batchRef, hasPendingWake, intentRef, openInputRef, put, reconnectRef, type MailIntent, type RoundBatch } from './wake.js';

type Form = Omit<D.FormPending, 'header'>;
function hostCapabilities(tx: Pick<TransactionReader, 'readRow'>, launchId: string) {
  return tx.readRow({ domain: 'execution.hostCommands', id: launchId })?.value.capabilities as D.DriverCapabilities | undefined;
}
type RequestRow = {
  attemptId: string;
  actionId?: string;
  permissionHeader?: D.FrameHeader;
  toolCallId?: string;
  parameterDigest?: string;
  child?: D.SubagentRef;
  selfWake?: true;
  form?: Form;
  closed?: Pick<D.VendorReply, 'outcome' | 'sourceRef'>;
  answer?: Pick<ExecutionFrame, 'header' | 'session' | 'target'> & { receipt?: SendEvidence };
  // The owner's answer to a question the Agent asked under the permission mode the role chose.
  ownerAnswer?: 'allow' | 'deny';
  ownerChoice?: { optionId?: string; message?: string };
};
const requestRef = (id: string, requestId: string) =>
  ({ domain: 'execution.providerRequest', id: JSON.stringify([id, requestId]) });
const sessionRef = (id: string) => ({ domain: 'execution.hostSession', id });
const pendingHostRef = (id: string) => ({ domain: 'execution.pendingProviderHost', id });
const formItemId = (id: string) => JSON.stringify(['execution.formPending', id]);
const permissionItemId = (id: string) => JSON.stringify(['execution.permissionPending', id]);

export function publicForm<T extends Form>(form: T): T {
  return { ...form, fields: form.fields.map(field => field.kind === 'secret'
    ? { kind: field.kind, fieldId: field.fieldId, label: field.fieldId } : field) };
}

export function currentProviderSession(tx: TransactionReader, id: string) {
  const original = tx.readRow(sessionRef(id))?.value as D.HostSession | undefined;
  const reconnect = tx.readRow(reconnectRef(id))?.value;
  if (!original || !reconnect) return original;
  if (!reconnect.identity || reconnect.hostLost || typeof reconnect.driverLaunchId !== 'string') return;
  return { ...original, driverLaunchId: reconnect.driverLaunchId };
}

const witnessRef = (attemptId: string, driverLaunchId: string) =>
  ({ domain: 'execution.confirmedProviderHost', id: JSON.stringify([attemptId, driverLaunchId]) });

export function rememberProviderHost(tx: WriteTransaction, id: string, launchId: string, tree: D.TreeRef) {
  const ref = witnessRef(id, launchId);
  if (!tx.readRow(ref)) put(tx, ref, { tree });
}

export function replaceProviderHost(tx: WriteTransaction, id: string, tree: D.TreeRef, driverLaunchId: string) {
  const ref = sessionRef(id);
  const original = tx.readRow(ref)?.value as D.HostSession | undefined;
  if (original && !equal(original.tree, tree)) throw Error('Wrong replacement provider tree');
  rememberProviderHost(tx, id, driverLaunchId, tree);
  if (!original) {
    // The first checkpointed report may still be in the outgoing host's queue.
    put(tx, pendingHostRef(id), { tree, driverLaunchId });
    return;
  }
  if (original.driverLaunchId === driverLaunchId) return;
  rememberProviderHost(tx, id, original.driverLaunchId, tree);
  put(tx, ref, { ...original, driverLaunchId });
}

// Checkpoint facts retain the host that witnessed them. This history is never
// used to address a command or establish a currently writable connection.
export function confirmedProviderHost(tx: TransactionReader, id: string, session: D.HostSession) {
  return equal(tx.readRow(witnessRef(id, session.driverLaunchId))?.value.tree, session.tree);
}

export function witnessedProviderSession(tx: TransactionReader, id: string, session: D.HostSession) {
  const prior = tx.readRow(sessionRef(id))?.value as D.HostSession | undefined;
  if (!prior || !equal(prior.tree, session.tree) || prior.vendorInstanceId !== session.vendorInstanceId) return false;
  if (equal(prior, session) || equal(currentProviderSession(tx, id), session)) return true;
  return confirmedProviderHost(tx, id, session);
}

export function observeProviderSession(tx: WriteTransaction, id: string, tree: D.TreeRef, session: D.HostSession) {
  if (!equal(session.tree, tree)) throw new Error('Wrong provider tree');
  const ref = sessionRef(id);
  const prior = tx.readRow(ref)?.value as D.HostSession | undefined;
  if (prior) {
    if (!witnessedProviderSession(tx, id, session)) throw new Error('Wrong provider session');
    return;
  }
  const pending = tx.readRow(pendingHostRef(id))?.value;
  if (pending && (!equal(pending.tree, tree) || !confirmedProviderHost(tx, id, session)))
    throw new Error('Provider session does not match a handshaken host');
  put(tx, ref, pending ? { ...session, driverLaunchId: pending.driverLaunchId } : session);
}

function sameForm(original: Form, observed: Form) {
  return equal({ ...original, session: { ...original.session, driverLaunchId: observed.session.driverLaunchId } }, observed);
}

function resolvedForm(tx: TransactionReader, id: string) {
  return resolvedItem(tx, formItemId(id));
}

function resolvedItem(tx: TransactionReader, itemId: string) {
  const ref = { domain: 'owner-inbox.item', id: itemId };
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

function childCallback(tx: Pick<TransactionReader,'readRow'>, target: D.VendorRoundRef, id: string, entry?: RequestRow) {
  const session = tx.readRow(sessionRef(target.round.attemptId))?.value as D.HostSession | undefined;
  if (!entry?.child || !session || entry.closed) return;
  const child = findSubagent(tx, session, target, entry.child);
  if (!child || !sameResourceRound(child.target, target)) return;
  const pending = readResource(tx, { kind: 'approval', target, requestId: id });
  const occupied = readResource(tx, { kind: 'subagent', target, requestId: child.child.taskId, subagentId: child.subagentId });
  if (!pending || pending.end || pending.resource.subagentId !== child.subagentId || !occupied || occupied.end) return;
  const current = tx.readRow({ domain: 'occupancy.current', id: target.round.role.roleId })?.value;
  if (current?.sessionId !== target.round.sessionId || current.occupancyGeneration !== target.round.occupancyGeneration ||
      typeof current.attemptId !== 'string') return;
  const tree = tx.readRow(intentRef(current.attemptId))?.value.tree;
  return equal(tree, session.tree) ? current.attemptId : undefined;
}

function selfWakeCallback(tx: Pick<TransactionReader, 'readRow'>, target: D.VendorRoundRef, entry?: RequestRow) {
  const session = tx.readRow(sessionRef(target.round.attemptId))?.value as D.HostSession | undefined;
  if (!entry?.selfWake || !session || entry.closed) return;
  if (tx.readRow(reconnectRef(target.round.attemptId))?.value.hostLost || tx.readRow(interruptRef(target.round.attemptId))) return;
  const placement = tx.readRow(placementRef(target.round.role))?.value;
  if (placement?.state === 'pendingHandoff') return;
  const current = tx.readRow({ domain: 'occupancy.current', id: target.round.role.roleId })?.value;
  if (current?.sessionId !== target.round.sessionId || current.occupancyGeneration !== target.round.occupancyGeneration ||
      typeof current.attemptId !== 'string') return;
  const tree = tx.readRow(intentRef(current.attemptId))?.value.tree;
  return equal(tree, session.tree) ? current.attemptId : undefined;
}

function retainedCallback(tx: Pick<TransactionReader, 'readRow'>, target: D.VendorRoundRef, id: string, entry?: RequestRow) {
  return childCallback(tx, target, id, entry) ?? selfWakeCallback(tx, target, entry);
}

export function closeProviderRequests(db: DatabaseSync, tx: TransactionReader, attemptId: string, nowMs: number): Change[] {
  const rows: Change[] = [];
  const requests = db.prepare(`SELECT id, value_json ->> '$.actionId' AS action, json_type(value_json,'$.form') AS form,
    json_type(value_json,'$.selfWake') AS selfWake FROM current_rows WHERE domain='execution.providerRequest' AND id>=? AND id<?`).all(...attemptKeys(attemptId));
  for (const request of requests) {
    if (request.form) rows.push(...resolvedForm(tx, String(request.id)));
    if (typeof request.action === 'string') {
      const live = nativePermission(tx, request.action);
      if ((live && (live.child || request.selfWake)) || liveChildRequest(tx, request.action)) continue;
      rows.push(...resolvedItem(tx, permissionItemId(String(request.id))));
      const id = approvalIdFor(request.action);
      if (tx.readRow(approvalRef(id))) rows.push(...(refreshManagedApproval(tx, id, () => undefined, nowMs).rows ?? []));
    }
  }
  return rows;
}

// A hook-based background subagent (or live post-terminal self-wake) request keeps its card after its round's terminal while live.
export function liveChildRequest(tx: Pick<TransactionReader, 'world' | 'readRow'>, actionId: string) {
  const request = (tx.readRow({ domain: 'approvals.action', id: actionId })?.value as ManagedAction | undefined)?.binding.request;
  if (request?.kind !== 'vendor' || !request.target || !request.vendorRequestId) return false;
  // With the action, an acknowledged call that consumed its approval is still running.
  const retained = retainedRequestLiveness(tx, request.target, request.vendorRequestId, actionId);
  return !!retained && 'attempt' in retained;
}

// The CLI's own turn after round A ended is metered on A from whichever host now serves the
// seat. That host was witnessed on the seat's current attempt, not on A. Accept it on the same
// tree and vendor process, and record it under A's original host session.
export function endedRoundMeterSession(tx: TransactionReader, link: AuthenticatedRoundLink, report: Pick<D.UsageReport, 'target' | 'session'>) {
  const { round } = report.target;
  const id = round.attemptId;
  const original = tx.readRow(sessionRef(id))?.value as D.HostSession | undefined;
  if (!original || !equal(original.tree, report.session.tree) || original.vendorInstanceId !== report.session.vendorInstanceId ||
      !tx.readRow(attemptRef(id))?.value.terminalSourceId || witnessedProviderSession(tx, id, report.session)) return;
  const holder = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
  const serving = holder?.attemptId;
  if (!holder || typeof serving !== 'string' || serving === id || !equal(holder.role, round.role) || holder.sessionId !== round.sessionId ||
      holder.occupancyGeneration !== round.occupancyGeneration || !equal(tx.readRow(intentRef(serving))?.value.tree, original.tree) ||
      !currentRoundLink(tx, serving, link) ||
      // A host handshaken for the next round may flush this reading before that round reports its opening.
      !(witnessedProviderSession(tx, serving, report.session) || confirmedProviderHost(tx, serving, report.session))) return;
  return original;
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
      // A host that answers only the questions it marks ownerAsk (Claude's can_use_tool) keeps its other callbacks.
      const caps = hostCapabilities(tx, intent.tree.launchId);
      if (caps?.permissionReply || caps?.ownerAskReply && report.ownerAsk)
        entry.permissionHeader ??= report.header;
      if (!previous?.actionId && !entry.child && tx.readRow(attemptRef(attemptId))?.value.terminalSourceId !== undefined) {
        entry.selfWake = true;
      }
      Object.assign(entry, { actionId, parameterDigest: report.parameterDigest, toolCallId: report.toolCallId });
      break;
    case 'driver.formPending': {
      const { header, ...fields } = report;
      const form = publicForm(fields);
      if (entry.actionId || entry.child || (entry.form && !sameForm(entry.form, form)))
        throw new Error('Conflicting form request');
      entry.form ??= form;
      const attempt = tx.readRow(attemptRef(attemptId))!.value as RoundAttempt;
      if (!previous?.form && !entry.closed && !attempt.terminalSourceId && attempt.state !== 'terminated') {
        const body = form.fields.map(field => field.kind === 'secret' ? field.fieldId + '（待处理）' :
          field.label + ' [' + field.fieldId + ']' + (field.options ? '（' + field.options.map(o => o.label + ' [' + o.optionId + ']').join('、') + '）' : '')).join('\n');
        tx.apply(record(tx, { ...readExecutionScope(tx.world.worldId, attempt.binding), itemId: formItemId(ref.id),
          kind: 'execution.formPending', sourceId: report.sourceRef, sourceRole: intent.round.role,
          conversationId: intent.conversationId, status: 'open', visibility: 'owner', body }));
      }
      break;
    }
    case 'driver.vendorReply':
      if (entry.closed?.outcome !== 'acknowledged')
        entry.closed = { outcome: report.outcome, sourceRef: report.sourceRef };
      if (entry.form) tx.apply({ rows: resolvedForm(tx, ref.id) });
      tx.apply({ rows: resolvedItem(tx, permissionItemId(ref.id)) });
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
  const writer = currentWriter(tx);
  if (!header || reconnect?.value.hostLost || (writer && writer.engineLaunchId !== link.engineLaunchId)) return false;
  if (header.engineLaunchId === link.engineLaunchId) return header.connectionGeneration === link.connectionGeneration;
  const handoff = currentHandoff(tx);
  const tree = tx.readRow(intentRef(attemptId))?.value.tree;
  return writer?.engineLaunchId === link.engineLaunchId && handoff?.nextEngineLaunchId === link.engineLaunchId &&
    link.connectionGeneration > header.connectionGeneration && handoff.proxyWatermarks.some(cut => equal(cut.tree, tree));
}

function originalRequest(tx: TransactionReader, link: AuthenticatedRoundLink, session: D.HostSession, request: ReplyRequest) {
  const { target, vendorRequestId } = request;
  const { round } = target;
  const ref = requestRef(round.attemptId, vendorRequestId);
  const entry = tx.readRow(ref)?.value as RequestRow | undefined;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt | undefined;
  const holder = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
  const childHolder = retainedCallback(tx, target, vendorRequestId, entry);
  if (!entry || entry.closed || !intent || !attempt || !equal(attempt.binding.round, round) || (!childHolder &&
      (attempt.terminalSourceId || !['inRound', 'waitingOwner'].includes(attempt.state) || holder?.attemptId !== round.attemptId)) ||
      holder?.sessionId !== round.sessionId || holder.occupancyGeneration !== round.occupancyGeneration ||
      (!childHolder && tx.readRow(interruptRef(round.attemptId))) ||
      link.local.instanceId !== tx.world.instanceId || link.local.deviceId !== tx.world.deviceId ||
      !currentRoundLink(tx, childHolder ?? round.attemptId, link) ||
      !equal(link.peer, intent.execution) || !equal(session, currentProviderSession(tx, round.attemptId)) ||
      !equal(target, tx.readRow({ domain: 'execution.vendorRound', id: round.attemptId })?.value))
    throw new Error('Provider request is no longer live on this round');
  const permit = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value.permit as D.RoundPermit;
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

function authorizedFormFields(tx: TransactionReader, intent: MailIntent, permit: D.RoundPermit, answers: FormAnswer[]) {
  const fields = new Set<string>();
  const selected = new Map(intent.credentials);
  for (const answer of answers) {
    if (fields.has(answer.fieldId)) return;
    fields.add(answer.fieldId);
    if (answer.credentialRef !== undefined) {
      const scope = readExecutionScope(tx.world.worldId, permit.binding);
      if (!scope || !canCarryScopeCredentials(tx, scope)) return;
      const grant = tx.readRow(grantRef({ ...scope, execution: permit.binding.execution, credentialRef: answer.credentialRef }));
      if (!grant || !isCredentialKind(grant.value.resourceKind) || grant.value.granted !== true || grant.version !== selected.get(answer.credentialRef)) return;
    }
  }
  return fields;
}

// The host supplies its still-pending form. Only the reference goes to its protected credential resolver.
export function takeFormReply(tx: WriteTransaction, link: AuthenticatedRoundLink, form: D.FormPending, requestId: string, answers: FormAnswer[]) {
  const { header, ...observed } = form;
  const { ref, entry, intent, permit } = originalRequest(tx, link, form.session, form);
  if (!entry.form || !sameForm(entry.form, publicForm(observed))) throw new Error('Form differs from original request');
  if (tx.readRow(reconciliationRef(form.target.round.attemptId, form.vendorRequestId)) ||
      (entry.answer && entry.answer.receipt?.state !== 'notSent')) return;
  const fields = authorizedFormFields(tx, intent, permit, answers);
  if (!fields) throw new Error('Form answers are not authorized for the original request');
  const reply = checkedReply(link, requestId, { header: { requestId }, session: form.session, target: form.target, permit,
    originalRequestId: form.vendorRequestId, parameterDigest: form.parameterDigest, form, intent: { kind: 'formReply', answers } });
  if (form.fields.some(field => field.kind === 'secret' && !fields.has(field.fieldId))) return;
  put(tx, ref, { ...entry, answer: { header: reply.frame.header, session: form.session, target: form.target } });
  return reply;
}

export function claimInboxForm(tx: WriteTransaction, command: WireCommandEnvelope, item: Record<string, unknown>, id: string) {
  const { params, commandId } = command;
  if (params.kind !== 'answer' || params.causeKind !== 'action' || params.causeId !== item.sourceId ||
      params.option !== undefined || params.recordId !== undefined || typeof params.body !== 'string') return localFailure('INVALID_ARGUMENT', commandId);
  if (item.status !== 'open') return localFailure('WRITE_CONFLICT', commandId);
  const [, key] = JSON.parse(String(item.itemId)) as [string, string];
  const entry = tx.readRow({ domain: 'execution.providerRequest', id: key })?.value as RequestRow | undefined;
  const stored = entry?.form;
  if (!stored || item.sourceId !== stored.sourceRef || !equal(item.sourceRole, stored.target.round.role)) return localFailure('WRITE_CONFLICT', commandId);
  const session = currentProviderSession(tx, stored.target.round.attemptId);
  if (!session) return localFailure('HOST_OFFLINE', commandId);
  const host = tx.readRow({ domain: 'execution.hostCommands', id: session.tree.launchId })?.value;
  const link = host?.link as AuthenticatedRoundLink | undefined;
  const caps = host?.capabilities as D.DriverCapabilities | undefined;
  if (!link || !equal(host?.tree, session.tree) || !caps?.formReply)
    return localFailure('PROTOCOL_UNSUPPORTED', commandId);
  let answers: FormAnswer[];
  try { answers = JSON.parse(params.body); } catch { return localFailure('INVALID_ARGUMENT', commandId); }
  if (!getValidator('#/definitions/FormReplyIntent')({ kind: 'formReply', answers })) return localFailure('INVALID_ARGUMENT', commandId);
  const header = { protocolMajor: 1, requestId: id, sender: link.peer, receiver: link.local,
    connectionGeneration: link.connectionGeneration, engineLaunchId: link.engineLaunchId };
  const form = { ...stored, session, header };
  try { originalRequest(tx, link, session, form); } catch { return localFailure('WRITE_CONFLICT', commandId); }
  if (entry.answer && entry.answer.receipt?.state !== 'notSent' || tx.readRow(reconciliationRef(entry.attemptId, stored.vendorRequestId)))
    return localFailure('WRITE_CONFLICT', commandId);
  let reply;
  try { reply = takeFormReply(tx, link, form, id, answers); } catch { return localFailure('INVALID_ARGUMENT', commandId); }
  if (!reply) return localFailure('INVALID_ARGUMENT', commandId);
  put(tx, { domain: 'execution.formCommand', id }, { header: reply.frame.header, authority: reply.live });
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
  if (equal(prior, receipt)) return;
  if (prior?.state === 'notSent' || (prior && receipt.state === 'notSent')) throw new Error('Conflicting provider reply receipt');
  if (prior?.state === 'vendorAccepted') return;
  put(tx, ref, { ...row, answer: { ...row.answer, receipt } });
  if (row.form && receipt.state === 'vendorAccepted') tx.apply({ rows: resolvedForm(tx, ref.id) });
}

// Called in the world writer with the holder's fresh observation of the operation and its exact target.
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
      !equal(readExecutionScope(tx.world.worldId, binding), readExecutionScope(tx.world.worldId, permit.binding)) ||
      !equal(binding.execution, link.peer) || !equal(binding.request, { kind: 'vendor', target: request.target,
        vendorRequestId: request.vendorRequestId, toolCallId: request.toolCallId })) throw new Error('Permission differs from original action');
  if (tx.readRow(reconciliationRef(request.target.round.attemptId, request.vendorRequestId)) ||
      (entry.answer && entry.answer.receipt?.state !== 'notSent')) return;

  const live = { header: { requestId }, permit, session, target: request.target, originalRequestId: request.vendorRequestId,
    parameterDigest: request.parameterDigest };
  const tool = { kind: 'permissionReply' as const, actionId, toolCallId: request.toolCallId, ...(child && { child }) };
  function claim(authority: LiveExecution) {
    const reply = checkedReply(link, requestId, authority);
    put(tx, ref, { ...entry, answer: { header: reply.frame.header, session, target: request.target } });
    if (request.ownerAsk && authority.intent.kind === 'permissionReply' && authority.intent.basis !== 'ownerAnswer') {
      tx.apply({ rows: resolvedItem(tx, permissionItemId(ref.id)) });
    }
    return reply;
  }
  const fromRequest = (basis: 'expired' | 'invalid' | 'notListed') => claim({ ...live,
    intent: { ...tool, basis, decision: basis === 'notListed' ? 'allow' : 'deny' }, permission: { basis, request, ...(child && { child }) } });
  const approvalId = approvalIdFor(actionId);
  const lookup = (_tx: unknown, id: string) => id === actionId ? liveAction : undefined;
  if (!tx.readRow(approvalRef(approvalId))) {
    if (!request.ownerAsk && nowMs >= binding.expiresAtMs) {
      const listed = rules(tx).rules.some(rule => matchesRule(rule, binding.operation, binding.target, liveAction.parameters));
      return fromRequest(listed ? 'expired' : 'notListed');
    }
    // brakeChecked: an earlier callback of this call already went through the irreversible list.
    const opened = request.brakeChecked ? undefined : interceptManagedAction(tx, liveAction, nowMs);
    if (opened) { tx.apply(opened.changes); return; }
    if (!request.ownerAsk) return fromRequest('notListed');
    // The Agent asks under the permission mode the role chose: the owner answers, without an owner proof.
    if (entry.ownerAnswer) return claim({ ...live,
      intent: { ...tool, basis: 'ownerAnswer', decision: entry.ownerAnswer,
        ...(entry.ownerChoice?.optionId !== undefined && { optionId: entry.ownerChoice.optionId }),
        ...(entry.ownerChoice?.message !== undefined && { message: entry.ownerChoice.message }) },
      permission: { basis: 'ownerAnswer', request, ...(child && { child }) } });
    askOwner(tx, ref.id, intent, request, actionId, child);
    return;
  }
  tx.apply(refreshManagedApproval(tx, approvalId, lookup, nowMs));
  const { value } = approvalFor(tx, approvalId);
  if (value.state === 'pending' || value.consumptionId) return;
  if (value.state === 'expired') return fromRequest('expired');
  if (!value.decisionId || (value.state !== 'approved' && value.state !== 'rejected')) return fromRequest('invalid');
  const decision = tx.readRow({ domain: 'approvals.decision', id: value.decisionId })!.value as ApprovalDecision;
  const action = tx.readRow({ domain: 'approvals.action', id: actionId })!.value as ManagedAction;
  const permission = { basis: 'ownerDecision' as const, binding: action.binding, decision, nowMs, ...(child && { child }) };
  if (decision.outcome === 'rejected') return claim({ ...live, permission,
    intent: { ...tool, basis: permission.basis, decision: 'deny', decisionId: decision.decisionId } });
  const current = recheckManagedApproval(tx, approvalId, lookup, nowMs);
  if ('state' in current) return fromRequest(current.state === 'expired' ? 'expired' : 'invalid');
  const used = consume(tx, approvalId, decision.decisionId, current, requestId, nowMs);
  tx.apply(used.changes);
  return claim({ ...live, permission: { ...permission, consumption: used.result },
    intent: { ...tool, basis: permission.basis, decision: 'allow', decisionId: decision.decisionId } });
}

// The card the owner answers. Its body names the tool and a short view of its input;
// permissionRequest retains the full untruncated input and direct reference to the round and tool call.
function askOwner(tx: WriteTransaction, key: string, intent: MailIntent, request: D.ApprovalPending, actionId: string, child?: D.SubagentRef) {
  const itemId = permissionItemId(key);
  if (tx.readRow({ domain: 'owner-inbox.item', id: itemId })) return;
  const attempt = tx.readRow(attemptRef(intent.round.attemptId))!.value as RoundAttempt;
  const input = request.input && Object.keys(request.input).length ? JSON.stringify(request.input) : '';
  const body = (request.toolName ?? '工具') + (input ? '\n' + (input.length > 600 ? input.slice(0, 600) + '…' : input) : '');
  const permissionRequest = {
    round: request.target.round,
    toolCallId: request.toolCallId,
    vendorRequestId: request.vendorRequestId,
    toolName: request.toolName ?? '工具',
    input: request.input ?? {},
    ...(request.title !== undefined && { title: request.title }),
    ...(request.description !== undefined && { description: request.description }),
    ...(request.blockedPath !== undefined && { blockedPath: request.blockedPath }),
    ...(request.supportsMessage !== undefined && { supportsMessage: request.supportsMessage }),
    ...(request.options?.length && { options: request.options }),
    ...(child && { child }),
  };
  tx.apply(record(tx, { ...readExecutionScope(tx.world.worldId, attempt.binding), itemId,
    kind: 'execution.permissionPending', sourceId: actionId, sourceRole: intent.round.role,
    conversationId: intent.conversationId, status: 'open', visibility: 'owner', body,
    ...(request.options?.length && { options: request.options.map(option => option.optionId) }),
    permissionRequest }));
}

// The owner answers the card with a verbatim option (or legacy allow/deny when no option list exists)
// plus optional message. The answer waits on the request; the round's permission pass then sends it to the Agent.
export function answerInboxPermission(tx: WriteTransaction, command: WireCommandEnvelope, item: Record<string, unknown>) {
  const { params, commandId } = command;
  const chosenOption = params.option;
  if (params.kind !== 'answer' || params.causeKind !== 'action' || params.causeId !== item.sourceId || params.recordId !== undefined ||
      typeof chosenOption !== 'string' || !chosenOption) return localFailure('INVALID_ARGUMENT', commandId);
  if (item.status !== 'open') return localFailure('WRITE_CONFLICT', commandId);
  const stale = () => {
    tx.apply({ rows: resolvedItem(tx, String(item.itemId)) });
    return localFailure('WRITE_CONFLICT', commandId);
  };
  const [, key] = JSON.parse(String(item.itemId)) as [string, string];
  const ref = { domain: 'execution.providerRequest', id: key };
  const entry = tx.readRow(ref)?.value as RequestRow | undefined;
  if (!entry?.actionId || entry.actionId !== item.sourceId || entry.closed || entry.ownerAnswer ||
      (entry.answer && entry.answer.receipt?.state !== 'notSent')) return stale();
  const live = nativePermission(tx, entry.actionId);
  if (!live?.request.ownerAsk || !equal(item.sourceRole, live.request.target.round.role)) return stale();
  let decision: 'allow' | 'deny';
  let optionId: string | undefined;
  if (live.request.options?.length) {
    const matched = live.request.options.find(option => option.optionId === chosenOption);
    if (!matched) return localFailure('INVALID_ARGUMENT', commandId);
    decision = matched.kind === 'allow_once' || matched.kind === 'allow_always' ? 'allow' : 'deny';
    optionId = matched.optionId;
  } else {
    if (chosenOption !== 'allow' && chosenOption !== 'deny') return localFailure('INVALID_ARGUMENT', commandId);
    decision = chosenOption;
  }
  let message: string | undefined;
  if (params.body !== undefined) {
    if (typeof params.body !== 'string') return localFailure('INVALID_ARGUMENT', commandId);
    if (params.body.length > 0) {
      if (live.request.supportsMessage === false) return localFailure('INVALID_ARGUMENT', commandId);
      message = params.body;
    }
  }
  const ownerChoice = optionId !== undefined || message !== undefined
    ? { ...(optionId !== undefined && { optionId }), ...(message !== undefined && { message }) } : undefined;
  put(tx, ref, { ...entry, ownerAnswer: decision, ...(ownerChoice && { ownerChoice }) });
  const rows = resolvedItem(tx, String(item.itemId));
  tx.apply({ rows });
  return { role: live.request.target.round.role, attemptId: live.request.target.round.attemptId,
    item: (rows[0]?.next.value ?? item) as Record<string, unknown> };
}

// A negotiated native callback identifies the exact invocation and immutable parameters.
export function nativePermission(tx: Pick<TransactionReader, 'world' | 'readRow'>, actionId: string) {
  const source = tx.readRow({ domain: 'execution.finalEvidence', id: actionId })?.value;
  if (source?.kind !== 'action' || typeof source.body !== 'string') return;
  let fact: Omit<D.ApprovalPending, 'header' | 'kind'> & { kind: string };
  try { fact = JSON.parse(source.body); } catch { return; }
  if (fact?.kind !== 'driver.toolRequest' || !fact.toolName) return;
  if (!fact.target?.round || !equal(fact.target.round, source.round) || typeof fact.vendorRequestId !== 'string') return;
  const { round } = fact.target;
  const entry = tx.readRow(requestRef(round.attemptId, fact.vendorRequestId))?.value as RequestRow | undefined;
  if (!entry?.permissionHeader || entry.closed || entry.actionId !== actionId) return;
  const original = tx.readRow({ domain: 'memory.roundSource', id: actionId })!.value as
    LiveManagedAction['binding']['originalAction'];
  const attempt = tx.readRow(attemptRef(round.attemptId))!.value as RoundAttempt;
  const reconnect = tx.readRow(reconnectRef(round.attemptId))?.value;
  if (reconnect?.hostLost || ((attempt.terminalSourceId || !['inRound', 'waitingOwner'].includes(attempt.state)) &&
      !retainedCallback(tx, fact.target, fact.vendorRequestId, entry))) return;
  const request: D.ApprovalPending = { ...fact, header: entry.permissionHeader, kind: 'driver.approvalPending' };
  const parameters = request.input ?? {};
  const path = parameters.file_path ?? parameters.path ?? parameters.cwd;
  const action: LiveManagedAction = { binding: { ...readExecutionScope(tx.world.worldId, attempt.binding), actionId,
    operation: fact.toolName, target: { kind: 'object', objectId: typeof path === 'string' && path ? path : fact.toolCallId,
      version: fact.parameterDigest }, originalAction: original, execution: original.holder,
    request: { kind: 'vendor', vendorRequestId: fact.vendorRequestId, toolCallId: fact.toolCallId, target: fact.target },
    parameterDigest: fact.parameterDigest, expiresAtMs: Number.MAX_SAFE_INTEGER,
    mailbox: { role: round.role, conversationId: String(source.conversationId), messageId: 'approval.mail/' + actionId } },
    parameters, coverage: [], ...((entry.child || entry.selfWake) && { childAttempt(reader: Pick<TransactionReader, 'world' | 'readRow'>) {
      const current = reader.readRow(requestRef(round.attemptId, fact.vendorRequestId))?.value as RequestRow | undefined;
      if (current?.actionId === actionId && !current.closed && retainedCallback(reader, fact.target, fact.vendorRequestId, current))
        return reader.readRow(attemptRef(round.attemptId))?.value as RoundAttempt | undefined;
    } }) };
  return { request, action, child: entry.child };
}

export function takeNativePermissions(db: DatabaseSync, tx: WriteTransaction, round: D.RoundRef, link: AuthenticatedRoundLink, childOnly = false, childActionId?: string) {
  const frames: ExecutionFrame[] = [];
  let deadline: number | undefined;
  const session = currentProviderSession(tx, round.attemptId);
  if (!session || (!childOnly && (!currentRoundLink(tx, round.attemptId, link) || tx.readRow(interruptRef(round.attemptId))))) return { frames, deadline };
  const pending = childActionId ? [{ action: childActionId }] : db.prepare(`SELECT value_json->>'$.actionId' AS action FROM current_rows
    WHERE domain='execution.providerRequest' AND id>=? AND id<? AND json_type(value_json,'$.permissionHeader') IS NOT NULL
    AND json_type(value_json,'$.closed') IS NULL AND (json_type(value_json,'$.answer') IS NULL OR value_json->>'$.answer.receipt.state'='notSent')`)
    .all(...attemptKeys(round.attemptId));
  const now = Date.now();
  for (const row of pending) {
    const live = nativePermission(tx, String(row.action));
    const entry = live ? tx.readRow(requestRef(round.attemptId, live.request.vendorRequestId))?.value as RequestRow | undefined : undefined;
    const carrier = live ? retainedCallback(tx, live.request.target, live.request.vendorRequestId, entry) : undefined;
    if (!live || !equal(live.request.target.round, round) || (childOnly && (!carrier || !currentRoundLink(tx, carrier, link)))) continue;
    const next = takePermissionReply(tx, link, session, live.request, live.action, live.child, randomUUID(), now);
    if (next) {
      put(tx, { domain: 'execution.providerCommand', id: next.frame.header.requestId }, { authority: next.live, header: next.frame.header });
      frames.push(next.frame);
    } else if (live.action.binding.expiresAtMs < Number.MAX_SAFE_INTEGER && live.action.binding.expiresAtMs > now) {
      deadline = Math.min(deadline ?? Infinity, live.action.binding.expiresAtMs);
    }
  }
  return { frames, deadline };
}

export function issuedPermission(tx: TransactionReader, id: string, round: D.RoundRef, link: AuthenticatedRoundLink) {
  const command = tx.readRow({ domain: 'execution.providerCommand', id })?.value ?? tx.readRow({ domain: 'execution.formCommand', id })?.value;
  const live = command?.authority as LiveExecution | undefined;
  if (!live || !equal(live.session, currentProviderSession(tx, live.target.round.attemptId)) ||
      !currentRoundLink(tx, round.attemptId, link)) return;
  const request = tx.readRow(requestRef(live.target.round.attemptId, live.originalRequestId))?.value as RequestRow | undefined;
  const carrier = retainedCallback(tx, live.target, live.originalRequestId, request);
  if (live.intent.kind === 'permissionReply' && live.intent.child && carrier !== round.attemptId) return;
  if (!carrier && (!equal(live.target.round, round) || tx.readRow(interruptRef(live.target.round.attemptId)))) return;
  if (request?.closed || !request?.answer || !equal(request.answer.header, command!.header) ||
      request.answer.header.engineLaunchId !== link.engineLaunchId || request.answer.header.connectionGeneration !== link.connectionGeneration) return;
  if (live.intent.kind === 'formReply' && live.form && request.form) {
    if (request.answer.receipt || tx.readRow(reconciliationRef(round.attemptId, live.originalRequestId))) return;
    const { intent, permit } = originalRequest(tx, link, live.session, live.form);
    return authorizedFormFields(tx, intent, permit, live.intent.answers) ? live : undefined;
  }
  if (request.actionId && nativePermission(tx, request.actionId)) return live;
}

// This opt-in reply is consumed only on the trusted host RPC. Its values never
// enter the execution frame, provider command, public receipt or driver report.
export function resolveIssuedForm(tx: TransactionReader, id: string, round: D.RoundRef, link: AuthenticatedRoundLink, credentialRef?: string) {
  const authority = issuedPermission(tx, id, round, link);
  if (!authority && credentialRef !== undefined) return;
  if (authority?.intent.kind !== 'formReply') throw new Error('No issued form on this connection');
  const scope = readExecutionScope(tx.world.worldId, authority.permit.binding);
  const { execution } = authority.permit.binding;
  const credentials: [string, string][] = [];
  if (scope && canCarryScopeCredentials(tx, scope)) for (const ref of new Set(authority.intent.answers.map(answer => answer.credentialRef))) {
    if (!ref || (credentialRef !== undefined && ref !== credentialRef)) continue;
    const value = scopedCredentialValue(tx.world.worldId, { ...scope, execution, credentialRef: ref });
    if (value !== undefined) credentials.push([ref, value]);
  }
  return { authority, credentials };
}

type Finding = Pick<Reconciliation, 'state' | 'sourceRef'>;
export const peerResultSourceRef = (actionId: string, sourceRef: string) =>
  ({ domain: 'execution.peerResultSource', id: JSON.stringify([actionId, sourceRef]) });

export const resultEvidence = (actionId: string, result: ActionResult) =>
  result.evidenceRef ?? JSON.stringify(['approvals.result', actionId]);

function requestFinding(db: DatabaseSync, tx: TransactionReader, params: HarnessRequest<'actions.reconcile'>['params'],
  attempt: RoundAttempt, intent: MailIntent): Finding | undefined {
  const { round, originalRequestId, actionId } = params;
  const entry = tx.readRow(requestRef(round.attemptId, originalRequestId))?.value as RequestRow | undefined;
  if (actionId) {
    const action = tx.readRow({ domain: 'approvals.action', id: actionId })?.value as ManagedAction | undefined;
    if (!action || !equal(action.binding.originalAction.round, round)) return;
    const request = action.binding.request;
    if ((request.kind === 'session' ? request.requestId : request.vendorRequestId) !== originalRequestId ||
        (entry?.actionId && entry.actionId !== actionId)) return;
    const approval = approvalFor(tx, approvalIdFor(actionId)).value;
    const result = tx.readRow({ domain: 'approvals.result', id: actionId })?.value as ActionResult | undefined;
    if (result) return { state: result.state, sourceRef: resultEvidence(actionId, result) };
    if (approval.consumptionId) return { state: 'unknown', sourceRef: approval.consumptionId };
    if (approval.state === 'rejected' || approval.state === 'expired' || approval.state === 'targetChanged' ||
        approval.state === 'requestClosed' || entry?.closed || attempt.terminalSourceId)
      return { state: 'notApplied', sourceRef: (approval.state === 'rejected' ? approval.decisionId : undefined) ??
        entry?.closed?.sourceRef ?? attempt.terminalSourceId ?? approval.approvalId };
    return { state: 'pending', sourceRef: approval.approvalId };
  }
  if (originalRequestId === intent.intentId) {
    if (attempt.terminalSourceId) return { state: 'confirmed', sourceRef: attempt.terminalSourceId };
    // A local round with an unrecorded result has no card (boss 2026-12-09); its recorded reason is the evidence.
    const card = JSON.stringify(['execution.invalidReport', round.attemptId]);
    const noticeId = tx.readRow({ domain: 'owner-inbox.item', id: card }) ? card
      : tx.readRow({ domain: 'execution.lostRound', id: round.attemptId }) ? JSON.stringify(['execution.lostRound', round.attemptId]) : undefined;
    const hold = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })!.value;
    if (attempt.state === 'released' || hold.rejectedRequestId === originalRequestId) {
      const interrupt = tx.readRow(interruptRef(round.attemptId))?.value as InterruptReceipt | undefined;
      const sourceRef = typeof hold.rejectedRequestId === 'string' ? hold.rejectedRequestId :
        interrupt?.commandId ?? noticeId ?? intent.intentId;
      return { state: 'notApplied', sourceRef };
    }
    if (attempt.state === 'needsReconciliation' || attempt.state === 'terminated') return { state: 'unknown', ...(noticeId && { sourceRef: noticeId }) };
    if (!sameInstance(attempt.binding.execution, tx.world)) {
      const execution = attempt.binding.execution;
      const trust = readWorldTrust(tx, execution);
      const observation = tx.readRow({ domain: 'devices.observation', id: peerId(execution) })?.value;
      if (!trust?.paired || (observation?.state === 'offline' && observation.connectionGeneration === trust.connectionGeneration &&
          observation.trustVersion === trust.version)) return { state: 'unknown' };
    }
    return { state: 'pending' };
  }
  if (tx.readRow(interruptCommandRef(round.role, originalRequestId))?.value.attemptId === round.attemptId) {
    const receipt = tx.readRow(interruptRef(round.attemptId))!.value as InterruptReceipt;
    if (receipt.cancelState === 'withdrawnBeforeSend') return { state: 'notApplied', sourceRef: receipt.commandId };
    if (receipt.cancelState === 'vendorAcknowledged') return { state: 'confirmed', sourceRef: receipt.replyRef! };
    return { state: receipt.cancelState === 'unconfirmed' || receipt.terminal ? 'unknown' : 'pending',
      ...(receipt.replyRef && { sourceRef: receipt.replyRef }) };
  }
  const batch = tx.readRow(batchRef(originalRequestId))?.value as RoundBatch | undefined;
  const open = tx.readRow(openInputRef(round.attemptId))?.value as RoundBatch | undefined;
  const initial = open ? open.vendorRequestId === originalRequestId : !batch && db.prepare(
    `SELECT 1 FROM current_rows WHERE domain='execution.report' AND id>=? AND id<?
     AND value_json ->> '$.fact.vendorRequestId'=? AND value_json ->> '$.fact.kind' IN ('driver.accepted','driver.consumed') LIMIT 1`
  ).get(...attemptKeys(round.attemptId), originalRequestId);
  if (batch || initial) {
    if (batch && !equal(batch.target?.round, round)) return;
    if (batch?.sendEvidence?.state === 'notSent') return { state: 'notApplied', sourceRef: batch.sendEvidence.sourceRef };
    const record = batch ?? open;
    const ids = record?.messageIds ?? intent.messageIds;
    const letters = ids.map(id => {
      const live = tx.readRow({ domain: 'conversations.roundDelivery',
        id: JSON.stringify([id, round.role.roleId]) })?.value as MessageDelivery | undefined;
      const frozen = record?.letters?.[id];
      if (live && equal(live.round, round)) {
        return frozen?.state === 'consumed'
          ? { state: 'consumed' as const, evidenceRef: frozen.evidenceRef ?? live.evidenceRef }
          : { state: live.state, evidenceRef: live.evidenceRef ?? frozen?.evidenceRef };
      }
      return frozen;
    });
    if (letters.length && letters.every(mail => mail?.state === 'consumed'))
      return { state: 'confirmed', sourceRef: String(letters.find(mail => mail?.evidenceRef)?.evidenceRef ?? originalRequestId) };
    const uncertain = letters.find(mail => mail?.state === 'needsReconciliation');
    if (batch?.vendorReply || attempt.terminalSourceId || attempt.state === 'terminated' || attempt.state === 'needsReconciliation' || uncertain)
      return { state: 'unknown', sourceRef: batch?.vendorReply?.sourceRef ?? attempt.terminalSourceId ?? uncertain?.evidenceRef ?? originalRequestId };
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

const reconciliationRef = (attemptId: string, requestId: string, actionId?: string) =>
  ({ domain: 'execution.reconciliation', id: JSON.stringify([attemptId, requestId, actionId ?? null]) });

export function abandonedRequest(tx: TransactionReader, round: D.RoundRef, requestId: string, actionId?: string) {
  const decision = tx.readRow(reconciliationRef(round.attemptId, requestId, actionId))?.value.decision as Reconciliation | undefined;
  return decision?.state === 'abandoned' && equal(decision.round, round);
}

const validReconcile = getValidator();
export const reconcileAction = (db: DatabaseSync, settle = reconcileReservation): CommandHandler<Reconciliation> => ({ decide(tx, wire, caller) {
  const request = wire as HarnessRequest<'actions.reconcile'>;
  const failed = (code: 'INVALID_ARGUMENT' | 'ACCESS_DENIED' | 'INSTANCE_MISMATCH' | 'WRITE_CONFLICT', location: string) =>
    ({ commandId: wire.commandId, status: 'failed', error: { code, location, correlationId: wire.commandId,
      retry: code === 'WRITE_CONFLICT' ? 'reconcileFirst' : code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none' } } as const);
  if (wire.method !== 'actions.reconcile' || !validReconcile(wire)) return failed('INVALID_ARGUMENT', 'params');
  const error = checkHarnessCaller(request, caller);
  if (error) return failed(error === 'INSTANCE_MISMATCH' || error === 'INVALID_ARGUMENT' ? error : 'ACCESS_DENIED', 'source');
  const { round, originalRequestId, actionId, disposition, sourceRef } = request.params;
  const ref = attemptRef(round.attemptId);
  const row = tx.readRow(ref);
  const attempt = row?.value as RoundAttempt | undefined;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  if (!row || !attempt || !intent || !equal(attempt.binding.round, round) || !equal(intent.round, round))
    return failed('INVALID_ARGUMENT', 'params.round');
  const finding = requestFinding(db, tx, request.params, attempt, intent);
  if (!finding) return failed('INVALID_ARGUMENT', 'params.originalRequestId');
  const key = reconciliationRef(round.attemptId, originalRequestId, actionId);
  const abandoned = tx.readRow(key)?.value.decision as Reconciliation | undefined;
  const result: Reconciliation = { round, originalRequestId, ...(actionId && { actionId }), ...finding };
  if (disposition === 'check') {
    if (sourceRef && sourceRef !== finding.sourceRef && sourceRef !== abandoned?.sourceRef) {
      const prior = actionId && tx.readRow(peerResultSourceRef(actionId, sourceRef))?.value;
      if (!actionId || !prior || prior.consumptionId !== tx.readRow(approvalRef(approvalIdFor(actionId)))?.value.consumptionId) return failed('INVALID_ARGUMENT', 'params.sourceRef');
    }
    return { status: 'applied', changes: {}, result: abandoned && (finding.state === 'unknown' || finding.state === 'pending') ? abandoned : result };
  }
  if (abandoned) return { status: 'applied', changes: {}, result: abandoned };
  if (finding.state !== 'unknown') return failed('WRITE_CONFLICT', 'reconciliation.state');
  const decision: Reconciliation = { ...result, state: 'abandoned', sourceRef: sourceRef ?? wire.commandId };
  const events: NonNullable<DomainChanges['events']>[number][] = [];
  const rows: Change[] = [{ ref: key, expectedVersion: 0, next: { version: 1, value: { decision, externalEffect: finding } as Record<string, unknown> } }];
  if (!actionId && originalRequestId === intent.intentId) {
    if (!sameInstance(attempt.binding.execution, tx.world)) {
      const current = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
      if (current?.attemptId === round.attemptId && current.sessionId === round.sessionId &&
          current.occupancyGeneration === round.occupancyGeneration && tx.readRow(placementRef(round.role))?.value.state !== 'pendingHandoff') {
        rows.push(...closeOccupant(tx, round.role, round.occupancyGeneration).rows);
        const tokens = db.prepare(`SELECT id FROM current_rows WHERE domain='session.token' AND
          value_json->>'$.role.roleId'=? AND value_json->>'$.occupancyGeneration'=? AND value_json->>'$.revoked'=0`)
          .all(round.role.roleId, round.occupancyGeneration);
        rows.push(...revokeSessionTokens(tx, tokens.map(token => String(token.id))).rows ?? []);
      }
      const reservation = tx.readRow({ domain: 'budget.reservation', id: intent.intentId })?.value.permit as D.RoundPermit | undefined;
      if (!reservation || !equal(reservation.binding.round, round)) return failed('WRITE_CONFLICT', 'budget.reservation');
      const changes = settle(tx, reservation.consumptionId, decision.sourceRef!, 'abandoned').changes;
      rows.push(...changes.rows);
      events.push(...changes.events);
    }
    rows.push(...closeProviderRequests(db, tx, round.attemptId, Date.now()));
    rows.push({ ref, expectedVersion: row.version, next: { version: row.version + 1, value: { ...attempt, state: 'terminated' } } });
    const markerRef = mailWakeupRef(round.role);
    const marker = tx.readRow(markerRef);
    if (marker && tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value.attemptId === round.attemptId) {
      const status = hasPendingWake(db, round.role) ? 'pending' : 'idle';
      if (status !== marker.value.status) rows.push({ ref: markerRef, expectedVersion: marker.version,
        next: { version: marker.version + 1, value: { ...marker.value, status } } });
    }
    const itemRef = { domain: 'owner-inbox.item', id: JSON.stringify(['execution.invalidReport', round.attemptId]) };
    const item = tx.readRow(itemRef);
    if (item) rows.push({ ref: itemRef, expectedVersion: item.version, next: { version: item.version + 1,
      value: { ...item.value, status: 'resolved', body: item.value.body + '\n已显式放弃该尝试，外部效果仍待核实。' } } });
  } else if (!actionId) {
    const ref = requestRef(round.attemptId, originalRequestId);
    if (tx.readRow(ref)?.value.form) rows.push(...resolvedForm(tx, ref.id));
  }
  return { status: 'applied', result: decision, changes: { rows, events: [...events, { eventId: key.id, kind: key.domain, target: round.role,
    commandId: wire.commandId, causeId: originalRequestId, data: { ...decision, externalEffect: finding, subjectId: caller.subjectId } }] } };
} });
