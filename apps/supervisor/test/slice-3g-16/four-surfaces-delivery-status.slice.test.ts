import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { dirname, join } from 'node:path';
import type { ConversationSnapshot, RoleAddress, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import { expect, it } from 'vitest';
import { runPairedDeliveryCycle } from '../stage-3/task-3g-16/paired-proof.js';
import { startSliceSupervisor } from './slice-harness.js';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
const [
  { createSessionTools, sessionHttpReply },
  { groups },
  { editor },
  { put },
] = await Promise.all([
  'apps/engine/src/mcp/server.ts',
  'apps/engine/src/runtime/readers.ts',
  'apps/engine/test/stage-3/task-9/fixture.ts',
  'apps/engine/src/execution/wake.ts',
].map(load));

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

it('verifies contract 236 four surfaces (Owner CLI, Role CLI, MCP session.query, Paired A/B) and Section 5 CLI', async () => {
  const h = await startSliceSupervisor({
    tag: 'c236',
    includeCompanyPreset: true,
  });
  const { home, instance, root, workspace, hosts, holderErrors, cli, tryCli, cmd, until, openReadDb, restartEngine, dispose } = h;
  let mcpServer: ReturnType<typeof createHttpServer> | undefined;
  const mcpCtx = new AsyncLocalStorage<{ token: string }>();
  const captured: Record<string, unknown> = {};

  try {
    const created = await cmd<{
      world: WorldAddress;
      roles: { address: RoleAddress; displayName: string }[];
      structure: { objects: { subject: { kind: string; id: string } }[] };
    }>('organization.create', instance, { presetId: 'default', workspace });
    const world = created.result.world;
    const raw = created.result.roles.find(r => r.displayName === 'RAW')!.address;
    const nodeObj = created.result.structure.objects.find(o => o.subject.kind === 'node')!;
    const worldScope = { scope: 'world' as const, worldId: world.worldId };
    const nodeScope = { scope: 'node' as const, worldId: world.worldId, scopeId: nodeObj.subject.id };

    // Section 5 CLI sanity checks: `--node` shorthands + `organization list-workers`.
    const budgetNode = await cli<{ node: { scope: { kind: string; scopeId: string } }; world: { scope: { kind: string; scopeId: string } } }>(
      ['budget', 'read', '--node', nodeObj.subject.id],
    );
    expect(budgetNode.node.scope).toMatchObject({ kind: 'node', scopeId: nodeObj.subject.id });
    expect(budgetNode.world.scope).toMatchObject({ kind: 'world', scopeId: world.worldId });
    const inboxNode = await cli<{ items: unknown[] }>(['inbox', 'list', '--node', nodeObj.subject.id]);
    expect(Array.isArray(inboxNode.items)).toBe(true);
    const workers = await cli<{ workers: unknown[] }>(['organization', 'list-workers'], world, {});
    expect(Array.isArray(workers.workers)).toBe(true);

    // Create a node-scope role (`reviewer`) & bind RAW + reviewer (reviewer paused initially so m-flight stays queued in-flight).
    await cmd('organization.create', world, {
      kind: 'role', id: 'reviewer', displayName: 'Reviewer', executionScope: nodeScope,
    }, 0);
    const reviewer: RoleAddress = { ...world, roleId: 'reviewer' };

    await cmd('occupancy.selectAgent', raw, {
      scope: worldScope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: instance }, model: 'fixture-model',
    }, 0);
    await cmd('occupancy.selectAgent', reviewer, {
      scope: nodeScope,
      occupancyGeneration: 0, agent: { driverId: 'codex', execution: instance }, model: 'fixture-model',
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

    // Authentic RAW role send (`RAWDESK_ROLE = raw`) to paused reviewer -> reviewer is recipient, RAW is author.
    const cmdFlight = randomUUID();
    await cli(['conversation', 'send'], world, {
      ...worldScope, conversationId: 'desk/reviewer', recipients: [reviewer], mentions: [reviewer],
      messageId: 'm-flight', body: '在途消息', workspace,
    }, { token: rawToken, role: raw, commandId: cmdFlight });

    // Real MCP HTTP endpoint authenticating bearer path against live SQLite session.token and forwarding via engine `session.query`.
    const knownWorlds = new Set<string>([world.worldId]);
    const findSession = (token: string) => {
      const digest = sha256(token);
      for (const wId of knownWorlds) {
        const db = openReadDb(wId);
        try {
          const found = db.prepare("SELECT value_json FROM current_rows WHERE domain='session.token' AND id=?").get(digest) as { value_json: string } | undefined;
          if (found) return JSON.parse(String(found.value_json));
        } finally {
          db.close();
        }
      }
      return undefined;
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

    // Negative auth guard on MCP: invalid token returns HTTP 403; direct bad secret on session.query fails ACCESS_DENIED.
    const badMcp = await callMcpRaw('bad-session-token', 'conversation_delivery_status', { target: reviewer, params: { commandId: cmdFlight } });
    expect(badMcp.status).toBe(403);
    const badCmdId = randomUUID();
    await expect(h.client().query({
      protocolMajor: 1, commandId: badCmdId, method: 'session.query', target: reviewer,
      params: { secret: 'tampered-secret', command: { protocolMajor: 1, commandId: badCmdId, method: 'conversation.deliveryStatus', target: reviewer, params: { commandId: cmdFlight } } },
    })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });

    // Surface checks IN-FLIGHT across Owner CLI, Role CLI (`role: raw`), and MCP HTTP (`session.query`).
    const cliInFlight = await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdFlight });
    expect(cliInFlight.messages).toHaveLength(1);
    const directConversationId = cliInFlight.messages[0]!.message.conversationId;
    expect(directConversationId).toMatch(/^direct\//);
    expect(cliInFlight.messages[0]).toMatchObject({ commandId: cmdFlight, state: 'queued' });
    expect(cliInFlight.processed).toEqual([]);
    expect('processedThrough' in cliInFlight).toBe(false);

    const roleInFlight = await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdFlight }, { token: rawToken, role: raw });
    expect(roleInFlight.messages).toMatchObject(cliInFlight.messages.map(m => ({ message: m.message, commandId: m.commandId, state: m.state })));

    const mcpInFlightRes = await callMcp(rawToken, 'conversation_delivery_status', { target: reviewer, params: { commandId: cmdFlight } });
    expect(mcpInFlightRes.isError).toBe(false);
    expect((mcpInFlightRes.data as DeliveryStatus).messages).toHaveLength(1);

    captured.ownerCliInFlight = {
      request: { method: 'conversation.deliveryStatus', target: reviewer, params: { commandId: cmdFlight } },
      response: cliInFlight,
    };

    // Resume reviewer -> real vendor consumes m-flight -> G15 letterCompletion deletes transport rows in engine DB.
    await cmd('occupancy.resume', reviewer, {}, 1);
    await until(() => {
      const readDb = openReadDb(world.worldId);
      try {
        const count = (sql: string) => Number((readDb.prepare(sql).get() as { n: number }).n);
        expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.message' AND id='m-flight'")).toBe(0);
        expect(count("SELECT count(*) n FROM memory_message_completions WHERE message_id='m-flight'")).toBe(1);
      } finally { readDb.close(); }
    });

    // Surface checks POST-DELETION across Owner CLI, Role CLI (`role: raw`), and MCP HTTP (`session.query`).
    const cliProcessed = await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdFlight });
    expect(cliProcessed.messages).toEqual([]);
    expect(cliProcessed.processed).toMatchObject([{ messageId: 'm-flight', conversationId: directConversationId }]);
    expect('roles' in cliProcessed.processed[0]!).toBe(false);

    const roleProcessed = await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdFlight }, { token: rawToken, role: raw });
    expect(roleProcessed.processed).toEqual(cliProcessed.processed);
    expect('roles' in roleProcessed.processed[0]!).toBe(false);

    const mcpProcessedRes = await callMcp(rawToken, 'conversation_delivery_status', { target: reviewer, params: { commandId: cmdFlight } });
    expect(mcpProcessedRes.isError).toBe(false);
    expect((mcpProcessedRes.data as DeliveryStatus).processed).toEqual(cliProcessed.processed);

    captured.mcpProcessed = {
      request: { tool: 'conversation_delivery_status', arguments: { target: reviewer, params: { commandId: cmdFlight } } },
      response: mcpProcessedRes.data,
    };

    // Wait for reviewer's round 1 to reach idle and final-collection to record memory.original for its reply,
    // then send Owner correction (`m-corr` with `causeKind: 'correction', causeId: actionSourceId`).
    const reviewerHost = await until(() => {
      const found = [...hosts.values()].find(item => item.seat.role.roleId === reviewer.roleId);
      expect(found?.environment.RAWDESK_SESSION_TOKEN).toBeTruthy();
      return found!;
    });
    const reviewerToken = reviewerHost.environment.RAWDESK_SESSION_TOKEN!;
    let actionSourceId!: string;
    await until(() => {
      const readDb = openReadDb(world.worldId);
      try {
        const count = Number((readDb.prepare("SELECT count(*) n FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.binding.round.role.roleId'=? AND value_json->>'$.state'='idle'").get(reviewer.roleId) as { n: number }).n);
        expect(count).toBeGreaterThanOrEqual(1);
        const ev = readDb.prepare("SELECT id FROM current_rows WHERE domain='execution.finalEvidence' AND value_json->>'$.round.role.roleId'=? ORDER BY commit_sequence DESC LIMIT 1").get(reviewer.roleId) as { id: string } | undefined;
        expect(ev?.id).toBeTruthy();
        const orig = readDb.prepare("SELECT id FROM current_rows WHERE domain='memory.original' AND value_json->>'$.sourceId'=?").get(ev!.id) as { id: string } | undefined;
        expect(orig?.id).toBeTruthy();
        actionSourceId = ev!.id;
      } finally { readDb.close(); }
    });
    const cmdCorr = randomUUID();
    await cmd('conversation.send', world, {
      ...worldScope, conversationId: 'desk/reviewer', recipients: [reviewer], mentions: [reviewer],
      messageId: 'm-corr', body: '更正说明：改为按新版交付', causeKind: 'correction', causeId: actionSourceId, workspace,
    }, undefined, cmdCorr);
    await until(() => {
      const readDb = openReadDb(world.worldId);
      try {
        expect(Number((readDb.prepare("SELECT count(*) n FROM current_rows WHERE domain='conversations.message' AND id='m-corr'").get() as { n: number }).n)).toBe(0);
        expect(Number((readDb.prepare("SELECT count(*) n FROM memory_message_completions WHERE message_id='m-corr'").get() as { n: number }).n)).toBe(1);
      } finally { readDb.close(); }
    });

    // Duplicate idempotent resend replay after local deletion returns original receipt without resurrecting deleted message rows.
    await expect(cli(['conversation', 'send'], world, {
      ...worldScope, conversationId: 'desk/reviewer', recipients: [reviewer], mentions: [reviewer],
      messageId: 'm-flight', body: '在途消息', workspace,
    }, { token: rawToken, role: raw, commandId: cmdFlight })).resolves.toMatchObject({ status: 'received' });

    for (const view of [
      await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdFlight }),
      await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdFlight }, { token: rawToken, role: raw }),
      (await callMcp(rawToken, 'conversation_delivery_status', { target: reviewer, params: { commandId: cmdFlight } })).data as DeliveryStatus,
    ]) {
      expect(view.messages).toEqual([]);
      expect(view.processed).toMatchObject([{ messageId: 'm-flight', conversationId: directConversationId }]);
      expect('roles' in view.processed[0]!).toBe(false);
    }

    for (const corrView of [
      await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdCorr }),
      await cli<DeliveryStatus>(['conversation', 'delivery-status'], reviewer, { commandId: cmdCorr }, { token: reviewerToken, role: reviewer }),
      (await callMcp(reviewerToken, 'conversation_delivery_status', { target: reviewer, params: { commandId: cmdCorr } })).data as DeliveryStatus,
    ]) {
      expect(corrView.messages).toEqual([]);
      expect(corrView.processed).toMatchObject([{ messageId: 'm-corr', conversationId: 'desk/reviewer' }]);
      expect(corrView.corrections).toMatchObject([{
        message: { messageId: 'm-corr', conversationId: 'desk/reviewer', role: reviewer },
        commandId: cmdCorr,
        originalAction: { sourceId: actionSourceId },
      }]);
    }

    const cliChat = await cli<ConversationSnapshot>(['conversation', 'read'], reviewer, { conversationId: directConversationId });
    expect(cliChat.entries.some(e => e.kind === 'message' && e.value.messageId === 'm-flight' && e.mailState === 'processed')).toBe(true);
    const cliAct = await cli<{ events: unknown[] }>(['activity', 'query'], world, { roleId: reviewer.roleId });
    expect(cliAct.events.length).toBeGreaterThan(0);

    // Paired A <-> B cycle reusing shared `runPairedDeliveryCycle`: verifies receiver B & sender A G15 deletion,
    // `A.outbox=0`, late `inFlight` ACK zero-regression, unpair, PLUS live engine CLI & MCP `{ source, sourceGeneration, commandId }` queries!
    const worldA: WorldAddress = { ...instance, worldId: 'paired-a' };
    const worldB: WorldAddress = { deviceId: 'peer-b', instanceId: 'inst-b', worldId: 'paired-b' };
    const pairRole = editor(worldA);
    const pairRoleToken = 'pair-role-secret-' + randomUUID();
    let pairedLookup!: { source: WorldAddress; sourceGeneration: number; commandId: string };
    let pairedCompletedPos!: Record<string, unknown>;

    await runPairedDeliveryCycle(home, {
      worldA,
      worldB,
      beforeClose({ a, lookup, bCompletedPosition }) {
        pairedLookup = lookup;
        pairedCompletedPos = bCompletedPosition;
        a.commit('test.pairToken', (tx: Parameters<typeof put>[0]) => put(tx, { domain: 'session.token', id: sha256(pairRoleToken) }, {
          role: pairRole, sessionId: 'pair-sess', occupancyGeneration: 1, scope: 'world', worldId: worldA.worldId,
          execution: instance, tree: { treeId: 't-p', launchId: 'l-p', treeGeneration: 1 },
          tokenDigest: sha256(pairRoleToken), revoked: false,
        }));
        const dest = h.platform.layout.worldDatabase(root, worldA.worldId);
        mkdirSync(dirname(dest), { recursive: true });
        a.db.prepare('VACUUM INTO ?').run(dest);
      },
    });
    knownWorlds.add(worldA.worldId);
    await restartEngine();

    // Live Engine queries for paired `{ source, sourceGeneration, commandId }` on Owner CLI, Role CLI, and MCP (`session.query`)!
    const pairOwner = await cli<DeliveryStatus>(['conversation', 'delivery-status'], pairRole, pairedLookup);
    const pairRoleCli = await cli<DeliveryStatus>(['conversation', 'delivery-status'], pairRole, pairedLookup, { token: pairRoleToken, role: pairRole });
    const pairMcp = await callMcp(pairRoleToken, 'conversation_delivery_status', { target: pairRole, params: pairedLookup });
    expect(pairMcp.isError).toBe(false);
    for (const view of [pairOwner, pairRoleCli, pairMcp.data as DeliveryStatus]) {
      expect(view.peerDeliveries).toHaveLength(1);
      expect(view.peerDeliveries![0]).toMatchObject({ state: 'processed', completedPosition: pairedCompletedPos });
      expect(view.peerDeliveries![0]).not.toHaveProperty('roles');
    }

    captured.pairedCli = {
      request: { method: 'conversation.deliveryStatus', target: pairRole, params: pairedLookup },
      response: pairOwner,
    };

    // Cross-world authorization check on BOTH Role CLI (`raw` -> `pairedA`) and MCP (`rawToken` -> `pairedA`): must return ACCESS_DENIED.
    const crossCli = await tryCli(['conversation', 'delivery-status'], pairRole, pairedLookup, { token: rawToken, role: raw });
    expect(crossCli.ok).toBe(false);
    expect((crossCli.stdout ?? '') + (crossCli.stderr ?? '')).toContain('ACCESS_DENIED');

    const crossMcp = await callMcp(rawToken, 'conversation_delivery_status', { target: pairRole, params: pairedLookup });
    expect(crossMcp.isError).toBe(true);
    expect(JSON.stringify(crossMcp.data)).toContain('ACCESS_DENIED');

    if (process.env.RAWDESK_CAPTURE_SAMPLES_FILE) {
      writeFileSync(process.env.RAWDESK_CAPTURE_SAMPLES_FILE, JSON.stringify(captured, null, 2));
    }

    expect(holderErrors).toEqual([]);
  } finally {
    await new Promise<void>(res => mcpServer?.listening ? mcpServer.close(() => res()) : res());
    await dispose();
  }
}, 28_000);
