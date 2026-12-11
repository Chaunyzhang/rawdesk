import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import { executionDigest, type ExecutionFrame, type LiveExecution } from '@rawdesk/contracts/harness';
import { AgyConnection } from '@rawdesk/driver-agy/acp';
import { agyCapabilities, negotiate } from '@rawdesk/driver-agy/capabilities';
import { quotaArguments, quotaWindows, TranscriptSteps, type Fields, type PendingApproval } from '@rawdesk/driver-agy/events';

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL('../../../../fixtures/provider-streams/agy/' + name + '.json', import.meta.url), 'utf8'));
}
const setup = fixture<{
  initialize: { result: { agentCapabilities: { sessionCapabilities: Fields } } };
  opened: { result: { sessionId: string; models: Fields } };
}>('session');
const samples = fixture<Record<'tool' | 'permission' | 'completedTool' | 'usage' | 'cancelled' | 'context' | 'endpoint' | 'endpointStart' | 'deadlineReply', Fields>>('round');
const history = fixture<Fields[]>('load-history');
const peer = { deviceId: 'holder', instanceId: 'prod' };
const local = { deviceId: 'executor', instanceId: 'dev' };
const link = { peer, local, engineLaunchId: 'engine', connectionGeneration: 2 };
const header = { sender: peer, receiver: local, engineLaunchId: 'engine', connectionGeneration: 2, requestId: 'request', protocolMajor: 1 };
const role = { ...peer, worldId: 'books', roleId: 'editor' };
const round = { role, occupancyGeneration: 2, sessionId: 'seat', roundId: 'round', attemptId: 'attempt' };
const target = { round, vendorSessionId: 'session-A', vendorConnectionGeneration: 3 };
const hostSession = { tree: { treeId: 'tree', treeGeneration: 1, launchId: 'launch' }, driverLaunchId: 'host', vendorInstanceId: 'agy' };
const config = { cwd: '/work', rolePrompt: 'Read the role Skill.', skillPaths: ['/work/skills/v2/SKILL.md'],
  mcpServers: [{ name: 'office', command: 'office-mcp', args: ['endpoint-B'], env: [] }] };

function command(intent: Exclude<ExecutionFrame['intent'], { kind: 'permissionReply' | 'formReply' }>,
  ref: VendorRoundRef = target, consumptionId = ref.round.attemptId): ExecutionFrame {
  const permit = { permitId: 'permit', intentId: 'intent', reservationId: 'reservation', consumptionId,
    binding: { round: ref.round, scope: 'node' as const, worldId: ref.round.role.worldId, scopeId: 'business', relationVersion: 1, execution: local, accountRef: 'official',
      accountConfigVersion: '1', accountWindowIds: [], model: 'model', driverVersion: '1', settingsVersion: 'v2', ruleVersion: 2, grantVersion: 1 } };
  const payload = { intent, permit, target: ref, session: hostSession, originalRequestId: intent.kind + '-' + ref.round.attemptId };
  return { kind: 'harness.execute', header, ...payload, parameterDigest: executionDigest(payload) };
}
const mail = { messageId: 'letter', conversationId: 'office', body: 'continue', workspace: { rootId: 'work', relativePath: '.', ownerDeviceId: local.deviceId },
  recipients: [role], sender: { ...peer, worldId: 'books', subjectId: 'editor', kind: 'role' as const } };
const submit = (ref = target) => command({ kind: 'submit', inputs: [mail] }, ref);
const interrupt = (ref = target) => command({ kind: 'interrupt' }, ref);

function pipe(resume = true, capabilities: Fields = {}) {
  let sequence = 0;
  let live: LiveExecution;
  const written: Fields[] = [];
  const closed: string[] = [];
  const acp = new AgyConnection({ session: hostSession, vendorConnectionGeneration: 3,
    authorize: () => ({ link, live }), write: frame => written.push(frame), disconnect: reason => closed.push(reason) });
  function bytes(data: string, continued = false, stream: 'stdout' | 'stderr' = 'stdout') {
    return acp.observe({ kind: 'tree.output', tree: hostSession.tree, header, sequence: ++sequence, stream,
      continued, bytesBase64: Buffer.from(data).toString('base64') });
  }
  const input = (frame: unknown) => bytes(JSON.stringify(frame) + '\n');
  const hs = structuredClone(setup.initialize);
  if (!resume) delete hs.result.agentCapabilities.sessionCapabilities.resume;
  Object.assign(hs.result.agentCapabilities, capabilities);
  expect(acp.initialize()).toBe(1);
  expect(input(hs)[0]?.kind).toBe('response');
  function open(sessionId = target.vendorSessionId) {
    const id = acp.open(config);
    expect(input({ ...setup.opened, id, result: { ...setup.opened.result, sessionId } })[0]?.kind).toBe('response');
  }
  function execute(frame: ExecutionFrame, expected: LiveExecution = frame, media?: Parameters<AgyConnection['execute']>[1]) {
    live = expected;
    return acp.execute(frame, media);
  }
  return { acp, written, closed, input, bytes, open, execute, sequence: () => sequence };
}

