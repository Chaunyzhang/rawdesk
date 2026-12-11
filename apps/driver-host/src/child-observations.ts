import { isDeepStrictEqual } from 'node:util';
import { advanceResultBaseline, childRequestKey, claudeRequests, dropApprovedPreToolUse, dropAttemptOwnerAnswers,
  dropChildRequest, dropOwnerAnswer, enqueue, hasApprovedPreToolUse, saveApprovalOptions, type ClaudeChildRequest, type HeldVendorTurn,
  type ModelUsageDifferences } from './checkpoint.js';
import type { ApprovalOption, HostSession, SubagentRef, SubagentReport, VendorRoundRef } from '@rawdesk/contracts/driver';
import { CodexMeter, type Evidence, type MeterCheckpoint } from '@rawdesk/driver-codex/events';
import { claudeApprovalPresentation, parameterDigest, resultUsageSnapshot, tokens } from '@rawdesk/driver-claude/events';
import { claudePreToolTimeoutMs, type PreToolRound } from '@rawdesk/driver-claude/pre-tool';
import type { SessionCheckpoint } from './checkpoint.js';
import { enqueueHarnessReport } from './checkpoint.js';
import { childDenialActivity, denialText, selfTurnRecorded, type DenyCode } from './subagent-text.js';

type ChildFact = Omit<SubagentReport, 'header' | 'kind' | 'session' | 'target' | 'child'>;
type NativeChild = { target: VendorRoundRef; child: SubagentRef; start: string; permit?: NonNullable<SessionCheckpoint['admission']>['permit'];
  ended?: boolean; terminal?: 'completed' | 'failed' | 'stopped'; callId?: string; meter?: MeterCheckpoint };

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
  if (fact.event === 'terminal') {
    entry.ended = true;
    if (fact.terminal === 'completed' || fact.terminal === 'failed' || fact.terminal === 'stopped') entry.terminal = fact.terminal;
  }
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
  if (reports.some(report => report.kind === 'driver.roundOpenedV2'))
    state.resumableSession = state.vendorSessionId;
  if (opening && reports.some(report => 'target' in report && isDeepStrictEqual(report.target, opening.target))) {
    if (!reports.some(report => report.kind === 'driver.roundOpenedV2')) enqueueHarnessReport(state, opening);
    delete state.runningOpening;
  }
  const opened = state.admission?.opened;
  if (!session && state.host && state.seat)
    session = { tree: state.tree, driverLaunchId: state.host.driverLaunchId, vendorInstanceId: state.seat.vendorInstanceId };
  session ??= opened?.kind === 'driver.roundOpenedV2' ? opened.session : opening?.session;
  const childSource = session && claudeChildUsage(state, session, line, sequence, Date.now());
  enqueue(state, childSource ? reports.filter(r => r.kind !== 'driver.usage' || r.reading.sourceId !== childSource) : reports);
  if (session) for (const report of reports) {
    if (report.kind === 'driver.activity') claudeChild(state, session, report);
    else if (report.kind === 'driver.toolProgress' && report.reading.taskId)
      observeChild(state, session, report.target, report.reading.taskId, { event: 'output',
        sourceRef: JSON.stringify([state.tree.launchId, sequence, report.reading.taskId]), output: report.reading.body });
  }
  closeClaudeRequests(state, reports);
}

// The report session of this connection: the host that is recording the vendor's output now.
export function reportSession(state: SessionCheckpoint, session?: HostSession): HostSession | undefined {
  if (session) return session;
  if (state.host && state.seat)
    return { tree: state.tree, driverLaunchId: state.host.driverLaunchId, vendorInstanceId: state.seat.vendorInstanceId };
  const opened = state.admission?.opened;
  return opened?.kind === 'driver.roundOpenedV2' ? opened.session : state.runningOpening?.session;
}

type Native = NativeChild;
const childKey = (state: SessionCheckpoint, taskId: string) =>
  JSON.stringify([state.vendorSessionId, state.vendorConnectionGeneration, taskId]);
