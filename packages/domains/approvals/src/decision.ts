import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  ActionBinding, ActionResult, Approval, ApprovalConsumption, ApprovalDecision, ApprovalTarget,
  ApproveParams, IrreversibleRule, ManagedAction, RejectParams, RuleSet, SetRulesParams,
} from '@rawdesk/contracts/approval';
import type { CompanyAddress, MessageAuthor, RequestEnvelope } from '@rawdesk/contracts/base';
import type { InboxItem, OwnerDecision } from '@rawdesk/contracts/owner';
import { getValidator } from '@rawdesk/contracts/approval/validate';

type Reader = {
  company: CompanyAddress;
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
};
type DecisionRequest = RequestEnvelope<'approvals.approve', CompanyAddress, ApproveParams>
  | RequestEnvelope<'approvals.reject', CompanyAddress, RejectParams>;
type Report = { report?: string; options?: string[]; reportAuthor?: Pick<MessageAuthor, 'kind' | 'subjectId'> };
type StoredApproval = Approval & Report & { decisionId?: string; consumptionId?: string; conditionsDigest?: string; invalidReason?: string };
export type InactiveState = Extract<Approval['state'], 'requestClosed' | 'expired' | 'targetChanged'>;
export type Invalidation = { state: InactiveState; reason: string };
export const expiredApproval = { state: 'expired', reason: '审批已过有效期。' } as const;

export class ApprovalError extends Error {
  constructor(readonly code: 'WRITE_CONFLICT' | 'ACCESS_DENIED' | 'INVALID_ARGUMENT' | 'INSTANCE_MISMATCH', readonly location: string) {
    super(location);
  }
}

function change(domain: string, id: string, value: Record<string, unknown>, version = 0) {
  return { ref: { domain, id }, expectedVersion: version, next: { version: version + 1, value } };
}

export const rulesRef = { domain: 'approvals.rules', id: 'company' };
export const rulesTargetId = (company: CompanyAddress) => 'approvals.rules:' + company.companyId;
export const approvalRef = (id: string) => ({ domain: 'approvals.approval', id });
export const approvalIdFor = (actionId: string) => 'approval/' + actionId;

export function rules(tx: Reader): RuleSet {
  const row = tx.readRow(rulesRef);
  return row ? row.value as RuleSet : { version: 0, rules: [] };
}

export function matchesRule(rule: IrreversibleRule, operation: string, target: ApprovalTarget, parameters: Record<string, unknown>) {
  const repository = target.kind === 'pullRequestMerge' ? target.pullRequest?.repository : parameters.repository;
  const branch = target.kind === 'pullRequestMerge' ? target.targetBranch : parameters.targetBranch;
  return rule.operation === operation && (rule.repository === undefined || rule.repository === repository)
    && (rule.targetBranch === undefined || rule.targetBranch === branch)
    && Object.entries(rule.parameters ?? {}).every(([key, value]) =>
      Object.hasOwn(parameters, key) && isDeepStrictEqual(value, parameters[key]));
}

// Task-10 verifies the full signed operation. Only its decision for this row/version is usable here.
function checkOwner(request: { method: string; commandId: string; expectedVersion?: number }, owner: Pick<OwnerDecision, 'operation' | 'commandId' | 'targetId' | 'targetVersion'>,
  targetId: string, version: number) {
  if (owner.operation !== request.method || owner.commandId !== request.commandId || owner.targetId !== targetId) {
    throw new ApprovalError('ACCESS_DENIED', 'owner.decision');
  }
  if (request.expectedVersion !== version || owner.targetVersion !== version) {
    throw new ApprovalError('WRITE_CONFLICT', 'expectedVersion');
  }
}

export function setRules(tx: Reader, request: RequestEnvelope<'approvals.setRules', CompanyAddress, Pick<SetRulesParams, 'rules'>>,
  owner: Pick<OwnerDecision, 'operation' | 'commandId' | 'targetId' | 'targetVersion'>) {
  const version = rules(tx).version;
  checkOwner(request, owner, rulesTargetId(tx.company), version);
  const result: RuleSet = { rules: request.params.rules, version: version + 1 };
  return { result, changes: { rows: [change(rulesRef.domain, rulesRef.id, result, version)] } };
}

export function actionFor(tx: Reader, actionId: string): ManagedAction<'wire'> {
  const row = tx.readRow({ domain: 'approvals.action', id: actionId });
  if (!row) throw new ApprovalError('INVALID_ARGUMENT', 'actionId');
  return row.value as ManagedAction<'wire'>;
}

export function approvalFor(tx: Reader, approvalId: string) {
  const row = tx.readRow(approvalRef(approvalId));
  if (!row) throw new ApprovalError('INVALID_ARGUMENT', 'approvalId');
  return { value: row.value as StoredApproval, version: row.version };
}

