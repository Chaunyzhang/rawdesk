import type { ApprovalCard, ApprovalState } from '@rawdesk/contracts/approval';
import type { Message, WorkspaceRef } from '@rawdesk/contracts/base';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { BudgetSnapshot, OccupancyStatus } from '@rawdesk/contracts/round';
import type { OrganizationRelation, RoleSettings } from '@rawdesk/contracts/organization';
import type { World } from './fixtures.js';
import { repeats, type Repeat } from './ops.js';

/*
 * 接口数据 → 页面要显示的样子。规则都在这一处（Spec §3“接口对照”和 §7 的决定）：
 *   - 状态点 6 种：等你 > 待核对 > 在干活 > 暂停 > 在等 > 空闲（同时成立时取前面的）；侧栏只标等你、在干活两种；
 *   - 一轮 = 一个 RoundActivityView；开头的话按 MessageDelivery.round 挂到轮上，还没进轮的排在最后；
 *   - 一件事 = 工具调用 + 按 toolCallId 配对的结果；回复 = speech；
 *   - 批准类的卡以批准 / 驳回为主，Agent 给的选项是快捷回复，超过 4 个由界面折叠。
 */

// ---------- 状态点 ----------

/** 岗位此刻在干嘛（数据层的说法；界面各自画成状态点，基础版见 shared/ui 的 StatusDot，取值一一对应） */
export type AgentStatus = 'waiting' | 'attention' | 'running' | 'paused' | 'blocked' | 'idle';

export function agentStatus(o: OccupancyStatus<'wire'> | undefined, open: number): AgentStatus {
  const state = o?.attempt?.state;
  // 等你：Agent 主动停下来问老板，一定带着“找老板的事”里的卡
  if (state === 'waitingOwner' || open > 0) return 'waiting';
  // 待核对：引擎拿不到某一步做没做成的证据，或换人卡住；引擎不发卡，Agent 自己能核对（Spec §3）
  if (state === 'needsReconciliation' || o?.handoff?.state === 'blocked' || o?.handoff?.state === 'pendingRecovery') return 'attention';
  if (state === 'starting' || state === 'inRound') return 'running';
  if (o?.paused || state === 'paused') return 'paused';
  if (state === 'waitingCondition') return 'blocked';
  return 'idle';
}

// ---------- 侧栏 ----------

export interface RoleView {
  id: string;
  name: string;
  status: AgentStatus;
}

/** 侧栏里的一个岗位：只带它派出的临时 Worker 个数（Worker 不在侧栏逐个列出） */
export interface RoleRow extends RoleView {
  workers: number;
  /** 在组里第几层：0 是组里没有上级的，下级每层 +1（侧栏按层缩进） */
  depth: number;
  /** 用的哪家 Agent（harness 原名，没选过当 claude）：侧栏行首画这家的图标 */
  harness: string;
}

/** 侧栏只标这两种（老板 2026-12-04 定，Spec §7）；待核对、暂停、在等、空闲都不标 */
export type SidebarMark = 'waiting' | 'running';
const sidebarMarks: readonly SidebarMark[] = ['waiting', 'running'];

/** 一个业务：组名 + 组内岗位（按上下级排）+ 收起时的汇总 */
export interface BusinessGroup {
  id: string;
  /** 预设新建的业务没有名字（接口缺，Spec §3），这时是 undefined */
  name: string | undefined;
  roles: RoleRow[];
  /** 收起时组头上的标记：组里最急的那种（等你 > 在干活）；都没有就是 undefined */
  mark?: SidebarMark;
}

export interface SidebarView {
  /** 预设新建的公司也没有名字，同上 */
  company: string | undefined;
  /** 要老板处理的总数（接口只给分页列表，没有总数：这里数的是已加载的那一页） */
  inbox: number;
  /** 公司级岗位（默认预设里是 CEO） */
  top: RoleRow[];
  businesses: BusinessGroup[];
  current: string;
  /** 侧栏收起了：只留左边一条细栏和展开按钮 */
  collapsed?: boolean;
}

const openBy = (w: World) => {
  const map = new Map<string, number>();
  for (const i of w.inbox.items) if (i.status === 'open') map.set(i.sourceRole.roleId, (map.get(i.sourceRole.roleId) ?? 0) + 1);
  return map;
};

/**
 * 侧栏照组织画（Spec §7）：公司级岗位在前，再一个业务一组；组内按上下级排，组里没有上级的在前，下级紧跟在上级后面。
 * 位置不随状态变；临时 Worker 按 worker.parent 挂到派它的岗位下。
 */
export function sidebarView(w: World): SidebarView {
  const org = w.organization.companies[0];
  const objects = org?.structure?.objects ?? [];
  const open = openBy(w);
  const view = (id: string, name: string): RoleView => ({ id, name, status: agentStatus(w.occupancy.get(id), open.get(id) ?? 0) });

  const businessOf = new Map(objects.filter((o) => o.subject.kind === 'role').map((o) => [o.subject.id, o.values.executionScope?.businessId]));
  const below = new Map<string, string[]>();
  const hasBoss = new Set<string>();
  for (const o of objects) {
    for (const edge of o.values.relations ?? []) {
      if (edge.kind !== 'supervises' || edge.from.kind !== 'role' || edge.to.kind !== 'role') continue;
      below.set(edge.from.id, [...(below.get(edge.from.id) ?? []), edge.to.id]);
      hasBoss.add(edge.to.id);
    }
  }
  const dispatched = new Map<string, number>();
  for (const x of w.workers.workers) if (!x.worker.archived) dispatched.set(x.worker.parent.roleId, (dispatched.get(x.worker.parent.roleId) ?? 0) + 1);

  const roles = org?.roles ?? [];
  const row = (id: string, depth: number): RoleRow => ({
    ...view(id, roles.find((r) => r.address.roleId === id)?.displayName ?? id),
    workers: dispatched.get(id) ?? 0,
    depth,
    harness: harnessName(w, id) ?? 'claude',
  });
  /** 一组岗位按上下级排：先放组里没有上级（或上级不在组里）的，每个后面接它在组里的下级 */
  const ordered = (ids: string[]): RoleRow[] => {
    const inGroup = new Set(ids);
    const out: [string, number][] = [];
    const visit = (id: string, depth: number) => {
      if (out.some(([x]) => x === id)) return;
      out.push([id, depth]);
      for (const next of below.get(id) ?? []) if (inGroup.has(next)) visit(next, depth + 1);
    };
    for (const id of ids) {
      const bosses = [...below.entries()].filter(([, v]) => v.includes(id)).map(([k]) => k);
      if (!hasBoss.has(id) || !bosses.some((b) => inGroup.has(b))) visit(id, 0);
    }
    for (const id of ids) visit(id, 0); // 上下级成环时兜底，一个都不丢
    return out.map(([id, depth]) => row(id, depth));
  };

  const ids = roles.map((r) => r.address.roleId);
  return {
    company: objects.find((o) => o.subject.kind === 'company')?.values.displayName,
    inbox: w.inbox.items.filter((i) => i.status === 'open').length,
    top: ordered(ids.filter((id) => businessOf.get(id) === undefined)),
    businesses: objects
      .filter((o) => o.subject.kind === 'node' && !o.archived)
      .map((o) => {
        const rows = ordered(ids.filter((id) => businessOf.get(id) === o.subject.id));
        const top = sidebarMarks.find((m) => rows.some((x) => x.status === m));
        return {
          id: o.subject.id,
          name: o.values.displayName,
          roles: rows,
          ...(top ? { mark: top } : {}),
        };
      }),
    current: w.chat.roleId,
  };
}

