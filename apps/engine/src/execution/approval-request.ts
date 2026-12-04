import { repositorySlug } from '@rawdesk/system-integrations/git/merge';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type { Receipt } from '@rawdesk/contracts/base';
import { execute } from '@rawdesk/command-runtime/execute';
import { registerRoundReport, reportMatches, requestApprovalHandler, type LookupManagedAction } from '@rawdesk/command-runtime/managed-action';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';

function githubSlug(repository: string) {
  return repositorySlug(repository.replace(/^github\.com\//i, ''));
}

function pushTarget(objectId: string | undefined) {
  if (!objectId) return;
  let parts: unknown;
  try { parts = JSON.parse(objectId); } catch { return; }
  if (!Array.isArray(parts) || parts.length !== 2) return;
  const [rawRepository, branches] = parts;
  if (typeof rawRepository !== 'string' || !Array.isArray(branches) ||
      !branches.every((branch, i) => typeof branch === 'string' && branch.length && (!i || branches[i - 1] < branch))) return;
  // Managed pushes to a local remote carry its absolute path verbatim.
  const repository = isAbsolute(rawRepository) ? rawRepository : githubSlug(rawRepository);
  if (repository) return { repository, objectId: JSON.stringify([repository, branches]) };
}

export async function submitApprovalReport(db: DatabaseSync, writer: TransactionPort,
  command: WorkRequest<'approvals.request', 'wire'>, caller: AuthenticatedCaller,
  observe: (id: string, pinBase: boolean) => Promise<LookupManagedAction>): Promise<Receipt> {
  let { params } = command;
  const invalid = (location: string): Receipt => ({ status: 'failed', commandId: command.commandId,
    error: { code: 'INVALID_ARGUMENT', location, correlationId: command.commandId, retry: 'correctInput' } });
  let repository: string | undefined;
  if (params.operation === 'git.push') {
    const push = params.target.kind === 'object' && pushTarget(params.target.objectId);
    if (!push) return invalid('params.target.objectId');
    repository = push.repository;
    params = { ...params, target: { ...params.target, objectId: push.objectId } };
  } else if (params.target.kind === 'pullRequestMerge' && params.target.pullRequest) {
    const pr = params.target.pullRequest;
    repository = githubSlug(pr.repository);
    if (!repository) return invalid('params.target.pullRequest.repository');
    params = { ...params, target: { ...params.target, pullRequest: { ...pr, repository } } };
  }
  if (repository) {
    const raw = params.parameters?.repository;
    if (raw !== undefined && raw !== repository) {
      if (typeof raw !== 'string' || githubSlug(raw) !== repository) return invalid('params.parameters.repository');
      params = { ...params, parameters: { ...params.parameters, repository } };
    }
    command = { ...command, params };
  }
  let actionId = 'actionId' in params ? params.actionId : undefined;
  if (!actionId && caller.principal === 'role') {
    // Resolve within this writer turn. When there is no card, registering the
    // report below is synchronous, so an intercept cannot pass in between.
    const pending = db.prepare(`SELECT a.value_json FROM current_rows c
      JOIN current_rows a ON a.domain='approvals.action' AND a.value_json ->> '$.binding.originalAction.round.attemptId'=c.value_json ->> '$.attemptId'
      JOIN current_rows p ON p.domain='approvals.approval' AND p.id='approval/' || a.id
      WHERE c.domain='occupancy.current' AND c.id=? AND p.value_json ->> '$.state'='pending'
        AND a.value_json ->> '$.binding.operation'=?`).all(caller.subjectId, params.operation);
    const { headSha, baseSha, ...identity } = params.target;
    const matches = pending.map(row => (JSON.parse(String(row.value_json)) as ManagedAction).binding)
      .filter(binding => reportMatches(identity, binding.target));
    if (matches.length > 1) return { status: 'failed', commandId: command.commandId,
      error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst', location: 'params.actionId', correlationId: command.commandId } };
    actionId = matches[0]?.actionId;
  }
  if (!actionId) return execute(writer, command, caller, registerRoundReport);
  const pinned = db.prepare("SELECT value_json ->> '$.binding.target.baseSha' AS base FROM current_rows WHERE domain='approvals.action' AND id=?").get(actionId);
  const source = await observe(actionId, params.target.baseSha !== undefined || typeof pinned?.base === 'string');
  return execute(writer, command, caller, requestApprovalHandler(source, Date.now, actionId));
}
