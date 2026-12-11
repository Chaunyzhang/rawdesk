import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as decisions from '@rawdesk/approvals/decision';
import type {
  ActionResult, Approval, ApprovalCard, ApprovalConsumption, ApprovalDecision, ReadApprovalParams, ReportTarget, RoundReportParams, RegisteredReport, RuleSet,
} from '@rawdesk/contracts/approval';
import { readExecutionScope } from '@rawdesk/contracts/base';
import type { WorldAddress, FailedReceipt, MessageAuthor, Receipt, RequestEnvelope, SendMessageParams } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { membershipRef, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { placementRef } from '@rawdesk/occupancy/attempt';
import { readResource, sameResourceRound } from '@rawdesk/occupancy/live-resources';
import { findSubagent, parentSubagent } from '@rawdesk/occupancy/subagents';
import type { HostSession, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import { hasRole } from '@rawdesk/organization/workers';
import { canCarryCredentialGrant, readNodeScopeCapabilities } from '@rawdesk/organization/world';
import { approvalItem, setApprovalItemStatus } from '@rawdesk/owner-inbox/approval-item';
import { record as recordInboxItem } from '@rawdesk/owner-inbox/item';
import { grantRef } from '@rawdesk/privacy/grant';
import { mailWakeupRef, markMailPending } from '@rawdesk/wakeups/mail';
import { workDirectory } from './assignment-commands.js';
import { execute, type CommandHandler } from './execute.js';
import { canonicalOwnerJSON, executeOwnerChange, type RegisteredOwnerControl } from './owner-authorize.js';
import type { AuthenticatedCaller, DomainChanges, TransactionPort, TransactionReader } from './ports.js';
import { sameInstance } from './session-caller.js';
import type { ActionBinding, ApprovalPort, ManagedAction, WorkRequest } from './work-ports.js';

// The authenticated receiver resolves the *original* invocation for all three entry points.
// parameterDigest identifies its actual tool and arguments. parameters are the resolved
// operation's canonical fields for rule matching. The deadline belongs to that invocation.
export interface LiveManagedAction {
  // Supplied in-process by the authenticated native callback resolver only. It
  // rechecks the child, original request, session and current seat in this transaction.
  childAttempt?(reader: ApprovalReader): import('@rawdesk/contracts/round').RoundAttempt | undefined;
  binding: Omit<ActionBinding, 'ruleVersion' | 'grantVersion'>;
  parameters: Record<string, unknown>;
  // Selected reference and its privacy.grant row version frozen by the original attempt.
  credential?: { credentialRef: string; version: number };
  observedBaseSha?: string;
  coverage: ManagedAction['coverage'];
}

type ApprovalReader = Pick<TransactionReader, 'world' | 'readRow'>;

// Resolve the host's authenticated observation against this world snapshot.
// Undefined means the original request closed. A temporarily unavailable host reports its failure.
export type LookupManagedAction = (tx: ApprovalReader, actionId: string) => LiveManagedAction | undefined;

function refused(commandId: string, error: unknown): FailedReceipt {
  if (!(error instanceof decisions.ApprovalError)) throw error;
  const { code, location } = error;
  const retry = { ACCESS_DENIED: 'none', INSTANCE_MISMATCH: 'none', INVALID_ARGUMENT: 'correctInput', WRITE_CONFLICT: 'reconcileFirst' } as const;
  return { commandId, status: 'failed', error: { code, location, retry: retry[code], correlationId: commandId } };
}

const digest = (value: unknown) => createHash('sha256').update(canonicalOwnerJSON(value)).digest('hex');

function ruleConditions(tx: ApprovalReader, { binding, parameters, credential }: LiveManagedAction) {
  const list = decisions.rules(tx);
  const rule = list.rules.find(entry => decisions.matchesRule(entry, binding.operation, binding.target, parameters));
  // The vendor digest identifies the raw tool invocation. A wrapper can resolve a
  // different repository/argument from identical raw input, or select a different grant
  // whose row version happens to match. Pin the resolved conditions at this approval version.
  return { rule, version: list.version,
    digest: digest({ parameters, ruleId: rule?.ruleId, credentialRef: credential?.credentialRef }) };
}

// Why a background subagent's call on its original round is refused.
export type ChildDenial = 'parentEnded' | 'childStopped' | 'roleChanged';

// A vendor request a background subagent made on round target. Live when the subagent and
// every ancestor still run, the seat has the same session and generation, and the seat's
// current attempt runs on the subagent's tree. The request is still open, or it was
// acknowledged after an approval this subagent consumed and its tool can still run.
function retainedSelfWakeAttempt(tx: ApprovalReader, target: VendorRoundRef, actionId: string | undefined,
  entry: { child?: import('@rawdesk/contracts/driver').SubagentRef; selfWake?: true; actionId?: string; closed?: { outcome: string } } | undefined,
  session: HostSession | undefined, attempt: RoundAttempt | undefined): { attempt: RoundAttempt } | { denied: ChildDenial } {
  const { round } = target;
  if (!session || !attempt || !attempt.terminalSourceId) return { denied: 'parentEnded' };
  const consumed = !!actionId && entry?.actionId === actionId &&
    !!tx.readRow(decisions.approvalRef(decisions.approvalIdFor(actionId)))?.value.consumptionId;
  const executing = entry?.closed?.outcome === 'acknowledged' && consumed;
  if (!entry || (entry.closed && !executing)) return { denied: 'parentEnded' };
  if (tx.readRow({ domain: 'occupancy.interrupt', id: round.attemptId }) ||
      tx.readRow({ domain: 'execution.reconnect', id: round.attemptId })?.value.hostLost) return { denied: 'parentEnded' };
  const placement = tx.readRow(placementRef(round.role))?.value;
  if (placement?.state === 'pendingHandoff') return { denied: 'roleChanged' };
  const current = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
  if (current?.sessionId !== round.sessionId || current.occupancyGeneration !== round.occupancyGeneration ||
      typeof current.attemptId !== 'string') return { denied: 'roleChanged' };
  const tree = tx.readRow({ domain: 'execution.mailIntent', id: current.attemptId })?.value.tree;
  if (!isDeepStrictEqual(tree, session.tree)) return { denied: 'roleChanged' };
  return { attempt };
}

export function retainedRequestLiveness(tx: ApprovalReader, target: VendorRoundRef, requestId: string, actionId?: string):
  { attempt: RoundAttempt } | { denied: ChildDenial } | undefined {
  const { round } = target;
  const entry = tx.readRow({ domain: 'execution.providerRequest', id: JSON.stringify([round.attemptId, requestId]) })?.value as
    { child?: import('@rawdesk/contracts/driver').SubagentRef; selfWake?: true; actionId?: string; closed?: { outcome: string } } | undefined;
  if (!entry) return;
  if (entry.child) return childRequestLiveness(tx, target, requestId, actionId);
  if (entry.selfWake) {
    const session = tx.readRow({ domain: 'execution.hostSession', id: round.attemptId })?.value as HostSession | undefined;
    const attempt = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })?.value as RoundAttempt | undefined;
    return retainedSelfWakeAttempt(tx, target, actionId, entry, session, attempt);
  }
  return;
}
export function childRequestLiveness(tx: ApprovalReader, target: VendorRoundRef, requestId: string, actionId?: string):
  { attempt: RoundAttempt } | { denied: ChildDenial } | undefined {
  const { round } = target;
  const entry = tx.readRow({ domain: 'execution.providerRequest', id: JSON.stringify([round.attemptId, requestId]) })?.value as
    { child?: import('@rawdesk/contracts/driver').SubagentRef; actionId?: string; closed?: { outcome: string } } | undefined;
  if (!entry?.child) return;
  const session = tx.readRow({ domain: 'execution.hostSession', id: round.attemptId })?.value as HostSession | undefined;
  const attempt = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })?.value as RoundAttempt | undefined;
  if (!session || !attempt) return { denied: 'parentEnded' };
  const consumed = !!actionId && entry.actionId === actionId &&
    !!tx.readRow(decisions.approvalRef(decisions.approvalIdFor(actionId)))?.value.consumptionId;
  const executing = entry.closed?.outcome === 'acknowledged' && consumed;
  if (entry.closed && !executing) return { denied: 'parentEnded' };
  let child = findSubagent(tx, session, target, entry.child);
  if (!child || !sameResourceRound(child.target, target)) return { denied: 'parentEnded' };
  const pending = readResource(tx, { kind: 'approval', target, requestId });
  if (!executing && (!pending || pending.end || pending.resource.subagentId !== child.subagentId)) return { denied: 'parentEnded' };
  for (let depth = 0; child; depth++) {
    const occupied = readResource(tx, { kind: 'subagent', target, requestId: child.child.taskId, subagentId: child.subagentId });
    if (!occupied || depth > 32) return { denied: 'parentEnded' };
    if (occupied.end) return { denied: occupied.end.kind === 'terminal' && occupied.end.outcome === 'stopped' ? 'childStopped' : 'parentEnded' };
    child = parentSubagent(tx, child);
  }
  const current = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
  if (current?.sessionId !== round.sessionId || current.occupancyGeneration !== round.occupancyGeneration ||
      typeof current.attemptId !== 'string') return { denied: 'roleChanged' };
  const tree = tx.readRow({ domain: 'execution.mailIntent', id: current.attemptId })?.value.tree;
  if (!isDeepStrictEqual(tree, session.tree)) return { denied: 'roleChanged' };
  return { attempt };
}

