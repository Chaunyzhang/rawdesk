import { DatabaseSync } from 'node:sqlite';
import { modelReads, readRevision } from '../../src/mcp/model-reads.js';
import { expect, it, vi } from 'vitest';
import type { TransactionPort, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { groups, readTools, worldReaders } from '../../src/runtime/readers.js';

const execution = { deviceId: 'host', instanceId: 'engine' };
const role = { ...execution, worldId: 'a'.repeat(64), roleId: 'raw' };
const session: SessionToken = { role, execution, sessionId: 's', occupancyGeneration: 1, scope: 'world',
  worldId: role.worldId, tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 }, tokenDigest: 'digest', revoked: false };
const other = { ...role, roleId: 'other' };
const round = { role: other, sessionId: 'agent', occupancyGeneration: 3, roundId: 'r', attemptId: 'a' };

function harness(method: string, read: (wire: WireCommandEnvelope, preview?: boolean) => unknown, reads?: ReturnType<typeof modelReads>,
  active?: (digest: string) => boolean) {
  const tools = createSessionTools(groups, new Map([[method, async (wire: WireCommandEnvelope, _caller: unknown, preview?: boolean) => read(wire, preview)]]), undefined, undefined, active, reads);
  let id = 0;
  return async (name: string, args: object) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
    const bytesBase64 = Buffer.from('POST /fixture HTTP/1.1\r\n\r\n' + body).toString('base64');
    const response = await sessionHttpReply(tools, { bytesBase64, commandId: 'request-' + id }, () => session);
    const reply = JSON.parse(Buffer.from(response, 'base64').toString().split('\r\n\r\n')[1]!);
    expect(reply.error).toBeUndefined();
    return { failed: reply.result.isError, value: JSON.parse(reply.result.content[0].text) };
  };
}

it('reads fresh state for direct, discovered and expanded tools, including permission loss', async () => {
  let calls = 0;
  const attempt = { state: 'running', binding: { model: 'model', round, prompt: 'hidden'.repeat(500) }, tree: session.tree };
  const call = harness('occupancy.status', wire => {
    expect(wire).not.toHaveProperty('fullResult');
    if (++calls > 3) throw localFailure('ACCESS_DENIED', wire.commandId);
    return { attempt, commitSequence: calls };
  });
  const args = { target: other, params: {} };
  const request = { name: 'occupancy_status', arguments: args };
  const first = await call(request.name, args);
  expect(first.value).toMatchObject({ view: 'summary', commitSequence: 1,
    attempt: { state: 'running', binding: { model: 'model', round: { attemptId: 'a' } } } });
  expect(JSON.stringify(first.value)).not.toContain('hidden');
  expect((await call('tools_call', { ...request, fullResult: false })).value.commitSequence).toBe(2);
  const full = { ...request, fullResult: true };
  expect((await call('tools_call', full)).value).toEqual({ attempt, commitSequence: 3 });
  expect(await call('tools_call', full)).toMatchObject({ failed: true, value: { error: { code: 'ACCESS_DENIED' } } });
  expect((await call('tools_call', { ...full, fullResult: 'true' })).failed).toBe(true);
  expect((await call('tools_call', { ...full, arguments: { ...args, target: { ...other, worldId: 'b'.repeat(64) } } })).failed).toBe(true);
  expect(calls).toBe(4);
});

it('defaults only a named conversation to the authenticated role and preserves explicit targets', async () => {
  const targets: unknown[] = [];
  const call = harness('conversation.read', wire => {
    targets.push(wire.target);
    return { entries: [] };
  });
  const name = 'conversation_read', params = { conversationId: 'council' };
  expect((await call('tools_call', { name, params, fullResult: true })).failed).toBe(false);
  expect((await call(name, { params })).failed).toBe(false);
  expect((await call(name, { params, target: other })).failed).toBe(false);
  expect(await call(name, { params: {} })).toMatchObject({ failed: true, value: {
    error: { location: '/target' }, hint: expect.stringContaining('roleId'),
  } });
  expect((await call(name, { params, target: {} })).failed).toBe(true);
  expect((await call(name, { params, target: { ...other, worldId: 'elsewhere' } })).failed).toBe(true);
  expect((await call('tools_call', { name, params, arguments: { target: other } })).failed).toBe(true);
  expect(targets).toEqual([role, role, other]);
});

