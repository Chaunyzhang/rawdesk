import type { MessageAttachment } from '@rawdesk/contracts/base';
import type { ApprovalCard, RuleSet } from '@rawdesk/contracts/approval';
import type { ExecutionScope, RegisteredWorkspaceRoot, OrganizationRelation, OrganizationSnapshot, RoleAddress } from '@rawdesk/contracts/base';
import type { MessageDelivery } from '@rawdesk/contracts/intervention';
import type { Timeline } from './timeline.js';
import type { GrantSnapshot, InboxSnapshot, RegisteredCredential, SystemMessage } from '@rawdesk/contracts/owner';
import type { UsageRound } from '@rawdesk/contracts/accounting';
import type { BudgetSnapshot, OccupancyStatus } from '@rawdesk/contracts/round';
import type { KeepAwakeStatus, NotificationStatus, WakeStatus } from '@rawdesk/contracts/collaboration';
import type { DeviceNameStatus } from '@rawdesk/contracts/devices';
import type { LiveResource } from '@rawdesk/contracts/driver';
import type { PluginScanError, RevisionSummary, ToolServerEntry } from '@rawdesk/contracts/organization';
import type { AssignmentView, WorkerList } from '@rawdesk/contracts/work';
import type { PendingFile } from '../../shared/api/index.js';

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
  latestCursor?: string;
  deliveryStates?: Map<string, Pick<MessageDelivery, 'state' | 'reasonCode' | 'reason' | 'retryAtMs'>>;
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

export type AgentSource = 'missing' | 'legacy' | 'explicit' | 'unavailable' | 'suspectedIdentityChange';

export interface World {
  organization: OrganizationSnapshot;
  /** 按岗位 ID 索引的当前状态 */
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
  /** 岗位自己设的头像（organization.readAvatar 读出的 data URL），按岗位 ID；没设的岗位用 Agent 图标 */
  avatars?: Map<string, string>;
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
  /** power.status：Agent 干活时不让电脑睡（设置 › 通用开着时读） */
  power?: KeepAwakeStatus;
  /** devices.name：本机名称（设置 › 通用开着时读） */
  deviceName?: DeviceNameStatus;
  /** mcp.list：这个世界登记的 MCP 服务器，按名字排（公司设置 › 工具、岗位设置 › 工具开着时读） */
  mcp?: ToolServerEntry[];
  /** privacy.listCredentials：登记的凭据，不含值（公司设置 › 凭据、工具开着时读） */
  credentials?: RegisteredCredential[];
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
  errors: Partial<Record<'accounts' | 'rules' | 'grants' | 'budget' | 'usage' | 'runtime' | 'notifications' | 'wakes' | 'revisions' | 'plugins' | 'templates' | 'power' | 'device' | 'mcp' | 'credentials', string>>;
}

/** 引擎 agents.accountSettings 的结果（引擎 #73） */
export interface AccountSettings {
  automaticAccountSwitching: boolean;
  accounts: { driverId: string; id: string; paused: boolean; configRef?: string; email?: string; current?: boolean }[];
}
