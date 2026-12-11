import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ActivityDetail, RoundActivity, ToolProgress, ToolResult, VendorRoundRef } from '@rawdesk/contracts/driver';

type Target = VendorRoundRef;
// parent: the Agent call whose subagent made this call. task: the background task an async Agent call launched.
type Call = { target: Target; name: string; file?: string; parent?: string; task?: string };
// background: agent tasks the CLI runs after their launching call returned.
export type ActivityOwners = { calls: Record<string, Call>; tasks: Record<string, Target>; listed?: Record<string, Target>;
  agentTasks?: Record<string, true>; background?: Record<string, true> };
type Report = Omit<RoundActivity, 'header'> | Omit<ToolResult, 'header'> | Omit<ToolProgress, 'header'>;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

// Prefix vendor keys because this object is serialized in the existing host checkpoint.
const key = (id: string) => '/' + id;
const agentTool = (name: string) => name === 'Agent' || name === 'Task';
function forgetAgentTask(owners: ActivityOwners, id: string) {
  if (owners.background?.[id]) {
    delete owners.background[id];
    if (!Object.keys(owners.background).length) delete owners.background;
  }
  if (!owners.agentTasks?.[id]) return;
  delete owners.agentTasks[id];
  if (!Object.keys(owners.agentTasks).length) delete owners.agentTasks;
}
const editTool = (name: string) => ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name);

export function activityOwner(msg: SDKMessage, owners?: ActivityOwners): Target | undefined {
  if (!owners) return;
  if ('task_id' in msg && msg.task_id && owners.tasks[key(msg.task_id)]) return owners.tasks[key(msg.task_id)];
  if ('parent_tool_use_id' in msg && msg.parent_tool_use_id) return owners.calls[key(msg.parent_tool_use_id)]?.target;
  if ('tool_use_id' in msg && msg.tool_use_id) return owners.calls[key(msg.tool_use_id)]?.target;
}