function approvalOccupancy(tx: ApprovalReader, round: ActionBinding['originalAction']['round'], retained?: boolean): ReturnType<typeof occupancyOf> | decisions.Invalidation {
  if (!retained && tx.readRow({ domain: 'occupancy.interrupt', id: round.attemptId })) {
    return { state: 'requestClosed', reason: '原轮的打断请求已提交。' };
  }
  return occupancyOf(tx, round.role);
}

function bindingNow(tx: ApprovalReader, live: LiveManagedAction, ruleVersion: number): ActionBinding | decisions.Invalidation {
  const { binding, credential } = live;
  const { round, settingsVersion } = binding.originalAction;
  const retained = binding.request.kind === 'vendor' && typeof live.childAttempt === 'function' ? live.childAttempt(tx) : undefined;
  const occupancy = approvalOccupancy(tx, round, !!retained);
  if ('state' in occupancy) return occupancy;
  const { current } = occupancy;
  const attempt = retained ?? occupancy.attempt;
  if (!current || !attempt || (!retained && (attempt.terminalSourceId !== undefined || !['starting', 'inRound', 'waitingOwner'].includes(attempt.state)))) {
    return { state: 'requestClosed', reason: '原轮已结束或已离开可执行状态。' };
  }
  if (!sameInstance(round.role, tx.world) || round.role.worldId !== tx.world.worldId ||
      !isDeepStrictEqual(binding.mailbox.role, round.role) || !isDeepStrictEqual(attempt.binding.round, round) ||
      current.occupancyGeneration !== round.occupancyGeneration || current.sessionId !== round.sessionId ||
      !sameInstance(attempt.binding.execution, binding.execution) ||
      !isDeepStrictEqual(readExecutionScope(tx.world.worldId, attempt.binding), readExecutionScope(tx.world.worldId, binding)) ||
      attempt.binding.settingsVersion !== settingsVersion ||
      (binding.request.kind === 'vendor' && !isDeepStrictEqual(binding.request.target.round, round))) {
    return { state: 'requestClosed', reason: '原轮、在岗身份或执行会话已改变。' };
  }

  let grantVersion = 0;
  if (credential) {
    const scope = readExecutionScope(tx.world.worldId, binding);
    if (scope.scope === 'world' && !canCarryCredentialGrant({ kind: 'world' })) {
      return { state: 'targetChanged', reason: '这项工作所属世界不支持世界级凭据授权。' };
    }
    if (scope.scope === 'node') {
      const caps = readNodeScopeCapabilities(tx, scope.scopeId);
      if (!caps || !caps.carriesCredentials) {
        return { state: 'targetChanged', reason: '这项工作所属节点不支持凭据授权。' };
      }
    }
    const grant = tx.readRow(grantRef({ ...scope, execution: binding.execution, credentialRef: credential.credentialRef }));
    if (!grant || grant.value.granted !== true) return { state: 'targetChanged', reason: '所用凭据已失去授权。' };
    if (grant.version !== credential.version) return { state: 'targetChanged', reason: '凭据授权版本已改变。' };
    grantVersion = grant.version;
  }
  return { ...binding, grantVersion, ruleVersion };
}