function liveChild(state: SessionCheckpoint, taskId: string | undefined) {
  const entry = taskId ? state.children?.[childKey(state, taskId)] : undefined;
  return entry && !entry.ended && entry.target.vendorSessionId === state.vendorSessionId ? entry : undefined;
}

function findChild(state: SessionCheckpoint, toolCallId: string, agentId?: string) {
  const owners = state.activityOwners;
  const spawn = owners?.calls['/' + toolCallId]?.parent;
  let child: Native | undefined;
  if (spawn) {
    const matches = Object.values(state.children ?? {}).filter(entry => entry.callId === spawn &&
      entry.target.vendorSessionId === state.vendorSessionId && entry.target.vendorConnectionGeneration === state.vendorConnectionGeneration);
    child = matches.length === 1 ? matches[0] : (owners?.calls['/' + spawn]?.task ? state.children?.[childKey(state, owners.calls['/' + spawn]!.task!)] : undefined);
  }
  if (!child && agentId) {
    const byId = state.children?.[childKey(state, agentId)];
    if (byId && byId.target.vendorSessionId === state.vendorSessionId) child = byId;
  }
  return child;
}

function endedChild(state: SessionCheckpoint, toolCallId: string, agentId?: string): DenyCode | undefined {
  let cursor = findChild(state, toolCallId, agentId);
  if (!cursor) return;
  for (let depth = 0; cursor && depth <= 32; depth++) {
    if (cursor.ended) return cursor.terminal === 'stopped' ? 'childStopped' : 'parentEnded';
    if (cursor.child.parentTaskId === undefined) return;
    cursor = state.children?.[childKey(state, cursor.child.parentTaskId)];
  }
  return 'parentEnded';
}

// Find the live subagent that made this call: by the Agent call that spawned it,
// by the task its async launch returned, or by the hook's agent_id. Nested children
// resolve to the outermost one, which must itself still run. Once the parent round ended,
// any still-running subagent in state.children is relayed without requiring owners.background.
export function backgroundChild(state: SessionCheckpoint, toolCallId: string, agentId?: string): { child: Native; top: Native } | undefined {
  const owners = state.activityOwners;
  const spawn = owners?.calls['/' + toolCallId]?.parent;
  let child: Native | undefined;
  if (spawn) {
    const matches = Object.values(state.children ?? {}).filter(entry => !entry.ended && entry.callId === spawn &&
      entry.target.vendorSessionId === state.vendorSessionId && entry.target.vendorConnectionGeneration === state.vendorConnectionGeneration);
    child = matches.length === 1 ? matches[0] : liveChild(state, owners?.calls['/' + spawn]?.task);
  }
  child ??= liveChild(state, agentId);
  if (!child) return;
  let top = child;
  for (let depth = 0; top.child.parentTaskId !== undefined; depth++) {
    const up = liveChild(state, top.child.parentTaskId);
    if (!up || depth > 32) return;
    top = up;
  }
  return !state.active || owners?.background?.['/' + top.child.taskId] ? { child, top } : undefined;
}

function claudeVendorReply(state: SessionCheckpoint, entry: ClaudeChildRequest, outcome: 'acknowledged' | 'rejected' | 'cancelled' | 'timedOut' | 'disconnected') {
  enqueue(state, [{ kind: 'driver.vendorReply', target: entry.target, vendorRequestId: entry.vendorRequestId, outcome,
    sourceRef: entry.target.vendorSessionId + '/' + entry.vendorRequestId + '/' + outcome }]);
}

// The parent round's record of a call the host refused, for the owner to read.
export function denialActivity(state: SessionCheckpoint, entry: ClaudeChildRequest, code: DenyCode) {
  enqueue(state, [{ kind: 'driver.activity', target: entry.target, sourceRef: entry.target.vendorSessionId + '/' + entry.vendorRequestId + '/denied',
    activity: { kind: 'approval', toolCallId: entry.toolCallId, toolName: entry.toolName },
    // The round's own refused callbacks keep the existing approval-activity body: the request and the reason.
    body: entry.child ? childDenialActivity(entry.child.taskId, entry.toolName, code) :
      JSON.stringify({ vendorRequestId: entry.vendorRequestId, reason: denialText(code) }) }]);
}