// thinking: the main loop's streamed thinking durations (events.ts), one taken per thinking block in order.
export function observeActivity(msg: SDKMessage, sequence: number, active?: Target, owners?: ActivityOwners,
  thinking?: { thinkingMs?: number[] }): Report[] {
  const target = activityOwner(msg, owners) ?? active;
  const reports: Report[] = [];
  const ref = msg.session_id + '/' + msg.uuid;
  const parent = 'parent_tool_use_id' in msg && msg.parent_tool_use_id ? { parentToolCallId: msg.parent_tool_use_id } : {};
  function add(owner: Target | undefined, suffix: string, detail: ActivityDetail, body: string) {
    if (owner) reports.push({ kind: 'driver.activity', target: owner, sourceRef: ref + suffix, activity: { ...parent, ...detail }, body });
  }
  if (msg.type === 'assistant') {
    for (const [i, block] of (msg.message.content ?? []).entries()) {
      const suffix = '/block/' + i;
      if (block.type === 'text') add(target, suffix, { kind: 'speech' }, block.text);
      else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        // Redacted thinking is encrypted: report that the model thought, with no text.
        const durationMs = thinking?.thinkingMs?.shift();
        add(target, suffix, { kind: 'thinking', ...(durationMs !== undefined && { durationMs }) },
          block.type === 'thinking' ? block.thinking : '');
      } else if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
        const { name, id, input } = block;
        if (owners && target) {
          const path = object(input).file_path ?? object(input).notebook_path;
          owners.calls[key(id)] = { target, name, ...(editTool(name) && typeof path === 'string' && { file: path }),
            ...(parent.parentToolCallId && { parent: parent.parentToolCallId }) };
        }
        add(target, suffix, { kind: name === 'Bash' || name === 'PowerShell' ? 'command' : agentTool(name) ? 'subagent' : 'toolCall',
          toolName: name, toolCallId: id }, JSON.stringify(input) ?? '厂商未提供');
      } else {
        const id = 'tool_use_id' in block ? block.tool_use_id : undefined;
        add(target, suffix, id ? { kind: 'toolResult', toolCallId: id } : { kind: 'vendorEvent' }, JSON.stringify(block));
      }
    }
  } else if (msg.type === 'user' && Array.isArray(msg.message?.content) && !('isReplay' in msg && msg.isReplay)) {
    for (const block of msg.message.content) {
      if (block.type !== 'tool_result') continue;
      const id = block.tool_use_id;
      const call = owners?.calls[key(id)];
      const owner = call?.target ?? target;
      if (!owner) continue;
      const raw = msg.tool_use_result;
      const data = object(raw);
      const path = data.filePath ?? data.notebookPath ?? call?.file;
      const changed = !block.is_error && data.staged !== true && typeof path === 'string' &&
        (editTool(call?.name ?? '') || Array.isArray(data.structuredPatch));
      const bg = data.backgroundTaskId ?? (data.status === 'async_launched' || data.status === 'remote_launched' ? data.agentId : undefined);
      if (typeof bg === 'string' && owners) {
        owners.tasks[key(bg)] = owner;
        if (call && agentTool(call.name)) {
          (owners.agentTasks ??= {})[key(bg)] = true;
          (owners.background ??= {})[key(bg)] = true;
          call.task = bg;
        }
      }
      reports.push({ kind: 'driver.toolResult', target: owner, sourceRef: ref, toolCallId: id,
        activity: { kind: 'toolResult', toolCallId: id, ...parent, ...(call && { toolName: call.name }),
          ...(raw !== undefined && { vendorResult: JSON.stringify(raw) }), ...(changed && { files: [path] }),
          ...(typeof bg === 'string' && { taskId: bg }), ...(block.is_error !== undefined && { isError: block.is_error }) },
        body: typeof block.content === 'string' ? block.content : JSON.stringify(block.content) ?? '厂商未提供' });
      if (owners && call && (!agentTool(call.name) || typeof bg !== 'string')) delete owners.calls[key(id)];
    }
  } else if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') {
    const listed: Record<string, Target> = {};
    for (const task of msg.tasks) {
      const id = key(task.task_id);
      const owner = owners?.tasks[id] ?? owners?.listed?.[id] ?? (task.parent_task_id ? owners?.tasks[key(task.parent_task_id)] : undefined) ?? active;
      if (owners && owner) owners.tasks[id] = listed[id] = owner;
      const agent = task.task_type === 'local_agent' || !!task.subagent_type;
      if (owners && agent) (owners.agentTasks ??= {})[id] = (owners.background ??= {})[id] = true;
      add(owner, '/task/' + task.task_id, { kind: agent ? 'subagent' : 'backgroundTask', taskId: task.task_id }, JSON.stringify(task));
    }
    if (owners) {
      for (const [id, owner] of Object.entries(owners.listed ?? {})) {
        if (listed[id]) continue;
        const taskId = id.slice(1);
        add(owner, '/removed/' + taskId, { kind: owners.agentTasks?.[id] ? 'subagent' : 'backgroundTask', taskId }, JSON.stringify({ subtype: msg.subtype, removed: taskId }));
        if (!owners.tasks[id]) forgetAgentTask(owners, id);
      }
      owners.listed = listed;
    }
  } else if (msg.type === 'tool_progress' || (msg.type === 'system' && msg.subtype === 'task_progress')) {
    if (target) reports.push({ kind: 'driver.toolProgress', target, reading: { sourceSequence: sequence, body: JSON.stringify(msg),
      ...(msg.tool_use_id && { toolCallId: msg.tool_use_id }), ...(msg.task_id && { taskId: msg.task_id }) } });
  } else if (msg.type === 'system' && (msg.subtype === 'task_started' || msg.subtype === 'task_updated' || msg.subtype === 'task_notification')) {
    const id = msg.task_id;
    const tool = 'tool_use_id' in msg && msg.tool_use_id;
    if (owners && target) owners.tasks[key(id)] = target;
    const agent = owners?.agentTasks?.[key(id)] || ('task_type' in msg && msg.task_type === 'local_agent') ||
      (msg.subtype === 'task_started' && msg.subagent_type) || (tool && agentTool(owners?.calls[key(tool)]?.name ?? ''));
    if (agent && owners) (owners.agentTasks ??= {})[key(id)] = true;
    const moved = msg.subtype === 'task_started' ? msg.is_backgrounded : msg.subtype === 'task_updated' ? msg.patch?.is_backgrounded : undefined;
    if (agent && owners && moved === true) (owners.background ??= {})[key(id)] = true;
    add(target, '', { kind: agent ? 'subagent' : 'backgroundTask', taskId: id, ...(tool && { toolCallId: tool }) }, JSON.stringify(msg));
    if (owners && msg.subtype === 'task_notification') {
      delete owners.tasks[key(id)];
      if (owners.background?.[key(id)]) {
        delete owners.background[key(id)];
        if (!Object.keys(owners.background).length) delete owners.background;
      }
      if (!owners.listed?.[key(id)]) forgetAgentTask(owners, key(id));
      if (tool) delete owners.calls[key(tool)];
    }
  } else if (msg.type === 'tool_use_summary' || (msg.type === 'system' &&
      msg.subtype !== 'init' && msg.subtype !== 'status' && msg.subtype !== 'session_state_changed')) {
    add(target, '', { kind: 'vendorEvent', ...('tool_use_id' in msg && msg.tool_use_id && { toolCallId: msg.tool_use_id }) }, JSON.stringify(msg));
  }
  return reports;
}
