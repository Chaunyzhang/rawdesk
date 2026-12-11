import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { broker } from './broker.js';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { approvalIdFor, matchesRule, rules } from '@rawdesk/approvals/decision';
import { recordManagedResult, refreshManagedApproval, recheckManagedApproval } from '@rawdesk/command-runtime/managed-action';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { ActionResult, ManagedAction } from '@rawdesk/contracts/approval';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import { sameWorld, sameInstance } from '@rawdesk/contracts/devices';
import type { ApprovalPending, ToolResult } from '@rawdesk/contracts/driver';
import { localFailure } from '@rawdesk/device-transport/local';
import { requireWorldPeer } from '@rawdesk/privacy/device-trust';
import type { ManagedToolSource } from '@rawdesk/system-integrations/git/managed-tools';
import { nativePermission, peerResultSourceRef, resultEvidence } from './provider-requests.js';
import type { LiveExecution } from '@rawdesk/contracts/harness';
import type { ApprovalReader } from './approval-commands.js';
import { launchRef, type Launch, type PeerRoute } from './peer-placement.js';
import { put } from './wake.js';

import { getValidator } from '@rawdesk/contracts/driver/validate';

const validVendorTarget = getValidator('#/definitions/VendorRoundRef');
const nonempty = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
export function validOriginalRequest(binding: ManagedToolSource['binding'], source: Pick<ManagedToolSource, 'round' | 'tree'>) {
  const request = binding.request;
  if (!request || !nonempty(binding.parameterDigest)) return false;
  if (request.kind === 'session') return nonempty(request.requestId) && nonempty(request.connectionId) && request.connectionId === source.tree.launchId;
  return request.kind === 'vendor' && nonempty(request.toolCallId) && nonempty(request.vendorRequestId) &&
    validVendorTarget(request.target) && equal(request.target.round, source.round);
}
export interface PeerObservation { peer: PeerRoute; launch?: Launch; source?: ManagedToolSource; native?: ApprovalPending }
const lossRef = (id: string) => ({ domain: 'execution.peerApprovalClosed', id });
export function hasOriginalPermitUse(tx: ApprovalReader, { permit }: Launch) {
  const use = tx.readRow({ domain: 'budget.permitUse', id: permit.permitId })?.value;
  return use?.permitId === permit.permitId && use.intentId === permit.intentId &&
    use.consumptionId === permit.consumptionId && use.attemptId === permit.binding.round.attemptId;
}
export function verifyApprovalLink(tx: ApprovalReader, launch: Launch, peer: PeerRoute, original: boolean) {
  const { round, execution } = launch.permit.binding;
  if (!sameWorld(tx.world, round.role) || !sameWorld(tx.world, peer.world) || peer.subject.peer.mode !== 'executor' ||
      !sameInstance(execution, peer.execution) || !sameInstance(execution, peer.subject.peer.address) ||
      !equal(tx.readRow(launchRef(round.attemptId))?.value, launch)) throw localFailure('ACCESS_DENIED');
  requireWorldPeer(tx, peer.subject, tx.world, peer);
  if (original && (peer.connectionGeneration !== launch.header.connectionGeneration || peer.engineLaunchId !== launch.header.engineLaunchId ||
      tx.readRow(lossRef(round.attemptId)))) throw localFailure('HOST_OFFLINE');
}

export function verifyToolEntry(tx: WriteTransaction, launch: Launch, peer: PeerRoute, source: ManagedToolSource,
  method: string, result?: ActionResult) {
  verifyApprovalLink(tx, launch, peer, method !== 'record');
  const { binding, round, tree } = source, { actionId, request } = binding;
  const stored = tx.readRow({ domain: 'approvals.action', id: actionId })?.value as ManagedAction | undefined;
  if (!equal(round, launch.permit.binding.round) || !equal(tree, launch.tree) ||
      !hasOriginalPermitUse(tx, launch) ||
      (stored && (!equal(stored.binding.originalAction.round, round) || !equal(stored.binding.request, request) ||
        stored.binding.parameterDigest !== binding.parameterDigest || !sameInstance(stored.binding.execution, peer.execution))))
    throw localFailure('ACCESS_DENIED');
  if (!validOriginalRequest(binding, source)) throw localFailure('ACCESS_DENIED');
  if (request.kind === 'session') {
    if (actionId !== JSON.stringify([round.attemptId, 'action', tree.launchId, request.requestId]))
      throw localFailure('ACCESS_DENIED');
  } else if (request.kind === 'vendor') {
    const evidence = tx.readRow({ domain: 'execution.finalEvidence', id: actionId })?.value;
    if (!evidence || !equal(evidence.round, round) || evidence.kind !== 'action') throw localFailure('ACCESS_DENIED');
    const fact = JSON.parse(String(evidence.body));
    if (!equal(fact.target, request.target) || fact.vendorRequestId !== request.vendorRequestId ||
        fact.toolCallId !== request.toolCallId || fact.parameterDigest !== binding.parameterDigest) throw localFailure('ACCESS_DENIED');
  } else throw localFailure('ACCESS_DENIED');
  if (method === 'record') {
    const approval = tx.readRow({ domain: 'approvals.approval', id: approvalIdFor(actionId) })?.value;
    if (!stored || result?.actionId !== actionId || !approval?.consumptionId || result.consumptionId !== approval.consumptionId)
      throw localFailure('ACCESS_DENIED');
  }
}

