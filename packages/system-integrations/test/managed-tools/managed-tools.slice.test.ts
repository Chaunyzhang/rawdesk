import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import { devNull, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ApprovalCard, IrreversibleRule } from '@rawdesk/contracts/approval';
import type { Receipt } from '@rawdesk/contracts/base';
import { execute } from '@rawdesk/command-runtime/execute';
import { executeApprovalOwnerChange, readApprovalCard, requestApprovalHandler, type LookupManagedAction } from '@rawdesk/command-runtime/managed-action';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import { registerMergedUpdate } from '@rawdesk/command-runtime/update-ports';
import { bindManagedTool, createManagedToolLedger, installManagedTools, observeManagedTool, recoverManagedTool, runManagedTool,
  type ManagedToolReply, type ManagedToolSession, type OriginalToolRequest, type ToolInvocation } from '../../src/git/managed-tools.js';
import { resolveGitTools, type GitTools } from '../../src/git/resolve.js';

// Stage-1 invokes a shebang gh and PATH wrappers as executables. The report-entry
// fixture also launches the CLI against a macOS installation under its temporary home.
const macTest = it.runIf(process.platform === 'darwin');
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const run = promisify(execFile);
const engine = createRequire(resolve(dirname(findPackageJSON('./', import.meta.url)!), '../../apps/engine/package.json'));
const databaseModule = engine.resolve('@rawdesk/sqlite-store/world-db');
const writerModule = engine.resolve('@rawdesk/sqlite-store/writer');
const { openWorldDatabase } = engine(databaseModule) as {
  openWorldDatabase(o: { path: string; world: typeof world; testSkipFullfsync: true }): DatabaseSync;
};
const { worldTransactions } = engine(writerModule) as { worldTransactions(db: DatabaseSync, c: typeof world): TransactionPort };
const world = { deviceId: 'mac', instanceId: 'test-22', worldId: 'studio' };
const instance = { deviceId: world.deviceId, instanceId: world.instanceId };
const role = { ...world, roleId: 'worker' };
const round = { role, sessionId: 'session', roundId: 'round', attemptId: 'attempt', occupancyGeneration: 1 };
const worker: AuthenticatedCaller = { principal: 'role', subjectId: 'worker', sourceGeneration: 1, source: world };
const owner: AuthenticatedCaller = { principal: 'owner', subjectId: 'owner', sourceGeneration: 1, source: world };
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const control = { address: world, controlId: 'test-control', publicKey };
const repository = 'studio/app';
let head: string, base: string;
const now = Date.now;
const header = { protocolMajor: 1, target: world };
const original: OriginalToolRequest = {
  binding: { actionId: 'original', scope: 'node', worldId: world.worldId, scopeId: 'business', execution: instance, expiresAtMs: now() + 3_600_000,
    originalAction: { sourceId: 'source', commandId: 'tool-command', causeId: 'job', originalRef: 'original/tool', round,
      scope: 'node', worldId: world.worldId, scopeId: 'business', holder: instance, settingsVersion: '1' },
    mailbox: { role, conversationId: 'owner/worker', messageId: 'approval-message' }, parameterDigest: 'd'.repeat(64),
    request: { kind: 'session', connectionId: 'connection', requestId: 'tool-call' } }, coverage: [],
};
const actionId = original.binding.actionId;
let dir: string, database: string, db: DatabaseSync, writer: TransactionPort, tools: GitTools;
let env: NodeJS.ProcessEnv, session: ManagedToolSession, invocation: ToolInvocation, lookup: LookupManagedAction;
let alive: boolean;