type ControlFrame = { type: string; request_id?: string; request?: Record<string, any> };

// Call in the raw-frame checkpoint, before the SDK sees the bytes. Returns true when
// the callback is not the open round's own: a background subagent's call, or a call
// with no open round. The SDK's later callback then reads this entry.
export function claudeControlRequest(state: SessionCheckpoint, msg: ControlFrame, observedAtMs: number, session?: HostSession,
  asksOwner = false): boolean {
  const id = msg.request_id;
  if (msg.type === 'control_cancel_request') {
    const found = claudeRequests(state).filter(([, entry]) => entry.vendorRequestId === id);
    for (const [key, entry] of found) {
      dropChildRequest(state, key);
      dropOwnerAnswer(state, key);
      if (entry.state === 'waiting' && (entry.kind === 'claudePreToolUse' || entry.ownerAsk)) claudeVendorReply(state, entry, 'cancelled');
    }
    return found.length > 0;
  }
  const req = msg.request;
  if (msg.type !== 'control_request' || typeof id !== 'string' || !id || !req) return false;
  const pre = req.subtype === 'hook_callback' && req.input?.hook_event_name === 'PreToolUse';
  if (!pre && req.subtype !== 'can_use_tool') return false;
  const source = pre ? req.input : req;
  const toolCallId = source.tool_use_id, tool = source.tool_name, input = pre ? source.tool_input : source.input;
  if (typeof toolCallId !== 'string' || !toolCallId || typeof tool !== 'string' || !tool || !input || typeof input !== 'object' ||
      Array.isArray(input) || (pre && (source.session_id !== state.vendorSessionId || typeof source.cwd !== 'string'))) return false;
  const found = backgroundChild(state, toolCallId, typeof source.agent_id === 'string' ? source.agent_id : undefined);
  const deadChildReason = !found ? endedChild(state, toolCallId, typeof source.agent_id === 'string' ? source.agent_id : undefined) : undefined;
  const owners = state.activityOwners;
  const owner = owners?.calls['/' + toolCallId]?.target;
  // While another round is open, only a call recorded on an earlier round or an ended child is refused here;
  // the open round's own calls stay with it (unless it's a backgrounded subagent).
  if (!found && !deadChildReason && state.active && (!owner || isDeepStrictEqual(owner, state.active.live.target))) return false;
  const target = found?.child.target ?? owner ?? state.selfWake?.parent?.target;
  if (!target) return false;
  const key = childRequestKey(target, id);
  if (state.childPermissions?.[key]) return true;
  const digest = parameterDigest(tool, input);
  const entry: ClaudeChildRequest = { kind: pre ? 'claudePreToolUse' : 'claudeCanUseTool', state: 'waiting', target,
    vendorRequestId: id, toolCallId, toolName: tool, parameterDigest: digest,
    ...(found && { child: found.child.child, topChild: found.top.child.taskId, ...(found.child.permit && { permit: found.child.permit }) }) };
  const deny = (code: DenyCode) => {
    entry.state = 'denied';
    entry.reason = code;
    (state.childPermissions ??= {})[key] = entry;
    denialActivity(state, entry, code);
    return true;
  };
  if (deadChildReason) return deny(deadChildReason);
  const declined = state.selfWake?.turn?.declined;
  const blockedDecline = declined === 'treeChanged' || declined === 'roleChanged' || declined === 'handoff';
  if (!found && blockedDecline) return deny(declined === 'handoff' ? 'vendorTurnNotAdopted' : 'roleChanged');
  if (!found && state.active) return deny('parentEnded');
  const reportFrom = reportSession(state, session);
  const pairChild = (options?: ApprovalOption[], extra?: { ownerAsk?: true; brakeChecked?: true }) => {
    if (found && reportFrom) enqueueHarnessReport(state, { kind: 'driver.subagent', session: reportFrom, target: found.child.target,
      child: found.child.child, event: 'approvalPending', requestId: id, sourceRef: target.vendorSessionId + '/' + id + '/child' });
    enqueue(state, [{ kind: 'driver.approvalPending', target, vendorRequestId: id, toolCallId, parameterDigest: digest,
      toolName: tool, input, sourceRef: target.vendorSessionId + '/' + id,
      ...(extra?.ownerAsk && { ownerAsk: true }), ...(extra?.brakeChecked && { brakeChecked: true }),
      ...(!pre && claudeApprovalPresentation(req as Parameters<typeof claudeApprovalPresentation>[0])) }]);
    if (!pre && options?.length) saveApprovalOptions(state, key, options);
  };
  if (!pre) {
    // An allowed direct git/gh call asks again with the wrapper's rewritten input.
    const prior = claudeRequests(state).find(([, p]) => p.kind === 'claudePreToolUse' && p.state === 'admitted' &&
      p.toolCallId === toolCallId && (p.parameterDigest === digest || p.updatedDigest === digest) &&
      isDeepStrictEqual(p.target, target))?.[1];
    const alreadyOwnerApproved = !!prior?.ownerApproved || hasApprovedPreToolUse(state, target.round.attemptId, toolCallId, digest);
    if (alreadyOwnerApproved) {
      (state.childPermissions ??= {})[key] = entry;
      return true;
    }
    if (found && prior) {
      const child = prior.child ?? found.child.child;
      const permit = found.child.permit ?? prior.permit;
      entry.child = child;
      entry.topChild = found.top.child.taskId;
      if (permit) entry.permit = permit;
    }
    if (asksOwner) {
      entry.ownerAsk = true;
      (state.childPermissions ??= {})[key] = entry;
      const presentation = claudeApprovalPresentation(req as Parameters<typeof claudeApprovalPresentation>[0]);
      pairChild(presentation.options, { ownerAsk: true, ...(prior && { brakeChecked: true }) });
      return true;
    }
    if (prior) {
      (state.childPermissions ??= {})[key] = entry;
      return true;
    }
    return deny('parentEnded');
  }
  Object.assign(entry, { cwd: source.cwd, deadlineMs: observedAtMs + claudePreToolTimeoutMs });
  (state.childPermissions ??= {})[key] = entry;
  pairChild();
  return true;
}