function requireExecutor(
  caller: AuthenticatedCaller,
  binding: Pick<ActionBinding, 'execution' | 'scope' | 'worldId' | 'scopeId'> & { originalAction: Pick<ActionBinding['originalAction'], 'round'> },
) {
  const { round } = binding.originalAction;
  const token = 'session' in caller ? caller.session as SessionToken : undefined;
  const sameScope = token
    ? isDeepStrictEqual(readExecutionScope(round.role.worldId, token), readExecutionScope(round.role.worldId, binding))
    : true;
  if (caller.principal !== 'role' || !sameInstance(caller.source, binding.execution) || caller.subjectId !== round.role.roleId ||
      caller.sourceGeneration !== round.occupancyGeneration || (token && (token.sessionId !== round.sessionId ||
      !sameScope || !isDeepStrictEqual(token.role, round.role)))) {
    throw new decisions.ApprovalError('ACCESS_DENIED', 'approvals.source');
  }
}

type MailCommand = Pick<WorkRequest<'approvals.request'>, 'commandId' | 'protocolMajor'>;

function sendApprovalMail(tx: TransactionReader, { commandId, protocolMajor }: MailCommand,
  binding: Pick<ActionBinding, 'actionId' | 'scope' | 'worldId' | 'scopeId' | 'mailbox'>, sender: Pick<MessageAuthor, 'kind' | 'subjectId'>,
  message: Pick<SendMessageParams, 'messageId' | 'body' | 'recipients' | 'mentions'>) {
  const { conversationId } = binding.mailbox;
  const owner = readExecutionScope(tx.world.worldId, binding);
  const { workspace } = workDirectory(tx, owner, binding.mailbox.role);
  const membership = tx.readRow(membershipRef(conversationId));
  return sendMessage({
    commandId, protocolMajor, method: 'conversation.send', target: tx.world,
    params: { ...message, ...owner, conversationId, ...(message.recipients.length === 0 && { workspace }), causeKind: 'action', causeId: binding.actionId },
  }, {
    sender: { ...tx.world, ...sender }, workspace, hasRole: to => hasRole(tx, to), commitSequence: tx.commitSequence,
    ...(membership && { membership: { version: membership.version, value: membership.value as ConversationMembership } }),
  });
}

