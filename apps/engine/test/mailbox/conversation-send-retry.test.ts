import { expect, it } from 'vitest';
import { assignmentHandlers, workViews, type PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, issueSessionToken, sessionDigest, type sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { CreateWorldRequest, RoleAddress, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import { peerOutboxKey, sameWorld, type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { AssignmentView, RemoteAssignmentRef } from '@rawdesk/contracts/work';
import { asMember } from '@rawdesk/conversations/members';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { worldAddressFor } from '@rawdesk/organization/world';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { worldPeerMail } from '../../src/execution/peer-receive.js';
import { worldMutations } from '../../src/execution/world-commands.js';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { groups, worldSessions } from '../../src/runtime/readers.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { mailHandlers } from '../../src/server.js';
import { borrowMemoryWorldDb } from '../support/db-pool.js';

function setupMcpWorld(instance = { deviceId: 'host', instanceId: 'engine' }, peerTarget?: WorldAddress) {
  const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };
  const seed: CreateWorldRequest = {
    protocolMajor: 1, method: 'organization.create', commandId: 'setup',
    target: instance, params: { workspace },
  };
  const world = worldAddressFor(seed, owner);
  const role = (roleId: string): RoleAddress => ({ ...world, roleId });
  const db = borrowMemoryWorldDb(world).db;
  const writer = worldTransactions(db, world, checkSessionWrite);
  const mail = mailHandlers(world);
  expect(execute(writer, seed, owner, mail('organization.create')).status).toBe('applied');

  const raw = role('raw');
  const pm = role('lab-pm');
  const scope = { scope: 'node' as const, worldId: world.worldId, scopeId: 'lab' };
  const commit = worldCommit(writer, world, owner);
  const peerMailbox = worldPeerMail(db, world, writer, commit);
  const peerMail: PeerMailServices | undefined = peerTarget
    ? {
        index: peerMailbox.index,
        route: (tx, destination) => (sameWorld(destination, peerTarget)
          ? { source: tx.world, sourceGeneration: 1, target: peerTarget }
          : undefined),
      }
    : undefined;

  const unused = (): never => { throw new Error('Unexpected assignment service'); };
  const commands = {
    ...worldMutations(db, mail, caller => caller.principal === 'owner', peerMail),
    ...assignmentHandlers({
      settingsFor: unused,
      artifacts: { registered: unused },
      sessions: { revoke: unused },
      ...(peerMail && { peerMail }),
    }),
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
  for (const method of ['conversation.read', 'conversation.deliveryStatus', 'inbox.read']) {
    handlers.set(method, async (request, caller) =>
      readWorldView(db, reader, { request, caller, trustedOwner: false }));
  }
  handlers.set('assignments.read', async request => {
    const id = String((request.params as { assignmentId?: string }).assignmentId);
    const snapshotRows = db.prepare('SELECT domain, id, version, value_json FROM current_rows ORDER BY commit_sequence, id').all()
      .map(row => ({
        ref: { domain: String(row.domain), id: String(row.id) },
        row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
      }));
    return workViews({ watermark: watermark(db), rows: snapshotRows }, () => undefined)['assignments.read']({
      ...request,
      params: { assignmentId: id },
    } as Parameters<ReturnType<typeof workViews>['assignments.read']>[0]);
  });

  function grantSession(who: RoleAddress) {
    const sessionId = who.roleId + '-session';
    const issued = issueSessionToken({
      role: who, execution: instance, sessionId, occupancyGeneration: 1,
      scope: 'world', worldId: world.worldId, tree: { treeId: who.roleId, launchId: who.roleId, treeGeneration: 1 },
    });
    writer.commit({ ...seed, commandId: 'session-' + who.roleId }, owner, tx => {
      const occVersion = tx.readRow({ domain: 'occupancy.current', id: who.roleId })?.version ?? 0;
      tx.apply(assignOccupant(tx, who, {
        execution: instance, sessionId, driverVersion: 'sdk', settingsVersion: 'settings',
        grantVersion: 0, relationVersion: 1, ruleVersion: 1, accountConfigVersion: 'cfg', accountRef: 'account',
        scope: 'world', worldId: world.worldId, model: 'model', accountWindowIds: [],
      }, occVersion));
      tx.apply(issued.changes);
      return { commandId: 'session-' + who.roleId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    return issued.secret;
  }

  const tools = createSessionTools(groups, handlers);
  const sessions = worldSessions(db);
  let seq = 0;

  async function callMcp(secret: string, name: string, args: object, isError = false, commandId?: string) {
    const id = ++seq;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const http = 'POST /' + secret + ' HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
    const response = await sessionHttpReply(tools, {
      bytesBase64: Buffer.from(http).toString('base64'),
      commandId: commandId ?? ('mcp-' + id),
    }, path => sessions.authenticate(sessionDigest(path), instance));
    const [status, json] = Buffer.from(response, 'base64').toString().split('\r\n\r\n');
    expect(status).toMatch(/^HTTP\/1\.1 200/);
    const reply = JSON.parse(json!) as {
      id: number;
      jsonrpc: string;
      error?: { code: number; message: string };
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    expect(reply.error, JSON.stringify(reply)).toBeUndefined();
    expect(reply.result, JSON.stringify(reply)).toBeDefined();
    const payload = JSON.parse(reply.result!.content![0]!.text);
    expect(Boolean(reply.result!.isError), JSON.stringify(payload)).toBe(isError);
    return payload;
  }

  async function seedNodeAndRoles() {
    const rawSecret = grantSession(raw);
    const node = { kind: 'node', id: 'lab' };
    expect(await callMcp(rawSecret, 'organization_create', {
      target: world, expectedVersion: 0,
      params: { ...node, carriesBudget: true, carriesCredentials: true, displayName: '实验室', executionScope: scope },
    })).toMatchObject({ status: 'applied' });
    const folder = { ...workspace, relativePath: 'lab' };
    expect(await callMcp(rawSecret, 'organization_update', {
      target: world, expectedVersion: 1,
      params: { subject: node, changes: { roots: { preferredRoot: folder, roots: [{ kind: 'folder', workspace: folder }] } } },
    })).toMatchObject({ status: 'applied' });
    expect(await callMcp(rawSecret, 'organization_create', {
      target: world, expectedVersion: 0,
      params: { kind: 'role', id: pm.roleId, displayName: 'PM', executionScope: scope },
    })).toMatchObject({ status: 'applied' });
    const pmSecret = grantSession(pm);
    return { rawSecret, pmSecret };
  }

  return { db, owner, workspace, world, raw, pm, scope, writer, commands, peerMailbox, grantSession, callMcp, seedNodeAndRoles };
}

it('routes replies by authenticated recipient and preserves the first message through multiple replies', async () => {
  const desk = setupMcpWorld();
  try {
    const { rawSecret, pmSecret } = await desk.seedNodeAndRoles();
    await desk.callMcp(rawSecret, 'conversation_send', { params: { recipients: [desk.pm], ask: true, messageId: 'first', body: '进度？' } });
    const reply = { messageId: 'second', body: '已完成', replyToMessageId: 'first' };
    expect(await desk.callMcp(rawSecret, 'conversation_send', { params: reply }, true)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    await desk.callMcp(pmSecret, 'conversation_send', { params: { ...reply, sender: asMember(desk.raw), recipients: [desk.pm],
      threadId: 'fake', causeKind: 'assignment', causeId: 'fake', conversationId: 'fake' } });
    await desk.callMcp(rawSecret, 'conversation_send', { params: { messageId: 'third', body: '好', replyToMessageId: 'second' } });
    const page = await desk.callMcp(rawSecret, 'conversation_read', { target: desk.raw, params: {} });
    expect(page.entries).toMatchObject([
      { value: { messageId: 'first', threadId: 'first', askStatus: 'answered' } },
      { value: { ...reply, threadId: 'first', sender: asMember(desk.pm), recipients: [desk.raw], causeKind: 'message', causeId: 'first' } },
      { value: { messageId: 'third', threadId: 'first', causeId: 'second' } },
    ]);
    expect(page.entries[1].value).not.toHaveProperty('askStatus');
  } finally { desk.db.close(); }
});

it('closes a pending ask when its recipient is archived and leaves ordinary mail unmarked', async () => {
  const desk = setupMcpWorld();
  try {
    const { rawSecret } = await desk.seedNodeAndRoles();
    const mail = { recipients: [desk.pm], body: '进度？' };
    await desk.callMcp(rawSecret, 'conversation_send', { params: { ...mail, ask: true, messageId: 'question' } });
    await desk.callMcp(rawSecret, 'conversation_send', { params: { ...mail, messageId: 'note' } });
    await desk.callMcp(rawSecret, 'organization_archive', { target: desk.world, expectedVersion: 1,
      params: { subject: { kind: 'role', id: desk.pm.roleId } } });
    const page = await desk.callMcp(rawSecret, 'conversation_read', { target: desk.raw, params: {} });
    expect(page.entries[0].value).toMatchObject({ messageId: 'question', askStatus: 'closed' });
    expect(page.entries[1].value).not.toHaveProperty('askStatus');
  } finally { desk.db.close(); }
});

it('closes an outstanding assignment question on delivery without treating an unrelated delivery as its answer', async () => {
  const desk = setupMcpWorld();
  try {
    const { rawSecret, pmSecret } = await desk.seedNodeAndRoles();
    expect(await desk.callMcp(rawSecret, 'conversation_send', { params: { messageId: 'orphan', body: '进度？', recipients: [desk.pm],
      ask: true, causeKind: 'assignment', causeId: 'unknown' } }, true)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    const dispatch = await desk.callMcp(rawSecret, 'assignments_dispatch', {
      params: { offeredTo: desk.pm, messageId: 'order', body: '核对', workspace: desk.workspace },
    });
    const assignmentId = dispatch.result.assignment.assignmentId;
    await desk.callMcp(pmSecret, 'assignments_claim', { expectedVersion: 1, params: { assignmentId } });
    await desk.callMcp(rawSecret, 'conversation_send', { params: { messageId: 'question', body: '进度？', recipients: [desk.pm],
      ask: true, causeKind: 'assignment', causeId: assignmentId } });
    await desk.callMcp(pmSecret, 'assignments_deliver', { params: { assignmentId, messageId: 'done', body: '完成', artifacts: [] } });
    const page = await desk.callMcp(rawSecret, 'conversation_read', { target: desk.raw, params: {} });
    expect(page.entries[1].value).toMatchObject({ messageId: 'question', askStatus: 'closed' });
  } finally { desk.db.close(); }
});

it('returns WRITE_CONFLICT CommandError via MCP when conversation_send reuses messageId across different commandIds while same commandId stays idempotent', async () => {
  const f = setupMcpWorld();
  try {
    const { rawSecret, pmSecret } = await f.seedNodeAndRoles();
    const args = { params: { messageId: 'direct-msg-1', body: '请开始核对', recipients: [f.pm] } };

    const first = await f.callMcp(rawSecret, 'conversation_send', args, false, 'send-cmd-1');
    expect(first).toMatchObject({
      commandId: 'send-cmd-1',
      status: 'received',
      result: {
        conversationId: 'direct/["lab-pm","raw"]',
        messageId: 'direct-msg-1',
        deliveries: [{ recipient: f.pm }],
      },
    });
    const seqAfterFirst = watermark(f.db);
    const convAfterFirst = await f.callMcp(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: 'direct/["lab-pm","raw"]' },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(convAfterFirst.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['direct-msg-1']);
    const deliveryAfterFirst = await f.callMcp(pmSecret, 'conversation_delivery_status', {
      target: f.pm, params: { commandId: 'send-cmd-1' },
    }) as { messages: Array<{ message: { messageId: string } }> };
    expect(deliveryAfterFirst.messages.map(m => m.message.messageId)).toEqual(['direct-msg-1']);

    // Same commandId retry is idempotent and returns the original receipt.
    expect(await f.callMcp(rawSecret, 'conversation_send', args, false, 'send-cmd-1')).toEqual(first);
    expect(watermark(f.db)).toBe(seqAfterFirst);

    // Different commandId reusing the same messageId returns explicit WRITE_CONFLICT CommandError (not -32603).
    const retry = await f.callMcp(rawSecret, 'conversation_send', args, true, 'send-cmd-2');
    expect(retry).toEqual({
      commandId: 'send-cmd-2',
      status: 'failed',
      error: {
        code: 'WRITE_CONFLICT',
        location: 'conversations.message/direct-msg-1',
        retry: 'reconcileFirst',
        correlationId: 'send-cmd-2',
      },
    });
    expect(watermark(f.db)).toBe(seqAfterFirst);
    const convAfterRetry = await f.callMcp(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: 'direct/["lab-pm","raw"]' },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(convAfterRetry.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['direct-msg-1']);
    const conflictedDelivery = await f.callMcp(pmSecret, 'conversation_delivery_status', {
      target: f.pm, params: { commandId: 'send-cmd-2' },
    }) as { messages: unknown[] };
    expect(conflictedDelivery.messages).toEqual([]);
  } finally {
    f.db.close();
  }
});

it('returns WRITE_CONFLICT CommandError via MCP for group posts reusing messageId and preserves idempotent retry', async () => {
  const f = setupMcpWorld();
  try {
    const { rawSecret } = await f.seedNodeAndRoles();
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'open-group', method: 'conversation.open', target: f.world,
      params: { conversationId: 'crew', members: [asMember(f.raw), asMember(f.pm)] },
    }, f.owner, f.commands['conversation.open'])).toMatchObject({ status: 'applied' });

    const args = {
      target: f.world,
      params: { kind: 'post', conversationId: 'crew', messageId: 'group-msg-1', body: '同步进展', mentions: [f.pm] },
    };
    const first = await f.callMcp(rawSecret, 'conversation_send', args, false, 'post-cmd-1');
    expect(first).toMatchObject({
      commandId: 'post-cmd-1',
      status: 'received',
      result: { conversationId: 'crew', messageId: 'group-msg-1', deliveries: [{ recipient: f.pm }] },
    });
    const seqAfterFirst = watermark(f.db);

    expect(await f.callMcp(rawSecret, 'conversation_send', args, false, 'post-cmd-1')).toEqual(first);
    expect(await f.callMcp(rawSecret, 'conversation_send', args, true, 'post-cmd-2')).toEqual({
      commandId: 'post-cmd-2',
      status: 'failed',
      error: {
        code: 'WRITE_CONFLICT',
        location: 'conversations.message/group-msg-1',
        retry: 'reconcileFirst',
        correlationId: 'post-cmd-2',
      },
    });
    expect(watermark(f.db)).toBe(seqAfterFirst);
    const crew = await f.callMcp(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: 'crew' },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(crew.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['group-msg-1']);
  } finally {
    f.db.close();
  }
});

it('returns WRITE_CONFLICT CommandError via MCP when cross-world conversation_send reuses messageId with different commandId and stays idempotent on same commandId', async () => {
  const peerWorld: WorldAddress = { deviceId: 'peer-host', instanceId: 'peer-engine', worldId: 'peer-studio' };
  const peerRole: RoleAddress = { ...peerWorld, roleId: 'peer-pm' };
  const f = setupMcpWorld(undefined, peerWorld);
  try {
    const { rawSecret, pmSecret } = await f.seedNodeAndRoles();

    // 1. Cross-world mail that also wakes a local participant (hits peerLetter's recordDelivery path).
    const mixedArgs = {
      target: f.world,
      params: {
        destination: peerWorld,
        message: {
          conversationId: 'shared-crew',
          messageId: 'peer-msg-local-wake',
          body: '跨机同步并叫醒本机成员',
          recipients: [peerRole, f.pm],
          mentions: [f.pm],
          workspace: f.workspace,
        },
      },
    };
    const firstMixed = await f.callMcp(rawSecret, 'conversation_send', mixedArgs, false, 'peer-cmd-1');
    expect(firstMixed).toMatchObject({
      commandId: 'peer-cmd-1',
      status: 'received',
      result: { source: f.world, target: peerWorld, commandId: 'peer-cmd-1', sourceSequence: 1 },
    });
    const seqAfterMixed = watermark(f.db);
    const mixedStatus = await f.callMcp(pmSecret, 'conversation_delivery_status', {
      target: f.pm, params: { commandId: 'peer-cmd-1' },
    }) as { messages: unknown[]; peerDeliveries?: unknown[] };
    expect(mixedStatus.messages).toHaveLength(1);
    expect(mixedStatus.peerDeliveries).toHaveLength(1);

    // Same commandId returns original receipt without enqueuing a second outbox record.
    expect(await f.callMcp(rawSecret, 'conversation_send', mixedArgs, false, 'peer-cmd-1')).toEqual(firstMixed);
    expect(watermark(f.db)).toBe(seqAfterMixed);
    expect((await f.callMcp(rawSecret, 'conversation_delivery_status', {
      target: f.raw, params: { commandId: 'peer-cmd-1' },
    }) as { peerDeliveries: unknown[] }).peerDeliveries).toHaveLength(1);

    // Different commandId reusing messageId fails cleanly with WRITE_CONFLICT CommandError (not -32603).
    expect(await f.callMcp(rawSecret, 'conversation_send', mixedArgs, true, 'peer-cmd-2')).toEqual({
      commandId: 'peer-cmd-2',
      status: 'failed',
      error: {
        code: 'WRITE_CONFLICT',
        location: 'conversations.message/peer-msg-local-wake',
        retry: 'reconcileFirst',
        correlationId: 'peer-cmd-2',
      },
    });
    expect(watermark(f.db)).toBe(seqAfterMixed);
    const conflictedMixed = await f.callMcp(pmSecret, 'conversation_delivery_status', {
      target: f.pm, params: { commandId: 'peer-cmd-2' },
    }) as { messages: unknown[]; peerDeliveries?: unknown[] };
    expect(conflictedMixed.messages).toEqual([]);
    expect(conflictedMixed.peerDeliveries).toBeUndefined();
    const sharedCrew = await f.callMcp(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: 'shared-crew' },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(sharedCrew.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['peer-msg-local-wake']);

    // 2. Cross-world mail with remote-only recipient also rejects duplicate messageId under a new commandId.
    const remoteOnlyArgs = {
      target: f.world,
      params: {
        destination: peerWorld,
        message: {
          conversationId: 'shared-crew',
          messageId: 'peer-msg-remote-only',
          body: '仅发往远端',
          recipients: [peerRole],
          workspace: f.workspace,
        },
      },
    };
    const firstRemote = await f.callMcp(rawSecret, 'conversation_send', remoteOnlyArgs, false, 'peer-remote-1');
    expect(firstRemote).toMatchObject({ status: 'received', result: { sourceSequence: 2 } });
    expect(await f.callMcp(rawSecret, 'conversation_send', remoteOnlyArgs, false, 'peer-remote-1')).toEqual(firstRemote);
    expect(await f.callMcp(rawSecret, 'conversation_send', remoteOnlyArgs, true, 'peer-remote-2')).toEqual({
      commandId: 'peer-remote-2',
      status: 'failed',
      error: {
        code: 'WRITE_CONFLICT',
        location: 'conversations.message/peer-msg-remote-only',
        retry: 'reconcileFirst',
        correlationId: 'peer-remote-2',
      },
    });
  } finally {
    f.db.close();
  }
});

function createPeerWorldAddress(peerInstance = { deviceId: 'peer-host', instanceId: 'peer-engine' }) {
  const peerOwner: AuthenticatedCaller = { source: peerInstance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  return worldAddressFor({
    protocolMajor: 1, method: 'organization.create', commandId: 'setup',
    target: peerInstance, params: { workspace: { ownerDeviceId: peerInstance.deviceId, rootId: 'studio', relativePath: '.' } },
  }, peerOwner);
}

it('returns WRITE_CONFLICT on owner intervention reusing messageId across commandIds while staying idempotent on replay', async () => {
  const f = setupMcpWorld();
  try {
    const { rawSecret } = await f.seedNodeAndRoles();
    const ownerSend = {
      protocolMajor: 1 as const, method: 'conversation.send' as const, target: f.world, commandId: 'owner-int-1',
      params: { conversationId: 'owner/raw', messageId: 'owner-msg-1', body: '老板插话', recipients: [f.raw], workspace: f.workspace },
    };
    const ownerFirst = execute(f.writer, ownerSend, f.owner, f.commands['conversation.send']);
    expect(ownerFirst).toMatchObject({ status: 'received' });
    const seqAfterFirst = watermark(f.db);
    expect(execute(f.writer, ownerSend, f.owner, f.commands['conversation.send'])).toEqual(ownerFirst);
    expect(execute(f.writer, { ...ownerSend, commandId: 'owner-int-2' }, f.owner, f.commands['conversation.send'])).toEqual({
      commandId: 'owner-int-2',
      status: 'failed',
      error: {
        code: 'WRITE_CONFLICT',
        location: 'conversations.message/owner-msg-1',
        retry: 'reconcileFirst',
        correlationId: 'owner-int-2',
      },
    });
    expect(watermark(f.db)).toBe(seqAfterFirst);
    const conv = await f.callMcp(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: 'owner/raw' },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(conv.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['owner-msg-1']);
  } finally {
    f.db.close();
  }
});

it('returns WRITE_CONFLICT via MCP on local assignments_dispatch reusing messageId while keeping replay idempotent', async () => {
  const f = setupMcpWorld();
  try {
    const { rawSecret } = await f.seedNodeAndRoles();
    const dispatchArgs = { params: { offeredTo: f.pm, messageId: 'disp-msg-1', body: '核对稿件', workspace: f.workspace } };
    const dispatched = await f.callMcp(rawSecret, 'assignments_dispatch', dispatchArgs, false, 'disp-1') as {
      result: AssignmentView;
    };
    expect(dispatched).toMatchObject({ status: 'applied' });
    const seqAfterFirst = watermark(f.db);
    expect(await f.callMcp(rawSecret, 'assignments_dispatch', dispatchArgs, false, 'disp-1')).toEqual(dispatched);
    expect(await f.callMcp(rawSecret, 'assignments_dispatch', dispatchArgs, true, 'disp-2')).toMatchObject({
      status: 'failed',
      error: { code: 'WRITE_CONFLICT', location: 'conversations.message/disp-msg-1', retry: 'reconcileFirst' },
    });
    expect(watermark(f.db)).toBe(seqAfterFirst);

    const view = await f.callMcp(rawSecret, 'assignments_read', {
      target: f.raw, params: { assignmentId: dispatched.result.assignment.assignmentId },
    }) as AssignmentView;
    expect(view.deliveries).toEqual([]);
    const conv = await f.callMcp(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: dispatched.result.assignment.origin.conversationId },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(conv.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['disp-msg-1']);
  } finally {
    f.db.close();
  }
});

it('returns WRITE_CONFLICT via MCP on local assignments_deliver reusing messageId while keeping replay idempotent', async () => {
  const f = setupMcpWorld();
  try {
    const { rawSecret, pmSecret } = await f.seedNodeAndRoles();
    const dispatched = await f.callMcp(rawSecret, 'assignments_dispatch', {
      params: { offeredTo: f.pm, messageId: 'disp-msg-local', body: '核对稿件', workspace: f.workspace },
    }, false, 'disp-1') as { result: AssignmentView };
    expect(dispatched).toMatchObject({ status: 'applied' });
    const assignmentId = dispatched.result.assignment.assignmentId;
    expect(await f.callMcp(pmSecret, 'assignments_claim', {
      expectedVersion: 1, params: { assignmentId },
    }, false, 'claim-1')).toMatchObject({ status: 'applied' });

    const deliverArgs = { params: { assignmentId, messageId: 'deliv-msg-1', body: '已交货', artifacts: [] } };
    const delivered = await f.callMcp(pmSecret, 'assignments_deliver', deliverArgs, false, 'deliv-1');
    expect(delivered).toMatchObject({ status: 'applied' });
    const seqAfterFirst = watermark(f.db);
    expect(await f.callMcp(pmSecret, 'assignments_deliver', deliverArgs, false, 'deliv-1')).toEqual(delivered);
    expect(await f.callMcp(pmSecret, 'assignments_deliver', deliverArgs, true, 'deliv-2')).toMatchObject({
      status: 'failed',
      error: { code: 'WRITE_CONFLICT', location: 'conversations.message/deliv-msg-1', retry: 'reconcileFirst' },
    });
    expect(watermark(f.db)).toBe(seqAfterFirst);

    const read = { target: f.pm, params: { assignmentId } };
    const summary = await f.callMcp(pmSecret, 'assignments_read', read);
    expect(summary).toMatchObject({ view: 'summary', deliveries: [{ message: { messageId: 'deliv-msg-1' } }] });
    const view = await f.callMcp(pmSecret, 'tools_call', {
      name: 'assignments_read', ...read, fullResult: true,
    }) as AssignmentView;
    expect(view.deliveries.map(d => d.delivery.mail.messageId)).toEqual(['deliv-msg-1']);
    const conv = await f.callMcp(pmSecret, 'conversation_read', {
      target: f.pm, params: { conversationId: dispatched.result.assignment.origin.conversationId },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(conv.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['disp-msg-local', 'deliv-msg-1']);
  } finally {
    f.db.close();
  }
});

it('returns WRITE_CONFLICT via MCP on cross-world assignments_dispatch reusing messageId while keeping replay idempotent', async () => {
  const peerWorld = createPeerWorldAddress();
  const peerRole: RoleAddress = { ...peerWorld, roleId: 'peer-pm' };
  const f = setupMcpWorld(undefined, peerWorld);
  try {
    const { rawSecret } = await f.seedNodeAndRoles();
    const peerDispatchArgs = {
      params: {
        dispatch: { conversationId: 'remote-proj', offeredTo: peerRole, messageId: 'peer-disp-1', body: '跨机派单', workspace: f.workspace },
      },
    };
    const peerDispatched = await f.callMcp(rawSecret, 'assignments_dispatch', peerDispatchArgs, false, 'pdisp-1') as {
      result: { assignment: { assignmentId: string }; remoteOriginal: RemoteAssignmentRef };
    };
    expect(peerDispatched).toMatchObject({ status: 'received' });
    const seqAfterFirst = watermark(f.db);
    expect(await f.callMcp(rawSecret, 'assignments_dispatch', peerDispatchArgs, false, 'pdisp-1')).toEqual(peerDispatched);
    expect(await f.callMcp(rawSecret, 'assignments_dispatch', peerDispatchArgs, true, 'pdisp-2')).toMatchObject({
      status: 'failed',
      error: { code: 'WRITE_CONFLICT', location: 'conversations.message/peer-disp-1', retry: 'reconcileFirst' },
    });
    expect(watermark(f.db)).toBe(seqAfterFirst);

    const status = await f.callMcp(rawSecret, 'conversation_delivery_status', {
      target: f.raw, params: { commandId: 'pdisp-1' },
    }) as { peerDeliveries: unknown[] };
    expect(status.peerDeliveries).toHaveLength(1);
    const conflictStatus = await f.callMcp(rawSecret, 'conversation_delivery_status', {
      target: f.raw, params: { commandId: 'pdisp-2' },
    }) as { peerDeliveries?: unknown[] };
    expect(conflictStatus.peerDeliveries).toBeUndefined();
    const conv = await f.callMcp(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: 'remote-proj' },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(conv.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['peer-disp-1']);
  } finally {
    f.db.close();
  }
});

it('returns WRITE_CONFLICT via MCP on cross-world assignments_deliver reusing messageId after peer receive while keeping replay idempotent', async () => {
  const peerInstance = { deviceId: 'peer-host', instanceId: 'peer-engine' };
  const peerWorld = createPeerWorldAddress(peerInstance);
  const peerRole: RoleAddress = { ...peerWorld, roleId: 'peer-pm' };
  const f = setupMcpWorld(undefined, peerWorld);
  const peer = setupMcpWorld(peerInstance, f.world);
  try {
    const { rawSecret } = await f.seedNodeAndRoles();
    const peerDispatched = await f.callMcp(rawSecret, 'assignments_dispatch', {
      params: {
        dispatch: { conversationId: 'remote-proj', offeredTo: peerRole, messageId: 'peer-disp-2', body: '跨机派单', workspace: f.workspace },
      },
    }, false, 'pdisp-recv') as {
      result: { assignment: { assignmentId: string }; remoteOriginal: RemoteAssignmentRef };
    };
    expect(peerDispatched).toMatchObject({ status: 'received' });

    const peerB = { ...peer.world, roleId: 'peer-pm' };
    const peerNode = { kind: 'node', id: 'peer-lab' };
    const peerScope = { scope: 'node' as const, worldId: peer.world.worldId, scopeId: 'peer-lab' };
    const peerRawSecret = peer.grantSession({ ...peer.world, roleId: 'raw' });
    expect(await peer.callMcp(peerRawSecret, 'organization_create', {
      target: peer.world, expectedVersion: 0,
      params: { ...peerNode, carriesBudget: true, carriesCredentials: true, displayName: '远端', executionScope: peerScope },
    })).toMatchObject({ status: 'applied' });
    expect(await peer.callMcp(peerRawSecret, 'organization_update', {
      target: peer.world, expectedVersion: 1,
      params: { subject: peerNode, changes: { roots: { preferredRoot: peer.workspace, roots: [{ kind: 'folder', workspace: peer.workspace }] } } },
    })).toMatchObject({ status: 'applied' });
    expect(await peer.callMcp(peerRawSecret, 'organization_create', {
      target: peer.world, expectedVersion: 0,
      params: { kind: 'role', id: 'peer-pm', displayName: 'PeerPM', executionScope: peerScope },
    })).toMatchObject({ status: 'applied' });
    const peerPmSecret = peer.grantSession(peerB);
    const statusView = await f.callMcp(rawSecret, 'conversation_delivery_status', {
      target: f.raw, params: { commandId: 'pdisp-recv' },
    }) as { peerDeliveries: [{ mail: PeerMailRecord }] };
    const outbox = statusView.peerDeliveries[0].mail;
    const link = { source: f.world, target: peer.world, sourceGeneration: 1, connectionGeneration: 1 };
    await peer.peerMailbox.receive(link, f.peerMailbox.prepare(link, peerOutboxKey(outbox))!);

    const peerDeliverArgs = {
      params: {
        original: peerDispatched.result.remoteOriginal,
        delivery: { assignmentId: peerDispatched.result.assignment.assignmentId, messageId: 'peer-deliv-1', body: '跨机交货', artifacts: [] },
      },
    };
    const peerDelivered = await peer.callMcp(peerPmSecret, 'assignments_deliver', peerDeliverArgs, false, 'pdeliv-1');
    expect(peerDelivered).toMatchObject({ status: 'received' });
    const seqAfterDeliver = watermark(peer.db);
    expect(await peer.callMcp(peerPmSecret, 'assignments_deliver', peerDeliverArgs, false, 'pdeliv-1')).toEqual(peerDelivered);
    expect(await peer.callMcp(peerPmSecret, 'assignments_deliver', peerDeliverArgs, true, 'pdeliv-2')).toMatchObject({
      commandId: 'pdeliv-2',
      status: 'failed',
      error: { code: 'WRITE_CONFLICT', location: 'conversations.message/peer-deliv-1', retry: 'reconcileFirst', correlationId: 'pdeliv-2' },
    });
    expect(watermark(peer.db)).toBe(seqAfterDeliver);

    const peerStatus = await peer.callMcp(peerPmSecret, 'conversation_delivery_status', {
      target: peerB, params: { commandId: 'pdeliv-1' },
    }) as { peerDeliveries?: Array<{ mail: { commandId: string } }> };
    expect(peerStatus.peerDeliveries?.map(d => d.mail.commandId)).toEqual(['pdeliv-1']);
    const conflictedStatus = await peer.callMcp(peerPmSecret, 'conversation_delivery_status', {
      target: peerB, params: { commandId: 'pdeliv-2' },
    }) as { messages: unknown[]; peerDeliveries?: unknown[] };
    expect(conflictedStatus.messages).toEqual([]);
    expect(conflictedStatus.peerDeliveries).toBeUndefined();
  } finally {
    peer.db.close();
    f.db.close();
  }
});

it('returns WRITE_CONFLICT via MCP on inbox_ask reusing messageId while keeping replay idempotent', async () => {
  const f = setupMcpWorld();
  try {
    const { rawSecret } = await f.seedNodeAndRoles();
    const askArgs = {
      params: {
        itemId: 'item-1', conversationId: 'owner/raw', messageId: 'ask-msg-1', body: '请拍板',
        recipient: { ...f.world, kind: 'owner', subjectId: 'owner' }, options: ['同意', '退回'],
      },
    };
    const asked = await f.callMcp(rawSecret, 'inbox_ask', askArgs, false, 'ask-1');
    expect(asked).toMatchObject({ status: 'applied' });
    const seqAfterFirst = watermark(f.db);
    expect(await f.callMcp(rawSecret, 'inbox_ask', askArgs, false, 'ask-1')).toEqual(asked);
    expect(await f.callMcp(rawSecret, 'inbox_ask', {
      params: { ...askArgs.params, itemId: 'item-2' },
    }, true, 'ask-2')).toMatchObject({
      status: 'failed',
      error: { code: 'WRITE_CONFLICT', location: 'conversations.message/ask-msg-1', retry: 'reconcileFirst' },
    });
    expect(watermark(f.db)).toBe(seqAfterFirst);

    const item = await f.callMcp(rawSecret, 'inbox_read', { target: f.world, params: { itemId: 'item-1' } }) as { itemId: string };
    expect(item.itemId).toBe('item-1');
    expect(await f.callMcp(rawSecret, 'inbox_read', { target: f.world, params: { itemId: 'item-2' } }, true)).toMatchObject({
      error: { code: 'ACCESS_DENIED' },
    });
    const conv = await f.callMcp(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: 'owner/raw' },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(conv.entries).toMatchObject([{ kind: 'ownerItem', value: { sourceId: 'ask-msg-1', questionState: 'pending' } }]);
  } finally {
    f.db.close();
  }
});

it('returns WRITE_CONFLICT on owner inbox.reply reusing messageId while keeping replay idempotent', async () => {
  const f = setupMcpWorld();
  try {
    const { rawSecret } = await f.seedNodeAndRoles();
    expect(await f.callMcp(rawSecret, 'inbox_ask', {
      params: {
        itemId: 'item-1', conversationId: 'owner/raw', messageId: 'ask-msg-1', body: '请拍板',
        recipient: { ...f.world, kind: 'owner', subjectId: 'owner' }, options: ['同意', '退回'],
      },
    }, false, 'ask-1')).toMatchObject({ status: 'applied' });

    const replyCmd = {
      protocolMajor: 1 as const, method: 'inbox.reply' as const, target: f.world, commandId: 'reply-1', expectedVersion: 1,
      params: { itemId: 'item-1', kind: 'answer' as const, option: '同意', messageId: 'reply-msg-1', causeKind: 'message' as const, causeId: 'ask-msg-1' },
    };
    const replied = execute(f.writer, replyCmd, f.owner, f.commands['inbox.reply']);
    expect(replied).toMatchObject({ status: 'applied' });
    expect(execute(f.writer, replyCmd, f.owner, f.commands['inbox.reply'])).toEqual(replied);

    expect(await f.callMcp(rawSecret, 'inbox_ask', {
      params: {
        itemId: 'item-3', conversationId: 'owner/raw', messageId: 'ask-msg-3', body: '请拍板',
        recipient: { ...f.world, kind: 'owner', subjectId: 'owner' }, options: ['同意', '退回'],
      },
    }, false, 'ask-3')).toMatchObject({ status: 'applied' });
    const seqBeforeConflict = watermark(f.db);
    expect(execute(f.writer, {
      ...replyCmd, commandId: 'reply-2',
      params: { ...replyCmd.params, itemId: 'item-3', causeId: 'ask-msg-3', messageId: 'reply-msg-1' },
    }, f.owner, f.commands['inbox.reply'])).toEqual({
      commandId: 'reply-2',
      status: 'failed',
      error: {
        code: 'WRITE_CONFLICT',
        location: 'conversations.message/reply-msg-1',
        retry: 'reconcileFirst',
        correlationId: 'reply-2',
      },
    });
    expect(watermark(f.db)).toBe(seqBeforeConflict);

    const item1 = await f.callMcp(rawSecret, 'inbox_read', { target: f.world, params: { itemId: 'item-1' } }) as {
      responses?: Array<{ mail: { messageId: string } }>;
    };
    const item3 = await f.callMcp(rawSecret, 'inbox_read', { target: f.world, params: { itemId: 'item-3' } }) as {
      responses?: unknown[];
    };
    expect(item1.responses?.map(r => r.mail.messageId)).toEqual(['reply-msg-1']);
    expect(item3.responses).toBeUndefined();
    const conv = await f.callMcp(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: 'owner/raw' },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(conv.entries.filter(entry => entry.kind === 'message')).toMatchObject([
      { value: { messageId: 'reply-msg-1', threadId: 'ask-msg-1', replyToMessageId: 'ask-msg-1' } },
    ]);
    expect(item1).toMatchObject({ questionState: 'answered' });
  } finally {
    f.db.close();
  }
});
