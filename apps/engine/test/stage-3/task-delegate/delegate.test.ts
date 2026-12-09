import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import type { DelegateResult, SessionToken } from '@rawdesk/contracts/work';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { accountStatusRef } from '@rawdesk/occupancy/account-status';
import { defaultWorldPreset, parseWorldPreset, stablePresetObjectId } from '@rawdesk/organization/world-preset';
import { checkRoleReadiness } from '../../../src/execution/role-readiness.js';
import { assignmentSettings } from '../../../src/execution/round-config.js';
import { callCli, createSessionTools, sessionHttpReply } from '../../../src/mcp/server.js';
import { groups } from '../../../src/runtime/readers.js';
import { business, ceo, editor, fixture, global, host, office, shop, studio, world } from '../../stage-2/task-4/fixture.js';

const validateDelegateResult = workValidator('#/definitions/DelegateResult');
const FIXED_NOW_MS = new Date(2026, 11, 8, 12, 0, 0).getTime();

// The editor of business a has a Claude account; a worker it creates inherits it (F-08).
function studioWorld(options?: { nowMs?: number }) {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), 'delegate-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const template = (key: string, presetId = defaultWorldPreset.id) =>
    ({ ...world, roleId: stablePresetObjectId(world.worldId, presetId, 'role', key) });
  let accountRef = '';
  f.write(tx => {
    f.configure(tx, template('worker'), global, '干活', 1);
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
  return { f, delegate, closeWorker, rows, template, accountRef };
}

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

it('surfaces DSP1 readiness reasons for notConnected existing roles and unready inherited new workers', () => {
  const { f, delegate, template, accountRef } = studioWorld({ nowMs: FIXED_NOW_MS });
  const pm = template('pm');
  f.write(tx => f.configure(tx, pm, business('a'), '需求', 1));

  // 1. Existing role with no connected Agent -> notConnected (no retryAtMs).
  const notConnected = delegate(editor, { task: '核对需求', prompt: '把需求清单对一遍', to: 'pm' }, 'dsp1-not-connected');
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
  expect(lrResult).toMatchObject({
    created: true,
    claimed: true,
    reasonCode: 'loginRequired',
    reason: '这个岗位的 Agent 还没登录，老板登录后自动开工。',
  });
  expect('retryAtMs' in lrResult).toBe(false);

  // 4. Created worker inheriting quotaExhausted account with retryAtMs -> returns quotaExhausted + retryAtMs.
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
  expect(qeResult).toMatchObject({
    created: true,
    claimed: true,
    reasonCode: 'quotaExhausted',
    reason: '这个岗位的 Agent 额度用完了，预计 15点30分恢复，恢复后自动开工。',
    retryAtMs,
  });
});

it('hands work to an existing role by roleId or preset role key, falls back displayName to roleId, and leaves the claim to it', () => {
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
  const byKey = delegate(editor, { task: '核对需求', prompt: '把需求清单对一遍', to: 'pm' }, 'to-pm');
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

it('handles archived roles, multi-preset ambiguity, invalid preset, to+preset conflict, and never leaks params.offeredTo', () => {
  const { f, delegate, closeWorker, rows, template } = studioWorld();
  // Cross-business workspace refusal rolls back worker creation and assignment.
  expect(delegate(editor, { task: '整理', prompt: '整理目录', workspace: shop })).toMatchObject({ status: 'failed' });
  expect(rows('organization.worker')).toEqual([]);
  expect(rows('assignments.assignment')).toEqual([]);

  // Unknown target, self by roleId, self by preset key.
  expect(delegate(editor, { task: '整理', prompt: '整理目录', to: 'nobody' }, 'nobody'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.to' } });
  expect(delegate(editor, { task: '整理', prompt: '整理目录', to: 'editor' }, 'self'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.to' } });

  const pmDefault = template('pm', defaultWorldPreset.id);
  f.write(tx => f.configure(tx, pmDefault, business('a'), '需求1', 1));
  expect(delegate(pmDefault, { task: '自派', prompt: '自己派给自己', to: 'pm' }, 'self-preset'))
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

  // Multi-preset ambiguity: two installed presets both define active 'pm' -> params.to.
  const secondPreset = parseWorldPreset({
    ...defaultWorldPreset,
    id: 'second-preset',
    relations: [],
    roles: [defaultWorldPreset.roles.find(r => r.key === 'pm')!],
  });
  const pmSecond = template('pm', secondPreset.id);
  f.write(tx => {
    const worldRow = tx.readRow({ domain: 'organization.world', id: world.worldId })!;
    const installed = worldRow.value.installedPresets as unknown[];
    tx.apply({
      rows: [{
        ref: { domain: 'organization.world', id: world.worldId },
        expectedVersion: worldRow.version,
        next: {
          version: worldRow.version + 1,
          value: { ...worldRow.value, installedPresets: [...installed, { presetId: secondPreset.id, version: secondPreset.version, manifest: secondPreset }] },
        },
      }],
    });
    f.configure(tx, pmSecond, business('a'), '需求2', 1);
  });
  expect(delegate(editor, { task: '歧义预设', prompt: '同名两个应报歧义', to: 'pm' }, 'ambiguous-preset'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.to' } });
  // Passing exact roleId still disambiguates.
  expect(delegate(editor, { task: '指定ID', prompt: '按精确 roleId 派', to: pmSecond.roleId }, 'explicit-second-pm'))
    .toMatchObject({ status: 'applied', result: { worker: pmSecond, created: false } });

  // If the first preset's pm is archived while the second preset's pm is active, preset lookup picks the single active one.
  f.write(tx => {
    const row = tx.readRow({ domain: 'organization.role', id: pmDefault.roleId })!;
    tx.apply({
      rows: [{
        ref: { domain: 'organization.role', id: pmDefault.roleId },
        expectedVersion: row.version,
        next: { version: row.version + 1, value: { ...row.value, archived: true } },
      }],
    });
  });
  expect(delegate(editor, { task: '仅剩第二个活跃', prompt: '跳过已归档的第一个', to: 'pm' }, 'single-active-pm'))
    .toMatchObject({ status: 'applied', result: { worker: pmSecond, created: false } });

  // Invalid preset (nonexistent, builtin 'raw', and archived template) -> params.preset (never params.presetRoleKey).
  expect(delegate(editor, { task: '非法预设', prompt: '不存在的预设', preset: 'nonexistent' }, 'bad-preset'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.preset' } });
  expect(delegate(editor, { task: '内置预设', prompt: '不能用 raw 当模板', preset: 'raw' }, 'raw-preset'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.preset' } });
  expect(delegate(editor, { task: '已归档预设', prompt: '模板已归档应报 params.preset', preset: archivedRole.roleId }, 'archived-preset'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.preset' } });

  // Both to and preset supplied for an EXISTING non-self role -> handler rejects at params.preset.
  expect(delegate(ceo, { task: '同时传', prompt: '已有岗位不准同时给 preset', to: 'editor', preset: 'worker' }, 'both-existing'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.preset' } });
});

it('redacts params.prompt in command_receipts.request_json while detecting prompt changes on replay as WRITE_CONFLICT', () => {
  const { f, delegate } = studioWorld();
  const secretPrompt = 'TOP_SECRET_DELEGATE_PROMPT_正文';
  const params = { task: '剥离正文测试', prompt: secretPrompt, preset: 'worker', workspace: studio };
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
  expect(stored.params).toEqual({ task: '剥离正文测试', preset: 'worker', workspace: studio });

  // Also check when `to` is provided instead of `preset`.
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

it('lists the hand-off tools upfront, validates MCP target/schema boundaries, and rejects omitted target on CLI', async () => {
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
  for (const name of ['assignments_delegate', 'assignments_deliver', 'conversation_send']) {
    expect(listed.get(name)?._meta).toEqual({ 'anthropic/alwaysLoad': true });
  }
  expect(listed.get('conversation_read')?._meta).toBeUndefined();
  expect(listed.get('workspaces_read')?._meta).toBeUndefined();

  // assignments_delegate description includes DSP1 readiness sentence.
  const delegateDesc = listed.get('assignments_delegate')!.description;
  expect(delegateDesc).toContain('reasonCode');
  expect(delegateDesc).toContain('reason');
  expect(delegateDesc).toContain('retryAtMs');

  // target optional for self-role, world, and non-workspace instance tools; required for reading others or workspaces.*.
  for (const name of ['assignments_delegate', 'assignments_deliver', 'conversation_send', 'organization_read']) {
    expect(listed.get(name)?.inputSchema.required).not.toContain('target');
  }
  for (const name of ['conversation_read', 'workspaces_read']) {
    expect(listed.get(name)?.inputSchema.required).toContain('target');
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

  // Schema rejects to + preset on MCP without reaching handler.
  const bothMcp = await rpc('tools/call', {
    name: 'assignments_delegate',
    arguments: { params: { task: '同时传', prompt: '应拒', to: 'editor', preset: 'worker' } },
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