type ReportContent = Pick<RoundReportParams, 'options'> & { report?: string };
type Sender = Pick<MessageAuthor, 'kind' | 'subjectId'>;

export function reportMatches(target: ReportTarget, observed: ReportTarget) {
  return Object.entries(target).every(([key, value]) => isDeepStrictEqual(value, observed[key as keyof ReportTarget]));
}

export function roundReportRef(attemptId: string, operation: string, target: ReportTarget) {
  const key = target.kind === 'object' ? [target.objectId] : [target.pullRequest?.repository, target.pullRequest?.number, target.targetBranch];
  return { domain: 'approvals.roundReport', id: JSON.stringify([attemptId, operation, target.kind, ...key]) };
}

export const registerRoundReport: CommandHandler<RegisteredReport> = { decide(tx, wire, caller) {
  const params = wire.params as RoundReportParams;
  try {
    if (caller.principal !== 'role') throw new decisions.ApprovalError('INVALID_ARGUMENT', 'params.actionId');
    const role = { ...tx.world, roleId: caller.subjectId };
    const { current, attempt } = occupancyOf(tx, role);
    if (!attempt || !current || attempt.terminalSourceId || !['inRound', 'waitingOwner'].includes(attempt.state))
      throw new decisions.ApprovalError('WRITE_CONFLICT', 'round');
    const { round, execution, scope, worldId, scopeId } = attempt.binding;
    requireExecutor(caller, { originalAction: { round }, execution, scope, worldId, ...(scopeId !== undefined && { scopeId }) });
    const ref = roundReportRef(round.attemptId, params.operation, params.target);
    const version = tx.readRow(ref)?.version ?? 0;
    return { status: 'applied', result: { attemptId: round.attemptId, reportId: wire.commandId },
      changes: { rows: [{ ref, expectedVersion: version, next: { version: version + 1, value: { params, reportId: wire.commandId } } }] } };
  } catch (error) { return refused(wire.commandId, error); }
} };

function open(tx: TransactionReader, live: LiveManagedAction, conditions: ReturnType<typeof ruleConditions>, nowMs: number,
  command: MailCommand, content: ReportContent = {}, sender?: Sender, unpinnedConditions?: string) {
  const binding = bindingNow(tx, live, conditions.version);
  if ('state' in binding) throw new decisions.ApprovalError('WRITE_CONFLICT', binding.state);
  if (nowMs >= binding.expiresAtMs) throw new decisions.ApprovalError('WRITE_CONFLICT', 'expired');
  const action: ManagedAction = { binding, coverage: live.coverage, bindingDigest: digest(binding) };
  const item = approvalItem(binding);
  const chatBody = content.report || item.body;
  if (content.report) item.body += '\n' + content.report;
  const author: Sender = content.report ? (sender ?? { kind: 'role', subjectId: binding.mailbox.role.roleId }) : { kind: 'system', subjectId: 'approvals' };
  const entry = decisions.request(tx, action, item, conditions.digest,
    { ...content, ...(content.report && { reportAuthor: author }) }, unpinnedConditions);
  const existing = tx.readRow(decisions.approvalRef(entry.result.approvalId));
  if (existing && (!entry.changes.rows.length || content.report === undefined)) return entry;
  const itemRef = { domain: 'owner-inbox.item', id: item.itemId };
  const prior = existing && tx.readRow(itemRef);
  const inbox = prior ? { rows: [{ ref: itemRef, expectedVersion: prior.version,
    next: { version: prior.version + 1, value: { ...prior.value, body: item.body } } }] } : recordInboxItem(tx, item);
  const messageId = existing ? JSON.stringify(['approvals.report', binding.actionId, command.commandId]) : binding.mailbox.messageId;
  tx.noteMemoryContext?.(messageId, {
    occurredAtMs: nowMs,
    round: binding.originalAction.round,
    ...(binding.originalAction.settingsVersion !== undefined && { settingsVersion: binding.originalAction.settingsVersion }),
  });
  const sent = sendApprovalMail(tx, command, binding, author,
    { messageId, body: chatBody, recipients: [] });
  const mailOriginRef = { domain: 'approvals.mailOrigin', id: binding.actionId };
  const originRows = !existing && !tx.readRow(mailOriginRef)
    ? [{
        ref: mailOriginRef,
        expectedVersion: 0,
        next: {
          version: 1,
          value: {
            messageId: binding.mailbox.messageId,
            author: { ...tx.world, ...author },
            body: chatBody,
            occurredAtMs: nowMs,
            commandId: command.commandId,
          },
        },
      }]
    : [];
  return { result: entry.result, changes: { rows: [...sent.changes.rows, ...inbox.rows, ...entry.changes.rows, ...originRows], events: sent.changes.events } };
}

