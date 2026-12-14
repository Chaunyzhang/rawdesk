import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { assignmentHandlers, workReadDomains, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import { checkSessionWrite, issueSessionToken, sessionDigest, type sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { CreateWorldRequest, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import { worldAddressFor } from '@rawdesk/organization/world';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { worldMutations } from '../../src/execution/world-commands.js';
import { callCli, createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { groups, worldSessions } from '../../src/runtime/readers.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { mailHandlers } from '../../src/server.js';
import { borrowMemoryWorldDb } from '../support/db-pool.js';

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
  'extensions.updateSkill', 'mcp.setServer', 'mcp.removeServer', 'notifications.configure', 'wakeups.schedule', 'wakeups.subscribeSource', 'wakeups.setLoop',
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

const CURATED_DESCRIPTIONS = new Set([
  'artifacts.read', 'assignments.returnForRework', 'wakeups.wait',
  'agents.bindings', 'assignments.read', 'assignments.claim', 'assignments.putTodo', 'artifacts.register',
  'assignments.delegate', 'assignments.deliver', 'assignments.dispatch', 'conversation.send', 'conversation.read',
  'organization.spawnWorker', 'organization.create', 'organization.update', 'occupancy.replace',
  'occupancy.reset', 'occupancy.selectAgent', 'occupancy.close', 'organization.archive',
  'inbox.ask', 'inbox.reply', 'conversation.deliveryStatus',
]);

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

  const db = borrowMemoryWorldDb(world).db;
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
    tx.apply({ rows: [{ ref: { domain: 'occupancy.current', id: raw.roleId }, expectedVersion: 0,
      next: { version: 1, value: { role: raw, occupancyGeneration: 1, sessionId: 'raw-sess' } } }] });
    return { commandId: 'session-token', status: 'applied', commitSequence: tx.commitSequence, result: {} };
  });

  const baseMutations = worldMutations(db, mail, caller => caller.principal === 'owner');
  const workMutations = assignmentHandlers({
    sessions: { revoke: () => ({ rows: [] }) },
    settingsFor: () => ({
      execution: instance, accountRef: 'acc', accountConfigVersion: 1, model: 'm',
      driverVersion: '1.0', relationVersion: 1, settingsVersion: '1', grantVersion: 0, ruleVersion: 0,
    }),
  } as unknown as Parameters<typeof assignmentHandlers>[0]);
  const mutations = new Map<string, CommandHandler>([
    ...Object.entries(workMutations),
    ...Object.entries(baseMutations),
  ]);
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
          if (method === 'assignments.read') {
            const snapshot = snapshotReader(db)({ domains: workReadDomains[method] });
            const read = workViews(snapshot, () => undefined)[method];
            return read(request as Parameters<typeof read>[0]);
          }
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
    db, instance, world, raw, pm, workspace,
    tools, sessions, rawToken, rpc, callTool,
  };
}

async function catalogToolsViaDiscovery(h: ReturnType<typeof createMcpHarness>): Promise<ListedTool[]> {
  const listed = (await h.rpc('tools/list', {})).result.tools as ListedTool[];
  expect(listed.map(t => t.name)).toEqual(expect.arrayContaining(['tools_search', 'tools_describe', 'tools_call']));
  const allCatalogTools: ListedTool[] = [...listed];
  const seenNames = new Set(listed.map(t => t.name));
  const missingNames = h.tools.tools.map(t => t.name).filter(name => !seenNames.has(name));
  for (let i = 0; i < missingNames.length; i += 20) {
    const desc = await h.callTool('tools_describe', { names: missingNames.slice(i, i + 20) });
    expect(desc.isError).toBe(false);
    allCatalogTools.push(...(desc.payload.tools as ListedTool[]));
  }
  expect(allCatalogTools.length).toBe(h.tools.tools.length + 3);
  return allCatalogTools;
}