// Keep the row's internal references out of the wire projection.
export function publicApproval({ approvalId, actionId, itemId, state }: Approval): Approval {
  return { approvalId, actionId, itemId, state };
}

export function request(tx: Reader, action: ManagedAction<'wire'>, item: InboxItem<'wire'>, conditionsDigest?: string, content: Report = {}, unpinnedConditions?: string) {
  const { actionId } = action.binding;
  const approvalId = approvalIdFor(actionId);
  const previous = tx.readRow(approvalRef(approvalId));
  if (previous) {
    const original = actionFor(tx, actionId);
    const rows = [];
    if (unpinnedConditions !== undefined && previous.value.state === 'pending' &&
        original.binding.target.kind === 'pullRequestMerge' && !original.binding.target.baseSha &&
        action.binding.target.kind === 'pullRequestMerge' && action.binding.target.baseSha) {
      const { baseSha, ...withoutBase } = action.binding.target;
      if (!isDeepStrictEqual(original.binding, { ...action.binding, target: withoutBase }) ||
          previous.value.conditionsDigest !== unpinnedConditions) throw new ApprovalError('WRITE_CONFLICT', 'actionId');
      const ref = { domain: 'approvals.action', id: actionId };
      rows.push(change(ref.domain, ref.id, { ...original, binding: { ...original.binding,
        target: { ...original.binding.target, baseSha } }, bindingDigest: action.bindingDigest }, tx.readRow(ref)!.version));
    } else if (!isDeepStrictEqual(original.binding, action.binding) || original.bindingDigest !== action.bindingDigest ||
        previous.value.conditionsDigest !== conditionsDigest) throw new ApprovalError('WRITE_CONFLICT', 'actionId');
    const stored = previous.value as StoredApproval;
    // A callback may have opened the card before the agent's explicit request.
    // Only a pending card can receive its report. Refreshes carry no edits.
    const updated = { ...stored, ...content, conditionsDigest, ...(rows.length && { firstBindingDigest: original.bindingDigest }) };
    if (stored.state === 'pending' && !isDeepStrictEqual(updated, stored))
      rows.push(change('approvals.approval', approvalId, updated, previous.version));
    return { result: publicApproval(stored), changes: { rows } };
  }
  const result: Approval = { approvalId, actionId, itemId: item.itemId, state: 'pending' };
  const stored: StoredApproval = { ...result, ...content, ...(conditionsDigest !== undefined && { conditionsDigest }) };
  return { result, changes: { rows: [
    change('approvals.action', actionId, action), change('approvals.approval', approvalId, stored),
  ] } };
}

export function bindingInvalidation(original: ActionBinding<'wire'>, current: ActionBinding<'wire'>, nowMs: number): Invalidation | undefined {
  if (nowMs >= original.expiresAtMs) return expiredApproval;
  if (!isDeepStrictEqual(original.request, current.request)) return { state: 'requestClosed', reason: '原工具调用或其连接已改变。' };
  if (!isDeepStrictEqual(original.originalAction.round, current.originalAction.round) || !isDeepStrictEqual(original.execution, current.execution)) {
    return { state: 'requestClosed', reason: '原轮或执行实例已改变。' };
  }
  if (original.ruleVersion !== current.ruleVersion) return { state: 'targetChanged', reason: '不可逆操作清单的版本已改变。' };
  if (original.grantVersion !== current.grantVersion) return { state: 'targetChanged', reason: '凭据授权版本已改变。' };
  if (original.target.kind === 'pullRequestMerge' && current.target.kind === 'pullRequestMerge') {
    for (const key of ['headSha', 'baseSha'] as const) {
      const expected = original.target[key], observed = current.target[key];
      if (expected && expected !== observed)
        return { state: 'targetChanged', reason: `目标版本已改变。审批绑定的 ${key} 为 ${expected}，当前观测为 ${observed ?? '未提供'}。` };
    }
  }
  if (!isDeepStrictEqual(original.target, current.target)) return { state: 'targetChanged', reason: '操作目标或目标版本已改变。' };
  if (original.parameterDigest !== current.parameterDigest) return { state: 'targetChanged', reason: '原工具调用的参数已改变。' };
  if (!isDeepStrictEqual(original, current)) return { state: 'targetChanged', reason: '原动作的绑定条件已改变。' };
}

export function invalidate(tx: Reader, approvalId: string, { state, reason }: Invalidation) {
  const { value, version } = approvalFor(tx, approvalId);
  if (value.consumptionId || (value.state !== 'approved' && value.state !== 'pending')) return [];
  return [change('approvals.approval', approvalId, { ...value, state, invalidReason: reason }, version)];
}