// Before its round's terminal: a PreToolUse or ownerAsk can_use_tool the round registered as its own,
// from a subagent that has since gone to the background, becomes that subagent's request. The engine pairs it
// with the child before the terminal arrives, so the terminal leaves its card open; the waiting callback reads
// the child entry from then on.
export function moveBackgroundRequests(state: SessionCheckpoint, session?: HostSession, asksOwner = false) {
  const round = state.active as PreToolRound | undefined;
  const from = reportSession(state, session);
  if (!round || !from) return;
  const { live } = round;
  for (const hook of [...(round.preToolUse ?? [])]) {
    const request = live.pendingRequests.find(item => item.vendorRequestId === hook.vendorRequestId);
    const { toolCallId, parameterDigest } = request ?? {};
    if (!request || !toolCallId || !parameterDigest) continue;
    const found = backgroundChild(state, toolCallId);
    const call = state.activityOwners?.calls['/' + toolCallId];
    if (!found || !call || !isDeepStrictEqual(found.child.target, live.target)) continue;
    const key = childRequestKey(live.target, hook.vendorRequestId);
    if (state.childPermissions?.[key]) continue;
    (state.childPermissions ??= {})[key] = { kind: 'claudePreToolUse', state: 'waiting', target: live.target,
      vendorRequestId: hook.vendorRequestId, toolCallId, toolName: call.name, parameterDigest,
      child: found.child.child, topChild: found.top.child.taskId, ...(found.child.permit && { permit: found.child.permit }),
      cwd: hook.cwd, deadlineMs: hook.deadlineMs };
    live.pendingRequests = live.pendingRequests.filter(item => item !== request);
    round.preToolUse = round.preToolUse!.filter(item => item !== hook);
    enqueueHarnessReport(state, { kind: 'driver.subagent', session: from, target: live.target, child: found.child.child,
      event: 'approvalPending', requestId: hook.vendorRequestId, sourceRef: live.target.vendorSessionId + '/' + hook.vendorRequestId + '/child' });
  }
  if (!asksOwner) return;
  const hookIds = new Set((round.preToolUse ?? []).map(hook => hook.vendorRequestId));
  for (const request of [...live.pendingRequests]) {
    if (hookIds.has(request.vendorRequestId)) continue;
    const { toolCallId, parameterDigest } = request;
    if (!toolCallId || !parameterDigest) continue;
    if (hasApprovedPreToolUse(state, live.target.round.attemptId, toolCallId, parameterDigest)) continue;
    const found = backgroundChild(state, toolCallId);
    const call = state.activityOwners?.calls['/' + toolCallId];
    if (!found || !call || !isDeepStrictEqual(found.child.target, live.target)) continue;
    const key = childRequestKey(live.target, request.vendorRequestId);
    if (state.childPermissions?.[key]) continue;
    (state.childPermissions ??= {})[key] = { kind: 'claudeCanUseTool', state: 'waiting', target: live.target,
      vendorRequestId: request.vendorRequestId, toolCallId, toolName: call.name, parameterDigest, ownerAsk: true,
      child: found.child.child, topChild: found.top.child.taskId, ...(found.child.permit && { permit: found.child.permit }) };
    live.pendingRequests = live.pendingRequests.filter(item => item !== request);
    enqueueHarnessReport(state, { kind: 'driver.subagent', session: from, target: live.target, child: found.child.child,
      event: 'approvalPending', requestId: request.vendorRequestId, sourceRef: live.target.vendorSessionId + '/' + request.vendorRequestId + '/child' });
  }
}

