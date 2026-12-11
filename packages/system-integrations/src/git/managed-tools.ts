import { execFile, spawn } from 'node:child_process';
import type { Readable, Stream } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { delimiter, join, posix, resolve, win32 } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { managedCliPath, managedCliPathFromSearchPath } from '@rawdesk/process-platform/managed-cli';
import type { ActionResult, ApprovalCard, MergeTarget, Strategy } from '@rawdesk/contracts/approval';
import type { CommandError, WorldAddress } from '@rawdesk/contracts/base';
import { getValidator as approvalValidator } from '@rawdesk/contracts/approval/validate';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import type { TreeRef } from '@rawdesk/contracts/driver';
import {
  consumeManagedAction, interceptManagedAction, readApprovalCard, recordManagedResult, refreshManagedApproval, requestApprovalHandler,
  type ChildDenial, type LiveManagedAction, type LookupManagedAction,
} from '@rawdesk/command-runtime/managed-action';
import type { AuthenticatedCaller, TransactionPort, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import { baseConditionRefusal, isCommit, reconcileManagedMerge, repositoryFromURL, repositorySlug, sendManagedMerge, type GhOutput } from './merge.js';
import { wrapperMarker, type GitTools } from './resolve.js';

const run = promisify(execFile);

// gh failed to run or exited with an error: GitHub is unreachable, gh is not signed in or gh is missing.

export class ExternalUnavailable extends Error {}
async function runGh(gh: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  try { return await run(gh, args, { ...options, windowsHide: true }); }
  catch (error) { throw new ExternalUnavailable((error as Error).message, { cause: error }); }
}

// The approval check could not observe the original call. A gh failure is the external service; the supervisor
// itself answered. Anything else leaves the call's state unknown here.
export function approvalCheckFailure(error: unknown, correlationId: string): CommandError {
  return error instanceof ExternalUnavailable
    ? { code: 'EXTERNAL_UNAVAILABLE', retry: 'sameCommand', location: '暂时无法核对 GitHub，请检查 GitHub 连接和 gh 登录状态。', correlationId }
    : { code: 'HOST_OFFLINE', retry: 'sameCommand', location: '暂时无法核对原调用的执行状态。', correlationId };
}
export type ToolInvocation = { tool: keyof GitTools; args: readonly string[]; cwd: string };
export type ToolObservation = {
  operation: string;
  target: LiveManagedAction['binding']['target'];
  parameters: LiveManagedAction['parameters'];
  observedBaseSha?: string;
  defaultBranch?: string;
  refusal?: string;
};
// Original identity, raw tool digest, deadline and frozen credential come from the
// authenticated session/host. The executable's argv never supplies an action ID.
export type OriginalToolRequest = Omit<LiveManagedAction, 'binding' | 'parameters'> & {
  binding: Omit<LiveManagedAction['binding'], 'operation' | 'target'>;
};
// Private holder-to-writer observation. The world resolves the original mail, settings
// and frozen grant from its own attempt before using this with the ledger.
export interface ManagedToolSource {
  tree: TreeRef;
  round: OriginalToolRequest['binding']['originalAction']['round'];
  binding: Pick<OriginalToolRequest['binding'], 'actionId' | 'request' | 'parameterDigest' | 'expiresAtMs'>;
  coverage: OriginalToolRequest['coverage'];
  credentialRef?: string;
  observed: ToolObservation;
  vendorTool?: { operation: string; parameters: Record<string, unknown> };
}
const validTree = roundValidator('#/definitions/TreeRef');
const validRound = roundValidator('#/definitions/RoundRef');
const validTarget = approvalValidator('#/definitions/ApprovalTarget');
const validCoverage = approvalValidator('#/definitions/CoverageObservation');
const validResult = approvalValidator('#/definitions/ActionResult');
const fields = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function validObservation(v: unknown) {
  return fields(v) && typeof v.operation === 'string' && !!v.operation && validTarget(v.target) && fields(v.parameters);
}
export function validPeerToolPacket(value: unknown) {
  if (!fields(value) || !fields(value.source)) return false;
  const { tree, round, binding, observed, coverage, vendorTool } = value.source;
  return validTree(tree) && validRound(round) && fields(binding) && typeof binding.actionId === 'string' && !!binding.actionId &&
    fields(binding.request) && Number.isSafeInteger(binding.expiresAtMs) && validObservation(observed) && Array.isArray(coverage) && coverage.every(item => validCoverage(item)) &&
    (value.source.credentialRef === undefined || typeof value.source.credentialRef === 'string' && !!value.source.credentialRef) &&
    (!vendorTool || fields(vendorTool) && typeof vendorTool.operation === 'string' && fields(vendorTool.parameters)) &&
    (value.beforeWait === undefined || validObservation(value.beforeWait)) &&
    (value.method !== 'record' || validResult(value.result)) &&
    typeof value.method === 'string' && ['prior', 'admit', 'checkRelease', 'status', 'record', 'closed', 'mergeRead'].includes(value.method);
}
type LookupOriginal = (tx: Parameters<LookupManagedAction>[0], actionId: string) => OriginalToolRequest | undefined;

// Scope of the Task-22 local proof. These are observations about this tested
// combination, independent of the Git version on the next execution device.
const localGitProof = { path: 'managedTool' as const, programVersion: 'git 2.50.1 (Apple Git-155)', authMode: '本地 Git 夹具',
  hostVersion: 'Node.js 24.22.1 / macOS 26.5.1 arm64', testedAtMs: Date.parse('2026-12-02T17:26:47Z'),
  evidenceRef: 'packages/system-integrations/test/task-22/managed-tools.test.ts' };
const pushCoverage: LiveManagedAction['coverage'] = [
  { ...localGitProof, outcome: 'intercepted', scope: 'git push 的多个显式 refspec、带值选项和 --all，任一目标分支命中规则开一张卡。' },
  { ...localGitProof, outcome: 'unconfirmed', scope: 'git push --mirror、匹配同名分支（: 或 push.default=matching）、--prune 的远端删除，以及需远端消歧的目标短名，都依赖远端引用。' },
];
const localMergeCoverage: LiveManagedAction['coverage'] = [
  { ...localGitProof, outcome: 'intercepted', scope: '本地仓库中，git -C 指定目标的 merge --ff-only 命中规则，批准后完成快进合并。' },
];
const prMergeCoverage: LiveManagedAction['coverage'] = [
  { path: 'managedTool', outcome: 'intercepted', programVersion: 'gh 2.96.0', authMode: 'gh 登录 github.com',
    hostVersion: 'RawDesk 9bbcbe2 / macOS', testedAtMs: Date.parse('2026-12-03T10:47:28Z'),
    evidenceRef: 'docs/architecture/EXTERNAL_SERVICES.md#slice-5-真实验收',
    scope: 'chaunyzhang/rawdesk-sandbox #2 的 gh pr merge --squash 经原 Bash 进入包装程序。批准只消费一次，PUT 携带批准的 head 和策略，回执提交与 GitHub 一致。' },
];

export function bindManagedTool(original: OriginalToolRequest, observed: ToolObservation): LiveManagedAction {
  let proofs: LiveManagedAction['coverage'] = [];
  if (observed.operation === 'git.push') proofs = pushCoverage;
  if (observed.operation === 'git.merge') proofs = observed.target.kind === 'pullRequestMerge' ? prMergeCoverage : localMergeCoverage;
  return { ...original, binding: { ...original.binding, target: observed.target, operation: observed.operation },
    parameters: observed.parameters, ...(observed.observedBaseSha && { observedBaseSha: observed.observedBaseSha }),
    coverage: [...original.coverage, ...proofs.filter(proof => !original.coverage.some(item => isDeepStrictEqual(item, proof)))] };
}

// The instance supplies its fixed, authenticated session bridge (executable and
// optional fixed arguments). The bridge receives tool, argv, and the actual cwd.
async function writeManagedShim(directory: string, tool: string, command: readonly [string, ...string[]],
  platform: NodeJS.Platform) {
  const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
  const entry = join(directory, tool);
  const windows = platform === 'win32';
  const [program, ...args] = command;
  const shellBridge = [windows ? program.replaceAll('\\', '/') : program, ...args];
  await writeFile(entry, '#!/bin/sh\n' + (windows ? 'export MSYS2_ARG_CONV_EXCL="*"\n' : '') +
    'exec ' + shellBridge.map(quote).join(' ') + ' "$@"\n', { mode: 0o755 });
  await chmod(entry, 0o755);
  if (windows) {
    // Keep literal paths out of CMD text. It only launches an ASCII-named
    // shim; the bridge and its fixed arguments are data passed without a shell.
    await writeFile(entry + '.cjs', [
      "const { spawnSync } = require('node:child_process');",
      'const [program, ...fixed] = ' + JSON.stringify([...command]) + ';',
      "const child = spawnSync(program, [...fixed, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });",
      'if (child.error) throw child.error;',
      'process.exitCode = child.status ?? 1;',
      '',
    ].join('\n'));
    await writeFile(entry + '.cmd', [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      '"%RAWDESK_MANAGED_NODE%" "%~dp0' + tool + '.cjs" %*',
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'));
  }
}

export { managedCliPath, managedCliPathFromSearchPath };

export async function installManagedTools(directory: string, bridge: readonly [string, ...string[]],
  searchPath = process.env.PATH ?? '', platform: NodeJS.Platform = process.platform,
  cli?: readonly [string, ...string[]]): Promise<string> {
  const path = platform === 'win32' ? win32 : posix;
  if (!path.isAbsolute(directory) || !path.isAbsolute(bridge[0])) throw new Error('Expected absolute wrapper and bridge paths');
  if (cli && !path.isAbsolute(cli[0])) throw new Error('Expected absolute rawdesk CLI path');
  const managedFlag = bridge.indexOf('--managed-tool');
  const resolvedCli = cli ?? (managedFlag >= 1 ? (bridge.slice(0, managedFlag) as [string, ...string[]]) : undefined);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, wrapperMarker), '');
  for (const tool of ['git', 'gh']) await writeManagedShim(directory, tool, [...bridge, tool], platform);
  if (resolvedCli) await writeManagedShim(directory, 'rawdesk', resolvedCli, platform);
  return [directory, searchPath].filter(Boolean).join(platform === 'win32' ? ';' : delimiter);
}

export function managedToolShellEnvironment(platform: NodeJS.Platform = process.platform, pathExt = process.env.PATHEXT) {
  if (platform !== 'win32') return {};
  const extensions = pathExt || '.COM;.EXE;.BAT;.CMD';
  return { RAWDESK_MANAGED_NODE: process.execPath,
    PATHEXT: extensions.toUpperCase().split(';').includes('.CMD') ? extensions : extensions + ';.CMD' };
}

function searchPathKeys(env: NodeJS.ProcessEnv) {
  return process.platform === 'win32'
    ? Object.keys(env).filter(key => key.toUpperCase() === 'PATH' && env[key] !== undefined).sort()
    : ['PATH'];
}

async function realToolEnv(env: NodeJS.ProcessEnv, cwd: string): Promise<NodeJS.ProcessEnv> {
  const windows = process.platform === 'win32';
  const path = windows ? win32 : posix;
  const [key, ...aliases] = searchPathKeys(env);
  const clean = { ...env };
  if (key === undefined || env[key] === undefined) return clean;
  const dirs = env[key].split(path.delimiter);
  const marked = await Promise.all(dirs.map(async dir => {
    const directory = windows ? dir.replace(/^"(.*)"$/, '$1') : dir;
    try { await lstat(path.join(path.resolve(cwd, directory), wrapperMarker)); return true; }
    catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
      throw error;
    }
  }));
  for (const alias of aliases) delete clean[alias];
  clean[key] = dirs.filter((_, i) => !marked[i]).join(path.delimiter);
  return clean;
}