it('points a binding conflict to the same scope without rewriting or retrying the command', async () => {
  const changed = { status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'expectedVersion', retry: 'reconcileFirst' } };
  const handler = vi.fn(() => changed);
  const call = harness('occupancy.selectAgent', handler);
  const request = { name: 'occupancy_select_agent', target: other, expectedVersion: 0, params: {
    agent: { driverId: 'codex', execution }, scope: { scope: 'world', worldId: role.worldId }, occupancyGeneration: 0,
  } };
  expect(await call('tools_call', request)).toEqual({ failed: true, value: {
    ...changed, hint: expect.stringMatching(/agents_bindings.*bindingVersion.*occupancyGeneration/),
  } });
  expect(handler).toHaveBeenCalledOnce();
  expect(handler).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: 0, target: other }), undefined);
});

it.each(['delegate', 'dispatch'])('guides a blocked %s only in default MCP output, preserving the receipt', async operation => {
  const delegate = operation === 'delegate';
  const worker = { ...role, roleId: 'data-analyst' };
  const params = delegate ? { task: '核对', prompt: '核对总数', to: worker.roleId } :
    { offeredTo: worker, body: '核对总数', messageId: 'msg', workspace: { ownerDeviceId: execution.deviceId, rootId: 'repo', relativePath: '.' } };
  const result = delegate ? { worker, assignmentId: 'job', displayName: '数据岗', claimed: false, created: false, conversationId: 'mail' } :
    { assignment: { assignmentId: 'job', offeredTo: worker }, version: 1, deliveries: [], worktrees: [] };
  const raw = { status: 'applied', commandId: 'd', commitSequence: 42,
    result: { ...result, reasonCode: 'notConnected', reason: '这个岗位没连 Agent，连上后自动开工。' } };
  const method = 'assignments.' + operation;
  const call = harness(method, wire => {
    expect(wire.params).toEqual(params);
    return raw;
  });
  const request = { name: 'assignments_' + operation, arguments: { commandId: 'd', target: role, params } };
  const direct = await call(request.name, request.arguments);
  expect(direct).toEqual({ failed: false, value: { ...raw, hint: expect.any(String) } });
  for (const phrase of [worker.roleId, '已排队', '光等不会开工', '勿重派', 'agents_bindings', 'agents_list',
    'occupancy_select_agent', '无权', 'conversation_send', '发起岗位']) expect(direct.value.hint).toContain(phrase);
  expect(await call('tools_call', request)).toEqual(direct);
  expect((await call('tools_call', { ...request, fullResult: true })).value).toEqual(raw);
  const tools = createSessionTools(groups, new Map([[method, async () => raw]]));
  expect(await tools.call({ ...request.arguments, protocolMajor: 1, method }, session)).toEqual(raw);
  expect(raw).not.toHaveProperty('hint');
});

it('keeps successful starts, other readiness reasons and denied delegations free of binding advice', async () => {
  const params = { task: '核对', prompt: '核对总数', to: other.roleId };
  for (const reasonCode of [undefined, 'agentUnavailable', 'loginRequired', 'quotaExhausted', 'rateLimited']) {
    const raw = { status: 'applied', result: { worker: other, ...(reasonCode && { reasonCode }) } };
    const call = harness('assignments.delegate', () => raw);
    expect((await call('assignments_delegate', { params })).value).toEqual(raw);
  }
  const denied = { status: 'failed', error: { code: 'ACCESS_DENIED' } };
  const call = harness('assignments.delegate', () => denied);
  expect(await call('assignments_delegate', { params })).toEqual({ failed: true, value: denied });
});