const roleName = (w: World, id: string) =>
  w.organization.companies[0]?.roles.find((r) => r.address.roleId === id)?.displayName ??
  w.workers.workers.find((x) => x.worker.role.roleId === id)?.displayName ??
  id;

/** 岗位属于哪个业务（Worker 算派它的岗位的）：业务没名字时写“未命名业务”，公司级岗位没有业务 */
function businessName(w: World, id: string): string | undefined {
  const objects = w.organization.companies[0]?.structure?.objects ?? [];
  const parent = w.workers.workers.find((x) => x.worker.role.roleId === id)?.worker.parent.roleId;
  const role = objects.find((o) => o.subject.kind === 'role' && o.subject.id === (parent ?? id));
  const businessId = role?.values.executionScope?.businessId;
  if (businessId === undefined) return undefined;
  return objects.find((o) => o.subject.kind === 'node' && o.subject.id === businessId)?.values.displayName ?? '未命名业务';
}

/** 岗位选用的 Agent（设置里选中那套配置的 harness 原名）；Worker 自己没设就跟上级 */
function harnessName(w: World, id: string): string | undefined {
  const objects = w.organization.companies[0]?.structure?.objects ?? [];
  const parent = w.workers.workers.find((x) => x.worker.role.roleId === id)?.worker.parent.roleId;
  const settingsOf = (roleId: string | undefined) => objects.find((o) => o.subject.kind === 'role' && o.subject.id === roleId)?.settings;
  const settings = settingsOf(id)?.configurations?.length ? settingsOf(id) : settingsOf(parent);
  const configs = settings?.configurations ?? [];
  return (configs.find((c) => c.name === settings?.selectedConfiguration) ?? configs[0])?.harness;
}

// ---------- 卡 ----------

/** 一件要老板出面的事。批准类有 approval；其他种类只有正文，老板回话处理（接口没有给其他种类选项，见 Spec §3） */
export interface CardView {
  id: string;
  /** 发卡的岗位（点“工作现场”“原话”“自己回复”去它的对话） */
  roleId: string;
  /** 收件箱里这件事处理完没有 */
  status: 'open' | 'resolved';
  from: string;
  /** 发卡的岗位属于哪个业务；公司级岗位（CEO）没有。几个业务都有 Leader、PM，不写业务分不清是谁 */
  business?: string;
  /** 发卡岗位选用的 Agent（harness 原名），头像按它放标志 */
  harness?: string;
  /** 事情种类：approval，或接口里的 kind 原样（material、decision……，清单见契约） */
  kind: string;
  /** 这件事什么时候来的（条目的更新时间，没更新过用创建时间；引擎旧条目没有就不写）和算“多久前”用的现在 */
  at?: { ms: number; now: number };
  /** 汇报：一段 MD 原文，由 Markdown 渲染（老板 2026-12-04） */
  report: string;
  approval?: {
    /** 要批准的是什么：仓库、PR、合到哪个分支；不是合并 PR 的给操作名 */
    repository?: string;
    pullRequest?: number;
    targetBranch?: string;
    operation: string;
    /** 离过期还有几分钟 */
    expiresIn: number;
    state: ApprovalState;
    /** Agent 给的快捷回复，全部（界面只露前 4 个） */
    options: string[];
    /** 驳回时老板写的理由 */
    reason?: string;
    /** 批准后实际执行的结果 */
    result?: 'confirmed' | 'notApplied' | 'unknown';
  };
  /** 非批准的事：发件岗位给的选项（InboxItem.options），在卡上直接选 */
  options?: string[];
  /** 能不能直接回答：引擎自己发的通知（execution.*、runtime.*）不能，只能去对话 */
  answerable?: boolean;
}

/** 引擎自己发的通知类：没人等回答 */
const notice = (kind: string) => kind.startsWith('execution.') || kind.startsWith('runtime.');

export function cardView(w: World, item: InboxItem<'wire'>, card?: ApprovalCard<'wire'>): CardView {
  const business = businessName(w, item.sourceRole.roleId);
  const harness = harnessName(w, item.sourceRole.roleId);
  const at = item.updatedAtMs || item.createdAtMs;
  const base = {
    id: item.itemId,
    roleId: item.sourceRole.roleId,
    status: item.status === 'open' ? ('open' as const) : ('resolved' as const),
    from: roleName(w, item.sourceRole.roleId),
    ...(business ? { business } : {}),
    ...(harness ? { harness } : {}),
    kind: item.kind,
    ...(at ? { at: { ms: at, now: w.now } } : {}),
  };
  if (!card) return { ...base, report: item.body, ...(item.options?.length ? { options: item.options } : {}), answerable: !notice(item.kind) };
  const b = card.action.binding;
  const pr = b.target.kind === 'pullRequestMerge' ? b.target : undefined;
  return {
    ...base,
    kind: 'approval',
    report: card.report || card.latestSpeech || '',
    approval: {
      operation: b.operation,
      ...(pr?.pullRequest ? { repository: pr.pullRequest.repository, pullRequest: pr.pullRequest.number } : {}),
      ...(pr?.targetBranch ? { targetBranch: pr.targetBranch } : {}),
      expiresIn: Math.max(0, Math.round((b.expiresAtMs - w.now) / 60_000)),
      state: card.approval.state,
      options: card.options ?? [],
      ...(card.decision?.reason ? { reason: card.decision.reason } : {}),
      ...(card.result ? { result: card.result.state } : {}),
    },
  };
}

export interface InboxView {
  pending: CardView[];
  /** 已处理的件数（同样只是已加载的那一页） */
  done: number;
  /** 已处理的卡，最近处理的在前（最多 limit 张） */
  resolved: CardView[];
}

const card = (w: World, i: InboxItem<'wire'>) => cardView(w, i, i.kind === 'approval' ? w.approvals.get(i.itemId) : undefined);

export function inboxView(w: World, limit = 20): InboxView {
  const open = w.inbox.items.filter((i) => i.status === 'open');
  const closed = w.inbox.items.filter((i) => i.status !== 'open');
  return {
    pending: open.map((i) => card(w, i)),
    done: closed.length,
    resolved: closed.slice(-limit).reverse().map((i) => card(w, i)),
  };
}

// ---------- 对话 ----------

/** 一件事的种类：决定图标 */
export type WorkKind = 'command' | 'file' | 'search' | 'subagent' | 'task' | 'tool';

export interface WorkView {
  id: string;
  kind: WorkKind;
  text: string;
  /** 结果报错了 */
  failed: boolean;
  /** 还没出结果时的最新进度（latestProgress） */
  progress?: string;
}