// The driver asks for this authority after it receives execute, immediately before answering its vendor.
export function checkIssuedPermission(tx: WriteTransaction, launch: Launch, peer: PeerRoute, live: LiveExecution) {
  if (live.intent.kind !== 'permissionReply') return;
  verifyApprovalLink(tx, launch, peer, true);
  if (live.intent.decision !== 'allow') return;
  if (!hasOriginalPermitUse(tx, launch)) throw localFailure('ACCESS_DENIED');
  const pending = nativePermission(tx, live.intent.actionId);
  if (!pending) throw localFailure('WRITE_CONFLICT');
  if (live.permission?.basis === 'ownerDecision') {
    const fresh = recheckManagedApproval(tx, live.permission.decision.approvalId, () => pending.action);
    if ('state' in fresh || !equal(fresh, live.permission.binding)) throw localFailure('WRITE_CONFLICT');
  } else {
    const { binding, parameters } = pending.action;
    if (live.permission?.basis === 'ownerAnswer' && !pending.request.ownerAsk) throw localFailure('ACCESS_DENIED');
    const skipExpiry = live.permission?.basis === 'ownerAnswer';
    const skipRule = live.permission?.basis === 'ownerAnswer' && pending.request.ownerAsk && pending.request.brakeChecked;
    if ((!skipExpiry && Date.now() >= binding.expiresAtMs) || (!skipRule && rules(tx).rules.some(rule => matchesRule(rule, binding.operation, binding.target, parameters))))
      throw localFailure('WRITE_CONFLICT');
  }
}

export function settleUnconfirmedAction(tx: WriteTransaction, actionId: string, reason: string, notSent = false) {
  const approval = tx.readRow({ domain: 'approvals.approval', id: approvalIdFor(actionId) })?.value;
  const previous = tx.readRow({ domain: 'approvals.result', id: actionId })?.value;
  if (typeof approval?.consumptionId === 'string' && (!previous || previous.state === 'unknown' && notSent))
    tx.apply(recordManagedResult(tx, { actionId, consumptionId: approval.consumptionId, state: notSent ? 'notApplied' : 'unknown', reason }));
}

export function recordRemoteToolReport(db: DatabaseSync, tx: WriteTransaction, report: ToolResult) {
  const { target, toolCallId, activity } = report;
  if (activity?.isError !== false || !tx.readRow(launchRef(target.round.attemptId))) return;
  const rows = db.prepare(`SELECT id FROM current_rows WHERE domain='approvals.action'
    AND value_json->>'$.binding.originalAction.round.attemptId'=? AND value_json->>'$.binding.request.toolCallId'=?`).all(target.round.attemptId, toolCallId);
  if (rows.length !== 1) return;
  const actionId = String(rows[0]!.id);
  const { binding } = tx.readRow({ domain: 'approvals.action', id: actionId })!.value as ManagedAction;
  const approval = tx.readRow({ domain: 'approvals.approval', id: approvalIdFor(actionId) })?.value;
  const prior = tx.readRow({ domain: 'approvals.result', id: actionId })?.value;
  // A Bash exit does not establish a protected git/gh effect. Its wrapper owns the receipt.
  if (typeof approval?.consumptionId !== 'string' || prior && prior.state !== 'unknown' || /^(git|gh)(\.|$)/.test(binding.operation) ||
      binding.request.kind !== 'vendor' || !equal(binding.request.target, target)) return;
  tx.apply(recordManagedResult(tx, { actionId, consumptionId: approval.consumptionId, state: 'confirmed', evidenceRef: report.sourceRef }));
}

export function actionExecution(db: DatabaseSync, actionId: string): InstanceAddress | undefined {
  const row = db.prepare("SELECT value_json->'$.binding.execution' AS address FROM current_rows WHERE domain='approvals.action' AND id=?").get(actionId);
  if (row?.address) return JSON.parse(String(row.address));
}