export async function mergeReadEnvironment(env: NodeJS.ProcessEnv, cwd: string) {
  const clean = await realToolEnv(env, cwd);
  for (const key of Object.keys(clean)) if (key.toUpperCase() === 'RAWDESK_SESSION_TOKEN') delete clean[key];
  return clean;
}

const values = new Map(Object.entries({
  '-R': 'repo', '--repo': 'repo', '-X': 'method', '--method': 'method', '--hostname': 'hostname',
  '-f': 'raw-field', '--raw-field': 'raw-field', '-F': 'field', '--field': 'field', '--match-head-commit': 'head',
  '-b': 'body', '--body': 'body', '-t': 'subject', '--subject': 'subject', '--body-file': 'body-file',
  '-A': 'author-email', '--author-email': 'author-email', '-H': 'header', '--header': 'header', '--input': 'input',
  '--jq': 'jq', '-q': 'jq', '--template': 'template', '--cache': 'cache',
}));

function ghArguments(argv: readonly string[]) {
  const words: string[] = [], options: [string, string][] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') { words.push(...argv.slice(i + 1)); break; }
    if (!arg.startsWith('-')) { words.push(arg); continue; }
    if (/^-[mrsd]{2,}$/.test(arg)) {
      for (const flag of arg.slice(1)) options.push(['-' + flag, '']);
      continue;
    }
    const equal = arg.indexOf('=');
    const flag = arg.startsWith('--') ? arg.split('=', 1)[0]! : arg.slice(0, 2);
    const name = values.get(flag);
    if (!name) {
      const boolean = /^(--?(?:m|r|s|d|merge|rebase|squash|delete-branch|admin|auto|disable-auto|help))=(true|false|1|0)$/i.exec(arg);
      if (!boolean) options.push([arg, '']);
      else if (['true', '1'].includes(boolean[2]!.toLowerCase())) options.push([boolean[1]!, '']);
      continue;
    }
    const attached = !arg.startsWith('--') && arg.length > 2;
    const value = attached ? arg.slice(2).replace(/^=/, '') : equal >= 0 ? arg.slice(equal + 1) : argv[++i];
    if (value === undefined) throw new Error('Missing value for ' + flag);
    options.push([name, value]);
  }
  return { words, options, get: (key: string) => options.findLast(([name]) => name === key)?.[1] };
}