it('restores an idle session via load, filters unnumbered history through drain, and routes the other live session', async () => {
  const p = pipe(false);
  p.open('session-B');
  const other = { ...target, vendorSessionId: 'session-B' };
  await p.execute(submit(other));
  expect(() => p.acp.open(config, { sessionId: other.vendorSessionId, confirmedIdle: true, withdrawOldPrompt: false })).toThrow('not idle');
  const load = p.acp.open(config, { sessionId: target.vendorSessionId, confirmedIdle: true, withdrawOldPrompt: false });
  expect(p.written.at(-1)).toMatchObject({ id: load, method: 'session/load' });
  expect(await p.execute(submit())).toMatchObject({ state: 'notSent' });
  for (const entry of history) expect(p.input(entry)).toEqual([{ kind: 'history', sessionId: target.vendorSessionId, sourceRef: expect.any(String) }]);
  const params = samples.tool.params as Fields;
  expect(p.input({ ...samples.tool, params: { ...params, sessionId: other.vendorSessionId } })).toMatchObject([
    { kind: 'driver.accepted', target: other }, { kind: 'update', target: other }, { kind: 'driver.cancelReady', target: other }]);
  expect(p.input({ ...samples.permission, params: { ...samples.permission.params as Fields, sessionId: other.vendorSessionId } })[0])
    .toMatchObject({ kind: 'permission', request: { target: other } });
  expect(p.input({ jsonrpc: '2.0', id: 90, result: {} })).toEqual([]);
  expect(p.acp.drained(target.vendorSessionId, load, p.sequence())).toBe(false);
  p.input({ jsonrpc: '2.0', id: load, result: {} });
  expect(await p.execute(submit())).toMatchObject({ state: 'notSent' });
  expect(p.input(history[0])[0]?.kind).toBe('history');
  expect(p.acp.drained(target.vendorSessionId, load + 1, p.sequence())).toBe(false);
  expect(p.acp.drained(target.vendorSessionId, load, p.sequence())).toBe(true);
  expect(p.input(samples.context)).toMatchObject([{ kind: 'contextUsage', update: { sessionUpdate: 'usage_update', used: 15257 } }]);
  expect(await p.execute(submit())).toMatchObject({ state: 'possiblySent' });
  expect(p.written.map(x => x.method)).toEqual(['initialize', 'session/new', 'session/prompt', 'session/load', 'session/prompt']);
  expect(p.closed).toEqual([]);
});

