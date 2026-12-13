import type { ConversationSnapshot, OrganizationSnapshot, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { RoundActivityItem, RoundActivitySnapshot } from '@rawdesk/contracts/original';
import type { OccupancyStatus } from '@rawdesk/contracts/round';
import type { AssignmentView } from '@rawdesk/contracts/work';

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
  return role.deviceId === self.deviceId && role.instanceId === self.instanceId && role.worldId === self.worldId
    ? { roleId: role.roleId } : role;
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

/** Model-facing MCP text only. Raw commands, CLI, saved inputs and UI reads keep the public contract. */
export function contextView(command: WireCommandEnvelope, result: unknown, self: RoleAddress): unknown {
  if (!result || typeof result !== 'object' || 'error' in result || 'status' in result) return result;
  switch (command.method) {
    case 'organization.read': return rosterView(result as OrganizationSnapshot);
    case 'occupancy.status': return statusView(result as OccupancyStatus);
    case 'assignments.read': return assignmentView(result as AssignmentView, self);
    case 'conversation.read': return conversationView(result as ConversationSnapshot);
    case 'conversation.readRounds': return command.params.sourceId === undefined ? roundView(result as RoundActivitySnapshot) : result;
    default: return result;
  }
}
