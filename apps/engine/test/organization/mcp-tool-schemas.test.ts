import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import { checkSessionWrite, issueSessionToken, sessionDigest, type sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { CreateWorldRequest, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { worldMutations } from '../../src/execution/world-commands.js';
import { callCli, createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { groups, worldSessions } from '../../src/runtime/readers.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { mailHandlers } from '../../src/server.js';

type ListedTool = {
  name: string;
  description: string;
  inputSchema: {
    required?: string[];
    properties?: Record<string, Record<string, unknown>>;
    definitions?: Record<string, unknown>;
    not?: unknown;
  };
};

const EXPECTED_VERSION_METHODS = new Set([
  'organization.create', 'organization.update', 'organization.archive', 'organization.reviseSettings',
  'occupancy.selectAgent', 'occupancy.pause', 'occupancy.resume',
  'assignments.claim', 'workspaces.releaseWorktree', 'conversation.setMembers',
  'assignments.putTodo', 'assignments.setGraph', 'inbox.reply', 'inbox.withdraw',
  'wakeups.update', 'wakeups.remove',
  'occupancy.close',
  'conversation.open', 'conversation.send', 'assignments.deliver', 'assignments.returnForRework',
  'extensions.updateSkill', 'notifications.configure', 'wakeups.schedule', 'wakeups.subscribeSource', 'wakeups.setLoop',
]);

const SELF_TARGET_TOOLS = new Set([
  'artifacts_register',
  'assignments_dispatch', 'assignments_deliver', 'assignments_delegate', 'assignments_claim',
  'assignments_return_for_rework', 'assignments_list', 'assignments_transfer', 'assignments_withdraw',
  'assignments_put_todo', 'assignments_set_graph',
  'organization_spawn_worker',
  'inbox_request_material', 'inbox_ask',
  'wakeups_wait', 'wakeups_schedule', 'wakeups_subscribe_source', 'wakeups_set_loop',
  'wakeups_update', 'wakeups_remove', 'wakeups_status',
]);

const OTHER_TARGET_TOOLS = [
  'assignments_read', 'conversation_read', 'occupancy_status',
  'organization_create', 'organization_update', 'workspaces_write',
];

const EXPECTED_DESCRIPTIONS_SHA256 = 'b6ea2d64f2d412fad03951af896cbf2ed3ff1feaffb071d23129e8d70cb82c3c';

function createMcpHarness() {
  const instance = { deviceId: 'host', instanceId: 'engine' };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };
  const seed: CreateWorldRequest = {
    protocolMajor: 1, method: 'organization.create', commandId: 'setup-world',
    target: instance, params: { workspace },
  };
  const world = worldAddressFor(seed, owner);
  const role = (roleId: string): RoleAddress => ({ ...world, roleId });
  const raw = role('raw');
  const pm = role('pm');
  const worker = role('temp-worker');

  const db = openWorldDatabase({ path: ':memory:', world });
  const writer = worldTransactions(db, world, checkSessionWrite);
  const mail = mailHandlers(world);
  expect(execute(writer, seed, owner, mail('organization.create')).status).toBe('applied');

  const rows = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = {
    world,
    readRow(ref: { domain: string; id: string }) {
      const row = rows.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    },
  };

  // Seed permanent PM role via public organization.create command.
  expect(execute(writer, {
    protocolMajor: 1, method: 'organization.create', commandId: 'create-pm', expectedVersion: 0,
    target: world, params: { kind: 'role', id: pm.roleId, displayName: 'PM', executionScope: { scope: 'world', worldId: world.worldId } },
  }, owner, mail('organization.create')).status).toBe('applied');

  const rawToken = issueSessionToken({
    role: raw, execution: instance, sessionId: 'raw-sess', occupancyGeneration: 1,
    scope: 'world', worldId: world.worldId, tree: { treeId: 'raw', launchId: 'launch', treeGeneration: 1 },
  });
  writer.commit({ ...seed, commandId: 'session-token' }, owner, tx => {
    tx.apply(rawToken.changes);
    return { commandId: 'session-token', status: 'applied', commitSequence: tx.commitSequence, result: {} };
  });

  const mutations = new Map<string, CommandHandler>(Object.entries(worldMutations(db, mail, caller => caller.principal === 'owner')));
  type Handler = (wire: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  for (const group of groups) {
    for (const [method, def] of Object.entries(group.operations)) {
      if (['conversation.subscribe', 'activity.subscribe', 'inbox.subscribe', 'runtime.status', 'tools.list', 'tools.call', 'system.subscribe'].includes(method)) continue;
      const handler = mutations.get(method);
      if (handler) {
        handlers.set(method, async (wire, caller) => execute(writer, wire, caller, handler));
      } else if (def.kind === 'query') {
        handlers.set(method, async (request, caller) => {
          if (method === 'devices.status') return { worlds: [], peers: [] };
          return readWorldView(db, reader, { request, caller, trustedOwner: false });
        });
      } else {
        handlers.set(method, async wire => ({ status: 'applied', commandId: wire.commandId, commitSequence: 1, result: {} }));
      }
    }
  }

  const sessions = worldSessions(db);
  const tools = createSessionTools(groups, handlers);
  let seq = 0;

  async function rpc(method: string, params: unknown, proxyCommandId?: string) {
    const id = ++seq;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const http = 'POST /' + rawToken.secret + ' HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
    const response = await sessionHttpReply(tools, {
      bytesBase64: Buffer.from(http).toString('base64'),
      commandId: proxyCommandId ?? ('proxy-' + id),
    }, path => sessions.authenticate(sessionDigest(path), instance));
    const [head, json] = Buffer.from(response, 'base64').toString().split('\r\n\r\n');
    expect(head).toMatch(/^HTTP\/1\.1 200/);
    return JSON.parse(json!);
  }

  async function callTool(name: string, args: Record<string, unknown>, proxyCommandId?: string) {
    const reply = await rpc('tools/call', { name, arguments: args }, proxyCommandId);
    expect(reply.error, JSON.stringify(reply)).toBeUndefined();
    return {
      isError: reply.result.isError === true,
      payload: JSON.parse(reply.result.content[0].text) as Record<string, unknown>,
    };
  }

  return {
    db, instance, world, raw, pm, worker, workspace,
    tools, sessions, rawToken, rpc, callTool,
  };
}

it('factors repeated sub-schemas into local definitions while preserving validation and nested error paths', async () => {
  const h = createMcpHarness();
  try {
    const listReply = await h.rpc('tools/list', {});
    const listed = listReply.result.tools as ListedTool[];
    const byName = new Map(listed.map(tool => [tool.name, tool]));

    // Every advertised schema compiles standalone with Ajv.
    const Ajv = createRequire(import.meta.resolve('@rawdesk/contracts/base'))('ajv');
    const ajv = new Ajv({ strict: false });
    for (const tool of listed) expect(() => ajv.compile(tool.inputSchema), tool.name).not.toThrow();

    // Repeated structures inside a single tool move into top-level definitions with $ref links.
    const send = byName.get('conversation_send')!;
    expect(send.inputSchema.definitions).toBeDefined();
    expect(Object.keys(send.inputSchema.definitions!)).toEqual(expect.arrayContaining(['RoleAddress', 'SendMessageParams']));
    expect(JSON.stringify(send.inputSchema.properties)).toContain('#/definitions/RoleAddress');

    // Never leak internal helper schema names in organization_create.
    expect(JSON.stringify(byName.get('organization_create')!.inputSchema)).not.toMatch(/CreateOrganizationParams/);

    // Valid MCP call referencing local definitions succeeds.
    const ok = await h.callTool('conversation_send', {
      target: h.world,
      params: { recipients: [h.pm], messageId: 'msg-defs-ok', body: '已收到任务' },
    }, 'proxy-send-ok');
    expect(ok.isError).toBe(false);
    expect(ok.payload).toMatchObject({ status: 'received', commandId: 'proxy-send-ok' });

    // Invalid nested field inside a factored definition preserves exact diagnostic location.
    const badRecipient = await h.callTool('conversation_send', {
      target: h.world,
      params: { recipients: [{ ...h.pm, roleId: '' }], messageId: 'msg-defs-bad', body: '无效地址' },
    });
    expect(badRecipient.isError).toBe(true);
    expect(badRecipient.payload).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: '/params/recipients/0/roleId' },
    });

    // Invalid union variant referencing a factored definition (InstanceAddress in devices_status) diagnoses variant field.
    const badTarget = await h.callTool('devices_status', {
      target: { ...h.instance, roleId: 'extra' },
      params: {},
    });
    expect(badTarget.isError).toBe(true);
    expect(badTarget.payload).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: '/target/roleId' },
    });
  } finally {
    h.db.close();
  }
});