it('factors repeated sub-schemas into local definitions while preserving validation and nested error paths', async () => {
  const h = createMcpHarness();
  try {
    // 1. Check all preloaded tools + all catalog tools via tools_describe (since roles only preload their upfront list in tools/list).
    const allCatalogTools = await catalogToolsViaDiscovery(h);
    const byName = new Map(allCatalogTools.map(tool => [tool.name, tool]));
    for (const name of ['agents_bindings', 'assignments_list', 'organization_list_workers']) {
      const schema = byName.get(name)?.inputSchema;
      expect(schema, name).toBeDefined();
      expect(JSON.stringify(schema)).not.toMatch(/"desktop"|latestOnly|activeOnly|includeRoleIds/);
    }

    // Every advertised & described schema compiles standalone with Ajv.
    const Ajv = createRequire(import.meta.resolve('@rawdesk/contracts/base'))('ajv');
    const ajv = new Ajv({ strict: false });
    for (const tool of allCatalogTools) expect(() => ajv.compile(tool.inputSchema), tool.name).not.toThrow();

    // The examples are for tools_call, not tools/list or the underlying plugin wire envelope.
    for (const tool of h.tools.describeMany(h.tools.tools.map(item => item.name)).tools) {
      expect(tool.tools_call, tool.name).toBeDefined();
      const { name, ...input } = tool.tools_call!;
      expect(name).toBe(tool.name);
      expect(ajv.compile(tool.inputSchema)(input), name).toBe(true);
    }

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

    // Property-level $ref inside union variants (approvals_request pullRequestMerge kind) dereferences cleanly.
    const badMergeTarget = await h.callTool('approvals_request', {
      target: h.world,
      params: {
        operation: 'merge',
        report: '申请合入',
        target: { kind: 'pullRequestMerge', pullRequest: { repository: 123, number: 1 }, targetBranch: 'main' },
      },
    });
    expect(badMergeTarget.isError).toBe(true);
    expect(badMergeTarget.payload).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: '/params/target/pullRequest/repository' },
    });

    const bogusKind = await h.callTool('approvals_request', {
      target: h.world,
      params: { operation: 'merge', report: '申请合入', target: { kind: 'bogus' } },
    });
    expect(bogusKind.isError).toBe(true);
    expect(bogusKind.payload.hint).toContain('object');
    expect(bogusKind.payload.hint).toContain('pullRequestMerge');
  } finally {
    h.db.close();
  }
});

it('keeps optional commandId in schemas and honors Agent-supplied commandId for idempotent retries', async () => {
  const h = createMcpHarness();
  try {
    const allCatalogTools = await catalogToolsViaDiscovery(h);
    for (const tool of allCatalogTools) {
      expect(tool.inputSchema.properties, tool.name).toHaveProperty('commandId');
      expect(tool.inputSchema.required ?? [], tool.name).not.toContain('commandId');
    }

    // Call omitting commandId succeeds using proxy request commandId.
    const omitted = await h.callTool('inbox_ask', {
      params: {
        itemId: 'ask-no-cmd', messageId: 'msg-ask-1', conversationId: 'owner/raw',
        body: '是否继续？', recipient: { ...h.world, kind: 'owner', subjectId: 'owner' },
      },
    }, 'proxy-omitted-cmd');
    expect(omitted.isError).toBe(false);
    expect(omitted.payload).toMatchObject({ status: 'applied', commandId: 'proxy-omitted-cmd' });

    // Agent-supplied commandId overrides proxy commandId so retries with the same arguments replay idempotently.
    const args = {
      commandId: 'agent-retry-cmd',
      params: {
        itemId: 'ask-retry-cmd', messageId: 'msg-ask-2', conversationId: 'owner/raw',
        body: '可重试提问？', recipient: { ...h.world, kind: 'owner', subjectId: 'owner' },
      },
    };
    const first = await h.callTool('inbox_ask', args, 'proxy-attempt-1');
    const second = await h.callTool('inbox_ask', args, 'proxy-attempt-2');
    expect(first.isError).toBe(false);
    expect(first.payload).toMatchObject({ status: 'applied', commandId: 'agent-retry-cmd' });
    expect(second).toEqual(first);
  } finally {
    h.db.close();
  }
});

