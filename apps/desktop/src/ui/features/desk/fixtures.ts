import { emptyManage } from './initial-state.js';
import type { MessageAttachment } from '@rawdesk/contracts/base';
import type { ApprovalCard, IrreversibleRule, RuleSet } from '@rawdesk/contracts/approval';
import type { CreatedOrganization, ExecutionScope, RegisteredWorkspaceRoot, Message, OrganizationObject, OrganizationRelation, OrganizationSnapshot, RoleAddress, SnapshotPosition } from '@rawdesk/contracts/base';
import type { MessageDeliveryState } from '@rawdesk/contracts/intervention';
import type { Entry, Timeline } from './timeline.js';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import type { GrantSnapshot, InboxItem, InboxSnapshot, SystemMessage } from '@rawdesk/contracts/owner';
import type { UsageRound } from '@rawdesk/contracts/accounting';
import type { BudgetSnapshot, OccupancyStatus, RoundAttemptState, RoundRef } from '@rawdesk/contracts/round';
import type { NotificationStatus, WakeStatus } from '@rawdesk/contracts/collaboration';
import type { LiveResource } from '@rawdesk/contracts/driver';
import type { Org, PluginScanError, RevisionSummary } from '@rawdesk/contracts/organization';
import type { AssignmentView, WorkerList } from '@rawdesk/contracts/work';
import type { PendingFile } from '../../shared/api/index.js';
import { filler } from './filler.js';
import { permissionMode } from './permission-modes.js';

/*
 * 三组测试数据（零 / 常规 / 超多），每个对象都是接口里的类型（@rawdesk/contracts，wire 视图），页面经 view.ts 换成要显示的样子。
 * 条数和每段字数按真实内容的形状估：岗位名 2–6 字、Worker 名 4–10 字、汇报一段 40–160 字、回复一段 20–200 字；
 * 组织照默认预设的样子：CEO 在公司级，其余岗位分属各个业务，业务里一个上级往下挂（接口里业务是组织结构的 node，岗位靠 executionScope.businessId 归到业务，上下级是 relations）。
 * 零：只有 CEO；常规：CEO + 两个业务共 5 个岗位、2 个临时 Worker；超多：8 个业务 40 个岗位、20 个 Worker（有一个岗位派了 6 个）、200 轮对话、一轮 60 件事、128 件待处理。
 * 组织里的名字用能读的：公司“一人公司”，业务是产品定义第 9 节的真事，岗位是默认预设的 CEO / Leader / PM / Worker（老板看不懂乱码占位）。
 * 其余文字内容是占位（filler），只有长度是真的；第 5 批换成真实文案。接口里没有的东西（时间、事情种类的清单）这里也不造，见 Spec §3“接口对照”。
 */

/** 固定种子的伪随机，保证截图稳定 */
function seeded(seed: number) {
  let s = seed;
  return (min: number, max: number) => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return min + (s % (max - min + 1));
  };
}

export const device = { deviceId: 'device-1', instanceId: 'instance-1' };
export const worldId = 'company-1';
export const company = { ...device, worldId };
export const role = (roleId: string): RoleAddress => ({ ...company, roleId });
export const workspace = { ownerDeviceId: 'device-1', rootId: 'root-1', relativePath: '.' };

export const position = (snapshotId: string): SnapshotPosition => ({
  complete: true,
  connectionGeneration: 1,
  filter: {},
  snapshotId,
  target: device,
  watermark: 1,
});

export const roundRef = (roleId: string, n: number): RoundRef => ({
  role: role(roleId),
  occupancyGeneration: 1,
  sessionId: `${roleId}-session`,
  roundId: `${roleId}-round-${n}`,
  attemptId: `${roleId}-attempt-${n}`,
});

/** 岗位状态的轮换：把接口里会出现的几种都摆进来（侧栏、页头的状态点按 view.ts 的规则归类） */
const stateCycle: readonly (RoundAttemptState | 'none')[] = ['none', 'inRound', 'inRound', 'idle', 'waitingOwner', 'paused', 'waitingCondition', 'needsReconciliation'];

export function occupancy(roleId: string, state: RoundAttemptState | 'none'): OccupancyStatus {
  const base = { role: role(roleId), commitSequence: 1, occupancyGeneration: 1 };
  if (state === 'none') return { ...base, paused: false };
  return {
    ...base,
    paused: state === 'paused',
    attempt: {
      state,
      binding: {
        round: roundRef(roleId, 1),
        execution: device,
        worldId,
        scope: 'world',
        relationVersion: 1,
        accountRef: 'account-1',
        accountConfigVersion: '1',
        accountWindowIds: [],
        model: 'model',
        driverVersion: '1',
        settingsVersion: '1',
        ruleVersion: 1,
        grantVersion: 1,
      },
    },
  };
}

// ---------- 对话：消息、投递、轮、轮里的每件事 ----------

const author = (roleId?: string) =>
  roleId ? { ...company, kind: 'role' as const, subjectId: roleId } : { ...company, kind: 'owner' as const, subjectId: 'owner' };

/** 公司库的提交序号：话和轮里的记录同一条序号、按发生先后递增（真引擎也是一个公司一条，见 sqlite-store writer）；插信读入的位置另记在时间线条目上 */
let commits = 0;
const commit = () => ++commits;

export function message(id: string, conversationId: string, body: string, to: string, from?: string): Message {
  return {
    messageId: id,
    conversationId,
    body,
    recipients: [role(to)],
    sender: author(from),
    memberVersion: 1,
    commandId: `${id}-command`,
    commitSequence: commit(),
    worldId,
    scope: 'world',
    workspace,
  };
}

export function item(round: RoundRef, n: number, kind: RoundActivityItem['activity']['kind'], body: string, extra: Partial<RoundActivityItem['activity']> = {}): RoundActivityItem {
  return {
    round,
    sourceId: `${round.roundId}-source-${n}`,
    recordId: `${round.roundId}-record-${n}`,
    holder: device,
    activity: { kind, ...extra },
    body,
    commitSequence: commit(),
  };
}

/** 一件事：工具调用（或命令、改文件、派子代理）+ 配对的结果；在途的最后一件还没有结果 */
const workKinds = [
  { kind: 'command', toolName: 'Bash' },
  { kind: 'fileChange', toolName: 'Edit' },
  { kind: 'toolCall', toolName: 'Grep' },
  { kind: 'subagent', toolName: 'Task' },
  { kind: 'backgroundTask', toolName: 'Bash' },
] as const;

