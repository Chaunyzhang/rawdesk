import { expect, it } from 'vitest';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { groups } from '../../src/runtime/readers.js';

const execution = { deviceId: 'host', instanceId: 'engine' };
const role = { ...execution, worldId: 'a'.repeat(64), roleId: 'raw' };
const session: SessionToken = { role, execution, sessionId: 's', occupancyGeneration: 1, scope: 'world',
  worldId: role.worldId, tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 }, tokenDigest: 'digest', revoked: false };
const other = { ...role, roleId: 'other' };
const round = { role: other, sessionId: 'agent', occupancyGeneration: 3, roundId: 'r', attemptId: 'a' };

function harness(method: string, read: (wire: WireCommandEnvelope) => unknown) {
  const tools = createSessionTools(groups, new Map([[method, async (wire: WireCommandEnvelope) => read(wire)]]));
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
