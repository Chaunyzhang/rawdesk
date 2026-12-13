import { put } from '../../src/execution/wake.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkSessionWrite, registerSessionToken, revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import type { RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import type { DelegateResult, SessionToken } from '@rawdesk/contracts/work';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { accountStatusRef } from '@rawdesk/occupancy/account-status';
import { organizationRef } from '@rawdesk/organization/relations';
import { checkRoleReadiness } from '../../src/execution/role-readiness.js';
import { assignmentSettings } from '../../src/execution/round-config.js';
import { workCommands } from '../../src/execution/work-commands.js';
import { callCli, createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { groups } from '../../src/runtime/readers.js';
import { business, ceo, editor, fixture, host, office, shop, studio, world } from '../support/world.js';

const validateDelegateResult = workValidator('#/definitions/DelegateResult');
const FIXED_NOW_MS = new Date(2026, 11, 8, 12, 0, 0).getTime();

// The editor of business a has a Claude account; a worker it creates inherits it (F-08).
function studioWorld(options?: { nowMs?: number }) {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), 'delegate-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const workerBase = { ...world, roleId: 'worker-base' };
  const template = (key: string, suffix = 'org-1') =>
    ({ ...world, roleId: `${suffix}-${key}` });
  let accountRef = '';
  f.write(tx => {
    f.configure(tx, workerBase, business('a'), '干活', 1);
    const editorRow = tx.readRow(organizationRef({ kind: 'role', id: editor.roleId }))!;
    const editorOrg = editorRow.value.organization as { settings: Record<string, unknown> };
    tx.apply({
      rows: [{
        ref: organizationRef({ kind: 'role', id: editor.roleId }),
        expectedVersion: editorRow.version,
        next: {
          version: editorRow.version + 1,
          value: { ...editorRow.value, organization: { ...editorOrg, settings: { ...editorOrg.settings, defaultHelperRoleId: workerBase.roleId } } },
        },
      }],
    });
    const registered = registerAccount(tx, { driverId: 'claude', configRef: 'profile', authMode: 'subscription', execution: host });
    accountRef = registered.result.accountRef;
    tx.apply(registered.changes);
    tx.apply(accountBindingChange({ role: editor, scope: business('a'), version: 1, occupancyGeneration: 1,
      selection: { accountRef, driverId: 'claude', model: 'chosen' } }));
  });
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { profile: { driverId: 'claude', executable: 'fixture',
    configDir: root, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [], driverVersion: 'v1', model: 'chosen' } } }));
  const handlers = assignmentHandlers({
    settingsFor: assignmentSettings({ instance: host, endpoint: { instanceRoot: root } } as never, world),
    sessions: { revoke: () => ({ rows: [] }) } as never,
    artifacts: {} as never,
    roleReadiness: (tx, targetRole, scope) =>
      checkRoleReadiness(tx, targetRole, scope, { instance: host, instanceRoot: root, nowMs: options?.nowMs ?? FIXED_NOW_MS }),
  });
  const delegate = (from: RoleAddress, params: Record<string, unknown>, commandId = 'delegate') =>
    execute(f.writer, { protocolMajor: 1, commandId, method: 'assignments.delegate', target: from, params },
      { source: host, subjectId: from.roleId, principal: 'role', sourceGeneration: 1 }, handlers['assignments.delegate']);
  const closeWorker = (worker: RoleAddress, commandId = 'close-worker') =>
    execute(f.writer, { protocolMajor: 1, commandId, method: 'occupancy.close', target: worker, expectedVersion: 1,
      params: { occupancyGeneration: 1 } },
      { source: host, subjectId: editor.roleId, principal: 'role', sourceGeneration: 1 }, handlers['occupancy.close']);
  const rows = (domain: string) => (f.db.prepare('SELECT id, value_json FROM current_rows WHERE domain = ?').all(domain) as
    { id: string; value_json: string }[]).map(row => ({ id: row.id, value: JSON.parse(row.value_json) }));
  return { f, handlers, delegate, closeWorker, rows, template, workerBase, accountRef };
}