export interface ChatWorld {
  /** 当前对话的岗位 */
  roleId: string;
  /** 真引擎还没读过这个人的对话（刚点开、空闲预读还没轮到他）：第一次读回来就没了。模拟引擎没有 */
  loading?: boolean;
  /** 首次读取失败或上次成功的对话尚未同步 */
  error?: string;
  timeline: Timeline;
  /** 历史页向前插入后，entryOrder 的索引仍只指向末尾的最新一页。 */
  latestPageSize?: number;
  deliveryStates?: Map<string, MessageDeliveryState>;
  paging?: boolean;
  paged?: boolean;
  /** 老板正在纠正的那件事（还没发出去，只是输入框里选中了它）：RoundActivityItem.sourceId */
  correcting?: string;
  /** 老板刚发出去、引擎数据里还没有的话（先显示、后确认，只有真引擎有；见 Sending） */
  sending?: Sending[];
  /** 就地连接（EngineOp role.connect）：pending = 正在登记、绑定；done = 这个窗口里已经连上（旧引擎的“缺账号”提醒不会自己撤，Chaunyzhang/rawdesk#11） */
  connect?: 'pending' | 'done';
  /** 在这个对话的“未连接”卡上点了登录（EngineOp agent.login）：pending = 等终端里登录完；done = 登录完、引擎已重新扫描 */
  login?: 'pending' | 'done';
  /** 在这个对话里让引擎重新扫描过几次本机 Agent（EngineOp agent.rescan）；变了页面就重读 */
  scans?: number;
}

/**
 * 先显示、后确认（老板 2026-12-06：“不是我摁完回车就弹出去”）：按回车就记一条，页面马上出气泡，再等引擎回执。
 * messageId、commandId 是界面自己生成的，引擎记下后同一个 messageId 出现在时间线里，这一条就去掉、气泡不重挂；
 * 回执报错时留着、标 failed，重试用同一个 commandId（引擎按重复命令处理，不会发两遍）。
 */
export interface Sending {
  recipient: RoleAddress;
  messageId: string;
  commandId: string;
  text: string;
  correctionOf?: string;
  failed?: boolean;
  /** 命令已收到回执，仍在等时间线接替本地气泡 */
  receipt?: 'accepted' | 'unconfirmed';
  /** 托盘里带上的文件：发送时先传给引擎；传上了记 attachments，重试不再传 */
  files?: PendingFile[];
  /** 首次调用发信命令前，按本草稿中的文件对象保存单文件回执。 */
  uploaded?: Map<PendingFile, MessageAttachment>;
  attachments?: MessageAttachment[];
  failReason?: string;
}

/** 演示引擎从一轮的记录产生有序快照，读入点由演示脚本指定。 */
export function sampleTimeline(views: RoundActivityView[], draft?: string): Timeline {
  const entries: Entry[] = [];
  for (const { items, round, state, latestProgress } of views) {
    entries.push({ kind: 'round', round, state, commitSequence: entries.length, ...(latestProgress && { latestProgress }) });
    for (const value of items) {
      const speech = value.activity.kind === 'speech' && !value.activity.parentToolCallId && !value.activity.taskId;
      entries.push({ kind: speech ? 'speech' : 'activity', value, commitSequence: entries.length });
    }
  }
  const last = views.at(-1);
  return { entries, position: position('timeline'), ...(last && draft !== undefined && { speechDraft: { roundId: last.round.roundId, sequence: 1, text: draft } }) };
}

export function reportTimeline(roleId: string, ref = roundRef(roleId, 1)): Timeline {
  const conversation = 'owner/' + roleId;
  const leader = '测试 Leader';
  const direct = 'direct/' + JSON.stringify([roleId, leader].sort());
  const cause = { causeKind: 'assignment' as const, causeId: 'test-assignment', threadId: 'ask-leader' };
  const ask = { ...message('ask-leader', direct, '请确认测试结果。', leader, roleId), ...cause,
    commitSequence: 6, round: ref, askStatus: 'answered' as const };
  const card = { ...inboxItem('report-question', 'decision', roleId, conversation, 'report-source', '需要附上测试明细吗？'),
    options: ['需要', '不用'], version: 2, questionState: 'pending' as const, releasedSequence: 9, round: ref };
  return { position: position('report'), entries: [
    { kind: 'message', commitSequence: 1, readRound: ref, readMode: 'start', status: 'consumed', value: { ...message('owner-question', conversation, '为啥没汇报给我？', roleId), commitSequence: 1 } },
    { kind: 'round', commitSequence: 2, round: ref, state: 'idle' },
    { kind: 'speech', commitSequence: 3, value: item(ref, 0, 'speech', '我去确认测试进度。') },
    { kind: 'activity', commitSequence: 4, value: item(ref, 1, 'toolCall', JSON.stringify({ itemId: card.itemId }), { toolName: 'inbox_ask', toolCallId: 'ask-card' }) },
    { kind: 'activity', commitSequence: 5, value: item(ref, 2, 'toolResult', '', { toolCallId: 'ask-card' }) },
    { kind: 'action', commitSequence: 6, action: 'ask', value: ask },
    { kind: 'message', commitSequence: 7, readRound: ref, readMode: 'insert', status: 'consumed',
      value: { ...message('delivery', direct, '测试通过，报告已提交。', roleId, leader), ...cause, commitSequence: 7, replyToMessageId: ask.messageId } },
    { kind: 'speech', commitSequence: 8, value: item(ref, 3, 'speech', '测试已完成，全部用例通过。') },
    { kind: 'card', commitSequence: 9, value: card },
  ] };
}