function applied<T>(receipt: Receipt<T & Record<string, unknown>>) {
  if ('error' in receipt) throw new Error(JSON.stringify(receipt.error));
  return receipt.result;
}
function rows(domain: string) {
  return db.prepare('SELECT value_json FROM current_rows WHERE domain=?').all(domain).map(r => JSON.parse(String(r.value_json)));
}
function setRules(rules: IrreversibleRule[]) {
  const cmd = { ...header, method: 'fixture.rules', commandId: randomUUID(), params: {} };
  applied(writer.commit(cmd, owner, tx => {
    const ref = { domain: 'approvals.rules', id: 'world' };
    const version = tx.readRow(ref)!.version + 1;
    tx.apply({ rows: [{ ref, expectedVersion: version - 1, next: { version, value: { version, rules } } }] });
    return { commandId: cmd.commandId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
  }));
}
function remote(patch: Record<string, unknown>) {
  const file = join(dir, 'remote.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...patch }));
}
function calls(): string[][] {
  return readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}
const puts = () => calls().filter(args => args.includes('PUT'));
async function upstream(...args: string[]) {
  return (await run(tools.git, ['-C', join(dir, 'upstream'), ...args], { env })).stdout.trimEnd();
}

// The substitute implements the gh process boundary, including HTTP headers on nonzero
// exit. The PR and commit endpoints can become observable independently of the lost PUT.
const ghFixture = `
const fs = require('node:fs');
const dir = process.env.FIXTURE_DIR, args = process.argv.slice(2);
const pr = JSON.parse(fs.readFileSync(dir + '/remote.json', 'utf8'));
const git = (...args) => require('node:child_process').execFileSync(process.env.FIXTURE_GIT,
  ['-C', dir + '/upstream', ...args], { encoding: 'utf8' }).trimEnd();
fs.appendFileSync(dir + '/calls', JSON.stringify(args) + '\\n');
function reply(status, body) {
  const statusText = { 200: 'OK', 404: 'Not Found', 409: 'Conflict', 422: 'Unprocessable Entity' };
  fs.writeSync(1, 'HTTP/1.1 ' + status + ' ' + statusText[status] + '\\nConnection: keep-alive\\r\\n' +
    'Content-Type: application/json; charset=utf-8\\r\\nDate: Wed, 02 Dec 2026 00:00:00 GMT\\r\\n' +
    'X-Github-Request-Id: ABCD:1234\\r\\n\\r\\n' + JSON.stringify(body));
  process.exit(status === 200 ? 0 : 1);
}
if (args[0] === 'pr' && args[1] === 'view') {
  const number = args.includes('--') ? Number(args.at(-1).split('/').at(-1)) || 22 : 22;
  console.log(JSON.stringify({ url: pr.url + '/pull/' + number, number, headRefOid: pr.head, baseRefOid: pr.base,
    baseRefName: pr.branch, state: pr.merged ? 'MERGED' : 'OPEN' }));
} else if (args.join(' ') === 'repo view --json url') {
  console.log(JSON.stringify({ url: pr.url }));
} else if (args.join(' ') === 'repo view github.com/studio/app --json defaultBranchRef') {
  console.log(JSON.stringify({ defaultBranchRef: { name: pr.defaultBranch ?? 'main' } }));
} else if (args[0] === 'api' && args.includes('--include')) {
  const i = args.indexOf('--method'), method = args[i + 1], path = args[i + 2];
  if (method === 'PUT' && path === 'repos/studio/app/pulls/22/merge') {
    if (!args.includes('sha=' + (pr.dispatchHead || pr.head))) reply(409, { message: 'Head changed' });
    if (!args.includes('merge_method=squash')) reply(422, { message: 'Expected squash' });
    git('merge', '--squash', pr.head);
    git('commit', '-m', 'squash PR 22');
    const sha = git('rev-parse', 'HEAD');
    fs.writeFileSync(dir + '/remote.json', JSON.stringify({ ...pr, result: sha, merged: true, mergedAt: new Date().toISOString() }));
    if (pr.loseReply) process.exit(1);
    reply(200, { merged: true, sha });
  }
  if (method === 'GET' && path === 'repos/studio/app/pulls/22') reply(200, {
    number: 22, base: { ref: pr.branch, repo: { html_url: pr.url } }, head: { sha: pr.reportHead || pr.head },
    merged: pr.visible && pr.merged, merge_commit_sha: pr.result, merged_at: pr.mergedAt });
  if (method === 'GET' && path === 'repos/studio/app/commits/' + pr.result) reply(200, {
    sha: pr.commit || git('rev-parse', '--verify', pr.result + '^{commit}') });
  reply(404, {});
} else if (args[0] === 'api') { process.exit(0); }
else { process.exit(9); }
`;

function approve(card: ApprovalCard) {
  expect(puts()).toHaveLength(0);
  const { approvalId, actionId } = card.approval;
  const command = { ...header, expectedVersion: card.version, commandId: randomUUID(), method: 'approvals.approve' as const,
    params: { actionId, approvalId, bindingDigest: card.action.bindingDigest } };
  const challenge = applied(issueOwnerChallenge(writer, { ...header, method: 'owner.challenge', commandId: randomUUID(),
    params: challengeRequest(command, approvalId) }, owner, control, now));
  const proof = { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), privateKey).toString('base64') };
  return applied(executeApprovalOwnerChange(writer, { ...command, params: { ...command.params, proof } }, owner, control, lookup, now));
}

async function prepare(pinBase = false) {
  const observation = await observeManagedTool(tools, invocation, env, pinBase);
  lookup = (_tx, id) => alive && id === actionId ? bindManagedTool(original, observation) : undefined;
  return observation;
}

