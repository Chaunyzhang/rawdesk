import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, issueSessionToken, sessionDigest, type sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { CreateWorldRequest, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { RoundRef } from '@rawdesk/contracts/driver';
import { asMember, directConversation, roleOwnerReplyHint } from '@rawdesk/conversations/members';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { worldAddressFor } from '@rawdesk/organization/preset';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport } from '../../../src/execution/intervene.js';
import { prepareMailWake, put, roleWorkspace } from '../../../src/execution/wake.js';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { createSessionTools, sessionHttpReply } from '../../../src/mcp/server.js';
import { groups, worldSessions } from '../../../src/runtime/readers.js';
import { readWorldView } from '../../../src/runtime/world-views.js';
import { mailHandlers } from '../../../src/server.js';

const EXPECTED_HINT = '给老板的话直接写在这一轮的回复里';
const EXPECTED_TOOL_SENTENCE = '给老板的话直接写在这一轮的回复里，不要用这个工具。';

function dbSnapshot(db: DatabaseSync) {
  const count = (table: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  return {
    commitSequence: watermark(db),
    currentRows: count('current_rows'),
    commandReceipts: count('command_receipts'),
    events: count('events'),
    memoryMap: count('memory_message_map'),
    memoryPending: count('memory_pending_sources'),
    activityEvents: count('activity_events'),
  };
}

function setupMcpWorld() {
  const instance = { deviceId: 'host', instanceId: 'engine' };
  const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };
  const seed: CreateWorldRequest = {
    protocolMajor: 1, method: 'organization.create', commandId: 'setup',
    target: instance, params: { presetId: 'default', workspace },
  };
  const world = worldAddressFor(seed, owner);
  const role = (roleId: string): RoleAddress => ({ ...world, roleId });
  const db = openWorldDatabase({ path: ':memory:', world });
  const writer = worldTransactions(db, world, checkSessionWrite);
  const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
  const mail = mailHandlers(presets, world);
  expect(execute(writer, seed, owner, mail('organization.create')).status).toBe('applied');

  const raw = role('raw'), pm = role('lab-pm');
  const scope = { scope: 'node' as const, worldId: world.worldId, scopeId: 'lab' };
  const unused = (): never => { throw new Error('Unexpected assignment service'); };
  const commands = {
    ...worldMutations(db, mail, caller => caller.principal === 'owner'),
    ...assignmentHandlers({ settingsFor: unused, artifacts: { registered: unused }, sessions: { revoke: unused } }),
    ...accountHandlers({}),
  };
  type Handler = (wire: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
  const handlers = new Map<string, Handler>(Object.entries(commands).map(([method, handler]) =>
    [method, async (wire, caller) => execute(writer, wire, caller, handler)]));
  const rows = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = {
    world,
    readRow(ref: { domain: string; id: string }) {
      const row = rows.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    },
  };
  for (const method of ['conversation.read', 'revisions.read']) {
    handlers.set(method, async (request, caller) => readWorldView(db, reader, { request, caller, trustedOwner: false }));
  }

  function grantSession(who: RoleAddress, round = { occupancyGeneration: 1, sessionId: who.roleId }) {
    const issued = issueSessionToken({
      role: who, execution: instance, sessionId: round.sessionId, occupancyGeneration: round.occupancyGeneration,
      scope: 'world', worldId: world.worldId, tree: { treeId: who.roleId, launchId: who.roleId, treeGeneration: 1 },
    });
    writer.commit({ ...seed, commandId: 'session-' + who.roleId + '-' + round.occupancyGeneration }, owner, tx => {
      tx.apply(issued.changes);
      return { commandId: 'session-' + who.roleId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    return issued.secret;
  }

  const tools = createSessionTools(groups, handlers);
  const sessions = worldSessions(db);
  let seq = 0;
  async function rpc(secret: string, method: string, params: unknown) {
    const id = ++seq;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const http = 'POST /' + secret + ' HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
    const response = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'mcp-' + id },
      path => sessions.authenticate(sessionDigest(path), instance));
    const [status, json] = Buffer.from(response, 'base64').toString().split('\r\n\r\n');
    expect(status).toMatch(/^HTTP\/1\.1 200/);
    const reply = JSON.parse(json!);
    expect(reply, JSON.stringify(reply)).toMatchObject({ id, jsonrpc: '2.0', result: expect.any(Object) });
    return reply.result as { tools?: Array<{ name: string; description: string }>; isError?: boolean; content?: Array<{ text: string }> };
  }

  async function callTool(secret: string, name: string, args: object, isError = false) {
    const result = await rpc(secret, 'tools/call', { name, arguments: args });
    const payload = JSON.parse(result.content![0]!.text);
    expect(Boolean(result.isError), JSON.stringify(payload)).toBe(isError);
    return payload;
  }

  const readConversation = (viewer: RoleAddress | 'owner', conversationId: string, trustedOwner: boolean) =>
    readWorldView(db, reader, {
      request: { protocolMajor: 1, commandId: randomUUID(), method: 'conversation.read', target: viewer === 'owner' ? raw : viewer, params: { conversationId } },
      caller: viewer === 'owner' ? owner : { ...owner, principal: 'role', subjectId: viewer.roleId },
      trustedOwner,
    }) as { entries: Array<{ kind: string; value: Record<string, unknown> }> };

  const write = <T>(run: (tx: WriteTransaction) => T): T => {
    let out!: T;
    writer.commit({ protocolMajor: 1, commandId: randomUUID(), method: 'fixture.write', target: world, params: {} }, owner, tx => {
      out = run(tx);
      return { commandId: 'fixture', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    return out;
  };

  return {
    db, instance, owner, workspace, world, raw, pm, scope, writer, commands, role,
    grantSession, rpc, callTool, readConversation, write,
  };
}

it('publishes the updated conversation_send description verbatim and enforces directConversation rejection', async () => {
  const f = setupMcpWorld();
  try {
    const rawSecret = f.grantSession(f.raw);
    const list = await f.rpc(rawSecret, 'tools/list', {});
    const sendTool = list.tools!.find(t => t.name === 'conversation_send');
    expect(sendTool).toBeDefined();
    expect(sendTool!.description).not.toContain('给老板传话填 recipients=[]');
    expect(sendTool!.description).toContain(EXPECTED_TOOL_SENTENCE);
    expect(sendTool!.description).toContain('给其他岗位（含叫醒你的岗位）传结果也用这个工具。本轮回复只进你和老板的对话。');

    expect(roleOwnerReplyHint).toBe(EXPECTED_HINT);
    expect(() => directConversation({ ...f.world, kind: 'role', subjectId: 'raw' }, [], undefined, () => undefined))
      .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.recipients', hint: EXPECTED_HINT }));
    expect(directConversation({ ...f.world, kind: 'role', subjectId: 'raw' }, [f.pm], 'owner/raw', () => undefined))
      .toBe('direct/["lab-pm","raw"]');
    expect(directConversation({ ...f.world, kind: 'owner', subjectId: 'owner' }, [], 'owner/raw', () => undefined))
      .toBe('owner/raw');
  } finally {
    f.db.close();
  }
});

it('rejects role conversation_send to owner via real MCP with zero writes while keeping valid routes working', async () => {
  const f = setupMcpWorld();
  try {
    const rawSecret = f.grantSession(f.raw);
    const node = { kind: 'node', id: 'lab' };
    expect(await f.callTool(rawSecret, 'organization_create', {
      target: f.world, expectedVersion: 0, params: { ...node, displayName: '实验室', executionScope: f.scope },
    })).toMatchObject({ status: 'applied' });
    const folder = { ...f.workspace, relativePath: 'lab' };
    expect(await f.callTool(rawSecret, 'organization_update', {
      target: f.world, expectedVersion: 1,
      params: { subject: node, changes: { roots: { preferredRoot: folder, roots: [{ kind: 'folder', workspace: folder }] } } },
    })).toMatchObject({ status: 'applied' });
    expect(await f.callTool(rawSecret, 'organization_create', {
      target: f.world, expectedVersion: 0, params: { kind: 'role', id: f.pm.roleId, displayName: 'PM', executionScope: f.scope },
    })).toMatchObject({ status: 'applied' });

    const before = dbSnapshot(f.db);
    expect(before.commitSequence).toBeGreaterThan(0);

    // 1. Role with empty recipients (omitted conversationId, owner/raw, and expectedVersion=0).
    for (const [label, extra] of [
      ['omitted', {}],
      ['owner-conv', { conversationId: 'owner/raw' }],
      ['expected-version', { conversationId: 'owner/raw', expectedVersion: 0 }],
    ] as const) {
      const { expectedVersion, ...conv } = extra as { conversationId?: string; expectedVersion?: number };
      const failed = await f.callTool(rawSecret, 'conversation_send', {
        commandId: 'cmd-' + label,
        target: f.world,
        ...(expectedVersion !== undefined && { expectedVersion }),
        params: { messageId: 'reusable-msg', body: '给老板的汇报', recipients: [], ...conv },
      }, true);
      expect(failed).toMatchObject({
        commandId: 'cmd-' + label,
        status: 'failed',
        error: { code: 'INVALID_ARGUMENT', location: 'params.recipients', retry: 'correctInput' },
        hint: EXPECTED_HINT,
      });
    }

    // 2. Role targeting its own owner/<roleId> conversation even with non-empty recipients.
    const selfOwnerConv = await f.callTool(rawSecret, 'conversation_send', {
      commandId: 'cmd-own-conv',
      target: f.world,
      params: { messageId: 'reusable-msg', body: '带错会话号', conversationId: 'owner/raw', recipients: [f.pm] },
    }, true);
    expect(selfOwnerConv).toMatchObject({
      commandId: 'cmd-own-conv',
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.conversationId', retry: 'correctInput' },
      hint: EXPECTED_HINT,
    });

    // Zero DB writes, zero commitSequence advance, zero messages in owner/raw.
    expect(dbSnapshot(f.db)).toEqual(before);
    expect(f.readConversation('owner', 'owner/raw', true).entries).toEqual([]);
    const ownerConvViaMcp = await f.callTool(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: 'owner/raw' },
    });
    expect(ownerConvViaMcp.entries).toEqual([]);

    // 3. Reusing the exact messageId on a valid route succeeds (was never reserved).
    const roleToRole = await f.callTool(rawSecret, 'conversation_send', {
      commandId: 'cmd-role-to-role',
      target: f.world,
      params: { messageId: 'reusable-msg', body: '请 PM 接手', recipients: [f.pm] },
    });
    expect(roleToRole).toMatchObject({
      status: 'received',
      result: { conversationId: 'direct/["lab-pm","raw"]', deliveries: [{ recipient: f.pm }] },
    });

    // 4. Owner conversation.send (both addressed to role and with recipients: [] on explicit conversation) still succeeds.
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'owner-to-raw', method: 'conversation.send', target: f.world,
      params: { conversationId: 'owner/raw', messageId: 'owner-msg-1', body: '老板发话', recipients: [f.raw], workspace: f.workspace },
    }, f.owner, f.commands['conversation.send'])).toMatchObject({ status: 'received', result: { conversationId: 'owner/raw' } });

    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'owner-empty', method: 'conversation.send', target: f.world,
      params: { conversationId: 'owner/raw', messageId: 'owner-msg-2', body: '老板备注', recipients: [], workspace: f.workspace },
    }, f.owner, f.commands['conversation.send'])).toMatchObject({
      status: 'received', result: { conversationId: 'owner/raw', deliveries: [] },
    });

    // 5. Group post (kind: 'post') and assignments.dispatch (even with owner/raw hint) still succeed.
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'open-jury', method: 'conversation.open', target: f.world,
      params: { conversationId: 'jury', members: [{ ...f.world, kind: 'owner', subjectId: 'owner' }, asMember(f.raw), asMember(f.pm)], collector: asMember(f.pm) },
    }, f.owner, f.commands['conversation.open'])).toMatchObject({ status: 'applied' });

    const groupPost = await f.callTool(rawSecret, 'conversation_send', {
      commandId: 'cmd-group-post',
      target: f.world,
      params: { kind: 'post', conversationId: 'jury', messageId: 'group-msg-1', body: '群内同步进度', mentions: [f.pm] },
    });
    expect(groupPost).toMatchObject({ status: 'received', result: { conversationId: 'jury' } });

    const dispatch = await f.callTool(rawSecret, 'assignments_dispatch', {
      commandId: 'cmd-dispatch',
      target: f.raw,
      params: { ...f.scope, offeredTo: f.pm, conversationId: 'owner/raw', messageId: 'disp-msg-1', body: '请处理派单', workspace: f.workspace },
    });
    expect(dispatch).toMatchObject({ status: 'applied' });
    expect(f.readConversation(f.pm, 'direct/["lab-pm","raw"]', false).entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'message', value: expect.objectContaining({ messageId: 'disp-msg-1' }) })]),
    );
  } finally {
    f.db.close();
  }
});

