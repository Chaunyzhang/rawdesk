import { expect, it } from 'vitest';
import { selfTurnStart, translateClaudeControlLine, type SelfWake } from '../../../src/control.js';
import type { AppliedConfig } from '../../../src/events.js';

type RoundReport = ReturnType<typeof translateClaudeControlLine>[number];

const local = { deviceId: 'desk', instanceId: 'instance' };
const role = { ...local, worldId: 'world', roleId: 'editor' };
const roundRef = (attemptId: string) => ({ round: { role, sessionId: 'rawdesk-session', occupancyGeneration: 2, roundId: 'round-' + attemptId, attemptId },
  vendorSessionId: 'claude-session', vendorConnectionGeneration: 3 });
const A = roundRef('A'), C = roundRef('C');
const config: AppliedConfig = { tree: { launchId: 'launch', treeId: 'tree', treeGeneration: 1 }, cwd: '/fixture/work', workspaceIdentity: {
  workspace: { ownerDeviceId: 'desk', rootId: 'work', relativePath: '.' }, volumeId: '1', fileId: '2',
}, settingsVersion: 'settings', accountRef: 'account', accountConfigVersion: '3', driverVersion: '0.3.316' };
const promptId = '00000000-0000-4000-8000-00000000000c';
const result = (uuid: string, text: string, extra: object = {}) => ({ type: 'result', subtype: 'success', uuid, result: text, usage: {},
  duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, total_cost_usd: 0, permission_denials: [], ...extra });
const say = (uuid: string, text: string) => ({ type: 'assistant', uuid, parent_tool_use_id: null,
  message: { id: 'm-' + uuid, model: 'model', role: 'assistant', content: [{ type: 'text', text }] } });
const notification = (uuid: string, runId: string) => ({ type: 'system', subtype: 'task_notification', uuid, task_id: 'task-1', run_id: runId,
  status: 'completed', summary: 'done', output_file: '' });
const origin = (uuid: string, runId: string) => ({ type: 'user', uuid, parent_tool_use_id: null, origin: { kind: 'task-notification', runId },
  message: { role: 'user', content: 'task done' } });

// One connection: round A already ended there. Round C may open on it.
function connection() {
  const session: { vendorSessionId: string; vendorConnectionGeneration: number; selfWake?: SelfWake } = {
    vendorSessionId: 'claude-session', vendorConnectionGeneration: 3, selfWake: { parent: { target: A, consumptionId: 'charge-A' } } };
  const state: { active?: Parameters<typeof translateClaudeControlLine>[0] } = {};
  let sequence = 0;
  const open = (attemptId = 'C') => {
    const target = roundRef(attemptId);
    state.active = { live: { target, consumptionId: 'charge-' + attemptId, pendingRequests: [] }, promptId, openRequestId: 'open-' + attemptId,
      messageIds: ['mail-' + attemptId], model: 'model', accountRef: 'account', accepted: true, consumed: false, usage: {} };
    return target;
  };
  const output = (frame: object): RoundReport[] => {
    const reports = translateClaudeControlLine(state.active, config, JSON.stringify({ session_id: 'claude-session', ...frame }), ++sequence, 100, undefined, session);
    if (reports.some(report => report.kind === 'driver.terminal')) delete state.active;
    return reports;
  };
  return { session, state, open, output };
}
const terminals = (reports: RoundReport[]) => reports.filter(report => report.kind === 'driver.terminal');

it('records a turn the CLI starts on its own after the round ended on that ended round', () => {
  const h = connection();
  expect(h.output(notification('n-1', 'run-1'))).toEqual([]);
  expect(h.output(say('w-1', 'Background work finished.'))).toEqual([
    expect.objectContaining({ kind: 'driver.activity', target: A, body: 'Background work finished.' })]);
  expect(terminals(h.output(result('r-1', 'Background work finished.')))).toEqual([]);
  // Once closed, a new round with no pending notifications completes on its own result.
  h.open();
  h.output(say('c-1', 'Working on C.'));
  expect(terminals(h.output(result('r-2', 'Working on C.')))).toEqual([
    expect.objectContaining({ target: C, state: 'completed', finalText: 'Working on C.' })]);
});

it('counts a notification once when the CLI shows both its task event and its origin frame', () => {
  const h = connection();
  h.output(notification('n-1', 'run-1'));
  h.output(origin('o-1', 'run-1'));
  expect(h.output(say('w-1', 'Done.'))).toEqual([
    expect.objectContaining({ kind: 'driver.activity', target: A, body: 'Done.' })]);
  expect(terminals(h.output(result('r-1', 'Done.')))).toEqual([]);
  // A late repeat of the same task event is not a new notification.
  h.output(notification('n-2', 'run-1'));
  // So the next round's first unnumbered frame is its own, not a joined self turn.
  h.open();
  h.output(say('c-1', 'Working on C.'));
  expect(terminals(h.output(result('r-2', 'Working on C.')))).toEqual([
    expect.objectContaining({ target: C, state: 'completed', finalText: 'Working on C.' })]);
});

it('keeps round C open past the result of a self turn it joined, then ends C on its own result', () => {
  const h = connection();
  h.output(notification('n-1', 'run-1'));
  h.open();
  // The CLI was already running its own turn for the notification before C's input.
  expect(h.output(say('w-1', 'Notified.'))).toEqual([expect.objectContaining({ kind: 'driver.activity', target: C, body: 'Notified.' })]);
  expect(terminals(h.output(result('r-1', 'Notified.')))).toEqual([]);

  h.output({ type: 'user', uuid: promptId, isReplay: true, message: { role: 'user', content: 'C input' } });
  h.output(say('c-1', 'C answer.'));
  const end = terminals(h.output(result('r-2', 'C answer.', { user_message_uuid: promptId })));
  expect(end).toEqual([expect.objectContaining({ target: C, state: 'completed', finalText: expect.stringContaining('C answer.') })]);
  // After C ends, subsequent background turns attach to C rather than A.
  expect(h.output(say('w-2', 'Follow-up after C.'))).toEqual([
    expect.objectContaining({ kind: 'driver.activity', target: C, body: 'Follow-up after C.' })]);
});

