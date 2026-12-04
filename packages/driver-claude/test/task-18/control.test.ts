import { expect, it, vi } from 'vitest';
import type { ClaudeRound, AppliedConfig } from '../../src/events.js';
import { claudeMailEvidence, sendClaudeMail, translateClaudeControlLine } from '../../src/control.js';

const local = { deviceId: 'desk', instanceId: 'test' };
const company = { ...local, companyId: 'company' };
const target = { round: { role: { ...company, roleId: 'worker' },
  sessionId: 's', occupancyGeneration: 2, roundId: 'r', attemptId: 'a' }, vendorSessionId: 'claude', vendorConnectionGeneration: 4 };
const header = { requestId: 'cancel-1', protocolMajor: 1, sender: local, receiver: local, engineLaunchId: 'e', connectionGeneration: 1 };
const superior = { messageId: 'm1', body: '继续查表', conversationId: 'leader/worker',
  sender: { ...company, kind: 'role' as const, subjectId: 'leader' } };
const owner = { messageId: 'm2', body: '先核对金额。', conversationId: 'owner/worker',
  sender: { ...company, kind: 'owner' as const, subjectId: 'owner' } };
const batch = { target, promptId: '00000000-0000-4000-8000-000000000001' as const,
  messageIds: ['m1', 'm2'] as [string, string], inputs: [superior, owner] };
const config: AppliedConfig = { cwd: '/tmp', tree: { launchId: 'l', treeId: 't', treeGeneration: 1 },
  workspaceIdentity: { workspace: { ownerDeviceId: 'desk', rootId: 'w', relativePath: '.' }, fileId: 'f', volumeId: 'v' },
  accountRef: 'acc', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316' };

function host() {
  const state: { active?: ClaudeRound } = { active: { live: { target, consumptionId: 'charge-original', pendingRequests: [] },
    openRequestId: 'open', promptId: 'original', messageIds: ['initial'], accepted: true, consumed: true,
    model: 'model', accountRef: 'acc', usage: {} } };
  const store = { async update<T>(fn: (checkpoint: typeof state) => T) { return fn(state); } };
  const handle = { send: vi.fn() };
  let sequence = 0;
  function output(msg: object) {
    const reports = translateClaudeControlLine(state.active!, config,
      JSON.stringify({ session_id: 'claude', ...msg }), ++sequence, 10);
    // Same terminal rule as HostedSession.record. Reload the active state from
    // its JSON checkpoint between frames so no in-memory side table can pass the test.
    if (reports.some(r => r.kind === 'driver.terminal')) delete state.active;
    else state.active = JSON.parse(JSON.stringify(state.active));
    return reports;
  }
  output({ type: 'user', uuid: 'original', isReplay: true, message: { role: 'user', content: 'initial' } });
  return { state, store, handle, output, send: () => sendClaudeMail(store, () => handle, header, batch) };
}

it('preserves each return address and labels only the owner input as priority', async () => {
  const h = host();
  await h.send();
  expect(h.handle.send).toHaveBeenCalledTimes(1);
  const [id, body] = h.handle.send.mock.calls[0]!;
  expect(id).toBe(batch.promptId);
  expect(JSON.parse(body.split('\n')[1])).toEqual([superior, { ...owner, priority: '老板，优先' }]);
  await sendClaudeMail(h.store, () => h.handle, header, { ...batch, promptId: '00000000-0000-4000-8000-000000000002', inputs: [superior] });
  expect(h.handle.send.mock.calls[1]![1]).not.toContain('老板');
  const reply = { type: 'assistant', uuid: 'reply', parent_tool_use_id: null, session_id: 'claude' };
  const evidence = (frame: object, attempt = target) => claudeMailEvidence(attempt, batch, JSON.parse(JSON.stringify(frame)));
  expect(evidence(reply)).toBeUndefined();
  expect(evidence({ ...reply, user_message_uuid: 'another' })).toBeUndefined();
  expect(evidence({ type: 'user', uuid: id, session_id: 'claude', isReplay: true })?.kind).toBe('driver.accepted');
  const echoed = { ...reply, user_message_uuids: [id] };
  expect(evidence(echoed)).toMatchObject({ kind: 'driver.consumed', messageIds: batch.messageIds, target });
  expect(evidence(echoed, { ...target, round: { ...target.round, attemptId: 'later' } })).toBeUndefined();
});

const result = (uuid: string, prompt: string, text: string, queued: number) => ({
  type: 'result', uuid, subtype: 'success', result: text, user_message_uuid: prompt, queued_turn_count: queued,
});

it('holds the first result while mail is queued and accounts the subsequent tool, usage and result on the original attempt', async () => {
  const h = host();
  await h.send();
  const first = h.output(result('r1', 'original', '原问题答复', 1));
  expect(first.some(r => r.kind === 'driver.terminal')).toBe(false);
  expect(h.state.active?.live.target).toEqual(target);
  expect(h.output({ type: 'assistant', uuid: 'answer', user_message_uuid: batch.promptId, parent_tool_use_id: null,
    message: { id: 'api', model: 'model', usage: { input_tokens: 10, output_tokens: 3 } } })).toEqual([
    expect.objectContaining({ kind: 'driver.consumed', target, messageIds: batch.messageIds }),
    expect.objectContaining({ kind: 'driver.usage', target, reading: expect.objectContaining({ consumptionId: 'charge-original' }) }),
  ]);
  expect(h.output({ type: 'user', uuid: 'tool-result', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'done' }] } }))
    .toContainEqual(expect.objectContaining({ kind: 'driver.toolResult', target, toolCallId: 't' }));
  expect(h.output(result('r2', batch.promptId, '插话答复', 0))).toEqual([expect.objectContaining({
    kind: 'driver.terminal', target, state: 'completed', finalText: '原问题答复\n\n插话答复',
  })]);
  expect(h.state.active).toBeUndefined();
});