it('keeps expectedVersion only on version-checked operations and enforces required vs omitted rules', async () => {
  const h = createMcpHarness();
  try {
    const allCatalogTools = await catalogToolsViaDiscovery(h);
    const expectedMcpNames = new Set(
      [...EXPECTED_VERSION_METHODS].map(m => [...h.tools.byName.entries()].find(([, v]) => v === m)?.[0]).filter(Boolean),
    );
    expect(expectedMcpNames.size).toBe(EXPECTED_VERSION_METHODS.size);
    expectedMcpNames.add('tools_call'); // Forwards the version to the selected operation, which enforces its own rules.

    for (const tool of allCatalogTools) {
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

    const spawned = await h.callTool('organization_spawn_worker', {
      params: { baseRoleId: h.pm.roleId, displayName: 'TempWorker' },
    });
    expect(spawned.isError).toBe(false);
    const workerRole = (spawned.payload.result as { role: RoleAddress }).role;

    const tempWorkerClose = await h.callTool('occupancy_close', {
      target: workerRole,
      params: {},
    });
    expect(tempWorkerClose.isError).toBe(false);

    // Optional CAS operation omitting expectedVersion succeeds; non-versioned tool rejects extraneous expectedVersion.
    const sendNoVer = await h.callTool('conversation_send', {
      target: h.world,
      params: { recipients: [h.pm], messageId: 'msg-no-ver', body: '无版本号发信' },
    });
    expect(sendNoVer.isError).toBe(false);

    const args = { params: { assignmentId: 'a1', toRole: h.pm }, expectedVersion: 0 };
    for (const extraVer of [await h.callTool('assignments_transfer', args),
      await h.callTool('tools_call', { name: 'assignments_transfer', ...args })]) {
      expect(extraVer.isError).toBe(true);
      expect(extraVer.payload).toMatchObject({
        error: { code: 'INVALID_ARGUMENT', location: '/expectedVersion' },
      });
    }
  } finally {
    h.db.close();
  }
});

it('removes optional target from selfTarget schemas while preserving target on cross-role tools and CLI calls', async () => {
  const h = createMcpHarness();
  try {
    const byName = new Map(h.tools.tools.map(tool => [tool.name, tool]));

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

    // Invalid target on a selfTarget command still validates RoleAddress and rejects with /target/roleId hint.
    await expect(callCli(
      h.tools,
      h.sessions,
      h.rawToken.secret,
      h.instance,
      h.instance,
      {
        protocolMajor: 1, commandId: 'cli-bad-target', method: 'assignments.dispatch',
        target: h.world as unknown as RoleAddress,
        params: { offeredTo: h.pm, workspace: h.workspace, messageId: 'bad-target-msg', body: '缺 roleId' },
      },
    )).rejects.toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: '/target/roleId' },
      hint: 'target 填派单岗位的完整地址，roleId 用自己的岗位 ID。',
    });
  } finally {
    h.db.close();
  }
});