type MergeMessage = { commit_title?: string; commit_message?: string };
type MergeInput = {
  selector?: string; repository?: string; strategy: Strategy; strategyUnknown?: true; head?: string; message: MergeMessage; extra: string[];
};

function mergeInput(args: ReturnType<typeof ghArguments>, env: NodeJS.ProcessEnv): MergeInput | undefined {
  const { words, options, get } = args;
  let selector: string | undefined, repository = get('repo'), strategy: Strategy = 'merge', head = get('head');
  let strategyUnknown = false;
  const message: MergeMessage = {}, extra: string[] = [];
  if (options.some(([name]) => name === '--help' || name === '-h')) return undefined;
  if (words[0] === 'pr' && words[1] === 'merge') {
    if (options.some(([name]) => name === '--disable-auto')) return undefined;
    selector = words[2];
    extra.push(...words.slice(3));
    const methods: Record<string, Strategy> = { '-m': 'merge', '--merge': 'merge', '-s': 'squash', '--squash': 'squash',
      '-r': 'rebase', '--rebase': 'rebase' };
    const strategies = new Set<Strategy>();
    for (const [name, value] of options) {
      if (methods[name]) { strategy = methods[name]; strategies.add(strategy); }
      else if (name === 'subject') message.commit_title = value;
      else if (name === 'body') message.commit_message = value;
      else if (name !== 'repo' && name !== 'head') extra.push(name, value);
    }
    if (strategies.size !== 1) { strategyUnknown = true; extra.push('需要明确的单一合并策略'); }
  } else if (words[0] === 'api' && get('method')?.toUpperCase() === 'PUT') {
    const endpoint = /^\/?repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge\/?(?:\?.*)?$/.exec(words[1] ?? '');
    if (!endpoint) return undefined;
    if (words[1]!.includes('?')) {
      const query = words[1]!.slice(words[1]!.indexOf('?'));
      extra.push(query);
      strategyUnknown = new URLSearchParams(query).has('merge_method');
    }
    selector = endpoint[3]!;
    repository = endpoint[1] + '/' + endpoint[2];
    extra.push(...words.slice(2));
    for (const [name, value] of options) {
      if (name === 'method' || name === 'hostname') continue;
      const equals = value.indexOf('=');
      const key = value.slice(0, equals), field = value.slice(equals + 1);
      if ((name !== 'raw-field' && name !== 'field') || equals < 0 || (name === 'field' && field.startsWith('@'))) {
        if (name === 'input' || key === 'merge_method') strategyUnknown = true;
        extra.push(name, value); continue;
      }
      if (key === 'sha') head = field;
      else if (key === 'merge_method' && (field === 'merge' || field === 'squash' || field === 'rebase')) strategy = field;
      else if (key === 'commit_title' || key === 'commit_message') message[key] = field;
      else extra.push(name, value);
    }
  } else return undefined;
  for (const host of [env.GH_HOST, get('hostname')]) {
    if (host && host.toLowerCase() !== 'github.com') throw new Error('受管合并无法核对这个 GitHub 主机。');
  }
  const selected = repository ?? env.GH_REPO;
  if (selected && selected.split('/').length > 2 && !selected.toLowerCase().startsWith('github.com/')) {
    throw new Error('受管合并无法核对这个仓库的主机。');
  }
  if (selector?.includes('://') && new URL(selector).host.toLowerCase() !== 'github.com') throw new Error('受管合并无法核对这个 PR 的主机。');
  return { strategy, message, extra, ...(strategyUnknown && { strategyUnknown }), ...(selector !== undefined && { selector }),
    ...(repository !== undefined && { repository }), ...(head !== undefined && { head }) };
}

