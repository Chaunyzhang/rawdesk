import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { defaultWorldPreset, stablePresetObjectId } from '@rawdesk/organization/world-preset';
import { assignmentSettings } from '../../../src/execution/round-config.js';
import { createSessionTools, sessionHttpReply } from '../../../src/mcp/server.js';
import { groups } from '../../../src/runtime/readers.js';
import { business, ceo, editor, fixture, global, host, office, shop, studio, world } from '../../stage-2/task-4/fixture.js';

// The editor of business a has a Claude account; a worker it creates inherits it (F-08).
function studioWorld() {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), 'delegate-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const template = (key: string) => ({ ...world, roleId: stablePresetObjectId(world.worldId, defaultWorldPreset.id, 'role', key) });
  f.write(tx => {
    f.configure(tx, template('worker'), global, '干活', 1);
    const registered = registerAccount(tx, { driverId: 'claude', configRef: 'profile', authMode: 'subscription', execution: host });
    tx.apply(registered.changes);
    tx.apply(accountBindingChange({ role: editor, scope: business('a'), version: 1, occupancyGeneration: 1,
      selection: { accountRef: registered.result.accountRef, driverId: 'claude', model: 'chosen' } }));
  });
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { profile: { driverId: 'claude', executable: 'fixture',
    configDir: root, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [], driverVersion: 'v1', model: 'chosen' } } }));
  const handlers = assignmentHandlers({ settingsFor: assignmentSettings({ instance: host, endpoint: { instanceRoot: root } } as never, world),
    sessions: {} as never, artifacts: {} as never });
  const delegate = (from: RoleAddress, params: Record<string, unknown>, commandId = 'delegate') =>
    execute(f.writer, { protocolMajor: 1, commandId, method: 'assignments.delegate', target: from, params },
      { source: host, subjectId: from.roleId, principal: 'role', sourceGeneration: 1 }, handlers['assignments.delegate']);
  const rows = (domain: string) => (f.db.prepare('SELECT id, value_json FROM current_rows WHERE domain = ?').all(domain) as
    { id: string; value_json: string }[]).map(row => ({ id: row.id, value: JSON.parse(row.value_json) }));
  return { f, delegate, rows, template };
}

it('creates a worker in the caller’s business, dispatches to it and records its claim in one commit', () => {
  const { delegate, rows } = studioWorld();
  const receipt = delegate(editor, { task: '查预设模板在哪调', prompt: '只读调查，交回模板文件位置和改法' });
  if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
  const result = receipt.result as { worker: RoleAddress; displayName: string; created: boolean; claimed: boolean; assignmentId: string };
  expect(result).toMatchObject({ displayName: '查预设模板在哪调', created: true, claimed: true, worker: { ...world } });
  const worker = rows('organization.worker').find(w => w.id === result.worker.roleId);
  expect(worker?.value).toMatchObject({ initiatorRole: editor, ...business('a') });

  const assignment = rows('assignments.assignment').find(a => a.id === result.assignmentId)!.value;
  expect(assignment).toMatchObject({ offeredTo: result.worker, workspace: studio, ...business('a'), origin: { role: editor } });
  expect(rows('assignments.claim').map(c => c.value)).toEqual([expect.objectContaining({ assignmentId: result.assignmentId,
    claimant: expect.objectContaining({ role: result.worker }), claimVersion: 2 })]);
  const letter = rows('conversations.message').find(m => m.value.messageId === assignment.origin.messageId)!.value;
  expect(letter.body).toBe('查预设模板在哪调\n\n只读调查，交回模板文件位置和改法');
});