export function decide(tx: Reader, request: DecisionRequest, owner: OwnerDecision) {
  const { approvalId, actionId, bindingDigest } = request.params;
  const { value, version } = approvalFor(tx, approvalId);
  checkOwner(request, owner, approvalId, version);
  if (value.state === 'requestClosed' || value.state === 'expired' || value.state === 'targetChanged') {
    throw new ApprovalError('WRITE_CONFLICT', value.state);
  }
  const action = actionFor(tx, value.actionId);
  if (value.state !== 'pending' || value.actionId !== actionId || action.bindingDigest !== bindingDigest ||
      owner.decidedAtMs >= action.binding.expiresAtMs || action.binding.ruleVersion !== rules(tx).version) {
    throw new ApprovalError('WRITE_CONFLICT', 'approvals.approval');
  }
  if (request.method === 'approvals.reject' && !request.params.reason.trim()) {
    throw new ApprovalError('INVALID_ARGUMENT', 'params.reason');
  }
  const { decisionId } = owner;
  const result: ApprovalDecision = request.method === 'approvals.approve' ? { approvalId, actionId, decisionId, outcome: 'approved' } :
    { approvalId, actionId, decisionId, outcome: 'rejected', reason: request.params.reason };
  return { result, changes: { rows: [
    change('approvals.decision', result.decisionId, result),
    change('approvals.approval', approvalId, { ...value, state: result.outcome, decisionId: result.decisionId }, version),
  ], events: [{
    eventId: randomUUID(), kind: 'approvals.' + result.outcome, target: action.binding.mailbox.role,
    commandId: request.commandId, causeId: actionId, data: { approvalId, decisionId: result.decisionId, itemId: value.itemId },
  }] } };
}

// The caller resolves current from the live request inside this same write transaction.
export function consume(tx: Reader, approvalId: string, decisionId: string, current: ActionBinding<'wire'>, commandId: string, nowMs: number) {
  const { value, version } = approvalFor(tx, approvalId);
  const original = actionFor(tx, value.actionId).binding;
  const decision = tx.readRow({ domain: 'approvals.decision', id: decisionId })?.value as ApprovalDecision | undefined;
  if (value.state !== 'approved' || value.decisionId !== decisionId || decision?.outcome !== 'approved' ||
      decision.approvalId !== approvalId || decision.actionId !== value.actionId || value.consumptionId ||
      rules(tx).version !== original.ruleVersion || bindingInvalidation(original, current, nowMs)) {
    throw new ApprovalError('WRITE_CONFLICT', 'approvals.consume');
  }
  const result: ApprovalConsumption = {
    approvalId, actionId: value.actionId, decisionId, consumptionId: randomUUID(), commandId, consumedAtMs: nowMs,
    dispatchState: original.request.kind === 'vendor' ? 'releasedUnconfirmed' : 'possiblySent',
  };
  const audit = {
    ...result, auditId: randomUUID(), identityKind: 'role', subjectId: original.originalAction.round.role.roleId,
    operation: 'approvals.consume', ruleVersion: original.ruleVersion, grantVersion: original.grantVersion,
  };
  return { result, changes: { rows: [
    change('approvals.consumption', result.consumptionId, result),
    change('approvals.approval', approvalId, { ...value, consumptionId: result.consumptionId }, version),
    change('approvals.audit', audit.auditId, audit),
  ], events: [{ eventId: result.consumptionId, kind: 'approvals.consumed', target: original.mailbox.role,
    commandId, causeId: value.actionId, data: result }] } };
}

export function recordResult(tx: Reader, result: ActionResult) {
  if (!getValidator('#/definitions/ActionResult')(result)) throw new ApprovalError('INVALID_ARGUMENT', 'approvals.result');
  const { actionId } = result;
  const original = actionFor(tx, actionId);
  const { value, version } = approvalFor(tx, approvalIdFor(actionId));
  if (value.consumptionId !== result.consumptionId || (!value.consumptionId && result.state !== 'notApplied')) {
    throw new ApprovalError('WRITE_CONFLICT', 'consumptionId');
  }
  const confirmedMerge = result.state === 'confirmed' && original.binding.target.kind === 'pullRequestMerge';
  if (confirmedMerge !== (result.resultCommit !== undefined)) throw new ApprovalError('INVALID_ARGUMENT', 'resultCommit');
  const previous = tx.readRow({ domain: 'approvals.result', id: actionId });
  if (previous && isDeepStrictEqual(previous.value, result)) return { rows: [] };
  if (previous && previous.value.state !== 'unknown') throw new ApprovalError('WRITE_CONFLICT', 'approvals.result');
  const rows = [change('approvals.result', actionId, result, previous?.version)];
  if (!value.consumptionId && (value.state === 'pending' || value.state === 'approved')) {
    rows.push(change('approvals.approval', value.approvalId, { ...value, state: 'requestClosed', invalidReason: result.reason }, version));
  }
  return { rows };
}
