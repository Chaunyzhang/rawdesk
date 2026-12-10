import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { assignmentHandlers, type PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, issueSessionToken, sessionDigest, type sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { CreateWorldRequest, RoleAddress, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import { peerOutboxKey, sameWorld, type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { AssignmentView, RemoteAssignmentRef } from '@rawdesk/contracts/work';
import { asMember } from '@rawdesk/conversations/members';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { worldPeerMail } from '../../src/execution/peer-receive.js';
import { worldMutations } from '../../src/execution/world-commands.js';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { groups, worldSessions } from '../../src/runtime/readers.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { mailHandlers } from '../../src/server.js';
import { borrowMemoryWorldDb } from '../support/db-pool.js';

function countRows(db: DatabaseSync, domain: string) {
  return Number((db.prepare('SELECT count(*) AS n FROM current_rows WHERE domain=?').get(domain) as { n: number }).n);
}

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
  for (const method of ['conversation.read', 'conversation.deliveryStatus', 'assignments.read']) {
    handlers.set(method, async (request, caller) =>
      readWorldView(db, reader, { request, caller, trustedOwner: false }));
  }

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

it('returns WRITE_CONFLICT CommandError via MCP when conversation_send reuses messageId across different commandIds while same commandId stays idempotent', async () => {
  const f = setupMcpWorld();
  try {
    const { rawSecret } = await f.seedNodeAndRoles();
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
    expect(countRows(f.db, 'conversations.message')).toBe(1);
    expect(countRows(f.db, 'conversations.roundDelivery')).toBe(1);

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
    expect(countRows(f.db, 'conversations.message')).toBe(1);
    expect(countRows(f.db, 'conversations.roundDelivery')).toBe(1);
    const conv = await f.callMcp(rawSecret, 'conversation_read', {
      target: f.raw, params: { conversationId: 'direct/["lab-pm","raw"]' },
    }) as { entries: Array<{ kind: string; value: { messageId?: string } }> };
    expect(conv.entries.filter(e => e.kind === 'message').map(e => e.value.messageId)).toEqual(['direct-msg-1']);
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
  } finally {
    f.db.close();
  }
});

it('returns WRITE_CONFLICT CommandError via MCP when cross-world conversation_send reuses messageId with different commandId and stays idempotent on same commandId', async () => {
  const peerWorld: WorldAddress = { deviceId: 'peer-host', instanceId: 'peer-engine', worldId: 'peer-studio' };
  const peerRole: RoleAddress = { ...peerWorld, roleId: 'peer-pm' };
  const f = setupMcpWorld(undefined, peerWorld);
  try {
    const { rawSecret } = await f.seedNodeAndRoles();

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
    expect(countRows(f.db, 'devices.peerOutbox')).toBe(1);
    expect(countRows(f.db, 'conversations.roundDelivery')).toBe(1);

    // Same commandId returns original receipt without enqueuing a second outbox record.
    expect(await f.callMcp(rawSecret, 'conversation_send', mixedArgs, false, 'peer-cmd-1')).toEqual(firstMixed);
    expect(watermark(f.db)).toBe(seqAfterMixed);
    expect(countRows(f.db, 'devices.peerOutbox')).toBe(1);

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
    expect(countRows(f.db, 'devices.peerOutbox')).toBe(1);
    expect(countRows(f.db, 'conversations.roundDelivery')).toBe(1);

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

it('handles duplicate messageIds cleanly across owner intervention, dispatch, delivery, and inbox reply via MCP', async () => {
  const peerInstance = { deviceId: 'peer-host', instanceId: 'peer-engine' };
  const peerOwner: AuthenticatedCaller = { source: peerInstance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const peerWorld = worldAddressFor({
    protocolMajor: 1, method: 'organization.create', commandId: 'setup',
    target: peerInstance, params: { workspace: { ownerDeviceId: peerInstance.deviceId, rootId: 'studio', relativePath: '.' } },
  }, peerOwner);
  const peerRole: RoleAddress = { ...peerWorld, roleId: 'peer-pm' };
  const f = setupMcpWorld(undefined, peerWorld);
  try {
    const { rawSecret, pmSecret } = await f.seedNodeAndRoles();

    // 1. Owner intervention mail (same commandId idempotent, new commandId returns WRITE_CONFLICT).
    const ownerSend = {
      protocolMajor: 1 as const, method: 'conversation.send' as const, target: f.world, commandId: 'owner-int-1',
      params: { conversationId: 'owner/raw', messageId: 'owner-msg-1', body: '老板插话', recipients: [f.raw], workspace: f.workspace },
    };
    const ownerFirst = execute(f.writer, ownerSend, f.owner, f.commands['conversation.send']);
    expect(ownerFirst).toMatchObject({ status: 'received' });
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

    // 2. Local assignments_dispatch -> assignments_claim -> assignments_deliver via MCP.
    const dispatchArgs = { params: { offeredTo: f.pm, messageId: 'disp-msg-1', body: '核对稿件', workspace: f.workspace } };
    const dispatched = await f.callMcp(rawSecret, 'assignments_dispatch', dispatchArgs, false, 'disp-1') as {
      result: AssignmentView;
    };
    expect(dispatched).toMatchObject({ status: 'applied' });
    expect(await f.callMcp(rawSecret, 'assignments_dispatch', dispatchArgs, false, 'disp-1')).toEqual(dispatched);
    expect(await f.callMcp(rawSecret, 'assignments_dispatch', dispatchArgs, true, 'disp-2')).toMatchObject({
      status: 'failed',
      error: { code: 'WRITE_CONFLICT', location: 'conversations.message/disp-msg-1', retry: 'reconcileFirst' },
    });

    const assignmentId = dispatched.result.assignment.assignmentId;
    expect(await f.callMcp(pmSecret, 'assignments_claim', {
      expectedVersion: 1, params: { assignmentId },
    }, false, 'claim-1')).toMatchObject({ status: 'applied' });

    const deliverArgs = { params: { assignmentId, messageId: 'deliv-msg-1', body: '已交货', artifacts: [] } };
    const delivered = await f.callMcp(pmSecret, 'assignments_deliver', deliverArgs, false, 'deliv-1');
    expect(delivered).toMatchObject({ status: 'applied' });
    expect(await f.callMcp(pmSecret, 'assignments_deliver', deliverArgs, false, 'deliv-1')).toEqual(delivered);
    expect(await f.callMcp(pmSecret, 'assignments_deliver', deliverArgs, true, 'deliv-2')).toMatchObject({
      status: 'failed',
      error: { code: 'WRITE_CONFLICT', location: 'conversations.message/deliv-msg-1', retry: 'reconcileFirst' },
    });

    // 3. Cross-world assignments_dispatch via MCP and cross-world assignments_deliver after peer receive.
    const peerDispatchArgs = {
      params: {
        dispatch: { conversationId: 'remote-proj', offeredTo: peerRole, messageId: 'peer-disp-1', body: '跨机派单', workspace: f.workspace },
      },
    };
    const peerDispatched = await f.callMcp(rawSecret, 'assignments_dispatch', peerDispatchArgs, false, 'pdisp-1') as {
      result: { assignment: { assignmentId: string }; remoteOriginal: RemoteAssignmentRef };
    };
    expect(peerDispatched).toMatchObject({ status: 'received' });
    expect(await f.callMcp(rawSecret, 'assignments_dispatch', peerDispatchArgs, false, 'pdisp-1')).toEqual(peerDispatched);
    expect(await f.callMcp(rawSecret, 'assignments_dispatch', peerDispatchArgs, true, 'pdisp-2')).toMatchObject({
      status: 'failed',
      error: { code: 'WRITE_CONFLICT', location: 'conversations.message/peer-disp-1', retry: 'reconcileFirst' },
    });

    const peer = setupMcpWorld(peerInstance, f.world);
    try {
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
        target: f.raw, params: { commandId: 'pdisp-1' },
      }) as { peerDeliveries: [{ mail: PeerMailRecord }] };
      const outbox = statusView.peerDeliveries[0].mail;
      const link = { source: f.world, target: peer.world, sourceGeneration: 1, connectionGeneration: 1 };
      const envelope = f.peerMailbox.prepare(link, peerOutboxKey(outbox))!;
      await peer.peerMailbox.receive(link, envelope);

      const peerDeliverArgs = {
        params: {
          original: peerDispatched.result.remoteOriginal,
          delivery: { assignmentId: peerDispatched.result.assignment.assignmentId, messageId: 'peer-deliv-1', body: '跨机交货', artifacts: [] },
        },
      };
      const peerDelivered = await peer.callMcp(peerPmSecret, 'assignments_deliver', peerDeliverArgs, false, 'pdeliv-1');
      expect(peerDelivered).toMatchObject({ status: 'received' });
      expect(await peer.callMcp(peerPmSecret, 'assignments_deliver', peerDeliverArgs, false, 'pdeliv-1')).toEqual(peerDelivered);
      expect(await peer.callMcp(peerPmSecret, 'assignments_deliver', peerDeliverArgs, true, 'pdeliv-2')).toMatchObject({
        commandId: 'pdeliv-2',
        status: 'failed',
        error: { code: 'WRITE_CONFLICT', location: 'conversations.message/peer-deliv-1', retry: 'reconcileFirst', correlationId: 'pdeliv-2' },
      });
    } finally {
      peer.db.close();
    }

    // 4. Inbox ask & owner reply reusing messageId across different commandIds.
    const askArgs = {
      params: {
        itemId: 'item-1', conversationId: 'owner/raw', messageId: 'ask-msg-1', body: '请拍板',
        recipient: { ...f.world, kind: 'owner', subjectId: 'owner' }, options: ['同意', '退回'],
      },
    };
    const asked = await f.callMcp(rawSecret, 'inbox_ask', askArgs, false, 'ask-1');
    expect(asked).toMatchObject({ status: 'applied' });
    expect(await f.callMcp(rawSecret, 'inbox_ask', askArgs, false, 'ask-1')).toEqual(asked);
    expect(await f.callMcp(rawSecret, 'inbox_ask', {
      params: { ...askArgs.params, itemId: 'item-2' },
    }, true, 'ask-2')).toMatchObject({
      status: 'failed',
      error: { code: 'WRITE_CONFLICT', location: 'conversations.message/ask-msg-1', retry: 'reconcileFirst' },
    });

    const replyCmd = {
      protocolMajor: 1 as const, method: 'inbox.reply' as const, target: f.world, commandId: 'reply-1', expectedVersion: 1,
      params: { itemId: 'item-1', kind: 'answer' as const, option: '同意', messageId: 'reply-msg-1', causeKind: 'message' as const, causeId: 'ask-msg-1' },
    };
    const replied = execute(f.writer, replyCmd, f.owner, f.commands['inbox.reply']);
    expect(replied).toMatchObject({ status: 'applied' });
    expect(execute(f.writer, replyCmd, f.owner, f.commands['inbox.reply'])).toEqual(replied);

    expect(await f.callMcp(rawSecret, 'inbox_ask', {
      params: { ...askArgs.params, itemId: 'item-3', messageId: 'ask-msg-3' },
    }, false, 'ask-3')).toMatchObject({ status: 'applied' });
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
  } finally {
    f.db.close();
  }
});