// The PreToolUse answer left the host. allow and unlisted keep the entry for can_use_tool.
export function answerClaudeHook(state: SessionCheckpoint, vendorRequestId: string, outcome: 'allow' | 'deny',
  updatedDigest?: string, ownerApproved = false) {
  const found = claudeRequests(state).find(([, entry]) => entry.vendorRequestId === vendorRequestId && entry.kind === 'claudePreToolUse');
  if (!found || found[1].state !== 'waiting') return;
  const [key, entry] = found;
  if (outcome === 'allow') {
    entry.state = 'admitted';
    if (updatedDigest && updatedDigest !== entry.parameterDigest) entry.updatedDigest = updatedDigest;
    if (ownerApproved) entry.ownerApproved = true;
  } else dropChildRequest(state, key);
  claudeVendorReply(state, entry, outcome === 'allow' ? 'acknowledged' : 'rejected');
}

// The SDK wrote an answer to this callback. A PreToolUse still waiting was refused by a fallback.
export function answeredClaudeRequest(state: SessionCheckpoint, vendorRequestId: string, ok = true) {
  for (const [key, entry] of claudeRequests(state)) {
    if (entry.vendorRequestId !== vendorRequestId) continue;
    if (entry.kind === 'claudeCanUseTool') {
      const saved = state.ownerAnswers?.[key];
      delete state.childPermissions![key];
      dropOwnerAnswer(state, key);
      if (entry.ownerAsk) claudeVendorReply(state, entry, !ok ? 'disconnected' : saved?.decision === 'allow' ? 'acknowledged' : 'rejected');
      if (!ok) continue;
      for (const [other, prior] of claudeRequests(state)) {
        if (prior.kind === 'claudePreToolUse' && prior.state === 'admitted' && prior.toolCallId === entry.toolCallId &&
            isDeepStrictEqual(prior.target, entry.target)) delete state.childPermissions![other];
      }
    } else if (entry.state === 'waiting') {
      delete state.childPermissions![key];
      claudeVendorReply(state, entry, ok ? 'rejected' : 'disconnected');
    } else if (entry.state === 'denied') delete state.childPermissions![key];
  }
  if (state.childPermissions && !Object.keys(state.childPermissions).length) delete state.childPermissions;
}