function chatWorld(roleId: string, count: number, seed: number, maxWork: number, live: boolean, approvals: Map<string, ApprovalCard>, items: InboxItem[], superior?: string): ChatWorld {
  const r = seeded(seed);
  const conversationId = `${roleId}-chat`;
  const entries: Entry[] = [];
  let correcting: string | undefined;
  for (let i = 0; i < count; i++) {
    const ref = roundRef(roleId, i + 2);
    const isLive = live && i === count - 1;
    // 开头的话：第 6 轮起每 6 轮有一轮是 Agent 自己醒来（没有话）；有的轮好几句一起进；偶尔是上级岗位发来的
    const asks = i % 6 === 5 ? 0 : i % 5 === 3 ? 2 : 1;
    for (let k = 0; k < asks; k++) {
      const id = `${ref.roundId}-ask-${k}`;
      const from = superior && i % 7 === 4 && k === 0 ? superior : undefined;
      entries.push({ kind: 'message', commitSequence: entries.length, readRound: ref, readMode: 'start', status: 'consumed',
        value: message(id, conversationId, filler(k === 0 ? r(6, 120) : r(4, 30), i * 17 + k), roleId, from) });
    }
    // 这轮做的事
    const work = r(0, maxWork);
    const list: RoundActivityItem[] = [];
    let n = 0;
    for (let w = 0; w < work; w++) {
      const kind = workKinds[(w + i) % workKinds.length] ?? workKinds[0];
      const callId = `${ref.roundId}-call-${w}`;
      list.push(item(ref, n++, kind.kind, filler(6 + ((w * 7 + i) % 14), i * 17 + w), { toolName: kind.toolName, toolCallId: callId }));
      const pending = isLive && w === work - 1;
      if (!pending) list.push(item(ref, n++, 'toolResult', '', { toolCallId: callId, ...(w % 9 === 4 ? { isError: true } : {}) }));
    }
    // 回复（Agent 说的话）
    const reply = Array.from({ length: r(1, 3) }, () => r(20, 200));
    reply.forEach((chars, p) => list.push(item(ref, n++, 'speech', filler(chars, i * 17 + p * 13))));
    const lastCall = list.findLast((x) => x.activity.toolCallId && x.activity.kind !== 'toolResult');
    const page = sampleTimeline([{
      round: ref,
      state: isLive ? 'inRound' : i % 50 === 17 ? 'terminated' : 'idle',
      items: list,
      unavailable: i % 11 === 6 ? [{ field: 'toolResult', reason: '厂商未提供' }] : [],
      ...(isLive && lastCall?.activity.toolCallId ? { latestProgress: [{ toolCallId: lastCall.activity.toolCallId, sourceSequence: 1, body: filler(24, i) }] } : {}),
    }]);
    for (const entry of page.entries) entries.push({ ...entry, commitSequence: entries.length });
    if (isLive && lastCall && maxWork > 20) correcting = lastCall.sourceId;
    // 这轮要拍板的卡：早先的轮都已经拍过板
    if (i % 4 === 2) {
      const pick = (i / 4) | 0;
      const card = approvalCard(`${ref.roundId}-action`, roleId, conversationId, ref, seed + i, pick % 3 === 0 ? 'approved' : pick % 3 === 1 ? 'rejected' : 'expired', pick % 2 === 0 ? 6 : r(0, 4));
      approvals.set(card.approval.itemId, card);
      items.push(inboxItem(card.approval.itemId, 'approval', roleId, conversationId, card.action.binding.actionId, card.report ?? '', 'resolved'));
    }
  }
  // 老板在 Agent 干活时插的话：还排在队里，没进当前这一轮
  if (live) {
    const id = `${roleId}-queued`;
    entries.push({ kind: 'message', status: 'pending', commitSequence: entries.length, value: message(id, conversationId, filler(18, seed), roleId) });
  }
  return {
    roleId,
    timeline: { entries, position: position(conversationId) },
    ...(correcting ? { correcting } : {}),
  };
}

// ---------- 找老板的事：收件箱条目 + 批准类的卡 ----------