it('removes commandId from schemas and ignores Agent-supplied commandId in favor of proxy commandId', async () => {
  const h = createMcpHarness();
  try {
    const listed = (await h.rpc('tools/list', {})).result.tools as ListedTool[];
    for (const tool of listed) {
      expect(tool.inputSchema.properties, tool.name).not.toHaveProperty('commandId');
      expect(tool.inputSchema.required ?? [], tool.name).not.toContain('commandId');
    }

    // Call omitting commandId succeeds and uses proxy request commandId.
    const omitted = await h.callTool('inbox_ask', {
      params: {
        itemId: 'ask-no-cmd', messageId: 'msg-ask-1', conversationId: 'owner/raw',
        body: '是否继续？', recipient: { ...h.world, kind: 'owner', subjectId: 'owner' },
      },
    }, 'proxy-omitted-cmd');
    expect(omitted.isError).toBe(false);
    expect(omitted.payload).toMatchObject({ status: 'applied', commandId: 'proxy-omitted-cmd' });

    // Legacy or spoofed commandId in tool arguments is ignored; proxy commandId always wins.
    const spoofed = await h.callTool('inbox_ask', {
      commandId: 'agent-spoofed-id',
      params: {
        itemId: 'ask-spoof-cmd', messageId: 'msg-ask-2', conversationId: 'owner/raw',
        body: '再问一题？', recipient: { ...h.world, kind: 'owner', subjectId: 'owner' },
      },
    }, 'proxy-trusted-id');
    expect(spoofed.isError).toBe(false);
    expect(spoofed.payload).toMatchObject({ status: 'applied', commandId: 'proxy-trusted-id' });
  } finally {
    h.db.close();
  }
});