export interface AskView {
  id: string;
  text: string;
  /** 不是老板说的：上级岗位的名字 */
  from?: string;
  /**
   * 话下面那行小字（老板 2026-12-06 经 Pro 会话转来，用标准产品用语）：
   * inject 进行中这一轮里后插的话还没插进去（待插入）；afterRound 岗位在忙或排到下一轮（排队中）；
   * waitStart 还没进任何一轮、岗位没在忙（未开始）；unconfirmed 没确认送到（未确认送达）；failed 发送回执报错、引擎没收到（未发送，旁边“重试”）。
   * 开轮那句话、已经送到的、刚发出去还在等回执的都不写。
   */
  delivery?: 'inject' | 'afterRound' | 'waitStart' | 'unconfirmed' | 'failed';
}

/** 一轮里的一段：开头的话（开轮那批，或轮里后插的一句）→ 这段做的事 → 这段说的话 */
export interface RoundSegment {
  asks: AskView[];
  work: WorkView[];
  reply: string[];
}

export interface RoundView {
  id: string;
  /**
   * 这一轮按时间排好的几段（Pro 会话 2026-12-06：插话被收进轮里时气泡从底部飞到轮的最上面，跳了约 430px）：
   * 开轮那批话在第一段；轮里后插的话落在它送进这一轮的那一刻（轮里最早那条 intervention 记录的提交序号，和话、记录是同一个公司库的提交序号），从它起另起一段；
   * 还在等着插进去（待插入）时排在这一轮最后，就是“现在”，送进去时后面没有新记录就不挪。最后一段可能只有等着插进去的话：正在说的那段（draft）画在它们前面。
   * 页面照这个顺序画；asks / work / reply 是整轮合起来的。
   */
  segments: RoundSegment[];
  asks: AskView[];
  work: WorkView[];
  live: boolean;
  /** 这轮说的话：一条 speech 一项，每项是一段 MD 原文 */
  reply: string[];
  /**
   * 模型正在说、还没说完的那一段（累计的 MD 原文）：接在 reply 后面显示；完整的 speech 一到它就没了、那段进 reply。
   * 真引擎还不给（Chaunyzhang/rawdesk#16），只有模拟引擎有。
   */
  draft?: string;
  cards: CardView[];
  /** 不是正常结束：中止了、要核对 */
  end?: 'terminated' | 'needsReconciliation';
  /** 厂商没给的字段数（展开工作现场时说明） */
  unavailable: number;
  /**
   * 模型在这一轮里动过手：说了话、调了工具、跑了命令、改了文件、出了思考记录……（message / intervention / interrupt / vendorEvent 之外的任何一条记录），或者正在说（有 draft）。
   * 没动过手时这轮里挂着的 queued / dispatching 都是开轮那批话，不写投递说明；Pro 也用它判断（2026-12-06）。
   */
  acted: boolean;
}

/**
 * 引擎发的系统提醒（kind 以 execution. / runtime. 开头的收件箱条目）：不做成决策卡（老板 2026-12-06：“它就是一个提醒，那你做一个横幅卡片就好了”）。
 * execution.* 属于某个岗位，在它的对话页顶上出横幅；runtime.* 是全局的，在窗口右下角出卡。“找老板的事”里照旧列着。
 */
export interface ReminderView {
  id: string;
  kind: string;
  roleId: string;
  /** 发提醒的岗位名：全局卡的标题前写“岗位名 · ” */
  role: string;
  body: string;
  /** 本机“关上”记的是 条目 id + 更新时间：同一条更新了会再出来 */
  stamp: string;
}

export interface ChatView {
  /** 对话的是哪个岗位（切模型要用） */
  roleId?: string;
  role: { name: string; status: AgentStatus };
  /** 这一轮正在跑（starting / inRound）：输入框是插话、发送键空着时是停止。和状态点分开算——等你的卡没处理时它也可能在干活 */
  busy: boolean;
  rounds: RoundView[];
  /** 已发出、还没进任何一轮的话 */
  queued: AskView[];
  /** queued 里有开轮那批话：岗位正在为它们开轮（attempt starting）、轮还没出来，或者岗位空闲时老板刚发出去、还在等回执。页面在它们下面出“思考中” */
  starting: boolean;
  /** 输入框里正在纠正的那件事 */
  correcting?: string;
  /** 这个岗位还开着的非批准类的事（要材料、问冲突……）：接在消息流最后，老板在这里回话就是处理它；系统提醒不算，见 reminders */
  asks: CardView[];
  /** 这个岗位还开着的系统提醒（execution.*）：对话页顶上的横幅 */
  reminders: ReminderView[];
  /** 下一轮用的模型（正在用的那套配置）；临时 Worker 没有，输入框旁不显示（Spec §3 对话 · 切模型） */
  model?: { harness: string; model: string; effort: string };
}

const workKind = (i: RoundActivityItem): WorkKind => {
  switch (i.activity.kind) {
    case 'command':
      return 'command';
    case 'fileChange':
      return 'file';
    case 'subagent':
      return 'subagent';
    case 'backgroundTask':
      return 'task';
    default:
      return /grep|glob|search|find/i.test(i.activity.toolName ?? '') ? 'search' : 'tool';
  }
};

