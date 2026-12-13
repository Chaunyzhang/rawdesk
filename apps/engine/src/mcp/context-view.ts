import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { ConversationSnapshot, OrganizationSnapshot, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameWorld } from '@rawdesk/contracts/devices';
import type { GraphResult, OriginalRecord, OriginalRelation, RoundActivityItem, RoundActivitySnapshot } from '@rawdesk/contracts/original';
import type { OccupancyStatus } from '@rawdesk/contracts/round';
import type { AssignmentView, DelegateResult, PeerArtifactChunk } from '@rawdesk/contracts/work';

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

// The original remains available via fullResult. Trim only the model-facing
// summary, keeping the latest delivery and its own acceptance together.
function assignmentView(value: AssignmentView, self: RoleAddress) {
  if (!value.assignment || !Array.isArray(value.deliveries) || value.remoteOriginal) return value;
  const { assignment, state, claim, lastDelivery: last, deliveries, todos, attachments, recordId: _record, ...rest } = value;
  const local = (role: RoleAddress) => sameWorld(role, self) && role.roleId === self.roleId;
  const proof = value.dependencyReview;
  const hint = proof?.status === 'changed' ? '关联交付已变更，原凭据不可用于本次验收。请经办岗复核后重新交付。'
    : proof?.status === 'pending' ? '指定子单仍待验收，收到交付后按子单最新版本核对，勿重派。'
    : last?.review === 'pending' && local(assignment.origin.role)
    ? '核对通过后用 assignments_put_todo，顶层 expectedVersion=0，params 传 assignmentId、todoId（accept: 加 lastDelivery.deliveryId）、title、status="accepted" 和非空 acceptance。'
    : last?.review === 'returned' && state?.assignee && local(state.assignee)
      ? `返工交货如传版本，顶层 expectedVersion=${value.version}，params.stateVersion=${state.version}。`
    : !last && !claim && (!state || state.status === 'offered') && assignment.offeredTo && local(assignment.offeredTo)
      ? '未领取。领单用 assignments_claim，expectedVersion 取本单 version。' : undefined;
  // The authoritative pointer wins over storage or lexical order. Do not
  // duplicate a large delivery history just to check one version.
  function recent<T>(items: T[], limit: number, pinned?: T) {
    if (items.length <= limit) return items;
    const tail = items.slice(-limit);
    if (pinned && !tail.includes(pinned)) tail[0] = pinned;
    return tail;
  }
  const selected = recent(deliveries, 3, last && deliveries.find(d => d.delivery.deliveryId === last.deliveryId));
  const tasks = todos && recent(todos, 6, last && todos.find(t => t.todoId === 'accept:' + last.deliveryId));
  let clipped = selected.length !== deliveries.length || tasks?.length !== todos?.length;
  function preview(body: string) {
    if (body.length <= 1024) return body;
    clipped = true;
    return body.slice(0, 1024).replace(/[\uD800-\uDBFF]$/, '') + '…';
  }
  const entries = selected.map(entry => {
    if (entry.remoteSource) return entry;
    const { delivery, message, artifacts } = entry;
    const { sender, initiator, deliveryId, stateVersion, claimVersion, reported, mail } = delivery;
    // The return mailbox is fixed by the original. Preserve a proxy actor
    // but avoid repeating the sender and origin addresses in every item.
    const proxy = initiator && (initiator.kind !== 'role' || initiator.subjectId !== sender.role.roleId ||
      !sameWorld(initiator, sender.role));
    return { delivery: { deliveryId, stateVersion, claimVersion, reported,
      sender: { role: address(sender.role, self), occupancyGeneration: sender.occupancyGeneration },
      ...(proxy && { initiator }), ...(!message && { mail }) },
      ...(artifacts?.length && { artifacts }),
      ...(message && { message: { messageId: message.messageId, body: preview(message.body),
        attachments: message.attachments, commitSequence: message.commitSequence } }) };
  });
  const compactTasks = tasks?.map(({ source, artifacts, acceptance, assignmentId: _id, ...todo }) => ({
    ...todo, ...(source && { source: { role: address(source.role, self), messageId: source.messageId } }),
    ...(acceptance !== undefined && { acceptance: preview(acceptance) }),
    ...(artifacts && { artifactCount: artifacts.length }),
  }));
  // Limit the whole response as well: a single graph, attachment list or
  // worktree can be larger than the delivery history. Keep identifiers intact.
  const { dispatchCommandId: _command, worldId: _world, ...details } = assignment;
  const core = { ...summary, version: value.version, ...(hint && { hint }),
    assignment: { ...details, ...(assignment.offeredTo && { offeredTo: address(assignment.offeredTo, self) }),
      origin: { ...assignment.origin, role: address(assignment.origin.role, self) } },
    ...(state && { state: { status: state.status, version: state.version, ...(state.assignee && { assignee: address(state.assignee, self) }) } }),
    ...(claim && { claim: { claimVersion: claim.claimVersion, claimant: { role: address(claim.claimant.role, self),
      occupancyGeneration: claim.claimant.occupancyGeneration } } }),
  };
  const totals = { deliveries: deliveries.length, todos: todos?.length ?? 0, attachments: attachments?.length ?? 0 };
  const view = { ...rest, ...core, deliveries: entries, ...(last && { lastDelivery: last }),
    ...(attachments && { attachments }), ...(compactTasks && { todos: compactTasks }),
    ...(clipped && { truncated: true, totals }) };
  if (Buffer.byteLength(JSON.stringify(view)) <= 16000) return view;
  const { attachmentIndexes, sourceReviews, ...latest } = last ?? {};
  return { ...core, truncated: true, totals,
    ...(proof && { dependencyReview: { required: proof.required, accepted: proof.accepted, status: proof.status } }), ...(last && { lastDelivery: { ...latest, readableAttachmentCount: attachmentIndexes?.length,
    ...(sourceReviews && { sourceReviewCount: sourceReviews.length }) } }),
    lastRework: value.lastRework, reasonCode: value.reasonCode, retryAtMs: value.retryAtMs,
    next: '附件、正文或历史较长，按需用 fullResult=true 核对原单。' };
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

// Verify the exact authorized response, never a retyped string or a second file read.
// "complete" means EOF. A suffix (even an empty suffix) is not the whole file.
export function artifactProof(result: unknown) {
  if (!result || typeof result !== 'object' || 'error' in result ||
      !('asset' in result) || !('bytesBase64' in result)) return;
  const { asset, offset, nextOffset, byteLength, complete, digest, bytesBase64 } = result as PeerArtifactChunk;
  const invalid = { status: 'failed', verification: { scope: 'invalid' }, hint: '附件字节或范围无效，无法核验。' };
  if (!asset?.version?.digest || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(nextOffset) ||
      !Number.isSafeInteger(byteLength) || nextOffset > byteLength || complete !== (nextOffset === byteLength) ||
      typeof bytesBase64 !== 'string' || bytesBase64.length > 4 * Math.ceil(65536 / 3)) return invalid;
  const bytes = Buffer.from(bytesBase64, 'base64');
  if (bytes.length > 65536 || bytes.length !== nextOffset - offset || bytes.toString('base64') !== bytesBase64) return invalid;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const matchesChunk = sha256 === digest;
  const whole = offset === 0 && complete;
  const verification = whole
    ? { scope: 'file', sha256, matchesChunk, matchesAsset: sha256 === asset.version.digest }
    : { scope: 'range', sha256, matchesChunk };
  const view = { verification };
  if (!matchesChunk || verification.matchesAsset === false)
    return { ...view, status: 'failed', hint: '附件摘要不一致，暂停验收。' };
  if (!whole) return { ...view, hint: '仅核验本段。整份复算可用 mode="path" 读取只读副本。' };
  // Preserve BOM and line endings. Do not turn binary files into text or flood context.
  if (bytes.length <= 4096 && isUtf8(bytes)) {
    const text = bytes.toString('utf8');
    if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) return { ...view, text };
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
    case 'artifacts.read': {
      const proof = artifactProof(result);
      if (!proof) return result;
      const { bytesBase64: _bytes, ...metadata } = result as PeerArtifactChunk;
      return { ...summary, ...metadata, ...proof };
    }
    case 'organization.read': return rosterView(result as OrganizationSnapshot);
    case 'occupancy.status': return statusView(result as OccupancyStatus);
    case 'assignments.read': return assignmentView(result as AssignmentView, self);
    case 'conversation.read': return conversationView(result as ConversationSnapshot);
    case 'conversation.readRounds': return command.params.sourceId === undefined ? roundView(result as RoundActivitySnapshot) : result;
    default: return result;
  }
}
