import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkSessionWrite, issueSessionToken, sessionDigest, type sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { ActivitySnapshot, CreateWorldRequest, InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { callCli, createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { failure } from '../../src/execution/broker.js';
import { readWorldActivity } from '../../src/runtime/activity-page.js';
import { groups, worldSessions } from '../../src/runtime/readers.js';
import type { PublicRead } from '../../src/runtime/world-views.js';
import { mailHandlers } from '../../src/server.js';

function change(domain: string, id: string, value: Record<string, unknown>, expectedVersion = 0) {
  return { ref: { domain, id }, expectedVersion, next: { version: expectedVersion + 1, value } };
}

function createActivityHarness(seedHeavy = true) {
  const instance: InstanceAddress = { deviceId: 'host', instanceId: 'engine' };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'repo', relativePath: '.' };
  const seed: CreateWorldRequest = {
    protocolMajor: 1,
    method: 'organization.create',
    commandId: 'setup',
    target: instance,
    params: { workspace },
  };
  const world = worldAddressFor(seed, owner);
  const role = (roleId: string) => ({ ...world, roleId });
  const db = openWorldDatabase({ path: ':memory:', world });
  const writer = worldTransactions(db, world, checkSessionWrite);
  const mail = mailHandlers(world);
  expect(execute(writer, seed, owner, mail('organization.create')).status).toBe('applied');

  const rawRole = role('raw');
  const rawToken = issueSessionToken({
    role: rawRole,
    execution: instance,
    sessionId: 'raw-session',
    occupancyGeneration: 1,
    scope: 'world',
    worldId: world.worldId,
    tree: { treeId: 'raw-tree', launchId: 'launch-1', treeGeneration: 1 },
  });
  writer.commit({ ...seed, commandId: 'session-raw' }, owner, tx => {
    tx.apply(rawToken.changes);
    return { commandId: 'session-raw', status: 'applied', commitSequence: tx.commitSequence, result: {} };
  });

  const extraRoles = ['pm', 'dev', 'qa', 'ops'] as const;
  let seq = 0;
  function commitEvents(events: Array<{
    eventId: string;
    kind: string;
    target: typeof world | ReturnType<typeof role>;
    data: Record<string, unknown>;
  }>, rows: ReturnType<typeof change>[] = []) {
    const commandId = `act-${++seq}`;
    writer.commit({ ...seed, commandId }, owner, tx => {
      tx.apply({
        ...(rows.length && { rows }),
        events: events.map(e => ({ ...e, commandId })),
      });
      return { commandId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
  }

  const expectedSummaryIds: string[] = [];
  const expectedNoisyIds: string[] = [];

  if (seedHeavy) {
    // Create heavy role definitions so unfiltered page-1 roleSnapshots are large (mirroring real dev-scale overflow).
    commitEvents([], extraRoles.flatMap(id => [
      change('organization.role', id, {
        displayName: id,
        prompt: `Role ${id} instruction block `.repeat(240),
      }),
      change('organization.worker', id, {
        role: role(id),
        scope: 'node',
        worldId: world.worldId,
        scopeId: 'main',
        version: 1,
        archived: false,
      }),
    ]));

    const summaryKinds = [
      'organization.changed',
      'assignments.dispatched',
      'assignments.delivered',
      'round.dispatch',
      'occupancy.placement',
      'occupancy.interrupt',
      'conversation.sent',
      'budget.settled',
    ] as const;
    const noisyKinds = [
      'budget.usage',
      'budget.reserved',
      'budget.released',
      'conversations.roundDelivery',
    ] as const;

    for (let r = 1; r <= 7; r += 1) {
      const sKind = summaryKinds[r % summaryKinds.length]!;
      const sId = `sum-${r}`;
      expectedSummaryIds.push(sId);
      commitEvents([
        {
          eventId: sId,
          kind: sKind,
          target: role(r % 2 === 0 ? 'dev' : 'pm'),
          data: { round: r, kind: sKind, body: `round ${r} status `.repeat(95) },
        },
      ]);

      // Mix > 80 noisy internal telemetry events across 7 rounds.
      for (let j = 0; j < 12; j += 1) {
        const nKind = noisyKinds[(r + j) % noisyKinds.length]!;
        const nId = `noise-${r}-${j}`;
        expectedNoisyIds.push(nId);
        commitEvents([
          {
            eventId: nId,
            kind: nKind,
            target: role('dev'),
            data: { round: r, step: j, nKind, payload: `meter-${r}-${j}-`.repeat(60) },
          },
        ]);
      }
    }

    // Explicit interrupt event must stay visible to agents under default MCP filtering.
    expectedSummaryIds.push('interrupt-pm');
    commitEvents([
      {
        eventId: 'interrupt-pm',
        kind: 'occupancy.interrupt',
        target: role('pm'),
        data: { reason: 'ownerInterrupt', round: 7 },
      },
    ]);

    // Hidden action-source event must stay redacted from other roles on MCP too.
    const secretSource = { holder: world, sourceId: 'mcp-priv-action', round: { role: role('dev'), attemptId: 'att-1', sessionId: 's-1', occupancyGeneration: 1 } };
    commitEvents([
      {
        eventId: 'blind-secret',
        kind: 'round.dispatch',
        target: role('dev'),
        data: { originalAction: secretSource, secret: 'do-not-leak' },
      },
    ], [
      change('conversations.blindReply', 'mcp-sealed-reply', {
        conversationId: 'blind/pm',
        replyId: 'mcp-sealed-reply',
        memberVersion: 1,
        body: 'sealed reply',
        author: { ...world, kind: 'role', subjectId: 'pm' },
        collector: { ...world, kind: 'role', subjectId: 'dev' },
        sourceRefs: [secretSource],
        receipt: { commandId: 'priv-cmd', commitSequence: 1 },
      }),
      change('execution.finalEvidence', 'mcp-priv-action', {
        ...secretSource, kind: 'action', occurredAtMs: 100, body: 'mcp-priv-action',
        scope: 'node', worldId: world.worldId, scopeId: 'main', commandId: 'priv-cmd', causeId: 'origin', settingsVersion: 'v1',
      }),
      change('memory.roundSource', 'mcp-priv-action', {
        ...secretSource, scope: 'node', worldId: world.worldId, scopeId: 'main',
        commandId: 'priv-cmd', causeId: 'origin', settingsVersion: 'v1',
      }),
    ]);
  }

  type Handler = (wire: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  handlers.set('activity.query', async (request, caller) => readWorldActivity(
    db,
    world,
    { request: request as PublicRead['request'], caller, trustedOwner: false },
    { connectionGeneration: 1 },
  ));

  const tools = createSessionTools(groups, handlers);
  const sessions = worldSessions(db);
  let rpcId = 0;

  async function mcpCallRaw(method: string, params: unknown) {
    const id = ++rpcId;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const http = `POST /${rawToken.secret} HTTP/1.1\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    const encoded = await sessionHttpReply(
      tools,
      { bytesBase64: Buffer.from(http).toString('base64'), commandId: `mcp-${id}` },
      path => sessions.authenticate(sessionDigest(path), instance),
    );
    const [status, json] = Buffer.from(encoded, 'base64').toString().split('\r\n\r\n');
    expect(status).toMatch(/^HTTP\/1.1 200/);
    return JSON.parse(json!);
  }

  function directQuery(params: Record<string, unknown>, asOwner = true): ActivitySnapshot {
    return readWorldActivity(
      db,
      world,
      {
        request: { protocolMajor: 1, commandId: `dir-${++rpcId}`, method: 'activity.query', target: world, params } as PublicRead['request'],
        caller: asOwner ? owner : {
          source: instance,
          principal: 'role',
          subjectId: rawRole.roleId,
          sourceGeneration: 1,
        },
        trustedOwner: asOwner,
      },
      { connectionGeneration: 1 },
    ) as ActivitySnapshot;
  }

  return {
    world,
    owner,
    role,
    commitEvents,
    expectedSummaryIds,
    expectedNoisyIds,
    mcpCallRaw,
    directQuery,
    close: () => db.close(),
  };
}

it('keeps MCP default activity_query bounded well under token limit while preserving full UI/CLI reads and cursor detail access', async () => {
  const h = createActivityHarness();
  try {
    // 1. Verify MCP tool schema exposes the new filtering & size-cap parameters.
    const described = await h.mcpCallRaw('tools/call', { name: 'tools_describe', arguments: { names: ['activity_query'] } });
    type ListedTool = { name: string; inputSchema: { properties: { params?: { properties?: Record<string, unknown> } } } };
    const tool = (JSON.parse(described.result.content[0].text).tools as ListedTool[]).find(t => t.name === 'activity_query');
    expect(tool).toBeDefined();
    const paramProps = Object.keys(tool!.inputSchema.properties.params?.properties ?? {});
    expect(paramProps).toEqual(expect.arrayContaining(['limit', 'kinds', 'excludeKinds', 'includeRoleSnapshots', 'maxBytes', 'roleId', 'cursor']));

    // 2. Verify unfiltered UI/CLI direct query (Owner and Role) still receives page-1 roleSnapshots and up to 100 events (> 90 KB baseline).
    const directUi = h.directQuery({});
    const directBytes = Buffer.byteLength(JSON.stringify(directUi));
    expect(directBytes).toBeGreaterThan(90_000);
    expect(directUi.events.filter(e => e.kind === 'activity.roleSnapshot')).toHaveLength(5);
    expect(directUi.events.some(e => e.kind === 'budget.usage')).toBe(true);
    expect(directUi.events.some(e => e.eventId === 'blind-secret')).toBe(true);

    const directRoleScoped = h.directQuery({ roleId: 'pm' }, false);
    expect(directRoleScoped.events.some(e => e.kind === 'activity.roleSnapshot')).toBe(true);
    expect(directRoleScoped.events.some(e => e.eventId === 'blind-secret')).toBe(false);

    // 3. Verify MCP default call without target or filter params stays <= 16000 bytes, excludes high-frequency details, and preserves occupancy.interrupt + summaries.
    const requiredExcludedKinds = [
      'budget.usage',
      'budget.reserved',
      'budget.released',
      'conversations.roundDelivery',
    ];
    const seenDefaultIds: string[] = [];
    let cursor: string | undefined;
    do {
      const reply = await h.mcpCallRaw('tools/call', {
        name: 'activity_query',
        arguments: { params: cursor ? { cursor } : {} },
      });
      expect(reply.result.isError).toBe(false);
      const text = String(reply.result.content[0].text);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16000);
      const page = JSON.parse(text) as ActivitySnapshot;
      expect(page.events.length).toBeLessThanOrEqual(20);
      for (const ev of page.events) {
        expect(ev.kind).not.toBe('activity.roleSnapshot');
        expect(requiredExcludedKinds).not.toContain(ev.kind);
        expect(ev.eventId).not.toBe('blind-secret');
        seenDefaultIds.push(ev.eventId);
      }
      cursor = page.position.nextCursor;
    } while (cursor);

    for (const id of h.expectedSummaryIds) expect(seenDefaultIds).toContain(id);
    expect(seenDefaultIds).toContain('interrupt-pm');
    for (const noisyId of h.expectedNoisyIds) expect(seenDefaultIds).not.toContain(noisyId);
    expect(new Set(seenDefaultIds).size).toBe(seenDefaultIds.length);

    // 4. Verify on-demand detail retrieval over MCP (excludeKinds: []) still enforces maxBytes & paginates completely without leaking blind events.
    const seenAllVisibleIds: string[] = [];
    let rawCursor: string | undefined;
    let rawPages = 0;
    do {
      const reply = await h.mcpCallRaw('tools/call', {
        name: 'activity_query',
        arguments: { target: h.world, params: { excludeKinds: [], ...(rawCursor && { cursor: rawCursor }) } },
      });
      expect(reply.result.isError).toBe(false);
      const text = String(reply.result.content[0].text);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16000);
      const page = JSON.parse(text) as ActivitySnapshot;
      expect(page.events.some(e => e.kind === 'activity.roleSnapshot')).toBe(false);
      for (const ev of page.events) {
        expect(ev.eventId).not.toBe('blind-secret');
        seenAllVisibleIds.push(ev.eventId);
      }
      rawCursor = page.position.nextCursor;
      rawPages += 1;
    } while (rawCursor);

    expect(rawPages).toBeGreaterThan(1);
    for (const id of h.expectedNoisyIds) expect(seenAllVisibleIds).toContain(id);
    expect(new Set(seenAllVisibleIds).size).toBe(seenAllVisibleIds.length);

    // 5. Verify on-demand roleSnapshot, role-scoped includeRoleSnapshots, and kinds filtering on MCP obey maxBytes.
    const roleSnapReply = await h.mcpCallRaw('tools/call', {
      name: 'activity_query',
      arguments: { target: h.world, params: { kinds: ['activity.roleSnapshot'] } },
    });
    expect(roleSnapReply.result.isError).toBe(false);
    const roleSnapText = String(roleSnapReply.result.content[0].text);
    expect(Buffer.byteLength(roleSnapText)).toBeLessThanOrEqual(16000);
    const roleSnapPage = JSON.parse(roleSnapText) as ActivitySnapshot;
    expect(roleSnapPage.events.length).toBeGreaterThan(0);
    expect(roleSnapPage.events.every(e => e.kind === 'activity.roleSnapshot')).toBe(true);

    const scopedRoleReply = await h.mcpCallRaw('tools/call', {
      name: 'activity_query',
      arguments: { target: h.world, params: { roleId: 'pm', includeRoleSnapshots: true } },
    });
    expect(scopedRoleReply.result.isError).toBe(false);
    const scopedRoleText = String(scopedRoleReply.result.content[0].text);
    expect(Buffer.byteLength(scopedRoleText)).toBeLessThanOrEqual(16000);
    const scopedRolePage = JSON.parse(scopedRoleText) as ActivitySnapshot;
    expect(scopedRolePage.events.some(e => e.kind === 'activity.roleSnapshot')).toBe(true);
    expect(scopedRolePage.events.some(e => e.kind !== 'activity.roleSnapshot')).toBe(true);

    // 6. Verify invalid parameter rejection on both MCP schema validation and direct readWorldActivity.
    for (const bad of [{ limit: 0 }, { limit: 101 }, { maxBytes: 1024 }, { kinds: [] }]) {
      const errReply = await h.mcpCallRaw('tools/call', {
        name: 'activity_query',
        arguments: { target: h.world, params: bad },
      });
      expect(errReply.result.isError).toBe(true);
      expect(() => h.directQuery(bad)).toThrow(/INVALID_ARGUMENT|params\./);
    }
  } finally {
    h.close();
  }
});

it('caps MCP default activity_query pages at 20 entries even when total byte size is small', async () => {
  const h = createActivityHarness(false);
  try {
    const shortIds: string[] = [];
    for (let i = 1; i <= 25; i += 1) {
      const id = `short-${i}`;
      shortIds.push(id);
      h.commitEvents([{ eventId: id, kind: 'round.dispatch', target: h.role('pm'), data: { n: i } }]);
    }

    const page1Reply = await h.mcpCallRaw('tools/call', {
      name: 'activity_query',
      arguments: { params: {} },
    });
    expect(page1Reply.result.isError).toBe(false);
    const page1Text = String(page1Reply.result.content[0].text);
    // Keep total bytes well below 16000 so limit=20 (not maxBytes) controls page 1.
    expect(Buffer.byteLength(page1Text)).toBeLessThan(12000);
    const page1 = JSON.parse(page1Text) as ActivitySnapshot;
    expect(page1.events).toHaveLength(20);
    expect(page1.events.map(e => e.eventId)).toEqual(shortIds.slice(5));
    expect(page1.position.complete).toBe(false);
    expect(page1.position.nextCursor).toBeDefined();

    const page2Reply = await h.mcpCallRaw('tools/call', {
      name: 'activity_query',
      arguments: { params: { cursor: page1.position.nextCursor } },
    });
    expect(page2Reply.result.isError).toBe(false);
    const page2 = JSON.parse(String(page2Reply.result.content[0].text)) as ActivitySnapshot;
    expect(page2.events.length).toBeGreaterThanOrEqual(6);
    expect(page2.position.nextCursor).toBeUndefined();
    for (const id of shortIds.slice(0, 5)) expect(page2.events.map(e => e.eventId)).toContain(id);

    const allReturned = [...page1.events, ...page2.events].map(e => e.eventId);
    expect(new Set(allReturned).size).toBe(page1.events.length + page2.events.length);
    for (const id of shortIds) expect(allReturned).toContain(id);
  } finally {
    h.close();
  }
});

it('applies identical activity.query/readRounds defaults and hints through callCli and failure as MCP', async () => {
  const instance: InstanceAddress = { deviceId: 'host', instanceId: 'engine' };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'repo', relativePath: '.' };
  const seed: CreateWorldRequest = {
    protocolMajor: 1,
    method: 'organization.create',
    commandId: 'setup-cli-mcp',
    target: instance,
    params: { workspace },
  };
  const world = worldAddressFor(seed, owner);
  const role = { ...world, roleId: 'raw' };
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const writer = worldTransactions(db, world, checkSessionWrite);
    const mail = mailHandlers(world);
    expect(execute(writer, seed, owner, mail('organization.create')).status).toBe('applied');
    const rawToken = issueSessionToken({
      role,
      execution: instance,
      sessionId: 'raw-session-cli',
      occupancyGeneration: 1,
      scope: 'world',
      worldId: world.worldId,
      tree: { treeId: 'raw-tree', launchId: 'launch-cli', treeGeneration: 1 },
    });
    writer.commit({ ...seed, commandId: 'token-cli' }, owner, tx => {
      tx.apply(rawToken.changes);
      return { commandId: 'token-cli', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });

    for (let i = 1; i <= 25; i++) {
      const cmdId = `act-cli-${i}`;
      writer.commit({ ...seed, commandId: cmdId }, owner, tx => {
        tx.apply({ events: [{ eventId: `ev-${i}`, kind: 'round.dispatch', target: role, data: { n: i }, commandId: cmdId }] });
        return { commandId: cmdId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
      });
    }

    let seenReadRoundsMaxBytes: unknown;
    type Handler = (wire: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
    const handlers = new Map<string, Handler>();
    handlers.set('activity.query', async (request, caller) => readWorldActivity(
      db,
      world,
      { request: request as PublicRead['request'], caller, trustedOwner: false },
      { connectionGeneration: 1 },
    ));
    handlers.set('conversation.readRounds', async request => {
      seenReadRoundsMaxBytes = request.params.maxBytes;
      return { watermark: 1, entries: [], position: { complete: true } };
    });
    handlers.set('organization.update', async request => ({
      commandId: request.commandId,
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'params.changes.office', correlationId: request.commandId },
    }));

    const tools = createSessionTools(groups, handlers);
    const sessions = worldSessions(db);

    const cliActivity = await callCli(tools, sessions, rawToken.secret, instance, instance, {
      protocolMajor: 1, commandId: 'cli-act', method: 'activity.query', target: world, params: {},
    }) as ActivitySnapshot;
    expect(cliActivity.events).toHaveLength(20);
    expect(cliActivity.events.some(e => e.kind === 'activity.roleSnapshot')).toBe(false);

    await callCli(tools, sessions, rawToken.secret, instance, instance, {
      protocolMajor: 1, commandId: 'cli-rounds', method: 'conversation.readRounds', target: role, params: {},
    });
    expect(seenReadRoundsMaxBytes).toBe(16000);

    const cliUpdateErr = await callCli(tools, sessions, rawToken.secret, instance, instance, {
      protocolMajor: 1,
      commandId: 'cli-hint',
      method: 'organization.update',
      target: world,
      expectedVersion: 1,
      params: { subject: { kind: 'node', id: 'n1' }, changes: { office: workspace } },
    }) as { hint?: string };
    expect(cliUpdateErr.hint).toBe('给节点设工作目录请用 changes.roots，填写 preferredRoot 和 roots 列表。');

    const brokerErr = failure({
      error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'expectedVersion', correlationId: 'old' },
      hint: '缺少 expectedVersion。',
    }, 'cmd-hint');
    expect(brokerErr).toEqual({
      error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'expectedVersion', correlationId: 'cmd-hint' },
      hint: '缺少 expectedVersion。',
    });
  } finally {
    db.close();
  }
});
