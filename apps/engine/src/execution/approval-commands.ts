import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { BroadcastChannel } from 'node:worker_threads';
import { approvalIdFor, approvalRef, matchesRule, rules } from '@rawdesk/approvals/decision';
import {
  executeApprovalOwnerChange, readApprovalCard, recheckManagedApproval, refreshManagedApproval,
  requestApprovalHandler, type LookupManagedAction,
} from '@rawdesk/command-runtime/managed-action';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import type { AccountReport } from '@rawdesk/contracts/driver';
import { checkInboundHeader } from '@rawdesk/command-runtime/round-ports';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import {
  readExecutionScope, type CommandError, type CompanyAddress, type WireCommandEnvelope,
} from '@rawdesk/contracts/base';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import { localFailure } from '@rawdesk/device-transport/local';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { managedToolCaller } from '@rawdesk/sqlite-store/writer-epoch';
import {
  bindManagedTool, createManagedToolLedger, type ManagedToolSource, type OriginalToolRequest,
} from '@rawdesk/system-integrations/git/managed-tools';
import { originalOwnership } from '../memory/consume-final.js';
import type { CompanyCommand, WriterAction, Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { closeChildPermission, ingestSubagentReport, observeBackgroundTool } from './subagent-reports.js';
import { recordDriverAccountState, recordTerminalAccountState } from './account-recovery.js';
import { submitApprovalReport } from './approval-request.js';
import { failure, broker } from './broker.js';
import { ingestInterventionReport } from './intervene.js';
import { nativePermission } from './provider-requests.js';
import type { LiveControl } from './round-control.js';
import { managedToolAdmission } from './managed-tool-admission.js';
import { attemptRef, intentRef, put, type MailIntent } from './wake.js';

export type ApprovalReader = Parameters<LookupManagedAction>[0];
function originalTool(tx: ApprovalReader, source: ManagedToolSource, id: string): OriginalToolRequest | undefined {
  const { round, tree, binding } = source;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt<'wire'> | undefined;
  if (!intent || !attempt || id !== binding.actionId || !isDeepStrictEqual(intent.round, round) ||
      !isDeepStrictEqual(intent.tree, tree) || !isDeepStrictEqual(attempt.binding.round, round)) return;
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
    if (request.connectionId !== tree.launchId) return;
    originalRef = request.connectionId + '/' + request.requestId;
  }
  const frozen = source.credentialRef && intent.credentials.find(([ref]) => ref === source.credentialRef);
  if (source.credentialRef && !frozen) return;
  const owner = readExecutionScope(tx.company.companyId, attempt.binding);
  const fields = owner.scope === 'business' && !attempt.binding.scope ? { businessId: owner.businessId } : owner;
  return { binding: { ...binding, ...fields, originalAction: { ...(attempt.binding.scope && fields), sourceId: id, originalRef, round, holder: intent.execution,
    commandId: intent.commandId, causeId: intent.causeId, settingsVersion: attempt.binding.settingsVersion },
    execution: intent.execution,
    mailbox: { role: round.role, conversationId: intent.conversationId, messageId: 'approval.mail/' + id } },
    ...(frozen && { credential: { credentialRef: frozen[0], version: frozen[1] } }), coverage: source.coverage };
}

export function lookupTool(source?: ManagedToolSource | null): LookupManagedAction {
  return (tx, id) => {
    if (!source) return nativePermission(tx, id)?.action;
    const original = originalTool(tx, source, id);
    if (original) return bindManagedTool(original, source.observed);
  };
}
export function observeTool(options: Start, company: CompanyAddress, actionId: string, pinBase?: boolean, mode: 'fresh' | 'read' | 'last' = 'fresh') {
  return broker<ManagedToolSource | null>(options, { approval: { company, actionId, pinBase, cached: mode === 'last', preview: mode === 'read' } });
}
export function observationError(error: unknown, commandId: string): CommandError {
  const problem = failure(error, commandId).error;
  return problem.location === 'local' ? { ...problem, location: '暂时无法核对原调用的执行状态。' } : problem;
}

