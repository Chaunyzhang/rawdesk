import type { RoundActivityItem } from '@rawdesk/contracts/original';
import type { Locale } from '../errors.js';

// A round item whose body is a recorded fact (a delivery, an interrupt, an approval step, the round end, a vendor or
// driver event) rather than text or a tool's own input and output. text says what happened in one line; detail is the
// human text the fact carries, such as the delivered letter. The raw body is still shown, folded, under the line.
export interface ReadableItem {
  text: string;
  detail?: string;
}

const words = {
  zh: {
    delivery: {
      queued: '还没送达，在排队', dispatching: '还没送达，正在交给厂商', nextRound: '还没送达，排到下一轮再送',
      vendorAccepted: '已送达，厂商已接收', consumed: '已送达，已进入这一轮', needsReconciliation: '待核对：发出后没收到厂商回执',
    } as Record<string, string>,
    message: '消息号',
    cancel: {
      withdrawnBeforeSend: '打断：发出前已撤回', awaitingReady: '打断：等这一轮到可以安全取消的时候',
      sent: '打断：已向这一轮发出取消，厂商还没应答', vendorAcknowledged: '打断：厂商已应答取消', unconfirmed: '打断：停止没有确认',
    } as Record<string, string>,
    ends: { completed: '这一轮正常结束', interrupted: '这一轮被打断后结束', failed: '这一轮失败结束' } as Record<string, string>,
    endOther: (state: string) => `这一轮结束，状态 ${state}`,
    approved: '老板已批准这次动作',
    rejected: '老板已驳回这次动作',
    consumed: {
      possiblySent: '批准已用在这次动作上（只能用一次），动作可能已发出',
      releasedUnconfirmed: '批准已用在这次动作上（只能用一次），已放行原调用，结果还没确认',
    } as Record<string, string>,
    result: {
      confirmed: '动作已执行，结果已确认', notApplied: '动作没有执行', unknown: '动作结果未知，待核对',
    } as Record<string, string>,
    commit: '提交',
    toolRequest: (tool: string) => `驱动记下的工具请求：${tool}`,
    driver: (kind: string) => `驱动记录：${kind}`,
    thinking: (tokens: unknown) => typeof tokens === 'number' ? `在思考（约 ${tokens} 个 token）` : '在思考',
    push: (branch: unknown) => typeof branch === 'string' ? `推送了分支 ${branch}` : '推送了代码',
    vcs: (kind: unknown) => typeof kind === 'string' && kind !== '' ? `代码仓库有变化：${kind}` : '代码仓库有变化',
    published: (action: unknown, repo: unknown, id: unknown) => {
      const what = `代码变更${typeof id === 'string' || typeof id === 'number' ? ` #${id}` : ''}${typeof repo === 'string' ? `（${repo}）` : ''}`;
      const verb = typeof action === 'string' ? publishVerbs.zh[action] : undefined;
      if (verb) return `${verb}${what}`;
      return typeof action === 'string' && action !== '' ? `${what}：${action}` : `厂商报告了${what}，没说是什么动作`;
    },
    taskStarted: (subagent: boolean, description: unknown) =>
      `${subagent ? '子代理' : '后台任务'}开始${typeof description === 'string' ? `：${description}` : ''}`,
    taskStatus: (status: string) => `任务${taskStatus.zh[status] ?? `状态 ${status}`}`,
    taskChanged: (removed: unknown) => typeof removed === 'string' ? `后台任务 ${removed} 已移出列表` : '后台任务列表有变化',
    task: (description: unknown) => `后台任务${typeof description === 'string' ? `：${description}` : ''}`,
    vendor: (name: string) => `厂商事件：${name}`,
  },
  en: {
    delivery: {
      queued: 'Not delivered yet, queued', dispatching: 'Not delivered yet, being handed to the vendor',
      nextRound: 'Not delivered yet, queued for the next round', vendorAccepted: 'Delivered, accepted by the vendor',
      consumed: 'Delivered, entered this round', needsReconciliation: 'Needs checking: sent, no vendor receipt',
    } as Record<string, string>,
    message: 'message',
    cancel: {
      withdrawnBeforeSend: 'Interrupt: withdrawn before sending', awaitingReady: 'Interrupt: waiting until the round can be cancelled safely',
      sent: 'Interrupt: cancel sent, no vendor reply yet', vendorAcknowledged: 'Interrupt: vendor acknowledged the cancel',
      unconfirmed: 'Interrupt: stop not confirmed',
    } as Record<string, string>,
    ends: { completed: 'The round completed', interrupted: 'The round ended after an interrupt', failed: 'The round failed' } as Record<string, string>,
    endOther: (state: string) => `The round ended, state ${state}`,
    approved: 'The owner approved this action',
    rejected: 'The owner rejected this action',
    consumed: {
      possiblySent: 'The approval was used for this action (once only); the action may have been sent',
      releasedUnconfirmed: 'The approval was used for this action (once only); the call was released, result not confirmed yet',
    } as Record<string, string>,
    result: {
      confirmed: 'The action ran, result confirmed', notApplied: 'The action did not run', unknown: 'The action result is unknown, needs checking',
    } as Record<string, string>,
    commit: 'commit',
    toolRequest: (tool: string) => `Tool request recorded by the driver: ${tool}`,
    driver: (kind: string) => `Driver record: ${kind}`,
    thinking: (tokens: unknown) => typeof tokens === 'number' ? `Thinking (about ${tokens} tokens)` : 'Thinking',
    push: (branch: unknown) => typeof branch === 'string' ? `Pushed branch ${branch}` : 'Pushed code',
    vcs: (kind: unknown) => typeof kind === 'string' && kind !== '' ? `Repository changed: ${kind}` : 'Repository changed',
    published: (action: unknown, repo: unknown, id: unknown) => {
      const what = `Code change${typeof id === 'string' || typeof id === 'number' ? ` #${id}` : ''}${typeof repo === 'string' ? ` (${repo})` : ''}`;
      const verb = typeof action === 'string' ? publishVerbs.en[action] : undefined;
      if (verb) return `${what} ${verb}`;
      return typeof action === 'string' && action !== '' ? `${what}: ${action}` : `The vendor reported ${what}, without saying what happened`;
    },
    taskStarted: (subagent: boolean, description: unknown) =>
      `${subagent ? 'Subagent' : 'Background task'} started${typeof description === 'string' ? `: ${description}` : ''}`,
    taskStatus: (status: string) => `Task ${taskStatus.en[status] ?? `status ${status}`}`,
    taskChanged: (removed: unknown) => typeof removed === 'string' ? `Background task ${removed} left the list` : 'Background tasks changed',
    task: (description: unknown) => `Background task${typeof description === 'string' ? `: ${description}` : ''}`,
    vendor: (name: string) => `Vendor event: ${name}`,
  },
};

