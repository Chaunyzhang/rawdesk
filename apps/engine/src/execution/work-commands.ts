import { controlRoute, executeOnHost, measureChildStop } from './host-control.js';
import { actionExecution } from './peer-approval.js';
import { sameInstance } from '@rawdesk/contracts/devices';
import { hasPeerAttachments, type worldArtifacts } from './peer-artifacts.js';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { BroadcastChannel } from 'node:worker_threads';
import { readAssignment } from '@rawdesk/assignments/work';
import { approvalIdFor } from '@rawdesk/approvals/decision';
import { assertSelectableExecutionScope, delegationParent, workDirectory, workScope } from '@rawdesk/command-runtime/assignment-commands';
import { refreshManagedApproval } from '@rawdesk/command-runtime/managed-action';
import { inboxFormReplies } from './form-command.js';
import { inboxPermissionAnswers } from './permission-answer.js';
import { nativePermission } from './provider-requests.js';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type { FailedReceipt, WorldAddress, InstanceAddress, Receipt, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import type { InterruptReceipt } from '@rawdesk/contracts/intervention';
import type { Worktree } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import type { ExecutionFrame, SendEvidence } from '@rawdesk/contracts/harness';
import { observedStopHost, recordSubagentStopSend, takeSubagentStop } from './subagent-reports.js';
import type { HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import { hasRole } from '@rawdesk/organization/workers';
import { readWorktree, worktreeRef, worktrees } from '@rawdesk/workspaces/trees';
import type { Commit } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { BrokerNotConnected, broker, failure, holder, type deliveryStore } from './broker.js';
import type { LiveControl } from './round-control.js';
import { dispatchReceipt } from './dispatch-retry.js';
import { put } from './wake.js';
import { fault } from '@rawdesk/diagnostics/log';

export function workCommands(deps: {
  options: Start; world: WorldAddress; db: DatabaseSync; writer: TransactionPort; commit: Commit;
  checkWorkspace?(workspace: WorkspaceRef): Promise<{ ok: boolean }>;
  delivery?: ReturnType<typeof import('./peer-delivery.js').executionDeliveries>;
  peerArtifacts?: Pick<ReturnType<typeof worldArtifacts>, 'prepare' | 'register'>;
  mutations: ReadonlyMap<string, CommandHandler>; artifactStore: ReturnType<typeof deliveryStore>;
  liveControls: Map<string, LiveControl>; committed: BroadcastChannel; decisionsChanged(actionId: string, execution: InstanceAddress): void; schedule(attemptId?: string): void;
}) {
  const { options, world, db, writer, commit, mutations, artifactStore, liveControls, committed, schedule } = deps;
  const formReply = inboxFormReplies(options, world, db, writer, commit, committed);
  const permissionAnswer = inboxPermissionAnswers(world, db, writer, liveControls, committed, schedule);
  function deliveryFailure(reason: unknown, commandId: string): FailedReceipt {
    const problem = failure(reason, commandId);
    return { commandId, status: problem.error.code === 'EFFECT_UNKNOWN' ? 'needsReconciliation' : 'failed', ...problem };
  }
  async function external(command: WireCommandEnvelope, caller: AuthenticatedCaller) {
    const role = command.target as RoleAddress;
    const releasing = command.method === 'workspaces.releaseWorktree';
    const artifact = command.method === 'artifacts.register';
    if (artifact && 'executionFile' in command.params) {
      try {
        if (!deps.delivery) throw localFailure('PROTOCOL_UNSUPPORTED', command.commandId);
        const result = await deps.delivery.register(command, caller);
        if (!('error' in result)) committed.postMessage(result.commitSequence);
        return result;
      } catch (reason) { return deliveryFailure(reason, command.commandId); }
    }
    if (artifact && 'transfer' in command.params) {
      try {
        if (!deps.peerArtifacts) throw localFailure('PROTOCOL_UNSUPPORTED', command.commandId);
        return await deps.peerArtifacts.register(command, caller);
      } catch (error) { return { commandId: command.commandId, status: 'failed' as const, ...failure(error, command.commandId) }; }
    }
    const versioned = releasing ? { versionedRow: () => worktreeRef(String(command.params.worktreeId)) } : {};
    const action = { domain: 'execution.workAction', id: JSON.stringify([caller.source.deviceId, caller.principal,
      caller.subjectId, caller.sourceGeneration, command.commandId]) };
    let authorized = false;
    let tree: Worktree | undefined;
    function references(tx: Parameters<CommandHandler['decide']>[0]) {
      if (!hasRole(tx, role)) throw localFailure('INVALID_ARGUMENT', command.commandId);
      const assignmentId = tree?.assignmentId ?? command.params.assignmentId;
      if (typeof assignmentId === 'string') {
        const peer = tx.readRow({ domain: 'assignments.peerOriginal', id: assignmentId })?.value as
          import('@rawdesk/command-runtime/peer-inbox').PeerAssignment | undefined;
        if (!peer || !isDeepStrictEqual(peer.original.assignee, role)) readAssignment(tx, assignmentId);
      }
    }
    const receipt = writer.commit(command, caller, tx => execute({ commit: (_c, _a, run) => run(tx) }, command, caller, {
      ...versioned,
      decide() {
        const prior = tx.readRow(action)?.value;
        if (prior && !isDeepStrictEqual(prior.command, command)) throw localFailure('WRITE_CONFLICT', command.commandId);
        if (prior?.failure) return prior.failure as FailedReceipt;
        if (!prior) {
          if (releasing || artifact) {
            tree = readWorktree(tx, String(command.params.worktreeId));
            if (!tree || tree.state !== 'active' || !isDeepStrictEqual(tree.worker, role))
              throw localFailure('WRITE_CONFLICT', command.commandId);
          }
          references(tx);
          put(tx, action, { command, state: 'issued' });
          authorized = true;
        }
        return { commandId: command.commandId, status: 'needsReconciliation', ...localFailure('EFFECT_UNKNOWN', command.commandId) };
      },
    }));
    if (!authorized) return receipt;
    let effectConfirmed = false;
    try {
      let handler: CommandHandler;
      if (artifact) {
        const verified = await artifactStore.prepare(command as WorkRequest<'artifacts.register'>, tree!);
        handler = { decide: tx => ({ status: 'applied', result: verified, changes: artifactStore.register(tx, verified) }) };
      } else {
        const verified = releasing ? await holder(options, 'release', tree!) :
          await holder(options, 'create', command as WorkRequest<'workspaces.createWorktree'>);
        handler = { ...versioned, decide(tx) {
          references(tx);
          return { status: 'applied', result: verified, changes: worktrees.record(tx, verified, tree?.version ?? 0) };
        } };
      }
      effectConfirmed = true;
      return writer.commit(command, caller, tx => {
        const result = execute({ commit: (_c, _a, run) => run(tx) }, command, caller, handler);
        if ('error' in result) throw result;
        put(tx, action, { state: 'applied', commitSequence: tx.commitSequence });
        return result;
      });
    } catch (error) {
      const problem = effectConfirmed ? localFailure('EFFECT_UNKNOWN', command.commandId) : failure(error, command.commandId);
      const value: FailedReceipt = { commandId: command.commandId,
        status: problem.error.code === 'EFFECT_UNKNOWN' ? 'needsReconciliation' : 'failed', ...problem };
      commit('execution.workFailure', tx => put(tx, action, { command, failure: value }));
      return value;
    }
  }
  const externalMethods = ['workspaces.createWorktree', 'workspaces.releaseWorktree', 'artifacts.register'];
  const effects = new Map<string, Promise<Receipt>>();
  function track(operation: typeof external) {
    return async (command: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt> => {
      const key = JSON.stringify([caller.source.deviceId, caller.principal, caller.subjectId, caller.sourceGeneration, command.commandId]);
      // Queue each repeat before yielding, then recheck its digest and authority in the writer.
      const run = () => operation(command, caller);
      const result = (effects.get(key) ?? Promise.resolve()).then(run, run);
      effects.set(key, result);
      try { return await result; } finally { if (effects.get(key) === result) effects.delete(key); }
    };
  }

  async function checkDispatchWorkspace(handler: CommandHandler, command: WireCommandEnvelope, caller: AuthenticatedCaller,
    workspace: WorkspaceRef | undefined, check: NonNullable<typeof deps.checkWorkspace>): Promise<Receipt | undefined> {
    const { commandId } = command;
    const invalid: FailedReceipt = { status: 'failed', commandId,
      ...localFailure('INVALID_ARGUMENT', commandId, 'params.workspace.relativePath'),
      hint: '未派单。工作目录不存在、不是目录或超出授权范围。请核对工作区根目录和相对路径，确认目录存在后再派单。' };
    // Check the receipt, session and root grant before touching the filesystem. No
    // worker, message or receipt is created until the real decision after the await.
    let authorized = false;
    const prior = execute(writer, command, caller, { ...handler, decide(tx) {
      const role = command.target as RoleAddress;
      if (caller.principal === 'role' && caller.subjectId !== role.roleId)
        return { status: 'failed', commandId, ...localFailure('ACCESS_DENIED', commandId, 'target.roleId') };
      if (!hasRole(tx, role)) return { status: 'failed', commandId, ...localFailure('INVALID_ARGUMENT', commandId, 'target.roleId') };
      try {
        const scope = workScope(tx, command.method === 'assignments.dispatch' ? command.params : {}, role);
        if (command.method === 'assignments.delegate') {
          const parent = delegationParent(tx, role, (command as WorkRequest<'assignments.delegate'>).params);
          workspace ??= parent?.workspace;
        }
        workDirectory(tx, assertSelectableExecutionScope(tx, scope), role, workspace);
      } catch (reason) {
        const problem = failure(reason, commandId);
        return problem.error.location === 'params.workspace' ? invalid : { status: 'failed', commandId, ...problem };
      }
      // A decision without changes leaves execute()'s receipt key unused.
      authorized = true;
      return invalid;
    } });
    if (!authorized) return prior;
    if (!workspace || workspace.ownerDeviceId !== world.deviceId) return;
    try {
      const result = await check(workspace);
      if (result?.ok === true) return;
      if (result?.ok === false) return invalid;
      return { status: 'failed', commandId, ...localFailure('PROTOCOL_UNSUPPORTED', commandId) };
    } catch (reason) {
      const code = reason instanceof BrokerNotConnected ? 'HOST_OFFLINE' : failure(reason, commandId).error.code;
      return { status: 'failed', commandId, ...localFailure(code, commandId, 'workspace.check') };
    }
  }

  async function perform(handler: CommandHandler, command: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt> {
    if (command.method === 'inbox.reply') {
      const form = formReply(command, caller, handler);
      if (form) return form;
      const answer = permissionAnswer(command, caller, handler);
      if (answer) return answer;
    }
    const dispatching = command.method === 'assignments.dispatch' || command.method === 'assignments.delegate';
    if (dispatching && deps.checkWorkspace && !('dispatch' in command.params) && sameInstance(caller.source, world)) {
      const workspace = command.params.workspace as WorkspaceRef | undefined;
      if (workspace?.ownerDeviceId === world.deviceId ||
          (command.method === 'assignments.delegate' && command.params.parentAssignmentId)) {
        const prior = await checkDispatchWorkspace(handler, command, caller, workspace, deps.checkWorkspace);
        if (prior) return 'result' in prior && prior.result
          ? { ...prior, result: dispatchReceipt(db, prior.result) } : prior;
      }
    }
    const run = () => execute(writer, command, caller, handler);
    let receipt: Receipt;
    const reported = command.params.reported as { commit?: string; pullRequest?: object } | undefined;
    if (deps.delivery && command.method === 'assignments.deliver' && !('original' in command.params) &&
        (reported?.commit || reported?.pullRequest || (command.params.attachments as unknown[])?.length || (command.params.artifacts as unknown[])?.length)) {
      try { receipt = await deps.delivery.prepare(command, caller, run); }
      catch (error) { return deliveryFailure(error, command.commandId); }
    } else if (deps.peerArtifacts && hasPeerAttachments(command)) {
      try { receipt = await deps.peerArtifacts.prepare(command, caller, run); }
      catch (error) { return { commandId: command.commandId, status: 'failed', ...failure(error, command.commandId) }; }
    } else {
      receipt = run();
    }
    if (!('error' in receipt)) {
      committed.postMessage(receipt.commitSequence);
      if (dispatching && 'result' in receipt && receipt.result)
        receipt = { ...receipt, result: dispatchReceipt(db, receipt.result) };
      if (command.method === 'occupancy.interrupt') {
        const { round } = (command as WorkRequest<'occupancy.interrupt'>).params;
        const controls = liveControls.get(round.role.roleId);
        const waiting = db.prepare(`SELECT a.id FROM current_rows a JOIN current_rows p ON p.domain='approvals.approval'
          AND p.id='approval/' || a.id WHERE a.domain='approvals.action' AND a.value_json->>'$.binding.originalAction.round.attemptId'=?
          AND p.value_json->>'$.state' IN ('pending','approved') AND p.value_json->>'$.consumptionId' IS NULL`).all(round.attemptId);
        if (waiting.length) {
          const closed = commit('execution.interruptedApprovals', tx => waiting.flatMap(row => {
            const id = String(row.id);
            if (nativePermission(tx, id)?.action.childAttempt?.(tx)) return [];
            tx.apply(refreshManagedApproval(tx, approvalIdFor(id), () => undefined));
            return [id];
          }));
          for (const actionId of closed) {
            const execution = actionExecution(db, actionId);
            if (execution && !sameInstance(execution, options.instance)) deps.decisionsChanged(actionId, execution);
            else void broker(options, { approval: { world, actionId, changed: true } })
              .catch(error => fault(error, { segment: 'interrupted-approval', callId: actionId }));
          }
        }
        if (controls?.attemptId === round.attemptId) controls.permissions?.();
        setImmediate(schedule, round.attemptId);
        const evidence = controls?.attemptId === round.attemptId ? await controls.drive() : undefined;
        const row = db.prepare("SELECT value_json, commit_sequence FROM current_rows WHERE domain='occupancy.interrupt' AND id=?").get(round.attemptId)!;
        const result = JSON.parse(String(row.value_json)) as InterruptReceipt;
        if (evidence && !result.treeControl) result.treeControl = evidence;
        return { ...receipt, result, commitSequence: Math.max(receipt.commitSequence, Number(row.commit_sequence)) };
      }
      if (command.method.startsWith('wakeups.') || ['conversation.send', 'assignments.dispatch', 'assignments.delegate', 'assignments.deliver', 'assignments.returnForRework', 'assignments.putTodo',
        'inbox.ask', 'inbox.requestMaterial', 'inbox.reply', 'inbox.withdraw', 'occupancy.resume', 'actions.reconcile', 'pricing.publish']
        .includes(command.method)) setImmediate(schedule);
    }
    return receipt;
  }
  const handlers = new Map<string, (command: WireCommandEnvelope, caller: AuthenticatedCaller) => Promise<Receipt>>();
  for (const [method, handler] of mutations) {
    const performCommand = (command: WireCommandEnvelope, caller: AuthenticatedCaller) => perform(handler, command, caller);
    handlers.set(method, ['assignments.deliver', 'assignments.delegate', 'assignments.dispatch'].includes(method)
      ? track(performCommand) : performCommand);
  }
  handlers.set('occupancy.stopSubagent', track(async (command, caller) => {
    const request = command as HarnessRequest<'occupancy.stopSubagent'>;
    const stop = commit('execution.childStopRuntime', tx => {
      const host = observedStopHost(db, tx, request.params.subagentId);
      if (!host?.session) return;
      const { runtime, target: { round } } = host.opened;
      try { return { session: host.session, runtime, round, remote: controlRoute(tx, round, host.session.tree) }; }
      catch { return; }
    });
    const measurement = stop && await measureChildStop(options, world, stop.session, stop.runtime, stop.round, stop.remote);
    let frame: ExecutionFrame | undefined;
    const receipt = writer.commit(command, caller, tx =>
    execute({ commit: (_command, _caller, decide) => decide(tx) }, command, caller, { decide() {
      const host = observedStopHost(db, tx, request.params.subagentId, measurement);
      const result = takeSubagentStop(tx, request, caller, host);
      frame = result.frame;
      return { status: 'applied', result: result.receipt, changes: {} };
    } }));
    if (!frame || 'error' in receipt) return receipt;
    const issued = frame;
    let sent: SendEvidence;
    try {
      const remote = commit('execution.childStopRoute', tx => controlRoute(tx, issued.target.round, issued.session.tree));
      sent = await broker<SendEvidence>(options, executeOnHost(issued, remote));
    } catch (error) {
      sent = { state: error instanceof BrokerNotConnected ? 'notSent' : 'possiblySent', sourceRef: issued.header.requestId };
    }
    const final = commit('execution.childStopSend', tx => ({ result: recordSubagentStopSend(tx, request.params.subagentId, issued, sent),
      commitSequence: tx.commitSequence }));
    committed.postMessage(final.commitSequence);
    return { ...receipt, ...final };
  }));
  for (const method of externalMethods) handlers.set(method, track(external));
  return { handlers, pending: effects };
}