type ReportArgs = Parameters<typeof ingestInterventionReport>;
export function reportWithApprovals(db: ReportArgs[0], tx: ReportArgs[1], budget: Parameters<typeof ingestSubagentReport>[2],
  link: ReportArgs[3], tree: ReportArgs[4], report: AccountReport | ReportArgs[5]) {
  if (report.kind === 'driver.accountState') {
    const ref = { domain: 'execution.report', id: JSON.stringify([report.target.round.attemptId, report.header.requestId]) };
    const { header, ...fact } = report;
    const prior = tx.readRow(ref)?.value;
    if (checkInboundHeader(link, header) || !isDeepStrictEqual(
        (tx.readRow(intentRef(report.target.round.attemptId))?.value as MailIntent | undefined)?.tree, tree)) throw Error('Wrong account report link');
    if (prior && !isDeepStrictEqual(prior.fact, fact)) throw Error('Conflicting account report');
    if (!prior) {
      recordDriverAccountState(tx, link, tree, report, db);
      put(tx, ref, { fact, header, commitSequence: tx.commitSequence });
    }
    return { kind: 'driver.reportAck' as const, header: { ...header, sender: link.local, receiver: link.peer },
      commitSequence: Number(prior?.commitSequence ?? tx.commitSequence) };
  }
  if (report.kind === 'driver.subagent') return ingestSubagentReport(db, tx, budget, link, tree, report);
  const ack = ingestInterventionReport(db, tx, budget, link, tree, report);
  if (report.kind === 'driver.vendorReply') closeChildPermission(tx, report);
  if (report.kind === 'driver.terminal') recordTerminalAccountState(tx, report);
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
      if (report.kind === 'driver.terminal' && nativePermission(tx, String(entry.id))?.child) continue;
      tx.apply(refreshManagedApproval(tx, approvalIdFor(String(entry.id)), () => undefined));
    }
  }
  return ack;
}
export function notifyDecisions(options: Start, company: CompanyAddress, controls: ReadonlyMap<string, LiveControl>) {
  return function decisionsChanged(actionId?: string, pinBase?: boolean) {
    for (const control of controls.values()) control.permissions?.();
    // A wake carries no authority. The original waiters re-read the writer's decision.
    void broker(options, { approval: { company, changed: true, actionId, pinBase } })
      .catch(error => console.error('Approval notification', company.companyId, error));
  };
}

export function approvalRequestCommand(deps: {
  options: Start; company: CompanyAddress; db: DatabaseSync; writer: TransactionPort;
  committed: BroadcastChannel; decisionsChanged: ReturnType<typeof notifyDecisions>;
}) {
  const { options, company, db, writer, committed, decisionsChanged } = deps;
  return async (command: WireCommandEnvelope, caller: AuthenticatedCaller) => {
    const request = command as WorkRequest<'approvals.request', 'wire'>;
    const receipt = await submitApprovalReport(db, writer, request, caller,
      async (id, pin) => lookupTool(await observeTool(options, company, id, pin)));
    if (!('error' in receipt)) {
      committed.postMessage(receipt.commitSequence);
      if (receipt.actionId) decisionsChanged(receipt.actionId, request.params.target.baseSha !== undefined);
    }
    return receipt;
  };
}

export function approvalDecisionCommands(deps: {
  options: Start; company: CompanyAddress; db: DatabaseSync; writer: TransactionPort; committed: BroadcastChannel;
  decisionsChanged: ReturnType<typeof notifyDecisions>; schedule(): void;
}): Record<string, CompanyCommand> {
  const { options, company, db, writer, committed, decisionsChanged, schedule } = deps;
  const decideApproval: CompanyCommand = async (command, caller, registered) => {
    const request = command as WorkRequest<'approvals.approve' | 'approvals.reject'>;
    let source: ManagedToolSource | null = null;
    if (command.method === 'approvals.approve') {
      const row = db.prepare("SELECT value_json->>'$.binding.target.baseSha' AS base FROM current_rows WHERE domain='approvals.action' AND id=?")
        .get(request.params.actionId);
      try { source = await observeTool(options, company, request.params.actionId, typeof row?.base === 'string'); }
      catch (error) { return { commandId: request.commandId, status: 'failed', error: observationError(error, request.commandId) }; }
    }
    const lookup = lookupTool(source);
    const receipt = executeApprovalOwnerChange(writer, request, caller, registered,
      command.method === 'approvals.reject' ? { localRejection: lookup } : lookup);
    if (!('error' in receipt)) {
      decisionsChanged(request.params.actionId);
      committed.postMessage(receipt.commitSequence);
      setImmediate(schedule);
    }
    return receipt;
  };
  return {
    'approvals.setRules'(command, caller, registered) {
      const receipt = executeApprovalOwnerChange(writer, command as WorkRequest<'approvals.setRules'>, caller, registered, lookupTool());
      if (!('error' in receipt)) decisionsChanged();
      return receipt;
    },
    'approvals.approve': decideApproval,
    'approvals.reject': decideApproval,
  };
}

