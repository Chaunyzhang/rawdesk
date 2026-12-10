import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { ConversationSnapshot, RoleAddress, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import { expect, it } from 'vitest';
import { startSliceSupervisor } from './slice-harness.js';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
const [
  { createSessionTools, sessionHttpReply },
  { groups },
] = await Promise.all([
  'apps/engine/src/mcp/server.ts',
  'apps/engine/src/runtime/readers.ts',
].map(load));

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

it('returns matching pre- and post-processing delivery status across Owner CLI, Role CLI and authenticated MCP session.query', async () => {
  const h = await startSliceSupervisor({ tag: 'c236' });
  const { instance, workspace, hosts, holderErrors, cli, tryCli, cmd, query, until, dispose } = h;
  let mcpServer: ReturnType<typeof createHttpServer> | undefined;
  const mcpCtx = new AsyncLocalStorage<{ token: string }>();

  try {
    const created = await cmd<{
      world: WorldAddress;
      roles: { address: RoleAddress; displayName: string }[];
    }>('organization.create', instance, { workspace });
    const world = created.result.world;
    const raw = created.result.roles.find(r => r.displayName === 'RAW')!.address;
    const worldScope = { scope: 'world' as const, worldId: world.worldId };

    // Empty peer world for cross-world ACCESS_DENIED check without DB cloning.
    const otherCreated = await cmd<{
      world: WorldAddress;
      roles: { address: RoleAddress; displayName: string }[];
    }>('organization.create', instance, { workspace });
    const otherRaw = otherCreated.result.roles.find(r => r.displayName === 'RAW')!.address;

    await cmd('organization.create', world, {
      kind: 'role', id: 'reviewer', displayName: 'Reviewer', executionScope: worldScope,
    }, 0);
    const reviewer: RoleAddress = { ...world, roleId: 'reviewer' };

    await cmd('occupancy.selectAgent', raw, {
      scope: worldScope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: instance }, model: 'fixture-model',
    }, 0);
    await cmd('occupancy.selectAgent', reviewer, {
      scope: worldScope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: instance }, model: 'fixture-model',
    }, 0);
    await cmd('occupancy.pause', reviewer, {}, 0);

    await cmd('conversation.send', world, {
      ...worldScope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'm-raw', body: '启动 RAW', workspace,
    }, undefined, randomUUID());

    const rawHost = await until(() => {
      const found = [...hosts.values()].find(item => item.seat.role.roleId === raw.roleId);
      expect(found?.environment.RAWDESK_SESSION_TOKEN).toBeTruthy();
      return found!;
    });
    const rawToken = rawHost.environment.RAWDESK_SESSION_TOKEN!;
    const rawBinding = rawHost.open?.permit.binding;

    const cmdFlight = randomUUID();
    await cli(['conversation', 'send'], world, {
      ...worldScope, conversationId: 'desk/reviewer', recipients: [reviewer], mentions: [reviewer],
      messageId: 'm-flight', body: '在途消息', workspace,
    }, { token: rawToken, role: raw, commandId: cmdFlight });

    const findSession = (token: string) => {
      if (token !== rawToken) return undefined;
      return {
        role: raw,
        sessionId: rawBinding?.round.sessionId ?? rawHost.tree.launchId,
        occupancyGeneration: rawBinding?.round.occupancyGeneration ?? rawHost.seat.occupancyGeneration,
        scope: 'world' as const,
        worldId: world.worldId,
        execution: instance,
        tree: rawHost.tree,
        tokenDigest: sha256(token),
        revoked: false,
      };
    };
    const forwardSessionQuery = async (command: WireCommandEnvelope) => {
      const ctx = mcpCtx.getStore()!;
      return h.client().query({
        protocolMajor: 1,
        commandId: command.commandId,
        method: 'session.query',
        target: command.target,
        params: { secret: ctx.token, command },
      });
    };
    const tools = createSessionTools(groups, new Map([
      ['conversation.deliveryStatus', forwardSessionQuery],
      ['conversation.read', forwardSessionQuery],
      ['activity.query', forwardSessionQuery],
    ]));
    mcpServer = createHttpServer(async (req, res) => {
      const token = decodeURIComponent((req.url ?? '/').slice(1).split('?')[0] ?? '');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawHttp = Buffer.concat([
        Buffer.from(`${req.method} ${req.url} HTTP/1.1\r\nHost: localhost\r\n\r\n`, 'ascii'),
        Buffer.concat(chunks),
      ]);
      const replyB64 = await mcpCtx.run({ token }, () => sessionHttpReply(tools, {
        bytesBase64: rawHttp.toString('base64'),
        commandId: randomUUID(),
      }, (path: string) => findSession(decodeURIComponent(path))));
      const replyText = Buffer.from(replyB64, 'base64').toString('utf8');
      const [head, body = ''] = replyText.split('\r\n\r\n');
      res.writeHead(Number(head!.split(' ')[1]), { 'Content-Type': 'application/json' });
      res.end(body);
    });
    mcpServer.listen(0, '127.0.0.1');
    await once(mcpServer, 'listening');
    const mcpPort = (mcpServer.address() as { port: number }).port;
    const callMcpRaw = async (token: string, name: string, args: Record<string, unknown>) => {
      const resp = await fetch(`http://127.0.0.1:${mcpPort}/${encodeURIComponent(token)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      return { status: resp.status, body: await resp.text() };
    };
    const callMcp = async (token: string, name: string, args: Record<string, unknown>) => {
      const { status, body } = await callMcpRaw(token, name, args);
      expect(status).toBe(200);
      const json = JSON.parse(body) as { result: { isError?: boolean; content: [{ text: string }] } };
      return { isError: !!json.result.isError, data: JSON.parse(json.result.content[0].text) };
    };

    // Unknown MCP path token returns HTTP 403; tampered session.query secret fails ACCESS_DENIED.
    const badMcp = await callMcpRaw('bad-session-token', 'conversation_delivery_status', { target: reviewer, params: { commandId: cmdFlight } });
    expect(badMcp.status).toBe(403);
    const badCmdId = randomUUID();
    await expect(h.client().query({
      protocolMajor: 1, commandId: badCmdId, method: 'session.query', target: reviewer,
      params: { secret: 'tampered-secret', command: { protocolMajor: 1, commandId: badCmdId, method: 'conversation.deliveryStatus', target: reviewer, params: { commandId: cmdFlight } } },
    })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });

    // Pre-processing checks across Owner CLI, Role CLI (`role: raw`), and MCP HTTP (`session.query`).
    const cliInFlight = await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdFlight });
    expect(cliInFlight.messages).toHaveLength(1);
    const directConversationId = cliInFlight.messages[0]!.message.conversationId;
    expect(directConversationId).toMatch(/^direct\//);
    expect(cliInFlight.messages[0]).toMatchObject({ commandId: cmdFlight, state: 'queued' });
    expect(cliInFlight.processed).toEqual([]);
    expect('processedThrough' in cliInFlight).toBe(false);

    const roleInFlight = await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdFlight }, { token: rawToken, role: raw });
    expect(roleInFlight.messages).toMatchObject(cliInFlight.messages.map(m => ({ message: m.message, commandId: m.commandId, state: m.state })));

    const mcpInFlight = await callMcp(rawToken, 'conversation_delivery_status', { target: reviewer, params: { commandId: cmdFlight } });
    expect(mcpInFlight.isError).toBe(false);
    expect((mcpInFlight.data as DeliveryStatus).messages).toHaveLength(1);

    // Resume reviewer -> real vendor consumes m-flight -> delivery moves from messages to processed.
    await cmd('occupancy.resume', reviewer, {}, 1);
    await until(async () => {
      const status = await query<DeliveryStatus>('conversation.deliveryStatus', reviewer, { commandId: cmdFlight });
      expect(status.messages).toEqual([]);
      expect(status.processed).toMatchObject([{ messageId: 'm-flight', conversationId: directConversationId }]);
    });

    // Post-processing checks across Owner CLI, Role CLI, and MCP HTTP.
    const cliProcessed = await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdFlight });
    expect(cliProcessed.messages).toEqual([]);
    expect(cliProcessed.processed).toMatchObject([{ messageId: 'm-flight', conversationId: directConversationId }]);
    expect('roles' in cliProcessed.processed[0]!).toBe(false);

    const roleProcessed = await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdFlight }, { token: rawToken, role: raw });
    expect(roleProcessed.processed).toEqual(cliProcessed.processed);
    expect('roles' in roleProcessed.processed[0]!).toBe(false);

    const mcpProcessed = await callMcp(rawToken, 'conversation_delivery_status', { target: reviewer, params: { commandId: cmdFlight } });
    expect(mcpProcessed.isError).toBe(false);
    expect((mcpProcessed.data as DeliveryStatus).processed).toEqual(cliProcessed.processed);

    // Idempotent duplicate resend keeps processed without resurrecting queued message.
    await expect(cli(['conversation', 'send'], world, {
      ...worldScope, conversationId: 'desk/reviewer', recipients: [reviewer], mentions: [reviewer],
      messageId: 'm-flight', body: '在途消息', workspace,
    }, { token: rawToken, role: raw, commandId: cmdFlight })).resolves.toMatchObject({ status: 'received' });

    const replayedMcp = await callMcp(rawToken, 'conversation_delivery_status', { target: reviewer, params: { commandId: cmdFlight } });
    expect(replayedMcp.isError).toBe(false);
    expect((replayedMcp.data as DeliveryStatus).messages).toEqual([]);
    expect((replayedMcp.data as DeliveryStatus).processed).toEqual(cliProcessed.processed);

    const cliChat = await cli<ConversationSnapshot>(['conversation', 'read'], reviewer, { conversationId: directConversationId });
    expect(cliChat.entries.some(e => e.kind === 'message' && e.value.messageId === 'm-flight' && e.mailState === 'processed')).toBe(true);

    // Cross-world authorization check on BOTH Role CLI and MCP: must return ACCESS_DENIED.
    const crossCli = await tryCli(['conversation', 'delivery-status'], otherRaw, { commandId: cmdFlight }, { token: rawToken, role: raw });
    expect(crossCli.ok).toBe(false);
    expect((crossCli.stdout ?? '') + (crossCli.stderr ?? '')).toContain('ACCESS_DENIED');

    const crossMcp = await callMcp(rawToken, 'conversation_delivery_status', { target: otherRaw, params: { commandId: cmdFlight } });
    expect(crossMcp.isError).toBe(true);
    expect(JSON.stringify(crossMcp.data)).toContain('ACCESS_DENIED');

    // Revoking the occupant's token (via seat reset) rejects subsequent session.query calls with ACCESS_DENIED.
    const bindings = await query<{ roles: Array<{ role: RoleAddress; occupancyGeneration?: number }> }>(
      'agents.bindings', world, {});
    const rawBindingInfo = bindings.roles.find(r => r.role.roleId === raw.roleId)!;
    await cmd('occupancy.reset', raw, { occupancyGeneration: rawBindingInfo.occupancyGeneration ?? 1 });
    const revokedMcp = await callMcp(rawToken, 'conversation_delivery_status', { target: reviewer, params: { commandId: cmdFlight } });
    expect(revokedMcp.isError).toBe(true);
    expect(JSON.stringify(revokedMcp.data)).toContain('ACCESS_DENIED');

    expect(holderErrors).toEqual([]);
  } finally {
    await new Promise<void>(res => mcpServer?.listening ? mcpServer.close(() => res()) : res());
    await dispose();
  }
}, 15_000);