it('ends round C when the joined self turn is interrupted with nothing queued behind it', () => {
  const h = connection();
  h.output(notification('n-1', 'run-1'));
  h.open();
  h.output(say('w-1', 'Notified.'));
  const end = terminals(h.output(result('r-1', 'Notified.', { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', queued_turn_count: 0 })));
  expect(end).toEqual([expect.objectContaining({ target: C, state: 'interrupted' })]);
});

const stream = (uuid: string, event: object, extra: object = {}) => ({ type: 'stream_event', uuid, parent_tool_use_id: null, event, ...extra });

it('keeps a streamed round its own while a notification is still pending', () => {
  const h = connection();
  h.output(notification('n-1', 'run-1'));
  h.open();
  h.output({ type: 'user', uuid: promptId, isReplay: true, message: { role: 'user', content: 'C input' } });
  // includePartialMessages: only the first stream event names the input; the deltas do not.
  h.output(stream('s-1', { type: 'message_start', message: { id: 'msg-C', model: 'model', usage: {} } }, { user_message_uuid: promptId }));
  expect(h.output(stream('s-2', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'C ' } })))
    .toEqual([expect.objectContaining({ kind: 'driver.speechDraft', target: C })]);
  h.output({ ...say('c-1', 'C answer.'), user_message_uuid: promptId });
  // A result without the echo still ends C: it is C's own.
  expect(terminals(h.output(result('r-C', 'C answer.')))).toEqual([expect.objectContaining({ target: C, state: 'completed' })]);
  // The unconsumed notification still joins the following round when its unnumbered turn runs first.
  const D = h.open('D');
  expect(h.output(say('w-1', 'Pending task done.'))).toEqual([
    expect.objectContaining({ kind: 'driver.activity', target: D, body: 'Pending task done.' })]);
  expect(terminals(h.output(result('r-wait', 'Pending task done.')))).toEqual([]);
});

it('takes the notification its origin frame names when a self turn joins a round', () => {
  const h = connection();
  h.output(notification('n-1', 'run-1'));
  h.output(notification('n-2', 'run-2'));
  h.open();
  h.output(origin('o-2', 'run-2'));
  h.output(say('w-1', 'Second task done.'));
  expect(terminals(h.output(result('r-1', 'Second task done.')))).toEqual([]);
  h.output({ type: 'user', uuid: promptId, isReplay: true, message: { role: 'user', content: 'C input' } });
  h.output({ ...say('c-1', 'C done.'), user_message_uuid: promptId });
  expect(terminals(h.output(result('r-c', 'C done.', { user_message_uuid: promptId })))).toEqual([
    expect.objectContaining({ target: C, state: 'completed' })]);

  // run-1 is still pending and joins round D, leaving no pending notifications afterward.
  h.open('D');
  h.output(say('w-2', 'First task done.'));
  expect(terminals(h.output(result('r-2', 'First task done.')))).toEqual([]);
  h.output({ type: 'user', uuid: promptId, isReplay: true, message: { role: 'user', content: 'D input' } });
  h.output({ ...say('d-1', 'D done.'), user_message_uuid: promptId });
  expect(terminals(h.output(result('r-d', 'D done.', { user_message_uuid: promptId })))).toHaveLength(1);

  const E = h.open('E');
  h.output(say('e-1', 'Own turn.'));
  expect(terminals(h.output(result('r-e', 'Own turn.')))).toEqual([
    expect.objectContaining({ target: E, state: 'completed' })]);

  // An origin frame without a run ID still starts a joined turn when nothing was pending.
  const bare = connection();
  bare.open();
  bare.output({ type: 'user', uuid: 'o-bare', parent_tool_use_id: null, origin: { kind: 'task-notification' }, message: { role: 'user', content: 'done' } });
  bare.output(say('b-1', 'Joined without runId.'));
  expect(terminals(bare.output(result('r-bare-1', 'Joined without runId.')))).toEqual([]);
  bare.output({ type: 'user', uuid: promptId, isReplay: true, message: { role: 'user', content: 'C bare input' } });
  bare.output({ ...say('b-2', 'C bare answer.'), user_message_uuid: promptId });
  expect(terminals(bare.output(result('r-bare-2', 'C bare answer.', { user_message_uuid: promptId })))).toEqual([
    expect.objectContaining({ target: C, state: 'completed' })]);
});

it('starts a turn of the CLI\'s own only on a frame that names no input', () => {
  const { session } = connection();
  const line = (frame: object) => JSON.stringify({ session_id: 'claude-session', ...frame });
  // A late frame of an ended round names that round's input: it does not start a turn.
  expect(selfTurnStart(session, line({ ...say('late', '迟到的话'), user_message_uuid: promptId }))).toBeUndefined();
  expect(selfTurnStart(session, line(say('own', '总结')))).toEqual({ id: 'claude-session/own', keys: [] });
  // The CLI's own origin frame for a notification names its run, never an input.
  expect(selfTurnStart(session, line(origin('origin', 'run-1')))).toEqual({ id: 'claude-session/origin', keys: ['run-1'] });
});