it('reports ambiguous interleaving on the original pipe and preserves missing terminals separately', async () => {
  const p = pipe();
  p.open('session-B');
  const other = { ...target, vendorSessionId: 'session-B' };
  await p.execute(submit(other));
  p.acp.open(config, { sessionId: target.vendorSessionId, confirmedIdle: true, withdrawOldPrompt: false });
  expect(p.written.at(-1)?.method).toBe('session/resume');
  const unknown = p.input({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call' } } });
  expect(unknown).toMatchObject([{ kind: 'reconcile' }, { kind: 'missingTerminal', target: other }]);
  expect(p.closed).toHaveLength(1);
  await expect(p.execute(submit(other))).rejects.toThrow('Stale ACP connection');
});

it('only cancels the observed original attempt once and binds a late tool result to its own round', async () => {
  const p = pipe();
  p.open();
  await p.execute(submit());
  const first = p.written.at(-1)!.id;
  expect(await p.execute(interrupt())).toMatchObject({ state: 'notSent' });
  expect(await p.execute(command({ kind: 'intervene', inputs: [mail] }))).toMatchObject({ state: 'notSent' });
  p.input(samples.context);
  expect(await p.execute(interrupt())).toMatchObject({ state: 'notSent' });
  expect(p.input(samples.tool).at(-1)).toMatchObject({ kind: 'driver.cancelReady', target });
  await expect(p.execute({ ...interrupt(), header: { ...header, connectionGeneration: 9 } }, interrupt())).rejects.toThrow('WRITE_CONFLICT');
  expect(interrupt().originalRequestId).not.toBe(submit().originalRequestId);
  const wrongAttempt = { ...target, round: { ...round, attemptId: 'other-attempt' } };
  expect(await p.execute(command({ kind: 'interrupt' }, wrongAttempt, round.attemptId))).toMatchObject({ state: 'notSent' });
  expect(await p.execute(command({ kind: 'interrupt' }, target, 'other-consumption'))).toMatchObject({ state: 'notSent' });
  expect(await p.execute(interrupt())).toMatchObject({ state: 'possiblySent' });
  expect(await p.execute(interrupt())).toMatchObject({ state: 'notSent' });
  expect(p.input({ ...samples.cancelled, id: first })).toMatchObject([{ kind: 'terminal', reason: 'cancelled', missing: 'cancelledWithoutUsage' }]);
  const next = { ...target, round: { ...round, attemptId: 'next' } };
  await p.execute(submit(next));
  expect(await p.execute(interrupt())).toMatchObject({ state: 'notSent' });
  expect(p.input(samples.completedTool)).toMatchObject([{ kind: 'update', target, update: { status: 'completed' } }]);
  expect(await p.execute(interrupt(next))).toMatchObject({ state: 'notSent' });
  expect(p.written.filter(x => x.method === 'session/cancel')).toEqual([{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'session-A' } }]);
  expect(p.acp.disconnect('EOF')[1]).toMatchObject({ kind: 'missingTerminal', target: next });
});

it.each(['notListed', 'expired'] as const)('replies to the exact permission request using the host decision %s', async basis => {
  const p = pipe();
  p.open();
  await p.execute(submit());
  p.input(samples.tool);
  const [event] = p.input(samples.permission);
  if (event?.kind !== 'permission') throw new Error('Expected pending permission');
  const req: PendingApproval = event.request;
  expect(req).toMatchObject({ vendorRequestId: '1', toolCallId: 'tool-command', input: { CommandLine: './match.sh' }, target });
  const frame: ExecutionFrame = { ...interrupt(), originalRequestId: req.vendorRequestId, parameterDigest: req.parameterDigest,
    intent: { kind: 'permissionReply', toolCallId: req.toolCallId, actionId: 'action', basis, decision: basis === 'notListed' ? 'allow' : 'deny' } };
  const expected: LiveExecution = { ...frame, permission: { basis, request: { ...req, header } } };
  await expect(p.execute({ ...frame, parameterDigest: 'wrong' }, expected)).rejects.toThrow();
  expect(await p.execute(frame, expected)).toMatchObject({ state: 'possiblySent' });
  expect(await p.execute(frame, expected)).toMatchObject({ state: 'notSent' });
  expect(p.written.at(-1)).toEqual(basis === 'expired' ? samples.deadlineReply :
    { jsonrpc: '2.0', id: samples.permission.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
});

it('keeps 400 in text, structured errors and unusual prompt results distinct; meters only the matching result', async () => {
  const p = pipe();
  p.open();
  const start = async (attemptId: string) => {
    await p.execute(submit({ ...target, round: { ...round, attemptId } }));
    return p.written.at(-1)!.id;
  };
  const id = await start('one');
  expect(p.bytes('Starting: HTTP 400 example\n', false, 'stderr')[0]?.kind).toBe('diagnostic');
  const message = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-A',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HTTP 400 in documentation' } } } };
  const line = JSON.stringify(message);
  expect(p.bytes(line.slice(0, 15), true)).toEqual([]);
  expect(p.bytes(line.slice(15) + '\n').map(event => event.kind)).toEqual(['driver.accepted', 'update', 'driver.cancelReady']);
  const result = { ...samples.usage, id };
  expect(p.input(result)).toMatchObject([{ outcome: 'protocol_completed', usage: { consumptionId: 'one',
    tokens: { input: 16165, output: 158, cacheRead: 11845, cacheCreation: 0 }, raw: { thoughtTokens: 107, totalTokens: 28168 } } }]);
  expect(p.input(result)).toEqual([]);
  const path = 'tools[0].functionDeclarations[1].parameters';
  expect(p.input({ jsonrpc: '2.0', id: await start('two'), error: { code: 400, message: 'Invalid schema',
    data: { details: [{ fieldViolations: [{ field: path }] }] } } })).toMatchObject([{ outcome: 'provider_error', fieldPaths: [path] }]);
  const wrapped = { stopReason: 'end_turn', _meta: { error: { code: 400 } } };
  expect(p.input({ jsonrpc: '2.0', id: await start('three'), result: wrapped })).toMatchObject([{ outcome: 'outcome_unknown',
    rawResponse: { result: wrapped } }]);
});