const publishVerbs: Record<Locale, Record<string, string>> = {
  zh: { created: '新建了', updated: '更新了', merged: '合并了', closed: '关闭了', reopened: '重新打开了' },
  en: { created: 'created', updated: 'updated', merged: 'merged', closed: 'closed', reopened: 'reopened' },
};

const taskStatus: Record<Locale, Record<string, string>> = {
  zh: { running: '运行中', completed: '已完成', failed: '失败', killed: '已停止', stopped: '已停止' },
  en: { running: 'running', completed: 'completed', failed: 'failed', killed: 'stopped', stopped: 'stopped' },
};

type Fields = Record<string, unknown>;

function fields(body: string): Fields | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
  } catch {
    return undefined;
  }
}

const str = (value: unknown) => typeof value === 'string' && value !== '' ? value : undefined;
const withDetail = (text: string, detail: unknown): ReadableItem => {
  const shown = str(detail);
  return shown === undefined ? { text } : { text, detail: shown };
};

// A letter's delivery into the round: its state, and the letter itself.
function delivery(body: Fields, locale: Locale): ReadableItem | undefined {
  const text = words[locale];
  const state = str(body.state);
  if (state === undefined || !(state in text.delivery)) return undefined;
  const id = str(body.messageId);
  return withDetail(`${text.delivery[state]}${id === undefined ? '' : ` · ${text.message} ${id}`}`, body.body);
}

function interrupt(body: Fields, locale: Locale): ReadableItem | undefined {
  const text = words[locale];
  const cancel = str(body.cancelState);
  if (cancel === undefined || !(cancel in text.cancel)) return undefined;
  const terminal = body.terminal as Fields | undefined;
  const end = str(terminal?.state);
  return { text: end === undefined ? text.cancel[cancel]! : `${text.cancel[cancel]} · ${text.ends[end] ?? text.endOther(end)}` };
}