it('keeps expectedVersion only on version-checked operations and enforces required vs omitted rules', async () => {
  const h = createMcpHarness();
  try {
    const listed = (await h.rpc('tools/list', {})).result.tools as ListedTool[];
    const expectedMcpNames = new Set(
      [...EXPECTED_VERSION_METHODS].map(m => [...h.tools.byName.entries()].find(([, v]) => v === m)?.[0]).filter(Boolean),
    );
    expect(expectedMcpNames.size).toBe(EXPECTED_VERSION_METHODS.size);

    for (const tool of listed) {
      const hasEv = Boolean(tool.inputSchema.properties && 'expectedVersion' in tool.inputSchema.properties);
      expect(hasEv, tool.name).toBe(expectedMcpNames.has(tool.name));
      if (!hasEv) expect(tool.inputSchema.not, tool.name).toBeUndefined();
    }

    // Required expectedVersion omitted on assignments_claim still rejects with WRITE_CONFLICT.
    const claimNoVersion = await h.callTool('assignments_claim', {
      params: { assignmentId: 'missing-assignment' },
    });
    expect(claimNoVersion.isError).toBe(true);
    expect(claimNoVersion.payload).toMatchObject({
      error: { code: 'WRITE_CONFLICT', location: 'expectedVersion' },
    });

    // Conditional expectedVersion on occupancy_close: optional for temporary worker, required for placement.
    const placementNoVer = await h.callTool('occupancy_close', {
      target: h.pm,
      params: { kind: 'placement', occupancyGeneration: 1 },
    });
    expect(placementNoVer.isError).toBe(true);
    expect(placementNoVer.payload).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: '/expectedVersion' },
    });

    const tempWorkerClose = await h.callTool('occupancy_close', {
      target: h.worker,
      params: {},
    });
    expect(tempWorkerClose.isError).toBe(false);

    // Optional CAS operation omitting expectedVersion succeeds; non-versioned tool rejects extraneous expectedVersion.
    const sendNoVer = await h.callTool('conversation_send', {
      target: h.world,
      params: { recipients: [h.pm], messageId: 'msg-no-ver', body: '无版本号发信' },
    });
    expect(sendNoVer.isError).toBe(false);

    const extraVer = await h.callTool('assignments_transfer', {
      params: { assignmentId: 'a1', toRole: h.pm },
      expectedVersion: 0,
    });
    expect(extraVer.isError).toBe(true);
    expect(extraVer.payload).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: '/expectedVersion' },
    });
  } finally {
    h.db.close();
  }
});

