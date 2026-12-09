import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { RoleAddress, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import type { OccupancyStatus } from '@rawdesk/contracts/round';
import { expect, it } from 'vitest';
import { startSliceSupervisor } from './slice-harness.js';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
const [
  { createSessionTools, sessionHttpReply },
  { groups },
  { accountBindingRef },
] = await Promise.all([
  'apps/engine/src/mcp/server.ts',
  'apps/engine/src/runtime/readers.ts',
  'packages/domains/occupancy/src/accounts.ts',
].map(load));

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

it('covers zero-node world-scope Exit 5 (replace, bindAccount, selectAgent x summary/carry/clear) via Owner CLI, Role CLI, and MCP', async () => {
  const h = await startSliceSupervisor({
    tag: 'zexit5',
    contextCapacity: { model: 'fixture-model', contextTokens: 1000000, outputReserveTokens: 1000, estimateMarginTokens: 500 },
  });
  const { instance, workspace, hosts, holderErrors, cli, cmd, until, openReadDb, dispose } = h;
  let mcpServer: ReturnType<typeof createHttpServer> | undefined;
  const mcpCtx = new AsyncLocalStorage<{ token: string }>();

  try {
    const created = await cmd<{ world: WorldAddress; roles: { address: RoleAddress }[] }>(
      'organization.create', instance, { presetId: 'default', workspace },
    );
    const world = created.result.world;
    const raw: RoleAddress = { ...world, roleId: 'raw' };
    const worldScope = { scope: 'world' as const, worldId: world.worldId };

    // Pure minimal zero-node world: zero nodes, zero business rows.
    await cmd('organization.create', world, { kind: 'role', id: 'worker', displayName: 'Worker', executionScope: worldScope }, 0);
    const worker: RoleAddress = { ...world, roleId: 'worker' };
    const registered = await cmd<{ accountRef: string }>('occupancy.registerAccount', world, {
      execution: instance, driverId: 'codex', configRef: 'fixture', authMode: 'subscription',
    });
    const accountRef = registered.result.accountRef;

    await cmd('occupancy.selectAgent', raw, {
      scope: worldScope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: instance }, model: 'fixture-model',
    }, 0);
    await cmd('occupancy.selectAgent', worker, {
      scope: worldScope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: instance }, model: 'fixture-model',
    }, 0);

    // Wake raw + worker to establish Gen 1 session + obtain live engine-issued SessionTokens.
    await cmd('conversation.send', world, {
      ...worldScope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'z5-boot-raw', body: '启动', workspace,
    });
    await cmd('conversation.send', world, {
      ...worldScope, conversationId: 'desk/worker', recipients: [worker], mentions: [worker], messageId: 'z5-boot-worker', body: '记住零节点苹果', workspace,
    });

    const tokenOf = (roleId: string) => until(() => {
      const host = [...hosts.values()].find(entry => entry.seat.role.roleId === roleId);
      expect(host?.environment.RAWDESK_SESSION_TOKEN).toBeTruthy();
      return host!.environment.RAWDESK_SESSION_TOKEN!;
    });
    const rawToken = await tokenOf('raw');
    await tokenOf('worker');
    // Wait until worker finishes Gen 1 round cleanly so session is established for summary handoff.
    await until(() => {
      const db = openReadDb(world.worldId);
      try {
        const count = Number((db.prepare("SELECT count(*) n FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.binding.round.role.roleId'='worker' AND value_json->>'$.state'='idle'").get() as { n: number }).n);
        expect(count).toBeGreaterThanOrEqual(1);
      } finally { db.close(); }
    });

    // Live MCP HTTP server backed by engine `session.query` + `session.command`.
    const findSession = (token: string) => {
      const db = openReadDb(world.worldId);
      try {
        const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='session.token' AND id=?").get(sha256(token)) as { value_json: string } | undefined;
        return row && JSON.parse(String(row.value_json));
      } finally { db.close(); }
    };
    const wrapSession = (kind: 'query' | 'command') => async (command: WireCommandEnvelope) => {
      const secret = mcpCtx.getStore()!.token;
      const envelope = {
        protocolMajor: 1 as const, commandId: command.commandId,
        method: ('session.' + kind) as 'session.query' | 'session.command',
        target: command.target, params: { secret, command },
      };
      return kind === 'query' ? h.client().query(envelope) : h.client().command(envelope);
    };
    const tools = createSessionTools(groups, new Map([
      ['occupancy.selectAgent', wrapSession('command')],
      ['occupancy.bindAccount', wrapSession('command')],
      ['occupancy.replace', wrapSession('command')],
      ['occupancy.status', wrapSession('query')],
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
    const callMcp = async (token: string, name: string, args: Record<string, unknown>) => {
      const resp = await fetch(`http://127.0.0.1:${mcpPort}/${encodeURIComponent(token)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      expect(resp.status).toBe(200);
      const json = await resp.json() as { result: { isError?: boolean; content: [{ text: string }] } };
      return { isError: !!json.result.isError, data: JSON.parse(json.result.content[0].text) };
    };

    // 1) Owner CLI: `occupancy.replace` (`mode: 'summary'`, Gen 1 -> Gen 2).
    const repCmdId = randomUUID();
    const repPending = await cli<{ status: string; actionId: string }>(['occupancy', 'replace'], worker, {
      occupancyGeneration: 1,
      selection: { accountRef, driverId: 'codex', model: 'fixture-model' },
      mode: 'summary',
    }, { commandId: repCmdId });
    expect(repPending.status).toBe('received');
    await until(() => {
      const db = openReadDb(world.worldId);
      try {
        const occ = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id='worker'").get() as { value_json: string }).value_json));
        expect(occ.occupancyGeneration).toBe(2);
      } finally { db.close(); }
    });
    const mcpStatus = await callMcp(rawToken, 'occupancy_status', { target: worker, params: { handoffId: repPending.actionId } });
    expect(mcpStatus.isError).toBe(false);
    expect((mcpStatus.data as OccupancyStatus).summaryHandoff).toEqual({
      handoffId: repPending.actionId, phase: 'applied', occupancyGeneration: 2,
    });

    // Wake Gen 2 so it consumes summary handoffInput, then verify handoffInput deleted & summary draft preserved in memory.original.
    await cmd('conversation.send', world, {
      ...worldScope, conversationId: 'desk/worker', recipients: [worker], mentions: [worker], messageId: 'z5-gen2', body: '确认接班', workspace,
    });
    await until(() => {
      const db = openReadDb(world.worldId);
      try {
        expect(db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.handoffInput' AND id=?").get(repPending.actionId)).toBeUndefined();
        expect(Number((db.prepare("SELECT count(*) n FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.binding.round.role.roleId'='worker' AND value_json->>'$.binding.round.occupancyGeneration'=2 AND value_json->>'$.state'='idle'").get() as { n: number }).n)).toBe(1);
      } finally { db.close(); }
    });
    // The Gen 1 summary itself (the summary round's reply, caused by this handoff) is still in memory.original.
    {
      const db = openReadDb(world.worldId);
      try {
        const summaries = (db.prepare("SELECT value_json FROM current_rows WHERE domain='memory.original' AND value_json->>'$.causeId'=? AND value_json->>'$.kind'='reply'")
          .all(repPending.actionId) as { value_json: string }[]).map(r => JSON.parse(r.value_json));
        expect(summaries).toEqual([expect.objectContaining({
          kind: 'reply', body: 'reviewed', conversationId: 'owner/worker',
          round: expect.objectContaining({ role: worker, occupancyGeneration: 1 }),
        })]);
      } finally { db.close(); }
    }

    // 2) Role CLI (`RAWDESK_ROLE = raw`): `occupancy.bindAccount` (`mode: 'carry'`, Gen 2 -> Gen 3).
    const binding = accountBindingRef(worker, worldScope);
    const readBindingVersion = () => {
      const db = openReadDb(world.worldId);
      try {
        const row = db.prepare('SELECT version FROM current_rows WHERE domain=? AND id=?').get(binding.domain, binding.id) as { version: number } | undefined;
        return row?.version ?? 0;
      } finally { db.close(); }
    };
    const bindRes = await cli<{ status: string; result: { occupancyGeneration: number } }>(['occupancy', 'bind-account'], worker, {
      scope: worldScope,
      occupancyGeneration: 2,
      selection: { accountRef, driverId: 'codex', model: 'fixture-model' },
      mode: 'carry',
    }, { token: rawToken, role: raw, expectedVersion: readBindingVersion() });
    expect(bindRes.status).toBe('applied');
    await until(() => {
      const db = openReadDb(world.worldId);
      try {
        const occ = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id='worker'").get() as { value_json: string }).value_json));
        expect(occ.occupancyGeneration).toBe(3);
      } finally { db.close(); }
    });

    // 3) MCP (`rawToken` -> `session.command`): `occupancy.selectAgent` (`mode: 'clear'`, Gen 3 -> Gen 4).
    const mcpSel = await callMcp(rawToken, 'occupancy_select_agent', {
      target: worker,
      expectedVersion: readBindingVersion(),
      params: {
        scope: worldScope,
        occupancyGeneration: 3,
        agent: { driverId: 'codex', execution: instance },
        mode: 'clear',
      },
    });
    expect(mcpSel.isError).toBe(false);
    await until(() => {
      const db = openReadDb(world.worldId);
      try {
        const occ = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.current' AND id='worker'").get() as { value_json: string }).value_json));
        expect(occ.occupancyGeneration).toBe(4);
        expect(Number((db.prepare("SELECT count(*) n FROM current_rows WHERE domain IN ('organization.node','organization.business','privacy.grant')").get() as { n: number }).n)).toBe(0);
      } finally { db.close(); }
    });

    expect(holderErrors).toEqual([]);
  } finally {
    await new Promise<void>(res => mcpServer?.listening ? mcpServer.close(() => res()) : res());
    await dispose();
  }
}, 28_000);