export function managedToolActions(deps: {
  options: Start; company: CompanyAddress; db: DatabaseSync; writer: TransactionPort; commit: Commit; committed: BroadcastChannel;
}): Record<string, WriterAction> {
  const { options, company, db, writer, commit, committed } = deps;
  return {
    async managedTool(value) {
      let result: Record<string, unknown> = {};
      const source: ManagedToolSource = value.source;
      const { actionId } = source.binding;
      const executor = managedToolCaller({ source: options.instance, principal: 'role',
        subjectId: source.round.role.roleId, sourceGeneration: source.round.occupancyGeneration }, approvalIdFor(actionId), source.binding);
      const ledger = createManagedToolLedger(writer, company, executor, (tx, id) => originalTool(tx, source, id),
        Date.now, (tx, { binding, parameters }) => {
          if (binding.request.kind !== 'session') return;
          const original = binding.originalAction;
          put(tx, { domain: 'execution.finalEvidence', id: original.sourceId }, { ...original, kind: 'action',
            ...originalOwnership(company.companyId, binding), conversationId: binding.mailbox.conversationId, occurredAtMs: Date.now(),
            body: JSON.stringify({ request: binding.request, operation: binding.operation, target: binding.target, parameters }) });
          put(tx, { domain: 'memory.roundSource', id: original.sourceId }, { ...original });
        });
      if (value.method === 'record') {
        if (value.result.actionId !== actionId) throw localFailure('INVALID_ARGUMENT');
        result = await ledger.record(value.result);
      } else if (value.method === 'status') result = commit('managedTool.status', tx =>
        readApprovalCard(tx, { actionId }, executor, lookupTool(source)), executor);
      else if (value.method === 'checkRelease') result = commit('managedTool.checkRelease', tx => {
        const binding = recheckManagedApproval(tx, approvalIdFor(actionId), lookupTool(source));
        return 'state' in binding ? { reason: binding.reason } : {};
      }, executor);
      else if (value.method === 'closed') {
        commit('managedTool.closed', tx => {
          const ref = approvalRef(approvalIdFor(actionId));
          if (tx.readRow(ref)) tx.apply(refreshManagedApproval(tx, ref.id, () => undefined));
        }, executor);
      }
      else if (value.method === 'admit' || value.method === 'prior') {
        result = await managedToolAdmission(db, ledger, value.method, source, value.beforeWait,
          () => observeTool(options, company, actionId, true), () => {
            // A rule on Bash itself also covers a literal git/gh command. Bind the
            // resolved operation (including the remote head) to that single decision.
            const raw = source.vendorTool;
            if (raw && raw.operation !== source.observed.operation) {
              commit('managedTool.vendorRule', tx => {
                if (tx.readRow(approvalRef(approvalIdFor(actionId))) ||
                  !rules(tx).rules.some(rule => matchesRule(rule, raw.operation, source.observed.target, raw.parameters))) return;
                const request = { protocolMajor: 1, commandId: randomUUID(), method: 'approvals.request', target: company,
                  params: { actionId, ...source.observed } };
                const change = requestApprovalHandler(lookupTool(source)).decide(tx, request, executor);
                if ('error' in change) throw change;
                if (change.changes) tx.apply(change.changes);
              }, executor);
            }
          });
      } else throw localFailure('INVALID_ARGUMENT');
      committed.postMessage(watermark(db));
      return result;
    },
  };
}
