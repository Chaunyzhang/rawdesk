import { expect, it } from 'vitest';
import { translateClaudeControlLine, type SelfWake } from '../../../src/control.js';
import type { AppliedConfig, ClaudeRound } from '../../../src/events.js';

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
  const open = () => {
    state.active = { live: { target: C, consumptionId: 'charge-C', pendingRequests: [] }, promptId, openRequestId: 'open-C',
      messageIds: ['mail-C'], model: 'model', accountRef: 'account', accepted: true, consumed: false, usage: {} };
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
  expect(h.session.selfWake?.turn).toMatchObject({ id: 'claude-session/w-1' });
  expect(h.output(result('r-1', 'Background work finished.'))).toEqual([]);
  expect(h.session.selfWake).toEqual({ parent: { target: A, consumptionId: 'charge-A' }, done: ['run-1'] });
});

it('counts a notification once when the CLI shows both its task event and its origin frame (review #5)', () => {
  const h = connection();
  h.output(notification('n-1', 'run-1'));
  h.output(origin('o-1', 'run-1'));
  expect(h.session.selfWake?.pending).toEqual(['run-1']);
  h.output(say('w-1', 'Done.'));
  h.output(result('r-1', 'Done.'));
  expect(h.session.selfWake?.pending).toBeUndefined();
  // A late repeat of the same task event is not a new notification.
  h.output(notification('n-2', 'run-1'));
  expect(h.session.selfWake?.pending).toBeUndefined();
  // So the next round's first unnumbered frame is its own, not a joined self turn.
  h.open();
  h.output(say('c-1', 'Working on C.'));
  expect(h.state.active?.interventionMail?.joined).toBeUndefined();
});

it('keeps round C open past the result of a self turn it joined, then ends C on its own result', () => {
  const h = connection();
  h.output(notification('n-1', 'run-1'));
  h.open();
  // The CLI was already running its own turn for the notification before C's input.
  expect(h.output(say('w-1', 'Notified.'))).toEqual([expect.objectContaining({ kind: 'driver.activity', target: C, body: 'Notified.' })]);
  expect(h.session.selfWake?.turn).toMatchObject({ joined: 'C' });
  expect(terminals(h.output(result('r-1', 'Notified.')))).toEqual([]);
  expect(h.state.active).toBeDefined();
  expect(h.session.selfWake?.turn).toBeUndefined();

  h.output({ type: 'user', uuid: promptId, isReplay: true, message: { role: 'user', content: 'C input' } });
  h.output(say('c-1', 'C answer.'));
  const end = terminals(h.output(result('r-2', 'C answer.', { user_message_uuid: promptId })));
  expect(end).toEqual([expect.objectContaining({ target: C, state: 'completed', finalText: expect.stringContaining('C answer.') })]);
  expect(h.state.active).toBeUndefined();
  expect(h.session.selfWake?.parent).toEqual({ target: C, consumptionId: 'charge-C' });
});

it('ends round C when the joined self turn is interrupted with nothing queued behind it', () => {
  const h = connection();
  h.output(notification('n-1', 'run-1'));
  h.open();
  h.output(say('w-1', 'Notified.'));
  const end = terminals(h.output(result('r-1', 'Notified.', { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', queued_turn_count: 0 })));
  expect(end).toEqual([expect.objectContaining({ target: C, state: 'interrupted' })]);
  expect(h.state.active).toBeUndefined();
});
