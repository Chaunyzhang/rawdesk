import type { ConversationSnapshot, OrganizationSnapshot, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameWorld } from '@rawdesk/contracts/devices';
import type { GraphResult, OriginalRecord, OriginalRelation, RoundActivityItem, RoundActivitySnapshot } from '@rawdesk/contracts/original';
import type { OccupancyStatus } from '@rawdesk/contracts/round';
import type { AssignmentView, DelegateResult } from '@rawdesk/contracts/work';

// Only project the result of a fresh, authorized read. Never reuse a previous
// caller's result or suppress a state change because the request was repeated.
const summary = { view: 'summary', expand: 'tools_call(fullResult=true)' };

function statusView(value: OccupancyStatus) {
  const { attempt } = value;
  if (!attempt?.binding?.round) return value;
  const { binding, tree: _tree, ...state } = attempt;
  const { role: _role, ...round } = binding.round;
  return { ...value, ...summary, attempt: { ...state, binding: { model: binding.model, round } } };
}

// A local roleId can be joined to self. Never abbreviate a peer address.
function address(role: RoleAddress, self: RoleAddress) {
  return sameWorld(role, self) ? { roleId: role.roleId } : role;
}

function assignmentView(value: AssignmentView, self: RoleAddress) {
  if (!value.assignment || !Array.isArray(value.deliveries) || value.remoteOriginal) return value;
  const { assignment, state, claim } = value;
  // Keep the original mailbox, delivery text, attachment references, todos,
  // reasons and versions. Only the reader needs the execution provenance.
  return { ...value, ...summary,
    assignment: { ...assignment, ...(assignment.offeredTo && { offeredTo: address(assignment.offeredTo, self) }),
      origin: { ...assignment.origin, role: address(assignment.origin.role, self) } },
    ...(state?.assignee && { state: { ...state, assignee: address(state.assignee, self) } }),
    ...(claim && { claim: { ...claim, claimant: { role: address(claim.claimant.role, self),
      occupancyGeneration: claim.claimant.occupancyGeneration } } }),
    deliveries: value.deliveries.map(entry => {
      if (entry.remoteSource) return entry;
      const { delivery, message } = entry;
      return { ...entry, delivery: { ...delivery,
        sender: { role: address(delivery.sender.role, self), occupancyGeneration: delivery.sender.occupancyGeneration },
        mail: { ...delivery.mail, role: address(delivery.mail.role, self) } },
        ...(message && { message: { messageId: message.messageId, conversationId: message.conversationId,
          body: message.body, attachments: message.attachments, recordId: message.recordId, commitSequence: message.commitSequence } }) };
    }),
  };
}

function conversationView(value: ConversationSnapshot) {
  if (!value.entries?.some(entry => entry.kind === 'message' || entry.kind === 'roundReply')) return value;
  // This is a history read, never the actual mailbox input. Keep original
  // messages and per-recipient delivery facts, including corrections.
  return { ...value, ...summary, entries: value.entries.map(entry => {
    if (entry.kind === 'roundReply') {
      const { round, ...reply } = entry.value;
      return { kind: entry.kind, position: entry.position, value: { ...reply, attemptId: round?.attemptId } };
    }
    if (entry.kind !== 'message') return entry;
    const { round, ...mail } = entry.value;
    return { kind: entry.kind, position: entry.position, mailState: entry.mailState, deliveries: entry.deliveries,
      value: { ...mail, ...(round && { attemptId: round.attemptId }) } };
  }) };
}

// A list is an index into originals, not another transcript of every tool
// result. Budget excerpts across the entire page, latest speech first.
function roundView(value: RoundActivitySnapshot) {
  if (value.sourceChunk || !value.rounds?.length) return value;
  let remaining = 2048;
  const excerpts = new Map<RoundActivityItem, string>();
  // Bound the reference list too. Large tool loops used to emit thousands
  // of IDs even after their bodies were omitted. Prefer recent speech/errors.
  const recent: RoundActivityItem[] = [];
  const priority = (item: RoundActivityItem) => item.activity.kind === 'speech' ? 2 : item.activity.isError ? 1 : 0;
  for (const round of value.rounds) {
    for (const item of round.items) {
      const before = recent.findIndex(other => priority(item) > priority(other) ||
        (priority(item) === priority(other) && item.commitSequence >= other.commitSequence));
      if (before >= 0) recent.splice(before, 0, item);
      else if (recent.length < 12) recent.push(item);
      if (recent.length > 12) recent.pop();
    }
  }
  const retained = new Set(recent);
  for (const item of recent) {
    if (item.activity.kind !== 'speech') break;
    if (!remaining) break;
    let excerpt = '';
    for (const char of item.body) {
      const bytes = Buffer.byteLength(char);
      if (bytes > remaining) break;
      excerpt += char;
      remaining -= bytes;
    }
    excerpts.set(item, excerpt);
    if (excerpt.length < item.body.length) break;
  }
  return { ...value, ...summary, original: 'params.sourceId', rounds: value.rounds.map(round => ({
    ...round,
    ...(round.items.some(item => !retained.has(item)) && { totalItems: round.items.length,
      omittedItems: round.items.reduce((n, item) => retained.has(item) ? n : n + 1, 0) }),
    ...(round.latestProgress && round.latestProgress.length > 4 && { totalProgress: round.latestProgress.length }),
    latestProgress: round.latestProgress?.slice(-4).map(({ body, ...progress }) => ({ ...progress, bodyBytes: Buffer.byteLength(body) })),
    items: round.items.filter(item => retained.has(item)).map(item => {
      const { sourceId, recordId, messageId, conversationId, commitSequence, body, activity } = item;
      return { sourceId, recordId, messageId, conversationId, commitSequence,
        activity: { kind: activity.kind, toolName: activity.toolName, toolCallId: activity.toolCallId, isError: activity.isError },
        bodyBytes: Buffer.byteLength(body), excerpt: excerpts.get(item) };
    }),
  })) };
}