it('passes the negotiated skill path and mcpServers on session/resume, requires drainage, and switches models before prompt input', async () => {
  const p = pipe();
  const restore = { sessionId: target.vendorSessionId, confirmedIdle: true, withdrawOldPrompt: false };
  const id = p.acp.open(config, restore);
  expect(p.written.at(-1)).toMatchObject({ method: 'session/resume', params: { mcpServers: config.mcpServers,
    _meta: { antigravity: { systemPrompt: { append: expect.stringContaining(config.skillPaths[0]!) } } } } });
  p.input({ ...setup.opened, id });
  expect(p.acp.drained(target.vendorSessionId, id, p.sequence())).toBe(true);
  expect(() => p.acp.setModel(target.vendorSessionId, 'unadvertised')).toThrow();
  const model = p.acp.setModel(target.vendorSessionId, 'gemini-4-carbon-medium');
  expect(p.written.at(-1)).toMatchObject({ method: 'session/set_model', params: { sessionId: target.vendorSessionId, modelId: 'gemini-4-carbon-medium' } });
  expect(await p.execute(submit())).toMatchObject({ state: 'notSent' });
  p.input({ jsonrpc: '2.0', id: model, result: {} });
  await p.execute(submit());
  p.input(samples.endpointStart);
  expect(p.input(samples.endpoint)[0]).toMatchObject({ kind: 'update', target, update: { rawOutput: 'B-bc0c36e0' } });
  p.input({ ...samples.usage, id: p.written.at(-1)!.id });
});

it('starts a fresh session without sessionId when withdrawOldPrompt is set', () => {
  const p = pipe();
  p.acp.open(config, { sessionId: target.vendorSessionId, confirmedIdle: true, withdrawOldPrompt: true });
  expect(p.written.at(-1)?.method).toBe('session/new');
  expect(p.written.at(-1)?.params).not.toHaveProperty('sessionId');
});

it('extracts per-record model selection across transcript steps', () => {
  const steps = new TranscriptSteps();
  const transcript = fixture<Fields[]>('model-steps');
  expect(transcript.map(step => steps.observe('record-A', step)?.model)).toEqual(['gemini-4-carbon-medium', 'gemini-4-carbon-medium', 'gemini-4-hydrogen-low']);
  expect(steps.observe('record-A', transcript[0]!)).toBeUndefined();
  expect(steps.observe('record-B', transcript[0]!)?.stepIndex).toBe(19);
});

it('reads zero-turn 1.5.27 quota snapshots without a data directory, and rejects unmeasured versions or non-zero turns', () => {
  const raw = fixture<Fields>('quota-1.5.27');
  expect(raw).toMatchObject({ conversation_id: '', num_turns: 0, usage: { total_tokens: 0 } });
  expect(quotaArguments('1.5.27')).toEqual(['usage', '--json']);
  expect(() => quotaArguments('1.5.22')).toThrow();
  expect(() => quotaArguments('1.5.23')).toThrow();
  expect(() => quotaArguments('unmeasured')).toThrow();
  expect(() => quotaArguments('1.5.28')).toThrow();
  const windows = quotaWindows(raw, 'account', 123, 'snapshot');
  expect(windows).toEqual([{ modelGroup: 'Gemini Models', bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2026-12-16T05:25:51Z',
    remainingFraction: 0.9874888062477112, reading: { accountRef: 'account', windowId: JSON.stringify(['Gemini Models', 'gemini-weekly', 'weekly']),
      usedBps: 125, basis: { kind: 'reported', observedAtMs: 123, sourceRef: 'snapshot' } } }]);
  expect(() => quotaWindows({ ...raw, num_turns: 1 }, 'account', 123, 'snapshot')).toThrow();
});