/** 轮里“送进这一轮”的那条记录（引擎的 conversations.roundDelivery，kind 是 intervention）正文里带着送进来的那句话的 messageId */
function deliveredId(body: string): string | undefined {
  try {
    const id: unknown = (JSON.parse(body) as { messageId?: unknown }).messageId;
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 把一轮分段：每句话找到它在这一轮里的位置，每遇到一条要显示的记录（做的事、说的话），先把排在它前面的话放下来——前面这段已经有做的事或说的话，就从这些话起另起一段。
 * 话的位置：发出时这一轮还没有要显示的记录的（开轮那批）按发出的那一刻（Message.commitSequence），排在最前，不管送进去的记录记在哪；
 * 其余按送进这一轮的那一刻：同一句话有好几条 intervention 记录（真引擎一般是 vendorAccepted、consumed 两条）时取最早的那条——
 * Agent 那边收下就算送进去，模型对它的反应都在这之后；consumed 可能等模型第一次动手才记（Chaunyzhang/rawdesk#12），取它会把模型的反应排到气泡上面。
 * 还在等着插进去的（待插入）排在最后，也就是“现在”。
 * 同一句话连着记两条 speech 的只留一条（同 reply）。不知道位置的话排到最后。
 */
function segmentsOf(view: RoundActivityView, asks: AskView[], sentAt: (a: AskView) => number): RoundSegment[] {
  const work = new Map(workView(view).map((w) => [w.id, w]));
  const delivered = new Map<string, number>();
  for (const i of view.items) {
    const id = i.activity.kind === 'intervention' ? deliveredId(i.body) : undefined;
    if (id) delivered.set(id, Math.min(i.commitSequence, delivered.get(id) ?? Infinity));
  }
  const first = view.items.find((i) => work.has(i.sourceId) || (i.activity.kind === 'speech' && !!i.body))?.commitSequence ?? Infinity;
  const at = (a: AskView) => (sentAt(a) < first ? sentAt(a) : (delivered.get(a.id) ?? (a.delivery === 'inject' ? Infinity : sentAt(a))));
  const queue = [...asks].sort((a, b) => at(a) - at(b));
  const segments: RoundSegment[] = [];
  let current: RoundSegment = { asks: [], work: [], reply: [] };
  // before 不给就是轮末：剩下的话全放下来（排在最后的是 Infinity，比较不出“之前”）
  const land = (before?: number) => {
    const come: AskView[] = [];
    while (queue[0] && (before === undefined || at(queue[0]) < before)) come.push(...queue.splice(0, 1));
    if (!come.length) return;
    if (current.work.length || current.reply.length) {
      segments.push(current);
      current = { asks: come, work: [], reply: [] };
    } else current.asks.push(...come);
  };
  let said: string | undefined;
  for (const i of view.items) {
    const w = work.get(i.sourceId);
    const speech = i.activity.kind === 'speech' && !!i.body && i.body !== said;
    if (!w && !speech) continue;
    land(i.commitSequence);
    if (w) current.work.push(w);
    else {
      current.reply.push(i.body);
      said = i.body;
    }
  }
  land();
  segments.push(current);
  return segments;
}

const isWork = (i: RoundActivityItem) => ['toolCall', 'command', 'fileChange', 'subagent', 'backgroundTask'].includes(i.activity.kind);

function workView(view: RoundActivityView): WorkView[] {
  const results = new Map(view.items.filter((i) => i.activity.kind === 'toolResult' && i.activity.toolCallId).map((i) => [i.activity.toolCallId, i]));
  const progress = new Map((view.latestProgress ?? []).map((p) => [p.toolCallId, p.body]));
  return view.items.filter(isWork).map((i) => {
    const p = i.activity.toolCallId ? progress.get(i.activity.toolCallId) : undefined;
    return {
      id: i.sourceId,
      kind: workKind(i),
      text: i.activity.kind === 'fileChange' && i.activity.files?.[0] ? i.activity.files[0] : i.body,
      failed: !!(i.activity.toolCallId && results.get(i.activity.toolCallId)?.activity.isError),
      ...(p ? { progress: p } : {}),
    };
  });
}

const reminderOf = (w: World, i: InboxItem<'wire'>): ReminderView => ({
  id: i.itemId,
  kind: i.kind,
  roleId: i.sourceRole.roleId,
  role: roleName(w, i.sourceRole.roleId),
  body: i.body,
  stamp: `${i.itemId}@${i.updatedAtMs ?? i.createdAtMs ?? 0}`,
});

/** 全局的系统提醒（runtime.*，还开着的）：窗口右下角的卡，哪一页都出 */
export function globalReminders(w: World): ReminderView[] {
  return w.inbox.items.filter((i) => i.status === 'open' && i.kind.startsWith('runtime.')).map((i) => reminderOf(w, i));
}

/** 这几种记录不算模型动手：发进来的话、插话、打断、厂商的事件 */
const quiet = new Set(['message', 'intervention', 'interrupt', 'vendorEvent']);
const actedIn = (r: RoundActivityView): boolean => r.items.some((i) => !quiet.has(i.activity.kind));

export function chatView(w: World): ChatView {
  const c = w.chat;
  const byId = new Map(c.conversation.messages.map((m) => [m.messageId, m]));
  const ask = (m: Message<'wire'>, delivery?: AskView['delivery']): AskView => ({
    id: m.messageId,
    text: m.body,
    ...(m.sender.kind === 'role' ? { from: roleName(w, m.sender.subjectId) } : {}),
    ...(delivery ? { delivery } : {}),
  });
  const asksByRound = new Map<string, AskView[]>();
  const queued: AskView[] = [];
  let starting = false;
  const attempt = w.occupancy.get(c.roleId)?.attempt?.state ?? '';
  const busy = attempt === 'starting' || attempt === 'inRound';
  // 模型动过手的轮（说了话或做了事）：开轮那批话要等模型第一次出声或动手才记 consumed，之前一直是 queued，那时轮里写着“思考中”，不写状态；
  // 动过手以后还挂着 queued / dispatching 的，就是这轮里后插、下一步前才插进去的话
  const drafts = c.drafts ?? {};
  const acted = new Set(c.rounds.rounds.filter((r) => actedIn(r) || drafts[r.round.roundId] !== undefined).map((r) => r.round.roundId));
  // 开轮那批话在模型动手前常常还没挂到轮上（delivery.round 是空的，Pro 2026-12-06 真窗口实录约 3 秒）：
  // 最后一轮正在跑、还没有挂上任何话、模型也没动手时，没进轮又挂着的话就是开这一轮的那批，放进这一轮、不写状态。
  // 边界：定时唤醒或上级派活开的轮，模型动手前老板插的一句也会被当成开轮的，直到模型动手（根治靠 Chaunyzhang/rawdesk#12）
  const last = c.rounds.rounds.at(-1);
  const opening =
    last && (last.state === 'starting' || last.state === 'inRound') && !acted.has(last.round.roundId) && !c.deliveries.messages.some((d) => d.round?.roundId === last.round.roundId && d.state !== 'nextRound')
      ? last.round.roundId
      : undefined;
  const into = (roundId: string, a: AskView) => asksByRound.set(roundId, [...(asksByRound.get(roundId) ?? []), a]);
  // 正在跑、模型已经动过手的最后一轮：岗位在忙时发的话就是插话（引擎在下一步之前把它收进这一轮，见 conversations 域 takeInterventionMail），
  // 还没挂上轮时也先放进这一轮、按发出那一刻排（RoundView.segments），写“待插入”；收进去以后位置不变（Pro 会话 2026-12-06：之前从底部飞到轮顶，跳约 430px）
  const inject = last && (last.state === 'starting' || last.state === 'inRound') && acted.has(last.round.roundId) && busy ? last.round.roundId : undefined;
  const shown = new Set<string>();
  for (const d of c.deliveries.messages) {
    const m = byId.get(d.message.messageId);
    if (!m) continue;
    shown.add(m.messageId);
    const pending = d.state === 'queued' || d.state === 'dispatching';
    if (d.round && d.state !== 'nextRound') {
      into(d.round.roundId, ask(m, d.state === 'needsReconciliation' ? 'unconfirmed' : pending && acted.has(d.round.roundId) ? 'inject' : undefined));
    } else if (pending && opening) {
      into(opening, ask(m));
    } else if (pending && inject) {
      into(inject, ask(m, 'inject'));
    } else if (pending && attempt === 'starting') {
      // 正在为这批话开轮、轮还没出来：算开轮那批，不写状态，下面出三个点
      queued.push(ask(m));
      starting = true;
    } else {
      const note = d.state === 'needsReconciliation' ? 'unconfirmed' : d.state === 'nextRound' || (pending && busy) ? 'afterRound' : pending ? 'waitStart' : undefined;
      queued.push(ask(m, note));
    }
  }
  // 先显示、后确认：刚发出去、引擎数据里还没出来的话排在最后（id 就是 messageId，进了引擎数据气泡不重挂），不写状态；
  // 岗位空闲时它就是开下一轮的那句，“思考中”同时出来。回执报错的写“未发送”
  const waiting = (c.sending ?? []).filter((p) => !shown.has(p.messageId));
  for (const p of waiting) {
    const a: AskView = { id: p.messageId, text: p.text, ...(p.failed ? { delivery: 'failed' as const } : {}) };
    // 岗位正跑着一轮时先显示的话也放进这一轮（模型还没动手就算开轮那批、不写；动过手就是插话、写“待插入”），引擎数据出来后位置不变
    if (p.failed) queued.push(a);
    else if (opening) into(opening, a);
    else if (inject) into(inject, { ...a, delivery: 'inject' });
    else queued.push(a);
  }
  if (!busy && !opening && waiting.some((p) => !p.failed)) starting = true;
  const cardsByRound = new Map<string, CardView[]>();
  for (const i of w.inbox.items) {
    const card = i.kind === 'approval' ? w.approvals.get(i.itemId) : undefined;
    const roundId = card?.round?.roundId;
    if (!roundId || i.sourceRole.roleId !== c.roleId) continue;
    cardsByRound.set(roundId, [...(cardsByRound.get(roundId) ?? []), cardView(w, i, card)]);
  }
  const mine = w.inbox.items.filter((i) => i.status === 'open' && i.sourceRole.roleId === c.roleId);
  const asks = mine.filter((i) => i.kind !== 'approval' && !notice(i.kind)).map((i) => cardView(w, i));
  const reminders = mine.filter((i) => i.kind.startsWith('execution.')).map((i) => reminderOf(w, i));
  const correcting = c.correcting ? c.rounds.rounds.flatMap((r) => r.items).find((i) => i.sourceId === c.correcting)?.body : undefined;
  const open = openBy(w).get(c.roleId) ?? 0;
  return {
    roleId: c.roleId,
    role: { name: roleName(w, c.roleId), status: agentStatus(w.occupancy.get(c.roleId), open) },
    busy,
    rounds: c.rounds.rounds.map((r) => ({
      id: r.round.roundId,
      segments: segmentsOf(r, asksByRound.get(r.round.roundId) ?? [], (a) => byId.get(a.id)?.commitSequence ?? Infinity),
      asks: asksByRound.get(r.round.roundId) ?? [],
      work: workView(r),
      live: r.state === 'starting' || r.state === 'inRound',
      // 引擎把同一句话记两条 speech（模型输出的那一块 + 发进对话的回复，sourceId 一个是 action、一个是 reply），只留一条
      reply: r.items
        .filter((i) => i.activity.kind === 'speech')
        .map((i) => i.body)
        .filter((body, k, all): body is string => !!body && body !== all[k - 1]),
      ...(drafts[r.round.roundId] !== undefined ? { draft: drafts[r.round.roundId] } : {}),
      cards: cardsByRound.get(r.round.roundId) ?? [],
      ...(r.state === 'terminated' || r.state === 'needsReconciliation' ? { end: r.state } : {}),
      unavailable: r.unavailable.length,
      acted: acted.has(r.round.roundId),
    })),
    queued,
    starting,
    ...(correcting ? { correcting } : {}),
    asks,
    reminders,
    ...modelOf(w, c.roleId),
  };
}

/** 岗位正在用的那套配置：选中的，没选就第一套；一套都没有时是账号默认（model 空） */
function modelOf(w: World, roleId: string): { model: NonNullable<ChatView['model']> } | Record<string, never> {
  if (w.workers.workers.some((x) => x.worker.role.roleId === roleId)) return {};
  const object = w.organization.companies[0]?.structure?.objects.find((o) => o.subject.kind === 'role' && o.subject.id === roleId);
  if (!object) return {};
  const configs = object.settings?.configurations ?? [];
  const used = configs.find((c) => c.name === object.settings?.selectedConfiguration) ?? configs[0];
  return { model: { harness: used?.harness ?? 'claude', model: used?.model ?? '', effort: used?.reasoningEffort ?? '' } };
}

// ---------- 停靠栏：派单与交货 ----------

export interface AssignmentDetailView {
  /** 这个岗位一单都没有（停靠栏照样能打开，写一行空态） */
  none?: boolean;
  assignmentId?: string;
  /** offered 还没人接 / claimed 有人接了 / withdrawn 撤回了（AssignmentState.status） */
  status?: 'offered' | 'claimed' | 'withdrawn';
  /** 接单的是谁；还没人接是空的 */
  claimant: string;
  /** 能转给谁：除了现在接单的以外的岗位（临时 Worker 不算） */
  targets: { id: string; name: string }[];
  /** 派了什么：派单那条消息的正文 */
  brief: string;
  deliveries: { id: string; text: string; pullRequest?: number; commit?: string; tests: number }[];
}

export function assignmentView(w: World): AssignmentDetailView {
  const a = w.assignment;
  if (!a) return { none: true, claimant: '', brief: '', deliveries: [], targets: [] };
  const origin = w.chat.conversation.messages.find((m) => m.messageId === a.assignment.origin.messageId);
  const assignee = a.state?.assignee?.roleId ?? a.claim?.claimant.role.roleId;
  const status = a.state?.status ?? (a.claim ? 'claimed' : 'offered');
  return {
    assignmentId: a.assignment.assignmentId,
    status,
    claimant: status === 'withdrawn' || !assignee ? '' : roleName(w, assignee),
    targets: objectsOf(w)
      .filter((o) => o.subject.kind === 'role' && !o.archived && o.subject.id !== assignee && !w.workers.workers.some((x) => x.worker.role.roleId === o.subject.id))
      // 不同业务里有同名岗位（两个 Leader）：前面带业务名
      .map((o) => {
        const business = businessName(w, o.subject.id);
        const name = o.values.displayName ?? o.subject.id;
        return { id: o.subject.id, name: business ? `${business} · ${name}` : name };
      }),
    brief: origin?.body ?? '',
    deliveries: a.deliveries.map((d) => ({
      id: d.delivery.deliveryId,
      text: d.message?.body ?? '',
      ...(d.delivery.reported?.pullRequest ? { pullRequest: d.delivery.reported.pullRequest.number } : {}),
      ...(d.delivery.reported?.commit ? { commit: d.delivery.reported.commit.slice(0, 7) } : {}),
      tests: d.delivery.reported?.tests?.length ?? 0,
    })),
  };
}

// ---------- 设置 ----------

export interface RuleView {
  id: string;
  operation: string;
  repository?: string;
  targetBranch?: string;
}

export const rulesView = (w: World): RuleView[] =>
  w.rules.rules.map((r) => ({ id: r.ruleId, operation: r.operation, ...(r.repository ? { repository: r.repository } : {}), ...(r.targetBranch ? { targetBranch: r.targetBranch } : {}) }));

export interface GrantView {
  id: string;
  /** 接口只有凭据引用，没有显示名（Spec §3 接口缺） */
  credential: string;
  granted: boolean;
}

/** 一个业务的凭据授权（ScopeGrant 按业务给，Spec §3 业务设置 · 凭据授权） */
export const grantsView = (w: World, businessId: string): GrantView[] =>
  w.grants.grants
    .filter((g) => g.grant.businessId === businessId)
    .map((g) => ({ id: `${g.grant.execution.deviceId}/${g.grant.credentialRef}`, credential: g.grant.credentialRef, granted: g.grant.granted }));

// ---------- 工作目录（Spec §3 对象归属：本机登记文件夹，公司办公目录 / 业务工作目录 / 岗位默认目录都从这里挑） ----------

/** 本机登记的一个文件夹；key 用来在下拉里认它，ref 是组织里引用它的样子（整个文件夹） */
export interface FolderView {
  key: string;
  /** 根目录 ID（装技能时要） */
  id: string;
  path: string;
  ref: WorkspaceRef;
}

/** 一个目录引用的 key：设备 + 根目录 + 相对路径 */
export const refKey = (ref: WorkspaceRef) => [ref.ownerDeviceId, ref.rootId, ref.relativePath].join('/');

const foldersOf = (w: World): FolderView[] =>
  (w.manage?.folders ?? []).map((f) => {
    const ref = { ownerDeviceId: f.ownerDeviceId, rootId: f.rootId, relativePath: '.' };
    return { key: refKey(ref), id: f.rootId, path: f.localPath, ref };
  });

/** 组织里的一个目录在这台电脑上的路径；不是本机登记的写“另一台电脑上的目录” */
function pathOf(w: World, ref: WorkspaceRef): string {
  const root = w.manage?.folders.find((f) => f.ownerDeviceId === ref.ownerDeviceId && f.rootId === ref.rootId);
  if (!root) return '另一台电脑上的目录';
  return ref.relativePath === '.' ? root.localPath : `${root.localPath}/${ref.relativePath}`;
}

type Objects = NonNullable<NonNullable<World['organization']['companies'][0]>['structure']>['objects'];

const objectsOf = (w: World): Objects => w.organization.companies[0]?.structure?.objects ?? [];

/** 全部上下级边（kind=supervises，岗位 → 岗位）；预设建的存在公司对象上，Worker 和后来改的可能在岗位自己身上 */
export function supervision(objects: Objects): OrganizationRelation[] {
  return objects.flatMap((o) => o.values.relations ?? []).filter((e) => e.kind === 'supervises' && e.from.kind === 'role' && e.to.kind === 'role');
}

// ---------- 停靠栏：岗位设置 ----------

/** 岗位设置一栏要的东西（Spec §3 停靠栏 · 岗位设置） */
export interface RolePanelView {
  roleId: string;
  name: string;
  /** 读不到这个岗位（组织里没有、也不是临时 Worker） */
  missing?: boolean;
  /** 临时 Worker：没有自己的组织对象和设置，只有运行控制和“收回” */
  worker: boolean;
  responsibility: string;
  /** 业务岗位才有业务规则 */
  business?: string;
  objectVersion: number;
  settingsVersion: number;
  settings: RoleSettings;
  /** 现在的状态，一句话 */
  state: string;
  paused: boolean;
  wakes: { id: string; time: string; repeat: string; prompt: string; active: boolean }[];
  revisions: { version: number; who: string; fields: string; what: 'object' | 'settings' }[];
  /** 装在这个岗位上的技能（设置里的 SkillRef：包 ID + 版本） */
  skills: string[];
  /** 这次登记过的账号（绑账号时选；接口查不到以前登记的，Chaunyzhang/rawdesk#7） */
  accounts: { accountRef: string; driverId: string }[];
  /** 本机登记的文件夹：装技能、选默认目录时从这里挑 */
  folders: FolderView[];
  /** 上级岗位 ID；空 = 没有上级 */
  supervisor: string;
  /** 能当它上级的：同一业务的岗位和公司直属岗位，不含自己和自己的下级 */
  supervisors: { id: string; name: string }[];
  /** 岗位自己的默认目录（refKey）；空 = 没设，跟业务的首选目录 */
  defaultRoot: string;
  /** 实际干活的目录：岗位默认目录 > 业务首选目录 > 公司办公目录 */
  workdir?: string;
  /** 放在哪个业务；空 = 公司直属 */
  businessId: string;
  /** 能放在哪：公司直属（id 空）+ 每个业务 */
  places: { id: string; name: string }[];
  permissionTags: string[];
  /** 会话开过没有：换个账号接手要有会话可接 */
  started: boolean;
  /** 定时的原始值（改的时候要） */
  wakeRules: { id: string; clock: string; repeat: Repeat; prompt: string; active: boolean }[];
  /** 循环：一轮做完自己接着来一轮 */
  loops: { id: string; prompt: string; active: boolean }[];
  /** 装在这个岗位上的技能：包 ID + 版本（更新、导出要） */
  skillRefs: { packageId: string; version: string }[];
  /** 这一轮正在跑的子 Agent；id 空 = 引擎还没分编号，停不了 */
  subagents: { key: string; id?: string; label: string }[];
  /** 读不出来的区块，一句人话 */
  errors: { wakes?: string; revisions?: string };
}

const states: Record<string, string> = {
  starting: '正在启动',
  inRound: '在干活',
  waitingOwner: '在等你',
  waitingCondition: '在等条件满足',
  idle: '空闲',
  released: '会话已放下',
  paused: '暂停了',
  terminated: '这一轮被中止了',
  needsReconciliation: '要核对上一轮',
};

const fieldNames: Record<string, string> = {
  displayName: '名字',
  responsibility: '职责',
  relations: '上下级',
  executionScope: '归属',
  permissionTags: '权限',
  roots: '工作目录',
  defaultRoot: '默认目录',
  office: '办公目录',
  settings: '设置',
  prompt: '提示词',
  soul: '性格',
  businessRules: '业务规则',
  configurations: 'Agent 配置',
  selectedConfiguration: '正在用的配置',
  skills: '技能',
};

const repeatText = (rule?: string) => (!rule ? '只一次' : repeats.find((r) => r.rule === rule)?.label ?? rule);

export function rolePanelView(w: World, roleId: string): RolePanelView {
  const objects = w.organization.companies[0]?.structure?.objects ?? [];
  const object = objects.find((o) => o.subject.kind === 'role' && o.subject.id === roleId);
  const worker = w.workers.workers.find((x) => x.worker.role.roleId === roleId);
  const occupancy = w.occupancy.get(roleId);
  const manage = w.manage;
  const dispatch = manage?.dispatch.get(roleId);
  const paused = dispatch?.paused ?? occupancy?.paused ?? false;
  const attempt = occupancy?.attempt?.state;
  const wake = manage?.wakes.get(roleId);
  const revisions = manage?.revisions.get(`role:${roleId}`) ?? [];
  const businessId = object?.values.executionScope?.businessId;
  const node = businessId === undefined ? undefined : objects.find((o) => o.subject.kind === 'node' && o.subject.id === businessId);
  const business = businessId === undefined ? undefined : node?.values.displayName ?? '未命名业务';
  const edges = supervision(objects);
  const below = new Set([roleId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const e of edges) {
      if (below.has(e.from.id) && !below.has(e.to.id)) {
        below.add(e.to.id);
        grew = true;
      }
    }
  }
  const temporary = new Set(w.workers.workers.map((x) => x.worker.role.roleId));
  const own = object?.values.defaultRoot;
  const where = own ?? node?.values.roots?.preferredRoot ?? objects.find((o) => o.subject.kind === 'company')?.values.office;
  return {
    roleId,
    name: roleName(w, roleId),
    ...(!object && !worker ? { missing: true } : {}),
    // 临时 Worker 也有自己的岗位对象，按 Worker 列表认
    worker: !!worker,
    responsibility: object?.values.responsibility ?? '',
    ...(business ? { business } : {}),
    objectVersion: object?.version ?? 0,
    settingsVersion: object?.settingsVersion ?? 0,
    settings: object?.settings ?? {},
    state: paused ? '派活暂停了' : attempt ? (states[attempt] ?? attempt) : '空闲',
    paused,
    wakes: (wake?.schedules ?? []).map((s) => ({
      id: s.rule.ruleId,
      time: s.rule.localTime.replace('T', ' ').slice(0, 16),
      repeat: repeatText(s.rule.recurrence),
      prompt: s.rule.prompt,
      active: s.active,
    })),
    revisions: [...revisions]
      .sort((a, b) => b.version - a.version)
      .map((r) => ({
        version: r.version,
        who: r.author.kind === 'owner' ? '老板' : roleName(w, r.author.subjectId),
        fields: r.changedFields.map((f) => fieldNames[f.split('.').at(-1) ?? f] ?? f).join('、') || '—',
        what: r.changedFields.some((f) => f.startsWith('settings')) ? 'settings' : 'object',
      })),
    skills: (object?.settings?.skills ?? []).map((k) => `${k.packageId} · ${k.version}`),
    folders: foldersOf(w),
    supervisor: edges.find((e) => e.to.id === roleId)?.from.id ?? '',
    supervisors: objects
      .filter((o) => o.subject.kind === 'role' && !o.archived && !temporary.has(o.subject.id) && !below.has(o.subject.id))
      .filter((o) => o.values.executionScope?.businessId === undefined || o.values.executionScope.businessId === businessId)
      .map((o) => ({ id: o.subject.id, name: o.values.displayName ?? o.subject.id })),
    defaultRoot: own ? refKey(own) : '',
    ...(where ? { workdir: pathOf(w, where) } : {}),
    accounts: (manage?.accounts ?? []).map((a) => ({ accountRef: a.accountRef, driverId: a.driverId })),
    businessId: businessId ?? '',
    places: [
      { id: '', name: '公司直属' },
      ...objects.filter((o) => o.subject.kind === 'node' && !o.archived).map((o) => ({ id: o.subject.id, name: o.values.displayName ?? '未命名业务' })),
    ],
    permissionTags: object?.values.permissionTags ?? [],
    started: (occupancy?.occupancyGeneration ?? 0) > 0,
    wakeRules: (wake?.schedules ?? []).map((s) => ({
      id: s.rule.ruleId,
      clock: s.rule.localTime.slice(11, 16),
      repeat: s.rule.recurrence ? (repeats.find((r) => r.rule === s.rule.recurrence)?.value ?? 'daily') : 'once',
      prompt: s.rule.prompt,
      active: s.active,
    })),
    loops: (wake?.loops ?? []).map((l) => ({ id: l.loop.loopId, prompt: l.loop.prompt ?? '', active: l.loop.active })),
    skillRefs: (object?.settings?.skills ?? []).map((k) => ({ packageId: k.packageId, version: k.version })),
    subagents: (manage?.live.get(roleId) ?? [])
      .filter((b) => b.kind === 'subagent')
      .map((b) => ({ key: b.subagentId ?? b.requestId, ...(b.subagentId ? { id: b.subagentId } : {}), label: b.subagentId ? b.subagentId.slice(0, 8) : '启动中' })),
    errors: {
      ...(manage?.errors.wakes ? { wakes: manage.errors.wakes } : {}),
      ...(manage?.errors.revisions ? { revisions: manage.errors.revisions } : {}),
    },
  };
}

// ---------- 设置弹窗（公司 / 这台电脑两组，Spec §3 设置弹窗） ----------

export interface SettingsView {
  rules: RuleView[];
  rawRules: World['rules']['rules'];
  runtime?: { build?: string; stage?: string; previous?: string };
  notifications?: { enabled: boolean; sound: boolean };
  folders: FolderView[];
  company: string;
  /** 公司办公目录（refKey）；空 = 没设 */
  office: string;
  /** 办公目录在这台电脑上的路径（不是本机登记的也能看到） */
  officePath?: string;
  accounts: { accountRef: string; driver: string; configRef: string; authMode: string }[];
  /** 设置 › 公司 › 用量：三种上限（打开这一节时才读） */
  usage: UsageView;
  errors: Partial<Record<'rules' | 'runtime' | 'notifications', string>>;
}

const stages: Record<string, string> = {
  idle: '没有在更新',
  building: '正在构建新版本',
  staged: '新版本准备好了',
  prepared: '新版本准备好了',
  handedOff: '正在切换',
  selected: '已选中新版本',
  activated: '新版本已启用',
  observing: '新版本观察中',
  healthy: '运行正常',
  failed: '更新失败',
  rolledBack: '已退回上一版',
};

export function settingsView(w: World): SettingsView {
  const objects = objectsOf(w);
  const company = objects.find((o) => o.subject.kind === 'company');
  const office = company?.values.office;
  const m = w.manage;
  const runtime = m?.runtime;
  return {
    rules: rulesView(w),
    rawRules: w.rules.rules,
    ...(runtime
      ? {
          runtime: {
            ...(runtime.build ? { build: runtime.build.slice(0, 7) } : {}),
            ...(runtime.stage ? { stage: stages[runtime.stage] ?? runtime.stage } : {}),
            ...(runtime.previous ? { previous: runtime.previous.slice(0, 7) } : {}),
          },
        }
      : {}),
    ...(m?.notifications ? { notifications: m.notifications.settings } : {}),
    folders: foldersOf(w),
    company: company?.values.displayName ?? '',
    office: office ? refKey(office) : '',
    ...(office ? { officePath: pathOf(w, office) } : {}),
    accounts: (m?.accounts ?? []).map((a) => ({ accountRef: a.accountRef, driver: a.driverId, configRef: a.configRef, authMode: a.authMode === 'apiKey' ? 'API 密钥' : '订阅' })),
    usage: usageView(w),
    errors: {
      ...(m?.errors.rules ? { rules: m.errors.rules } : {}),
      ...(m?.errors.runtime ? { runtime: m.errors.runtime } : {}),
      ...(m?.errors.notifications ? { notifications: m.errors.notifications } : {}),
    },
  };
}

// ---------- 业务设置弹窗（Spec §3 业务设置弹窗） ----------

export interface BusinessSettingsView {
  id: string;
  /** 业务名；预设新建的没有名字时是空的 */
  name: string;
  missing?: boolean;
  /** 业务对象的版本（改名、改工作目录时带上） */
  version: number;
  /** 业务的工作目录：可以几个，一个是首选（WorkspaceRoots） */
  roots: { key: string; path: string; preferred: boolean; ref: WorkspaceRef; kind: 'folder' | 'repository' }[];
  folders: FolderView[];
  grants: GrantView[];
  errors: { grants?: string };
}

export function businessSettingsView(w: World, id: string): BusinessSettingsView {
  const node = objectsOf(w).find((o) => o.subject.kind === 'node' && o.subject.id === id);
  const roots = node?.values.roots;
  const preferred = roots?.preferredRoot && refKey(roots.preferredRoot);
  const error = w.manage?.errors.grants;
  return {
    id,
    name: node?.values.displayName ?? '',
    ...(node ? {} : { missing: true }),
    version: node?.version ?? 0,
    // 引擎给旧业务补的目录可能没有引用，不列
    roots: (roots?.roots ?? []).filter((r) => r.workspace).map((r) => ({ key: refKey(r.workspace), path: pathOf(w, r.workspace), preferred: refKey(r.workspace) === preferred, ref: r.workspace, kind: r.kind })),
    folders: foldersOf(w),
    grants: grantsView(w, id),
    errors: error ? { grants: error } : {},
  };
}

// ---------- 用量（Spec §3 设置 · 公司 · 用量） ----------

export interface MoneyLine {
  /** 业务 ID 或账号引用；公司那一行是公司 ID */
  id: string;
  name: string;
  scope: 'company' | 'business' | 'account';
  /** 钱（百万分之一货币单位）或额度（订阅窗口，万分比） */
  unit: 'money' | 'percent';
  /** 订阅窗口的 ID（改账号上限要带） */
  windowId?: string;
  /** 已花（含更正），百万分之一货币单位 */
  used: number;
  /** 进行中占着的 */
  reserved: number;
  /** 上限；没有 = 不限 */
  limit?: number;
  currency: string;
}

export interface UsageView {
  company?: MoneyLine;
  businesses: MoneyLine[];
  accounts: MoneyLine[];
  error?: string;
}

type Balance = BudgetSnapshot<'wire'>['company'];

const line = (b: Balance, name: string, scope: MoneyLine['scope']): MoneyLine => ({
  id: b.scope.scopeId,
  name,
  scope,
  unit: b.scope.kind === 'accountWindow' ? 'percent' : 'money',
  ...(b.scope.windowId ? { windowId: b.scope.windowId } : {}),
  used: b.used + b.correction,
  reserved: b.reserved,
  ...(b.limit !== undefined ? { limit: b.limit } : {}),
  currency: b.scope.currency ?? 'USD',
});

export function usageView(w: World): UsageView {
  const m = w.manage;
  const objects = w.organization.companies[0]?.structure?.objects ?? [];
  const name = (id: string) => objects.find((o) => o.subject.kind === 'node' && o.subject.id === id)?.values.displayName ?? '未命名业务';
  const company = m?.budget?.company;
  return {
    ...(company ? { company: line(company, '整个公司', 'company') } : {}),
    businesses: [...(m?.businessBudgets ?? new Map<string, BudgetSnapshot<'wire'>>()).entries()].flatMap(([id, s]) => (s.business ? [line(s.business, name(id), 'business')] : [])),
    accounts: (m?.budget?.accountWindows ?? []).map((b) => line(b, b.scope.windowId ? `${b.scope.scopeId} · ${b.scope.windowId}` : b.scope.scopeId, 'account')),
    ...(m?.errors.budget ? { error: m.errors.budget } : {}),
  };
}

// ---------- 统计（只读，Spec §3 统计 · 小组件网格；形状照 UI 实验的 Analytics） ----------

export type StatsRange = 'today' | '7d' | '30d' | 'all';

export const statsRanges: readonly { value: StatsRange; label: string }[] = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: 'all', label: '全部' },
];