// A roster is for addressing. Configuration bodies belong to their own role,
// and editing settings always requires a fresh, explicit full read.
function rosterView(value: OrganizationSnapshot) {
  if (!value.worlds?.some(world => world.structure?.objects.some(item => item.settings))) return value;
  return { ...value, ...summary, worlds: value.worlds.map(world => !world.structure ? world : ({
    ...world, structure: { ...world.structure, objects: world.structure.objects.map(item => {
      const { settings, ...row } = item;
      return settings ? { ...row, settingsOmitted: Object.keys(settings) } : row;
    }) },
  })) };
}

// Only the requested original has an excerpt. A neighboring ID can be opened
// independently. Charge escaped JSON bytes, including control characters.
export function graphView(value: GraphResult) {
  const root = value.items[0];
  if (value.status !== 'ok' || !root) return value;
  let excerpt = '', remaining = 4096;
  for (const char of root.body) {
    const cost = Buffer.byteLength(JSON.stringify(char)) - 2;
    if (cost > remaining) break;
    excerpt += char;
    remaining -= cost;
  }
  const { watermark, nextCursor } = value.position;
  const { recordId, kind } = root;
  const items: (Pick<OriginalRecord, 'recordId' | 'kind'> & { bodyBytes?: number; excerpt?: string })[] = [
    { recordId, kind, bodyBytes: Buffer.byteLength(root.body), excerpt },
  ];
  const edges: Omit<OriginalRelation, 'edgeId'>[] = [];
  const view = { ...summary, retrievalType: value.retrievalType, status: value.status, depth: 1, items, edges,
    neighborsComplete: value.position.complete && value.edges.length <= 12,
    position: { watermark, complete: value.position.complete && !value.edges.length && excerpt === root.body,
      ...(nextCursor && { nextCursor }) }, truncated: !value.position.complete || value.edges.length > 0 || excerpt !== root.body,
    next: nextCursor ? '保持查询条件，将 position.nextCursor 传入 params.cursor。读全文时去掉 cursor。'
      : '用相邻 recordId 另查原文。读完整关系图时去掉 cursor。' };
  const bytes = () => Buffer.byteLength(JSON.stringify(view));
  if (bytes() > 16000) {
    return { ...summary, retrievalType: 'graph', status: 'ok', truncated: true, position: { watermark, complete: false },
      items: [{ kind, bodyBytes: Buffer.byteLength(root.body), excerpt }], edges: [], next: '引用过长，去掉 cursor 后显式读取全文。' };
  }
  const seen = new Set([recordId]);
  for (const { fromRecordId, toRecordId, kind } of value.edges.slice(0, 12)) {
    if (fromRecordId !== recordId && toRecordId !== recordId) { view.neighborsComplete = false; break; }
    const id = fromRecordId === recordId ? toRecordId : fromRecordId;
    const item = !seen.has(id) && value.items.find(record => record.recordId === id);
    if (!seen.has(id) && !item) continue;
    if (item) items.push({ recordId: id, kind: item.kind });
    edges.push({ fromRecordId, toRecordId, kind });
    if (bytes() > 16000) {
      if (item) items.pop();
      edges.pop();
      view.neighborsComplete = false;
      break;
    }
    seen.add(id);
  }
  return view;
}

/** Model-facing MCP text only. Raw commands, CLI, saved inputs and UI reads keep the public contract. */
export function contextView(command: WireCommandEnvelope, result: unknown, self: RoleAddress): unknown {
  if (!result || typeof result !== 'object' || 'error' in result) return result;
  if (command.method === 'memory.graph' && 'retrievalType' in result && result.retrievalType === 'graph' && !('view' in result))
    return graphView(result as GraphResult);
  if ('status' in result) {
    if (result.status !== 'applied' || !('result' in result) ||
        (command.method !== 'assignments.delegate' && command.method !== 'assignments.dispatch')) return result;
    const dispatch = result.result as DelegateResult | AssignmentView;
    if (dispatch?.reasonCode !== 'notConnected') return result;
    const target = 'worker' in dispatch ? dispatch.worker : dispatch.assignment?.offeredTo;
    if (!target?.roleId || !sameWorld(target, self)) return result;
    // A replay can carry the original readiness state. Check the current binding before acting.
    return { ...result, hint: `派单时岗位 ${JSON.stringify(target.roleId)} 没连 Agent。任务已排队，光等不会开工，勿重派。` +
      '用 agents_bindings 查绑定、agents_list 查可用 Agent（均传 params.view="agents"）。仍未连接可用 occupancy_select_agent 绑定该岗。' +
      '无权连接时用 conversation_send 告知发起岗位需连接哪一岗，老板发起则在本轮回复说明。' };
  }
  switch (command.method) {
    case 'organization.read': return rosterView(result as OrganizationSnapshot);
    case 'occupancy.status': return statusView(result as OccupancyStatus);
    case 'assignments.read': return assignmentView(result as AssignmentView, self);
    case 'conversation.read': return conversationView(result as ConversationSnapshot);
    case 'conversation.readRounds': return command.params.sourceId === undefined ? roundView(result as RoundActivitySnapshot) : result;
    default: return result;
  }
}