it('locates the selected Skill file and its marker in the actual 1.5.23 tool result', async () => {
  const p = pipe();
  p.open();
  await p.execute(submit());
  const sample = fixture<{ start: Fields; completed: Fields }>('skill-read-1.5.23');
  const update = (value: Fields) => p.input({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-A', update: value } });
  update(sample.start);
  expect(update(sample.completed)).toMatchObject([{ kind: 'update', target, update: { name: 'read_file',
    rawInput: { Path: config.skillPaths[0] }, rawOutput: expect.stringContaining('RD-SKILL-FIXTURE') } }]);
});

it('retains the ledger window ID when a quota window rolls over', () => {
  const bucket = { id: 'gemini-5h', window: '5h', remaining_fraction: 0.01, reset_time: '2026-12-03T05:00:00Z' };
  const snapshot = { status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [bucket] }] } } };
  const [before] = quotaWindows(snapshot, 'account', 1, 'before');
  bucket.reset_time = '2026-12-03T10:00:00Z';
  bucket.remaining_fraction = 1;
  const [after] = quotaWindows(snapshot, 'account', 2, 'after');
  expect(before).toMatchObject({ resetTime: '2026-12-03T05:00:00Z', reading: { usedBps: 9900 } });
  expect(after).toMatchObject({ resetTime: bucket.reset_time, reading: { usedBps: 0, windowId: before!.reading.windowId } });
});

it.each([
  { stopReason: 'end_turn', _meta: { error: { code: 400 } } },
  { stopReason: 'cancelled' },
])('resumes input only after the uncertain tail is drained ($stopReason)', async result => {
  const p = pipe(false);
  p.open();
  p.open('session-B');
  await p.execute(submit());
  p.input({ jsonrpc: '2.0', id: p.written.at(-1)!.id, result });
  const next = submit({ ...target, round: { ...round, attemptId: 'next' } });
  const model = 'gemini-4-carbon-medium';
  const writes = p.written.length;
  expect(await p.execute(next)).toMatchObject({ state: 'notSent' });
  expect(() => p.acp.setModel('session-A', model)).toThrow();
  expect(p.written).toHaveLength(writes);
  expect(await p.execute(submit({ ...target, vendorSessionId: 'session-B' }))).toMatchObject({ state: 'possiblySent' });

  const id = p.acp.open(config, { sessionId: 'session-A', confirmedIdle: true, withdrawOldPrompt: false });
  p.input({ ...setup.opened, id });
  expect(await p.execute(next)).toMatchObject({ state: 'notSent' });
  expect(p.acp.drained('session-A', id, p.sequence())).toBe(true);
  const change = p.acp.setModel('session-A', model);
  p.input({ jsonrpc: '2.0', id: change, result: {} });
  expect(await p.execute(next)).toMatchObject({ state: 'possiblySent' });
  expect(p.closed).toEqual([]);
});

it.each([
  { result: { stopReason: ['end_turn'] } },
  { error: 'bad', result: { stopReason: 'end_turn', usage: { inputTokens: 12 } } },
  { result: null, error: { code: 400, message: 'schema' } },
])('preserves a malformed terminal envelope for reconciliation', async envelope => {
  const p = pipe();
  p.open();
  await p.execute(submit());
  const frame = { jsonrpc: '2.0', id: p.written.at(-1)!.id, ...envelope };
  expect(p.input(frame)).toMatchObject([{ kind: 'terminal', outcome: 'outcome_unknown', usage: undefined, rawResponse: frame }]);
});

it('rejects empty session, update, request and tool identifiers at the ACP boundary', async () => {
  const idle = pipe();
  expect(() => idle.acp.open(config, { sessionId: '', confirmedIdle: true, withdrawOldPrompt: false })).toThrow();
  expect(idle.written.map(x => x.method)).toEqual(['initialize']);
  const perm = samples.permission.params as Fields;
  const tool = perm.toolCall as Fields;
  const update = (sessionId: string, value: Fields) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } });
  for (const frame of [
    update('', { sessionUpdate: 'usage_update' }), update('session-A', { sessionUpdate: '' }),
    update('session-A', { sessionUpdate: 'tool_call', toolCallId: '' }),
    { ...samples.permission, id: '' },
    { ...samples.permission, params: { ...perm, toolCall: { ...tool, toolCallId: '' } } },
    { ...samples.permission, params: { ...perm, toolCall: { ...tool, name: '' } } },
  ]) {
    const p = pipe();
    p.open();
    await p.execute(submit());
    expect(p.input(frame).map(event => event.kind)).toEqual(['reconcile', 'missingTerminal']);
    expect(p.written.at(-1)?.method).toBe('session/prompt');
  }
});

it('omits an unidentified transcript model and refuses unidentified quota windows', () => {
  const steps = new TranscriptSteps();
  const step = fixture<Fields[]>('model-steps')[0]!;
  expect(steps.observe('record', { ...step, model: '' })).toBeUndefined();
  expect(steps.observe('record', step)?.model).toBe(step.model);
  const bucket = { id: 'gemini-5h', window: '5h', remaining_fraction: 0.5, reset_time: '2026-12-03T05:00:00Z' };
  const group = { name: 'Gemini', buckets: [bucket] };
  for (const bad of [{ ...group, name: '' }, ...['id', 'window', 'reset_time'].map(key =>
    ({ ...group, buckets: [{ ...bucket, [key]: '' }] }))]) {
    const snapshot = { status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups: [bad] } } };
    expect(() => quotaWindows(snapshot, 'account', 1, 'probe')).toThrow();
  }
});