function openWithRoundReport(tx: TransactionReader, live: LiveManagedAction, nowMs: number, command: MailCommand) {
  const { originalAction, operation, target } = live.binding;
  const ref = roundReportRef(originalAction.round.attemptId, operation, target);
  const row = tx.readRow(ref);
  const report = row?.value.params as RoundReportParams | undefined;
  // Revisions constrain a matched PR. A moved revision must never discard
  // the report or relax the binding the owner will be asked to approve.
  const expected = report?.target;
  const revisions = expected?.kind === 'pullRequestMerge' && target.kind === 'pullRequestMerge'
    ? { ...(expected.baseSha && { baseSha: expected.baseSha }), ...(expected.headSha && { headSha: expected.headSha }) } : {};
  const reportedTarget = { ...target, ...revisions };
  const parameters = { ...live.parameters, ...revisions } as LiveManagedAction['parameters'];
  if (!row || !report || !reportMatches(report.target, reportedTarget) ||
      !Object.entries(report.parameters ?? {}).every(([k, v]) => isDeepStrictEqual(v, parameters[k])) ||
      tx.readRow(decisions.approvalRef(decisions.approvalIdFor(live.binding.actionId)))) {
    return open(tx, live, ruleConditions(tx, live), nowMs, command);
  }
  live = { ...live, binding: { ...live.binding, target: reportedTarget }, parameters };
  const entry = open(tx, live, ruleConditions(tx, live), nowMs, command, { report: report.report, ...(report.options && { options: report.options }) });
  entry.changes.rows.push({ ref, expectedVersion: row.version, next: { version: row.version + 1,
    value: { reportId: row.value.reportId, actionId: live.binding.actionId } } });
  return entry;
}

export function interceptManagedAction(tx: TransactionReader, live: LiveManagedAction, nowMs = Date.now()) {
  if (!ruleConditions(tx, live).rule && !tx.readRow(decisions.approvalRef(decisions.approvalIdFor(live.binding.actionId)))) return undefined;
  return openWithRoundReport(tx, live, nowMs, { commandId: live.binding.originalAction.commandId, protocolMajor: 1 });
}

export function requestApprovalHandler(lookup: LookupManagedAction, now = Date.now, matchedId?: string): CommandHandler<Approval> {
  return { decide(tx, wire, caller) {
    const request = wire as WorkRequest<'approvals.request'>;
    const { operation, parameters, target, report, options } = request.params;
    try {
      const actionId = 'actionId' in request.params ? request.params.actionId : matchedId;
      const live = actionId && lookup(tx, actionId);
      if (!live || live.binding.actionId !== actionId) throw new decisions.ApprovalError('INVALID_ARGUMENT', 'params.actionId');
      if (caller.principal === 'role') requireExecutor(caller, live.binding);
      if (operation !== live.binding.operation || !reportMatches(target, live.binding.target) ||
          !Object.entries(parameters ?? {}).every(([k,v]) => isDeepStrictEqual(v, live.parameters[k])) ||
          (report === undefined && !isDeepStrictEqual(parameters, live.parameters))) throw new decisions.ApprovalError('INVALID_ARGUMENT', 'params');
      const existing = tx.readRow(decisions.approvalRef(decisions.approvalIdFor(actionId)));
      if (report !== undefined && existing && existing.value.state !== 'pending')
        throw new decisions.ApprovalError('WRITE_CONFLICT', 'approval.state');
      if (!existing && report === undefined && options === undefined)
        return { status: 'applied', actionId, ...openWithRoundReport(tx, live, now(), request) };
      let unpinnedConditions: string | undefined;
      if (target.baseSha && existing && live.binding.target.kind === 'pullRequestMerge') {
        const { baseSha, ...withoutBase } = live.parameters;
        unpinnedConditions = ruleConditions(tx, { ...live, parameters: withoutBase }).digest;
      }
      return { status: 'applied', actionId, ...open(tx, live, ruleConditions(tx, live), now(), request, {
        ...(report !== undefined && { report }), ...(options !== undefined && { options }),
      }, { kind: caller.principal, subjectId: caller.subjectId }, unpinnedConditions) };
    } catch (error) { return refused(wire.commandId, error); }
  } };
}

export function recheckManagedApproval(tx: ApprovalReader, approvalId: string, lookup: LookupManagedAction, nowMs = Date.now()): ActionBinding | decisions.Invalidation {
  const { value } = decisions.approvalFor(tx, approvalId);
  const original = decisions.actionFor(tx, value.actionId).binding;
  // A committed interrupt already closes this invocation even if its host cannot answer.
  const { round } = original.originalAction;
  if (tx.readRow({ domain: 'occupancy.interrupt', id: round.attemptId })) {
    const request = original.request;
    const pendingChild = request.kind === 'vendor' && tx.readRow({ domain: 'execution.providerRequest',
      id: JSON.stringify([round.attemptId, request.vendorRequestId]) })?.value.child;
    if (!pendingChild) return { state: 'requestClosed', reason: '原轮的打断请求已提交。' };
  }
  if (nowMs >= original.expiresAtMs) return decisions.expiredApproval;
  const live = lookup(tx, value.actionId);
  if (!live) return { state: 'requestClosed', reason: '原工具请求已关闭。' };
  const conditions = ruleConditions(tx, live);
  const current = bindingNow(tx, live, conditions.version);
  if ('state' in current) return current;
  const invalid = decisions.bindingInvalidation(original, current, nowMs);
  if (invalid) return invalid;
  if (conditions.digest !== value.conditionsDigest) return { state: 'targetChanged', reason: '规范参数或所用凭据引用已改变。' };
  return current;
}