// Launch through PATH in a separate process. Its fixed bridge opens the same committed
// world DB as the explicit caller and uses the production module's normal entry.
async function wrapped(tool: keyof GitTools, args: readonly string[]) {
  const file = join(dir, "holder's bridge.mjs");
  writeFileSync(file, `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { openWorldDatabase } from ${JSON.stringify(pathToFileURL(databaseModule).href)};
    import { worldTransactions } from ${JSON.stringify(pathToFileURL(writerModule).href)};
    import { createManagedToolLedger, runManagedTool } from ${JSON.stringify(import.meta.resolve('@rawdesk/system-integrations/git/managed-tools'))};
    const { world, database, worker, original, tools, now } = JSON.parse(readFileSync(process.argv[2]));
    const db = openWorldDatabase({ world, path: database, testSkipFullfsync: true });
    const ledger = createManagedToolLedger(worldTransactions(db, world), world, worker,
      (_tx, id) => id === original.binding.actionId ? original : undefined, () => now);
    try {
      const reply = await runManagedTool({ tools, environment: process.env, ledger, waitForDecision() { throw Error('unexpected pending decision'); } },
        original.binding.actionId, { tool: process.argv[3], args: process.argv.slice(4), cwd: process.cwd() });
      writeFileSync(process.env.FIXTURE_DIR + '/reply', JSON.stringify(reply));
      process.exitCode = reply.exitCode ?? 1;
    } finally { db.close(); }
  `);
  const config = join(dir, 'bridge.json');
  writeFileSync(config, JSON.stringify({ world, database, worker, original, tools, now: now() }));
  const searchPath = await installManagedTools(join(dir, 'bin'), [process.execPath, file, config], env.PATH);
  expect(await resolveGitTools(searchPath)).toEqual(tools);
  const { stdout } = await run(tool, args, { cwd: dir, env: { ...env, PATH: searchPath } });
  return { stdout, reply: JSON.parse(readFileSync(join(dir, 'reply'), 'utf8')) as ManagedToolReply };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rawdesk-task22-'));
  const bin = join(dir, 'real');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!' + process.execPath + '\n' + ghFixture, { mode: 0o755 });
  writeFileSync(join(dir, 'calls'), '');
  env = { PATH: [bin, '/usr/bin', '/bin'].join(delimiter), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: '0', GH_CONFIG_DIR: join(dir, 'gh-config'), FIXTURE_DIR: dir,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
  tools = await resolveGitTools(env.PATH);
  env.FIXTURE_GIT = tools.git;
  const repo = join(dir, 'upstream');
  await run(tools.git, ['init', '-b', 'main', repo], { env });
  writeFileSync(join(repo, 'change'), 'base\n');
  await upstream('add', 'change');
  await upstream('commit', '-m', 'base');
  base = await upstream('rev-parse', 'HEAD');
  await upstream('switch', '-c', 'topic');
  writeFileSync(join(repo, 'change'), 'head\n');
  await upstream('commit', '-am', 'topic');
  head = await upstream('rev-parse', 'HEAD');
  await upstream('switch', 'main');
  writeFileSync(join(dir, 'remote.json'), JSON.stringify({ url: 'https://GitHub.com/Studio/App', head, base,
    branch: 'refs/heads/main', visible: true, merged: false }));
  database = join(dir, 'world.sqlite');
  db = openWorldDatabase({ world, path: database, testSkipFullfsync: true });
  writer = worldTransactions(db, world);
  alive = true;
  const fixture = { ...header, method: 'fixture', commandId: randomUUID(), params: {} };
  writer.commit(fixture, owner, tx => {
    const put = (domain: string, id: string, value: Record<string, unknown>) =>
      tx.apply({ rows: [{ ref: { domain, id }, next: { value, version: 1 } }] });
    const repoWorkspace = { ownerDeviceId: 'mac', rootId: 'repo', relativePath: '.' };
    put('organization.role', role.roleId, { scope: 'node', worldId: world.worldId, scopeId: 'business' });
    const nodeRoots = { preferredRoot: repoWorkspace, roots: [{ kind: 'folder', workspace: repoWorkspace }] };
    put('organization.node', 'business', {
      roots: nodeRoots,
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'business' }, roots: nodeRoots } },
    });
    put('occupancy.current', role.roleId, { role, sessionId: round.sessionId, occupancyGeneration: 1, attemptId: round.attemptId });
    put('occupancy.attempt', round.attemptId, { state: 'waitingOwner', binding: {
      round, execution: instance, scope: 'node', worldId: world.worldId, scopeId: 'business', settingsVersion: '1' } });
    put('approvals.rules', 'world', { version: 1, rules: [
      { ruleId: 'merge', operation: 'git.merge', repository, targetBranch: 'main' },
    ] });
    return { status: 'applied', commandId: fixture.commandId, commitSequence: tx.commitSequence, result: {} };
  });
  const ledger = createManagedToolLedger(writer, world, worker, (_tx, id) => alive && id === actionId ? original : undefined, now);
  session = { tools, environment: env, ledger, waitForDecision: async card => { approve(card); } };
  invocation = { tool: 'gh', cwd: dir, args: ['-R', 'GitHub.com/Studio/App', 'pr', 'merge', '22', '--squash'] };
});
afterEach(() => { db.close(); rmSync(dir, { force: true, recursive: true }); });

macTest.each(['before', 'after'] as const)('accepts a report %s interception through MCP and CLI and refuses the pinned merge', async timing => {
  const { withReportEntries } = await import(new URL('report-entry.mjs', import.meta.url).href);
  const target = { kind: 'pullRequestMerge', pullRequest: { repository, number: 22 }, targetBranch: 'main' };
  const params = { operation: 'git.merge', target, report: 'Agent verified both revisions.', options: ['Explain the test'] };
  const source: OriginalToolRequest = timing === 'before' ? original : { ...original,
    binding: { ...original.binding, request: { kind: 'vendor', vendorRequestId: 'callback', toolCallId: 'tool',
      target: { round, vendorSessionId: 'vendor', vendorConnectionGeneration: 1 } } } };
  session.ledger = createManagedToolLedger(writer, world, worker, () => source);
  const observe = async (_id: string, pin: boolean) => {
    const observed = await observeManagedTool(tools, invocation, env, pin);
    lookup = () => bindManagedTool(source, observed);
    return lookup;
  };
  type Entry = (params: Record<string, unknown>, asOwner?: boolean) => Promise<Receipt>;
  await withReportEntries({ dir, world, role, round, owner, db, writer, observe }, async (mcp: Entry, cli: Entry) => {
    const other = { ...target, pullRequest: { repository, number: 99 } };
    expect(applied(await mcp({ ...params, target: other, report: 'Only for #99' }))).toHaveProperty('reportId');
    if (timing === 'before') {
      expect(applied(await mcp({ ...params, target: { ...target, baseSha: base }, parameters: { baseSha: base } })))
        .toHaveProperty('attemptId', round.attemptId);
      expect(rows('approvals.action')).toHaveLength(0);
    }
    session.waitForDecision = async initial => {
      expect(initial.approval.state).toBe('pending');
      expect(initial.report).toBe(timing === 'before' ? params.report : '');
      expect(initial.action.binding.target.baseSha).toBe(timing === 'before' ? base : undefined);
      if (timing === 'after') {
        expect(applied(await mcp({ ...params, target: { ...target, pullRequest: { repository: 'Studio/App', number: 22 }, baseSha: base } }))).toMatchObject({ approvalId: initial.approval.approvalId });
        expect(rows('conversations.message').at(-1).sender.kind).toBe('role');
      }
      expect(applied(await cli({ ...params, report: 'Agent CLI supplement' }))).toMatchObject({ actionId });
      const { operation, target: pinned, parameters } = await observeManagedTool(tools, invocation, env, true);
      expect(applied(await cli({ actionId, operation, target: pinned, parameters, report: 'Owner CLI supplement',
        options: ['Read the full diff'] }, true))).toMatchObject({ actionId });
      expect(rows('conversations.message').at(-1)).toMatchObject({ sender: { kind: 'owner' }, body: 'Owner CLI supplement' });
      expect(rows('owner-inbox.item')[0].body).toContain('studio/app PR #22 → main');
      await observe(actionId, true);
      writer.commit({ ...header, commandId: randomUUID(), method: 'fixture.preview', params: {} }, owner, tx => {
        const card = readApprovalCard(tx, { actionId }, owner, lookup);
        expect(card.version).toBeGreaterThan(initial.version);
        expect(card).toMatchObject({ approval: { state: 'pending' }, options: ['Read the full diff'], action: { binding: { target: { baseSha: base } } } });
        initial = card;
        return { commandId: 'preview', status: 'applied', commitSequence: tx.commitSequence, result: {} };
      });
      expect(rows('approvals.decision')).toHaveLength(0);
      approve(initial);
    };
    expect(await runManagedTool(session, actionId, invocation)).toMatchObject({ kind: 'result',
      result: { state: 'notApplied', reason: expect.stringContaining('原子') } });
    expect(puts()).toHaveLength(0);
    expect(rows('approvals.approval')).toHaveLength(1);
    expect(rows('approvals.consumption')).toHaveLength(0);
    expect(rows('approvals.decision')).toHaveLength(1);
  });
});