it('retains negotiated models on omission and replaces them on an explicit empty list', () => {
  const p = pipe(false);
  p.open();
  const restore = { sessionId: 'session-A', confirmedIdle: true, withdrawOldPrompt: false };
  function load(result: Fields) {
    const id = p.acp.open(config, restore);
    p.input({ jsonrpc: '2.0', id, result });
    expect(p.acp.drained('session-A', id, p.sequence())).toBe(true);
  }
  load({});
  const change = p.acp.setModel('session-A', 'gemini-4-carbon-medium');
  p.input({ jsonrpc: '2.0', id: change, result: {} });
  load({ models: { availableModels: [] } });
  expect(() => p.acp.setModel('session-A', 'gemini-4-carbon-medium')).toThrow();
});

it('reports an executable version only when observed in initialize', () => {
  const runtime = { accountRef: 'account', accountConfigVersion: '1', platform: 'darwin-arm64', driverId: 'agy',
    authMode: 'subscription' as const, configurationDigest: 'digest', execution: local, actualExecutableVersion: 'configured' };
  for (const agentInfo of [{}, { version: '' }]) {
    const handshake = negotiate({ ...setup.initialize.result, agentInfo });
    expect(agyCapabilities(runtime, handshake, 'init').runtime).not.toHaveProperty('actualExecutableVersion');
  }
  const caps = agyCapabilities(runtime, negotiate(setup.initialize.result), 'init');
  expect(caps.runtime.actualExecutableVersion).toBe('1.5.22');
  expect(caps.features.preExecutionApproval?.state).toBe('unknown');
});

it.each(['approved', 'rejected', 'expired'] as const)('honors the owner decision on the original callback: %s', async outcome => {
  const p = pipe();
  p.open();
  await p.execute(submit());
  p.input(samples.tool);
  const [event] = p.input(samples.permission);
  if (event?.kind !== 'permission') throw new Error('Expected pending permission');
  const { vendorRequestId, toolCallId, parameterDigest } = event.request;
  const deny = outcome === 'rejected';
  const ids = { actionId: 'action', decisionId: 'decision', approvalId: 'approval' };
  const frame: ExecutionFrame = { ...interrupt(), originalRequestId: vendorRequestId, parameterDigest,
    intent: { kind: 'permissionReply', toolCallId, actionId: ids.actionId, decisionId: ids.decisionId, basis: 'ownerDecision', decision: deny ? 'deny' : 'allow' } };
  const permission: NonNullable<LiveExecution['permission']> = { basis: 'ownerDecision', nowMs: outcome === 'expired' ? 20 : 19,
    binding: { actionId: ids.actionId, scope: 'node', worldId: role.worldId, scopeId: 'business', execution: local, operation: 'run_command',
      originalAction: { sourceId: 'input', commandId: 'open', scope: 'node', worldId: role.worldId, scopeId: 'business', round, holder: peer, causeId: 'input', settingsVersion: 'v2', originalRef: 'raw' },
      mailbox: { role, messageId: mail.messageId, conversationId: mail.conversationId },
      request: { kind: 'vendor', target, vendorRequestId, toolCallId }, target: { kind: 'object', objectId: 'script', version: '1' },
      parameterDigest, expiresAtMs: 20, ruleVersion: 2, grantVersion: 1 },
    decision: { ...ids, outcome: deny ? 'rejected' : 'approved' },
    ...(deny ? {} : { consumption: { ...ids, consumedAtMs: 18, commandId: 'authorize', consumptionId: 'once', dispatchState: 'releasedUnconfirmed' } }) };
  const writes = p.written.length;
  if (outcome === 'expired') {
    await expect(p.execute(frame, { ...frame, permission })).rejects.toThrow('ACCESS_DENIED');
    expect(p.written).toHaveLength(writes);
    const expiry: ExecutionFrame = { ...frame, intent: { kind: 'permissionReply', toolCallId, actionId: ids.actionId, basis: 'expired', decision: 'deny' } };
    await p.execute(expiry, { ...expiry, permission: { basis: 'expired', request: { ...event.request, header } } });
    expect(p.written.at(-1)).toEqual(samples.deadlineReply);
  } else {
    expect(await p.execute(frame, { ...frame, permission })).toMatchObject({ state: 'possiblySent' });
    expect(await p.execute(frame, { ...frame, permission })).toMatchObject({ state: 'notSent' });
    expect(p.written.at(-1)).toEqual({ jsonrpc: '2.0', id: samples.permission.id,
      result: { outcome: { outcome: 'selected', optionId: deny ? 'deny' : 'allow' } } });
  }
  expect(p.written).toHaveLength(writes + 1);
});

