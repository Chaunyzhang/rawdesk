import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, issueSessionToken, revokeSessionTokens, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { CreateWorldRequest, Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { createDiagnostics, type Diagnostics } from '@rawdesk/diagnostics/log';
import { logs } from '@rawdesk/diagnostics/query';
import { createPluginHost } from '@rawdesk/extensions/host';
import {
  BUILTIN_COMMON_UPFRONT_TOOLS,
  BUILTIN_RAW_DEFAULT_PROMPT,
  BUILTIN_RAW_ROLE_ID,
  BUILTIN_RAW_UPFRONT_TOOLS,
  worldAddressFor,
} from '@rawdesk/organization/world';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { worldPlacement } from '../../src/execution/placement.js';
import { put } from '../../src/execution/wake.js';
import { worldMutations } from '../../src/execution/world-commands.js';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { worldPluginRuntime } from '../../src/runtime/plugins.js';
import { groups, worldSessions } from '../../src/runtime/readers.js';
import { activeSessionLookup, roleUpfrontToolsLookup } from '../../src/runtime/role-tools.js';
import { readWorldActivity, readWorldView, type PublicRead } from '../../src/runtime/world-views.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { defaultPreinstalledPluginsDir, mailHandlers, readRoster } from '../../src/server.js';

const cleanups: Array<() => void> = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

async function createRoleToolsEnv(diagnostics?: Diagnostics) {
  const root = diagnostics?.root ?? makeTmp('rd-role-tools-');
  const instance = { deviceId: 'host', instanceId: 'engine' };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };
  const seed: CreateWorldRequest = {
    protocolMajor: 1, method: 'organization.create', commandId: 'setup-world',
    target: instance, params: { workspace },
  };
  const world = worldAddressFor(seed, owner);
  const db = openWorldDatabase({ path: ':memory:', world });
  cleanups.push(() => db.close());
  const writer = worldTransactions(db, world, checkSessionWrite);

  const pluginHost = createPluginHost({
    preinstalledDir: defaultPreinstalledPluginsDir(),
    userDir: join(root, 'plugins'),
  });
  await pluginHost.ready;
  const plugins = worldPluginRuntime({ db, world, pluginHost, diagnostics });
  const mail = mailHandlers(world, root, undefined, plugins.callerPlugin, plugins.constraints);
  expect(execute(writer, seed, owner, mail('organization.create')).status).toBe('applied');

  const rows = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = {
    world,
    readRow(ref: { domain: string; id: string }) {
      const row = rows.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    },
  };

  const applyHandler = (wire: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt> =>
    Promise.resolve(execute(writer, wire, caller, mail('organization.apply')));
  const pluginCall = plugins.toolsCallHandler(applyHandler);
  const baseMutations = worldMutations(db, mail, caller => caller.principal === 'owner', undefined, plugins.constraints);
  const workMutations = assignmentHandlers({
    sessions: { revoke: () => ({ rows: [] }) },
    settingsFor: () => ({
      execution: instance, accountRef: 'acc', accountConfigVersion: '1', model: 'claude-sonnet-5-5',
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
      if (['conversation.subscribe', 'activity.subscribe', 'inbox.subscribe', 'runtime.status', 'tools.list', 'system.subscribe'].includes(method)) continue;
      if (method === 'tools.call') {
        handlers.set(method, pluginCall);
        continue;
      }
      const handler = mutations.get(method);
      if (handler) {
        handlers.set(method, async (wire, caller) => execute(writer, wire, caller, handler));
      } else if (method === 'conversation.readRounds') {
        handlers.set(method, async request => ({
          watermark: 1,
          entries: [],
          position: { complete: true },
          appliedMaxBytes: request.params.maxBytes,
          appliedTarget: request.target,
        }));
      } else if (method === 'activity.query') {
        handlers.set(method, async (request, caller) => readWorldActivity(
          db,
          world,
          { request: request as PublicRead['request'], caller, trustedOwner: false },
          { connectionGeneration: 1 },
        ));
      } else if (def.kind === 'query') {
        handlers.set(method, async (request, caller) => readWorldView(db, reader, { request, caller, trustedOwner: false }));
      } else {
        handlers.set(method, async wire => ({ status: 'applied', commandId: wire.commandId, commitSequence: 1, result: {} }));
      }
    }
  }

  const sessions = worldSessions(db);
  const tools = createSessionTools(groups, handlers, plugins.pluginToolSource, roleUpfrontToolsLookup(db, world), activeSessionLookup(db));

  function issueMcpFor(roleId: string, suffix = '', attemptId?: string) {
    const role: RoleAddress = { ...world, roleId };
    const tag = roleId + (suffix ? '-' + suffix : '');
    const seat = { role, sessionId: 'sess-' + tag, occupancyGeneration: 1 };
    const tree = { treeId: 'tree-' + tag, launchId: 'launch-' + tag, treeGeneration: 1 };
    const issued = issueSessionToken({ ...seat, execution: instance, scope: 'world', worldId: world.worldId, tree });
    const tokenDigest = sessionDigest(issued.secret);
    writer.commit({ ...seed, commandId: 'tok-' + tag }, owner, tx => {
      tx.apply(issued.changes);
      if (attemptId) {
        put(tx, { domain: 'occupancy.current', id: roleId }, { ...seat, attemptId });
        put(tx, { domain: 'occupancy.attempt', id: attemptId }, {
          binding: { round: { ...seat, attemptId, roundId: 'round-1' } }, tree, state: 'inRound',
        });
      }
      return { commandId: 'tok-' + tag, status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });

    let seq = 0;
    const rpc = async (method: string, params: unknown, proxyCommandId?: string) => {
      const id = ++seq;
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      const http = 'POST /' + issued.secret + ' HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
      const response = await sessionHttpReply(tools, {
        bytesBase64: Buffer.from(http).toString('base64'),
        commandId: proxyCommandId ?? ('proxy-' + id),
      }, path => sessions.authenticate(sessionDigest(path), instance));
      const [head, json] = Buffer.from(response, 'base64').toString().split('\r\n\r\n');
      expect(head).toMatch(/^HTTP\/1\.1 200/);
      return JSON.parse(json!);
    };
    const callTool = async (name: string, args: Record<string, unknown>, proxyCommandId?: string): Promise<{
      rpcError?: { code: number; message: string };
      isError: boolean;
      payload: Record<string, unknown>;
    }> => {
      const reply = await rpc('tools/call', { name, arguments: args }, proxyCommandId);
      if (reply.error) return { isError: true, rpcError: reply.error as { code: number; message: string }, payload: {} };
      return {
        isError: reply.result.isError === true,
        payload: JSON.parse(reply.result.content[0].text) as Record<string, unknown>,
      };
    };
    return { role, secret: issued.secret, tokenDigest, rpc, callTool };
  }

  const runOwner = async (method: string, target: typeof world | RoleAddress | typeof instance, params: Record<string, unknown>, expectedVersion?: number): Promise<Record<string, unknown>> => {
    const wire: WireCommandEnvelope = {
      protocolMajor: 1, commandId: 'owner-' + method + '-' + Math.random().toString(36).slice(2),
      method, target, params, ...(expectedVersion !== undefined && { expectedVersion }),
    };
    if (method === 'organization.read') {
      const read = snapshotReader(db);
      return { worlds: [await readRoster(world, { read: async query => read(query ?? {}) })] };
    }
    if (method === 'tools.call') return await pluginCall(wire, owner) as unknown as Record<string, unknown>;
    const handler = mutations.get(method);
    if (handler) return execute(writer, wire, owner, handler) as unknown as Record<string, unknown>;
    return readWorldView(db, reader, { request: wire, caller: owner, trustedOwner: true }) as unknown as Record<string, unknown>;
  };

  return { root, instance, world, workspace, db, writer, owner, pluginHost, tools, issueMcpFor, runOwner };
}

it('logs the MCP plugin call with its role, active attempt and result but no input or output', async () => {
  const root = makeTmp('rd-tool-ops-');
  const diagnostics = createDiagnostics({ root, component: 'engine', build: 'test', launchId: 'engine-1' });
  const env = await createRoleToolsEnv(diagnostics);
  const raw = env.issueMcpFor('raw', '', 'attempt-7');
  const reply = await raw.callTool('templates_createOrganization', { templateId: 'template-company', name: 'private-org' }, 'create-org');
  expect(reply.isError).toBe(false);
  await diagnostics.flush();
  const lines = await logs(root, { components: ['engine'], method: 'tools.call' });
  expect(lines).toMatchObject([{ kind: 'op', commandId: 'create-org', toolName: 'templates.createOrganization',
    pluginId: 'template-runner', roleId: 'raw', attemptId: 'attempt-7', durationMs: expect.any(Number), result: 'applied' }]);
  const written = JSON.stringify(lines);
  expect(written).not.toContain('private-org');
  expect(written).not.toContain((reply.payload.result as { output: { orgId: string } }).output.orgId);
  expect(written).not.toContain(raw.secret);
});

it('logs a plugin error without attributing it to another session’s attempt or to input ids', async () => {
  const root = makeTmp('rd-tool-error-');
  const diagnostics = createDiagnostics({ root, component: 'engine', build: 'test', launchId: 'engine-1' });
  const env = await createRoleToolsEnv(diagnostics);
  const raw = env.issueMcpFor('raw', 'old');
  env.issueMcpFor('raw', 'new', 'attempt-new');
  await raw.callTool('templates_list', { roleId: 'fake-role', attemptId: 'fake-attempt' }, 'bad-input');
  await diagnostics.flush();
  const [line] = await logs(root, { commandId: 'bad-input' });
  expect(line).toMatchObject({ roleId: 'raw', toolName: 'templates.list', pluginId: 'template-runner', result: 'INVALID_ARGUMENT' });
  expect(line).not.toHaveProperty('attemptId');
  expect(JSON.stringify(line)).not.toContain('fake-');
});

describe('Role upfront tool sets, all-tool discovery, and handoff capacity alignment', () => {
  it('assigns exact upfront tool lists for common defaults, RAW (without templates_*), template roles, and spawnWorker while allowing RAW to discover and invoke templates', async () => {
    const env = await createRoleToolsEnv();

    // Create company org + business/department/worker/pm/leader via public tools.call.
    const orgRes = await env.runOwner('tools.call', env.world, {
      name: 'templates.createOrganization', input: { templateId: 'template-company', name: '测试公司' },
    }) as { status: string; result: { output: { orgId: string } } };
    expect(orgRes.status).toBe('applied');
    const orgId = orgRes.result.output.orgId;

    const bizId = ((await env.runOwner('tools.call', env.world, {
      name: 'templates.addNode', input: { orgId, kind: 'business', name: '主业务' },
    })) as { result: { output: { nodeId: string } } }).result.output.nodeId;
    const deptId = ((await env.runOwner('tools.call', env.world, {
      name: 'templates.addNode', input: { orgId, kind: 'department', name: '研发部', parentNodeId: bizId },
    })) as { result: { output: { nodeId: string } } }).result.output.nodeId;

    const workerRoleId = ((await env.runOwner('tools.call', env.world, {
      name: 'templates.addRole', input: { orgId, kind: 'worker', nodeId: deptId },
    })) as { result: { output: { roleId: string } } }).result.output.roleId;
    const pmRoleId = ((await env.runOwner('tools.call', env.world, {
      name: 'templates.addRole', input: { orgId, kind: 'pm', nodeId: deptId },
    })) as { result: { output: { roleId: string } } }).result.output.roleId;
    const leaderRoleId = ((await env.runOwner('tools.call', env.world, {
      name: 'templates.addRole', input: { orgId, kind: 'leader', nodeId: bizId },
    })) as { result: { output: { roleId: string } } }).result.output.roleId;

    // Owner manually creates a role without upfrontTools, plus verifies node rejects upfrontTools.
    expect(await env.runOwner('organization.create', env.world, {
      kind: 'role', id: 'plain-role', displayName: '普通手建岗',
      executionScope: { scope: 'world', worldId: env.world.worldId },
    }, 0)).toMatchObject({ status: 'applied' });
    expect(await env.runOwner('organization.create', env.world, {
      kind: 'node', id: 'bad-node', displayName: '非法节点',
      executionScope: { scope: 'world', worldId: env.world.worldId },
      carriesBudget: true, carriesCredentials: false, upfrontTools: ['organization_read'],
    }, 0)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });

    const roster = await env.runOwner('organization.read', env.instance, {}) as {
      worlds: Array<{ structure: { objects: Array<{ subject: { kind: string; id: string }; settings?: { prompt?: string; upfrontTools?: string[] } }> } }>;
    };
    const objById = new Map(roster.worlds[0]!.structure.objects.filter(o => o.subject.kind === 'role').map(o => [o.subject.id, o]));
    expect(objById.get(BUILTIN_RAW_ROLE_ID)?.settings?.prompt).toBe(BUILTIN_RAW_DEFAULT_PROMPT);
    expect(BUILTIN_RAW_DEFAULT_PROMPT).not.toContain('模板工具');
    expect(objById.get(BUILTIN_RAW_ROLE_ID)?.settings?.upfrontTools).toEqual([...BUILTIN_RAW_UPFRONT_TOOLS]);
    expect(objById.get('plain-role')?.settings?.upfrontTools).toBeUndefined();

    // Discovery tools + common list must always appear on plain role.
    expect(BUILTIN_COMMON_UPFRONT_TOOLS).toEqual([]);
    const plainMcp = env.issueMcpFor('plain-role');
    const plainListed = ((await plainMcp.rpc('tools/list', {})).result.tools as Array<{ name: string; _meta?: object }>);
    expect(new Set(plainListed.map(t => t.name))).toEqual(new Set([
      ...BUILTIN_COMMON_UPFRONT_TOOLS, 'tools_search', 'tools_describe', 'tools_call',
    ]));
    expect(Buffer.byteLength(JSON.stringify(plainListed))).toBeLessThan(1450);
    for (const t of plainListed) expect(t._meta).toEqual({ 'anthropic/alwaysLoad': true });

    // Worker gets its three configured tools + discovery.
    const workerMcp = env.issueMcpFor(workerRoleId);
    const workerListed = ((await workerMcp.rpc('tools/list', {})).result.tools as Array<{ name: string; _meta?: object }>);
    expect(new Set(workerListed.map(t => t.name))).toEqual(new Set([
      'conversation_read', 'assignments_claim', 'artifacts_read',
      'tools_search', 'tools_describe', 'tools_call',
    ]));

    // PM and Leader get their three configured tools + discovery.
    const pmListed = ((await env.issueMcpFor(pmRoleId).rpc('tools/list', {})).result.tools as Array<{ name: string }>);
    const leaderListed = ((await env.issueMcpFor(leaderRoleId).rpc('tools/list', {})).result.tools as Array<{ name: string }>);
    const expectedMgr = new Set([
      'conversation_read',
      'assignments_delegate', 'organization_read',
      'tools_search', 'tools_describe', 'tools_call',
    ]);
    expect(new Set(pmListed.map(t => t.name))).toEqual(expectedMgr);
    expect(new Set(leaderListed.map(t => t.name))).toEqual(expectedMgr);

    // Temporary Worker spawned via organization_spawn_worker inherits its base role's upfrontTools.
    const pmMcp = env.issueMcpFor(pmRoleId);
    const spawned = await pmMcp.callTool('organization_spawn_worker', {
      params: { baseRoleId: workerRoleId, displayName: '临时小工' },
    });
    expect(spawned.isError).toBe(false);
    const spawnedRole = (spawned.payload.result as { role: RoleAddress }).role;
    const spawnedListed = ((await env.issueMcpFor(spawnedRole.roleId).rpc('tools/list', {})).result.tools as Array<{ name: string }>);
    expect(new Set(spawnedListed.map(t => t.name))).toEqual(new Set(workerListed.map(t => t.name)));

    // RAW gets built-in RAW list + discovery (NO templates_* tools upfront).
    const rawMcp = env.issueMcpFor(BUILTIN_RAW_ROLE_ID);
    const rawListed = ((await rawMcp.rpc('tools/list', {})).result.tools as Array<{ name: string; _meta?: object }>);
    // Guard the actual serialized list, including schema growth and descriptions.
    expect(Buffer.byteLength(JSON.stringify(rawListed))).toBeLessThan(3700);
    for (const listed of [plainListed, workerListed, pmListed, leaderListed]) {
      expect(Buffer.byteLength(JSON.stringify(listed))).toBeLessThan(8000);
    }
    const rawNames = new Set(rawListed.map(t => t.name));
    expect(rawNames).toEqual(new Set([...BUILTIN_RAW_UPFRONT_TOOLS, 'tools_search', 'tools_describe', 'tools_call']));
    expect([...rawNames].some(n => n.startsWith('templates_'))).toBe(false);

    // RAW discovers template tools from its empty-world prompt wording & natural CN/EN queries via tools_search.
    for (const query of ['模板工具', '用模板工具来建', '模板 建组织', '创建组织', 'template tool']) {
      const res = await rawMcp.callTool('tools_search', { query });
      expect(res.isError, query).toBe(false);
      const hits = (res.payload.tools as Array<{ name: string }>).map(t => t.name);
      expect(hits, query).toContain('templates_createOrganization');
    }

    const searchRes = await rawMcp.callTool('tools_search', { query: '模板' });
    expect(searchRes.isError).toBe(false);
    const searchHits = (searchRes.payload.tools as Array<{ name: string; description: string }>).map(t => t.name);
    expect(searchHits).toEqual(expect.arrayContaining(['templates_list', 'templates_createOrganization']));

    const listExample = (searchRes.payload.tools as Array<{ name: string; tools_call: Record<string, unknown> }>)
      .find(hit => hit.name === 'templates_list')!.tools_call;
    expect(listExample).toEqual({ name: 'templates_list', arguments: {} });
    expect((await rawMcp.callTool('tools_call', listExample)).isError).toBe(false);
    expect((await rawMcp.callTool('tools_call', { name: 'templates_list', params: {} })).isError).toBe(false);
    for (const [args, location] of [[{ params: { extra: true } }, '/params'], [{ params: {}, arguments: {} }, '/params'],
      [{ params: {}, expectedVersion: 0 }, '/params'], [{ target: env.world }, '/target'],
      [{ arguments: { params: {} } }, 'params.input']] as const) {
      const wrong = await rawMcp.callTool('tools_call', { name: 'templates_list', ...args });
      expect(wrong).toMatchObject({ isError: true, payload: { error: { location }, tools_call: listExample } });
    }
    expect((await rawMcp.callTool('tools_call', { name: 'templates_createOrganization', params: {} })).isError).toBe(true);

    const descRes = await rawMcp.callTool('tools_describe', { names: ['templates_createOrganization'] });
    expect(descRes.payload.tools).toMatchObject([{ tools_call: { name: 'templates_createOrganization',
      arguments: { templateId: '<templateId>', name: '<name>' } } }]);
    expect(descRes.isError).toBe(false);
    expect((descRes.payload.tools as Array<{ name: string; inputSchema: { required: string[] } }>)[0]!.inputSchema.required)
      .toEqual(['templateId', 'name']);

    const callCreate1 = await rawMcp.callTool('tools_call', {
      commandId: 'raw-idemp-create-org',
      name: 'templates_createOrganization',
      arguments: { templateId: 'template-company', name: 'RAW通过查工具建的新公司' },
    });
    const callCreate2 = await rawMcp.callTool('tools_call', {
      commandId: 'raw-idemp-create-org',
      name: 'templates_createOrganization',
      arguments: { templateId: 'template-company', name: 'RAW通过查工具建的新公司' },
    });
    expect(callCreate1.isError).toBe(false);
    expect(callCreate2.isError).toBe(false);
    expect(callCreate2.payload.result).toEqual(callCreate1.payload.result);

    const afterOrgs = (await env.runOwner('organization.read', env.instance, {}) as {
      worlds: Array<{ structure: { orgs: Array<{ displayName: string }> } }>;
    }).worlds[0]!.structure.orgs;
    expect(afterOrgs.filter(o => o.displayName === 'RAW通过查工具建的新公司')).toHaveLength(1);
  });

  it('forwards commandId verbatim and matches direct tools/call errors, hints, defaultTarget, and mcpToolCommand defaults', async () => {
    const env = await createRoleToolsEnv();
    const plainMcp = env.issueMcpFor(BUILTIN_RAW_ROLE_ID);

    // 1. Create a node to test out-of-list organization_update node office error hint parity + idempotent commandId.
    const bizRes = await env.runOwner('organization.create', env.world, {
      kind: 'node', id: 'biz-a', displayName: '节点A',
      executionScope: { scope: 'node', worldId: env.world.worldId, scopeId: 'biz-a' },
      carriesBudget: true, carriesCredentials: false,
    }, 0) as { status: string };
    expect(bizRes.status).toBe('applied');

    // Out-of-list tool: workspaces_read missing required target.
    const directMissing = await plainMcp.callTool('workspaces_read', { params: { location: { holder: env.instance, rootId: 'studio', relativePath: 'a.md' } } });
    const viaCallMissing = await plainMcp.callTool('tools_call', {
      name: 'workspaces_read',
      arguments: { params: { location: { holder: env.instance, rootId: 'studio', relativePath: 'a.md' } } },
    });
    expect(viaCallMissing.isError).toBe(true);
    expect(viaCallMissing.payload).toMatchObject({
      error: {
        code: (directMissing.payload!.error as Record<string, unknown>).code,
        location: (directMissing.payload!.error as Record<string, unknown>).location,
      },
      hint: directMissing.payload!.hint,
    });

    // Out-of-list tool: revisions_list bad subject kind (revisions_list is NOT in RAW's upfrontTools).
    const directBadKind = await plainMcp.callTool('revisions_list', {
      params: { subject: { kind: 'bogus', id: 'biz-a' } },
    });
    const viaCallBadKind = await plainMcp.callTool('tools_call', {
      name: 'revisions_list',
      arguments: { params: { subject: { kind: 'bogus', id: 'biz-a' } } },
    });
    expect(viaCallBadKind.isError).toBe(true);
    expect(viaCallBadKind.payload).toMatchObject({
      error: {
        code: (directBadKind.payload!.error as Record<string, unknown>).code,
        location: (directBadKind.payload!.error as Record<string, unknown>).location,
      },
      hint: directBadKind.payload!.hint,
    });

    // Out-of-list tool: revisions_list omits target -> defaultTarget completes worldAddress!
    const revsViaDiscovery = await plainMcp.callTool('tools_call', {
      name: 'revisions_list',
      arguments: { commandId: 'rev-cmd-1', params: { subject: { kind: 'node', id: 'biz-a' } } },
    });
    expect(revsViaDiscovery.isError).toBe(false);
    expect((revsViaDiscovery.payload.revisions as unknown[]).length).toBeGreaterThanOrEqual(1);

    // Out-of-list tool: organization_archive with invalid empty commandId inside inner arguments rejects identically.
    const directEmptyCmd = await plainMcp.callTool('organization_archive', {
      commandId: '',
      expectedVersion: 1,
      params: { subject: { kind: 'node', id: 'biz-a' } },
    });
    const viaEmptyCmd = await plainMcp.callTool('tools_call', {
      name: 'organization_archive',
      arguments: { commandId: '', expectedVersion: 1, params: { subject: { kind: 'node', id: 'biz-a' } } },
    });
    expect(viaEmptyCmd.isError).toBe(true);
    expect(viaEmptyCmd.payload).toMatchObject({
      error: {
        code: (directEmptyCmd.payload!.error as Record<string, unknown>).code,
        location: (directEmptyCmd.payload!.error as Record<string, unknown>).location,
        retry: (directEmptyCmd.payload!.error as Record<string, unknown>).retry,
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
      hint: directEmptyCmd.payload!.hint,
    });

    // mcpToolResult hint parity: setting changes.office on node returns node hint.
    const workerMcp = env.issueMcpFor('raw');
    const badOfficeDirect = await workerMcp.callTool('organization_update', {
      expectedVersion: 1,
      params: { subject: { kind: 'node', id: 'biz-a' }, changes: { office: env.workspace } },
    });
    const badOfficeViaCall = await workerMcp.callTool('tools_call', {
      name: 'organization_update',
      arguments: { expectedVersion: 1, params: { subject: { kind: 'node', id: 'biz-a' }, changes: { office: env.workspace } } },
    });
    expect(badOfficeViaCall.payload?.hint).toBe(badOfficeDirect.payload?.hint);
    expect(badOfficeViaCall.payload?.hint).toContain('changes.roots');

    // commandId forwarding on idempotent out-of-list state mutation: retrying organization_update at expectedVersion: 1 only succeeds on 2nd call if commandId is forwarded unchanged.
    const upd1 = await workerMcp.callTool('tools_call', {
      name: 'organization_update',
      arguments: {
        commandId: 'node-upd-idemp',
        expectedVersion: 1,
        params: { subject: { kind: 'node', id: 'biz-a' }, changes: { responsibility: '更新职责' } },
      },
    });
    const upd2 = await workerMcp.callTool('tools_call', {
      name: 'organization_update',
      arguments: {
        commandId: 'node-upd-idemp',
        expectedVersion: 1,
        params: { subject: { kind: 'node', id: 'biz-a' }, changes: { responsibility: '更新职责' } },
      },
    });
    expect(upd1.isError).toBe(false);
    expect(upd1.payload).toMatchObject({ status: 'applied', commandId: 'node-upd-idemp', result: { version: 2 } });
    expect(upd2.payload).toEqual(upd1.payload);

    // mcpToolCommand defaults parity via tools_call: omitted maxBytes on out-of-list conversation_read_rounds injects maxBytes=16000; omitted target & limit on activity_query defaults target + limit=20.
    const readRoundsViaCall = await workerMcp.callTool('tools_call', {
      name: 'conversation_read_rounds',
      arguments: { target: workerMcp.role, params: {} },
    });
    expect(readRoundsViaCall.isError, JSON.stringify(readRoundsViaCall.payload)).toBe(false);
    expect(readRoundsViaCall.payload.appliedMaxBytes).toBe(16000);
    expect(readRoundsViaCall.payload.appliedTarget).toEqual(workerMcp.role);

    for (let i = 1; i <= 25; i++) {
      const ask = await workerMcp.callTool('inbox_ask', {
        params: {
          itemId: 'act-' + i, messageId: 'msg-act-' + i, conversationId: 'owner/raw',
          body: '事件 ' + i, recipient: { ...env.world, kind: 'owner', subjectId: 'owner' },
        },
      });
      expect(ask.isError).toBe(false);
    }
    const activityViaCall = await workerMcp.callTool('tools_call', {
      name: 'activity_query',
      arguments: { params: {} },
    });
    expect(activityViaCall.isError).toBe(false);
    expect(activityViaCall.payload.events).toMatchObject(Array.from({ length: 20 }, (_, index) => ({
      kind: 'inbox.opened', data: { itemId: 'act-' + (index + 6), source: { sourceId: 'msg-act-' + (index + 6), recordId: expect.any(String) } },
    })));
  });

  it('clears frozenSessionTools entries on forgetSession and automatic eviction after token revocation', async () => {
    const env = await createRoleToolsEnv();
    const s1 = env.issueMcpFor(BUILTIN_RAW_ROLE_ID, 's1');
    const s2 = env.issueMcpFor(BUILTIN_RAW_ROLE_ID, 's2');

    // Cache s1's tools/list -> forgetSession removes it cleanly (true once, then false).
    expect((await s1.rpc('tools/list', {})).result.tools.length).toBeGreaterThan(0);
    expect(env.tools.forgetSession(s1.tokenDigest)).toBe(true);
    expect(env.tools.forgetSession(s1.tokenDigest)).toBe(false);

    // Re-cache s1, revoke its session token in DB, then open s2's tools/list -> s1 is evicted automatically without unbounded growth.
    expect((await s1.rpc('tools/list', {})).result.tools.length).toBeGreaterThan(0);
    env.writer.commit({
      protocolMajor: 1, commandId: 'revoke-s1', method: 'organization.create',
      target: env.instance, params: { workspace: env.workspace },
    }, env.owner, tx => {
      tx.apply(revokeSessionTokens(tx, [s1.tokenDigest]));
      return { commandId: 'revoke-s1', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });

    expect((await s2.rpc('tools/list', {})).result.tools.length).toBeGreaterThan(0);
    expect(env.tools.forgetSession(s1.tokenDigest)).toBe(false);
    expect(env.tools.forgetSession(s2.tokenDigest)).toBe(true);
  });

  it('treats explicitly stored settings.upfrontTools verbatim so removing a common tool takes effect identically in organization.read and next-round tools/list', async () => {
    const env = await createRoleToolsEnv();
    const orgRes = await env.runOwner('tools.call', env.world, {
      name: 'templates.createOrganization', input: { templateId: 'template-company', name: '裁剪测试公司' },
    }) as { result: { output: { orgId: string } } };
    const orgId = orgRes.result.output.orgId;
    const bizId = ((await env.runOwner('tools.call', env.world, {
      name: 'templates.addNode', input: { orgId, kind: 'business', name: '主线' },
    })) as { result: { output: { nodeId: string } } }).result.output.nodeId;
    const deptId = ((await env.runOwner('tools.call', env.world, {
      name: 'templates.addNode', input: { orgId, kind: 'department', name: '工程', parentNodeId: bizId },
    })) as { result: { output: { nodeId: string } } }).result.output.nodeId;
    const workerRoleId = ((await env.runOwner('tools.call', env.world, {
      name: 'templates.addRole', input: { orgId, kind: 'worker', nodeId: deptId },
    })) as { result: { output: { roleId: string } } }).result.output.roleId;

    const beforeObj = (await env.runOwner('organization.read', env.instance, {}) as {
      worlds: Array<{ structure: { objects: Array<{ subject: { kind: string; id: string }; version: number; settings?: { prompt?: string; terminal?: boolean; upfrontTools?: string[] } }> } }>;
    }).worlds[0]!.structure.objects.find(o => o.subject.kind === 'role' && o.subject.id === workerRoleId)!;

    // Remove two explicitly configured tools via organization.reviseSettings.
    const nextUpfront = beforeObj.settings!.upfrontTools!.filter(n => n !== 'conversation_read' && n !== 'artifacts_read');
    expect((await env.runOwner('organization.reviseSettings', env.world, {
      subject: { kind: 'role', id: workerRoleId },
      settings: { ...beforeObj.settings, upfrontTools: nextUpfront },
    }, beforeObj.version) as { status: string }).status).toBe('applied');

    const afterObj = (await env.runOwner('organization.read', env.instance, {}) as typeof beforeObj extends never ? never : {
      worlds: Array<{ structure: { objects: Array<{ subject: { kind: string; id: string }; settings?: { upfrontTools?: string[] } }> } }>;
    }).worlds[0]!.structure.objects.find(o => o.subject.kind === 'role' && o.subject.id === workerRoleId)!;
    expect(afterObj.settings?.upfrontTools).toEqual(nextUpfront);
    expect(afterObj.settings?.upfrontTools).not.toContain('conversation_read');

    const nextRoundMcp = env.issueMcpFor(workerRoleId, 'r2');
    const listedNames = ((await nextRoundMcp.rpc('tools/list', {})).result.tools as Array<{ name: string }>).map(t => t.name);
    expect(new Set(listedNames)).toEqual(new Set([...nextUpfront, 'tools_search', 'tools_describe', 'tools_call']));
    expect(listedNames).not.toContain('conversation_read');
    expect(listedNames).not.toContain('artifacts_read');
  });

  it('estimates handoff toolDescriptions capacity per target role rather than loading all 95 tools', async () => {
    const root = makeTmp('rd-handoff-role-budget-');
    const instance = { deviceId: 'host', instanceId: 'engine' };
    const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };
    const createCmd: CreateWorldRequest = {
      protocolMajor: 1, method: 'organization.create', commandId: 'mk-w', target: instance, params: { workspace },
    };
    const world = worldAddressFor(createCmd, owner);
    const db = openWorldDatabase({ path: ':memory:', world });
    cleanups.push(() => db.close());
    const writer = worldTransactions(db, world);
    const mail = mailHandlers(world, root);
    expect(execute(writer, createCmd, owner, mail('organization.create')).status).toBe('applied');

    // Create a narrow role (common defaults only) alongside builtin RAW.
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'mk-narrow', expectedVersion: 0, method: 'organization.create', target: world,
      params: { kind: 'role', id: 'narrow-role', displayName: '窄清单岗', executionScope: { scope: 'world', worldId: world.worldId } },
    }, owner, mail('organization.create')).status).toBe('applied');

    writeFileSync(join(root, 'execution.json'), JSON.stringify({
      accounts: {
        c1: {
          discovered: true, driverId: 'codex', authMode: 'subscription', configDir: root,
          executable: '/bin/codex', driverVersion: '0.1.0', model: 'codex-test', currency: 'USD', estimatedMicros: 1,
          estimateSource: 'test', windows: [],
          contextCapacity: { model: 'codex-test', contextTokens: 6_000, outputReserveTokens: 2_000, estimateMarginTokens: 500 },
        },
      },
      localAgents: [{
        name: 'Codex', executable: '/bin/codex', configDir: root, state: 'available',
        version: '0.171.0', driverVersion: '0.1.0', authenticated: true,
        registration: { driverId: 'codex', configRef: 'c1', authMode: 'subscription', execution: instance },
      }],
    }));
    refreshExecutionConfig(root);

    const bc = new BroadcastChannel('handoff-role-budget-' + Math.random().toString(36).slice(2));
    cleanups.push(() => bc.close());

    type BudgetHandler = (wire: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
    const budgetHandlers = new Map<string, BudgetHandler>();
    for (const group of groups) {
      for (const [method, def] of Object.entries(group.operations)) {
        if (def.mcp && !['tools.list', 'tools.call', 'runtime.status'].includes(method) && def.kind !== 'subscription') {
          budgetHandlers.set(method, async () => ({ status: 'applied', commandId: 'noop', result: {} }));
        }
      }
    }
    const tools = createSessionTools(groups, budgetHandlers, undefined, roleUpfrontToolsLookup(db, world));
    const options = { instance, launch: 'b', buildId: 'b', endpoint: { instanceId: instance.instanceId, instanceRoot: root } };
    const placement = worldPlacement({
      db, writer, commit: worldCommit(writer, world, owner),
      options: options as never, committed: bc, schedule() {}, profilesChanged() {},
      closeWorker: (() => ({ status: 'applied', commandId: 'close', result: {} })) as never,
      liveControls: new Map(), idle: new Map(),
      toolDescriptions: (role, tx) => JSON.stringify(tools.toolsForRole(role, undefined, tx)),
    });

    const narrowRole: RoleAddress = { ...world, roleId: 'narrow-role' };
    const rawRole: RoleAddress = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
    const runPlacement = (method: string, target: RoleAddress | typeof world, params: Record<string, unknown>, commandId: string, expectedVersion?: number) =>
      placement.handlers.get(method)!({
        protocolMajor: 1, commandId, method, target, params,
        ...(expectedVersion !== undefined && { expectedVersion }),
      } as WireCommandEnvelope, owner);

    const reg = await runPlacement('occupancy.registerAccount', world, {
      execution: instance, driverId: 'codex', configRef: 'c1', authMode: 'subscription',
    }, 'reg-c1');
    expect(reg.status).toBe('applied');
    const accountRef = String((reg as { status: string; result: Record<string, unknown> }).result.accountRef);

    const worldScope = { scope: 'world', worldId: world.worldId };
    for (const [role, tag] of [[narrowRole, 'n'], [rawRole, 'r']] as const) {
      expect(await runPlacement('occupancy.selectAgent', role, {
        agent: { driverId: 'codex', execution: instance }, loginRef: accountRef, scope: worldScope, occupancyGeneration: 0, model: 'codex-test',
      }, 'sel-' + tag, 0)).toMatchObject({ status: 'applied' });
      expect(await runPlacement('occupancy.start', role, {
        occupancyGeneration: 0, selection: { accountRef, model: 'codex-test' },
      }, 'start-' + tag)).toMatchObject({ status: 'applied' });
    }

    // A small window fits a narrow role and its discovery tools.
    const narrowHandoff = await runPlacement('occupancy.replace', narrowRole, {
      occupancyGeneration: 1, carryContext: false, selection: { accountRef, model: 'codex-test' },
    }, 'rep-narrow');
    expect(narrowHandoff).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });

    // The same window must still reject the larger RAW prompt before acceptance.
    const rawHandoff = await runPlacement('occupancy.replace', rawRole, {
      occupancyGeneration: 1, carryContext: false, selection: { accountRef, model: 'codex-test' },
    }, 'rep-raw');
    expect(rawHandoff).toMatchObject({ status: 'failed', error: { location: 'handoff.summary.inputTooLarge' } });
  });
});