it('distinguishes top-level delegation from an invalid parent without dropping a requested review', async () => {
  const h = createMcpHarness();
  try {
    const params = { to: h.pm.roleId, task: '核对', prompt: '核对总数', requireReview: true };
    const failure = { code: 'INVALID_ARGUMENT', location: 'params.parentAssignmentId' };
    expect(await h.callTool('assignments_delegate', { params })).toMatchObject({
      isError: true, payload: { error: failure, hint: expect.stringContaining('省略 requireReview') },
    });
    expect(await h.callTool('tools_call', { name: 'assignments_delegate', params: { ...params, parentAssignmentId: 'missing' } }))
      .toMatchObject({ isError: true, payload: { error: failure, hint: expect.stringContaining('本地原单号') } });
    expect(h.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='assignments.assignment'").get()).toEqual({ n: 0 });
  } finally { h.db.close(); }
});

it('keeps assignment, ownership and acceptance versions separate across a real return and resubmission', async () => {
  const h = createMcpHarness();
  try {
    const dispatch = await h.callTool('assignments_dispatch', {
      params: { offeredTo: h.raw, workspace: h.workspace, messageId: 'offer', body: '核对总数' },
    });
    const { assignmentId } = (dispatch.payload.result as { assignment: { assignmentId: string } }).assignment;
    expect((await h.callTool('assignments_claim', { expectedVersion: 1, params: { assignmentId } })).isError).toBe(false);
    const params = { assignmentId, claimVersion: 2, messageId: 'first', body: '总数 10', artifacts: [] };
    expect((await h.callTool('assignments_deliver', { params })).isError).toBe(false);
    expect((await h.callTool('assignments_return_for_rework', { params: { assignmentId, body: '扣除退款' } })).isError).toBe(false);
    const read = () => h.callTool('assignments_read', { params: { assignmentId } });
    expect((await read()).payload).toMatchObject({
      version: 4, state: { version: 2 }, hint: expect.stringMatching(/expectedVersion=4.*params.stateVersion=2/),
    });
    const revised = { ...params, messageId: 'second', body: '净额 9' };
    expect(await h.callTool('tools_call', { name: 'assignments_deliver', params: { ...revised, stateVersion: 4 } }))
      .toMatchObject({ isError: true, payload: { error: { code: 'WRITE_CONFLICT', location: 'params.stateVersion' },
        hint: expect.stringContaining('state.version') } });
    const sent = await h.callTool('assignments_deliver', { expectedVersion: 4, params: { ...revised, stateVersion: 2 } });
    expect(sent.isError).toBe(false);
    const { deliveryId } = sent.payload.result as { deliveryId: string };
    expect((await read()).payload).toMatchObject({ hint: expect.stringMatching(/expectedVersion=0.*acceptance/) });
    const name = 'assignments_put_todo';
    const todo = { assignmentId, todoId: 'accept:' + deliveryId, title: '验收', status: 'accepted' };
    expect(h.tools.describe(name)?.tools_call).toEqual({ name, expectedVersion: 0, params: {
      ...todo, assignmentId: '<assignmentId>', todoId: 'accept:<deliveryId>', acceptance: '<验收依据>',
    } });
    expect(await h.callTool('tools_call', { name, params: todo })).toMatchObject({ isError: true,
      payload: { error: { location: '/expectedVersion' }, hint: expect.stringMatching(/同级.*验收.*0/) } });
    expect(await h.callTool('tools_call', { name, params: todo, expectedVersion: 0 })).toMatchObject({ isError: true,
      payload: { error: { location: 'params.acceptance' }, hint: expect.stringContaining('非空 params.acceptance') } });
    const accepted = { ...todo, acceptance: '10 扣除退款 1，净额为 9' };
    expect((await h.callTool(name, { params: accepted, expectedVersion: 1 })).isError).toBe(true);
    expect((await read()).payload).toMatchObject({ lastDelivery: { review: 'pending' } });
    expect((await h.callTool(name, { params: accepted, expectedVersion: 0 })).isError).toBe(false);
    expect((await read()).payload).toMatchObject({ lastDelivery: { review: 'accepted', deliveryId } });
  } finally { h.db.close(); }
});

it('assigns one message per rework command and preserves explicit message conflicts', async () => {
  const h = createMcpHarness();
  try {
    const name = 'assignments_return_for_rework';
    const { properties } = h.tools.describe(name)!.inputSchema as ListedTool['inputSchema'];
    expect(properties!.params!.required).toEqual(['assignmentId', 'body']);
    const dispatch = await h.callTool('assignments_dispatch', {
      params: { offeredTo: h.raw, workspace: h.workspace, messageId: 'offer', body: '核对交付' },
    });
    const { assignmentId } = (dispatch.payload.result as { assignment: { assignmentId: string } }).assignment;
    expect((await h.callTool('assignments_claim', { expectedVersion: 1, params: { assignmentId } })).isError).toBe(false);
    const params = { assignmentId, body: '请补上依据' };
    expect(workValidator('#/definitions/ReworkParams')(params)).toBe(false);
    const first = await h.callTool(name, { commandId: 'revise', params });
    expect(first.payload).toMatchObject({ status: 'applied', result: { messageId: expect.any(String) } });
    expect(await h.callTool('tools_call', { name, commandId: 'revise', arguments: { params } })).toEqual(first);
    expect((await h.callTool(name, { commandId: 'revise', params: { ...params, body: '改写' } })).payload)
      .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'commandId' } });
    expect((await h.callTool(name, { params: { ...params, messageId: 'offer' } })).payload)
      .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'conversations.message/offer' } });
    expect((await h.callTool(name, { params: { ...params, messageId: '' } })).payload)
      .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: '/params/messageId' } });
    const next = await h.callTool(name, { params }, 'proxy-revise');
    expect(await h.callTool(name, { params }, 'proxy-revise')).toEqual(next);
    expect(next.payload).toMatchObject({ status: 'applied', result: { messageId: expect.any(String) } });
    expect(next.payload.result).not.toEqual(first.payload.result);
    expect(h.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='conversations.message'").get()).toMatchObject({ n: 3 });
  } finally {
    h.db.close();
  }
});

