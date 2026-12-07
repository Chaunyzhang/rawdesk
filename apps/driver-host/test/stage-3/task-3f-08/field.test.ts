import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { RoundInput, VendorRoundRef } from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { executionDigest, type ExecutionFrame, type ExecutionIntent, type LiveExecution, type SessionObservation } from '@rawdesk/contracts/harness';
import { sendClaudeMail, translateClaudeControlLine } from '@rawdesk/driver-claude/control';
import { translateMessage, type AppliedConfig, type ClaudeRound } from '@rawdesk/driver-claude/events';
import { vendorAdapter } from '../../../src/vendor-adapter.js';
import { device, header, setup } from '../../stage-2/task-7/fixtures.js';

const validateDriver = getValidator();

function claudeHarness(promptId: string, messageIds: string[]) {
  const role = { ...device, worldId: 'studio', roleId: 'editor' };
  const target: VendorRoundRef = {
    round: { role, sessionId: 'seat-1', occupancyGeneration: 1, roundId: 'round-1', attemptId: 'attempt-1' },
    vendorSessionId: 'claude-session', vendorConnectionGeneration: 1,
  };
  const tree = { launchId: 'launch-1', treeId: 'tree-1', treeGeneration: 1 };
  const config: AppliedConfig = {
    tree, cwd: '/fixture/work', workspaceIdentity: { workspace: { ownerDeviceId: device.deviceId, rootId: 'work', relativePath: '.' }, volumeId: '1', fileId: '2' },
    accountRef: 'acc-1', accountConfigVersion: '1', settingsVersion: 's1', driverVersion: '0.3.316',
  };
  const round: ClaudeRound = {
    live: { target, consumptionId: 'usage-1', pendingRequests: [] },
    openRequestId: 'open-1', promptId, messageIds, model: 'claude-sonnet', accountRef: 'acc-1',
    accepted: false, consumed: false, usage: {},
  };
  const session = { vendorSessionId: target.vendorSessionId, vendorConnectionGeneration: target.vendorConnectionGeneration };
  let seq = 0;
  const sentToSdk: string[] = [];
  const store = { state: { active: round }, async update<T>(fn: (s: { active?: ClaudeRound }) => T) { return fn(this.state); } };
  return {
    target, role, sentToSdk,
    sendMail(batchId: `${string}-${string}-${string}-${string}-${string}`, mailId: string) {
      return sendClaudeMail(store, () => ({ send: uuid => sentToSdk.push(uuid) }), header('batch-' + mailId), {
        promptId: batchId, target,
        inputs: [{ messageId: mailId, body: 'follow-up', conversationId: 'owner/editor', sender: { ...role, kind: 'owner', subjectId: 'owner' } }],
      });
    },
    output(frame: object) {
      return translateClaudeControlLine(store.state.active, config, JSON.stringify({ session_id: 'claude-session', uuid: randomUUID(), ...frame }),
        ++seq, 1000 + seq, undefined, session);
    },
    rawMessage(frame: object) {
      return translateMessage(round, config, { session_id: 'claude-session', uuid: randomUUID(), ...frame } as never, ++seq, 1000 + seq);
    },
  };
}