it('keeps rework evidence, both versions and remote addresses available without expanding', async () => {
  const peer = { ...other, deviceId: 'peer' };
  const deliveries = [1, 2].map(n => ({ delivery: { deliveryId: 'v' + n, sender: round, mail: { role, position: n } },
    message: { messageId: 'm' + n, body: '核对 ' + n, attachments: [{ digest: 'sha-' + n }], round } }));
  const todos = [{ todoId: 'accept:v2', status: 'accepted', acceptance: '核对完成' }];
  const data = { assignment: { origin: { role }, offeredTo: peer, assignmentId: 'job' }, claim: { claimant: round },
    state: { assignee: other, status: 'claimed' }, version: 4, deliveries, todos };
  const call = harness('assignments.read', () => data);
  const args = { params: { assignmentId: 'job' } };
  const { value } = await call('assignments_read', args);
  expect(value).toMatchObject({ view: 'summary', version: 4, todos, assignment: { offeredTo: peer },
    state: { status: 'claimed' }, deliveries: deliveries.map(({ delivery, message }) => ({ delivery: { deliveryId: delivery.deliveryId },
      message: { body: message.body, attachments: message.attachments, messageId: message.messageId } })) });
  expect(value.state.assignee).toEqual({ roleId: other.roleId });
  expect((await call('tools_call', { name: 'assignments_read', arguments: args, fullResult: true })).value).toEqual(data);
  expect(data.deliveries[0]!.message.round).toEqual(round);
});

it('shares one Unicode-safe speech budget across rounds and keeps progress, pagination and source lookups', async () => {
  const item = (sourceId: string, commitSequence: number, body: string, kind = 'speech') =>
    ({ sourceId, commitSequence, body, activity: { kind, vendorResult: 'raw'.repeat(4000) } });
  const latest = item('newest', 10, '好🌍'.repeat(200));
  const older = item('old', 1, '🌙'.repeat(1000));
  const progress = { sourceId: 'p', body: 'work'.repeat(5000) };
  const position = { nextCursor: 'next', commitSequence: 12 };
  const data = { position, rounds: [{ round, items: [older, item('tool', 2, 'trace'.repeat(8000), 'toolResult')] },
    { round: { ...round, attemptId: 'b' }, items: [latest], latestProgress: [progress] }] };
  const chunk = { position, rounds: [], nextPart: 2, sourceChunk: { text: '原文' } };
  const call = harness('conversation.readRounds', wire => wire.params.part ? chunk : wire.params.sourceId ?
    { position, rounds: [{ round, items: [older] }] } : data);
  const query = (params: object) => call('conversation_read_rounds', { target: other, params });
  const { value } = await query({});
  expect(value).toMatchObject({ position, view: 'summary', rounds: [{ items: [{ sourceId: 'old' }, { sourceId: 'tool' }] },
    { items: [{ excerpt: latest.body }], latestProgress: [{ sourceId: 'p', bodyBytes: 20000 }] }] });
  const excerpt = value.rounds[0].items[0].excerpt;
  expect(excerpt).toBe('🌙'.repeat(162));
  expect(Buffer.byteLength(excerpt + latest.body)).toBe(2048);
  expect(JSON.stringify(value)).not.toMatch(/trace|workwork|rawraw/);
  expect((await query({ sourceId: 'old' })).value.rounds[0].items[0]).toEqual(older);
  expect((await query({ sourceId: 'old', part: 1 })).value).toEqual(chunk);
});