macTest.each(['headSha', 'baseSha'] as const)('retains the registered report and refuses a moved %s on the same PR', async field => {
  const { withReportEntries } = await import(new URL('report-entry.mjs', import.meta.url).href);
  const stale = 'f'.repeat(40);
  const target = { kind: 'pullRequestMerge', pullRequest: { repository: 'GitHub.com/Studio/App', number: 22 }, targetBranch: 'main', [field]: stale };
  await withReportEntries({ dir, world, role, round, owner, db, writer }, async (mcp: (p: object) => Promise<Receipt>) => {
    const draft = { operation: 'git.merge', target, parameters: { [field]: stale }, report: '只合并汇报中的版本', options: ['核对版本'] };
    expect(await mcp({ ...draft, target: { ...target, pullRequest: { repository: 'bad/owner/repo', number: 22 } } }))
      .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.target.pullRequest.repository' } });
    expect(applied(await mcp(draft))).toHaveProperty('reportId');
    const observed = await prepare(field === 'baseSha');
    const gate = await session.ledger.admit(actionId, observed);
    expect(gate).toMatchObject({ kind: 'card', card: { report: draft.report, options: draft.options, approval: { state: 'targetChanged' },
      action: { binding: { target: { [field]: stale, pullRequest: { repository, number: 22 } } } } } });
    if (gate.kind !== 'card') throw Error('Missing changed card');
    const inbox = rows('owner-inbox.item').find(row => row.itemId === gate.card.approval.itemId);
    expect(inbox.body).toContain(draft.report);
    expect(inbox.body).toContain(gate.card.reason);
    expect(gate.card.reason).toContain(stale);
    expect(gate.card.reason).toContain(field === 'headSha' ? head : base);
    expect(() => approve(gate.card)).toThrow();
    expect(rows('conversations.message').at(-1).body).toBe(draft.report);
    expect(rows('approvals.consumption')).toHaveLength(0);
    expect(puts()).toHaveLength(0);
  });
});

macTest('returns the claim conflict through MCP and CLI, and bounds both MCP round queries by default', async () => {
  const { proveReadEntries } = await import(new URL('report-entry.mjs', import.meta.url).href);
  await proveReadEntries({ dir, world, role, round, owner, db, writer });
});

macTest('keeps the PreToolUse callback bound across MCP base supplementation', async () => {
  const { proveVendorReport } = await import(new URL('vendor-report.mjs', import.meta.url).href);
  await proveVendorReport({ db, dir, writer, world, role, owner, worker, round, original, tools, invocation, env, base,
    approve: (card: Parameters<typeof approve>[0], current: LookupManagedAction) => { lookup = current; approve(card); } });
  expect(rows('approvals.decision')).toHaveLength(1);
  expect(rows('approvals.consumption')).toHaveLength(0);
  expect(puts()).toHaveLength(0);
});