function adapterRig(driver: 'codex' | 'agy') {
  const { tree, round, permit } = setup('editor', '1.0');
  const session = { tree, vendorInstanceId: 'vendor-1', driverLaunchId: 'host-1' };
  const target: VendorRoundRef = { round, vendorSessionId: 'session-A', vendorConnectionGeneration: 1 };
  const outgoing: Record<string, unknown>[] = [];
  const reports: SessionObservation[] = [];
  const observations: { report: SessionObservation; modelActivity: boolean }[] = [];
  let seq = 0;
  let authority: LiveExecution | undefined;
  let waitingWrite = Promise.withResolvers<Record<string, unknown>>();
  const adapter = vendorAdapter(driver, {
    session, accountRef: permit.binding.accountRef, cwd: '/fixture', systemPrompt: '', url: 'http://127.0.0.1/mcp',
    milestone: async () => {},
    live(frame) {
      if (authority?.header.requestId !== frame.header.requestId) throw Error('Missing authority');
      return { execution: authority, link: { ...frame.header, local: device, peer: device } };
    },
    report(r, modelActivity = false) {
      reports.push(r);
      observations.push({ report: r, modelActivity });
    },
    async write(frame) {
      outgoing.push(frame);
      waitingWrite.resolve(frame);
      waitingWrite = Promise.withResolvers<Record<string, unknown>>();
    },
  });
  function receive(frame: Record<string, unknown>) {
    const h = header(String(++seq));
    adapter.observe({
      kind: 'tree.output', tree, header: h, sequence: seq, stream: 'stdout', continued: false,
      bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64'),
    }, { header: h, sequence: seq, sourceRef: 'wire/' + seq, observedAtMs: 1000 + seq });
  }
  function makeExecute(intent: Exclude<ExecutionIntent, { kind: 'permissionReply' | 'formReply' }>, requestId = intent.kind + '-' + randomUUID()): ExecutionFrame {
    const command = { kind: 'harness.execute' as const, header: header(requestId), session, permit, target, originalRequestId: 'open', intent };
    const frame = { ...command, parameterDigest: executionDigest({ ...command, intent }) };
    authority = frame;
    return frame;
  }
  async function boot() {
    const init = adapter.initialize();
    const first = outgoing[0]!;
    const secondWait = waitingWrite.promise;
    if (driver === 'codex') {
      receive({ id: first.id, result: {} });
      await secondWait;
      const threadReq = outgoing[2] ?? await waitingWrite.promise;
      receive({ id: threadReq.id, result: { thread: { id: target.vendorSessionId }, model: 'gpt-5' } });
    } else {
      receive({ jsonrpc: '2.0', id: first.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      const newReq = await secondWait;
      receive({ jsonrpc: '2.0', id: newReq.id, result: { sessionId: target.vendorSessionId, models: { currentModelId: 'gemini', availableModels: [] } } });
    }
    return init;
  }
  return { adapter, boot, receive, makeExecute, outgoing, reports, observations, target, round };
}

it('U12 attributes vendor receipts only to the acknowledged input across Claude, Codex and Agy and leaves unacknowledged writes pending', async () => {
  const promptId = '00000000-0000-4000-8000-000000000011' as const;
  const batchId = '00000000-0000-4000-8000-000000000022' as const;
  const ch = claudeHarness(promptId, ['mail-1']);
  ch.output({ type: 'system', subtype: 'init', model: 'claude-sonnet', tools: [] });
  await ch.sendMail(batchId, 'mail-2');
  expect(ch.sentToSdk).toEqual([batchId]);
  // Before any vendor echo arrives, writing to stdin produces no receipt.
  expect(ch.output({ type: 'user', uuid: 'unrelated-uuid', isReplay: true, parent_tool_use_id: null,
    message: { role: 'user', content: 'other' } })).toEqual([]);
  const firstAck = ch.output({ type: 'user', uuid: promptId, isReplay: true, parent_tool_use_id: null,
    message: { role: 'user', content: 'hi' } });
  expect(firstAck.filter(r => r.kind === 'driver.accepted')).toEqual([
    expect.objectContaining({ kind: 'driver.accepted', vendorRequestId: promptId, messageIds: ['mail-1'] }),
  ]);
  expect(firstAck.some(r => r.kind === 'driver.consumed')).toBe(false);
  // Batch 2 echoes later and must attribute only mail-2, never re-marking mail-1 or consuming before echo.
  const batchAck = ch.output({ type: 'user', uuid: batchId, isReplay: true, parent_tool_use_id: null,
    message: { role: 'user', content: 'follow-up' } });
  expect(batchAck).toEqual([expect.objectContaining({ kind: 'driver.accepted', vendorRequestId: batchId, messageIds: ['mail-2'] })]);
  expect(batchAck.some(r => r.kind === 'driver.consumed')).toBe(false);

  // Codex: writing turn/start emits nothing; RPC response with exact requestId marks only submitted mail accepted.
  const codex = adapterRig('codex');
  await codex.boot();
  const mail1: RoundInput = { messageId: 'mail-1', conversationId: 'owner/editor', body: 'hi', recipients: [codex.round.role],
    sender: { ...device, worldId: 'studio', kind: 'owner', subjectId: 'owner' },
    workspace: { ownerDeviceId: device.deviceId, rootId: 'editor', relativePath: '.' } };
  const submitFrame = codex.makeExecute({ kind: 'submit', inputs: [mail1] }, 'req-codex-1');
  const sendCodex = codex.adapter.execute(submitFrame);
  const startReq = codex.outgoing.at(-1)!;
  expect(startReq.method).toBe('turn/start');
  expect(codex.reports.some(r => r.kind === 'driver.accepted' || r.kind === 'driver.consumed')).toBe(false);
  // Spurious userMessage echo before turn/start reply must not invent an acceptance receipt.
  codex.receive({ method: 'item/started', params: { threadId: 'session-A', turnId: 'turn-other', item: { type: 'userMessage', id: 'u1' } } });
  expect(codex.reports.some(r => r.kind === 'driver.accepted' || r.kind === 'driver.consumed')).toBe(false);
  codex.receive({ id: startReq.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } });
  await expect(sendCodex).resolves.toMatchObject({ state: 'vendorAccepted' });
  expect(codex.reports.filter(r => r.kind === 'driver.accepted')).toEqual([
    expect.objectContaining({ kind: 'driver.accepted', vendorRequestId: 'req-codex-1', messageIds: ['mail-1'],
      target: { ...codex.target, vendorRoundId: 'turn-1' } }),
  ]);
  expect(codex.reports.some(r => r.kind === 'driver.consumed')).toBe(false);
  expect(codex.reports.filter(r => r.kind === 'driver.accepted').every(r => validateDriver(r))).toBe(true);

  // Agy (ACP): writing session/prompt stays unacknowledged; cancelled without updates stays unknown; user_message_chunk marks accepted without consumed.
  const agy = adapterRig('agy');
  await agy.boot();
  const agySubmit1 = agy.makeExecute({ kind: 'submit', inputs: [mail1] }, 'req-agy-1');
  const sent1 = await agy.adapter.execute(agySubmit1);
  expect(sent1.state).toBe('possiblySent');
  const promptReq1 = agy.outgoing.at(-1)!;
  expect(agy.reports.some(r => r.kind === 'driver.accepted' || r.kind === 'driver.consumed')).toBe(false);
  agy.receive({ jsonrpc: '2.0', id: promptReq1.id, result: { stopReason: 'cancelled' } });
  expect(agy.reports.some(r => r.kind === 'driver.accepted' || r.kind === 'driver.consumed')).toBe(false);

  // Fresh ACP session receives user_message_chunk echo -> emits only driver.accepted for open request (not consumed).
  const agy2 = adapterRig('agy');
  await agy2.boot();
  await agy2.adapter.execute(agy2.makeExecute({ kind: 'submit', inputs: [mail1] }, 'req-agy-2'));
  expect(agy2.reports.some(r => r.kind === 'driver.accepted')).toBe(false);
  agy2.receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-A',
    update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } } } });
  expect(agy2.reports.filter(r => r.kind === 'driver.accepted')).toEqual([
    expect.objectContaining({ kind: 'driver.accepted', vendorRequestId: 'open', messageIds: ['mail-1'] }),
  ]);
  expect(agy2.observations.filter(o => o.report.kind === 'driver.accepted').every(o => !o.modelActivity)).toBe(true);
  expect(agy2.reports.some(r => r.kind === 'driver.consumed')).toBe(false);
  expect(agy2.reports.filter(r => r.kind === 'driver.accepted').every(r => validateDriver(r))).toBe(true);
});