function checkedStudio() {
  const { f, handlers, rows } = studioWorld();
  const session = { role: editor, execution: host, sessionId: 'editor', occupancyGeneration: 1, ...business('a'),
    tree: { treeId: 'editor', launchId: 'launch', treeGeneration: 1 }, tokenDigest: 'digest', revoked: false } as SessionToken;
  f.write(tx => tx.apply(registerSessionToken(session, session.tokenDigest)));
  const checkWorkspace = vi.fn(async (_workspace: typeof studio) => {
    expect(f.db.isTransaction).toBe(false);
    return { ok: false };
  });
  const postMessage = vi.fn();
  const work = workCommands({ options: { instance: host } as never, world, db: f.db,
    writer: worldTransactions(f.db, world, checkSessionWrite), commit: () => { throw Error('Unexpected commit'); },
    checkWorkspace, mutations: new Map(Object.entries(handlers)), liveControls: new Map(), artifactStore: {} as never,
    committed: { postMessage } as never, schedule() {}, decisionsChanged() {} });
  const tools = createSessionTools(groups, work.handlers);
  const cli = (command: WireCommandEnvelope) => callCli(tools, { authenticate: () => session }, 'secret', host, host, command);
  const workspace = { ...studio, relativePath: '验收工作区-ae413c8' };
  const dispatch = { protocolMajor: 1, method: 'assignments.dispatch', commandId: 'dispatch', target: editor,
    params: { workspace, offeredTo: ceo, messageId: 'task-brief', body: '验收' } };
  const delegate = { ...dispatch, method: 'assignments.delegate', commandId: 'delegate',
    params: { workspace, task: '验收', prompt: '检查工作区' } };
  return { f, rows, checkWorkspace, cli, tools, session, workspace, dispatch, delegate, postMessage };
}

it('rejects invalid explicit directories over MCP and CLI before creating a worker, message or assignment', async () => {
  const { rows, cli, tools, session, delegate, dispatch, workspace, checkWorkspace, postMessage } = checkedStudio();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'assignments_delegate', arguments: { params: delegate.params } } });
  const http = 'POST /secret HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
  const response = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'delegate' }, () => session);
  const result = JSON.parse(Buffer.from(response, 'base64').toString().split('\r\n\r\n')[1]!).result;
  const invalid = { status: 'failed', error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'params.workspace.relativePath' },
    hint: expect.stringContaining('未派单') };
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content[0].text)).toMatchObject(invalid);
  expect(await cli(dispatch)).toMatchObject(invalid);
  expect(checkWorkspace.mock.calls).toEqual([[workspace], [workspace]]);
  expect(postMessage).not.toHaveBeenCalled();
  for (const domain of ['organization.worker', 'assignments.assignment', 'assignments.claim', 'conversations.message', 'wakeups.mail'])
    expect(rows(domain)).toEqual([]);
  // A failed probe did not consume the command ID. The same request can now succeed.
  checkWorkspace.mockResolvedValueOnce({ ok: true });
  const sent = await cli(dispatch);
  expect(sent).toMatchObject({ status: 'applied', result: { assignment: { workspace } } });
  expect(await cli(dispatch)).toEqual(sent);
  expect(checkWorkspace).toHaveBeenCalledTimes(3);
  expect(rows('assignments.assignment')).toHaveLength(1);
});

it('reports a post-dispatch start failure on replay without recreating the mail or exposing diagnostics', async () => {
  const { f, cli, dispatch, rows, checkWorkspace } = checkedStudio();
  checkWorkspace.mockResolvedValueOnce({ ok: true });
  const sent = await cli(dispatch);
  const [queued] = rows('conversations.roundDelivery');
  const ref = { domain: 'conversations.roundDelivery', id: queued!.id };
  const issue = { reasonCode: 'workspaceUnavailable', reason: '目录不可用', retryAtMs: 1000 };
  f.write(tx => put(tx, ref, { ...queued!.value, ...issue }));
  const replay = await cli(dispatch);
  expect(replay).toMatchObject({ status: 'applied', result: issue });
  expect(replay).not.toHaveProperty('result.message');
  f.write(tx => put(tx, ref, queued!.value));
  expect(await cli(dispatch)).toEqual(sent);
  expect(checkWorkspace).toHaveBeenCalledTimes(1);
  expect(rows('conversations.message')).toHaveLength(1);
});