/** 一天：Token 分缓存 / 输入 / 输出，工作时长，估算花费（美元） */
export interface StatsDay {
  day: string;
  cacheTokens: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  workMs: number;
  cost: number;
}

export interface StatsView {
  range: StatsRange;
  daily: StatsDay[];
  /** 近一年，最早的在前 */
  activity: StatsDay[];
  /** 算力流向：业务 → 模型 */
  flows: { source: string; model: string; tokens: number }[];
  byProvider: { provider: string; cost: number }[];
  /** 星期一到星期天 × 24 小时 */
  hourly: number[][];
  ranking: { name: string; tokens: number; share: number; last14: number[] }[];
  totals: {
    totalTokens: number;
    cacheTokens: number;
    inputTokens: number;
    outputTokens: number;
    sessions: number;
    turns: number;
    workMs: number;
    cost: number;
    cacheShare: number | null;
    cacheSaved: number;
  };
  /** 上一段同样长的时间（“全部”没有） */
  prev: { totalTokens: number; cost: number; workMs: number; cacheShare: number | null } | null;
  /** 读不到的原因：引擎还没有汇总读取时界面画骨架、数字写“—”，不写 0（不是没花，是读不到） */
  missing?: string;
}

/**
 * 统计页要的数。引擎每轮记了 Token、模型、账号、时间（accounting），但还没有按时间范围汇总的读取（Spec §3 接口对照“统计”），
 * 先回一份空的、带 missing 的，页面照它画骨架；接上以后在这里换算。
 */