/** 测试条目的创建时间：按条目 ID 定一个 2 分钟到 9 天前之间的时刻，截图稳定，“刚刚 / 分钟 / 小时 / 昨天 / 天 / 日期”几种写法都出现 */
const agoOf = (itemId: string) => {
  let h = 0;
  for (const c of itemId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (2 + (h % (9 * 24 * 60))) * 60_000;
};

export function inboxItem(itemId: string, kind: string, roleId: string, conversationId: string, sourceId: string, body: string, status: InboxItem['status'] = 'open', createdAtMs = now - agoOf(itemId)): InboxItem {
  return { itemId, kind, sourceRole: role(roleId), conversationId, sourceId, body, status, visibility: 'world', worldId, scope: 'world', createdAtMs };
}

function approvalCard(actionId: string, roleId: string, conversationId: string, ref: RoundRef, seed: number, outcome: 'pending' | 'approved' | 'rejected' | 'expired', options: number): ApprovalCard {
  const r = seeded(seed);
  const report = Array.from({ length: r(1, 3) }, (_, p) => filler(r(40, 160), seed + p * 11)).join('\n\n');
  const approvalId = `${actionId}-approval`;
  const decided = outcome === 'approved' || outcome === 'rejected';
  return {
    version: 1,
    report,
    options: Array.from({ length: options }, (_, k) => filler(2 + ((seed + k) % 4), seed + k * 5)),
    round: ref,
    approval: { approvalId, actionId, itemId: `${actionId}-item`, state: outcome },
    action: {
      bindingDigest: '0'.repeat(64),
      coverage: [],
      binding: {
        actionId,
        worldId,
        scope: 'world',
        execution: device,
        mailbox: { role: role(roleId), conversationId, messageId: `${actionId}-mail` },
        operation: 'pullRequest.merge',
        parameterDigest: '0'.repeat(64),
        request: { kind: 'session', connectionId: 'connection-1', requestId: `${actionId}-request` },
        target: { kind: 'pullRequestMerge', pullRequest: { repository: filler(r(6, 24), seed), number: r(1, 4000) }, headSha: 'a'.repeat(40), strategy: 'squash', targetBranch: 'main' },
        originalAction: {
          sourceId: `${actionId}-source`,
          commandId: `${actionId}-command`,
          causeId: `${actionId}-cause`,
          holder: device,
          round: ref,
          settingsVersion: '1',
          originalRef: `${actionId}-original`,
          worldId,
          scope: 'world',
        },
        grantVersion: 1,
        ruleVersion: 1,
        expiresAtMs: now + r(10, 600) * 60_000,
      },
    },
    ...(decided
      ? {
          decision: { decisionId: `${actionId}-decision`, approvalId, actionId, outcome, ...(outcome === 'rejected' ? { reason: filler(r(8, 40), seed) } : {}) },
          ...(outcome === 'approved' ? { result: { actionId, state: 'confirmed' as const, resultCommit: 'b'.repeat(40) } } : {}),
        }
      : {}),
  };
}

/** 非批准类的事情种类。接口里 kind 是自由字符串、没有清单（Spec §3 接口缺），这几种是按产品文档 Atom-64、Atom-13 先猜的 */
export const otherKinds = ['material', 'decision', 'budget.alert', 'execution.ACCOUNT_LOGIN_REQUIRED', 'question', 'execution.VENDOR_ERROR'] as const;

/** 截图要稳定，“现在”是固定的 */
export const now = Date.UTC(2026, 11, 4, 4, 0);

// ---------- 设置 ----------

const rules = (count: number): RuleSet => ({
  version: 1,
  rules: Array.from(
    { length: count },
    (_, i): IrreversibleRule => ({
      ruleId: `rule-${i}`,
      operation: ['pullRequest.merge', 'git.push', 'release.publish', 'payment.send'][i % 4] ?? 'git.push',
      ...(i % 3 !== 2 ? { repository: filler(6 + (i % 5) * 3, i * 7) } : {}),
      ...(i % 2 === 0 ? { targetBranch: 'main' } : {}),
    }),
  ),
});

const grants = (count: number): GrantSnapshot => ({
  position: position('grants'),
  grants: Array.from({ length: count }, (_, i) => ({
    version: 1 + (i % 3),
    grant: { scope: 'node', worldId, scopeId: 'business-1', execution: device, credentialRef: filler(6 + (i % 4) * 4, i * 11), granted: i % 3 !== 1 },
  })),
});

// ---------- 停靠栏：派单与交货 ----------

function assignment(roleId: string, workerId: string, conversationId: string): AssignmentView {
  const assignmentId = 'assignment-1';
  const origin = { role: role(roleId), conversationId, messageId: 'assignment-1-mail' };
  const participant = { role: role(workerId), occupancyGeneration: 1 };
  return {
    version: 3,
    assignment: { assignmentId, dispatchCommandId: 'assignment-1-command', origin, workspace, offeredTo: role(workerId), worldId, scope: 'world' },
    claim: { assignmentId, claimant: participant, commandId: 'claim-1', claimVersion: 2 },
    worktrees: [],
    deliveries: Array.from({ length: 3 }, (_, i) => ({
      artifacts: [],
      message: message(`delivery-${i}-mail`, conversationId, filler(8 + i * 2, i * 3), roleId, workerId),
      delivery: {
        deliveryId: `delivery-${i}`,
        assignmentId,
        commandId: `delivery-${i}-command`,
        sender: participant,
        initiator: author(workerId),
        mail: { role: role(roleId), conversationId, messageId: `delivery-${i}-mail` },
        artifacts: [],
        reported: i === 2 ? { pullRequest: { repository: filler(10, 2), number: 128 } } : { commit: 'c'.repeat(40), tests: [{ command: 'pnpm test', result: 'passed' }] },
      },
    })),
  };
}

// ---------- 用量、架构：照 UI 实验做时再换成接口（Spec §3）----------

export interface OrgShape {
  /** 每组：组长 + 组员个数 */
  groups: { members: number }[];
  /** 正在跑的临时 Worker */
  workers: number;
}

// ---------- 三组 ----------

/**
 * agents.bindings 里一个岗位的 Agent：用哪家、哪个登录、什么模型和思考强度、什么权限模式。
 * 引擎把这些都放在岗位的 Agent 绑定上（岗位设置里不再存），改的时候用 occupancy.selectAgent 一次交齐
 */
export interface AgentSeat {
  bindingVersion: number;
  occupancyGeneration: number;
  scope: ExecutionScope;
  /** 选的哪家 Agent（driverId）；还没选的没有 */
  driverId?: string;
  /** 用这家 Agent 的哪个登录（引擎登记的 accountRef）；读不到的没有 */
  loginRef?: string;
  /** 模型；没有 = 跟 Agent 默认 */
  model?: string;
  /** 思考强度；没有 = 跟 Agent 默认 */
  reasoningEffort?: string;
  /** Agent 自己的权限模式；没选（Agent 照它原来的设置跑，它要确认的事 RawDesk 自动同意）的没有 */
  permissionMode?: string;
}

/**
 * Agent 自己的一种权限模式（agents.list 里那家 Agent 的模型表 permissionModes）：Claude Code 的 Default、Plan……
 * asks = 这个模式下 Agent 做某些事前会先问，问题作为审批卡交给老板
 */
export interface PermissionMode {
  mode: string;
  name: string;
  description?: string;
  asks: boolean;
  isDefault?: boolean;
}

/** Claude Code 报的权限模式（照 driver-claude 的 permission-modes.ts） */
const claudeModes: PermissionMode[] = [
  { mode: 'default', asks: true, isDefault: true },
  { mode: 'acceptEdits', asks: true },
  { mode: 'plan', asks: true },
  { mode: 'auto', asks: true },
  { mode: 'dontAsk', asks: false },
  { mode: 'bypassPermissions', asks: false },
].map((mode) => permissionMode('claude', mode));

export type AgentSource = 'missing' | 'legacy' | 'explicit' | 'unavailable' | 'suspectedIdentityChange';

export interface World {
  organization: OrganizationSnapshot;
  /** 每个岗位、Worker 的 occupancy.status（接口要一个一个查） */
  occupancy: Map<string, OccupancyStatus>;
  /** 仅在本机守护确认该次启动仍在排队时记录。 */
  waitingLaunch?: { attemptId: string; launchId: string };
  /**
   * 每个岗位选的 Agent 从哪来（agents.bindings 的 source）：missing = 还没选 Agent，unavailable = 选的那家这台机器上用不了；
   * 没读到（模拟引擎、旧数据）就没有这一项
   */
  agents?: Map<string, AgentSource>;
  bindingFailed?: boolean;
  /** 每个岗位的 Agent 绑定（agents.bindings）：换 Agent、换账号的命令要带 bindingVersion（契约要求 expectedVersion），在岗代次、范围也以它为准 */
  seats?: Map<string, AgentSeat>;
  /** 每家 Agent 能选的权限模式（agents.list），按 driverId；目录未返回时显示绑定值，暂不开放切换 */
  permissionModes?: Map<string, PermissionMode[]>;
  workers: WorkerList;
  inbox: InboxSnapshot;
  /** 引擎自己发给老板的系统消息（system.messages：报错、提醒、通知），独立于“找老板的事”（老板 2026-12-06） */
  systemMessages?: SystemMessage[];
  /** approvals.read 的结果，按收件箱条目 ID */
  approvals: Map<string, ApprovalCard>;
  deciding?: Set<string>;
  handoffNotices?: Map<string, import('./summary-handoff.js').HandoffNotice>;
  chat: ChatWorld;
  /** 停靠栏“派单与交货”看的那一单：当前岗位最近一单，没有就空着 */
  assignment?: AssignmentView;
  /** 对话里派出去的单子现在怎么样了（assignments.read），按单号：工作现场“派单给 X”那一行带的状态 */
  dispatches?: Map<string, AssignmentView>;
  /** 派单后已观察到目标岗位开过工的单号（开过工以后以实时状态为准，不再沿用派单回执里的旧未就绪原因） */
  dispatchesWorked?: Set<string>;
  /** 首次见到该派单时目标岗位已有的 attemptId（null 表示当时未开过轮），用于区分派单前的旧轮与派单后新开的轮 */
  dispatchBaselines?: Map<string, string | null>;
  rules: RuleSet;
  grants: GrantSnapshot;
  org: OrgShape;
  /** “现在”：算还剩多久、多久前。测试数据固定（截图稳定），真引擎每读一遍换成当下 */
  now: number;
  /** 岗位设置、设置、用量要的读数：真引擎打开对应地方时才读；模拟引擎给一份样子 */
  manage?: ManageData;
}

/** 模板里声明的一种层种类（来自 templates.list） */
export interface TemplateNodeKindInfo {
  kind: string;
  displayName?: string;
  carriesBudget: boolean;
  carriesCredentials: boolean;
  /** 允许挂在哪些父层下面："org" 表示直接挂在组织下，或别的层种类名 */
  parents?: string[];
}

/** 模板里声明的一种岗位种类（来自 templates.list） */
export interface TemplateRoleKindInfo {
  kind: string;
  displayName: string;
  responsibility: string;
  /** 允许放在哪些层种类里，或 "org"（直接挂在组织下） */
  placedIn: string[];
  terminal: boolean;
}

/** 模板里声明的一条上下级规则（来自 templates.list） */
export interface TemplateHierarchyRule {
  from: string;
  to: string;
  responsibility?: string;
}

/** 可用组织模板（来自 tools.call 的 templates.list） */
export interface TemplateInfo {
  id: string;
  version: string;
  name: string;
  description: string;
  readme: string;
  defaultName: string;
  nodeKinds: TemplateNodeKindInfo[];
  roleKinds?: TemplateRoleKindInfo[];
  hierarchy?: TemplateHierarchyRule[];
  hierarchyLinkKinds?: string[];
  defaultHelperRole?: string;
}

/** 组织图里的岗位树节点（来自 tools.call 的 templates.orgChart） */
export interface OrgChartRoleNode {
  roleId: string;
  displayName: string;
  kind?: string;
  nodeId?: string;
  responsibility?: string;
  executionScope?: { scope: 'world' | 'node'; worldId: string; scopeId?: string };
  terminal?: boolean;
  archived: boolean;
  children: OrgChartRoleNode[];
}

/** 一个组织的组织图返回数据（来自 tools.call 的 templates.orgChart） */
export interface OrgChartData {
  templateInstalled: boolean;
  org: { id: string; displayName: string; plugin?: { id: string; version: string }; archived: boolean };
  templateId: string | null;
  hierarchyLinkKinds: string[];
  trees: OrgChartRoleNode[];
  nodes: {
    id: string;
    displayName: string;
    orgId?: string;
    parentId?: string;
    kind: string;
    carriesBudget: boolean;
    carriesCredentials: boolean;
    responsibility?: string;
    rules?: string;
    executionScope?: { scope: 'world' | 'node'; worldId: string; scopeId?: string };
    archived: boolean;
  }[];
  roles?: {
    id: string;
    displayName: string;
    orgId?: string;
    kind?: string;
    nodeId?: string;
    executionScope?: { scope: 'world' | 'node'; worldId: string; scopeId?: string };
    responsibility?: string;
    permissionTags?: string[];
    defaultHelperRoleId?: string;
    terminal?: boolean;
    archived: boolean;
  }[];
  otherLinks: OrganizationRelation[];
}

/** 设置里的模板插件项（来自 plugins.list 合并已装和已卸预装） */
export interface TemplatePluginItem {
  id: string;
  version: string;
  name: string;
  description: string;
  kind: 'template' | 'module';
  source: 'preinstalled' | 'user';
  status: 'available' | 'unavailable' | 'uninstalled';
  reason?: string;
  location?: string;
  missingRequires?: string[];
}

/** 管理类读数（老板 2026-12-05：引擎支持的能力都要有界面可以操作） */
export interface ManageData {
  /** occupancy.dispatchStatus：派活暂停没有，按岗位 */
  dispatch: Map<string, { paused: boolean; version: number }>;
  /** wakeups.status：定时，按岗位 */
  wakes: Map<string, WakeStatus>;
  /** revisions.list：改动历史，按“kind:id” */
  revisions: Map<string, RevisionSummary[]>;
  /** runtime.updateStatus（经主进程） */
  runtime?: { desktop?: string; instance?: string; build?: string; stage?: string; updateId?: string; previous?: string };
  /** notifications.status */
  notifications?: NotificationStatus;
  /** 这台机器上登记过的工作目录（主进程 organization:folders） */
  folders: RegisteredWorkspaceRoot[];
  /** budget.read：世界一份，节点各一份 */
  budget?: BudgetSnapshot;
  businessBudgets: Map<string, BudgetSnapshot>;
  /** budget.usageHistory：统计页开着时读，近一年（“全部”不设起点）每一轮的用量；fromMs 是这次读的起点 */
  usage?: { rounds: UsageRound[]; fromMs?: number };
  /** 这次登记过的账号（接口查不到已登记的账号，Chaunyzhang/rawdesk#7） */
  accounts: { accountRef: string; driverId: string; configRef: string; authMode: string }[];
  /** agents.accountSettings：额度用完自动换账号的开关和各家账号（agy 是存下来的多个登录）；设置开着 Agent 登录时读 */
  accountSettings?: AccountSettings;
  /** occupancy.recoveryStatus 的 blockers：这一轮还活着的资源（子 Agent 要从这里拿编号和父轮），按岗位 */
  live: Map<string, LiveResource[]>;
  /** 可用组织模板（tools.call templates.list）；undefined 表示尚未加载 */
  templates?: TemplateInfo[];
  /** 插件列表（plugins.list，含已卸载的预装插件）；undefined 表示尚未加载 */
  plugins?: TemplatePluginItem[];
  /** 插件目录扫描错误 */
  pluginErrors: PluginScanError[];
  /** 各组织的组织图（tools.call templates.orgChart），按 orgId */
  orgCharts: Map<string, OrgChartData>;
  /** 读不出来的原因（一句人话），按区块 */
  errors: Partial<Record<'accounts' | 'rules' | 'grants' | 'budget' | 'usage' | 'runtime' | 'notifications' | 'wakes' | 'revisions' | 'plugins' | 'templates', string>>;
}

/** 引擎 agents.accountSettings 的结果（引擎 #73） */
export interface AccountSettings {
  automaticAccountSwitching: boolean;
  accounts: { driverId: string; id: string; paused: boolean; configRef?: string; email?: string; current?: boolean }[];
}

export { emptyManage } from './initial-state.js';

/** 业务名：前三个是产品定义第 9 节的三件真事，后面的给超多那组测数量和截断 */
const businessNames = ['网站', '企业订单', '平台改进', '跨境电商独立站的投放与运营', '客服', '内容', '招聘', '财务'];

interface Amount {
  /** 每个业务的岗位数；空 = 只有公司级的 CEO */
  businesses: number[];
  workers: number;
  /** 前几个 Worker 都由同一个岗位派（测每个岗位下的容量），其余分散 */
  crowd: number;
  rounds: number;
  maxWork: number;
  pending: number;
  resolved: number;
  rules: number;
  seed: number;
}

function world(a: Amount, org: OrgShape): World {
  const r = seeded(a.seed);
  // 组织：CEO 管每个业务的头一个岗位；业务里单数位的岗位归头一个管，双数位的归它前一个管（默认预设 Leader → PM → Worker 那样往下挂）
  const plan = [
    { id: 'ceo', business: undefined as string | undefined, boss: undefined as string | undefined },
    ...a.businesses.flatMap((count, b) =>
      Array.from({ length: count }, (_, j) => ({
        id: `b${b}-r${j}`,
        business: `business-${b}`,
        boss: j === 0 ? 'ceo' : j % 2 === 1 ? `b${b}-r0` : `b${b}-r${j - 1}`,
      })),
    ),
  ];
  const solo = plan.length === 1;
  // 岗位名照默认预设：业务的头一个是 Leader，单数位 PM，双数位 Worker；同一业务里重名的加序号；超多那组有一个超长名字测截断
  const named = new Map<string, number>();
  const roleName = (x: (typeof plan)[number]) => {
    if (!x.business) return 'RAW';
    if (x.id === 'b0-r3' && a.businesses.length > 4) return '前端与设计系统 PM（负责落地页和组件库）';
    const j = Number(x.id.split('-r')[1]);
    const base = j === 0 ? 'Leader' : j % 2 === 1 ? 'PM' : 'Worker';
    const n = (named.get(`${x.business}:${base}`) ?? 0) + 1;
    named.set(`${x.business}:${base}`, n);
    return n === 1 ? base : `${base} ${n}`;
  };
  /** 各岗位选用的 Agent，轮着配，好让头像几家标志都露一下 */
  const harnessCycle = ['claude', 'claude', 'codex', 'opencode', 'codex', 'opencode'];
  const roles = plan.map((x, i) => ({
    ...x,
    address: role(x.id),
    displayName: roleName(x),
    state: solo ? ('none' as const) : (stateCycle[i % stateCycle.length] ?? 'none'),
  }));
  const occupancyMap = new Map(roles.map((x) => [x.address.roleId, occupancy(x.address.roleId, x.state)]));
  const orgs: Org[] = a.businesses.map((_, b) => ({
    id: `org-${b}`,
    displayName: businessNames[b] ?? `组织 ${b + 1}`,
    plugin: { id: 'template-company', version: '0.1.0' },
    revision: 1,
    archived: false,
  }));
  const orgByNode = new Map(a.businesses.map((_, b) => [`business-${b}`, `org-${b}`]));
  const relations: OrganizationRelation[] = roles.flatMap((x) => {
    if (!x.boss) return [];
    const orgId = x.business ? orgByNode.get(x.business) : undefined;
    return [{ relationId: `link:${x.boss}:${x.id}`, ...(orgId ? { orgId } : {}), kind: 'link', from: { kind: 'role', id: x.boss }, to: { kind: 'role', id: x.id } }];
  });
  const objects: OrganizationObject[] = [
    { subject: { kind: 'world', id: worldId }, version: 1, archived: false, values: { displayName: '我的世界', executionScope: { scope: 'world', worldId }, relations: relations.filter((e) => !e.orgId) } },
    ...orgs.map((o): OrganizationObject => ({
      subject: { kind: 'org', id: o.id },
      version: 1,
      archived: false,
      values: { displayName: o.displayName, relations: relations.filter((e) => e.orgId === o.id) },
    })),
    ...a.businesses.map((_, b): OrganizationObject => ({
      subject: { kind: 'node', id: `business-${b}` },
      version: 1,
      archived: false,
      orgId: `org-${b}`,
      kind: 'business',
      carriesBudget: true,
      carriesCredentials: true,
      values: { displayName: businessNames[b] ?? `节点 ${b + 1}`, executionScope: { scope: 'node', worldId, scopeId: `business-${b}` } },
    })),
    ...roles.map((x): OrganizationObject => {
      const orgId = x.business ? orgByNode.get(x.business) : undefined;
      const orgRoles = x.business ? roles.filter((r) => r.business === x.business) : [];
      const defaultHelperRoleId = orgRoles.at(-1)?.id;
      return {
        subject: { kind: 'role', id: x.id },
        version: 1,
        archived: false,
        ...(orgId ? { orgId } : {}),
        settings: {
          selectedConfiguration: 'daily',
          configurations: [{ name: 'daily' }],
          ...(defaultHelperRoleId ? { defaultHelperRoleId } : {}),
        },
        values: {
          displayName: x.displayName,
          executionScope: x.business ? { scope: 'node', worldId, scopeId: x.business } : { scope: 'world', worldId },
        },
      };
    }),
  ];

  const created: CreatedOrganization = {
    world: company,
    version: 1,
    workspace,
    roles: roles.map(({ address, displayName }) => ({ address, displayName })),
    structure: { orgs, objects },
  };
  const dispatcher = (i: number) =>
    roles.length === 1 ? 'ceo' : i < a.crowd ? (roles[1]?.id ?? 'ceo') : (roles[2 + (((i - a.crowd) * 3) % Math.max(1, roles.length - 2))]?.id ?? 'ceo');

  const workers: WorkerList = {
    position: position('workers'),
    workers: Array.from({ length: a.workers }, (_, i) => {
      const id = `worker-${i}`;
      const state = stateCycle[(i + 3) % stateCycle.length] ?? 'none';
      const status = occupancy(id, state);
      occupancyMap.set(id, status);
      return {
        displayName: `临时 Worker ${i + 1}`,
        conversationId: `${id}-chat`,
        occupancy: status,
        worker: { role: role(id), initiatorRole: role(dispatcher(i)), commandId: `${id}-spawn`, baseRoleId: roles.at(-1)?.id ?? 'ceo', archived: false, version: 1, worldId, scope: 'world' },
      };
    }),
  };

  // 当前对话：常规、超多是第一个在干活的岗位；零数据只有 CEO
  const current = roles.find((x) => x.state === 'inRound')?.address.roleId ?? 'ceo';
  const approvals = new Map<string, ApprovalCard>();
  const items: InboxItem[] = [];
  const chat = chatWorld(current, a.rounds, a.seed + 3, a.maxWork, a.rounds > 0, approvals, items, current === 'ceo' ? undefined : 'ceo');
  // 派单那句话在派单岗位自己的对话里（停靠栏的“派了什么”读它）
  const first = chat.timeline.entries.find(e => e.kind === 'round');
  if (first) chat.timeline.entries.splice(chat.timeline.entries.indexOf(first) + 1, 0, {
    kind: 'action', action: 'dispatch', commitSequence: first.commitSequence,
    value: { ...message('assignment-1-mail', `${current}-chat`, filler(120, 4), workers.workers[0]?.worker.role.roleId ?? current, current), round: first.round },
  });

  // 待处理：来自“等老板”的岗位，批准类和其他种类轮流
  const waiting = roles.filter((x) => x.state === 'waitingOwner').map((x) => x.address.roleId);
  for (let i = 0; i < a.pending; i++) {
    const from = waiting[i % waiting.length] ?? 'ceo';
    const conversationId = `${from}-chat`;
    const id = `pending-${i}`;
    if (i % 3 === 1) {
      const card = approvalCard(`${id}-action`, from, conversationId, roundRef(from, 1), a.seed + i * 19, 'pending', i % 5 === 1 ? 6 : r(0, 4));
      approvals.set(card.approval.itemId, card);
      items.push(inboxItem(card.approval.itemId, 'approval', from, conversationId, card.action.binding.actionId, card.report ?? ''));
    } else {
      const body = Array.from({ length: r(1, 3) }, (_, p) => filler(r(40, 160), i * 19 + p * 11)).join('\n\n');
      items.push(inboxItem(`${id}-item`, otherKinds[i % otherKinds.length] ?? 'material', from, conversationId, `${id}-source`, body));
    }
  }
  for (let i = 0; i < a.resolved; i++) items.push(inboxItem(`resolved-${i}`, 'material', 'ceo', 'ceo-chat', `resolved-${i}-source`, filler(40, i), 'resolved'));

  // 岗位用的 Agent 在 Agent 绑定上（agents.bindings），岗位设置里不存
  const seats = new Map<string, AgentSeat>(
    roles.map((x, i) => [
      x.id,
      { bindingVersion: 1, occupancyGeneration: x.state === 'none' ? 0 : 1, scope: x.business ? { scope: 'node', worldId, scopeId: x.business } : { scope: 'world', worldId }, driverId: harnessCycle[i % harnessCycle.length] ?? 'claude', loginRef: `login-${i % 2}`, model: 'default' },
    ]),
  );

  return {
    now,
    organization: { worlds: [created] },
    occupancy: occupancyMap,
    seats,
    permissionModes: new Map([['claude', claudeModes]]),
    workers,
    inbox: { items, position: position('inbox') },
    approvals,
    chat,
    assignment: assignment(current, workers.workers[0]?.worker.role.roleId ?? 'worker-0', `${current}-chat`),
    rules: rules(a.rules),
    grants: grants(a.rules),
    org,
  };
}

export const sampleTemplates: TemplateInfo[] = [
  {
    id: 'template-company',
    version: '0.1.0',
    name: '公司模板',
    description: '按业务、部门与 Leader / PM / Worker 协作的公司组织模板。',
    readme: '按经典公司架构规定组织规矩：建出空组织后，按「业务 → 部门」层种类与「Leader（放业务）→ PM（放部门）→ Worker（放部门）」岗位种类按需添加，上下级与默认帮手按模板自动连接。',
    defaultName: '公司',
    nodeKinds: [
      { kind: 'business', displayName: '业务', carriesBudget: true, carriesCredentials: true, parents: ['org'] },
      { kind: 'department', displayName: '部门', carriesBudget: false, carriesCredentials: false, parents: ['business'] },
    ],
    roleKinds: [
      { kind: 'leader', displayName: 'Leader', responsibility: '对本业务的结果负责，把需求交给相应部门，汇总进展。', placedIn: ['business'], terminal: false },
      { kind: 'pm', displayName: 'PM', responsibility: '在业务和部门内把需求分解为具体任务并组织执行交付。', placedIn: ['department'], terminal: false },
      { kind: 'worker', displayName: 'Worker', responsibility: '按任务单完成具体交付。', placedIn: ['department'], terminal: true },
    ],
    hierarchy: [
      { from: 'raw', to: 'leader', responsibility: '协调业务目标与进展汇报' },
      { from: 'leader', to: 'pm', responsibility: '分解业务需求并组织交付' },
      { from: 'pm', to: 'worker', responsibility: '执行具体任务并提交成果' },
    ],
    hierarchyLinkKinds: ['link'],
    defaultHelperRole: 'worker',
  },
];

export const samplePlugins: TemplatePluginItem[] = [
  {
    id: 'template-company',
    version: '0.1.0',
    name: '公司模板',
    description: '按业务、部门与 Leader / PM / Worker 协作的公司组织模板。',
    kind: 'template',
    source: 'preinstalled',
    status: 'available',
  },
  {
    id: 'template-studio-broken',
    version: '0.1.0',
    name: '工作室模板（示例）',
    description: '演示不可用状态的用户模板插件。',
    kind: 'template',
    source: 'user',
    status: 'unavailable',
    reason: '缺少所需接口：template-runner@2。',
    location: 'plugin.json.requires',
    missingRequires: ['template-runner@2'],
  },
];

/** 根据模拟世界里的组织结构，生成与 template-runner 相同形状的 orgChart 树（仅用于浏览器预览） */
export function buildSampleOrgCharts(created: CreatedOrganization | undefined, installedIds: ReadonlySet<string>): Map<string, OrgChartData> {
  const map = new Map<string, OrgChartData>();
  const structure = created?.structure;
  if (!structure?.orgs?.length) return map;
  const objects = structure.objects;
  for (const org of structure.orgs) {
    if (org.archived) continue;
    const orgObj = objects.find((o) => o.subject.kind === 'org' && o.subject.id === org.id);
    const nodes = objects
      .filter((o) => o.subject.kind === 'node' && !o.archived && o.orgId === org.id)
      .map((o) => ({
        id: o.subject.id,
        displayName: o.values.displayName ?? o.subject.id,
        orgId: org.id,
        ...(o.parentId ? { parentId: o.parentId } : {}),
        kind: o.kind ?? 'node',
        carriesBudget: o.carriesBudget === true,
        carriesCredentials: o.carriesCredentials === true,
        ...(o.values.executionScope ? { executionScope: o.values.executionScope } : {}),
        archived: o.archived,
      }));
    const orgRoles = objects.filter((o) => o.subject.kind === 'role' && !o.archived && o.orgId === org.id);
    const rels = orgObj?.values.relations ?? [];
    const pluginId = org.plugin?.id ?? null;
    const installed = !!pluginId && installedIds.has(pluginId);
    if (!installed) {
      map.set(org.id, {
        templateInstalled: false,
        org: { id: org.id, displayName: org.displayName, ...(org.plugin ? { plugin: org.plugin } : {}), archived: org.archived },
        templateId: pluginId,
        hierarchyLinkKinds: [],
        trees: [],
        nodes,
        roles: orgRoles.map((r) => ({
          id: r.subject.id,
          displayName: r.values.displayName ?? r.subject.id,
          orgId: org.id,
          ...(r.kind ? { kind: r.kind } : {}),
          ...(r.nodeId ? { nodeId: r.nodeId } : {}),
          archived: r.archived,
        })),
        otherLinks: rels,
      });
      continue;
    }
    const roleIds = new Set(orgRoles.map((r) => r.subject.id));
    const roleMap = new Map(orgRoles.map((r) => [r.subject.id, r]));
    const childrenByParent = new Map<string, string[]>();
    const parentCount = new Map<string, number>();
    for (const r of orgRoles) {
      childrenByParent.set(r.subject.id, []);
      parentCount.set(r.subject.id, 0);
    }
    const otherLinks: OrganizationRelation[] = [];
    for (const e of rels) {
      if (e.kind === 'link' && e.from.kind === 'role' && e.to.kind === 'role' && roleIds.has(e.from.id) && roleIds.has(e.to.id)) {
        childrenByParent.get(e.from.id)!.push(e.to.id);
        parentCount.set(e.to.id, (parentCount.get(e.to.id) ?? 0) + 1);
      } else {
        otherLinks.push(e);
      }
    }
    const buildNode = (roleId: string, path: Set<string>): OrgChartRoleNode => {
      const r = roleMap.get(roleId)!;
      const next = new Set(path);
      next.add(roleId);
      return {
        roleId,
        displayName: r.values.displayName ?? roleId,
        ...(r.kind ? { kind: r.kind } : {}),
        ...(r.nodeId ? { nodeId: r.nodeId } : {}),
        ...(r.values.responsibility ? { responsibility: r.values.responsibility } : {}),
        ...(r.values.executionScope ? { executionScope: r.values.executionScope } : {}),
        ...(r.settings?.terminal !== undefined ? { terminal: r.settings.terminal } : {}),
        archived: r.archived,
        children: (childrenByParent.get(roleId) ?? []).filter((id) => !next.has(id)).map((id) => buildNode(id, next)),
      };
    };
    const roots = orgRoles.filter((r) => (parentCount.get(r.subject.id) ?? 0) === 0);
    map.set(org.id, {
      templateInstalled: true,
      org: { id: org.id, displayName: org.displayName, ...(org.plugin ? { plugin: org.plugin } : {}), archived: org.archived },
      templateId: pluginId,
      hierarchyLinkKinds: ['link'],
      trees: (roots.length ? roots : orgRoles).map((r) => buildNode(r.subject.id, new Set())),
      nodes,
      otherLinks,
    });
  }
  return map;
}

// Do not allocate demo conversations, approvals or roles on the production import path.
let zero: World | undefined, typical: World | undefined, many: World | undefined;
export const worlds = {
  get zero() { return zero ??= world({ businesses: [], workers: 0, crowd: 0, rounds: 0, maxWork: 0, pending: 0, resolved: 12, rules: 0, seed: 7 }, { groups: [], workers: 0 }); },
  get typical() { return typical ??= world({ businesses: [3, 2], workers: 2, crowd: 1, rounds: 6, maxWork: 12, pending: 3, resolved: 9, rules: 8, seed: 3 }, { groups: [{ members: 2 }, { members: 1 }], workers: 2 }); },
  get many() { return many ??= world(
    { businesses: [6, 5, 5, 5, 5, 5, 4, 4], workers: 20, crowd: 6, rounds: 200, maxWork: 60, pending: 128, resolved: 2400, rules: 40, seed: 5 },
    { groups: Array.from({ length: 8 }, (_, i) => ({ members: 3 + (i % 4) })), workers: 20 },
  ); },
} satisfies Record<string, World>;

export type AmountName = keyof typeof worlds;
export const amounts = ['zero', 'typical', 'many'] as const satisfies readonly AmountName[];

/** 静态预览夹具（Task-D2）：空组织与已分层组织（仅用于 ?case= 预览截图） */
export function emptyOrgPreviewWorld(): { world: World; orgId: string } {
  const base = structuredClone(worlds.zero);
  const created = base.organization.worlds[0]!;
  const orgId = 'org-ecom-empty';
  created.structure = {
    orgs: [{ id: orgId, displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 1, archived: false }],
    objects: [
      ...(created.structure?.objects ?? []),
      { subject: { kind: 'org', id: orgId }, version: 1, archived: false, values: { displayName: '跨境电商', relations: [] } },
    ],
  };
  const manage = emptyManage();
  manage.templates = structuredClone(sampleTemplates);
  manage.plugins = structuredClone(samplePlugins);
  manage.orgCharts = buildSampleOrgCharts(created, new Set(sampleTemplates.map((t) => t.id)));
  return { world: { ...base, manage }, orgId };
}

/** 静态预览夹具（Task-D2）：已按公司模板添加「北美业务 → 选品部」两层与岗位的组织 */
export function layeredOrgPreviewWorld(): { world: World; orgId: string; bizNodeId: string; deptNodeId: string; rejectionHint: string } {
  const base = structuredClone(worlds.zero);
  const created = base.organization.worlds[0]!;
  const orgId = 'org-ecom';
  const bizNodeId = 'node-biz-na';
  const deptNodeId = 'node-dept-select';
  const bizScope = { scope: 'node' as const, worldId, scopeId: bizNodeId };
  created.roles.push(
    { address: role('ecom-leader'), displayName: 'Leader' },
    { address: role('ecom-pm'), displayName: '投放主管' },
  );
  created.structure = {
    orgs: [{ id: orgId, displayName: '跨境电商', plugin: { id: 'template-company', version: '0.1.0' }, revision: 2, archived: false }],
    objects: [
      ...(created.structure?.objects ?? []),
      {
        subject: { kind: 'org', id: orgId },
        version: 2,
        archived: false,
        values: {
          displayName: '跨境电商',
          relations: [
            { relationId: 'rel-raw-leader', orgId, kind: 'link', from: { kind: 'role', id: 'ceo' }, to: { kind: 'role', id: 'ecom-leader' } },
            { relationId: 'rel-leader-pm', orgId, kind: 'link', from: { kind: 'role', id: 'ecom-leader' }, to: { kind: 'role', id: 'ecom-pm' } },
          ],
        },
      },
      {
        subject: { kind: 'node', id: bizNodeId },
        version: 1,
        archived: false,
        orgId,
        kind: 'business',
        carriesBudget: true,
        carriesCredentials: true,
        values: { displayName: '北美业务', executionScope: bizScope },
      },
      {
        subject: { kind: 'node', id: deptNodeId },
        version: 1,
        archived: false,
        orgId,
        parentId: bizNodeId,
        kind: 'department',
        carriesBudget: false,
        carriesCredentials: false,
        values: { displayName: '选品部', executionScope: bizScope },
      },
      {
        subject: { kind: 'role', id: 'ecom-leader' },
        version: 1,
        archived: false,
        orgId,
        kind: 'leader',
        nodeId: bizNodeId,
        settings: { selectedConfiguration: 'daily', configurations: [{ name: 'daily' }], terminal: false },
        values: { displayName: 'Leader', executionScope: bizScope },
      },
      {
        subject: { kind: 'role', id: 'ecom-pm' },
        version: 1,
        archived: false,
        orgId,
        kind: 'pm',
        nodeId: deptNodeId,
        settings: { selectedConfiguration: 'daily', configurations: [{ name: 'daily' }], terminal: false },
        values: { displayName: '投放主管', executionScope: bizScope },
      },
    ],
  };
  base.occupancy.set('ecom-leader', occupancy('ecom-leader', 'idle'));
  base.occupancy.set('ecom-pm', occupancy('ecom-pm', 'inRound'));
  base.seats?.set('ecom-leader', { bindingVersion: 1, occupancyGeneration: 1, scope: bizScope, driverId: 'claude', model: 'default' });
  base.seats?.set('ecom-pm', { bindingVersion: 1, occupancyGeneration: 1, scope: bizScope, driverId: 'codex', model: 'default' });
  const manage = emptyManage();
  manage.templates = structuredClone(sampleTemplates);
  manage.plugins = structuredClone(samplePlugins);
  manage.orgCharts = buildSampleOrgCharts(created, new Set(sampleTemplates.map((t) => t.id)));
  return {
    world: { ...base, manage },
    orgId,
    bizNodeId,
    deptNodeId,
    rejectionHint: '岗位种类「PM（pm）」不能放在「北美业务」（种类：business）里，允许放入：department。',
  };
}