it.each(['permission', 'end_turn', 'cancelled', 'error'])('binds first ACP %s evidence to the original opening mail', async first => {
  const p = pipe();
  p.open();
  await p.execute(submit());
  const id = p.written.at(-1)!.id;
  const frame = first === 'permission' ? samples.permission : { jsonrpc: '2.0', id,
    ...(first === 'error' ? { error: { code: -32000, message: 'error' } } : { result: { stopReason: first } }) };
  const reports = p.input(frame);
  if (first === 'permission' || first === 'end_turn') {
    expect(reports).toMatchObject([{ kind: 'driver.accepted', target, vendorRequestId: 'submit-attempt', messageIds: ['letter'] },
      { kind: first === 'permission' ? 'permission' : 'terminal' }]);
    if (first === 'permission') expect(p.input({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })).toMatchObject([{ kind: 'terminal' }]);
  } else expect(reports).toMatchObject([{ kind: 'terminal' }]);
});

it('keeps ACP cancellation on the original prompt ID and reports EOF with its terminal missing', async () => {
  const p = pipe();
  p.open();
  await p.execute(submit());
  const id = p.written.at(-1)!.id;
  p.input(samples.tool);
  await p.execute(interrupt());
  // Synthetic misaddressed reply followed by EOF on this pipe.
  expect(p.input({ ...samples.cancelled, id: String(id) + '-other' })).toEqual([]);
  expect(p.acp.disconnect('EOF')).toContainEqual(expect.objectContaining({ kind: 'missingTerminal', target }));
});

it('sends owner images after the round text only when initialize advertised image prompts', async () => {
  const shown = [{ ...mail, attachments: [{ name: 'a.png', mediaType: 'image/png', byteLength: 3, path: '/copy/a.png', shownAsImage: true }] }];
  const media = { inputs: shown, images: [{ mediaType: 'image/png', path: '/copy/a.png', data: 'AAAA' }] };
  for (const [capabilities, images] of [[{ promptCapabilities: { image: true } }, [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }]], [{}, []]] as const) {
    const p = pipe(true, capabilities);
    p.open();
    const frame = submit();
    await p.execute(frame, frame, media);
    expect(p.written.at(-1)).toMatchObject({ method: 'session/prompt',
      params: { prompt: [{ type: 'text', text: JSON.stringify({ self: role, inputs: shown }) }, ...images] } });
  }
});

it('keeps what agy said when it refuses to open a session', () => {
  // 1.5.27 refuses an absolute --app-data-dir. The old reason only said the response did not match.
  const refused = pipe();
  const id = refused.acp.open(config);
  const said = { code: -32603, message: 'SetAppDataRelDir: path\n  must not be absolute' };
  expect(refused.input({ jsonrpc: '2.0', id, error: said }).map(event => event.kind)).toEqual(['response', 'reconcile']);
  expect(refused.closed).toEqual(['ACP session/new failed: SetAppDataRelDir: path must not be absolute']);
  // A response that matches no session and carries no error keeps the old reason.
  const other = pipe();
  const next = other.acp.open(config);
  other.input({ jsonrpc: '2.0', id: next, result: {} });
  expect(other.closed).toEqual(['Cannot match ACP session response']);
});

it('replaces only full $HOME path segments with ~ in vendor refusals', () => {
  const home = homedir().replace(/[\\/]+$/, '');
  if (!home) return;
  const matched = join(home, '.gemini', 'antigravity');
  const sibling = home + '2/.gemini/antigravity';
  const refused = pipe();
  const id = refused.acp.open(config);
  refused.input({ jsonrpc: '2.0', id, error: { code: -32603, message: `bad dir ${matched} but keep ${sibling}` } });
  const expectedTail = join('~', '.gemini', 'antigravity');
  expect(refused.closed).toEqual([`ACP session/new failed: bad dir ${expectedTail} but keep ${sibling}`]);
});