it('serializes concurrent delegates, replays success after directory loss and rejects a changed digest without probing again', async () => {
  const { rows, cli, delegate, checkWorkspace, postMessage } = checkedStudio();
  checkWorkspace.mockResolvedValueOnce({ ok: true });
  const [first, duplicate] = await Promise.all([cli(delegate), cli(delegate)]);
  expect(first).toMatchObject({ status: 'applied', result: { created: true, claimed: true } });
  expect(duplicate).toEqual(first);
  expect(await cli(delegate)).toEqual(first);
  expect(await cli({ ...delegate, params: { ...delegate.params, workspace: office } }))
    .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'commandId' } });
  expect(checkWorkspace).toHaveBeenCalledTimes(1);
  expect(postMessage).toHaveBeenCalledTimes(1);
  for (const domain of ['organization.worker', 'assignments.assignment', 'assignments.claim', 'conversations.message'])
    expect(rows(domain)).toHaveLength(1);
});

it('checks authority before the directory probe and rechecks the session before committing', async () => {
  const { f, rows, cli, delegate, checkWorkspace, session } = checkedStudio();
  expect(await cli({ ...delegate, target: ceo })).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  await expect(cli({ ...delegate, params: { ...delegate.params, workspace: { ...studio, relativePath: '../escape' } } }))
    .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  for (const workspace of [shop, { ...studio, ownerDeviceId: 'peer' }])
    expect(await cli({ ...delegate, params: { ...delegate.params, workspace } })).toMatchObject({ status: 'failed' });
  expect(checkWorkspace).not.toHaveBeenCalled();
  checkWorkspace.mockImplementationOnce(async () => {
    f.write(tx => tx.apply(revokeSessionTokens(tx, [session.tokenDigest])));
    return { ok: true };
  });
  await expect(cli(delegate)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(rows('organization.worker')).toEqual([]);
});

it('skips the implicit default and keeps broker failure details private', async () => {
  const { cli, delegate, checkWorkspace } = checkedStudio();
  const { workspace, ...params } = delegate.params;
  expect(await cli({ ...delegate, params, commandId: 'default' })).toMatchObject({ status: 'applied' });
  expect(checkWorkspace).not.toHaveBeenCalled();
  checkWorkspace.mockRejectedValueOnce({ error: { code: 'HOST_OFFLINE', location: '/private/path', retry: 'sameCommand' }, hint: '/private/path' });
  const failed = await cli(delegate);
  expect(failed).toMatchObject({ status: 'failed', error: { code: 'HOST_OFFLINE' } });
  expect(JSON.stringify(failed)).not.toContain('/private/path');
});

it('creates a worker in the caller’s business, dispatches to it and records its claim in one commit', () => {
  const { delegate, rows } = studioWorld();
  const receipt = delegate(editor, { task: '查预设模板在哪调', prompt: '只读调查，交回模板文件位置和改法' });
  if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
  const result = receipt.result as DelegateResult;
  expect(validateDelegateResult(result), JSON.stringify(validateDelegateResult.errors)).toBe(true);
  expect(result).toMatchObject({ displayName: '查预设模板在哪调', created: true, claimed: true, worker: { ...world } });
  // Ready inherited account via staged transaction carries no readiness warning.
  expect('reasonCode' in result).toBe(false);
  expect('reason' in result).toBe(false);
  expect('retryAtMs' in result).toBe(false);

  const worker = rows('organization.worker').find(w => w.id === result.worker.roleId);
  expect(worker?.value).toMatchObject({ initiatorRole: editor, ...business('a') });

  const assignment = rows('assignments.assignment').find(a => a.id === result.assignmentId)!.value;
  expect(assignment).toMatchObject({ offeredTo: result.worker, workspace: studio, ...business('a'), origin: { role: editor } });
  expect(rows('assignments.claim').map(c => c.value)).toEqual([expect.objectContaining({ assignmentId: result.assignmentId,
    claimant: expect.objectContaining({ role: result.worker }), claimVersion: 2 })]);
  const letter = rows('conversations.message').find(m => m.value.messageId === assignment.origin.messageId)!.value;
  expect(letter.body).toBe('查预设模板在哪调\n\n只读调查，交回模板文件位置和改法');
});

it('reports missing Agents but accepts workers inheriting logged-out or exhausted Agents', () => {
  const { f, delegate, template, accountRef } = studioWorld({ nowMs: FIXED_NOW_MS });
  const pm = template('pm');
  f.write(tx => f.configure(tx, pm, business('a'), '需求', 1));

  // 1. Existing role with no connected Agent -> notConnected (no retryAtMs).
  const notConnected = delegate(editor, { task: '核对需求', prompt: '把需求清单对一遍', to: pm.roleId }, 'dsp1-not-connected');
  if ('error' in notConnected) throw Error(JSON.stringify(notConnected.error));
  const ncResult = notConnected.result as DelegateResult;
  expect(validateDelegateResult(ncResult), JSON.stringify(validateDelegateResult.errors)).toBe(true);
  expect(ncResult).toMatchObject({
    worker: pm,
    created: false,
    claimed: false,
    reasonCode: 'notConnected',
    reason: '这个岗位没连 Agent，连上后自动开工。',
  });
  expect('retryAtMs' in ncResult).toBe(false);

  // 2. Existing role with ready Agent -> no reasonCode/reason/retryAtMs.
  const readyExisting = delegate(ceo, { task: '出封面', prompt: '按制作规则出封面', to: 'editor' }, 'dsp1-ready-existing');
  if ('error' in readyExisting) throw Error(JSON.stringify(readyExisting.error));
  const reResult = readyExisting.result as DelegateResult;
  expect(validateDelegateResult(reResult)).toBe(true);
  expect('reasonCode' in reResult).toBe(false);
  expect('reason' in reResult).toBe(false);
  expect('retryAtMs' in reResult).toBe(false);

  // 3. Created worker inheriting loginRequired account -> reads staged binding & account status.
  f.write(tx => tx.apply({
    rows: [{
      ref: accountStatusRef(accountRef),
      expectedVersion: 0,
      next: { version: 1, value: { accountRef, state: 'loginRequired', sourceRef: 'probe/login', observedAtMs: FIXED_NOW_MS } },
    }],
  }));
  const loginReq = delegate(editor, { task: '继承未登录', prompt: '检查登录状态' }, 'dsp1-inherited-login');
  if ('error' in loginReq) throw Error(JSON.stringify(loginReq.error));
  const lrResult = loginReq.result as DelegateResult;
  expect(validateDelegateResult(lrResult), JSON.stringify(validateDelegateResult.errors)).toBe(true);
  expect(lrResult).toMatchObject({ created: true, claimed: true });
  expect(lrResult).not.toHaveProperty('reasonCode');
  expect(lrResult).not.toHaveProperty('retryAtMs');

  const retryAtMs = new Date(2026, 11, 8, 15, 30, 0).getTime();
  f.write(tx => tx.apply({
    rows: [{
      ref: accountStatusRef(accountRef),
      expectedVersion: 1,
      next: { version: 2, value: { accountRef, state: 'exhausted', retryAtMs, sourceRef: 'probe/quota', observedAtMs: FIXED_NOW_MS + 10 } },
    }],
  }));
  const quotaEx = delegate(editor, { task: '继承限额', prompt: '检查额度恢复时间' }, 'dsp1-inherited-quota');
  if ('error' in quotaEx) throw Error(JSON.stringify(quotaEx.error));
  const qeResult = quotaEx.result as DelegateResult;
  expect(validateDelegateResult(qeResult), JSON.stringify(validateDelegateResult.errors)).toBe(true);
  expect(qeResult).toMatchObject({ created: true, claimed: true });
  expect(qeResult).not.toHaveProperty('reasonCode');
  expect(qeResult).not.toHaveProperty('retryAtMs');
});

it('hands work to an existing role by roleId, falls back displayName to roleId, and leaves the claim to it', () => {
  const { f, delegate, rows, template } = studioWorld();
  const pm = template('pm');
  f.write(tx => {
    f.configure(tx, pm, business('a'), '需求', 1);
    // Existing role with empty/missing displayName should report roleId, not task.
    const noName = { ...world, roleId: 'unnamed-role' };
    tx.apply({
      rows: [{
        ref: { domain: 'organization.role', id: noName.roleId },
        expectedVersion: 0,
        next: {
          version: 1,
          value: {
            address: noName,
            ...business('a'),
            organization: {
              archived: false,
              settingsVersion: 1,
              settings: { soul: 's', prompt: 'p', skills: [], configurations: [], selectedConfiguration: 'daily' },
              values: { executionScope: business('a'), displayName: '', relations: [] },
            },
          },
        },
      }],
    });
  });
  const byKey = delegate(editor, { task: '核对需求', prompt: '把需求清单对一遍', to: pm.roleId }, 'to-pm');
  if ('error' in byKey) throw Error(JSON.stringify(byKey.error));
  expect(byKey.result).toMatchObject({ worker: pm, displayName: pm.roleId, created: false, claimed: false });
  const byId = delegate(ceo, { task: '出封面', prompt: '按制作规则出封面', to: 'editor' }, 'to-editor');
  if ('error' in byId) throw Error(JSON.stringify(byId.error));
  expect(byId.result).toMatchObject({ worker: editor, created: false });
  const unnamed = delegate(editor, { task: '补材料', prompt: '别拿 task 当显示名', to: 'unnamed-role' }, 'to-unnamed');
  if ('error' in unnamed) throw Error(JSON.stringify(unnamed.error));
  expect(unnamed.result).toMatchObject({ worker: { ...world, roleId: 'unnamed-role' }, displayName: 'unnamed-role', created: false });
  expect(validateDelegateResult(unnamed.result)).toBe(true);
  // A world-wide caller with no root of its own hands out work in the world office.
  expect(rows('assignments.assignment').map(a => a.value.workspace)).toEqual([studio, office, studio]);
  expect(rows('assignments.claim')).toEqual([]);
  expect(rows('organization.worker')).toEqual([]);
});

it('handles archived roles, missing defaultHelperRoleId, invalid baseRoleId, to+baseRoleId conflict, and never leaks params.offeredTo', () => {
  const { f, delegate, closeWorker, rows, template, workerBase } = studioWorld();
  // Cross-business workspace refusal rolls back worker creation and assignment.
  expect(delegate(editor, { task: '整理', prompt: '整理目录', workspace: shop })).toMatchObject({ status: 'failed' });
  expect(rows('organization.worker')).toEqual([]);
  expect(rows('assignments.assignment')).toEqual([]);

  // Unknown target, self by roleId, and omitted baseRoleId on caller without defaultHelperRoleId.
  expect(delegate(editor, { task: '整理', prompt: '整理目录', to: 'nobody' }, 'nobody'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.to' } });
  expect(delegate(editor, { task: '整理', prompt: '整理目录', to: 'editor' }, 'self'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.to' } });
  expect(delegate(ceo, { task: '缺少默认帮手', prompt: '未配置 defaultHelperRoleId 时不传 baseRoleId 应报错' }, 'missing-helper'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.baseRoleId' } });

  const pmRole = template('pm');
  f.write(tx => f.configure(tx, pmRole, business('a'), '需求1', 1));
  expect(delegate(pmRole, { task: '自派', prompt: '自己派给自己', to: pmRole.roleId }, 'self-role-id'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.to' } });

  // Closed worker (exact roleId) -> params.to (never params.offeredTo).
  const created = delegate(editor, { task: '临时工', prompt: '先做再关' }, 'spawn-then-close');
  if ('error' in created) throw Error(JSON.stringify(created.error));
  const closedRole = (created.result as DelegateResult).worker;
  expect(closeWorker(closedRole)).toMatchObject({ status: 'applied' });
  expect(delegate(editor, { task: '再派已关', prompt: '应报 params.to', to: closedRole.roleId }, 'to-closed'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.to' } });

  // Archived seat (exact roleId) -> params.to (never params.offeredTo).
  const archivedRole = { ...world, roleId: 'archived-seat' };
  f.write(tx => tx.apply({
    rows: [{
      ref: { domain: 'organization.role', id: archivedRole.roleId },
      expectedVersion: 0,
      next: { version: 1, value: { address: archivedRole, ...business('a'), archived: true, organization: { archived: true, values: { executionScope: business('a'), displayName: 'archived' } } } },
    }],
  }));
  expect(delegate(editor, { task: '派已归档', prompt: '应报 params.to', to: archivedRole.roleId }, 'to-archived'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.to' } });

  // Invalid baseRoleId (nonexistent, builtin 'raw', and archived role) -> params.baseRoleId.
  expect(delegate(editor, { task: '非法底板', prompt: '不存在的底板岗位', baseRoleId: 'nonexistent' }, 'bad-preset'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.baseRoleId' } });
  expect(delegate(editor, { task: '内置底板', prompt: '不能用 raw 当模板', baseRoleId: 'raw' }, 'raw-preset'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.baseRoleId' } });
  expect(delegate(editor, { task: '已归档底板', prompt: '模板已归档应报 params.baseRoleId', baseRoleId: archivedRole.roleId }, 'archived-preset'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.baseRoleId' } });

  // Both to and baseRoleId supplied for an EXISTING non-self role -> handler rejects at params.baseRoleId.
  expect(delegate(ceo, { task: '同时传', prompt: '已有岗位不准同时给 baseRoleId', to: 'editor', baseRoleId: workerBase.roleId }, 'both-existing'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.baseRoleId' } });
});

it('redacts params.prompt in command_receipts.request_json while detecting prompt changes on replay as WRITE_CONFLICT', () => {
  const { f, delegate, workerBase } = studioWorld();
  const secretPrompt = 'TOP_SECRET_DELEGATE_PROMPT_正文';
  const params = { task: '剥离正文测试', prompt: secretPrompt, baseRoleId: workerBase.roleId, workspace: studio };
  const first = delegate(editor, params, 'cmd-redact-delegate');
  expect(first).toMatchObject({ status: 'applied' });

  const row = f.db.prepare('SELECT request_digest, request_json FROM command_receipts WHERE command_id = ?')
    .get('cmd-redact-delegate') as { request_digest: string; request_json: string } | undefined;
  expect(row).toBeDefined();
  expect(row!.request_digest).toMatch(/^[0-9a-f]{64}$/);
  expect(row!.request_json).not.toContain(secretPrompt);
  const stored = JSON.parse(row!.request_json) as { method: string; params: Record<string, unknown> };
  expect(stored.method).toBe('assignments.delegate');
  expect(stored.params).not.toHaveProperty('prompt');
  expect(stored.params).toEqual({ task: '剥离正文测试', baseRoleId: workerBase.roleId, workspace: studio });

  // Also check when `to` is provided instead of `baseRoleId`.
  const second = delegate(ceo, { task: '带to剥离', prompt: 'SECRET_WITH_TO', to: 'editor', workspace: office }, 'cmd-redact-to');
  expect(second).toMatchObject({ status: 'applied' });
  const toRow = f.db.prepare('SELECT request_json FROM command_receipts WHERE command_id = ?')
    .get('cmd-redact-to') as { request_json: string };
  expect(toRow.request_json).not.toContain('SECRET_WITH_TO');
  expect(JSON.parse(toRow.request_json).params).toEqual({ task: '带to剥离', to: 'editor', workspace: office });

  // Idempotent replay with identical prompt returns the original receipt; altered prompt returns WRITE_CONFLICT.
  expect(delegate(editor, params, 'cmd-redact-delegate')).toEqual(first);
  expect(delegate(editor, { ...params, prompt: 'CHANGED_PROMPT' }, 'cmd-redact-delegate'))
    .toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'commandId' } });
});

it('defaults unset role upfront tools to common defaults with alwaysLoad aligned, validates MCP target/schema boundaries, and rejects omitted target on CLI', async () => {
  const seen: WireCommandEnvelope[] = [];
  const record = async (wire: WireCommandEnvelope) => { seen.push(wire); return { commandId: wire.commandId, status: 'applied', commitSequence: 1, result: {} }; };
  const tools = createSessionTools(groups, new Map(['assignments.delegate', 'assignments.deliver', 'conversation.send',
    'conversation.read', 'organization.read', 'workspaces.read'].map(method => [method, record])));
  const session = { role: editor, execution: host, sessionId: 'editor', occupancyGeneration: 1, ...business('a'),
    tree: { treeId: 'editor', launchId: 'launch', treeGeneration: 1 }, tokenDigest: 'digest' } as SessionToken;
  let id = 0;
  async function rpc(method: string, params: unknown) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
    const http = 'POST /secret HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
    const response = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'call-' + id }, () => session);
    return JSON.parse(Buffer.from(response, 'base64').toString().split('\r\n\r\n')[1]!).result;
  }
  type Tool = { name: string; description: string; inputSchema: { required: string[] }; _meta?: object };
  const listed = new Map(((await rpc('tools/list', {})).tools as Tool[]).map(tool => [tool.name, tool]));
  // Role without custom preload list gets only common tools + discovery tools, all with anthropic/alwaysLoad.
  expect(new Set(listed.keys())).toEqual(new Set([
    'tools_search', 'tools_describe', 'tools_call',
  ]));
  for (const tool of listed.values()) {
    expect(tool._meta).toEqual({ 'anthropic/alwaysLoad': true });
  }
  // Inspect out-of-list tool schemas via tools_describe (and verify direct tools/call keeps target/validation rules).
  const describedReply = await rpc('tools/call', {
    name: 'tools_describe',
    arguments: { names: ['conversation_read', 'assignments_delegate', 'organization_read', 'workspaces_read', 'assignments_deliver', 'conversation_send'] },
  });
  const described = new Map((JSON.parse(describedReply.content[0].text).tools as Tool[]).map(t => [t.name, t]));

  // assignments_delegate description includes DSP1 readiness sentence.
  const delegateDesc = described.get('assignments_delegate')!.description;
  expect(delegateDesc).toContain('reasonCode');
  expect(delegateDesc).toContain('reason');
  expect(delegateDesc).toContain('retryAtMs');

  // target optional for self-role, world, and non-workspace instance tools; required for reading others or workspaces.*.
  for (const tool of [described.get('assignments_delegate'), described.get('assignments_deliver'), described.get('conversation_send'), described.get('organization_read')]) {
    expect(tool?.inputSchema.required).not.toContain('target');
  }
  for (const tool of [described.get('conversation_read'), described.get('workspaces_read')]) {
    expect(tool?.inputSchema.required).toContain('target');
  }

  // Omitted target fills RoleAddress for assignments_delegate, WorldAddress for conversation_send, InstanceAddress for organization_read.
  const args = { params: { task: '整理', prompt: '整理目录' } };
  expect((await rpc('tools/call', { name: 'assignments_delegate', arguments: args })).isError).toBe(false);
  expect((await rpc('tools/call', {
    name: 'conversation_send',
    arguments: { params: { recipients: [ceo], messageId: 'm-1', body: 'hi' } },
  })).isError).toBe(false);
  expect((await rpc('tools/call', { name: 'organization_read', arguments: { params: {} } })).isError).toBe(false);
  expect(seen.map(c => ({ method: c.method, target: c.target }))).toEqual([
    { method: 'assignments.delegate', target: editor },
    { method: 'conversation.send', target: world },
    { method: 'organization.read', target: host },
  ]);

  // Schema rejects to + baseRoleId on MCP without reaching handler.
  const bothMcp = await rpc('tools/call', {
    name: 'assignments_delegate',
    arguments: { params: { task: '同时传', prompt: '应拒', to: 'editor', baseRoleId: 'worker' } },
  });
  expect(bothMcp.isError).toBe(true);
  expect(JSON.parse(bothMcp.content[0].text)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

  // workspaces_read still requires target.
  const wsNoTarget = await rpc('tools/call', {
    name: 'workspaces_read',
    arguments: { params: { location: { holder: host, rootId: 'studio', relativePath: 'note.md' } } },
  });
  expect(wsNoTarget.isError).toBe(true);
  expect(JSON.parse(wsNoTarget.content[0].text)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

  // Explicit cross-world target is rejected with ACCESS_DENIED; cross-instance with INSTANCE_MISMATCH.
  const otherWorld = await rpc('tools/call', {
    name: 'assignments_delegate',
    arguments: { ...args, target: { ...editor, worldId: 'other-world' } },
  });
  expect(otherWorld.isError).toBe(true);
  expect(JSON.parse(otherWorld.content[0].text)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });

  const elsewhere = await rpc('tools/call', {
    name: 'assignments_delegate',
    arguments: { ...args, target: { ...editor, instanceId: 'other' } },
  });
  expect(elsewhere.isError).toBe(true);
  expect(JSON.parse(elsewhere.content[0].text)).toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });

  // CLI never defaults target.
  await expect(callCli(tools, { authenticate: () => session }, 'secret', host, host, {
    protocolMajor: 1,
    commandId: 'cli-no-target',
    method: 'assignments.delegate',
    params: args.params,
  } as unknown as WireCommandEnvelope)).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: '/target' } });

  expect(seen).toHaveLength(3);
});

it('lets a lead delegate, request rework and return the second delivery on its original assignment', () => {
  const { f, handlers, delegate, rows } = studioWorld();
  const parent = delegate(ceo, { task: '核验', prompt: '核验签到表', to: editor.roleId }, 'parent');
  if ('error' in parent) throw Error(JSON.stringify(parent.error));
  const parentId = (parent.result as DelegateResult).assignmentId;
  function occupy(role: RoleAddress) {
    f.write(tx => put(tx, { domain: 'occupancy.current', id: role.roleId },
      { role, sessionId: 'seat/' + role.roleId, occupancyGeneration: 1 }));
  }
  function act(target: RoleAddress, method: 'assignments.claim' | 'assignments.returnForRework' | 'assignments.deliver' | 'assignments.putTodo',
    commandId: string, params: Record<string, unknown>) {
    const result = execute(f.writer, { protocolMajor: 1, commandId, target, method, params,
      ...(method === 'assignments.claim' && { expectedVersion: 1 }), ...(method === 'assignments.putTodo' && { expectedVersion: 0 }) },
      { source: host, principal: 'role', subjectId: target.roleId, sourceGeneration: 1 }, handlers[method]);
    expect(result).toMatchObject({ status: 'applied' });
  }
  occupy(editor);
  act(editor, 'assignments.claim', 'lead-claim', { assignmentId: parentId });
  const child = delegate(editor, { task: '报名核验员', prompt: '制作签到表' }, 'child');
  if ('error' in child) throw Error(JSON.stringify(child.error));
  const { worker, assignmentId } = child.result as DelegateResult;
  occupy(worker);
  const delivery = { assignmentId, artifacts: [], claimVersion: 2, stateVersion: 2 };
  act(worker, 'assignments.deliver', 'first', { ...delivery, messageId: 'draft', body: '11人' });
  act(editor, 'assignments.returnForRework', 'rework', { assignmentId, messageId: 'revise', body: '核对退订与递补' });
  act(worker, 'assignments.deliver', 'second', { ...delivery, messageId: 'final', body: '9人' });
  function accept(role: RoleAddress, id: string, commandId: string) {
    const latest = rows('assignments.lastDelivery').find(entry => entry.id === id)!.value;
    act(role, 'assignments.putTodo', commandId, { assignmentId: id, todoId: 'accept:' + latest.deliveryId,
      title: '验收', acceptance: '按最新交付核对', status: 'accepted' });
  }
  accept(editor, assignmentId, 'review-child');
  act(editor, 'assignments.deliver', 'report', { ...delivery, assignmentId: parentId, messageId: 'report', body: '核验通过，9人' });
  expect(rows('assignments.delivery').filter(row => row.value.assignmentId === assignmentId)).toHaveLength(2);
  expect(rows('assignments.todo').map(t => t.value.assignmentId)).toEqual([assignmentId]);
  occupy(ceo);
  accept(ceo, parentId, 'review-parent');
  expect(rows('assignments.todo').map(t => t.value.assignmentId).sort()).toEqual([assignmentId, parentId].sort());
});

it('checks the explicit source, version and inherited directory before committing the child', async () => {
  const { f, rows, cli, delegate, workspace, checkWorkspace } = checkedStudio();
  const offered = f.offer(business('a'), 'source', workspace);
  if (!('result' in offered)) throw Error(JSON.stringify(offered));
  const parentAssignmentId = (offered.result.assignment as { assignmentId: string }).assignmentId;
  const params = { task: 'source', prompt: 'keep folder', to: ceo.roleId, parentAssignmentId, parentVersion: 1, requireReview: true };
  expect(await cli({ ...delegate, commandId: 'stale-recipient', params: { task: 'other', prompt: 'test', to: ceo.roleId, toVersion: 999 } }))
    .toMatchObject({ status: 'failed', error: { location: 'params.toVersion' } });
  expect(await cli({ ...delegate, commandId: 'stale', params: { ...params, parentVersion: 2 } }))
    .toMatchObject({ status: 'failed', error: { location: 'params.parentVersion' } });
  expect(checkWorkspace).not.toHaveBeenCalled();
  expect(await cli({ ...delegate, params })).toMatchObject({ status: 'failed', error: { location: 'params.workspace.relativePath' } });
  expect(rows('assignments.assignment')).toHaveLength(1);
  expect(rows('assignments.requirements')).toHaveLength(0);
  checkWorkspace.mockResolvedValueOnce({ ok: true });
  const sent = await cli({ ...delegate, params });
  expect(sent).toMatchObject({ status: 'applied', result: { workspace, workspaceSource: 'parent', requireReview: true } });
  expect(await cli({ ...delegate, params })).toEqual(sent);
  expect(checkWorkspace.mock.calls).toEqual([[workspace], [workspace]]);
  expect(rows('assignments.requirements')).toHaveLength(1);
  expect(rows('assignments.assignment')).toHaveLength(2);
});
