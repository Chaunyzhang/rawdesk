import { readFileSync } from 'node:fs';
import type { UUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { modelSourceId, modelUsageDifferences } from '@rawdesk/contracts/round';
import { claudeCapabilities, claudeSkillRead, compareClaudeWindow } from '../../src/capabilities.js';
import { sendClaudeMail, translateClaudeControlLine } from '../../src/control.js';
import { usageEpoch, type AppliedConfig, type ClaudeRound, type ModelUsageSnapshot, type ResultUsage } from '../../src/events.js';

const local = { deviceId: 'desk', instanceId: 'instance' };
const role = { ...local, worldId: 'world', roleId: 'editor' };
const target = { round: { role, sessionId: 'rawdesk-session', occupancyGeneration: 2, roundId: 'round', attemptId: 'original' },
  vendorSessionId: 'claude-session', vendorConnectionGeneration: 3 };
const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
const header = { requestId: 'open', protocolMajor: 1, engineLaunchId: 'engine', connectionGeneration: 1, sender: local, receiver: local };
const config: AppliedConfig = { tree, cwd: '/fixture/work', workspaceIdentity: {
  workspace: { ownerDeviceId: 'desk', rootId: 'work', relativePath: '.' }, volumeId: '1', fileId: '2',
}, settingsVersion: 'settings-v2', accountRef: 'account', accountConfigVersion: '3', driverVersion: '0.3.316' };
const promptId = '00000000-0000-4000-8000-000000000001';
const batchId = '00000000-0000-4000-8000-000000000002';
const mail = { messageId: 'mail-2', body: 'Use the new marker.', conversationId: 'owner/editor',
  sender: { ...role, kind: 'owner' as const, subjectId: 'owner' } };
const fixture = readFileSync(new URL('../../../../fixtures/provider-streams/claude/control.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line));

function host(patch: Partial<AppliedConfig> = {}) {
  const state: { active?: ClaudeRound } = { active: { live: { target, consumptionId: 'charge', pendingRequests: [] },
    promptId, openRequestId: header.requestId, messageIds: ['mail-1'], model: 'expected-model',
    accountRef: config.accountRef, accepted: false, consumed: false, usage: {} } };
  const store = { async update<T>(fn: (current: typeof state) => T) { return fn(state); } };
  const send = vi.fn();
  const session = { vendorSessionId: target.vendorSessionId, vendorConnectionGeneration: target.vendorConnectionGeneration };
  let sequence = 0;
  let previous: ModelUsageSnapshot | undefined = { sessionEpoch: usageEpoch(session.vendorSessionId, session.vendorConnectionGeneration),
    sourceId: 'baseline', models: {} };
  function resultReadings(snapshot: ResultUsage | undefined) {
    const baseline = previous;
    previous = snapshot;
    if (!snapshot || !baseline) return [];
    return modelUsageDifferences('charge', baseline, { ...snapshot, previousSourceId: baseline.sourceId }) ?? [];
  }
  const output = (frame: object, observedAtMs = 100) => {
    const reports = translateClaudeControlLine(state.active, { ...config, ...patch },
      JSON.stringify({ session_id: session.vendorSessionId, ...frame }), ++sequence, observedAtMs, resultReadings, session);
    // A second host can recover the counters and pending batches from JSON.
    if (reports.some(report => report.kind === 'driver.terminal')) delete state.active;
    else if (state.active) state.active = JSON.parse(JSON.stringify(state.active));
    return reports;
  };
  return { state, output, send, queue: (id: UUID = batchId) =>
    sendClaudeMail(store, () => ({ send }), header, {
      promptId: id, target, inputs: [id === batchId ? mail : { ...mail, messageId: 'mail-3' }],
    }) };
}

it('separates acceptance from consumption and folds adjacent model totals across an interrupt into one original terminal', async () => {
  const h = host();
  h.output(fixture[0]);
  await h.queue();
  expect(h.output(fixture[1])).toEqual([expect.objectContaining({ kind: 'driver.accepted', target, messageIds: ['mail-2'] })]);
  const [, receipt] = h.output(fixture[2]);
  expect(receipt).toMatchObject({ kind: 'driver.activity', target, activity: { kind: 'interrupt' } });
  if (receipt?.kind !== 'driver.activity') throw new Error('Missing queue evidence');
  expect(JSON.parse(receipt.body)).toEqual({
    requestId: 'interrupt-1', inputs: [{ promptId: batchId, messageIds: ['mail-2'], state: 'stillQueued' }],
  });
  expect(JSON.parse(h.output(fixture[3]).find(r => r.kind === 'driver.activity')!.body)).toMatchObject({
    inputs: [{ promptId: batchId, state: 'stillQueued' }], queuedTurnCount: 1,
  });
  h.output(fixture[4]);
  const read = h.output(fixture[5])[0]!;
  expect(read).toMatchObject({ kind: 'driver.toolResult', target, toolCallId: 'read-use', body: expect.stringContaining('RAW_DESK_SKILL_V2_MARKER') });
  if (read.kind !== 'driver.toolResult') throw new Error('Missing Claude Read result');
  const selected = { packageId: 'review', version: '2', installedPath: '/fixture/skills/review/2',
    filePath: '/fixture/skills/review/2/SKILL.md' };
  expect(claudeSkillRead(read, selected)).toEqual({ kind: 'skillRead', installedPath: selected.installedPath,
    skill: { packageId: 'review', version: '2' }, sourceRef: 'claude-session/skill' });
  expect(claudeSkillRead(read, { ...selected, filePath: '/fixture/skills/review/1/SKILL.md' })).toBeUndefined();
  const final = h.output(fixture[6]);
  expect(final).toEqual([
    expect.objectContaining({ kind: 'driver.consumed', target, messageIds: ['mail-2'] }),
    expect.objectContaining({ kind: 'driver.usage', target, reading: expect.objectContaining({
      model: 'main-model', sourceId: modelSourceId('charge', 'main-model'),
      tokens: { input: 24, output: 8, cacheRead: 9, cacheCreation: 4 },
    }) }),
    expect.objectContaining({ kind: 'driver.usage', target, reading: expect.objectContaining({
      model: 'child-model', sourceId: modelSourceId('charge', 'child-model'),
      tokens: { input: 6, output: 3, cacheRead: 2, cacheCreation: 1 },
    }) }),
    expect.objectContaining({ kind: 'driver.terminal', target, state: 'interrupted', sourceRef: 'claude-session/interrupted' }),
  ]);
  expect(h.state.active).toBeUndefined();
  expect(h.send).toHaveBeenCalledTimes(1);
});

it('keeps unmentioned batches unconfirmed and settles a named cancellation after the original terminal', async () => {
  const h = host();
  h.output(fixture[0]);
  await h.queue();
  const secondBatch = '00000000-0000-4000-8000-000000000003';
  await h.queue(secondBatch);
  h.output(fixture[2]);
  const interrupted = h.output(fixture[3]);
  expect(interrupted.map(r => r.kind)).toEqual(['driver.consumed', 'driver.activity']);
  const queue = interrupted.find(r => r.kind === 'driver.activity');
  expect(JSON.parse(queue!.body)).toMatchObject({ inputs: [
    { promptId: batchId, state: 'stillQueued' }, { promptId: secondBatch, state: 'unconfirmed' },
  ] });
  const reply = (request_id: string, response: object) => h.output({ type: 'control_response',
    response: { subtype: 'success', request_id, response } });
  expect(reply('other', { cancelled: ['unknown'] }).map(r => r.kind)).toEqual(['driver.controlResponse']);
  expect(reply('missing', { still_queued: [] }).map(r => r.kind)).toEqual(['driver.controlResponse']);
  expect(reply('cancel-first', { still_queued: [], cancelled: [batchId] }).map(r => r.kind))
    .toEqual(['driver.controlResponse', 'driver.activity']);
  const closure = reply('cancel-second', { still_queued: [], cancelled: [secondBatch] });
  expect(closure.filter(r => r.kind === 'driver.terminal')).toEqual([
    expect.objectContaining({ target, state: 'interrupted' }),
  ]);
  expect(closure.some(r => r.kind === 'driver.consumed')).toBe(false);
});

it('uses in-flight evidence if a model snapshot is absent and never counts a startup error echo as consumption', async () => {
  const h = host();
  h.output(fixture[0]);
  await h.queue();
  const late = h.output({ ...fixture[4], session_id: 'different-session' });
  expect(late).toEqual([]);
  const inFlight = h.output({ ...fixture[4], message: {
    ...fixture[4].message, usage: { input_tokens: 5, output_tokens: 1 },
  } });
  expect(inFlight).toContainEqual(expect.objectContaining({ kind: 'driver.usage', target }));
  h.output(fixture[3]);
  const final = h.output({ ...fixture[6], modelUsage: {}, subtype: 'error_during_execution',
    startup_failure_reason: 'gateway_signin_required', is_error: true, errors: ['login required'], num_turns: 0 });
  expect(final).toEqual([expect.objectContaining({ kind: 'driver.terminal', target, state: 'failed' })]);
  const beforeModel = host().output({ ...fixture[3], subtype: 'success', num_turns: 0, modelUsage: {} });
  expect(beforeModel.map(r => r.kind)).toEqual(['driver.terminal']);
});

it('reports the actual CLI and SDK, launch identity and first effective attempt with evidence', () => {
  const runtime = { driverId: 'claude', authMode: 'subscription' as const, configurationDigest: 'a'.repeat(64),
    actualHostBuild: 'host-build', execution: local, platform: 'darwin-arm64' };
  const launch = { sdkVersion: '0.3.316', cwd: '/fixture/work', args: ['--system-prompt-snapshot', 'off', '--setting-sources='],
    promptDigest: 'b'.repeat(64) };
  const opening = { runtime, launch, session: { driverLaunchId: 'host', tree, vendorInstanceId: 'vendor' } };
  const h = host({ opening });
  const [opened, init] = h.output({ ...fixture[0], cwd: '/fixture/work/changed' });
  expect(opened).toMatchObject({ kind: 'driver.roundOpenedV2', target, openRequestId: 'open', actualModel: 'main-model',
    runtime: { actualDriverVersion: '0.3.316', actualExecutableVersion: '2.1.316' }, workspaceIdentity: config.workspaceIdentity,
    settings: { state: 'submitted', settingsVersion: 'settings-v2' } });
  if (opened?.kind !== 'driver.roundOpenedV2' || init?.kind !== 'driver.activity') throw new Error('Missing open evidence');
  expect(JSON.parse(init.body)).toMatchObject({ cwd: '/fixture/work/changed', launch: { cwd: '/fixture/work' } });
  const report = { ...opened, header };
  expect(getValidator('#/definitions/RoundOpenedV2')(report)).toBe(true);
  expect(claudeCapabilities(opened.runtime, opened.sourceRef).subagents.start.state).toBe('unknown');
  const firstEffectiveRound = { ...target.round, attemptId: 'first-attempt' };
  const appliedSettings = { firstEffectiveRound, settingsVersion: config.settingsVersion,
    promptDigest: launch.promptDigest, sourceRef: 'first-observation' };
  const [effective] = host({ opening: { ...opening, appliedSettings } }).output(fixture[0]);
  expect(effective).toMatchObject({ settings: { state: 'effective', firstEffectiveRound, sourceRef: 'first-observation' } });
  if (effective?.kind !== 'driver.roundOpenedV2') throw new Error('Missing applied settings');
});

it('marks the subscription window estimate until the same account, window and reset supply a unit', () => {
  const expected = { accountRef: 'account', windowId: 'five_hour', usedPercent: 38, resetsAt: 1234 };
  const utilization = { utilization: 0.38, resetsAt: 1234 };
  const rate = { type: 'rate_limit_event', uuid: 'rate', rate_limit_info: {
    unifiedWindows: { five_hour: utilization }, status: 'allowed',
  } };
  const windows = (patch?: Partial<AppliedConfig>) => host(patch).output(rate).find(r => r.kind === 'driver.usage')?.reading.accountWindows;
  expect(windows()).toEqual([expect.objectContaining({ usedBps: 3800, basis: expect.objectContaining({
    kind: 'estimated', reason: expect.stringContaining('原值为 0.38'),
  }) })]);
  const unit = (window: Parameters<typeof compareClaudeWindow>[0]) => compareClaudeWindow(window, expected);
  expect(windows({ windowUnit: unit })).toEqual([expect.objectContaining({ usedBps: 3800, basis: expect.objectContaining({ kind: 'reported' }) })]);
  expect(unit({ accountRef: 'other', windowId: 'five_hour', ...utilization })).toBeUndefined();
  expect(unit({ accountRef: 'account', windowId: 'five_hour', ...utilization, resetsAt: 2345 })).toBeUndefined();
});

it('keeps a window outside the normalized range visible as its original vendor reading', () => {
  const reports = host().output({ type: 'rate_limit_event', uuid: 'out-of-range', rate_limit_info: {
    unifiedWindows: { five_hour: { utilization: 38, resetsAt: 1234 } }, status: 'allowed',
  } });
  expect(reports).toHaveLength(1);
  const [report] = reports;
  if (report?.kind !== 'driver.activity') throw new Error('Missing original window reading');
  expect(report).toMatchObject({ target, sourceRef: 'claude-session/out-of-range/windows', activity: { kind: 'vendorEvent' } });
  expect(JSON.parse(report.body)).toMatchObject({
    windows: [{ accountRef: 'account', windowId: 'five_hour', utilization: 38, resetsAt: 1234 }],
  });
  expect(getValidator('#/definitions/RoundActivity')({ ...report, header })).toBe(true);
});

it('accepts a plain root user echo and distinguishes retried root streams from child text', () => {
  const h = host();
  const echo = { type: 'user', uuid: promptId, message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } };
  expect(h.output({ ...echo, parent_tool_use_id: 'child' })).toEqual([]);
  expect(h.output(echo)).toContainEqual(expect.objectContaining({ kind: 'driver.accepted', messageIds: ['mail-1'] }));
  expect(h.output(echo)).toEqual([]);
  const stream = (event: object, child: string | null = null) => h.output({ type: 'stream_event', uuid: 'event',
    parent_tool_use_id: child, event });
  const delta = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'text' } };
  stream({ type: 'message_start', message: { id: 'first' } });
  expect(stream(delta)).toMatchObject([{ kind: 'driver.speechDraft', segmentId: 'first:0', delta: 'text' }]);
  stream({ type: 'message_start', message: { id: 'child-message' } }, 'child');
  expect(stream(delta, 'child')).toEqual([]);
  expect(stream(delta)).toMatchObject([{ segmentId: 'first:0' }]);
  stream({ type: 'message_start', message: { id: 'retry' } });
  expect(stream(delta)).toMatchObject([{ segmentId: 'retry:0' }]);
});

