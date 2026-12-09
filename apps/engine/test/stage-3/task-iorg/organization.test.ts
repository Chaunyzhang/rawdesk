import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkSessionWrite, issueSessionToken, sessionDigest, type sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { CreateWorldRequest, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { worldAddressFor } from '@rawdesk/organization/preset';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { readWorldView } from '../../../src/runtime/world-views.js';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { createSessionTools, sessionHttpReply } from '../../../src/mcp/server.js';
import { worldSessions, groups } from '../../../src/runtime/readers.js';
import { mailHandlers } from '../../../src/server.js';

it('RAW builds Skill实验室 and its reporting lines, appoints an Agent and delivers mail to the new Leader', async () => {
  const instance = { deviceId: 'host', instanceId: 'engine' };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };
  const seed: CreateWorldRequest = { protocolMajor: 1, method: 'organization.create', commandId: 'setup',
    target: instance, params: { presetId: 'default', workspace } };
  const world = worldAddressFor(seed, owner);
  const role = (roleId: string) => ({ ...world, roleId });
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const writer = worldTransactions(db, world, checkSessionWrite);
    const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
    const mail = mailHandlers(presets, world);
    expect(execute(writer, seed, owner, mail('organization.create')).status).toBe('applied');
    const raw = issueSessionToken({ role: role('raw'), execution: instance, sessionId: 'raw', occupancyGeneration: 1,
      scope: 'world', worldId: world.worldId, tree: { treeId: 'raw', launchId: 'launch', treeGeneration: 1 } });
    writer.commit({ ...seed, commandId: 'session' }, owner, tx => {
      tx.apply(raw.changes);
      return { commandId: 'session', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });

    const commands = { ...worldMutations(db, mail, caller => caller.principal === 'owner'), ...accountHandlers({
      agentLogin(tx, _agent, _prev, loginRef) {
        const account = loginRef ? tx.readRow({ domain: 'occupancy.account', id: loginRef })?.value as {
          registration?: { execution: typeof instance; driverId: string; configRef: string; authMode: 'subscription' | 'apiKey' };
          accountRef?: string;
        } | undefined : undefined;
        return account?.registration ? { registration: account.registration, ...(account.accountRef !== undefined && { accountRef: account.accountRef }) } : undefined;
      },
    }) };
    type Handler = (wire: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
    const handlers = new Map<string, Handler>(Object.entries(commands).map(([method, handler]) =>
      [method, async (wire, caller) => execute(writer, wire, caller, handler)]));
    const rows = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
    const reader = { world, readRow(ref: { domain: string; id: string }) {
      const row = rows.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    } };
    for (const method of ['conversation.read', 'revisions.read']) {
      handlers.set(method, async (request, caller) => readWorldView(db, reader, { request, caller, trustedOwner: false }));
    }
    const tools = createSessionTools(groups, handlers);
    const sessions = worldSessions(db);
    let sequence = 0;
    async function rpc(method: string, params: unknown) {
      const id = ++sequence;
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      const http = 'POST /' + raw.secret + ' HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
      const response = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'call-' + id },
        path => sessions.authenticate(sessionDigest(path), instance));
      const [status, json] = Buffer.from(response, 'base64').toString().split('\r\n\r\n');
      expect(status).toMatch(/^HTTP\/1.1 200/);
      const reply = JSON.parse(json!);
      expect(reply).toMatchObject({ id, jsonrpc: '2.0', result: expect.any(Object) });
      return reply.result;
    }
    async function call(name: string, args: object, isError = false) {
      const result = await rpc('tools/call', { name, arguments: args });
      const payload = JSON.parse(result.content[0].text);
      expect(result.isError, JSON.stringify(payload)).toBe(isError);
      return payload;
    }
    const { tools: advertised } = await rpc('tools/list', {});
    const create = advertised.find((tool: { name: string }) => tool.name === 'organization_create');
    expect(create.description).toContain('新建节点时 id 与 executionScope.scopeId 填同一值');
    expect(create.inputSchema).toMatchObject({ required: expect.arrayContaining(['expectedVersion']),
      properties: { expectedVersion: { const: 0 }, params: { properties: { kind: { enum: ['node', 'role'] } } } } });
    expect(create.inputSchema.properties.params.required).not.toContain('presetId');
    expect(create.inputSchema.properties.params.properties).not.toHaveProperty('workspace');
    expect(JSON.stringify(create)).not.toMatch(/CreateOrganizationParams/);

    const scope = { scope: 'node', worldId: world.worldId, scopeId: 'lab' };
    const node = { kind: 'node', id: 'lab' };
    const member = { ...node, displayName: 'Skill实验室', executionScope: scope };
    const args = { target: world, expectedVersion: 0, params: member };
    const { displayName, ...unnamed } = member;
    for (const [bad, location, hint] of [
      [{ target: world, params: member }, '/expectedVersion', '0'],
      [{ ...args, expectedVersion: 3 }, '/expectedVersion', '0'],
      [{ ...args, params: { ...member, kind: 'business' } }, '/params/kind', '建业务用 node'],
      [{ ...args, params: { ...unnamed, name: displayName } }, '/params/displayName', 'displayName'],
      [{ ...args, target: instance }, '/target/worldId', 'worldId'],
      [{ target: instance, params: seed.params, expectedVersion: 0 }, '/target/worldId', 'worldId'],
    ] as const) {
      expect(await call('organization_create', bad, true)).toMatchObject({
        error: { code: 'INVALID_ARGUMENT', location, retry: 'correctInput' }, hint: expect.stringContaining(hint),
      });
    }

    expect(await call('organization_create', args)).toMatchObject({ status: 'applied', result: { ...node, version: 1 } });
    const folder = { ...workspace, relativePath: 'labs/skill' };
    const roots = { preferredRoot: folder, roots: [{ kind: 'folder', workspace: folder }] };
    expect(await call('organization_update', { target: world, expectedVersion: 1,
      params: { subject: node, changes: { office: folder } } }, true)).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: 'params.changes.office' }, hint: expect.stringContaining('changes.roots'),
    });
    const directory = await call('organization_update', { target: world, expectedVersion: 1, params: { subject: node, changes: { roots } } });
    expect(directory).toMatchObject({ status: 'applied', result: { version: 2, changedFields: ['roots'] } });
    for (const title of ['Leader', 'PM', 'Worker']) {
      const params = { kind: 'role', id: 'lab-' + title.toLowerCase(), displayName: title, executionScope: scope };
      expect(await call('organization_create', { ...args, params })).toMatchObject({
        status: 'applied', result: { kind: 'role', id: params.id, version: 1 },
      });
    }
    const relations = [['raw', 'lab-leader'], ['lab-leader', 'lab-pm'], ['lab-pm', 'lab-worker']].map(([from, to]) =>
      ({ relationId: from + '/' + to, kind: 'link', from: { kind: 'role', id: from }, to: { kind: 'role', id: to } }));
    expect(await call('organization_update', { target: world, expectedVersion: directory.result.version,
      params: { subject: node, changes: { relations } } })).toMatchObject({ status: 'applied', result: { version: 3 } });
    const revision = await call('revisions_read', { target: world, params: { subject: node, version: 3 } });
    expect(revision.state.values).toMatchObject({ displayName: 'Skill实验室', executionScope: scope, roots, relations });

    const registered = await call('occupancy_register_account', { target: world,
      params: { execution: instance, driverId: 'fixture', configRef: 'demo', authMode: 'subscription' } });
    const leader = role('lab-leader');
    expect(await call('occupancy_select_agent', { target: leader, expectedVersion: 0,
      params: { scope, agent: { execution: instance, driverId: 'fixture' }, loginRef: registered.result.accountRef, occupancyGeneration: 0 } }))
      .toMatchObject({ status: 'applied', result: { role: leader, state: 'selected', occupancyGeneration: 0 } });
    const letter = { ...scope, messageId: 'welcome', conversationId: 'lab-chat', body: '请开始第一项实验。', recipients: [leader] };
    // #18: read the direct conversation returned by the engine.
    const sent = await call('conversation_send', { target: world, params: letter });
    expect(sent).toMatchObject({
      status: 'received', result: { deliveries: [{ recipient: leader, messageId: letter.messageId }] },
    });
    expect(await call('conversation_read', { target: leader, params: { conversationId: sent.result.conversationId } })).toMatchObject({
      entries: [{
        kind: 'message',
        mailState: 'inFlight',
        deliveries: [{ recipient: leader, messageId: letter.messageId }],
        value: { ...letter, conversationId: 'direct/["lab-leader","raw"]', sender: { kind: 'role', subjectId: 'raw' } },
      }],
    });
  } finally {
    db.close();
  }
});