it('preserves already-spoken streamed speech before interrupt terminal across Claude, Codex and Agy', async () => {
  // 1. Claude aborted_streaming after stream_event without assistant message
  const ch = claudeHarness('00000000-0000-4000-8000-000000000031', ['mail-1']);
  ch.output({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1' } } });
  ch.output({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '先说第一段' } } });
  const claudeInterrupt = ch.output({ type: 'result', subtype: 'error_during_execution', terminal_reason: 'aborted_streaming',
    user_message_uuid: '00000000-0000-4000-8000-000000000031', num_turns: 0, is_error: true, errors: [] });
  expect(claudeInterrupt.map(r => r.kind)).toEqual(['driver.activity', 'driver.terminal']);
  expect(claudeInterrupt[0]).toMatchObject({ kind: 'driver.activity', activity: { kind: 'speech' }, body: '先说第一段' });
  expect(claudeInterrupt[1]).toMatchObject({ kind: 'driver.terminal', state: 'interrupted' });

  // Also ensure completed Claude turn where assistant frame arrived does NOT duplicate speech
  const ch2 = claudeHarness('00000000-0000-4000-8000-000000000032', ['mail-1']);
  ch2.output({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-2' } } });
  ch2.output({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '完整回答' } } });
  ch2.output({ type: 'assistant', user_message_uuid: '00000000-0000-4000-8000-000000000032',
    message: { id: 'msg-2', type: 'message', role: 'assistant', model: 'claude-sonnet', content: [{ type: 'text', text: '完整回答' }] } });
  const claudeComplete = ch2.output({ type: 'result', subtype: 'success', user_message_uuid: '00000000-0000-4000-8000-000000000032',
    num_turns: 1, is_error: false, result: '完整回答' });
  expect(claudeComplete.some(r => r.kind === 'driver.activity')).toBe(false);

  // 2. Codex interrupted after item/agentMessage/delta without item/completed speech
  const codex = adapterRig('codex');
  const mail1: RoundInput = { messageId: 'mail-1', conversationId: 'owner/editor', body: 'hi', recipients: [codex.round.role],
    sender: { ...device, worldId: 'studio', kind: 'owner', subjectId: 'owner' },
    workspace: { ownerDeviceId: device.deviceId, rootId: 'editor', relativePath: '.' } };
  await codex.boot();
  const send = codex.adapter.execute(codex.makeExecute({ kind: 'submit', inputs: [mail1] }, 'req-codex-stream'));
  const startReq = codex.outgoing.at(-1)!;
  codex.receive({ id: startReq.id, result: { turn: { id: 'turn-stream', status: 'inProgress', items: [] } } });
  await send;
  const beforeInterruptCount = codex.reports.length;
  codex.receive({ method: 'item/agentMessage/delta', params: { threadId: 'session-A', turnId: 'turn-stream', itemId: 'item-1', delta: 'Codex已说一半' } });
  codex.receive({ method: 'turn/completed', params: { threadId: 'session-A', turn: { id: 'turn-stream', status: 'interrupted', items: [] } } });
  expect(codex.reports.slice(beforeInterruptCount).map(r => r.kind)).toEqual(['driver.speechDraft', 'driver.activity', 'driver.terminal']);
  const flushedActivity = codex.reports.at(-2)!;
  const codexTerminal = codex.reports.at(-1)!;
  expect(flushedActivity).toMatchObject({ kind: 'driver.activity', activity: { kind: 'speech' }, body: 'Codex已说一半' });
  expect(codexTerminal).toMatchObject({ kind: 'driver.terminal', state: 'interrupted' });
  expect(flushedActivity.header.requestId).not.toBe(codexTerminal.header.requestId);
  expect(flushedActivity.header.requestId).toBe(JSON.stringify([codexTerminal.header.requestId, 'driver.activity', 'item-1']));

  // 2b. Codex normal item/completed speech deletes its draft (no duplicate at turn/completed),
  // and post-terminal late notifications neither resurrect drafts nor emit extra speech.
  const codexDone = adapterRig('codex');
  await codexDone.boot();
  const sendDone = codexDone.adapter.execute(codexDone.makeExecute({ kind: 'submit', inputs: [mail1] }, 'req-codex-done'));
  const startDoneReq = codexDone.outgoing.at(-1)!;
  codexDone.receive({ id: startDoneReq.id, result: { turn: { id: 'turn-done', status: 'inProgress', items: [] } } });
  await sendDone;
  const beforeDoneCount = codexDone.reports.length;
  codexDone.receive({ method: 'item/agentMessage/delta', params: { threadId: 'session-A', turnId: 'turn-done', itemId: 'item-done', delta: 'Codex完整回答' } });
  codexDone.receive({ method: 'item/completed', params: { threadId: 'session-A', turnId: 'turn-done',
    item: { type: 'agentMessage', id: 'item-done', phase: 'final_answer', text: 'Codex完整回答' } } });
  codexDone.receive({ method: 'turn/completed', params: { threadId: 'session-A', turn: { id: 'turn-done', status: 'completed',
    items: [{ type: 'agentMessage', id: 'item-done', phase: 'final_answer', text: 'Codex完整回答' }] } } });
  // Late post-terminal usage notice on finished turnId must not emit speech or leak drafts.
  codexDone.receive({ method: 'thread/tokenUsage/updated', params: { threadId: 'session-A', turnId: 'turn-done',
    tokenUsage: { total: { totalTokens: 10, inputTokens: 4, cachedInputTokens: 0, outputTokens: 6, reasoningOutputTokens: 0 },
      last: { totalTokens: 10, inputTokens: 4, cachedInputTokens: 0, outputTokens: 6, reasoningOutputTokens: 0 } } } });
  const doneReports = codexDone.reports.slice(beforeDoneCount);
  expect(doneReports.filter(r => r.kind === 'driver.activity' && r.activity.kind === 'speech')).toHaveLength(1);
  expect(doneReports.some(r => r.kind === 'driver.terminal' && r.state === 'completed')).toBe(true);

  // 3. Agy cancelled after agent_message_chunk preserves partial speech before terminal
  const agy = adapterRig('agy');
  await agy.boot();
  await agy.adapter.execute(agy.makeExecute({ kind: 'submit', inputs: [mail1] }, 'req-agy-stream'));
  const promptReq = agy.outgoing.at(-1)!;
  agy.receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-A',
    update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Agy已说一半' } } } });
  agy.receive({ jsonrpc: '2.0', id: promptReq.id, result: { stopReason: 'cancelled' } });
  expect(agy.reports.filter(r => r.kind === 'driver.activity' && r.activity.kind === 'speech')).toEqual([
    expect.objectContaining({ activity: { kind: 'speech' }, body: 'Agy已说一半' }),
  ]);
  expect(agy.reports.at(-1)).toMatchObject({ kind: 'driver.terminal', state: 'interrupted' });
});