it('keeps the original Claude prompt live after its interrupt reply until the aborted result arrives', () => {
  const h = host();
  h.output(fixture[0]);
  const ack = h.output(fixture[2]);
  expect(ack.some(r => r.kind === 'driver.terminal')).toBe(false);
  expect(h.state.active?.promptId).toBe(promptId);
  const terminal = h.output(fixture[3]).filter(r => r.kind === 'driver.terminal');
  expect(terminal).toMatchObject([{ target, state: 'interrupted', sourceRef: 'claude-session/interrupted' }]);
});

function thinkingHost() {
  const h = host();
  const stream = (event: object, at: number, child: string | null = null) => h.output({ type: 'stream_event', uuid: 'event-' + at,
    parent_tool_use_id: child, event }, at);
  const assistant = (uuid: string, content: object[], at: number, child: string | null = null) => h.output({ type: 'assistant', uuid,
    parent_tool_use_id: child, message: { id: 'm1', role: 'assistant', model: 'expected-model', content, usage: {} } }, at);
  return { stream, assistant };
}

it('records streamed thinking duration when the assistant message arrives before content_block_stop and drops the trailing stop', () => {
  const { stream, assistant } = thinkingHost();
  // Claude Code 2.1.316 order: the assistant message carrying the block comes before the stream's content_block_stop.
  stream({ type: 'message_start', message: { id: 'm1' } }, 1000);
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, 1000);
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先看 git 状态' } }, 2000);
  const thought = assistant('thought', [{ type: 'thinking', thinking: '先看 git 状态', signature: 'sig' }], 4200)
    .filter(r => r.kind === 'driver.activity');
  expect(thought).toMatchObject([{ target, sourceRef: 'claude-session/thought/block/0',
    activity: { kind: 'thinking', durationMs: 3200 }, body: '先看 git 状态' }]);
  expect(getValidator('#/definitions/RoundActivity')({ ...thought[0], header })).toBe(true);
  stream({ type: 'content_block_stop', index: 0 }, 4300);
  expect(assistant('after-stop', [{ type: 'thinking', thinking: '继续', signature: 'sig' }], 4400)
    .filter(r => r.kind === 'driver.activity')).toEqual([expect.objectContaining({ activity: { kind: 'thinking' }, body: '继续' })]);
});