export function statsView(_w: World, range: StatsRange): StatsView {
  return {
    range,
    daily: [],
    activity: [],
    flows: [],
    byProvider: [],
    hourly: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0)),
    ranking: [],
    totals: { totalTokens: 0, cacheTokens: 0, inputTokens: 0, outputTokens: 0, sessions: 0, turns: 0, workMs: 0, cost: 0, cacheShare: null, cacheSaved: 0 },
    prev: null,
    missing: '引擎还没有按时间汇总的读取，接上后这里出数',
  };
}

// ---------- 架构（Spec §3 架构） ----------

/** 架构页上的一个岗位：和侧栏同一种行（Agent 图标、按上下级缩进） */
export interface OrgRole extends RoleView {
  depth: number;
  harness: string;
}

export interface OrgView {
  company: string | undefined;
  /** 公司直属岗位（CEO） */
  top: OrgRole[];
  businesses: { id: string; name: string | undefined; roles: OrgRole[] }[];
  /** 临时 Worker：挂在派它的岗位下（图标跟它的上级） */
  workers: (OrgRole & { parent: string })[];
  /** 每个岗位下一轮用的模型（次要色小字；没配置的空） */
  models: Record<string, string>;
  /** 能当 Worker 模板的岗位（spawnWorker 的 presetRoleKey 是组织里已有岗位的 ID） */
  templates: { id: string; name: string }[];
}

export function orgView(w: World): OrgView {
  const s = sidebarView(w);
  const roles = [...s.top, ...s.businesses.flatMap((b) => b.roles)];
  const nameOf = (id: string) => roles.find((r) => r.id === id)?.name ?? id;
  const harnessOf = (id: string) => roles.find((r) => r.id === id)?.harness ?? 'claude';
  const strip = ({ id, name, status, depth, harness }: RoleRow): OrgRole => ({ id, name, status, depth, harness });
  return {
    company: s.company,
    top: s.top.map(strip),
    businesses: s.businesses.map((b) => ({ id: b.id, name: b.name, roles: b.roles.map(strip) })),
    workers: w.workers.workers
      .filter((x) => !x.worker.archived)
      .map((x) => ({
        id: x.worker.role.roleId,
        name: x.displayName,
        status: agentStatus(x.occupancy, 0),
        depth: 0,
        harness: harnessOf(x.worker.parent.roleId),
        parent: nameOf(x.worker.parent.roleId),
      })),
    templates: roles.map((r) => ({ id: r.id, name: r.name })),
    models: Object.fromEntries(roles.map((r) => [r.id, modelOf(w, r.id).model?.model ?? ''])),
  };
}