it('discards abandoned Claude streamDrafts on retry message_start', () => {
  const chRetry = claudeHarness('00000000-0000-4000-8000-000000000033', ['mail-1']);
  chRetry.output({ type: 'stream_event', event: { type: 'message_start', message: { id: 'first' } } });
  chRetry.output({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'abandoned retry draft' } } });
  chRetry.output({ type: 'stream_event', event: { type: 'message_start', message: { id: 'retry' } } });
  chRetry.output({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'real' } } });
  chRetry.output({ type: 'assistant', user_message_uuid: '00000000-0000-4000-8000-000000000033',
    message: { id: 'retry', type: 'message', role: 'assistant', model: 'claude-sonnet', content: [{ type: 'text', text: 'real' }] } });
  const retryResult = chRetry.output({ type: 'result', subtype: 'success', user_message_uuid: '00000000-0000-4000-8000-000000000033',
    num_turns: 1, is_error: false, result: 'real' });
  expect(retryResult.filter(r => r.kind === 'driver.activity')).toEqual([]);
});

it('does not duplicate Claude assistant text on result when assistant frame also carries msg.error', () => {
  const chErr = claudeHarness('00000000-0000-4000-8000-000000000034', ['mail-1']);
  chErr.output({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-err' } } });
  chErr.output({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'error text' } } });
  const errAssistant = chErr.output({ type: 'assistant', error: 'server_error', user_message_uuid: '00000000-0000-4000-8000-000000000034',
    message: { id: 'msg-err', type: 'message', role: 'assistant', model: 'claude-sonnet', content: [{ type: 'text', text: 'error text' }] } });
  expect(errAssistant.filter(r => r.kind === 'driver.activity' && r.activity.kind === 'speech')).toHaveLength(1);
  const errResult = chErr.output({ type: 'result', subtype: 'error_during_execution', user_message_uuid: '00000000-0000-4000-8000-000000000034',
    num_turns: 1, is_error: true, errors: ['server_error'] });
  expect(errResult.filter(r => r.kind === 'driver.activity')).toEqual([]);
});