function recheckLocalRejection(tx: ApprovalReader, approval: Approval, lookup: LookupManagedAction, nowMs: number): ActionBinding | decisions.Invalidation {
  const binding = decisions.actionFor(tx, approval.actionId).binding as ActionBinding;
  const { request } = binding;
  if (request.kind === 'vendor') {
    const { attemptId } = binding.originalAction.round;
    const pending = tx.readRow({ domain: 'execution.providerRequest', id: JSON.stringify([attemptId, request.vendorRequestId]) })?.value;
    // Negotiated native permissions use their own live binding. A managed
    // PreToolUse hook has a recorded callback but no harness.permissionReply header.
    if (!pending || pending.permissionHeader) return recheckManagedApproval(tx, approval.approvalId, lookup, nowMs);
    if (pending.closed || pending.actionId !== binding.actionId || pending.toolCallId !== request.toolCallId ||
        pending.parameterDigest !== binding.parameterDigest || tx.readRow({ domain: 'execution.reconnect', id: attemptId })?.value.hostLost) {
      return { state: 'requestClosed', reason: '原工具请求已关闭。' };
    }
  }
  if (nowMs >= binding.expiresAtMs) return decisions.expiredApproval;
  if (decisions.rules(tx).version !== binding.ruleVersion) return { state: 'targetChanged', reason: '不可逆操作清单的版本已改变。' };
  // A background subagent's card can still be refused after its round ended, while the subagent runs.
  const child = request.kind === 'vendor' ? retainedRequestLiveness(tx, request.target, request.vendorRequestId) : undefined;
  if (child && 'denied' in child) return { state: 'requestClosed', reason: '原工具请求已关闭。' };
  return bindingNow(tx, { binding, parameters: {}, coverage: [], ...(child && { childAttempt: () => child.attempt }) }, binding.ruleVersion);
}

function closeCard(tx: TransactionReader, approval: Approval, invalid: decisions.Invalidation): DomainChanges {
  const reason = invalid.state === 'targetChanged' ? invalid.reason : undefined;
  return { rows: [...decisions.invalidate(tx, approval.approvalId, invalid),
    ...setApprovalItemStatus(tx, approval.itemId, 'resolved', reason)] };
}

// Apply on a host/target change in the world writer. Reattaching an engine with the
// same vendor connection and pending request leaves both the decision and version intact.
export function refreshManagedApproval(tx: TransactionReader, approvalId: string, lookup: LookupManagedAction, nowMs = Date.now()): DomainChanges {
  const { value } = decisions.approvalFor(tx, approvalId);
  if (value.consumptionId || (value.state !== 'pending' && value.state !== 'approved')) return {};
  const current = recheckManagedApproval(tx, approvalId, lookup, nowMs);
  return 'state' in current ? closeCard(tx, value, current) : {};
}

function rejectionMail(tx: TransactionReader, request: WorkRequest<'approvals.reject'>, caller: AuthenticatedCaller,
  decision: ApprovalDecision, occurredAtMs?: number): DomainChanges {
  const binding = decisions.actionFor(tx, decision.actionId).binding;
  const { mailbox, originalAction, operation } = binding;
  const { role, conversationId } = mailbox;
  const messageId = randomUUID();
  tx.noteMemoryContext?.(messageId, {
    ...(occurredAtMs !== undefined && { occurredAtMs }),
    round: originalAction.round,
    ...(originalAction.settingsVersion !== undefined && { settingsVersion: originalAction.settingsVersion }),
  });
  const sent = sendApprovalMail(tx, request, binding, { kind: caller.principal, subjectId: caller.subjectId }, {
    messageId, recipients: [role], mentions: [role], body: `老板已驳回 ${operation}。\n${request.params.reason}`,
  });
  const wake = markMailPending(sent.message, role, tx.readRow(mailWakeupRef(role))?.version ?? 0);
  return { rows: [...sent.changes.rows, ...wake.rows], events: [...sent.changes.events, {
    eventId: randomUUID(), kind: 'approvals.correction', target: role, commandId: request.commandId, causeId: decision.actionId,
    data: { approvalId: decision.approvalId, decisionId: decision.decisionId, outcome: decision.outcome,
      message: { role, conversationId, messageId }, originalAction },
  }] };
}

type OwnerCommand = WorkRequest<'approvals.approve' | 'approvals.reject' | 'approvals.setRules'>;
type DecisionLookup = LookupManagedAction | { localRejection: LookupManagedAction };
type OwnerResult = ApprovalDecision | RuleSet;