it('relays verbatim ACP multi-options and honors exact optionId; retains childSession permissions across parent prompt end', async () => {
  let childTarget: VendorRoundRef | undefined;
  let sequence = 0;
  let live!: LiveExecution;
  const written: Fields[] = [];
  const acp = new AgyConnection({
    session: hostSession, vendorConnectionGeneration: 3, ownerAsk: true,
    childSession: id => (id === 'child-conv' ? childTarget : undefined),
    authorize: () => ({ link, live }), write: frame => written.push(frame), disconnect: () => {},
  });
  const send = (frame: unknown) => acp.observe({ kind: 'tree.output', tree: hostSession.tree, header, sequence: ++sequence,
    stream: 'stdout', continued: false, bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64') });
  expect(acp.initialize()).toBe(1);
  send({ ...setup.initialize, id: 1 });
  const openId = acp.open(config);
  send({ ...setup.opened, id: openId });
  const startFrame = submit();
  live = startFrame;
  await acp.execute(startFrame);
  const promptReqId = written.at(-1)!.id;
  childTarget = target;

  // Parent multi-option permission request
  const perm = send({
    jsonrpc: '2.0', id: 'p-multi', method: 'session/request_permission',
    params: {
      sessionId: 'session-A',
      toolCall: { toolCallId: 'tc-multi', name: 'run_command', title: 'Run tests', rawInput: { command: 'pnpm test' } },
      options: [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        { optionId: 'reject_forever', name: 'Never allow', kind: 'reject_always' },
      ],
    },
  }).find((e): e is Extract<typeof e, { kind: 'permission' }> => e.kind === 'permission');
  if (!perm) throw new Error('Expected permission');
  expect(perm.request).toMatchObject({
    title: 'Run tests',
    supportsMessage: false,
    ownerAsk: true,
    options: [
      { optionId: 'once', label: 'Allow once', kind: 'allow_once' },
      { optionId: 'always', label: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject_once', label: 'Reject once', kind: 'reject_once' },
      { optionId: 'reject_forever', label: 'Never allow', kind: 'reject_always' },
    ],
  });

  // Parent request answered with allow_always ('always') before parent prompt ends.
  const parentReplyFrame: ExecutionFrame = {
    ...interrupt(),
    originalRequestId: perm.request.vendorRequestId,
    parameterDigest: perm.request.parameterDigest,
    intent: { kind: 'permissionReply', toolCallId: perm.request.toolCallId, actionId: 'act-parent',
      basis: 'ownerAnswer', decision: 'allow', optionId: 'always' },
  };
  live = { ...parentReplyFrame, permission: { basis: 'ownerAnswer', request: { ...perm.request, header } } };
  expect(await acp.execute(parentReplyFrame)).toMatchObject({ state: 'possiblySent' });
  expect(written.at(-1)).toEqual({ jsonrpc: '2.0', id: 'p-multi', result: { outcome: { outcome: 'selected', optionId: 'always' } } });

  // Child session permission request arrives before parent finishes, then parent ends.
  const [childPerm] = send({
    jsonrpc: '2.0', id: 'p-child', method: 'session/request_permission',
    params: {
      sessionId: 'child-conv',
      toolCall: { toolCallId: 'child-tc-1', name: 'write_to_file', title: 'Write output', rawInput: { path: '/tmp/out' } },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny_all', name: 'Reject always', kind: 'reject_always' },
      ],
    },
  });
  if (childPerm?.kind !== 'permission') throw new Error('Expected child permission');
  expect(childPerm.childSessionId).toBe('child-conv');
  expect(childPerm.request.target).toEqual(target);

  // Parent finishes: child permission is retained (not deleted), parent permission deleted.
  send({ ...samples.usage, id: promptReqId });

  const baseReply = interrupt();
  const validReplyFrame: ExecutionFrame = {
    ...baseReply,
    originalRequestId: childPerm.request.vendorRequestId,
    parameterDigest: childPerm.request.parameterDigest,
    intent: { kind: 'permissionReply', toolCallId: childPerm.request.toolCallId, actionId: 'act-child',
      basis: 'ownerAnswer', decision: 'deny', optionId: 'deny_all' },
  };
  live = { ...validReplyFrame, permission: { basis: 'ownerAnswer', request: { ...childPerm.request, header } } };
  expect(await acp.execute(validReplyFrame)).toMatchObject({ state: 'possiblySent' });
  expect(written.at(-1)).toEqual({ jsonrpc: '2.0', id: 'p-child', result: { outcome: { outcome: 'selected', optionId: 'deny_all' } } });
});