it('skips repeated public status loads but observes changes, round boundaries and full reads', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE current_rows (domain TEXT, id TEXT, value_json TEXT, commit_sequence INTEGER, PRIMARY KEY(domain,id))`);
    const put = db.prepare('INSERT OR REPLACE INTO current_rows VALUES (?,?,?,?)');
    put.run('occupancy.current', 'raw', '{"attemptId":"caller"}', 1);
    put.run('occupancy.current', 'other', '{"attemptId":"target"}', 2);
    let calls = 0, ms = 0;
    const reads = modelReads(readRevision(db), () => ms);
    const call = harness('occupancy.status', () => ({ paused: false, commitSequence: ++calls, occupancyGeneration: calls }), reads);
    const args = { target: other, params: {} };
    const request = { name: 'occupancy_status', arguments: args };
    expect((await call(request.name, args)).value.occupancyGeneration).toBe(1);
    for (let i = 0; i < 398; ++i) {
      put.run('occupancy.attempt', 'unrelated', '{}', 3 + i);
      expect((await call('tools_call', request)).value.view).toBe('unchanged');
    }
    expect(calls).toBe(1);
    expect((await call('tools_call', { ...request, fullResult: true })).value.occupancyGeneration).toBe(2);
    expect((await call(request.name, { target: { ...other, worldId: 'b'.repeat(64) }, params: {} })).failed).toBe(true);
    expect(calls).toBe(2);
    for (const domain of ['attempt', 'dispatch', 'mcpServers', 'summary', 'current']) {
      put.run('occupancy.' + domain, domain === 'attempt' ? 'target' : 'other', '{}', 500 + calls);
      expect((await call(request.name, args)).value).toHaveProperty('occupancyGeneration');
    }
    put.run('occupancy.current', 'raw', '{"attemptId":"caller2"}', 601);
    expect((await call(request.name, args)).value.occupancyGeneration).toBe(8);
    ms += 90_001;
    expect((await call(request.name, args)).value.occupancyGeneration).toBe(9);
    reads.forget(session.tokenDigest);
    expect((await call(request.name, args)).value.occupancyGeneration).toBe(10);
  } finally { db.close(); }
});

it('rechecks assignment visibility and compares the actual deliveries even when the version is stable', async () => {
  const reads = modelReads(() => ({ attempt: 'one', stamp: undefined }));
  let count = 0;
  const call = harness('assignments.read', wire => {
    if (++count === 4) throw localFailure('ACCESS_DENIED', wire.commandId);
    return { assignment: { origin: { role }, assignmentId: 'job' }, version: 2, commitSequence: count,
      todos: count < 3 ? [] : [{ todoId: 'accept:v2' }], deliveries: [] };
  }, reads);
  const args = { params: { assignmentId: 'job' } };
  expect((await call('assignments_read', args)).value.todos).toEqual([]);
  expect((await call('assignments_read', args)).value.view).toBe('unchanged');
  expect((await call('assignments_read', args)).value.todos).toEqual([{ todoId: 'accept:v2' }]);
  expect((await call('assignments_read', args)).failed).toBe(true);
});

it('caps assignment waits, shares the deadline and returns fresh originals even on timeout', async () => {
  vi.useFakeTimers();
  try {
    const reads = modelReads(() => ({ attempt: 'current', stamp: undefined }));
    const data = { assignment: { origin: { role }, assignmentId: 'job' }, version: 1, deliveries: [] };
    let sequence = 0;
    const load = vi.fn((wire: WireCommandEnvelope) => {
      expect(wire).not.toHaveProperty('waitMs');
      expect(wire).not.toHaveProperty('fullResult');
      return { ...data, commitSequence: ++sequence };
    });
    const call = harness('assignments.read', load, reads, () => true);
    const read = (waitMs: number, fullResult = true) => call('tools_call', {
      name: 'assignments_read', arguments: { params: { assignmentId: 'job' } }, waitMs, fullResult,
    });
    expect((await read(30_000, false)).value.view).toBe('summary');
    expect(vi.getTimerCount()).toBe(0);
    const short = read(1000);
    await vi.advanceTimersByTimeAsync(999);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await short).toEqual({ failed: false, value: { ...data, commitSequence: 3 } });
    const long = read(30_000);
    const same = read(10_000);
    await vi.advanceTimersByTimeAsync(9999);
    expect(vi.getTimerCount()).toBe(1);
    expect(load).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect((await long).value).toEqual({ ...data, commitSequence: 6 });
    expect((await same).value).toEqual({ ...data, commitSequence: 7 });
    const revoked = read(10_000);
    reads.forget(session.tokenDigest);
    expect(await revoked).toMatchObject({ failed: true, value: { error: { code: 'ACCESS_DENIED' } } });
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('rejects invalid wait arguments and disallows waiting on mutations even for immediate or expanded requests', async () => {
  const reads = modelReads(() => ({ attempt: 'current', stamp: undefined }));
  const load = vi.fn();
  const read = harness('assignments.read', load, reads, () => true);
  const write = harness('assignments.claim', load, reads, () => true);
  const params = { assignmentId: 'job' };
  const invalidWait = { failed: true, value: { error: { code: 'INVALID_ARGUMENT', location: '/waitMs' } } };
  for (const waitMs of [-1, 1.5, '1000', null, true, 30001]) {
    expect(await read('tools_call', { name: 'assignments_read', arguments: { params }, waitMs })).toMatchObject(invalidWait);
  }
  for (const waitMs of [0, 1, 30000]) {
    expect(await write('tools_call', { name: 'assignments_claim', arguments: { target: role, expectedVersion: 1, params },
      waitMs, fullResult: true })).toMatchObject(invalidWait);
  }
  expect(load).not.toHaveBeenCalled();
});

it('keeps roster versions and addresses without injecting other roles’ settings', async () => {
  const item = { address: other, displayName: '校对', settingsVersion: 7, settings: { prompt: 'private', soul: 'personal' } };
  const roster = { worlds: [{ structure: { objects: [item], relations: [] } }] };
  const call = harness('organization.read', () => roster);
  const request = { name: 'organization_read', arguments: { params: {} } };
  const view = (await call(request.name, request.arguments)).value;
  expect(view.worlds[0].structure.objects[0]).toEqual({ address: other, displayName: '校对', settingsVersion: 7,
    settingsOmitted: ['prompt', 'soul'] });
  expect((await call('tools_call', { ...request, fullResult: true })).value).toEqual(roster);
});

it('arms a targeted wait before reading, verifies access on wake and releases timers on every exit', async () => {
  vi.useFakeTimers();
  try {
    let generation = 1, valid = true, calls = 0;
    const reads = modelReads(() => ({ attempt: 'current', stamp: String(generation) }));
    const writer = reads.observe({ commit(_cmd, _caller, run) {
      return run({ apply() {} } as unknown as WriteTransaction);
    } } satisfies TransactionPort);
    function commit(domain: string, id: string, value = {}, success = true) {
      writer.commit({} as never, {} as never, tx => {
        tx.apply({ rows: [{ ref: { domain, id }, next: { version: 1, value } }] });
        return success ? { status: 'applied', commandId: 'c', result: {}, commitSequence: 42 } :
          { status: 'failed', commandId: 'c', error: { code: 'ACCESS_DENIED', location: 'test', correlationId: 'c', retry: 'correctInput' } };
      });
    }
    const call = harness('occupancy.status', () => {
      calls++;
      return { paused: false, occupancyGeneration: generation };
    }, reads, () => valid);
    const request = { name: 'occupancy_status', arguments: { target: other, params: {} }, waitMs: 10000 };
    expect((await call('tools_call', request)).value.occupancyGeneration).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    const pending = call('tools_call', request);
    commit('occupancy.dispatch', 'unrelated');
    commit('occupancy.dispatch', 'other', {}, false);
    expect(vi.getTimerCount()).toBe(1);
    generation++;
    commit('occupancy.attempt', 'a', { binding: { round } });
    expect((await pending).value.occupancyGeneration).toBe(2);
    const timeout = call('tools_call', request);
    await vi.advanceTimersByTimeAsync(10000);
    expect((await timeout).value.view).toBe('unchanged');
    const mail = call('tools_call', request);
    commit('conversations.roundDelivery', 'letter', { state: 'queued', message: { role } });
    expect((await mail).value.view).toBe('unchanged');
    expect((await call('tools_call', { ...request, waitMs: 30001 })).failed).toBe(true);
    const handoff = { ...request.arguments, params: { handoffId: 'handoff' } };
    expect((await call('tools_call', { ...request, arguments: handoff, fullResult: true })).failed).toBe(true);
    const expanded = call('tools_call', { ...request, fullResult: true, waitMs: 10001 });
    await vi.advanceTimersByTimeAsync(9999);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await expanded).value).toEqual({ paused: false, occupancyGeneration: 2 });
    const revoked = call('tools_call', request);
    valid = false;
    commit('session.token', session.tokenDigest);
    expect(await revoked).toMatchObject({ failed: true, value: { error: { code: 'ACCESS_DENIED' } } });
    expect(calls).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('bounds an entire tool-heavy page, keeping recent speech and explicit full retrieval', async () => {
  const items = Array.from({ length: 1445 }, (_, i) => ({ sourceId: 's' + i, commitSequence: i,
    activity: { kind: i === 0 ? 'speech' : 'toolResult' }, body: i === 0 ? 'current plan' : 'TRACE' }));
  const data = { rounds: [{ round, items }] };
  const call = harness('conversation.readRounds', () => data);
  const args = { target: other, params: {} };
  const { value } = await call('conversation_read_rounds', args);
  expect(value.rounds[0]).toMatchObject({ totalItems: 1445, omittedItems: 1433 });
  expect(value.rounds[0].items).toHaveLength(12);
  expect(value.rounds[0].items[0].excerpt).toBe('current plan');
  expect(value.rounds[0].items.at(-1).sourceId).toBe('s1444');
  expect(JSON.stringify(value)).not.toContain('TRACE');
  const full = await call('tools_call', { name: 'conversation_read_rounds', arguments: args, fullResult: true });
  expect(full.value).toEqual(data);
});

it('shares concurrent identical status reads, never across a revision, and emits guidance once', async () => {
  let revision = 'one';
  const reads = modelReads(() => ({ attempt: 'round', stamp: revision }));
  const pending = Promise.withResolvers<{ paused: boolean; occupancyGeneration: number }>();
  const wire = { method: 'occupancy.status', target: other, protocolMajor: 1, params: {}, commandId: 'one' };
  const load = vi.fn(() => pending.promise);
  const one = reads.read(wire, session, load);
  const two = reads.read({ ...wire, commandId: 'two' }, session, load);
  expect(load).toHaveBeenCalledTimes(1);
  revision = 'two';
  const current = { paused: true, occupancyGeneration: 2 };
  expect(await reads.read(wire, session, async () => current)).toEqual(current);
  pending.resolve({ paused: false, occupancyGeneration: 1 });
  expect(await one).toEqual(await two);
  expect(await reads.read(wire, session, load)).toHaveProperty('next');
  expect(await reads.read(wire, session, load)).toEqual({ view: 'unchanged', roleId: other.roleId });
  expect(load).toHaveBeenCalledTimes(1);
});

it('shares only the wait signal within the same session and cleans up on timeout', async () => {
  vi.useFakeTimers();
  try {
    const reads = modelReads(() => ({ attempt: 'current', stamp: '1' }));
    const call = harness('occupancy.status', () => ({ paused: false, occupancyGeneration: 1 }), reads, () => true);
    const request = { name: 'occupancy_status', arguments: { target: other, params: {} }, waitMs: 5000 };
    await call('tools_call', request);
    const first = call('tools_call', request);
    const second = call('tools_call', request);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await first).value.view).toBe('unchanged');
    expect((await second).value.view).toBe('unchanged');
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('bounds graph previews by escaped bytes and preserves explicit retrieval for the same original', async () => {
  const modes: (boolean | undefined)[] = [];
  const body = '中文🙂\u0000"'.repeat(1500);
  const root = { recordId: 'root', kind: 'message', body };
  const neighbors = Array.from({ length: 127 }, (_, i) => ({ recordId: 'other-' + i, kind: 'message', body: 'TRACE'.repeat(800) }));
  const raw = { retrievalType: 'graph', status: 'ok', items: [root, ...neighbors],
    edges: neighbors.map(item => ({ kind: 'reply', fromRecordId: item.recordId, toRecordId: root.recordId })),
    position: { complete: true, watermark: 42 } };
  const call = harness('memory.graph', (wire, preview) => {
    modes.push(preview);
    expect(wire.params).toEqual({ recordId: 'root' });
    return raw;
  });
  const request = { name: 'memory_graph', arguments: { params: { recordId: 'root' } } };
  const { value } = await call(request.name, request.arguments);
  expect(value).toMatchObject({ view: 'summary', truncated: true, depth: 1, position: { complete: false, watermark: 42 } });
  expect(value.edges).toHaveLength(12);
  expect(value.items[0].bodyBytes).toBe(Buffer.byteLength(body));
  expect(body.startsWith(value.items[0].excerpt)).toBe(true);
  expect(value.items[0].excerpt.isWellFormed()).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(value.items[0].excerpt))).toBeLessThanOrEqual(4098);
  expect(value.items[1]).toEqual({ recordId: 'other-0', kind: 'message' });
  expect(JSON.stringify(value)).not.toContain('TRACE');
  expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(16000);
  expect((await call('tools_call', { ...request, fullResult: false })).value).toEqual(value);
  expect((await call('tools_call', { ...request, fullResult: true })).value).toEqual(raw);
  expect(modes).toEqual([true, true, undefined]);
});

it('sends the graph budget privately to the read worker only for default model reads', async () => {
  const request = vi.fn(async () => ({ retrievalType: 'graph', status: 'ok',
    items: [{ recordId: 'root', kind: 'message', body: 'root' }], edges: [],
    position: { complete: false, watermark: 5, nextCursor: 'page-two' } }));
  const readers = worldReaders({ instance: execution } as never, { localOwner: () => false } as never,
    { finalReader: () => ({ request }) } as never);
  const tools = createSessionTools(groups, readTools(readers, { world: () => ({}) } as never));
  const wire = { protocolMajor: 1, method: 'memory.graph', commandId: 'graph',
    target: { ...execution, worldId: role.worldId }, params: { recordId: 'root' } };
  expect(await tools.call(wire, session, undefined, true)).toMatchObject({ view: 'summary', neighborsComplete: false,
    position: { nextCursor: 'page-two' }, items: [{ excerpt: 'root' }] });
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'graph', request: wire, preview: true,
    caller: expect.objectContaining({ session }) }));
  expect(await tools.call(wire, session)).toMatchObject({ items: [{ body: 'root' }] });
  expect(request).toHaveBeenLastCalledWith(expect.not.objectContaining({ preview: true }));
});

it('shares automatic waits across direct and discovered status calls while diagnostics and non-model clients stay immediate', async () => {
  vi.useFakeTimers();
  try {
    const reads = modelReads(() => ({ attempt: 'same', stamp: '1' }));
    const load = vi.fn(() => ({ paused: false, occupancyGeneration: 7 }));
    const call = harness('occupancy.status', load, reads, () => true);
    const request = { name: 'occupancy_status', arguments: { target: other, params: {} } };
    expect((await call(request.name, request.arguments)).value.occupancyGeneration).toBe(7);
    const confirmation = await call('tools_call', request);
    expect(confirmation.value.next).toContain('waitMs=0');
    const direct = call(request.name, request.arguments);
    await vi.advanceTimersByTimeAsync(3000);
    const discovered = call('tools_call', { ...request, arguments: { params: {}, target: { roleId: other.roleId, ...execution, worldId: role.worldId } } });
    expect(vi.getTimerCount()).toBe(1);
    expect((await call('tools_call', { ...request, waitMs: 0 })).value).toEqual({ view: 'unchanged', roleId: other.roleId });
    expect((await call('tools_call', { ...request, fullResult: true })).value.occupancyGeneration).toBe(7);
    const tools = createSessionTools(groups, new Map([['occupancy.status', async () => load()]]), undefined, undefined, () => true, reads);
    const wire = { ...request.arguments, method: 'occupancy.status', protocolMajor: 1, commandId: 'cli' };
    expect(await tools.call(wire, session)).toEqual({ paused: false, occupancyGeneration: 7 });
    expect(load).toHaveBeenCalledTimes(3);
    const manual = call('tools_call', { ...request, waitMs: 125 });
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(125);
    expect((await manual).value.view).toBe('unchanged');
    await vi.advanceTimersByTimeAsync(6874);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    for (const result of await Promise.all([direct, discovered]))
      expect(result.value).toEqual({ view: 'unchanged', roleId: other.roleId });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_001);
    expect((await call(request.name, request.arguments)).value.view).toBe('unchanged');
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('keeps the actual latest delivery and its review when a long history is out of order', async () => {
  const deliveries = Array.from({ length: 80 }, (_, i) => ({
    delivery: { deliveryId: 'v' + i, sender: round, mail: { role } },
    message: { messageId: 'm' + i, body: '🤖'.repeat(4000), round },
  }));
  const lastDelivery = { deliveryId: 'v1', assignmentVersion: 83, stateVersion: 0, review: 'pending', attachmentIndexes: [] };
  const data = { assignment: { origin: { role }, assignmentId: 'job' }, version: 83, lastDelivery, deliveries,
    todos: Array.from({ length: 24 }, (_, i) => ({ todoId: 'accept:v' + i, status: 'accepted' })).filter(t => t.todoId !== 'accept:v1') };
  const call = harness('assignments.read', () => data);
  const args = { params: { assignmentId: 'job' } };
  const { value } = await call('assignments_read', args);
  expect(value).toMatchObject({ truncated: true, totals: { deliveries: 80, todos: 23 }, lastDelivery });
  expect(value.hint).toContain('assignments_put_todo');
  expect(value.deliveries).toHaveLength(3);
  expect(value.deliveries[0].delivery.deliveryId).toBe('v1');
  expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(16000);
  expect((await call('tools_call', { name: 'assignments_read', arguments: args, fullResult: true })).value).toEqual(data);
  const big = harness('assignments.read', () => ({ ...data, attachments: Array(1200).fill('test'.repeat(40)) }));
  const compact = (await big('assignments_read', args)).value;
  expect(compact).toMatchObject({ truncated: true, totals: { attachments: 1200 },
    lastDelivery: { deliveryId: 'v1', readableAttachmentCount: 0, review: 'pending' } });
  expect(compact).not.toHaveProperty('attachments');
  expect(compact.lastDelivery).not.toHaveProperty('attachmentIndexes');
});

it('keeps source acceptances on the hand-in without attaching an unbounded tree', async () => {
  const review = { assignmentId: 'child', deliveryId: 'v2', acceptanceId: 'accept:v2', claimed: true,
    attachmentIndexes: [0, 1], acceptedAttachmentIndexes: [0, 1],
    rework: { deliveryId: 'v1', assignmentVersion: 3, previousAttachmentIndexes: [0], registeredAfterIndexes: [1] } };
  const lastDelivery = { deliveryId: 'parent1', assignmentVersion: 2, stateVersion: 0, review: 'pending',
    attachmentIndexes: [0, 1], sourceReviews: [review] };
  const data = { assignment: { origin: { role }, assignmentId: 'parent' }, version: 2, lastDelivery,
    deliveries: [{ delivery: { deliveryId: 'parent1', sender: round, mail: { role } } }] };
  const args = { params: { assignmentId: 'parent' } };
  const call = harness('assignments.read', () => data);
  expect((await call('assignments_read', args)).value.lastDelivery).toEqual(lastDelivery);
  const many = { ...data, lastDelivery: { ...lastDelivery, sourceReviews: Array(100).fill(review) } };
  const big = harness('assignments.read', () => many);
  const brief = (await big('assignments_read', args)).value;
  expect(brief).toMatchObject({ truncated: true, lastDelivery: { sourceReviewCount: 100, review: 'pending' } });
  expect(brief.lastDelivery).not.toHaveProperty('sourceReviews');
  expect(Buffer.byteLength(JSON.stringify(brief))).toBeLessThanOrEqual(16000);
  expect((await big('tools_call', { name: 'assignments_read', arguments: args, fullResult: true })).value).toEqual(many);
});

it('resolves duplicate-name roles only from a visible local session roster and forwards the observed version', async () => {
  const { roleId: _, ...world } = role;
  const roles = ['A', 'B'].map(key => ({ address: { ...world, roleId: key.repeat(32) }, displayName: '核算' }));
  const objects = roles.map(({ address }, i) => ({ subject: { kind: 'role', id: address.roleId },
    version: i + 1, orgId: 'org' + i, nodeId: 'node' + i, archived: false }));
  const send = vi.fn(async (_wire: WireCommandEnvelope) => ({ status: 'applied' }));
  const roster = { worlds: [{ world, roles, structure: { objects } }] };
  const tools = createSessionTools(groups, new Map<string, (w: WireCommandEnvelope) => Promise<unknown>>([
    ['organization.read', async () => roster], ['assignments.delegate', send],
  ]));
  const view = await tools.call({ method: 'organization.read', target: execution, params: {}, protocolMajor: 1,
    commandId: 'roster' }, session, undefined, true) as { worlds: { roles: { toRef: string }[] }[] };
  const [one, two] = view.worlds[0]!.roles;
  expect(one).toMatchObject({ orgId: 'org0', nodeId: 'node0', toRef: expect.any(String) });
  expect(two!.toRef).not.toBe(one!.toRef);
  const wire = { method: 'assignments.delegate', target: role, protocolMajor: 1, commandId: 'give',
    params: { toRef: two!.toRef, task: '复核', prompt: '核算' } };
  await tools.call(wire, session);
  expect(send.mock.calls[0]![0].params).toEqual({ to: roles[1]!.address.roleId, toVersion: 2, task: '复核', prompt: '核算' });
  await expect(tools.call(wire, { ...session, tokenDigest: 'other-session' })).rejects.toBeDefined();
  await expect(tools.call({ ...wire, params: { ...wire.params, to: 'other' } }, session)).rejects.toBeDefined();
  tools.forgetSession(session.tokenDigest);
  await expect(tools.call(wire, session)).rejects.toBeDefined();
  expect(send).toHaveBeenCalledTimes(1);
});