// Withdraw every Claude callback on this connection, for a closed vendor or a lost execution link.
export function withdrawClaudeRequests(state: SessionCheckpoint, outcome: 'disconnected' | 'cancelled', only?: (entry: ClaudeChildRequest) => boolean) {
  for (const [key, entry] of claudeRequests(state)) {
    if (only && !only(entry)) continue;
    delete state.childPermissions![key];
    dropOwnerAnswer(state, key);
    if (entry.state === 'waiting' && (entry.kind === 'claudePreToolUse' || entry.ownerAsk)) claudeVendorReply(state, entry, outcome);
  }
  if (state.childPermissions && !Object.keys(state.childPermissions).length) delete state.childPermissions;
}

// A tool result without a second callback, or the subagent's own end, closes its admitted calls.
function closeClaudeRequests(state: SessionCheckpoint, reports: Parameters<typeof enqueue>[1]) {
  for (const report of reports) {
    if (report.kind === 'driver.vendorReply') {
      dropOwnerAnswer(state, childRequestKey(report.target, report.vendorRequestId));
    } else if (report.kind === 'driver.toolResult') {
      dropApprovedPreToolUse(state, item => item.attemptId === report.target.round.attemptId && item.toolCallId === report.toolCallId);
      if (state.childPermissions) withdrawClaudeRequests(state, 'cancelled', entry => entry.state === 'admitted' &&
        entry.toolCallId === report.toolCallId && isDeepStrictEqual(entry.target.round, report.target.round));
    } else if (report.kind === 'driver.terminal') {
      dropApprovedPreToolUse(state, item => item.attemptId === report.target.round.attemptId);
      dropAttemptOwnerAnswers(state, report.target.round.attemptId, key => !!state.childPermissions?.[key]);
    }
  }
  if (!state.childPermissions) return;
  const ended = Object.values(state.children ?? {}).filter(child => child.ended).map(child => child.child.taskId);
  if (ended.length) withdrawClaudeRequests(state, 'cancelled', entry => !!entry.child &&
    (ended.includes(entry.child.taskId) || (!!entry.topChild && ended.includes(entry.topChild))) &&
    !backgroundAlive(state, entry));
}

function backgroundAlive(state: SessionCheckpoint, entry: ClaudeChildRequest) {
  return !!liveChild(state, entry.child?.taskId) && (!entry.topChild || !!liveChild(state, entry.topChild));
}

// After the line's translation. A turn the CLI started with no open round: tell the
// owner once on the ended round, and charge its result to that round's consumption.
export function claudeSelfWake(state: SessionCheckpoint, line: string, turnBefore: string | undefined, sequence: number,
  observedAtMs: number, differences: ModelUsageDifferences, session?: HostSession, declined?: { turnId: string; notice: string }) {
  if (state.active) return;
  const wake = state.selfWake;
  const parent = wake?.parent;
  if (wake?.turn && !wake.turn.joined && wake.turn.id !== turnBefore && parent) {
    // A turn the engine declined says why; one never offered to the engine says it was not adopted.
    enqueue(state, [{ kind: 'driver.activity', target: parent.target, sourceRef: wake.turn.id + '/selfWake',
      activity: { kind: 'vendorEvent' }, body: declined?.turnId === wake.turn.id ? declined.notice : selfTurnRecorded }]);
  }
  const msg = JSON.parse(line);
  if (msg.type !== 'result' || msg.session_id !== state.vendorSessionId || !msg.uuid || msg.user_message_uuid || msg.user_message_uuids?.length) return;
  const reference = parent?.target ?? { round: { attemptId: '' }, vendorSessionId: state.vendorSessionId,
    vendorConnectionGeneration: state.vendorConnectionGeneration } as VendorRoundRef;
  const sourceRef = state.vendorSessionId + '/' + msg.uuid;
  const snapshot = resultUsageSnapshot(msg, reference, { kind: 'reported', observedAtMs, sourceRef }, sequence);
  const from = reportSession(state, session);
  if (!parent || !from || !snapshot) { advanceResultBaseline(state, snapshot); return; }
  for (const reading of reconcileSelfWake(state, parent.consumptionId, snapshot, differences)) {
    const sourceId = JSON.stringify(['selfWake', state.vendorSessionId, msg.uuid, reading.model]);
    enqueueHarnessReport(state, { kind: 'driver.meterReading', session: from, target: parent.target, usage: {
      reading: { ...reading, sourceId }, rawSourceId: sourceRef, meterSequence: sequence, parentInclusion: 'independent' } });
  }
}