export function executeApprovalOwnerChange(writer: TransactionPort, command: WorkRequest<'approvals.setRules'>,
  caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined, lookup: LookupManagedAction, now?: () => number): Receipt<RuleSet>;
export function executeApprovalOwnerChange(writer: TransactionPort, command: WorkRequest<'approvals.approve' | 'approvals.reject'>,
  caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined, lookup: DecisionLookup, now?: () => number): Receipt<ApprovalDecision>;
export function executeApprovalOwnerChange(writer: TransactionPort, command: OwnerCommand, caller: AuthenticatedCaller,
  control: RegisteredOwnerControl | undefined, lookup: DecisionLookup, now = Date.now): Receipt<OwnerResult> {
  const target = command.method === 'approvals.setRules' ? { targetId: decisions.rulesTargetId(command.target), row: decisions.rulesRef } :
    { targetId: command.params.approvalId, row: decisions.approvalRef(command.params.approvalId) };
  let result: OwnerResult | undefined;
  let invalidation: DomainChanges | undefined;
  // Task-10 owns authentication even on replay, denial audits, and proof redaction.
  // Its ordinary owner receipt contains a version and decision ID. These operations
  // store their own wire result in that same receipt, including on the first return.
  const receipts: TransactionPort = { commit(record, source, run) {
    return writer.commit(record, source, tx => {
      const answer = run({ ...tx,
        findReceipt(key) {
          const stored = tx.findReceipt(key);
          if (stored && 'result' in stored.receipt) result = stored.receipt.result as OwnerResult;
          return stored;
        },
        saveReceipt(key, stored) {
          if (!result || !('result' in stored.receipt)) throw new Error('Missing approval command result');
          tx.saveReceipt(key, { ...stored, receipt: { ...stored.receipt, result } });
        },
      });
      if (invalidation && 'error' in answer) tx.apply(invalidation);
      return answer;
    });
  } };
  const receipt = executeOwnerChange(receipts, command, caller, control, target, (tx, owner) => {
    if (command.method === 'approvals.setRules') {
      const change = decisions.setRules(tx, command, owner);
      result = change.result;
      return change.changes;
    }
    const { value } = decisions.approvalFor(tx, command.params.approvalId);
    if (value.state === 'pending') {
      const current = command.method === 'approvals.reject' && typeof lookup !== 'function'
        ? recheckLocalRejection(tx, value, lookup.localRejection, owner.decidedAtMs)
        : recheckManagedApproval(tx, value.approvalId, typeof lookup === 'function' ? lookup : lookup.localRejection, owner.decidedAtMs);
      if ('state' in current) {
        invalidation = closeCard(tx, value, current);
        throw new decisions.ApprovalError('WRITE_CONFLICT', current.state);
      }
    }
    const change = decisions.decide(tx, command, owner);
    result = change.result;
    const mail = command.method === 'approvals.reject' ? rejectionMail(tx, command, caller, result, owner.decidedAtMs) : {};
    return { rows: [...change.changes.rows, ...setApprovalItemStatus(tx, value.itemId, 'resolved'), ...(mail.rows ?? [])],
      events: [...change.changes.events, ...(mail.events ?? [])] };
  }, now);
  if ('error' in receipt) return receipt;
  if (!result) throw new Error('Missing committed approval receipt');
  return { ...receipt, result };
}

type ConsumeCommand = RequestEnvelope<'approvals.consume', WorldAddress, { approvalId: string; decisionId: string }>;
type ConsumptionOutcome = { consumption: ApprovalConsumption } | { state: Approval['state'] };

// Internal executor entry. Only dispatch is authority to send. The receipt remains
// queryable after restart or a lost reply and never causes a second dispatch.
export function consumeManagedAction(writer: TransactionPort, command: ConsumeCommand, caller: AuthenticatedCaller,
  lookup: LookupManagedAction, now = Date.now) {
  let dispatch: { binding: ActionBinding; consumption: ApprovalConsumption } | undefined;
  const receipt = execute<ConsumptionOutcome>(writer, command, caller, { decide(tx) {
    try {
      const { approvalId, decisionId } = command.params;
      const { value } = decisions.approvalFor(tx, approvalId);
      requireExecutor(caller, decisions.actionFor(tx, value.actionId).binding);
      if (value.decisionId !== decisionId) throw new decisions.ApprovalError('WRITE_CONFLICT', 'decisionId');
      if (value.consumptionId) {
        const prior = tx.readRow({ domain: 'approvals.consumption', id: value.consumptionId })!;
        return { status: 'applied', changes: {}, result: { consumption: prior.value as ApprovalConsumption } };
      }
      if (value.state !== 'approved') return { status: 'applied', changes: {}, result: { state: value.state } };
      const nowMs = now();
      const current = recheckManagedApproval(tx, approvalId, lookup, nowMs);
      if ('state' in current) return { status: 'applied', changes: closeCard(tx, value, current), result: { state: current.state } };
      const used = decisions.consume(tx, approvalId, decisionId, current, command.commandId, nowMs);
      dispatch = { binding: current, consumption: used.result };
      return { status: 'applied', actionId: current.actionId, changes: used.changes, result: { consumption: used.result } };
    } catch (error) { return refused(command.commandId, error); }
  } });
  return { receipt, ...(!('error' in receipt) && dispatch && { dispatch }) };
}