it('reproduces #26 so owner conversation receives only one roundReply after rejected conversation_send attempts', async () => {
  const f = setupMcpWorld();
  try {
    const ownerCmd = execute(f.writer, {
      protocolMajor: 1, commandId: 'owner-ask', method: 'conversation.send', target: f.world,
      params: { conversationId: 'owner/raw', messageId: 'owner-ask-msg', body: '请核对附件后直接给我结果。', recipients: [f.raw], workspace: f.workspace },
    }, f.owner, f.commands['conversation.send']);
    expect(ownerCmd).toMatchObject({ status: 'received' });

    const budget = createBudgetPort();
    const round: RoundRef = { role: f.raw, occupancyGeneration: 1, sessionId: 'raw-sess', attemptId: 'att-1', roundId: 'att-1' };
    const tree = { treeId: f.raw.roleId, launchId: f.raw.roleId, treeGeneration: 1 };
    const link = { local: f.instance, peer: f.instance, engineLaunchId: 'engine', connectionGeneration: 1 };
    const header = (requestId: string) => ({
      sender: f.instance, receiver: f.instance, protocolMajor: 1, requestId,
      engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration,
    });
    const vendorTarget = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
    const scope = { scope: 'world' as const, worldId: f.world.worldId };

    f.write(tx => {
      const occVersion = tx.readRow({ domain: 'occupancy.current', id: f.raw.roleId })?.version ?? 0;
      tx.apply(assignOccupant(tx, f.raw, {
        execution: f.instance, sessionId: round.sessionId, driverVersion: 'sdk', settingsVersion: 'settings',
        grantVersion: 0, relationVersion: 1, ruleVersion: 1, accountConfigVersion: 'cfg', accountRef: 'account',
        ...scope, model: 'model', accountWindowIds: [],
      }, occVersion));
      const intent = prepareMailWake(f.db, tx, budget, {
        round, tree, workspace: roleWorkspace(f.db, tx, f.raw, scope), credentialRefs: [],
        estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 500, windows: [],
          basis: { kind: 'estimated', sourceRef: 'estimate', observedAtMs: 1 } },
      })!;
      expect(intent.messageIds).toEqual(['owner-ask-msg']);
    });

    const rawSecret = f.grantSession(f.raw, { occupancyGeneration: 1, sessionId: round.sessionId });
    f.write(tx => {
      const challenge = { kind: 'tree.challenge' as const, challenge: 'nonce', tree, header: header('open') };
      const frame = takeOpen(tx, round.attemptId, link, challenge, 'build')!;
      consumeOpenPermit(tx, budget, frame.permit);
      confirmTree(tx, round.attemptId, link, {
        kind: 'tree.identity', tree, header: header('open'), challenge: 'nonce', bootId: 'boot',
        executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
        proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 },
      });
      ingestInterventionReport(f.db, tx, budget, link, tree, {
        kind: 'driver.consumed', header: header('consumed'), target: vendorTarget,
        messageIds: ['owner-ask-msg'], vendorRequestId: 'open-1', evidenceRef: 'echo',
      });
    });

    // Mock agent first tries both disallowed conversation_send shapes to talk to owner.
    const try1 = await f.callTool(rawSecret, 'conversation_send', {
      commandId: 'agent-dup-1', target: f.world,
      params: { messageId: 'dup-1', body: '核对完成，没有问题。', recipients: [] },
    }, true);
    expect(try1).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' }, hint: EXPECTED_HINT });

    const try2 = await f.callTool(rawSecret, 'conversation_send', {
      commandId: 'agent-dup-2', target: f.world,
      params: { messageId: 'dup-2', conversationId: 'owner/raw', body: '核对完成，没有问题。', recipients: [] },
    }, true);
    expect(try2).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' }, hint: EXPECTED_HINT });

    // Agent falls back to ending the round normally with finalText.
    f.write(tx => ingestInterventionReport(f.db, tx, budget, link, tree, {
      kind: 'driver.terminal', header: header('terminal'), target: vendorTarget,
      sourceRef: 'term-src', state: 'completed', finalText: '核对完成，没有问题。',
    }));

    const entries = f.readConversation('owner', 'owner/raw', true).entries;
    const roleMessages = entries.filter(e => e.kind === 'message' && (e.value.sender as { kind?: string })?.kind === 'role');
    const roundReplies = entries.filter(e => e.kind === 'roundReply');
    expect(roleMessages).toEqual([]);
    expect(roundReplies).toHaveLength(1);
    expect(roundReplies[0]!.value).toMatchObject({
      conversationId: 'owner/raw', body: '核对完成，没有问题。',
    });
    const finalEvidence = f.write(tx => tx.readRow({
      domain: 'execution.finalEvidence',
      id: JSON.stringify([round.attemptId, 'reply', 'term-src', null]),
    })?.value);
    expect(finalEvidence).toMatchObject({
      conversationId: 'owner/raw', body: '核对完成，没有问题。', causeId: 'owner-ask-msg',
    });
  } finally {
    f.db.close();
  }
});
