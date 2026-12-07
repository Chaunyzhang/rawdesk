import { isDeepStrictEqual } from 'node:util';
import { enqueue } from './checkpoint.js';
import type { HostSession, SubagentRef, SubagentReport, VendorRoundRef } from '@rawdesk/contracts/driver';
import { CodexMeter, type Evidence, type MeterCheckpoint } from '@rawdesk/driver-codex/events';
import { tokens } from '@rawdesk/driver-claude/events';
import type { SessionCheckpoint } from './checkpoint.js';
import { enqueueHarnessReport } from './checkpoint.js';

type ChildFact = Omit<SubagentReport, 'header' | 'kind' | 'session' | 'target' | 'child'>;
type NativeChild = { target: VendorRoundRef; child: SubagentRef; start: string; permit?: NonNullable<SessionCheckpoint['admission']>['permit']; ended?: boolean; callId?: string; meter?: MeterCheckpoint };

// Generation and original parent survive replay together with the raw-output cursor.
export type ChildIndex = Record<string, NativeChild>;
export function observeChild(state: SessionCheckpoint, session: HostSession, carrier: VendorRoundRef, taskId: string,
  fact: ChildFact, parent?: string, callId?: string) {
  if (!taskId) return;
  const index = state.children ??= {};
  const key = JSON.stringify([carrier.vendorSessionId, carrier.vendorConnectionGeneration, taskId]);
  let entry = index[key];
  if (fact.event === 'start') {
    if (entry && (!entry.ended || entry.start === fact.sourceRef || callId && callId === entry.callId)) return;
    if (entry) index[JSON.stringify([carrier.vendorSessionId, carrier.vendorConnectionGeneration, taskId, entry.child.taskGeneration])] = entry;
    const ancestor = parent && index[JSON.stringify([carrier.vendorSessionId, carrier.vendorConnectionGeneration, parent])];
    const child = { taskId, taskGeneration: (entry?.child.taskGeneration ?? 0) + 1,
      ...(ancestor && { parentTaskId: ancestor.child.taskId, parentTaskGeneration: ancestor.child.taskGeneration }) };
    const target = ancestor ? ancestor.target : carrier;
    const permit = state.admission?.permit.binding.round.attemptId === target.round.attemptId ? state.admission.permit : ancestor && ancestor.permit;
    entry = index[key] = { child, target, start: fact.sourceRef, ...(permit && { permit }), ...(callId && { callId }) };
  }
  if (entry && fact.event !== 'start' && entry.child.taskGeneration > 1) {
    const matches = Object.values(index).filter(c => c.child.taskId === taskId && c.target.vendorSessionId === carrier.vendorSessionId &&
      c.target.vendorConnectionGeneration === carrier.vendorConnectionGeneration && c.target.round.attemptId === carrier.round.attemptId);
    entry = matches.length === 1 ? matches[0] : undefined;
  }
  if (!entry || entry.target.vendorSessionId !== carrier.vendorSessionId) return;
  enqueueHarnessReport(state, { kind: 'driver.subagent', session, target: entry.target, child: entry.child, ...fact });
  if (fact.event === 'terminal') entry.ended = true;
}

export function claudeChildUsage(state: SessionCheckpoint, session: HostSession, line: string, sequence: number, observedAtMs: number) {
  const message = JSON.parse(line);
  if (message.type !== 'assistant' || message.session_id !== state.vendorSessionId || !message.parent_tool_use_id ||
      !message.message?.usage || typeof message.message.model !== 'string' || !message.uuid || !message.message.id) return;
  const matches = Object.values(state.children ?? {}).filter(c => c.callId === message.parent_tool_use_id &&
    c.target.vendorConnectionGeneration === state.vendorConnectionGeneration && c.target.vendorSessionId === message.session_id);
  if (matches.length !== 1 || !matches[0]!.permit) return;
  const child = matches[0]!, sourceRef = message.session_id + '/' + message.uuid;
  const sourceId = JSON.stringify([message.session_id, message.message.id, message.request_id ?? null]);
  const counts = tokens(message.message.usage);
  if (!Object.keys(counts).length || !Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0)) return;
  observeChild(state, session, child.target, child.child.taskId, { event: 'usage', sourceRef, usage: {
    meterSequence: sequence, rawSourceId: sourceRef, parentInclusion: 'unknown', reading: {
      consumptionId: child.permit!.consumptionId, sourceId, sourceSequence: sequence, model: message.message.model,
      tokens: counts, basis: { kind: 'reported', sourceRef, observedAtMs } },
  } });
  return sourceId;
}

