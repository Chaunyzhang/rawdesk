import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ActionResult, ApprovalCard, ApprovalConsumption, PullRequestRef } from '@rawdesk/contracts/approval';
import type { consumeManagedAction } from '@rawdesk/command-runtime/managed-action';
import type { GitTools } from './resolve.js';

const run = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const isCommit = (value: unknown): value is string => typeof value === 'string' && oid.test(value);
type Dispatch = NonNullable<ReturnType<typeof consumeManagedAction>['dispatch']>;
type ResultRef = Pick<ApprovalConsumption, 'actionId' | 'consumptionId'>;
export const baseConditionRefusal = '普通合并接口只能锁定 head，无法原子校验 head、base 并遵守分支保护。';

// Stage-1 stores the same github.com slug as the signed build manifest.
export function repositorySlug(value: string): string | undefined {
  const slug = value.toLowerCase().replace(/\.git$/, '');
  return /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/.test(slug) && !slug.endsWith('.git') &&
    !slug.endsWith('/.') && !slug.endsWith('/..') ? slug : undefined;
}

export function repositoryFromURL(value: string): string | undefined {
  try {
    const url = new URL(value.replace(/^([^/@:]+@)?([\w.-]+):([^/].*)$/, 'ssh://$1$2/$3'));
    if (url.host.toLowerCase() === 'github.com') return repositorySlug(url.pathname.slice(1).replace(/\/$/, ''));
  } catch { return undefined; }
}

function remoteLocation({ repository, number }: PullRequestRef) {
  if (repositorySlug(repository) !== repository || !Number.isSafeInteger(number) || number < 1) throw new Error('Invalid remote PR identity');
  const repo = 'repos/' + repository, web = 'https://github.com/' + repository;
  return { repo, pr: repo + '/pulls/' + number, url: web + '/pull/' + number, commitUrl: web + '/commit/' };
}

type ApiReply = { status: number; body: Record<string, unknown> };
export type GhOutput = { stdout: string; stderr: string };

// gh writes the response (including --include headers) to stdout even for an HTTP error.
// A process exit status or a diagnostic on stderr is not a remote refusal.
async function request(gh: string, cwd: string, env: NodeJS.ProcessEnv, method: 'GET' | 'PUT',
  path: string, fields: Record<string, string> = {}, onOutput?: (output: GhOutput) => void): Promise<ApiReply | undefined> {
  const args = ['api', '--hostname', 'github.com', '--include', '--method', method, path];
  for (const [key, value] of Object.entries(fields)) args.push('--raw-field', key + '=' + value);
  let stdout: string, stderr: string;
  try { ({ stdout, stderr } = await run(gh, args, { cwd, env, encoding: 'utf8' })); }
  catch (error) {
    const output = error as Partial<GhOutput>;
    stdout = output.stdout ?? '';
    stderr = output.stderr ?? '';
  }
  const status = /^HTTP\/[\d.]+ (\d{3})\b/.exec(stdout);
  const separator = /\r?\n\r?\n/.exec(stdout);
  // --include is private to the receipt parser. Preserve gh's response body and diagnostics for Bash.
  const bodyText = !status ? stdout : separator ? stdout.slice(separator.index + separator[0].length) : '';
  onOutput?.({ stdout: bodyText, stderr });
  if (!status || !separator) return undefined;
  let body: unknown;
  try { body = JSON.parse(bodyText); } catch { /* A refusal can have an empty body. */ }
  return { status: Number(status[1]), body: body && typeof body === 'object' ? body as Record<string, unknown> : {} };
}