// The approval steps of one action: the owner's decision, the single use of it, and the observed result.
function approval(body: Fields, locale: Locale): ReadableItem | undefined {
  const text = words[locale];
  const dispatch = str(body.dispatchState);
  if (str(body.consumptionId) && dispatch !== undefined && str(body.decisionId)) {
    return text.consumed[dispatch] === undefined ? undefined : { text: text.consumed[dispatch] };
  }
  const state = str(body.state);
  if (str(body.actionId) && state !== undefined && text.result[state] !== undefined) {
    const commit = str(body.resultCommit);
    const line = `${text.result[state]}${commit === undefined ? '' : ` · ${text.commit} ${commit.slice(0, 7)}`}`;
    return withDetail(line, [str(body.reason), str(body.evidenceRef)].filter(Boolean).join('\n'));
  }
  if (body.outcome === 'rejected') return withDetail(text.rejected, body.reason);
  // The approved event carries no outcome; a decision with any other outcome is not known here and stays as it is.
  if (body.outcome === 'approved' || (body.outcome === undefined && str(body.approvalId) && str(body.decisionId))) return { text: text.approved };
  return undefined;
}

// Facts the driver recorded about the round: its end, or a tool request it saw.
function driver(body: Fields, locale: Locale): ReadableItem | undefined {
  const text = words[locale];
  const kind = str(body.kind);
  if (kind === undefined || !kind.startsWith('driver.')) return undefined;
  if (kind === 'driver.terminal') {
    const state = str(body.state) ?? '';
    const error = body.error as Fields | undefined;
    return withDetail(text.ends[state] ?? text.endOther(state), error?.vendorReason);
  }
  if (kind === 'driver.toolRequest') return { text: text.toolRequest(str(body.toolName) ?? '') };
  return { text: text.driver(kind) };
}

// Events Claude Code reports on its own: thinking, repository changes, task and subagent progress.
function vendorEvent(body: Fields, subagent: boolean, locale: Locale): ReadableItem | undefined {
  const text = words[locale];
  const subtype = str(body.subtype);
  switch (subtype) {
    case 'thinking_tokens': return { text: text.thinking(body.estimated_tokens) };
    case 'vcs_state_changed': return { text: body.kind === 'push' ? text.push(body.branch) : text.vcs(body.kind) };
    case 'code_change_published': return withDetail(text.published(body.action, body.repo, body.identifier), body.url);
    case 'task_started': return withDetail(text.taskStarted(subagent, body.description), body.prompt);
    case 'task_updated': {
      const patch = body.patch as Fields | undefined;
      const status = str(patch?.status);
      return status === undefined ? { text: text.vendor(subtype) } : { text: text.taskStatus(status) };
    }
    case 'task_notification': {
      const status = str(body.status);
      return withDetail(status === undefined ? text.vendor(subtype) : text.taskStatus(status), body.summary);
    }
    case 'background_tasks_changed': return { text: text.taskChanged(body.removed) };
  }
  if (subtype !== undefined) return { text: text.vendor(subtype) };
  const type = str(body.type);
  if (type !== undefined) return { text: text.vendor(type) };
  // A background task as first recorded: its id and what it runs.
  if (!subagent && str(body.task_id) && str(body.description)) return { text: text.task(body.description) };
  return undefined;
}

// Undefined keeps the body as it is: text, a tool's own input or output, or a fact of a shape not known here.
export function readableItem(item: RoundActivityItem, locale: Locale): ReadableItem | undefined {
  const { kind } = item.activity;
  if (kind === 'speech' || kind === 'toolResult' || kind === 'message' || kind === 'fileChange') return undefined;
  const body = fields(item.body);
  if (!body) return undefined;
  const recorded = driver(body, locale);
  if (recorded) return recorded;
  switch (kind) {
    case 'intervention': return delivery(body, locale);
    case 'interrupt': return interrupt(body, locale);
    case 'approval': return approval(body, locale);
    case 'terminal': {
      const state = str(body.state);
      return state === undefined ? undefined : { text: words[locale].ends[state] ?? words[locale].endOther(state) };
    }
    case 'vendorEvent': case 'backgroundTask': return vendorEvent(body, false, locale);
    // A subagent with a tool name is the Agent or Task call itself: its body is the tool's own input.
    case 'subagent': return item.activity.toolName === undefined ? vendorEvent(body, true, locale) : undefined;
    default: return undefined;
  }
}