async function observeMerge(gh: string, cwd: string, env: NodeJS.ProcessEnv, input: MergeInput, pinBase: boolean): Promise<ToolObservation> {
  let repository = input.repository;
  if (repository && /\{(?:owner|repo)\}/.test(repository)) {
    const { stdout } = await runGh(gh, ['repo', 'view', '--json', 'url'], { cwd, env });
    const slug = repositoryFromURL(JSON.parse(stdout).url);
    if (!slug) throw new Error('受管合并无法核对当前仓库的 GitHub 主机。');
    const [owner, repo] = slug.split('/');
    repository = repository.replace('{owner}', owner!).replace('{repo}', repo!);
  }
  const args = ['pr', 'view', '--json', 'url,number,baseRefName,baseRefOid,headRefOid,state'];
  if (repository) args.push('--repo', repositorySlug(repository.replace(/^github\.com\//i, '')) ?? repository);
  if (input.selector !== undefined) args.push('--', input.selector);
  const { stdout } = await runGh(gh, args, { cwd, env });
  const pr = JSON.parse(stdout);
  const url = new URL(pr.url);
  const path = /^\/(.+)\/pull\/(\d+)\/?$/.exec(url.pathname);
  const actual = path && repositoryFromURL(url.origin + '/' + path[1]);
  const targetBranch = typeof pr.baseRefName === 'string' ? shortBranch(pr.baseRefName) : '';
  const selected = repository ?? env.GH_REPO;
  const selectorURL = input.selector?.includes('://') ? new URL(input.selector) : undefined;
  if (!path || !actual || Number(path[2]) !== pr.number || !Number.isSafeInteger(pr.number) || pr.number <= 0 ||
      (selected && repositorySlug(selected.replace(/^github\.com\//i, '')) !== actual) ||
      (selectorURL && selectorURL.pathname.toLowerCase().replace(/\/$/, '') !== '/' + actual + '/pull/' + pr.number) ||
      (input.selector && /^\d+$/.test(input.selector) && Number(input.selector) !== pr.number) ||
      !isCommit(pr.headRefOid) || !targetBranch || /^(?:refs\/|\/)/.test(targetBranch) ||
      (pinBase && !isCommit(pr.baseRefOid))) throw new Error('Invalid remote PR observation');
  const repo = await runGh(gh, ['repo', 'view', 'github.com/' + actual, '--json', 'defaultBranchRef'], { cwd, env });
  const defaultBranch = JSON.parse(repo.stdout).defaultBranchRef?.name;
  if (typeof defaultBranch !== 'string' || !defaultBranch) throw new Error('Missing repository default branch');
  const target: MergeTarget = { kind: 'pullRequestMerge', pullRequest: { repository: actual, number: pr.number },
    headSha: pr.headRefOid, targetBranch, strategy: input.strategy, ...(pinBase && { baseSha: pr.baseRefOid }) };
  const parameters = { repository: actual, number: pr.number, targetBranch: target.targetBranch, headSha: target.headSha,
    ...(!input.strategyUnknown && { strategy: target.strategy }), ...(pinBase && { baseSha: target.baseSha }), ...input.message,
    ...(input.head !== undefined && { matchHead: input.head }), ...(input.extra.length && { options: input.extra }) };
  let refusal: string | undefined;
  if (pinBase) refusal = baseConditionRefusal;
  else if (input.extra.length) refusal = '普通合并接口无法按原命令执行附加选项。';
  else if (input.head !== undefined && input.head !== target.headSha) refusal = '指定的 head 与远端 PR 不符。';
  else if (pr.state !== 'OPEN') refusal = '远端 PR 已不处于打开状态。';
  return { operation: 'git.merge', target, parameters, defaultBranch, ...(isCommit(pr.baseRefOid) && { observedBaseSha: pr.baseRefOid }), ...(refusal && { refusal }) };
}

function gitArguments(args: readonly string[]) {
  const prefix: string[] = [];
  let index = 0;
  while (index < args.length && args[index]!.startsWith('-')) {
    const flag = args[index++]!;
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(flag)) {
      if (args[index] !== undefined) prefix.push(flag, args[index++]!);
    } else if (/^(?:--(?:git-dir|work-tree|namespace|config-env)=|-[cC].|--bare$)/.test(flag)) prefix.push(flag);
  }
  return { prefix, command: args[index], operands: args.slice(index + 1) };
}

function pushArguments(args: readonly string[]) {
  const positionals: string[] = [], flags = new Set<string>();
  let repoOption: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (!arg.startsWith('-')) { positionals.push(arg); continue; }
    if (!arg.startsWith('--')) {
      const option = arg.indexOf('o');
      if (arg.slice(1, option < 0 ? undefined : option).includes('d')) flags.add('--delete');
      if (option === arg.length - 1 && option > 0) i++; // -o value, including -uo value
      continue;
    }
    const name = arg.split('=', 1)[0]!;
    if (['--repo', '--push-option', '--receive-pack', '--exec', '--recurse-submodules'].includes(name)) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++i];
      if (name === '--repo') repoOption = value;
    } else if (name.startsWith('--no-')) flags.delete('--' + name.slice(5));
    else flags.add(name);
  }
  return { remote: positionals[0] ?? repoOption, specs: positionals.slice(1), flags };
}

type GitRead = (...args: string[]) => Promise<string>;
const lines = (output: string) => output.split('\n').filter(Boolean);
const shortBranch = (name: string) => name.replace(/^refs\/heads\//, '');

function mapRef(ref: string, pattern: string, destination: string) {
  const star = pattern.indexOf('*');
  if (star < 0) return ref === pattern ? destination : undefined;
  const prefix = pattern.slice(0, star), suffix = pattern.slice(star + 1);
  if (ref.length >= prefix.length + suffix.length && ref.startsWith(prefix) && ref.endsWith(suffix)) {
    return destination.replace('*', () => ref.slice(prefix.length, ref.length - suffix.length));
  }
}

async function pushBranches(push: ReturnType<typeof pushArguments>, git: GitRead, remote: string, branch: string) {
  if (push.flags.has('--mirror') || await git('config', '--bool', '--get', 'remote.' + remote + '.mirror') === 'true') return [];
  if (push.flags.has('--all') || push.flags.has('--branches')) {
    return lines(await git('for-each-ref', '--format=%(refname)', 'refs/heads/')).map(shortBranch).sort();
  }
  const configured = lines(await git('config', '--get-all', 'remote.' + remote + '.push'));
  const mode = (await git('config', '--get', 'push.default')).toLowerCase();
  let specs = push.specs;
  if (!specs.length && !push.flags.has('--tags')) {
    specs = configured;
    if (!specs.length) {
      if (mode === 'nothing' || mode === 'matching' || !branch) return [];
      const upstream = (mode === 'upstream' || mode === 'tracking') && await git('config', '--get', 'branch.' + branch + '.merge');
      return [upstream ? shortBranch(upstream) : branch];
    }
  }
  const targets = new Set<string>();
  let localRefs: string[] | undefined;
  const add = (ref: string | undefined) => {
    if (ref && (!ref.startsWith('refs/') || ref.startsWith('refs/heads/'))) targets.add(shortBranch(ref));
  };
  for (let index = 0; index < specs.length; index++) {
    const spec = specs[index]!.replace(/^\+/, '');
    if (spec === 'tag') { index++; continue; }
    if (spec === ':' || spec.startsWith('^')) continue;
    if (push.flags.has('--delete')) { add(spec); continue; }
    const [source, destination] = spec.split(':');
    if (source?.includes('*')) {
      localRefs ??= lines(await git('for-each-ref', '--format=%(refname)'));
      for (const ref of localRefs) add(mapRef(ref, source, destination ?? source));
    } else if (destination !== undefined) add(destination);
    else if (source === 'HEAD' || source === '@') add(branch);
    else if (source) {
      const ref = await git('rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', source);
      let mapped: string | undefined;
      if (push.specs.length && !specs[index]!.startsWith('+') && ref) {
        for (const mapping of configured) {
          const [from, to] = mapping.replace(/^\+/, '').split(':');
          if (from && to) mapped = mapRef(ref, from, to);
          if (mapped) break;
        }
        if (!mapped && (mode === 'upstream' || mode === 'tracking') && ref.startsWith('refs/heads/')) {
          mapped = await git('config', '--get', 'branch.' + shortBranch(ref) + '.merge');
        }
      }
      add(mapped || ref || source);
    }
  }
  const exclusions = specs.filter(spec => spec.startsWith('^')).map(spec => spec.slice(1));
  return [...targets].filter(name => !exclusions.some(pattern => mapRef('refs/heads/' + name, pattern, name))).sort();
}

// Resolve in the actual execution context, including git -C/--git-dir and gh -R.
// The caller uses the same origin and observation for an explicit approvals.request.
export async function observeManagedTool(tools: GitTools, { tool, cwd, args }: ToolInvocation,
  environment: NodeJS.ProcessEnv, pinBase = false): Promise<ToolObservation> {
  const env = await realToolEnv(environment, cwd);
  const gh = tool === 'gh' ? ghArguments(args) : undefined;
  const merge = gh && mergeInput(gh, env);
  if (merge) return observeMerge(tools.gh, cwd, env, merge, pinBase);

  const { prefix, command, operands } = tool === 'git' ? gitArguments(args) : { prefix: [], command: undefined, operands: [] };
  async function git(...arguments_: string[]) {
    try { return (await run(tools.git, [...prefix, ...arguments_], { cwd, env, windowsHide: true })).stdout.trimEnd(); }
    catch (error) { if (typeof (error as { code?: unknown }).code === 'number') return ''; throw error; }
  }
  const [common, branch, head] = await Promise.all([
    git('rev-parse', '--path-format=absolute', '--git-common-dir'), git('symbolic-ref', '--quiet', 'HEAD').then(shortBranch), git('rev-parse', '--verify', 'HEAD'),
  ]);
  const local = await realpath(common || cwd);
  let repository: string, targetBranch = branch, targetBranches: string[] | undefined;
  if (gh) {
    const requested = gh.get('repo') ?? env.GH_REPO;
    const { stdout } = gh.words.length ? await run(tools.gh, ['repo', 'view', ...(requested ? [requested] : []), '--json', 'url'], { cwd, env, windowsHide: true })
      .catch((error: { code?: unknown }) => { if (typeof error.code === 'number') return { stdout: '' }; throw error; }) : { stdout: '' };
    const requestedSlug = requested && (/^github\.com\//i.test(requested) || !env.GH_HOST || env.GH_HOST.toLowerCase() === 'github.com')
      ? repositorySlug(requested.replace(/^github\.com\//i, '')) : undefined;
    repository = stdout ? repositoryFromURL(JSON.parse(stdout).url) ?? local : requestedSlug || local;
  } else {
    let remote = branch && await git('config', '--get', 'branch.' + branch + '.remote');
    if (command === 'push') {
      const push = pushArguments(operands);
      remote = push.remote ?? ((branch && await git('config', '--get', 'branch.' + branch + '.pushRemote')) ||
        await git('config', '--get', 'remote.pushDefault') || remote);
      if (!remote) {
        const remotes = lines(await git('remote'));
        remote = remotes.length === 1 ? remotes[0]! : 'origin';
      }
      targetBranches = await pushBranches(push, git, remote, branch);
      targetBranch = targetBranches.length === 1 ? targetBranches[0]! : '';
    }
    const remoteUrl = await git('remote', 'get-url', ...(command === 'push' ? ['--push'] : []), remote || 'origin');
    const destination = remoteUrl || remote;
    repository = destination && destination !== '.' ? repositoryFromURL(destination) || resolve(cwd, destination) : local;
  }
  const ghCommand = gh?.words[0];
  const operation = gh ? ['gh', ghCommand, ghCommand !== 'api' && gh?.words[1]?.match(/^[a-z][\w-]*$/)?.[0]].filter(Boolean).join('.')
    : ['git', command].filter(Boolean).join('.');
  const revisions = command === 'merge' ? await git('rev-parse', '--revs-only', '--no-flags', ...operands) : '';
  return { operation, target: { kind: 'object', objectId: JSON.stringify([repository, targetBranches ?? targetBranch]), version: head || 'unborn' },
    parameters: { repository, ...(targetBranch && { targetBranch }), ...(targetBranches && { targetBranches }), args: [...args],
      ...(revisions && { revisions: revisions.split('\n') }) } };
}

// denied: the engine refused the original request before any card (a background subagent that no longer may call).
type Gate = { kind: 'unlisted' } | { kind: 'conflict' } | { kind: 'card'; card: ApprovalCard } |
  { kind: 'dispatch'; dispatch: NonNullable<ReturnType<typeof consumeManagedAction>['dispatch']> } |
  { kind: 'denied'; reason: ChildDenial };
type Awaitable<T> = Promise<T> | T;
export interface ManagedToolLedger {
  prior(actionId: string): Awaitable<ApprovalCard | undefined>;
  admit(actionId: string, observed: ToolObservation, beforeWait?: ToolObservation): Awaitable<Gate>;
  record(result: ActionResult): Awaitable<ActionResult>;
}

// Task-21 matches one branch per rule. Project each possible target for matching
// only. The single action that is opened, signed and rechecked binds the entire push.
function listedChanges(tx: WriteTransaction, live: LiveManagedAction, caller: AuthenticatedCaller, at: number) {
  const direct = interceptManagedAction(tx, live, at);
  if (direct) return direct.changes;
  const { parameters, binding } = live;
  const branches = parameters.targetBranches;
  if (binding.operation !== 'git.push' || !Array.isArray(branches) || branches.length < 2) return undefined;
  const matched = branches.some(targetBranch => interceptManagedAction(tx, { ...live, parameters: { ...parameters, targetBranch } }, at));
  if (!matched) return undefined;
  const request = requestApprovalHandler(() => live, () => at).decide(tx, {
    protocolMajor: 1, commandId: binding.originalAction.commandId, method: 'approvals.request', target: tx.world,
    params: { actionId: binding.actionId, operation: binding.operation, target: binding.target, parameters },
  }, caller);
  if ('error' in request) throw Object.assign(new Error(request.error.location), request.error);
  return request.changes;
}

// A consumption already stores its originating command ID. Include the canonical
// invocation in that ID so different argv/messages cannot replay a wrapper receipt.
function consumptionCommand(actionId: string, observed: ToolObservation) {
  const { headSha, baseSha, revisions, ...parameters } = observed.parameters;
  return 'managed-tool/' + createHash('sha256').update(canonicalOwnerJSON([actionId, observed.operation, parameters])).digest('hex');
}

// A retained PreToolUse host compares subsequent wait/deny replies with the
// first action it received. Only undo a base addition that recreates that exact digest.
export function waitingHookCard(card: ApprovalCard, firstDigest: unknown): ApprovalCard {
  const { action } = card;
  if (!firstDigest || firstDigest === action.bindingDigest || !action.binding.target.baseSha) return card;
  const { baseSha, ...target } = action.binding.target;
  const binding = { ...action.binding, target };
  const bindingDigest = createHash('sha256').update(canonicalOwnerJSON(binding)).digest('hex');
  return bindingDigest === firstDigest ? { ...card, action: { ...action, binding, bindingDigest } } : card;
}

function sameInvocation(card: ApprovalCard, observed: ToolObservation, commandId: string, beforeWait?: ToolObservation) {
  const binding = card.action.binding, target = binding.target, current = observed.target;
  const decided = card.consumption || card.result || card.decision?.outcome === 'rejected';
  // Changes observed by the same suspended call must invalidate its signed conditions.
  if (!decided && beforeWait?.operation === binding.operation && isDeepStrictEqual(beforeWait.target, target)) return true;
  if (binding.operation !== observed.operation) return false;
  if (card.consumption?.commandId.startsWith('managed-tool/') && card.consumption.commandId !== commandId) return false;
  if (target.kind === 'object' && current.kind === 'object') return target.objectId === current.objectId;
  if (target.kind !== 'pullRequestMerge' || current.kind !== 'pullRequestMerge') return false;
  if (decided) return isDeepStrictEqual(target, current);
  // The same pending PR can move before consumption. Task-21 records targetChanged.
  return isDeepStrictEqual(target.pullRequest, current.pullRequest) && target.strategy === current.strategy &&
    (target.baseSha === undefined) === (current.baseSha === undefined);
}

// Mount in the world writer. An execution host can forward these three calls
// over its authenticated connection; Git/gh and waiting for the owner stay outside it.
export function createManagedToolLedger(writer: TransactionPort, world: WorldAddress, caller: AuthenticatedCaller,
  original: LookupOriginal, now = Date.now, onOpen?: (tx: WriteTransaction, live: LiveManagedAction) => void): ManagedToolLedger {
  function transaction<T>(method: string, apply: (tx: WriteTransaction) => T): T {
    const command = { protocolMajor: 1, commandId: randomUUID(), method, target: world, params: {} };
    let value!: T;
    const receipt = writer.commit(command, caller, tx => {
      value = apply(tx);
      return { status: 'applied', commandId: command.commandId, commitSequence: tx.commitSequence, result: {} };
    });
    if ('error' in receipt) throw Object.assign(new Error(receipt.error.location), receipt.error);
    return value;
  }
  const read = (tx: WriteTransaction, actionId: string, lookup: LookupManagedAction) =>
    readApprovalCard(tx, { actionId }, caller, lookup, now());

  return {
    prior(actionId) {
      return transaction('managedTool.prior', tx => {
        if (!tx.readRow({ domain: 'approvals.action', id: actionId })) return undefined;
        const card = read(tx, actionId, () => undefined);
        if (card.consumption || card.result || card.decision?.outcome === 'rejected') return card;
      });
    },
    admit(actionId, observed, beforeWait) {
      const commandId = consumptionCommand(actionId, observed);
      const lookup: LookupManagedAction = (tx, id) => {
        const source = id === actionId ? original(tx, id) : undefined;
        if (source?.binding.actionId === id) {
          const stored = tx.readRow({ domain: 'approvals.action', id })?.value as ApprovalCard['action'] | undefined;
          // The report may have pinned the base while this wrapper was asleep.
          if (stored?.binding.target.baseSha && observed.target.kind === 'pullRequestMerge' && observed.observedBaseSha) {
            const baseSha = observed.observedBaseSha;
            observed = { ...observed, target: { ...observed.target, baseSha }, parameters: { ...observed.parameters, baseSha }, refusal: baseConditionRefusal };
          }
          return bindManagedTool(source, observed);
        }
      };
      const gate = transaction<Exclude<Gate, { kind: 'dispatch' }>>('managedTool.intercept', tx => {
        if (tx.readRow({ domain: 'approvals.action', id: actionId })) {
          const existing = read(tx, actionId, lookup);
          if (!sameInvocation(existing, observed, commandId, beforeWait)) return { kind: 'conflict' };
          const changes = refreshManagedApproval(tx, existing.approval.approvalId, lookup, now());
          if (changes.rows?.length) tx.apply(changes);
        } else {
          const live = lookup(tx, actionId);
          if (!live) throw new Error('原工具请求已关闭。');
          const changes = listedChanges(tx, live, caller, now());
          if (!changes) return { kind: 'unlisted' };
          tx.apply(changes);
          onOpen?.(tx, live);
          const refresh = refreshManagedApproval(tx, 'approval/' + actionId, lookup, now());
          if (refresh.rows?.length) tx.apply(refresh);
        }
        const current = read(tx, actionId, lookup);
        if (observed.target.kind === 'pullRequestMerge' && observed.defaultBranch && !current.consumption && !current.result) {
          const ref = { domain: 'approvals.mergeBranch', id: actionId };
          const prior = tx.readRow(ref);
          if (prior?.value.defaultBranch !== observed.defaultBranch) {
            const version = prior?.version ?? 0;
            tx.apply({ rows: [{ ref, expectedVersion: version, next: { version: version + 1, value: { defaultBranch: observed.defaultBranch } } }] });
          }
        }
        if (observed.refusal && current.approval.state === 'approved' && !current.consumption && !current.result) {
          tx.apply(recordManagedResult(tx, { actionId, state: 'notApplied', reason: observed.refusal }));
          return { kind: 'card', card: read(tx, actionId, lookup) };
        }
        return { kind: 'card', card: current };
      });
      if (gate.kind !== 'card') return gate;
      const { card } = gate;
      if (card.approval.state !== 'approved' || !card.decision || card.consumption || card.result) return { kind: 'card', card };
      const claim = consumeManagedAction(writer, { protocolMajor: 1, target: world, commandId,
        method: 'approvals.consume', params: { approvalId: card.approval.approvalId, decisionId: card.decision.decisionId } }, caller, lookup, now);
      if ('error' in claim.receipt) throw Object.assign(new Error(claim.receipt.error.location), claim.receipt.error);
      if (claim.dispatch) return { kind: 'dispatch', dispatch: claim.dispatch };
      return { kind: 'card', card: transaction('managedTool.outcome', tx => read(tx, actionId, lookup)) };
    },
    record(result) {
      return transaction('managedTool.result', tx => {
        const previous = tx.readRow({ domain: 'approvals.result', id: result.actionId })?.value as ActionResult | undefined;
        // A concurrent read-only reconciliation may finish after the sender recorded its receipt.
        if (previous && previous.consumptionId === result.consumptionId && previous.state !== 'unknown') return previous;
        const changes = recordManagedResult(tx, result);
        if (changes.rows?.length) tx.apply(changes);
        return result;
      });
    },
  };
}

export type ManagedToolReply = { kind: 'native'; exitCode: number } | { kind: 'unlisted'; executable: string; path?: string } | { kind: 'card'; card: ApprovalCard } |
  { kind: 'result'; result: ActionResult; exitCode: number };

async function nativeTool(tools: GitTools, { tool, args, cwd }: ToolInvocation, env: NodeJS.ProcessEnv,
  wrapper?: ManagedToolSession['wrapper'], beforeSpawn?: () => Promise<void>): Promise<number> {
  const stdio = await wrapper?.stdio();
  wrapper?.closed.throwIfAborted();
  if (beforeSpawn) await beforeSpawn();
  wrapper?.closed.throwIfAborted();
  const windows = process.platform === 'win32';
  const child = spawn(tools[tool], args, { cwd, env, detached: !!wrapper && !windows, windowsHide: true,
    stdio: stdio ? ['pipe', stdio[1], stdio[2]] : 'inherit' });
  // Approved local tools can start hooks. Reap their process group when the caller goes away.
  const stop = () => {
    if (!child.pid) return;
    if (windows) { child.kill('SIGKILL'); return; }
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL'); }
  };
  wrapper?.closed.addEventListener('abort', stop, { once: true });
  if (stdio && child.stdin) {
    child.stdin.on('error', () => stdio[0].unpipe(child.stdin!));
    stdio[0].pipe(child.stdin);
  }
  try {
    return await new Promise<number>((done, fail) => {
      child.once('error', fail);
      child.once('exit', (code, signal) => done(code ?? (signal ? 128 + constants.signals[signal] : 1)));
    });
  } finally { wrapper?.closed.removeEventListener('abort', stop); }
}

export type ManagedToolSession = {
  tools: GitTools; environment: NodeJS.ProcessEnv; ledger: ManagedToolLedger;
  // Protected GitHub requests use the original business session's credentials.
  mergeEnvironment?: NodeJS.ProcessEnv;
  wrapper?: { closed: AbortSignal; beforeEffect?(): Promise<void>; beforeMergeRead?(card: ApprovalCard): Promise<void>; stdio(): Promise<[Readable, Stream, Stream]>; ghOutput?(output: GhOutput): void };
  // Resolves when this particular decision changes or its original request closes.
  waitForDecision(card: ApprovalCard): Promise<void>;
};

async function priorReply(card: ApprovalCard, session: ManagedToolSession, cwd: string): Promise<ManagedToolReply> {
  let result = card.result;
  if (card.consumption && (!result || result.state === 'unknown') && card.action.binding.target.kind === 'pullRequestMerge') {
    const env = await mergeReadEnvironment(session.mergeEnvironment ?? session.environment, cwd);
    try { await session.wrapper?.beforeMergeRead?.(card); }
    catch {
      return { kind: 'result', exitCode: 1, result: await session.ledger.record({ actionId: card.consumption.actionId,
        consumptionId: card.consumption.consumptionId, state: 'unknown', reason: '尚未取得原授权下的远端结果。' }) };
    }
    result = await session.ledger.record(await reconcileManagedMerge(card, session.tools, cwd, env));
  } else if (card.consumption && !result) {
    result = await session.ledger.record({ actionId: card.consumption.actionId, consumptionId: card.consumption.consumptionId,
      state: 'unknown', reason: '尚未收到原程序的退出回执。' });
  }
  if (result) return { kind: 'result', result, exitCode: result.state === 'confirmed' ? 0 : 1 };
  return { kind: 'card', card };
}

// Restart/reply-loss entry: only the original action ID selects the durable PR and
// consumption. There is deliberately no command line or send operation on this route.
export async function recoverManagedTool(actionId: string, session: ManagedToolSession, cwd: string) {
  const card = await session.ledger.prior(actionId);
  if (card) return priorReply(card, session, cwd);
}

export async function runManagedTool(session: ManagedToolSession, actionId: string, invocation: ToolInvocation,
  pinBase = false): Promise<ManagedToolReply> {
  const { tools, environment, ledger } = session;
  const observe = () => observeManagedTool(tools, invocation, environment, pinBase);
  let observed = await observe();
  let gate = await ledger.admit(actionId, observed);
  if (gate.kind === 'card' && gate.card.approval.state === 'pending') {
    const beforeWait = observed;
    await session.waitForDecision(gate.card);
    session.wrapper?.closed.throwIfAborted();
    const prior = await ledger.prior(actionId);
    if (prior?.decision?.outcome === 'rejected') return { kind: 'card', card: prior };
    observed = await observe();
    gate = await ledger.admit(actionId, observed, beforeWait);
  }
  if (gate.kind === 'conflict') return { kind: 'result', exitCode: 1,
    result: { actionId, state: 'notApplied', reason: '这个原调用已用于另一项受管操作。' } };
  if (gate.kind === 'denied') return { kind: 'result', exitCode: 1, result: { actionId, state: 'notApplied', reason: '原工具请求已关闭。' } };
  if (gate.kind === 'card') return priorReply(gate.card, session, invocation.cwd);
  const env = await realToolEnv(environment, invocation.cwd);
  if (gate.kind === 'unlisted') {
    session.wrapper?.closed.throwIfAborted();
    if (observed.target.kind === 'pullRequestMerge' && observed.target.baseSha !== undefined) {
      return { kind: 'result', exitCode: 1, result: { actionId, state: 'notApplied', reason: baseConditionRefusal } };
    }
    if (session.wrapper) {
      const [key] = searchPathKeys(env);
      const searchPath = key === undefined ? undefined : env[key];
      return { kind: 'unlisted', executable: tools[invocation.tool], ...(searchPath !== undefined && { path: searchPath }) };
    }
    return { kind: 'native', exitCode: await nativeTool(tools, invocation, env) };
  }
  const { dispatch } = gate;
  const ref = { actionId, consumptionId: dispatch.consumption.consumptionId };
  let started = false;
  async function beforeEffect() {
    await session.wrapper?.beforeEffect?.();
    session.wrapper?.closed.throwIfAborted();
    if (Date.now() >= dispatch.binding.expiresAtMs) throw Error('原批准已过期。');
    started = true;
  }
  const withheld = async () => ({ kind: 'result' as const, exitCode: 1, result: await ledger.record({
    ...ref, state: 'notApplied', reason: '放行前未能核实原调用，工具没有执行。' }) });
  if (dispatch.binding.target.kind === 'pullRequestMerge') {
    const mergeEnv = session.mergeEnvironment ? await realToolEnv(session.mergeEnvironment, invocation.cwd) : env;
    try { await beforeEffect(); session.wrapper?.closed.throwIfAborted(); }
    catch { return withheld(); }
    const result = await ledger.record(await sendManagedMerge(dispatch, observed.parameters, tools, invocation.cwd, mergeEnv, Date.now, session.wrapper?.ghOutput));
    if (result.state === 'unknown') {
      const reconciled = await recoverManagedTool(actionId, session, invocation.cwd);
      if (reconciled) return reconciled;
    }
    return { kind: 'result', result, exitCode: result.state === 'confirmed' ? 0 : 1 };
  }
  let exitCode: number | undefined;
  try { exitCode = await nativeTool(tools, invocation, env, session.wrapper, beforeEffect); }
  catch { /* A failed spawn or stdio connection has no program exit status. */ }
  if (!started) return withheld();
  if (session.wrapper?.closed.aborted) return { kind: 'result', exitCode: 1, result: await ledger.record({
    ...ref, state: 'unknown', reason: '原包装连接已关闭，本地执行中止，实际效果待核对。' }) };
  if (exitCode === undefined) return { kind: 'result', exitCode: 1,
    result: await ledger.record({ ...ref, state: 'unknown', reason: '未取得程序退出回执。' }) };
  const result = await ledger.record(exitCode === 0 ? { ...ref, state: 'confirmed',
    evidenceRef: dispatch.binding.originalAction.originalRef, reason: '持有机收到 ' + invocation.tool + ' 的退出码 0。' } :
    { ...ref, state: 'unknown', reason: '程序退出码为 ' + exitCode + '，实际效果待核对。' });
  return { kind: 'result', exitCode, result };
}