// This function only receives the fresh, post-COMMIT dispatch from the writer. A receipt
// reconstructed from storage goes to reconcileManagedMerge and has no path to this PUT.
export async function sendManagedMerge(dispatch: Dispatch, parameters: Record<string, unknown>, tools: GitTools, cwd: string,
  env: NodeJS.ProcessEnv, now = Date.now, onOutput?: (output: GhOutput) => void): Promise<ActionResult> {
  const { target, actionId } = dispatch.binding;
  const ref: ResultRef = { actionId, consumptionId: dispatch.consumption.consumptionId };
  if (dispatch.binding.operation !== 'git.merge' || target.kind !== 'pullRequestMerge' || dispatch.consumption.actionId !== actionId) {
    throw new Error('Invalid merge dispatch');
  }
  if (target.baseSha !== undefined) return { ...ref, state: 'notApplied', reason: baseConditionRefusal };
  if (now() >= dispatch.binding.expiresAtMs) return { ...ref, state: 'notApplied', reason: '发送前原批准已过期。' };
  const { pr, url, commitUrl } = remoteLocation(target.pullRequest);
  const reply = await request(tools.gh, cwd, env, 'PUT', pr + '/merge',
    { sha: target.headSha, merge_method: target.strategy,
      ...(typeof parameters.commit_title === 'string' && { commit_title: parameters.commit_title }),
      ...(typeof parameters.commit_message === 'string' && { commit_message: parameters.commit_message }) }, onOutput);
  if (reply?.status === 200 && reply.body.merged === true && isCommit(reply.body.sha)) {
    return { ...ref, state: 'confirmed', resultCommit: reply.body.sha, evidenceRef: commitUrl + reply.body.sha };
  }
  if (reply && [401, 403, 404, 405, 409, 422].includes(reply.status)) {
    const detail = typeof reply.body.message === 'string' ? reply.body.message : '';
    return { ...ref, state: 'notApplied', reason: ('GitHub HTTP ' + reply.status + ' ' + detail).trim(), evidenceRef: url };
  }
  return { ...ref, state: 'unknown', reason: '未取得可确认的远端合并回执。', evidenceRef: url };
}

// Recovery takes a committed Task-21 card, even when the original process no longer
// exists. Never use the branch tip or the PR's pre-merge test commit as the result.
export async function reconcileManagedMerge(card: ApprovalCard<'wire'>, tools: GitTools, cwd: string,
  env: NodeJS.ProcessEnv): Promise<ActionResult> {
  const { action, consumption, result } = card;
  const { actionId, target } = action.binding;
  if (result && result.state !== 'unknown') return result;
  if (target.kind !== 'pullRequestMerge' || !target.pullRequest || !consumption || consumption.actionId !== actionId) throw new Error('Missing consumed PR merge');
  const { repo, pr, url, commitUrl } = remoteLocation(target.pullRequest);
  const ref = { actionId, consumptionId: consumption.consumptionId };
  const unknown: ActionResult = result ?? { ...ref, state: 'unknown', reason: '尚未证实原 PR 的实际结果提交。', evidenceRef: url };
  if (target.baseSha !== undefined) return unknown;
  const pull = await request(tools.gh, cwd, env, 'GET', pr);
  const body = pull?.body;
  if (pull?.status !== 200 || !body || body.number !== target.pullRequest.number || body.merged !== true) return unknown;
  const base = body.base as { ref?: string; repo?: { html_url?: string } } | undefined;
  const head = body.head as { sha?: string } | undefined;
  const mergedAt = typeof body.merged_at === 'string' ? Date.parse(body.merged_at) : NaN;
  const sha = body.merge_commit_sha;
  if (repositoryFromURL(base?.repo?.html_url ?? '') !== target.pullRequest.repository ||
      typeof base?.ref !== 'string' || base.ref.replace(/^refs\/heads\//, '') !== target.targetBranch || head?.sha !== target.headSha || !isCommit(sha) ||
      !Number.isFinite(mergedAt) || mergedAt < Math.floor(consumption.consumedAtMs / 1000) * 1000) return unknown;
  const commit = await request(tools.gh, cwd, env, 'GET', repo + '/commits/' + sha);
  if (commit?.status !== 200 || commit.body.sha !== sha) return unknown;
  return { ...ref, state: 'confirmed', resultCommit: sha, evidenceRef: commitUrl + sha };
}