it('keeps a still_queued UUID under the interrupted attempt until its own result arrives', async () => {
  const h = host();
  await h.send();
  const original = h.output({ ...result('interrupted', 'original', '', 1), terminal_reason: 'aborted_tools' });
  expect(original.some(r => r.kind === 'driver.terminal')).toBe(false);
  const response = { type: 'control_response', response: { subtype: 'success', request_id: header.requestId,
    response: { still_queued: [batch.promptId] } } };
  expect(h.output(response)).toEqual([{ kind: 'driver.controlResponse', vendorRequestId: header.requestId,
    subtype: 'success', sourceSequence: 3, vendorSessionId: target.vendorSessionId, vendorConnectionGeneration: 4 },
  expect.objectContaining({ kind: 'driver.activity', target, activity: { kind: 'interrupt' } })]);
  expect(h.state.active?.live.consumptionId).toBe('charge-original');
  expect(h.output(result('survivor', batch.promptId, '已处理', 0))).toEqual([
    expect.objectContaining({ kind: 'driver.consumed', target, messageIds: batch.messageIds }),
    expect.objectContaining({ kind: 'driver.terminal', target, state: 'interrupted', sourceRef: 'claude/interrupted' }),
  ]);
  expect(h.state.active).toBeUndefined();
  expect(h.handle.send).toHaveBeenCalledTimes(1);
});

it('releases synchronous Agent calls and charges a late background assistant to the current consumption', () => {
  const first = host().state.active!;
  const session = { vendorSessionId: 'claude', vendorConnectionGeneration: 4, activityOwners: { calls: {}, tasks: {} } };
  let seq = 0;
  const emit = (active: ClaudeRound, frame: object) => translateClaudeControlLine(active, config,
    JSON.stringify({ session_id: 'claude', uuid: 'frame-' + (++seq), ...frame }), seq, 10, undefined, session);
  const start = (id: string) => emit(first, { type: 'assistant', message: { model: 'parent',
    content: [{ type: 'tool_use', id, name: 'Agent', input: { prompt: 'inspect' } }] } });
  const finish = (id: string, result: object) => emit(first, { type: 'user', message: {
    content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] }, tool_use_result: result });
  start('sync');
  finish('sync', { agentId: 'sync-id', status: 'completed' });
  expect(session.activityOwners).toEqual({ calls: {}, tasks: {} });
  start('bg');
  finish('bg', { agentId: 'bg-id', status: 'async_launched' });
  const next = host().state.active!;
  next.live.target = { ...target, round: { ...target.round, attemptId: 'second' } };
  next.live.consumptionId = 'charge-second';
  const message = { type: 'assistant', parent_tool_use_id: 'bg', message: { id: 'child-reply', model: 'child',
    content: [{ type: 'text', text: 'verified' }], usage: { input_tokens: 5, output_tokens: 2 } } };
  const reports = emit(next, message);
  expect(reports).toEqual([
    expect.objectContaining({ kind: 'driver.activity', target, body: 'verified' }),
    expect.objectContaining({ kind: 'driver.usage', target: next.live.target, reading: expect.objectContaining({
      consumptionId: 'charge-second', model: 'child', tokens: { input: 5, output: 2 },
    }) }),
  ]);
  expect(emit(next, message).some(r => r.kind === 'driver.usage')).toBe(false);
  expect(emit(next, { type: 'system', subtype: 'task_notification', task_id: 'bg-id', tool_use_id: 'bg', status: 'completed' }))
    .toContainEqual(expect.objectContaining({ kind: 'driver.activity', target }));
  expect(session.activityOwners).toEqual({ calls: {}, tasks: {} });
});