it('removes optional target from selfTarget schemas while preserving target on cross-role tools and CLI calls', async () => {
  const h = createMcpHarness();
  try {
    const listed = (await h.rpc('tools/list', {})).result.tools as ListedTool[];
    const byName = new Map(listed.map(tool => [tool.name, tool]));

    for (const name of SELF_TARGET_TOOLS) {
      const schema = byName.get(name)!.inputSchema;
      expect(schema.properties, name).not.toHaveProperty('target');
      expect(schema.required ?? [], name).not.toContain('target');
    }
    for (const name of OTHER_TARGET_TOOLS) {
      expect(byName.get(name)!.inputSchema.properties, name).toHaveProperty('target');
    }

    // selfTarget MCP call omitting target succeeds via server defaultTarget completion.
    const selfAsk = await h.callTool('inbox_ask', {
      params: {
        itemId: 'ask-self-target', messageId: 'msg-self-target', conversationId: 'owner/raw',
        body: '省略 target 调用', recipient: { ...h.world, kind: 'owner', subjectId: 'owner' },
      },
    });
    expect(selfAsk.isError).toBe(false);

    // CLI / full-envelope calls passing RoleAddress target on selfTarget operations still validate and succeed.
    const cliResult = await callCli(
      h.tools,
      h.sessions,
      h.rawToken.secret,
      h.instance,
      h.instance,
      {
        protocolMajor: 1, commandId: 'cli-self-target', method: 'inbox.ask', target: h.raw,
        params: {
          itemId: 'ask-cli-target', messageId: 'msg-cli-target', conversationId: 'owner/raw',
          body: 'CLI 传 target', recipient: { ...h.world, kind: 'owner', subjectId: 'owner' },
        },
      },
    );
    expect(cliResult).toMatchObject({ status: 'applied', commandId: 'cli-self-target' });
  } finally {
    h.db.close();
  }
});

it('preserves all public peer-world branches and keeps every tool description verbatim unchanged', async () => {
  const h = createMcpHarness();
  try {
    const listed = (await h.rpc('tools/list', {})).result.tools as ListedTool[];
    const byName = new Map(listed.map(tool => [tool.name, tool]));

    // Cross-world / remote-executor branches remain exposed on public Role sessions.
    expect(JSON.stringify(byName.get('conversation_send')!.inputSchema)).toContain('"destination"');
    expect(JSON.stringify(byName.get('assignments_deliver')!.inputSchema)).toContain('"original"');
    expect(JSON.stringify(byName.get('assignments_dispatch')!.inputSchema)).toContain('"dispatch"');
    const regJson = JSON.stringify(byName.get('artifacts_register')!.inputSchema);
    expect(regJson).toContain('"executionFile"');
    expect(regJson).toContain('"transfer"');

    // Verbatim SHA-256 lock on all 90 built-in tool descriptions (unchanged from baseline).
    const pairs = listed.map(t => [t.name, t.description] as const).sort(([a], [b]) => a.localeCompare(b));
    expect(pairs).toHaveLength(90);
    const sha256 = createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
    expect(sha256).toBe(EXPECTED_DESCRIPTIONS_SHA256);
  } finally {
    h.db.close();
  }
});