// The transport reports its own lost generation. A late close never shuts a newer launch.
export function closePeerApprovals(db: DatabaseSync, tx: WriteTransaction, execution: InstanceAddress, generation: number) {
  const launches = db.prepare(`SELECT id FROM current_rows WHERE domain='execution.remoteLaunch'
    AND value_json->>'$.permit.binding.execution.deviceId'=? AND value_json->>'$.permit.binding.execution.instanceId'=?
    AND value_json->>'$.header.connectionGeneration'<=?
    AND NOT EXISTS (SELECT 1 FROM current_rows closed WHERE closed.domain='execution.peerApprovalClosed' AND closed.id=current_rows.id)`).all(execution.deviceId, execution.instanceId, generation);
  for (const row of launches) {
    closeAttemptApprovals(db, tx, String(row.id), generation);
  }
}

export function closeAttemptApprovals(db: DatabaseSync, tx: WriteTransaction, attemptId: string, generation: number) {
  if (!tx.readRow(lossRef(attemptId))) put(tx, lossRef(attemptId), { generation });
  const actions = db.prepare(`SELECT id FROM current_rows WHERE domain='approvals.action'
    AND value_json->>'$.binding.originalAction.round.attemptId'=?`).all(attemptId);
  for (const { id } of actions) {
    const actionId = String(id), approvalId = approvalIdFor(actionId);
    const approval = tx.readRow({ domain: 'approvals.approval', id: approvalId })?.value;
    if (!approval || tx.readRow({ domain: 'approvals.result', id: actionId })) continue;
    if (typeof approval.consumptionId === 'string')
      tx.apply(recordManagedResult(tx, { actionId, consumptionId: approval.consumptionId, state: 'unknown', reason: '执行机连接已断开，原调用的效果待核对。' }));
    else if (approval.state === 'pending' || approval.state === 'approved') tx.apply(refreshManagedApproval(tx, approvalId, () => undefined));
  }
}

export async function reconcilePeerApproval(options: Start, db: DatabaseSync, commit: Commit,
  wire: WireCommandEnvelope, caller: AuthenticatedCaller, handler: CommandHandler) {
  const command = wire as HarnessRequest<'actions.reconcile'>;
  const { actionId, disposition } = command.params;
  if (typeof actionId !== 'string' || disposition !== 'check') return;
  const execution = actionExecution(db, actionId);
  if (!execution || sameInstance(execution, options.instance)) return;
  const checked = commit('execution.checkRemoteResult', tx => {
    const check = handler.decide(tx, wire, caller);
    if ('error' in check || check.result?.state !== 'unknown') return;
    const approval = tx.readRow({ domain: 'approvals.approval', id: approvalIdFor(actionId) })?.value;
    const original = tx.readRow(launchRef(command.params.round.attemptId))?.value as Launch | undefined;
    if (original && typeof approval?.consumptionId === 'string')
      return { key: { original, actionId, consumptionId: approval.consumptionId }, sourceRef: check.result.sourceRef };
  });
  if (!checked) return;
  const { key } = checked;
  let lookup: { peer: PeerRoute; result?: ActionResult } | undefined;
  try {
    lookup = await broker(options, { peerExecution: { world: command.params.round.role, execution,
      method: 'approval', query: { check: key } } });
  } catch { /* The committed release remains open for later read-only verification. */ }
  commit('execution.recordRemoteResult', tx => {
    if (tx.readRow({ domain: 'approvals.approval', id: approvalIdFor(actionId) })?.value.consumptionId !== key.consumptionId) return;
    const previous = tx.readRow({ domain: 'approvals.result', id: actionId })?.value as ActionResult | undefined;
    let result = previous;
    if (!previous || previous.state === 'unknown') {
      if (lookup?.result?.actionId === actionId && lookup.result.consumptionId === key.consumptionId) {
        try { verifyApprovalLink(tx, key.original, lookup.peer, false); result = lookup.result; }
        catch { /* The original grant no longer applies to this result. */ }
      }
      result ??= { actionId, consumptionId: key.consumptionId, state: 'unknown', reason: '尚未取得原执行机的工具结果。' };
      if (result !== previous) tx.apply(recordManagedResult(tx, result));
    }
    // The same check can arrive again carrying the evidence it originally observed.
    if (result && typeof checked.sourceRef === 'string' && checked.sourceRef !== resultEvidence(actionId, result)) {
      const prior = peerResultSourceRef(actionId, checked.sourceRef);
      if (!tx.readRow(prior)) put(tx, prior, { consumptionId: key.consumptionId });
    }
  });
}

export function peerReconciliation(options: Start, db: DatabaseSync, commit: Commit, handler: CommandHandler,
  run: (command: WireCommandEnvelope, caller: AuthenticatedCaller) => Promise<import('@rawdesk/contracts/base').Receipt>) {
  return async (command: WireCommandEnvelope, caller: AuthenticatedCaller) => {
    await reconcilePeerApproval(options, db, commit, command, caller, handler);
    return run(command, caller);
  };
}