it('measures thinking duration when content_block_stop arrives before the assistant message', () => {
  const { stream, assistant } = thinkingHost();
  stream({ type: 'message_start', message: { id: 'm1' } }, 1000);
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, 5000);
  stream({ type: 'content_block_stop', index: 0 }, 5600);
  expect(assistant('stopped-first', [{ type: 'thinking', thinking: '先看测试', signature: 'sig' }], 5700)
    .filter(r => r.kind === 'driver.activity')).toMatchObject([{ activity: { kind: 'thinking', durationMs: 600 }, body: '先看测试' }]);
});

it('reports redacted_thinking as a thinking activity with an empty body', () => {
  const { stream, assistant } = thinkingHost();
  stream({ type: 'message_start', message: { id: 'm1' } }, 1000);
  stream({ type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'x' } }, 5000);
  stream({ type: 'content_block_stop', index: 1 }, 5600);
  expect(assistant('hidden', [{ type: 'redacted_thinking', data: 'x' }], 5700).filter(r => r.kind === 'driver.activity'))
    .toMatchObject([{ activity: { kind: 'thinking', durationMs: 600 }, body: '' }]);
});

it('omits durationMs when a thinking block was not streamed', () => {
  const { assistant } = thinkingHost();
  expect(assistant('unstreamed', [{ type: 'thinking', thinking: '再想想', signature: 'sig' }], 5800)
    .filter(r => r.kind === 'driver.activity')).toEqual([expect.objectContaining({ activity: { kind: 'thinking' }, body: '再想想' })]);
});

it('drops unconsumed thinking durations when a new API message starts', () => {
  const { stream, assistant } = thinkingHost();
  stream({ type: 'content_block_start', index: 2, content_block: { type: 'thinking', thinking: '' } }, 6000);
  stream({ type: 'content_block_stop', index: 2 }, 6500);
  stream({ type: 'message_start', message: { id: 'm2' } }, 7000);
  expect(assistant('next', [{ type: 'thinking', thinking: '新一步', signature: 'sig' }], 9000)
    .filter(r => r.kind === 'driver.activity')).toEqual([expect.objectContaining({ activity: { kind: 'thinking' } })]);
});