export function childForTool(state: SessionCheckpoint, sessionId: string, callId: string) {
  const parts = callId.split(/[^a-zA-Z0-9_-]+/);
  const children = Object.values(state.children ?? {}).filter(item => !item.ended && item.target.vendorSessionId === sessionId &&
    item.target.vendorConnectionGeneration === state.vendorConnectionGeneration && parts.includes(item.child.taskId));
  return children.length === 1 ? children[0] : undefined;
}

type Activity = { kind: 'driver.activity'; target: VendorRoundRef; sourceRef: string; body: string;
  activity: { kind: string; taskId?: string; toolCallId?: string; parentToolCallId?: string } };
export function claudeChild(state: SessionCheckpoint, session: HostSession, report: Activity) {
  const { activity, sourceRef, target } = report;
  if (activity.parentToolCallId && activity.kind === 'speech') {
    const children = Object.values(state.children ?? {}).filter(c => c.callId === activity.parentToolCallId &&
      c.target.vendorSessionId === target.vendorSessionId && c.target.vendorConnectionGeneration === target.vendorConnectionGeneration);
    if (children.length === 1) observeChild(state, session, children[0]!.target, children[0]!.child.taskId, { event: 'output', output: report.body, sourceRef });
    return;
  }
  if (activity.kind !== 'subagent' || !activity.taskId) return;
  const task = JSON.parse(report.body);
  const native = activity.taskId;
  if (task.subtype === 'task_started') observeChild(state, session, target, native, { event: 'start', sourceRef }, task.parent_task_id, activity.toolCallId);
  else if (task.subtype === 'task_notification' && ['completed','failed','stopped'].includes(task.status))
    observeChild(state, session, target, native, { event: 'terminal', terminal: task.status, sourceRef });
  else if (task.subtype === 'task_updated') observeChild(state, session, target, native, { event: 'output', output: report.body, sourceRef });
}

// Child-addressed app-server notifications carry their own thread and turn. The
// first cumulative reading establishes a baseline, including after a replay.
export function codexChildNotification(state: SessionCheckpoint, session: HostSession, report: Activity & Pick<Evidence, 'header'>, sequence: number, now: number) {
  let body;
  try { body = JSON.parse(report.body); } catch { return; }
  const { method, params } = body;
  if (!params || typeof params.threadId !== 'string' || typeof params.turnId !== 'string') return;
  const child = state.children?.[JSON.stringify([report.target.vendorSessionId, report.target.vendorConnectionGeneration, params.threadId])];
  if (!child || !child.permit || child.child.taskGeneration !== 1) return;
  const sourceRef = report.sourceRef;
  if (method === 'thread/tokenUsage/updated') {
    const meter = new CodexMeter(child.meter ??= { threadId: params.threadId }, false);
    const target = { ...child.target, vendorSessionId: params.threadId, vendorRoundId: params.turnId };
    const reading = meter.update(params, { target, consumptionId: child.permit.consumptionId }, {
      header: report.header, sequence, observedAtMs: now, sourceRef });
    child.meter = meter.checkpoint;
    if (reading) observeChild(state, session, child.target, child.child.taskId, { event: 'usage', sourceRef,
      usage: { reading, rawSourceId: sourceRef, meterSequence: sequence, parentInclusion: 'unknown' } });
  } else if (method === 'item/completed' && params.item?.type === 'agentMessage' && typeof params.item.text === 'string') {
    observeChild(state, session, child.target, child.child.taskId, { event: 'output', output: params.item.text, sourceRef });
  }
}