export const recordManagedResult: ApprovalPort['recordResult'] = (tx, result) => {
  const changes = decisions.recordResult(tx, result);
  if (!changes.rows.length) return changes;
  const { value } = decisions.approvalFor(tx, decisions.approvalIdFor(result.actionId));
  const { binding } = decisions.actionFor(tx, result.actionId);
  const resultVersion = changes.rows.find(row => row.ref.domain === 'approvals.result')!.next.version;
  return { rows: [...changes.rows, ...setApprovalItemStatus(tx, value.itemId, result.state === 'unknown' ? 'open' : 'resolved')],
    events: [{ eventId: JSON.stringify(['approvals.result', result.actionId, resultVersion]), kind: 'approvals.result',
      target: binding.mailbox.role, causeId: result.actionId, commandId: binding.originalAction.commandId, data: result }] };
};

export const approvalReadDomains = {
  'approvals.read': [
    'approvals.approval', 'approvals.action', 'approvals.decision', 'approvals.consumption', 'approvals.result', 'approvals.rules',
    'owner-inbox.item', 'occupancy.current', 'occupancy.attempt', 'occupancy.interrupt', 'execution.providerRequest', 'privacy.grant', 'organization.role', 'organization.node', 'organization.world',
  ],
  'approvals.readRules': ['approvals.rules'],
} satisfies Record<'approvals.read' | 'approvals.readRules', string[]>;

// Earlier closed rows retain their state even when no specific cause was recorded.
const stateReasons: Partial<Record<Approval['state'], string>> = {
  expired: decisions.expiredApproval.reason, requestClosed: '原请求已关闭。', targetChanged: '原动作的审批条件已改变。',
};

// Both UI entries supply a key into the same committed world snapshot.
export function readApprovalCard(tx: ApprovalReader, params: ReadApprovalParams, caller: AuthenticatedCaller,
  lookup?: LookupManagedAction, nowMs = Date.now()): ApprovalCard {
  const item = params.itemId !== undefined ? tx.readRow({ domain: 'owner-inbox.item', id: params.itemId })?.value : undefined;
  const actionId = params.actionId ?? (item?.kind === 'approval' && typeof item.sourceId === 'string' ? item.sourceId : undefined);
  const id = params.approvalId ?? (actionId !== undefined ? decisions.approvalIdFor(actionId) : undefined);
  if (id === undefined) throw new decisions.ApprovalError('INVALID_ARGUMENT', 'approvals.read');
  const { value, version } = decisions.approvalFor(tx, id);
  const action = decisions.actionFor(tx, value.actionId);
  if (caller.principal === 'role') {
    const inbox = item ?? tx.readRow({ domain: 'owner-inbox.item', id: value.itemId })?.value;
    if (!inbox || inbox.visibility === 'owner') {
      throw new decisions.ApprovalError('ACCESS_DENIED', 'approvals.read');
    }
  }
  const approval = decisions.publicApproval(value);
  let reason = value.invalidReason;
  if (lookup && !value.consumptionId && (value.state === 'pending' || value.state === 'approved')) {
    const current = recheckManagedApproval(tx, id, lookup, nowMs);
    if ('state' in current) {
      approval.state = current.state;
      reason = current.reason;
    }
  }
  const decision = value.decisionId && tx.readRow({ domain: 'approvals.decision', id: value.decisionId })!.value as ApprovalDecision;
  const consumption = value.consumptionId && tx.readRow({ domain: 'approvals.consumption', id: value.consumptionId })!.value as ApprovalConsumption;
  const result = tx.readRow({ domain: 'approvals.result', id: value.actionId })?.value as ActionResult | undefined;
  reason ??= (approval.state === 'requestClosed' ? result?.reason : undefined) ?? stateReasons[approval.state];
  if (!reason && action.binding.request.kind === 'session' && (approval.state === 'pending' || approval.state === 'approved') && !consumption)
    reason = '原调用结束即关闭。包装连接断开或原轮结束后失效，所列时间为最晚有效期。';
  return { approval, action, version, report: value.report ?? '', options: value.options ?? [], round: action.binding.originalAction.round, ...(reason && { reason }), ...(decision && { decision }), ...(consumption && { consumption }), ...(result && { result }) };
}

export function readApprovalRules(tx: ApprovalReader, caller: AuthenticatedCaller, _control?: RegisteredOwnerControl) {
  if (caller.principal !== 'owner') {
    throw new decisions.ApprovalError('ACCESS_DENIED', 'owner.control');
  }
  if (!sameInstance(caller.source, tx.world)) throw new decisions.ApprovalError('INSTANCE_MISMATCH', 'owner.instance');
  return decisions.rules(tx);
}
