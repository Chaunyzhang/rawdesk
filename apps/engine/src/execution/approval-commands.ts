import { worldCommit } from '../runtime/writer-commands.js';
import { actionExecution, hasOriginalPermitUse, settleUnconfirmedAction, recordRemoteToolReport, verifyApprovalLink, validOriginalRequest, verifyToolEntry, type PeerObservation } from './peer-approval.js';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import { sameInstance } from '@rawdesk/contracts/devices';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { BroadcastChannel } from 'node:worker_threads';
import { approvalIdFor, approvalRef, matchesRule, rules } from '@rawdesk/approvals/decision';
import {
  executeApprovalOwnerChange, readApprovalCard, recheckManagedApproval, refreshManagedApproval,
  requestApprovalHandler, retainedRequestLiveness, type ChildDenial, type LookupManagedAction,
} from '@rawdesk/command-runtime/managed-action';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import type { AccountReport } from '@rawdesk/contracts/driver';
import { checkInboundHeader } from '@rawdesk/command-runtime/round-ports';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import {
  readExecutionScope, type CommandError, type WorldAddress, type WireCommandEnvelope,
} from '@rawdesk/contracts/base';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import { grantRef } from '@rawdesk/privacy/grant';
import { localFailure } from '@rawdesk/device-transport/local';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { managedToolCaller } from '@rawdesk/sqlite-store/writer-epoch';
import {
  bindManagedTool, createManagedToolLedger, validPeerToolPacket, type ManagedToolSource, type OriginalToolRequest,
} from '@rawdesk/system-integrations/git/managed-tools';
import { originalOwnership } from '../memory/consume-final.js';
import type { WorldCommand, WriterAction, Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { closeChildPermission, ingestSubagentReport, observeBackgroundTool } from './subagent-reports.js';
import { recordDriverAccountState, recordTerminalAccountState } from './account-recovery.js';
import { submitApprovalReport } from './approval-request.js';
import { failure, broker } from './broker.js';
import { ingestInterventionReport } from './intervene.js';
import { launchRef } from './peer-placement.js';
import { endedRoundMeterSession, liveChildRequest, nativePermission } from './provider-requests.js';
import type { LiveControl } from './round-control.js';
import { managedToolAdmission } from './managed-tool-admission.js';
import { attemptRef, intentRef, put, type MailIntent } from './wake.js';
import { fault } from '@rawdesk/diagnostics/log';

export type ApprovalReader = Parameters<LookupManagedAction>[0];
function originalTool(tx: ApprovalReader, source: ManagedToolSource, id: string): OriginalToolRequest | undefined {
  const { round, tree, binding } = source;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt | undefined;
  if (!intent || !attempt || id !== binding.actionId || !isDeepStrictEqual(intent.round, round) ||
      !isDeepStrictEqual(intent.tree, tree) || !isDeepStrictEqual(attempt.binding.round, round)) return;
  if (!validOriginalRequest(binding, source)) return;
  const { request } = binding;
  let originalRef: string;
  if (request.kind === 'vendor') {
    const evidence = tx.readRow({ domain: 'execution.finalEvidence', id })?.value;
    if (!evidence || evidence.kind !== 'action') return;
    const fact = JSON.parse(String(evidence.body));
    if (fact.vendorRequestId !== request.vendorRequestId || fact.toolCallId !== request.toolCallId ||
        fact.parameterDigest !== binding.parameterDigest || !isDeepStrictEqual(fact.target, request.target)) return;
    originalRef = String(evidence.originalRef);
  } else {
    if (request.kind !== 'session') return;
    originalRef = request.connectionId + '/' + request.requestId;
  }
  const frozen = source.credentialRef && intent.credentials.find(([ref]) => ref === source.credentialRef);
  if (source.credentialRef && !frozen) return;
  const owner = readExecutionScope(tx.world.worldId, attempt.binding);
  // A background subagent's or live self-wake turn's call keeps its ended round while the seat and tree stay live.
  const reqRow = request.kind === 'vendor' ? tx.readRow({ domain: 'execution.providerRequest',
    id: JSON.stringify([round.attemptId, request.vendorRequestId]) })?.value : undefined;
  const retained = request.kind === 'vendor' && (reqRow?.child || reqRow?.selfWake) ? request : undefined;
  return { binding: { ...binding, ...owner, originalAction: { ...owner, sourceId: id, originalRef, round, holder: intent.execution,
    commandId: intent.commandId, causeId: intent.causeId, settingsVersion: attempt.binding.settingsVersion },
    execution: intent.execution,
    mailbox: { role: round.role, conversationId: intent.conversationId, messageId: 'approval.mail/' + id } },
    ...(frozen && { credential: { credentialRef: frozen[0], version: frozen[1] } }), coverage: source.coverage,
    ...(retained && { childAttempt(reader: ApprovalReader) {
      const live = retainedRequestLiveness(reader, retained.target, retained.vendorRequestId, id);
      return live && 'attempt' in live ? live.attempt : undefined;
    } }) };
}

// The original round's own pre-terminal call may run only while that round is open;
// a background subagent's or post-terminal self-wake call stays live while the child and/or seat stay live.
export function originalDenial(tx: ApprovalReader, source: ManagedToolSource): ChildDenial | undefined {
  const { request, actionId } = source.binding;
  if (request.kind !== 'vendor') return;
  const retained = retainedRequestLiveness(tx, request.target, request.vendorRequestId, actionId);
  if (retained) return 'denied' in retained ? retained.denied : undefined;
  const attempt = tx.readRow(attemptRef(source.round.attemptId))?.value as RoundAttempt | undefined;
  if (!attempt || attempt.terminalSourceId !== undefined || !['starting', 'inRound', 'waitingOwner'].includes(attempt.state)) return 'parentEnded';
}

export type ToolObservation = ManagedToolSource | PeerObservation | null;
export function lookupTool(observation?: ToolObservation): LookupManagedAction {
  return (tx, id) => {
    let source = observation;
    if (source && 'peer' in source) {
      const { launch, peer, native } = source;
      if (!launch || !hasOriginalPermitUse(tx, launch)) return;
      try { verifyApprovalLink(tx, launch, peer, true); } catch { return; }
      if (!source.source) {
        const pending = nativePermission(tx, id);
        if (pending && native && isDeepStrictEqual(native.target, pending.request.target) &&
            native.toolCallId === pending.request.toolCallId && native.vendorRequestId === pending.request.vendorRequestId &&
            native.parameterDigest === pending.request.parameterDigest) return pending.action;
        return;
      }
      if (!isDeepStrictEqual(launch.tree, source.source.tree) || !isDeepStrictEqual(launch.permit.binding.round, source.source.round)) return;
      source = source.source;
    }
    if (!source) return nativePermission(tx, id)?.action;
    const original = originalTool(tx, source, id);
    if (original) return bindManagedTool(original, source.observed);
  };
}
export function observeTool(options: Start, world: WorldAddress, actionId: string, pinBase?: boolean, mode: 'fresh' | 'read' | 'last' = 'fresh', execution?: InstanceAddress) {
  if (execution && !sameInstance(execution, options.instance)) return broker<PeerObservation>(options, { peerExecution: {
    method: 'approval', world, execution, query: { actionId, pinBase, cached: mode === 'last', preview: mode === 'read' } } }).then(observed => {
      if (!observed?.peer?.execution || !sameInstance(observed.peer.execution, execution)) throw localFailure('HOST_OFFLINE');
      return observed;
    });
  return broker<ManagedToolSource | null>(options, { approval: { world, actionId, pinBase, cached: mode === 'last', preview: mode === 'read' } });
}
export function observationError(error: unknown, commandId: string): CommandError {
  const problem = failure(error, commandId).error;
  return problem.location === 'local' ? { ...problem, location: '暂时无法核对原调用的执行状态。' } : problem;
}

type ReportArgs = Parameters<typeof ingestInterventionReport>;
export function reportWithApprovals(db: ReportArgs[0], tx: ReportArgs[1], budget: Parameters<typeof ingestSubagentReport>[2],
  link: ReportArgs[3], tree: ReportArgs[4], report: AccountReport | ReportArgs[5], root?: string) {
  if (report.kind === 'driver.accountState') {
    const ref = { domain: 'execution.report', id: JSON.stringify([report.target.round.attemptId, report.header.requestId]) };
    const { header, ...fact } = report;
    const prior = tx.readRow(ref)?.value;
    if (checkInboundHeader(link, header) || !isDeepStrictEqual(
        (tx.readRow(intentRef(report.target.round.attemptId))?.value as MailIntent | undefined)?.tree, tree)) throw Error('Wrong account report link');
    if (prior && !isDeepStrictEqual(prior.fact, fact)) throw Error('Conflicting account report');
    if (!prior) {
      recordDriverAccountState(tx, link, tree, report, db, budget);
      put(tx, ref, { fact, header, commitSequence: tx.commitSequence });
    }
    return { kind: 'driver.reportAck' as const, header: { ...header, sender: link.local, receiver: link.peer },
      commitSequence: Number(prior?.commitSequence ?? tx.commitSequence) };
  }
  if (report.kind === 'driver.subagent') return ingestSubagentReport(db, tx, budget, link, tree, report);
  const meterSession = report.kind === 'driver.meterReading' ? endedRoundMeterSession(tx, link, report) : undefined;
  const ack = ingestInterventionReport(db, tx, budget, link, tree,
    meterSession && report.kind === 'driver.meterReading' ? { ...report, session: meterSession } : report);
  if (report.kind === 'driver.toolResult') recordRemoteToolReport(db, tx, report);
  if (report.kind === 'driver.vendorReply') closeChildPermission(tx, report);
  if (report.kind === 'driver.terminal') recordTerminalAccountState(tx, report, root);
  if ((report.kind === 'driver.activity' && report.activity.kind === 'backgroundTask') ||
      (report.kind === 'driver.toolResult' && report.activity?.taskId && report.activity.toolName !== 'Agent' && report.activity.toolName !== 'Task')) {
    const taskId = report.activity?.taskId;
    if (taskId) {
      // Older translators can label a child task update as ordinary background work.
      const { sessionId, attemptId } = report.target.round;
      const end = JSON.stringify([sessionId, attemptId, 'subagent']);
      const knownChild = db.prepare(`SELECT 1 FROM current_rows WHERE domain='occupancy.liveResource'
        AND id>=? AND id<? AND value_json->>'$.resource.child.taskId'=? LIMIT 1`).get(end.slice(0, -1) + ',', end, taskId);
      let childTask = !!knownChild;
      let ended = false;
      if (report.kind === 'driver.activity') {
        try {
          const fact = JSON.parse(report.body);
          childTask ||= fact.task_id === taskId && fact.task_type === 'local_agent';
          ended = fact.task_id === taskId && (fact.subtype === 'task_notification' || ['completed','failed','stopped'].includes(fact.status));
        } catch { /* Unstructured progress has no terminal evidence. */ }
      }
      if (!childTask) observeBackgroundTool(tx, { kind: 'tool', requestId: taskId, sourceRef: report.sourceRef,
        state: 'live', target: report.target }, ended ? report.sourceRef : undefined);
    }
  }
  if (report.kind === 'driver.terminal' || (report.kind === 'driver.vendorReply' && report.outcome !== 'acknowledged')) {
    const match = report.kind === 'driver.terminal' ? [] : [report.vendorRequestId];
    const entries = db.prepare("SELECT id FROM current_rows WHERE domain='approvals.action' AND value_json->>'$.binding.originalAction.round.attemptId'=?" +
      (match.length ? " AND value_json->>'$.binding.request.vendorRequestId'=?" : '')).all(report.target.round.attemptId, ...match);
    for (const entry of entries) {
      if (report.kind === 'driver.terminal' && (nativePermission(tx, String(entry.id))?.child || liveChildRequest(tx, String(entry.id)))) continue;
      if (report.kind === 'driver.terminal' && tx.readRow(launchRef(report.target.round.attemptId)))
        settleUnconfirmedAction(tx, String(entry.id), '原轮已结束，尚未取得这次工具调用的结果。');
      tx.apply(refreshManagedApproval(tx, approvalIdFor(String(entry.id)), () => undefined));
    }
  }
  return ack;
}
export function notifyRemoteDecision(options: Start, world: WorldAddress, execution: InstanceAddress, actionId?: string, pinBase?: boolean) {
  void broker(options, { peerExecution: { method: 'approval', world, execution, query: { changed: true, actionId, pinBase } } }).catch(() => {});
}
export function notifyDecisions(options: Start, world: WorldAddress, controls: ReadonlyMap<string, LiveControl>, db?: DatabaseSync) {
  return function decisionsChanged(actionId?: string, pinBase?: boolean) {
    if (actionId === undefined) {
      for (const control of controls.values()) control.permissions?.();
    } else {
      const row = db?.prepare(`SELECT value_json->>'$.binding.originalAction.round.role.roleId' AS role,
        value_json->>'$.binding.originalAction.round.attemptId' AS attempt FROM current_rows
        WHERE domain='approvals.action' AND id=?`).get(actionId);
      const control = row && controls.get(String(row.role));
      if (control && control.attemptId === row.attempt) control.permissions?.();
    }
    const rows = db?.prepare(`SELECT DISTINCT value_json->'$.binding.execution' AS address FROM current_rows
      WHERE domain='approvals.action' AND (? IS NULL OR id=?)`).all(actionId ?? null, actionId ?? null) ?? [];
    for (const { address } of rows) {
      const execution = JSON.parse(String(address));
      if (!sameInstance(execution, options.instance)) notifyRemoteDecision(options, world, execution, actionId, pinBase);
    }
    // A wake carries no authority. The original waiters re-read the writer's decision.
    void broker(options, { approval: { world, changed: true, actionId, pinBase } })
      .catch(error => fault(error, { segment: 'approval-notification' }));
  };
}

export function approvalRequestCommand(deps: {
  options: Start; world: WorldAddress; db: DatabaseSync; writer: TransactionPort;
  committed: BroadcastChannel; decisionsChanged: ReturnType<typeof notifyDecisions>;
}) {
  const { options, world, db, writer, committed, decisionsChanged } = deps;
  return async (command: WireCommandEnvelope, caller: AuthenticatedCaller) => {
    const request = command as WorkRequest<'approvals.request'>;
    const receipt = await submitApprovalReport(db, writer, request, caller,
      async (id, pin) => lookupTool(await observeTool(options, world, id, pin, 'fresh', actionExecution(db, id) ?? caller.source)));
    if (!('error' in receipt)) {
      committed.postMessage(receipt.commitSequence);
      if (receipt.actionId) decisionsChanged(receipt.actionId, request.params.target.baseSha !== undefined);
    }
    return receipt;
  };
}

export function approvalDecisionCommands(deps: {
  options: Start; world: WorldAddress; db: DatabaseSync; writer: TransactionPort; committed: BroadcastChannel;
  decisionsChanged: ReturnType<typeof notifyDecisions>; schedule(): void;
}): Record<string, WorldCommand> {
  const { options, world, db, writer, committed, decisionsChanged, schedule } = deps;
  const receiptExists = db.prepare(`SELECT 1 FROM command_receipts WHERE world_id=? AND source_device_id=?
    AND principal=? AND subject_id=? AND source_generation=? AND command_id=?`);
  const decideApproval: WorldCommand = async (command, caller, registered) => {
    const request = command as WorkRequest<'approvals.approve' | 'approvals.reject'>;
    if (caller.principal === 'role') {
      // The owner writer only needs the role identity for its denial audit.
      // A revoked session cannot authorize writes and must not prevent that audit.
      const { source, principal, subjectId, sourceGeneration } = caller;
      return executeApprovalOwnerChange(writer, request, { source, principal, subjectId, sourceGeneration },
        undefined, lookupTool());
    }
    let source: ToolObservation = null;
    // The owner writer still authenticates the caller and checks the full request digest on replay.
    const hasReceipt = () => receiptExists.get(world.worldId, caller.source.deviceId, caller.principal,
      caller.subjectId, caller.sourceGeneration, command.commandId);
    if (command.method === 'approvals.approve' && !hasReceipt()) {
      const row = db.prepare("SELECT value_json->>'$.binding.target.baseSha' AS base FROM current_rows WHERE domain='approvals.action' AND id=?")
        .get(request.params.actionId);
      try { source = await observeTool(options, world, request.params.actionId, typeof row?.base === 'string', 'fresh', actionExecution(db, request.params.actionId)); }
      catch (error) {
        if (!hasReceipt()) return { commandId: request.commandId, status: 'failed', error: observationError(error, request.commandId) };
      }
    }
    const lookup = lookupTool(source);
    const before = watermark(db);
    const receipt = executeApprovalOwnerChange(writer, request, caller, registered,
      command.method === 'approvals.reject' ? { localRejection: lookup } : lookup);
    if (!('error' in receipt) && receipt.commitSequence > before) {
      decisionsChanged(request.params.actionId);
      committed.postMessage(receipt.commitSequence);
      setImmediate(schedule);
    }
    return receipt;
  };
  return {
    'approvals.setRules'(command, caller, registered) {
      const before = watermark(db);
      const receipt = executeApprovalOwnerChange(writer, command as WorkRequest<'approvals.setRules'>, caller, registered, lookupTool());
      if (!('error' in receipt) && receipt.commitSequence > before) decisionsChanged();
      return receipt;
    },
    'approvals.approve': decideApproval,
    'approvals.reject': decideApproval,
  };
}

export function managedToolActions(deps: {
  options: Start; world: WorldAddress; db: DatabaseSync; writer: TransactionPort; commit: Commit; committed: BroadcastChannel;
}): Record<string, WriterAction> {
  const { options, world, db, committed } = deps;
  async function managedTool(value: any, remote?: Required<Pick<PeerObservation, 'peer' | 'launch'>>) {
    let result: Record<string, unknown> = {};
    const source: ManagedToolSource = value.source;
    const { actionId } = source.binding;
    const executor = managedToolCaller({ source: remote?.peer.execution ?? options.instance, principal: 'role',
      subjectId: source.round.role.roleId, sourceGeneration: source.round.occupancyGeneration }, approvalIdFor(actionId), source.binding);
    const writer: TransactionPort = remote ? { commit(command, caller, run) {
      return deps.writer.commit(command, caller, tx => {
        verifyToolEntry(tx, remote.launch, remote.peer, source, value.method, value.result);
        return run(tx);
      });
    } } : deps.writer;
    const commit = remote ? worldCommit(writer, world, executor) : deps.commit;
    const ledger = createManagedToolLedger(writer, world, executor, (tx, id) => originalTool(tx, source, id),
      Date.now, (tx, { binding, parameters }) => {
        if (binding.request.kind !== 'session') return;
        const original = binding.originalAction;
        put(tx, { domain: 'execution.finalEvidence', id: original.sourceId }, { ...original, kind: 'action',
          ...originalOwnership(world.worldId, binding), conversationId: binding.mailbox.conversationId, occurredAtMs: Date.now(),
          body: JSON.stringify({ request: binding.request, operation: binding.operation, target: binding.target, parameters }) });
        put(tx, { domain: 'memory.roundSource', id: original.sourceId }, { ...original });
      });
    if (value.method === 'record') {
      if (value.result.actionId !== actionId) throw localFailure('INVALID_ARGUMENT');
      result = await ledger.record(value.result);
    } else if (value.method === 'mergeRead' && remote) {
      return commit('managedTool.mergeRead', tx => {
        const card = readApprovalCard(tx, { actionId }, executor);
        if (!card.consumption || card.consumption.consumptionId !== value.consumptionId ||
            card.action.binding.target.kind !== 'pullRequestMerge') throw localFailure('ACCESS_DENIED');
        const binding = card.action.binding;
        const pinned = tx.readRow({ domain: 'execution.peerMergeCredential', id: actionId });
        if (!pinned || pinned.value.credentialRef !== (source.credentialRef ?? null)) throw localFailure('ACCESS_DENIED');
        if (binding.grantVersion || source.credentialRef) {
          const owner = readExecutionScope(tx.world.worldId, binding);
          if (!source.credentialRef) throw localFailure('ACCESS_DENIED');
          const grant = tx.readRow(grantRef({ ...owner, execution: binding.execution, credentialRef: source.credentialRef }));
          if (grant?.value.granted !== true || grant.version !== binding.grantVersion) throw localFailure('ACCESS_DENIED');
        }
        return { card };
      }, executor);
    } else if (value.method === 'status') result = commit('managedTool.status', tx =>
      readApprovalCard(tx, { actionId }, executor, lookupTool(source)), executor);
    else if (value.method === 'checkRelease') result = commit('managedTool.checkRelease', tx => {
      const binding = recheckManagedApproval(tx, approvalIdFor(actionId), lookupTool(source));
      if ('state' in binding) return { reason: binding.reason };
      if (remote && binding.target.kind === 'pullRequestMerge') {
        const ref = { domain: 'execution.peerMergeCredential', id: actionId };
        if (!tx.readRow(ref)) put(tx, ref, { credentialRef: source.credentialRef ?? null });
      }
      return {};
    }, executor);
    else if (value.method === 'closed') {
      commit('managedTool.closed', tx => {
        const ref = approvalRef(approvalIdFor(actionId));
        if (tx.readRow(ref)) tx.apply(refreshManagedApproval(tx, ref.id, () => undefined));
      }, executor);
    }
    else if (value.method === 'admit' || value.method === 'prior') {
      result = await managedToolAdmission(db, ledger, value.method, source, value.beforeWait,
        async () => {
          const observed = await observeTool(options, world, actionId, true, 'fresh', remote?.peer.execution);
          return observed && 'peer' in observed ? observed.source : observed;
        }, () => {
          // A rule on Bash itself also covers a literal git/gh command. Bind the
          // resolved operation (including the remote head) to that single decision.
          const raw = source.vendorTool;
          if (raw && raw.operation !== source.observed.operation) {
            commit('managedTool.vendorRule', tx => {
              if (tx.readRow(approvalRef(approvalIdFor(actionId))) ||
                !rules(tx).rules.some(rule => matchesRule(rule, raw.operation, source.observed.target, raw.parameters))) return;
              const request = { protocolMajor: 1, commandId: randomUUID(), method: 'approvals.request', target: world,
                params: { actionId, ...source.observed } };
              const change = requestApprovalHandler(lookupTool(source)).decide(tx, request, executor);
              if ('error' in change) throw change;
              if (change.changes) tx.apply(change.changes);
            }, executor);
          }
        }, () => commit('managedTool.liveness', tx => originalDenial(tx, source), executor));
    } else throw localFailure('INVALID_ARGUMENT');
    committed.postMessage(watermark(db));
    return result;
  }
  return { managedTool: value => managedTool(value), peerManagedTool: async packet => {
    if (!packet.peer || !packet.launch || packet.peer.engineLaunchId !== options.launch) throw localFailure('ACCESS_DENIED');
    if (!validPeerToolPacket(packet.value)) throw localFailure('INVALID_ARGUMENT');
    return managedTool(packet.value, packet);
  } };
}
