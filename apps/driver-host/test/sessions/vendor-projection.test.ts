import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { executionDigest, type ExecutionFrame, type ExecutionIntent, type LiveExecution, type SessionObservation } from '@rawdesk/contracts/harness';
import type { ApprovalPending, FormPending, VendorRoundRef } from '@rawdesk/contracts/driver';
import { vendorAdapter } from '../../src/vendor-adapter.js';
import { device, header, setup } from './fixtures.js';

type Message = Record<string, unknown>;

function replay(driver: 'codex' | 'agy', child?: string, hostPorts: {
  resolveCredential?: (ref: string, frame: ExecutionFrame) => string | undefined | Promise<string | undefined>;
  permissionMode?: string;
  childActive?: () => boolean;
  childCallId?: string;
} = {}) {
  const { childActive: _childActive, childCallId, ...ports } = hostPorts;
  const { tree, round, permit, open } = setup('editor', 'fixture');
  const session = { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' };
  const target: VendorRoundRef = { round, vendorSessionId: 'session-A', vendorConnectionGeneration: 1 };
  const outgoing: Message[] = [];
  const reports: SessionObservation[] = [];
  let sequence = 0;
  let authority: LiveExecution | undefined;
  let nextWrite = Promise.withResolvers<Message>();
  const adapter = vendorAdapter(driver, { session, accountRef: permit.binding.accountRef, cwd: '/fixture',
    systemPrompt: '', url: 'http://localhost/fixture', milestone: async () => {},
    live(frame) {
      if (authority?.header.requestId !== frame.header.requestId) throw Error('No issued execution');
      return { execution: authority, link: { ...frame.header, local: device, peer: device } };
    },
    childSession: id => id === child && (hostPorts.childActive?.() ?? true) ? { ...target, vendorRoundId: 'parent-turn' } : undefined,
    childCallId: id => id === child && (hostPorts.childActive?.() ?? true) ? childCallId : undefined,
    report: report => reports.push(report),
    async write(frame) {
      outgoing.push(frame);
      nextWrite.resolve(frame);
      nextWrite = Promise.withResolvers<Message>();
    },
    ...ports,
  });
  function receive(frame: Message) {
    const evidence = { header: header(String(++sequence)), sequence, sourceRef: 'wire/' + sequence, observedAtMs: sequence };
    adapter.observe({ kind: 'tree.output', tree, header: evidence.header, sequence, stream: 'stdout', continued: false,
      bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64') }, evidence);
  }
  function execute(intent: ExecutionIntent, pending?: FormPending | ApprovalPending) {
    const command = { kind: 'harness.execute' as const, header: header(intent.kind), session, permit,
      target: pending?.target ?? target, originalRequestId: pending?.vendorRequestId ?? 'open', intent };
    const parameterDigest = intent.kind === 'permissionReply' || intent.kind === 'formReply'
      ? pending!.parameterDigest : executionDigest({ ...command, intent });
    const frame = { ...command, parameterDigest };
    authority = {
      ...frame,
      ...(pending?.kind === 'driver.formPending' && { form: pending }),
      ...(pending?.kind === 'driver.approvalPending' && {
        permission: { basis: intent.kind === 'permissionReply' && intent.basis !== 'ownerDecision' ? intent.basis : 'notListed', request: pending },
      }),
    };
    return adapter.execute(frame);
  }
  async function ready(model?: string) {
    const boot = adapter.initialize();
    expect(outgoing[0]).toMatchObject({ method: 'initialize' });
    const initializing = outgoing[0]!.id;
    const opening = nextWrite.promise;
    if (driver === 'codex') {
      receive({ id: initializing, result: {} });
      expect(await opening).toEqual({ method: 'initialized' });
      const thread = outgoing[2] ?? await nextWrite.promise;
      expect(thread).toMatchObject({ method: 'thread/start' });
      receive({ id: thread.id, result: { thread: { id: target.vendorSessionId }, ...(model && { model }) } });
    } else {
      receive({ jsonrpc: '2.0', id: initializing, result: { protocolVersion: 1, agentCapabilities: {} } });
      const promptSession = await opening;
      expect(promptSession).toMatchObject({ method: 'session/new' });
      receive({ jsonrpc: '2.0', id: promptSession.id, result: { sessionId: target.vendorSessionId,
        ...(model !== undefined && { models: { currentModelId: model, availableModels: [] } }),
        ...(hostPorts.permissionMode && { modes: { currentModeId: hostPorts.permissionMode,
          availableModes: [{ id: hostPorts.permissionMode, name: hostPorts.permissionMode }] } }) } });
    }
    return boot;
  }
  async function submit() {
    const sending = execute({ kind: 'submit', inputs: open.inputs });
    const request = outgoing.at(-1)!;
    expect(request).toMatchObject({ method: driver === 'codex' ? 'turn/start' : 'session/prompt',
      params: driver === 'codex' ? { threadId: target.vendorSessionId } : { sessionId: target.vendorSessionId } });
    if (driver === 'codex') receive({ id: request.id, result: { turn: { id: 'parent-turn', status: 'inProgress', items: [] } } });
    await sending;
    return request.id;
  }
  return { ready, submit, receive, execute, outgoing, reports, target };
}

async function secretForm(host: ReturnType<typeof replay>) {
  await host.ready();
  await host.submit();
  host.receive({ id: 'form-1', method: 'item/tool/requestUserInput', params: {
    threadId: host.target.vendorSessionId, turnId: 'parent-turn',
    questions: [{ id: 'key', isSecret: true, question: 'Private prompt' }],
  } });
  const form = host.reports.find(report => report.kind === 'driver.formPending')!;
  expect(form.fields).toEqual([{ kind: 'secret', fieldId: 'key', label: 'key' }]);
  return (credentialRef: string) => host.execute({ kind: 'formReply', answers: [{ fieldId: 'key', credentialRef }] }, form);
}

it('resolves only an authorized credential reference asynchronously', async () => {
  const host = replay('codex', undefined, {
    async resolveCredential(ref, frame) {
      if (ref === 'vault/test' && frame.target.round.role.roleId === 'editor' &&
          frame.originalRequestId === JSON.stringify('form-1')) return 'fixture-value';
    },
  });
  const answer = await secretForm(host);
  const written = host.outgoing.length;
  await expect(answer('vault/denied')).resolves.toMatchObject({ state: 'notSent' });
  expect(host.outgoing).toHaveLength(written);
  await expect(answer('vault/test')).resolves.toMatchObject({ state: 'possiblySent' });
  expect(host.outgoing.at(-1)).toEqual({ id: 'form-1', result: { answers: { key: { answers: ['fixture-value'] } } } });
  expect(JSON.stringify(host.reports)).not.toContain('fixture-value');
});

it.each(['serverRequest/resolved', 'turn/completed'])('leaves the pipe untouched when %s arrives during credential lookup', async method => {
  const lookup = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const host = replay('codex', undefined, { resolveCredential() {
    started.resolve();
    return lookup.promise;
  } });
  const answer = await secretForm(host);
  const written = host.outgoing.length;
  const reply = answer('vault/test');
  await started.promise;
  host.receive({ method, params: { threadId: host.target.vendorSessionId, ...(method === 'serverRequest/resolved'
    ? { requestId: 'form-1' } : { turn: { id: 'parent-turn', status: 'interrupted', items: [] } }) } });
  lookup.resolve('fixture-value');
  await expect(reply).resolves.toEqual({ state: 'notSent', sourceRef: 'formReply' });
  await expect(answer('vault/test')).resolves.toEqual({ state: 'notSent', sourceRef: 'formReply' });
  expect(host.outgoing).toHaveLength(written);
});

it('leaves a form reply retryable after a credential lookup fails before writing', async () => {
  const host = replay('codex', undefined, { resolveCredential(ref) {
    if (ref === 'vault/disconnected') throw Error('Credential channel closed');
    return Promise.resolve('fixture-value');
  } });
  const answer = await secretForm(host);
  const written = host.outgoing.length;
  await expect(answer('vault/disconnected')).resolves.toEqual({ state: 'notSent', sourceRef: 'formReply' });
  expect(host.outgoing).toHaveLength(written);
  await expect(answer('vault/test')).resolves.toMatchObject({ state: 'possiblySent' });
  expect(host.outgoing.at(-1)).toEqual({ id: 'form-1', result: { answers: { key: { answers: ['fixture-value'] } } } });
});

it('keeps the observed model on an ordinary Codex turn', async () => {
  const host = replay('codex');
  expect(await host.ready('gpt-5.6-luna')).toMatchObject({ model: 'gpt-5.6-luna' });
  await host.submit();
  const total = { totalTokens: 17, inputTokens: 12, cachedInputTokens: 3, outputTokens: 5, reasoningOutputTokens: 0 };
  host.receive({ method: 'thread/tokenUsage/updated', params: {
    threadId: host.target.vendorSessionId, turnId: 'parent-turn', tokenUsage: { total, last: total, modelContextWindow: 1000 },
  } });
  expect(host.reports).toContainEqual(expect.objectContaining({ kind: 'driver.meterReading',
    usage: expect.objectContaining({ reading: expect.objectContaining({ model: 'gpt-5.6-luna', tokens: { input: 9, cacheRead: 3, output: 5 } }) }) }));
});

it('relays a known child-thread request against its original parent while rejecting unknown threads with -32601', async () => {
  const host = replay('codex', 'child');
  await host.ready();
  await host.submit();
  const outgoingBefore = host.outgoing.length;
  const request = { id: 0, method: 'item/commandExecution/requestApproval',
    params: { threadId: 'child', turnId: 'child-turn', itemId: 'command-1', command: 'pwd' } };
  host.receive(request);
  expect(host.outgoing).toHaveLength(outgoingBefore);
  expect(host.reports).toContainEqual(expect.objectContaining({ kind: 'driver.approvalPending',
    target: { ...host.target, vendorRoundId: 'parent-turn' }, vendorRequestId: '0', toolCallId: 'command-1' }));
  host.receive({ ...request, id: 'foreign', params: { ...request.params, threadId: 'unbound' } });
  expect(host.outgoing.at(-1)).toMatchObject({ id: 'foreign', error: { code: -32601 } });

  // Under asking mode, Codex child-thread approval carries ownerAsk: true + verbatim options and never returns -32601.
  const askingHost = replay('codex', 'child', { permissionMode: 'auto' });
  await askingHost.ready();
  await askingHost.submit();
  const askingOutBefore = askingHost.outgoing.length;
  askingHost.receive({ id: 1, method: 'item/commandExecution/requestApproval',
    params: { threadId: 'child', turnId: 'child-turn', itemId: 'command-ask', command: 'git status',
      availableDecisions: ['accept', 'acceptForSession', 'decline', 'cancel'] } });
  expect(askingHost.outgoing).toHaveLength(askingOutBefore);
  expect(askingHost.reports).toContainEqual(expect.objectContaining({
    kind: 'driver.approvalPending',
    target: { ...askingHost.target, vendorRoundId: 'parent-turn' },
    vendorRequestId: '1',
    toolCallId: 'command-ask',
    ownerAsk: true,
    supportsMessage: false,
    options: [
      { optionId: 'accept', label: 'Accept once', kind: 'allow_once' },
      { optionId: 'acceptForSession', label: 'Accept for session', kind: 'allow_always' },
      { optionId: 'decline', label: 'Decline', kind: 'reject_once' },
      { optionId: 'cancel', label: 'Cancel', kind: 'cancel' },
    ],
  }));
});

it.each([undefined, ''])('keeps title-only agy tools and token readings with model %j', async model => {
  const host = replay('agy');
  const opened = await host.ready(model);
  const id = await host.submit();
  const fixture = JSON.parse(readFileSync(new URL('../../../../fixtures/provider-streams/agy/round.json', import.meta.url), 'utf8'));
  delete fixture.tool.params.update.name;
  host.receive(fixture.tool);
  host.receive(fixture.completedTool);
  host.receive({ ...fixture.usage, id });
  const calls = host.reports.filter(report => report.kind === 'driver.activity' && report.activity.kind === 'toolCall');
  const results = host.reports.filter(report => report.kind === 'driver.toolResult');
  expect(calls).toMatchObject([{ target: host.target,
    activity: { toolCallId: 'tool-command', toolName: './match.sh' }, body: JSON.stringify(fixture.tool.params.update) }]);
  expect(results).toMatchObject([{ target: host.target, activity: { kind: 'toolResult', toolCallId: 'tool-command' },
    body: JSON.stringify(fixture.completedTool.params.update) }]);
  expect(host.reports.find(report => report.kind === 'driver.terminal')).toMatchObject({ activityVersion: 1, state: 'completed',
    reading: { model: 'unknown', tokens: { input: 16165, output: 158, cacheRead: 11845, cacheCreation: 0 } } });
  expect(opened.model).toBeUndefined();
  expect(host.reports.every(report => getValidator()(report))).toBe(true);
});

it('publishes only Codex message deltas and completed nonempty speech', async () => {
  const h = replay('codex');
  await h.ready();
  await h.submit();
  const params = { threadId: 'session-A', turnId: 'parent-turn' };
  const item = { type: 'agentMessage', id: 'answer', text: '' };
  const count = h.reports.length;
  h.receive({ method: 'item/started', params: { ...params, item: { ...item, text: 'provisional' } } });
  h.receive({ method: 'item/completed', params: { ...params, item } });
  expect(h.reports).toHaveLength(count);
  h.receive({ method: 'item/agentMessage/delta', params: { ...params, itemId: item.id, delta: 'heard' } });
  h.receive({ method: 'item/completed', params: { ...params, item: { ...item, text: 'heard' } } });
  expect(h.reports.slice(count)).toMatchObject([{ kind: 'driver.speechDraft', segmentId: 'answer', delta: 'heard' },
    { kind: 'driver.activity', activity: { kind: 'speech' }, body: 'heard' }]);
  h.receive({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: params.turnId, status: 'completed',
    items: [{ ...item, phase: 'final_answer', text: 'heard' }] } } });
  expect(h.reports.at(-1)?.kind).toBe('driver.terminal');
  expect(h.reports.at(-1)).not.toHaveProperty('finalText');
});

it('records Codex reasoning as one thinking record with its summary and how long it took', async () => {
  const h = replay('codex');
  await h.ready();
  await h.submit();
  const params = { threadId: 'session-A', turnId: 'parent-turn' };
  const count = h.reports.length;
  h.receive({ method: 'item/started', params: { ...params, item: { type: 'reasoning', id: 'think', summary: [], content: [] } } });
  h.receive({ method: 'item/started', params: { ...params, item: { type: 'agentMessage', id: 'other', text: '' } } });
  h.receive({ method: 'item/completed', params: { ...params,
    item: { type: 'reasoning', id: 'think', summary: ['Look at git first', 'then the tests'], content: [] } } });
  const thinking = h.reports.slice(count).filter(r => r.kind === 'driver.activity');
  // Started at wire time n, completed two frames later: the host stamps each frame with its sequence.
  expect(thinking).toMatchObject([{ activity: { kind: 'thinking', durationMs: 2 }, body: 'Look at git first\n\nthen the tests' }]);
  expect(thinking.every(report => getValidator()(report))).toBe(true);
});

it('folds a run of ACP thought chunks into one thinking record when the agent moves on', async () => {
  const h = replay('agy');
  await h.ready();
  const id = await h.submit();
  const update = (sessionUpdate: string, text: string) => h.receive({ jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: 'session-A', update: { sessionUpdate, messageId: 'm', content: { type: 'text', text } } } });
  update('agent_thought_chunk', 'Check the ');
  update('agent_thought_chunk', 'config');
  update('agent_message_chunk', 'Found it.');
  update('agent_thought_chunk', 'Done?');
  h.receive({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  const records = h.reports.filter(r => r.kind === 'driver.activity' && r.activity.kind !== 'vendorEvent');
  expect(records).toMatchObject([
    { activity: { kind: 'thinking', durationMs: 2 }, body: 'Check the config' },
    { activity: { kind: 'speech' }, body: 'Found it.' },
    { activity: { kind: 'thinking' }, body: 'Done?' },
  ]);
  expect(records.every(report => getValidator()(report))).toBe(true);
});

it('folds consecutive ACP child thought chunks into one thinking record attributed to the child', async () => {
  const h = replay('agy', 'agy-child', { childCallId: 'invoke-child' });
  await h.ready();
  const id = await h.submit();
  const update = (sessionId: string, sessionUpdate: string, text: string) => h.receive({ jsonrpc: '2.0', method: 'session/update',
    params: { sessionId, update: { sessionUpdate, messageId: 'm', content: { type: 'text', text } } } });
  update('session-A', 'agent_thought_chunk', 'Parent ');
  update('agy-child', 'agent_thought_chunk', 'Inspect ');
  update('agy-child', 'agent_thought_chunk', 'the diff');
  update('session-A', 'agent_thought_chunk', 'first');
  update('agy-child', 'agent_message_chunk', 'Checked.');
  h.receive({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  const records = h.reports.filter(r => r.kind === 'driver.activity' && r.activity.kind !== 'vendorEvent');
  expect(records).toEqual([
    expect.objectContaining({ target: { ...h.target, vendorRoundId: 'parent-turn' },
      activity: { kind: 'thinking', durationMs: 3, parentToolCallId: 'invoke-child', taskId: 'agy-child' }, body: 'Inspect the diff' }),
    expect.objectContaining({ target: h.target, activity: { kind: 'thinking', durationMs: 5 }, body: 'Parent first' }),
  ]);
  expect(records.every(report => getValidator()(report))).toBe(true);
});

it.each(['end_turn', 'cancelled', 'error'])('records every spoken ACP paragraph before the %s terminal', async reason => {
  const h = replay('agy');
  await h.ready();
  const id = await h.submit();
  const chunk = (messageId: string, text: string) => h.receive({ jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: 'session-A', update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } } });
  chunk('one', 'before permission');
  h.receive({ jsonrpc: '2.0', id: 'approval', method: 'session/request_permission', params: { sessionId: 'session-A',
    toolCall: { toolCallId: 'call', name: 'Read', rawInput: {} }, options: [{ optionId: 'yes', kind: 'allow_once' }] } });
  chunk('two', 'before next');
  chunk('three', 'last');
  chunk('three', ' words');
  h.receive({ jsonrpc: '2.0', id, ...(reason === 'error' ? { error: { code: -32000, message: 'provider failed' } } : { result: { stopReason: reason } }) });
  expect(h.reports.filter(r => r.kind === 'driver.activity')).toMatchObject([
    { activity: { kind: 'speech' }, body: 'before permission' }, { activity: { kind: 'speech' }, body: 'before next' },
    { activity: { kind: 'speech' }, body: 'last words' },
  ]);
  const terminal = h.reports.at(-1);
  expect(terminal).toMatchObject({ kind: 'driver.terminal', state: reason === 'end_turn' ? 'completed' : reason === 'error' ? 'failed' : 'interrupted' });
  expect(terminal).not.toHaveProperty('finalText');
});

it('relays multi-option replies for both Codex child thread and agy childSession requests and closes on serverRequest/resolved', async () => {
  // Codex child thread full roundtrip under asking mode (ownerAsk + verbatim options + ownerAnswer + late serverRequest/resolved).
  let childOpen = true;
  const codexHost = replay('codex', 'child', { permissionMode: 'auto', childActive: () => childOpen });
  await codexHost.ready();
  await codexHost.submit();
  codexHost.receive({
    id: 42,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'child', turnId: 'child-turn', itemId: 'child-cmd', command: 'ls',
      availableDecisions: ['accept', 'acceptForSession', 'decline'] },
  });
  const pendingCodex = codexHost.reports.find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === '42') as ApprovalPending;
  expect(pendingCodex).toMatchObject({
    kind: 'driver.approvalPending',
    target: { ...codexHost.target, vendorRoundId: 'parent-turn' },
    ownerAsk: true,
    supportsMessage: false,
    options: [
      { optionId: 'accept', label: 'Accept once', kind: 'allow_once' },
      { optionId: 'acceptForSession', label: 'Accept for session', kind: 'allow_always' },
      { optionId: 'decline', label: 'Decline', kind: 'reject_once' },
    ],
  });
  await expect(codexHost.execute({
    kind: 'permissionReply', actionId: 'act-c42', toolCallId: pendingCodex.toolCallId,
    decision: 'allow', basis: 'ownerAnswer', optionId: 'acceptForSession',
  }, pendingCodex)).resolves.toMatchObject({ state: 'possiblySent' });
  expect(codexHost.outgoing.at(-1)).toEqual({ id: 42, result: { decision: 'acceptForSession' } });

  // Late serverRequest/resolved still reaches codex.observe even after the child thread ended (childSession returns undefined).
  codexHost.receive({
    id: 43,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'child', turnId: 'child-turn', itemId: 'child-cmd-late', command: 'pwd',
      availableDecisions: ['accept', 'decline'] },
  });
  const countBeforeResolve = codexHost.reports.length;
  childOpen = false;
  codexHost.receive({ method: 'serverRequest/resolved', params: { threadId: 'child', requestId: 43 } });
  expect(codexHost.reports.slice(countBeforeResolve)).toEqual([
    expect.objectContaining({ kind: 'driver.activity', activity: { kind: 'vendorEvent' },
      target: { ...codexHost.target, vendorRoundId: 'parent-turn' } }),
  ]);

  // agy childSession full roundtrip across parent prompt end.
  const agyHost = replay('agy', 'agy-child', { permissionMode: 'default' });
  await agyHost.ready();
  const promptReq = await agyHost.submit();
  agyHost.receive({
    jsonrpc: '2.0', id: 'acp-child-1', method: 'session/request_permission',
    params: {
      sessionId: 'agy-child',
      toolCall: { toolCallId: 'child-write', name: 'write_to_file', title: 'Write file', rawInput: { path: '/tmp/x' } },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_always', name: 'Reject always', kind: 'reject_always' },
      ],
    },
  });
  // Parent completes before child permission is answered.
  agyHost.receive({ jsonrpc: '2.0', id: promptReq, result: { stopReason: 'end_turn' } });
  const pendingAgy = agyHost.reports.find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'acp-child-1') as ApprovalPending;
  expect(pendingAgy.ownerAsk).toBe(true);
  expect(pendingAgy.options?.map(o => o.optionId)).toEqual(['allow_once', 'reject_always']);
  await expect(agyHost.execute({
    kind: 'permissionReply', actionId: 'act-acp', toolCallId: pendingAgy.toolCallId,
    decision: 'deny', basis: 'ownerAnswer', optionId: 'reject_always',
  }, pendingAgy)).resolves.toMatchObject({ state: 'possiblySent' });
  expect(agyHost.outgoing.at(-1)).toEqual({
    jsonrpc: '2.0', id: 'acp-child-1', result: { outcome: { outcome: 'selected', optionId: 'reject_always' } },
  });
});