it('hands work to an existing role by roleId or preset role key and leaves the claim to it', () => {
  const { f, delegate, rows, template } = studioWorld();
  const pm = template('pm');
  f.write(tx => f.configure(tx, pm, business('a'), '需求', 1));
  const byKey = delegate(editor, { task: '核对需求', prompt: '把需求清单对一遍', to: 'pm' }, 'to-pm');
  if ('error' in byKey) throw Error(JSON.stringify(byKey.error));
  expect(byKey.result).toMatchObject({ worker: pm, displayName: pm.roleId, created: false, claimed: false });
  const byId = delegate(ceo, { task: '出封面', prompt: '按制作规则出封面', to: 'editor' }, 'to-editor');
  if ('error' in byId) throw Error(JSON.stringify(byId.error));
  expect(byId.result).toMatchObject({ worker: editor, created: false });
  // A world-wide caller with no root of its own hands out work in the world office.
  expect(rows('assignments.assignment').map(a => a.value.workspace)).toEqual([studio, office]);
  expect(rows('assignments.claim')).toEqual([]);
  expect(rows('organization.worker')).toEqual([]);
});

it('leaves no worker behind when the dispatch is refused, and refuses an unknown or self target', () => {
  const { delegate, rows } = studioWorld();
  // business a cannot work in business b's shop
  expect(delegate(editor, { task: '整理', prompt: '整理目录', workspace: shop })).toMatchObject({ status: 'failed' });
  expect(rows('organization.worker')).toEqual([]);
  expect(rows('assignments.assignment')).toEqual([]);
  expect(delegate(editor, { task: '整理', prompt: '整理目录', to: 'nobody' }, 'nobody'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.to' } });
  expect(delegate(editor, { task: '整理', prompt: '整理目录', to: 'editor' }, 'self'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.to' } });
  expect(delegate(ceo, { task: '整理', prompt: '整理目录', to: 'pm', preset: 'worker' }, 'both'))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
});

it('lists the hand-off tools upfront and fills in the caller’s own address when a tool call leaves target out', async () => {
  const seen: WireCommandEnvelope[] = [];
  const record = async (wire: WireCommandEnvelope) => { seen.push(wire); return { commandId: wire.commandId, status: 'applied', commitSequence: 1, result: {} }; };
  const tools = createSessionTools(groups, new Map(['assignments.delegate', 'assignments.deliver', 'conversation.send', 'conversation.read']
    .map(method => [method, record])));
  const session = { role: editor, execution: host, sessionId: 'editor', occupancyGeneration: 1, ...business('a'),
    tree: { treeId: 'editor', launchId: 'launch', treeGeneration: 1 }, tokenDigest: 'digest' } as SessionToken;
  let id = 0;
  async function rpc(method: string, params: unknown) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
    const http = 'POST /secret HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
    const response = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'call-' + id }, () => session);
    return JSON.parse(Buffer.from(response, 'base64').toString().split('\r\n\r\n')[1]!).result;
  }
  type Tool = { name: string; inputSchema: { required: string[] }; _meta?: object };
  const listed = new Map(((await rpc('tools/list', {})).tools as Tool[]).map(tool => [tool.name, tool]));
  for (const name of ['assignments_delegate', 'assignments_deliver', 'conversation_send']) {
    expect(listed.get(name)?._meta).toEqual({ 'anthropic/alwaysLoad': true });
  }
  expect(listed.get('conversation_read')?._meta).toBeUndefined();
  expect(listed.get('assignments_delegate')?.inputSchema.required).not.toContain('target');
  expect(listed.get('conversation_send')?.inputSchema.required).not.toContain('target');
  // Reading names whose conversation it means; it is not acting as the caller.
  expect(listed.get('conversation_read')?.inputSchema.required).toContain('target');

  const args = { params: { task: '整理', prompt: '整理目录' } };
  const ok = await rpc('tools/call', { name: 'assignments_delegate', arguments: args });
  expect(ok.isError).toBe(false);
  expect(seen).toEqual([expect.objectContaining({ method: 'assignments.delegate', target: editor })]);
  const elsewhere = await rpc('tools/call', { name: 'assignments_delegate', arguments: { ...args, target: { ...editor, instanceId: 'other' } } });
  expect(elsewhere.isError).toBe(true);
  expect(JSON.parse(elsewhere.content[0].text)).toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  expect(seen).toHaveLength(1);
});