function reconcileSelfWake(state: SessionCheckpoint, consumptionId: string, snapshot: NonNullable<ReturnType<typeof resultUsageSnapshot>>,
  differences: ModelUsageDifferences) {
  const previous = state.previousResultUsage;
  advanceResultBaseline(state, snapshot);
  if (!previous || (previous.resultIndex !== undefined && snapshot.resultIndex !== undefined &&
      snapshot.resultIndex !== previous.resultIndex + 1)) return [];
  const { basis, sourceSequence, ...current } = snapshot;
  return differences(consumptionId, previous, { ...current, basis, sourceSequence, previousSourceId: previous.sourceId }) ?? [];
}

// Hold one line of a turn waiting for the engine's decision. Its tool callbacks wait with it.
// A streaming increment is a draft: the complete message that follows it carries the same text, so it is not kept.
export function holdVendorLine(held: HeldVendorTurn, line: string, sequence: number, observedAtMs: number) {
  const msg = JSON.parse(line);
  if (msg?.type === 'stream_event') return;
  held.lines.push({ line, sequence, observedAtMs });
  const req = msg?.type === 'control_request' ? msg.request : undefined;
  const call = req?.subtype === 'can_use_tool' ? req.tool_use_id :
    req?.subtype === 'hook_callback' && req.input?.hook_event_name === 'PreToolUse' ? req.input.tool_use_id : undefined;
  if (typeof call === 'string' && call && !held.calls.includes(call)) held.calls.push(call);
}

// The supervisor's check before a background subagent's or self-wake turn's approved tool runs.
// While the hook is open the waiting entry must exist; once answered, the subagent's or non-blocked self-wake call must still be live.
export function childToolLive(state: SessionCheckpoint, request: { kind: string; target?: VendorRoundRef; vendorRequestId?: string; toolCallId?: string },
  pending: boolean) {
  if (request.kind !== 'vendor' || !request.target || !request.toolCallId) return false;
  const declined = state.selfWake?.turn?.declined;
  const blockedSelfWake = declined === 'treeChanged' || declined === 'roleChanged' || declined === 'handoff';
  const selfWakeLive = !state.active && !blockedSelfWake && !endedChild(state, request.toolCallId);
  const entries = claudeRequests(state).filter(([, entry]) => entry.kind === 'claudePreToolUse' &&
    entry.vendorRequestId === request.vendorRequestId && entry.toolCallId === request.toolCallId && isDeepStrictEqual(entry.target, request.target));
  if (pending) {
    if (entries.length !== 1 || entries[0]![1].state !== 'waiting') return false;
    return entries[0]![1].child ? true : selfWakeLive;
  }
  const call = state.activityOwners?.calls['/' + request.toolCallId];
  const found = call && isDeepStrictEqual(call.target, request.target) ? backgroundChild(state, request.toolCallId) : undefined;
  if (found) return isDeepStrictEqual(found.child.target, request.target);
  if (entries.length === 1 && !entries[0]![1].child && entries[0]![1].state === 'admitted') return selfWakeLive;
  return !!call && isDeepStrictEqual(call.target, request.target) && !call.parent &&
    isDeepStrictEqual(state.selfWake?.parent?.target, request.target) && selfWakeLive;
}