it('returns structured WRITE_CONFLICT instead of -32603 when assignments_deliver reuses a messageId under a new commandId', async () => {
  const h = createMcpHarness();
  try {
    const dispatch = await h.callTool('assignments_dispatch', {
      params: { offeredTo: h.raw, workspace: h.workspace, messageId: 'm-dispatch-dup', body: '核对交付重投' },
    });
    expect(dispatch.isError).toBe(false);
    const assignmentId = (dispatch.payload.result as { assignment: { assignmentId: string } }).assignment.assignmentId;

    const claim = await h.callTool('assignments_claim', {
      expectedVersion: 1,
      params: { assignmentId },
    });
    expect(claim.isError).toBe(false);
    const claimVersion = (claim.payload.result as { claimVersion: number }).claimVersion;

    const firstDelivery = await h.callTool('assignments_deliver', {
      commandId: 'deliver-first',
      params: { assignmentId, claimVersion, messageId: 'm-dup-delivery', body: '已交付', artifacts: [] },
    });
    expect(firstDelivery.isError).toBe(false);
    expect(firstDelivery.payload).toMatchObject({ status: 'applied', commandId: 'deliver-first' });

    // Different commandId reusing the already delivered messageId must return WRITE_CONFLICT (not -32603 Internal error).
    const duplicateMessage = await h.callTool('assignments_deliver', {
      commandId: 'deliver-second',
      params: { assignmentId, claimVersion, messageId: 'm-dup-delivery', body: '已交付', artifacts: [] },
    });
    expect(duplicateMessage.isError).toBe(true);
    expect(duplicateMessage.payload).toMatchObject({
      status: 'failed',
      commandId: 'deliver-second',
      error: { code: 'WRITE_CONFLICT', location: 'conversations.message/m-dup-delivery', retry: 'reconcileFirst' },
    });
  } finally {
    h.db.close();
  }
});

it('preserves all public peer-world branches and passes tool descriptions through without slimming edits', async () => {
  const h = createMcpHarness();
  try {
    const byName = new Map(h.tools.tools.map(tool => [tool.name, tool]));

    // Cross-world / remote-executor branches remain exposed on public Role sessions.
    expect(JSON.stringify(byName.get('conversation_send')!.inputSchema)).toContain('"destination"');
    expect(JSON.stringify(byName.get('assignments_deliver')!.inputSchema)).toContain('"original"');
    expect(byName.get('assignments_claim')!.inputSchema.required).toContain('expectedVersion');
    expect(JSON.stringify(byName.get('assignments_dispatch')!.inputSchema)).toContain('"dispatch"');
    const regJson = JSON.stringify(byName.get('artifacts_register')!.inputSchema);
    expect(regJson).toContain('"executionFile"');
    expect(regJson).toContain('"transfer"');

    expect(byName.get('artifacts_read')!.description).toContain('params.asset');
    expect(byName.get('assignments_return_for_rework')!.description).toContain('省略 messageId');
    expect(byName.get('assignments_read')!.description).toContain('sourceReviews');

    // Every non-overridden tool keeps its exact contract operation description unmodified by schema slimming.
    for (const group of groups) {
      for (const [method, operation] of Object.entries(group.operations)) {
        if (CURATED_DESCRIPTIONS.has(method)) continue;
        const mcpName = [...h.tools.byName.entries()].find(([, m]) => m === method)?.[0];
        if (!mcpName) continue;
        expect(byName.get(mcpName)!.description, method).toBe(operation.description);
      }
    }
  } finally {
    h.db.close();
  }
});

it('creates a world-executed role inside a standalone project through MCP', async () => {
  const h = createMcpHarness();
  try {
    const params = { executionScope: { scope: 'world', worldId: h.world.worldId } };
    const create = (input: Record<string, unknown>) => h.callTool('organization_create', {
      target: h.world, expectedVersion: 0, params: { ...params, ...input },
    });
    const node = await create({ kind: 'node', id: 'project', displayName: '专项验收', carriesBudget: false, carriesCredentials: false });
    expect(node.payload).toMatchObject({ status: 'applied' });
    const role = await create({ kind: 'role', id: 'data', displayName: '数据岗', nodeId: 'project' });
    expect(role.payload).toMatchObject({ status: 'applied' });
    const row = h.db.prepare("SELECT value_json FROM current_rows WHERE domain='organization.role' AND id='data'").get();
    expect(JSON.parse(String(row?.value_json))).toMatchObject({ scope: 'world', organization: { nodeId: 'project' } });
  } finally { h.db.close(); }
});