export function codexChildren(state: SessionCheckpoint, session: HostSession, report: Activity) {
  if (report.activity.kind !== 'subagent') return;
  const item = JSON.parse(report.body);
  if (item.type !== 'collabAgentToolCall' || item.senderThreadId !== report.target.vendorSessionId || !Array.isArray(item.receiverThreadIds)) return;
  for (const id of item.receiverThreadIds) {
    if (typeof id !== 'string' || !id) continue;
    const sourceRef = JSON.stringify([report.sourceRef, id]);
    if (item.tool === 'spawnAgent') observeChild(state, session, report.target, id, { event: 'start', sourceRef }, undefined, item.id);
    const status = item.agentsStates?.[id];
    if (typeof status?.message === 'string' && status.message)
      observeChild(state, session, report.target, id, { event: 'output', sourceRef: sourceRef + '/message', output: status.message });
    if (status?.status === 'completed' || status?.status === 'errored' || status?.status === 'shutdown')
      observeChild(state, session, report.target, id, { event: 'terminal', sourceRef: sourceRef + '/status',
        terminal: status.status === 'completed' ? 'completed' : status.status === 'errored' ? 'failed' : 'stopped' });
  }
}

// A completed invoke_subagent invocation supplies a native conversation ID. The
// invocation's own completion does not establish the child conversation's terminal.
export function agyChildren(state: SessionCheckpoint, session: HostSession, report: Activity) {
  if (report.activity.kind !== 'vendorEvent') return;
  const envelope = JSON.parse(report.body);
  const parent = typeof envelope.sessionId === 'string' && envelope.update ? envelope.sessionId : undefined;
  const item = parent ? envelope.update : envelope;
  if (parent && item.sessionUpdate === 'agent_message_chunk' && item.content?.type === 'text' && typeof item.content.text === 'string') {
    observeChild(state, session, report.target, parent, { event: 'output', output: item.content.text, sourceRef: report.sourceRef });
    return;
  }
  if (!['tool_call','tool_call_update'].includes(item.sessionUpdate) || typeof item.toolCallId !== 'string') return;
  const calls = state.childCalls ??= {};
  const key = JSON.stringify([report.target.vendorSessionId, report.target.vendorConnectionGeneration, parent ?? report.target.vendorSessionId, item.toolCallId]);
  if (item.title === 'invoke_subagent' || item.name === 'invoke_subagent') calls[key] = report.target;
  const target = calls[key];
  if (!target) return;
  const output = item.rawOutput;
  if (typeof output?.conversationId === 'string') observeChild(state, session, target, output.conversationId,
    { event: 'start', sourceRef: report.sourceRef }, parent ?? output.parentConversationId, item.toolCallId);
  if (item.status === 'completed' || item.status === 'failed') delete calls[key];
}

export function recordClaudeReports(state: SessionCheckpoint, reports: Parameters<typeof enqueue>[1], line: string,
  sequence: number, session?: HostSession) {
  const opening = state.runningOpening;
  if (reports.some(report => report.kind === 'driver.roundOpened' || report.kind === 'driver.roundOpenedV2'))
    state.resumableSession = state.vendorSessionId;
  if (opening && reports.some(report => 'target' in report && isDeepStrictEqual(report.target, opening.target))) {
    if (!reports.some(report => report.kind === 'driver.roundOpenedV2')) enqueueHarnessReport(state, { ...opening,
      ...(state.runningOpeningEvidence !== undefined && { resumeEvidence: state.runningOpeningEvidence }) });
    delete state.runningOpeningEvidence;
    delete state.runningOpening;
  }
  const opened = state.admission?.opened;
  if (!session && state.host && state.seat)
    session = { tree: state.tree, driverLaunchId: state.host.driverLaunchId, vendorInstanceId: state.seat.vendorInstanceId };
  session ??= opened?.kind === 'driver.roundOpenedV2' ? opened.session : opening?.session;
  const childSource = session && claudeChildUsage(state, session, line, sequence, Date.now());
  enqueue(state, childSource ? reports.filter(r => r.kind !== 'driver.usage' || r.reading.sourceId !== childSource) : reports);
  if (!session) return;
  for (const report of reports) {
    if (report.kind === 'driver.activity') claudeChild(state, session, report);
    else if (report.kind === 'driver.toolProgress' && report.reading.taskId)
      observeChild(state, session, report.target, report.reading.taskId, { event: 'output',
        sourceRef: JSON.stringify([state.tree.launchId, sequence, report.reading.taskId]), output: report.reading.body });
  }
}