macTest('the explicit request and PATH wrapper use one signed decision, a head-conditional PUT and its actual result', async () => {
  const observation = await prepare();
  const { operation, target, parameters } = observation;
  expect(target).toEqual({ kind: 'pullRequestMerge', pullRequest: { repository, number: 22 },
    targetBranch: 'main', headSha: head, strategy: 'squash' });
  const explicit = applied(execute(writer, { ...header, method: 'approvals.request', commandId: 'explicit',
    params: { actionId, operation, target, parameters } }, worker, requestApprovalHandler(lookup, now)));
  const pending = await session.ledger.admit(actionId, observation);
  if (pending.kind !== 'card') throw Error('Expected the pending original');
  expect(pending.card.approval).toEqual(explicit);
  expect(pending.card.action.binding.expiresAtMs).toBe(original.binding.expiresAtMs);
  const decision = approve(pending.card);
  const { reply } = await wrapped('gh', invocation.args);
  const resultCommit = await upstream('rev-parse', 'main');
  expect(resultCommit).not.toBe(head);
  expect(await upstream('show', resultCommit + ':change')).toBe('head');
  expect(reply).toMatchObject({ kind: 'result', exitCode: 0, result: { actionId, state: 'confirmed', resultCommit,
    evidenceRef: 'https://github.com/studio/app/commit/' + resultCommit } });
  const [consumption] = rows('approvals.consumption');
  expect(consumption).toMatchObject({ actionId, decisionId: decision.decisionId, dispatchState: 'possiblySent' });
  expect(rows('approvals.result')).toEqual([expect.objectContaining({ consumptionId: consumption.consumptionId, resultCommit })]);
  expect((await wrapped('gh', invocation.args)).reply).toEqual(reply);
  const register = { ...header, method: 'fixture.update', commandId: randomUUID(), params: {} };
  applied(writer.commit(register, owner, tx => {
    const registered = registerMergedUpdate(tx, actionId, 'update-22', 'studio/app')!;
    tx.apply(registered.changes);
    return { commandId: register.commandId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
  }));
  expect(rows('runtime.updateTicket')).toEqual([expect.objectContaining({ target, mergeReceipt: reply.kind === 'result' && reply.result })]);
  expect(puts()).toEqual([['api', '--hostname', 'github.com', '--include', '--method', 'PUT', 'repos/studio/app/pulls/22/merge',
    '--raw-field', 'sha=' + head, '--raw-field', 'merge_method=squash']]);
  expect(rows('approvals.consumption')).toHaveLength(1);
});

macTest('confirms a managed merge into a non-default branch without registering a self-update', async () => {
  const remote = join(dir, 'remote.json');
  await upstream('branch', 'release');
  writeFileSync(remote, JSON.stringify({ ...JSON.parse(readFileSync(remote, 'utf8')), defaultBranch: 'release' }));
  await prepare();
  expect(await runManagedTool(session, actionId, invocation)).toMatchObject({ kind: 'result', result: { state: 'confirmed' } });
  expect(rows('approvals.mergeBranch')).toEqual([{ defaultBranch: 'release' }]);
  const command = { ...header, method: 'fixture.update', commandId: randomUUID(), params: {} };
  applied(writer.commit(command, owner, tx => {
    expect(registerMergedUpdate(tx, actionId, 'other-branch', repository)).toBeUndefined();
    return { commandId: command.commandId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
  }));
  expect(rows('runtime.updateTicket')).toHaveLength(0);
});

macTest('records the atomic head/base refusal on the original card before consumption or PUT', async () => {
  await prepare(true);
  const reply = await runManagedTool(session, actionId, invocation, true);
  expect(reply).toMatchObject({ kind: 'result', result: { actionId, state: 'notApplied', reason: expect.stringContaining('原子') } });
  expect(rows('approvals.action')[0].binding.target).toMatchObject({ headSha: head, baseSha: base });
  expect(rows('approvals.decision')).toHaveLength(1);
  expect(rows('approvals.consumption')).toHaveLength(0);
  expect(await recoverManagedTool(actionId, session, dir)).toEqual(reply);
  expect(puts()).toHaveLength(0);
  expect(await upstream('rev-parse', 'main')).toBe(base);
});

macTest('reconciles a lost PUT only from the original merged PR and its exact remote result commit', async () => {
  remote({ loseReply: true, visible: false });
  await prepare();
  const reply = await runManagedTool(session, actionId, invocation);
  expect(reply).toMatchObject({ kind: 'result', result: { state: 'unknown' } });
  const resultCommit = await upstream('rev-parse', 'main');
  expect(resultCommit).not.toBe(head);
  await upstream('commit', '--allow-empty', '-m', 'later change on main');
  expect(await upstream('rev-parse', 'main')).not.toBe(resultCommit);
  alive = false;
  remote({ visible: true, reportHead: base });
  expect(await recoverManagedTool(actionId, session, dir)).toMatchObject({ result: { state: 'unknown' } });
  remote({ reportHead: head, commit: base });
  expect(await recoverManagedTool(actionId, session, dir)).toMatchObject({ result: { state: 'unknown' } });
  remote({ commit: null });
  const confirmed = await recoverManagedTool(actionId, session, dir);
  expect(confirmed).toMatchObject({ kind: 'result', result: { actionId, state: 'confirmed', resultCommit } });
  expect(await recoverManagedTool(actionId, session, dir)).toEqual(confirmed);
  expect(calls().filter(args => args.includes('GET')).at(-1)).toContain('repos/studio/app/commits/' + resultCommit);
  expect(puts()).toHaveLength(1);
  expect(rows('approvals.consumption')).toHaveLength(1);
});

macTest('uses the same merge operation for a REST CLI request and preserves the remote head-conflict receipt', async () => {
  const pr = await prepare();
  invocation = { tool: 'gh', cwd: dir, args: ['api', '-XPUT', '--hostname=github.com',
    'repos/Studio/App/pulls/22/merge', '-f', 'merge_method=squash'] };
  expect(await prepare()).toEqual(pr);
  remote({ dispatchHead: base });
  const reply = await runManagedTool(session, actionId, invocation);
  expect(reply).toMatchObject({ result: { state: 'notApplied', reason: 'GitHub HTTP 409 Head changed',
    evidenceRef: 'https://github.com/studio/app/pull/22' } });
  expect(await recoverManagedTool(actionId, session, dir)).toEqual(reply);
  expect(puts()).toHaveLength(1);
});

macTest('re-resolves a changed PR head after the owner decides and before consumption', async () => {
  await prepare();
  session.waitForDecision = async card => { approve(card); remote({ head: base }); };
  const reply = await runManagedTool(session, actionId, invocation);
  expect(reply).toMatchObject({ kind: 'card', card: { approval: { state: 'targetChanged' } } });
  expect(rows('approvals.consumption')).toHaveLength(0);
  expect(puts()).toHaveLength(0);
});

macTest('runs ordinary Git through PATH and matches a local merge in the repository selected by -C', async () => {
  const repo = join(dir, 'selected checkout');
  const git = (...args: string[]) => run(tools.git, ['-C', repo, ...args], { env });
  await run(tools.git, ['init', '-b', 'main', repo], { env });
  await git('remote', 'add', 'origin', 'git@GitHub.com:Studio/App.git');
  await git('commit', '--allow-empty', '-m', 'base');
  await git('switch', '-c', 'topic');
  await git('commit', '--allow-empty', '-m', 'topic');
  const { stdout: tip } = await git('rev-parse', 'HEAD');
  await git('switch', 'main');
  const read = await wrapped('git', ['-C', repo, 'branch', '--show-current']);
  expect(read.stdout).toBe('main\n');
  expect(read.reply).toEqual({ kind: 'native', exitCode: 0 });
  invocation = { tool: 'git', cwd: dir, args: ['-C', repo, 'merge', '--ff-only', 'topic'] };
  const observation = await prepare();
  expect(observation).toMatchObject({ operation: 'git.merge', target: { kind: 'object' },
    parameters: { repository, targetBranch: 'main', revisions: [tip.trim()] } });
  const pending = await session.ledger.admit(actionId, observation);
  if (pending.kind !== 'card') throw Error('Expected local merge approval');
  approve(pending.card);
  const merged = (await wrapped('git', invocation.args)).reply;
  expect(merged).toMatchObject({ kind: 'result', result: { state: 'confirmed' } });
  expect((await git('rev-parse', 'HEAD')).stdout).toBe(tip);
  expect((await wrapped('git', invocation.args)).reply).toEqual(merged);
  expect(rows('approvals.consumption')).toHaveLength(1);
  expect(puts()).toHaveLength(0);
});

macTest('refuses another PR or another invocation on the same action ID and preserves the original receipt', async () => {
  await prepare();
  const first = await runManagedTool(session, actionId, invocation);
  expect(first).toMatchObject({ kind: 'result', exitCode: 0, result: { state: 'confirmed' } });
  const conflict = { kind: 'result', exitCode: 1, result: { actionId, state: 'notApplied', reason: '这个原调用已用于另一项受管操作。' } };
  for (const args of [['pr', 'merge', '23', '--squash'], ['pr', 'merge', '22', '--merge'],
    ['pr', 'merge', '22', '--squash', '--subject', 'different message']]) {
    expect(await runManagedTool(session, actionId, { ...invocation, args })).toEqual(conflict);
  }
  expect(calls()).toContainEqual(expect.arrayContaining(['view', '--', '23']));
  remote({ head: base });
  expect(await runManagedTool(session, actionId, invocation)).toEqual(conflict);
  expect(await recoverManagedTool(actionId, session, dir)).toEqual(first);
  expect(rows('approvals.result')).toEqual([first.kind === 'result' && first.result]);
  expect(rows('approvals.consumption')).toHaveLength(1);
  expect(puts()).toHaveLength(1);
});

macTest('keeps a pending approval usable when a second command on the same action asks for a different PR', async () => {
  const originalPR = await prepare();
  const pending = await session.ledger.admit(actionId, originalPR);
  expect(pending.kind).toBe('card');
  const other = { ...invocation, args: ['pr', 'merge', '23', '--squash'] };
  expect(await runManagedTool(session, actionId, other)).toMatchObject({ exitCode: 1, result: { state: 'notApplied' } });
  expect(rows('approvals.approval')[0].state).toBe('pending');
  expect(await runManagedTool(session, actionId, invocation)).toMatchObject({ result: { state: 'confirmed' } });
  expect(puts()).toHaveLength(1);
});

macTest('uses github.com slugs on gh fallback and refuses an unverifiable PR host before sending', async () => {
  const fallback = { ...invocation, args: ['-R', 'GitHub.COM/Studio/App.git', 'issue', 'list'] };
  expect(await observeManagedTool(tools, fallback, env)).toMatchObject({ operation: 'gh.issue.list', parameters: { repository } });
  const template = { ...invocation, args: ['api', '-XPUT', 'repos/{owner}/{repo}/pulls/22/merge', '-f', 'merge_method=squash'] };
  expect(await observeManagedTool(tools, template, env)).toMatchObject({ target: { pullRequest: { repository, number: 22 } } });
  for (const [args, environment] of [
    [['api', '--hostname=enterprise.invalid', '-XPUT', 'repos/studio/app/pulls/22/merge'], env],
    [['pr', 'merge', '22', '--squash'], { ...env, GH_HOST: 'enterprise.invalid' }],
    [['pr', 'merge', '22', '--squash'], { ...env, GH_REPO: 'enterprise.invalid/Studio/App' }],
    [['pr', 'merge', '-R', 'enterprise.invalid/Studio/App', '22', '--squash'], env],
    [['pr', 'merge', 'https://enterprise.invalid/Studio/App/pull/22', '--squash'], env],
  ] as const) {
    await expect(observeManagedTool(tools, { ...invocation, args }, environment)).rejects.toThrow();
  }
  remote({ url: 'https://enterprise.invalid/Studio/App' });
  await expect(observeManagedTool(tools, template, env)).rejects.toThrow();
  expect(calls().at(-1)).toEqual(['repo', 'view', '--json', 'url']);
  await expect(runManagedTool(session, actionId, invocation)).rejects.toThrow();
  expect(puts()).toHaveLength(0);
  expect(rows('approvals.action')).toHaveLength(0);
});

macTest.each([
  ['--input', ['repos/studio/app/pulls/22/merge', '--input', 'missing.json']],
  ['query', ['repos/studio/app/pulls/22/merge?other=1']],
  ['indirect head', ['repos/studio/app/pulls/22/merge', '-F', 'sha=@missing']],
  ['indirect strategy', ['repos/studio/app/pulls/22/merge', '-F', 'merge_method=@missing']],
] as const)('passes the exact native REST argv when unlisted and records a listed refusal before consumption (%s)', async (_name, operands) => {
  invocation = { ...invocation, args: ['api', '-XPUT', ...operands] };
  setRules([]);
  expect(await runManagedTool(session, actionId, invocation)).toEqual({ kind: 'native', exitCode: 0 });
  expect(calls().at(-1)).toEqual(invocation.args);
  expect(rows('approvals.action')).toHaveLength(0);
  setRules([{ ruleId: 'protected', operation: 'git.merge', repository, targetBranch: 'main' }]);
  await prepare();
  expect(await runManagedTool(session, actionId, invocation)).toMatchObject({ exitCode: 1,
    result: { state: 'notApplied', reason: expect.stringContaining('附加选项') } });
  expect(rows('approvals.decision')).toHaveLength(1);
  expect(rows('approvals.consumption')).toHaveLength(0);
  expect(calls().filter(args => JSON.stringify(args) === JSON.stringify(invocation.args))).toHaveLength(1);
  expect(puts()).toHaveLength(0);
});

macTest.each([
  [['origin', 'topic', 'main'], ['main', 'topic']],
  [['-o', 'ci.skip', 'origin', 'topic:refs/heads/alpha', '+main:refs/heads/main'], ['alpha', 'main']],
  [['--push-option', 'ci.skip', '--receive-pack', 'git-receive-pack', 'origin', 'main'], ['main']],
  [['-oci.skip', '--exec=git-receive-pack', '--recurse-submodules', 'no', 'origin', 'topic', 'main'], ['main', 'topic']],
  [['--push-option=ci.skip', '--repo=origin', '--all'], ['main', 'topic']],
  [['--all', 'origin'], ['main', 'topic']],
  [['origin', 'refs/heads/*:refs/heads/*'], ['main', 'topic']],
  [['origin', 'refs/heads/*:refs/heads/*', '^refs/heads/topic'], ['main']],
  [['--delete', 'origin', 'refs/heads/main', 'refs/tags/old'], ['main']],
])('binds all push destinations and opens one approval if any matches (%j)', async (args, branches) => {
  await upstream('remote', 'add', 'origin', 'git@GitHub.com:Studio/App.git');
  await upstream('switch', 'topic');
  setRules([{ ruleId: 'main', operation: 'git.push', repository, targetBranch: 'main' }]);
  invocation = { tool: 'git', cwd: join(dir, 'upstream'), args: ['push', ...args] };
  const observed = await prepare();
  expect(observed.parameters).toMatchObject({ repository, targetBranches: branches, args: invocation.args });
  const gate = await session.ledger.admit(actionId, observed);
  if (gate.kind !== 'card') throw Error('Expected a push approval');
  expect(gate.card.action.binding.target.objectId).toBe(JSON.stringify([repository, branches]));
  expect(gate.card.approval.state).toBe('pending');
  expect(gate.card.action.coverage).toContainEqual(expect.objectContaining({ outcome: 'unconfirmed', scope: expect.stringContaining('--mirror') }));
  expect(gate.card.action.binding.target).toEqual(observed.target);
  expect(observed.target.kind === 'object' && JSON.parse(observed.target.objectId)[1]).toEqual(branches);
  const { operation, target, parameters } = observed;
  const explicit = applied(execute(writer, { ...header, method: 'approvals.request', commandId: 'explicit-push',
    params: { actionId, operation, target, parameters } }, worker, requestApprovalHandler(lookup, now)));
  expect(explicit).toEqual(gate.card.approval);
  expect(rows('approvals.action')).toHaveLength(1);
  expect(rows('owner-inbox.item')).toHaveLength(1);
  expect(rows('approvals.consumption')).toHaveLength(0);
});

macTest('attaches a mixed-case git.push report from MCP to the observed repository and rejects malformed IDs', async () => {
  const { withReportEntries } = await import(new URL('report-entry.mjs', import.meta.url).href);
  await upstream('remote', 'add', 'origin', 'git@github.com:Studio/App.git');
  setRules([{ ruleId: 'main', operation: 'git.push', repository, targetBranch: 'main' }]);
  invocation = { tool: 'git', cwd: join(dir, 'upstream'), args: ['push', 'origin', 'main'] };
  await withReportEntries({ dir, world, role, round, owner, db, writer }, async (mcp: (p: object) => Promise<Receipt>) => {
    const report = (objectId: string, rawRepository = 'GitHub.com/Studio/App') => mcp({ operation: 'git.push',
      target: { kind: 'object', objectId }, parameters: { repository: rawRepository }, report: '推送 main，等待老板确认。' });
    for (const id of ['not JSON', 'null', '{}', '["bad/owner/repo",["main"]]', '["Studio/App","main"]',
      '["Studio/App",[9]]', '["Studio/App",["topic","main"]]']) {
      expect(await report(id)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.target.objectId' } });
    }
    const id = JSON.stringify(['Studio/App', ['main']]);
    expect(await report(id, 'other/repo')).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.parameters.repository' } });
    expect(rows('approvals.roundReport')).toHaveLength(0);
    expect(applied(await report(id))).toHaveProperty('reportId');
    const gate = await session.ledger.admit(actionId, await prepare());
    expect(gate).toMatchObject({ kind: 'card', card: { report: '推送 main，等待老板确认。', approval: { state: 'pending' },
      action: { binding: { target: { objectId: JSON.stringify([repository, ['main']]) } } } } });
  });
});

macTest('uses one decision and consumption for a real local push of multiple branches', async () => {
  const bare = join(dir, 'remote.git');
  await run(tools.git, ['init', '--bare', bare], { env });
  await upstream('remote', 'add', 'origin', bare);
  setRules([{ ruleId: 'main', operation: 'git.push', repository: bare, targetBranch: 'main' }]);
  invocation = { tool: 'git', cwd: join(dir, 'upstream'), args: ['push', 'origin', 'topic', 'main'] };
  const { withReportEntries } = await import(new URL('report-entry.mjs', import.meta.url).href);
  await withReportEntries({ dir, world, role, round, owner, db, writer }, async (mcp: (p: object) => Promise<Receipt>) => {
    expect(applied(await mcp({ operation: 'git.push', target: { kind: 'object', objectId: JSON.stringify([bare, ['main', 'topic']]) },
      report: 'Push to the local remote.' }))).toHaveProperty('reportId');
  });
  await prepare();
  const pushed = await runManagedTool(session, actionId, invocation);
  expect(rows('approvals.approval')[0].report).toBe('Push to the local remote.');
  expect(pushed).toMatchObject({ kind: 'result', exitCode: 0, result: { state: 'confirmed' } });
  expect(await runManagedTool(session, actionId, invocation)).toEqual(pushed);
  const different = { ...invocation, args: ['push', '--force', 'origin', 'topic', 'main'] };
  expect(await runManagedTool(session, actionId, different)).toMatchObject({ exitCode: 1, result: { state: 'notApplied' } });
  expect((await run(tools.git, ['--git-dir', bare, 'show-ref', '--heads'], { env })).stdout.trim().split('\n'))
    .toEqual([base + ' refs/heads/main', head + ' refs/heads/topic']);
  expect(rows('approvals.action')).toHaveLength(1);
  expect(rows('approvals.consumption')).toHaveLength(1);
});

macTest('uses a configured destination for both a named source and a push with no refspec', async () => {
  await upstream('remote', 'add', 'origin', 'git@github.com:Studio/App.git');
  await upstream('config', 'remote.origin.push', 'refs/heads/topic:refs/heads/main');
  setRules([{ ruleId: 'main', operation: 'git.push', repository, targetBranch: 'main' }]);
  invocation = { tool: 'git', cwd: join(dir, 'upstream'), args: ['push', 'origin', 'topic'] };
  const named = await prepare();
  expect(named.parameters.targetBranches).toEqual(['main']);
  expect((await session.ledger.admit(actionId, named)).kind).toBe('card');
  const omitted = await observeManagedTool(tools, { ...invocation, args: ['push', 'origin'] }, env);
  expect(omitted.parameters.targetBranches).toEqual(['main']);
});

macTest('invalidates a signed --all push when the local branch set changes while waiting', async () => {
  const bare = join(dir, 'all.git');
  await run(tools.git, ['init', '--bare', bare], { env });
  await upstream('remote', 'add', 'origin', bare);
  setRules([{ ruleId: 'main', operation: 'git.push', repository: bare, targetBranch: 'main' }]);
  invocation = { tool: 'git', cwd: join(dir, 'upstream'), args: ['push', '--all', 'origin'] };
  await prepare();
  session.waitForDecision = async card => { approve(card); await upstream('branch', 'new-during-wait'); };
  expect(await runManagedTool(session, actionId, invocation)).toMatchObject({ kind: 'card', card: { approval: { state: 'targetChanged' } } });
  expect(rows('approvals.consumption')).toHaveLength(0);
  expect((await run(tools.git, ['--git-dir', bare, 'for-each-ref'], { env })).stdout).toBe('');
});

macTest('passes mirror under a branch rule, and includes its unknown coverage on an operation-wide card', async () => {
  const bare = join(dir, 'mirror.git');
  await run(tools.git, ['init', '--bare', bare], { env });
  await upstream('remote', 'add', 'origin', bare);
  invocation = { tool: 'git', cwd: join(dir, 'upstream'), args: ['push', '--mirror', 'origin'] };
  setRules([{ ruleId: 'main', operation: 'git.push', repository: bare, targetBranch: 'main' }]);
  const observed = await prepare();
  expect(observed.parameters.targetBranches).toEqual([]);
  expect(await runManagedTool(session, actionId, invocation)).toEqual({ kind: 'native', exitCode: 0 });
  expect(rows('approvals.action')).toHaveLength(0);
  setRules([{ ruleId: 'all-pushes', operation: 'git.push', repository: bare }]);
  const gate = await session.ledger.admit(actionId, observed);
  if (gate.kind !== 'card') throw Error('Expected repository-wide approval');
  expect(gate.card.action.coverage).toContainEqual(expect.objectContaining({ outcome: 'unconfirmed', scope: expect.stringContaining('--mirror') }));
});

macTest('preserves native PATH lookup in a real Git hook while removing all marked wrapper directories', async () => {
  const first = join(dir, 'preferred');
  const stale = join(dir, 'old-wrappers');
  mkdirSync(first);
  await installManagedTools(stale, ['/bin/false']);
  for (const [bin, result] of [[first, 'preferred'], [dirname(tools.gh), 'tool-dir'], [stale, 'old-wrapper']] as const) {
    writeFileSync(join(bin, 'fixture-helper'), '#!/bin/sh\necho ' + result + '\n', { mode: 0o755 });
  }
  const cleanPath = [first, '', first, env.PATH].join(delimiter);
  const repo = join(dir, 'upstream');
  const hooks = join(dir, 'hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nfixture-helper > "$FIXTURE_DIR/selected"\nprintf "%s" "$PATH" > "$FIXTURE_DIR/hook-path"\n', { mode: 0o755 });
  await upstream('config', 'core.hooksPath', hooks);
  await run(tools.git, ['-C', repo, 'commit', '--allow-empty', '-m', 'native control'], { env: { ...env, PATH: cleanPath } });
  const nativePath = readFileSync(join(dir, 'hook-path'), 'utf8');
  env.PATH = [stale, cleanPath].join(delimiter);
  const { reply } = await wrapped('git', ['-C', repo, 'commit', '--allow-empty', '-m', 'unlisted commit']);
  expect(reply).toEqual({ kind: 'native', exitCode: 0 });
  expect(readFileSync(join(dir, 'selected'), 'utf8')).toBe('preferred\n');
  const path = readFileSync(join(dir, 'hook-path'), 'utf8');
  expect(path).toBe(nativePath);
  expect(path.split(delimiter)).not.toContain(stale);
  expect(path.split(delimiter)).not.toContain(join(dir, 'bin'));
});
