import { permissionMode as boundMode } from './permission-modes.js';
import type { ApprovalCard, ApprovalState } from '@rawdesk/contracts/approval';
import type { MessageAttachment, WorkspaceRef } from '@rawdesk/contracts/base';
import type { PendingFile } from '../../shared/api/index.js';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import type { InboxItem, SystemMessage } from '@rawdesk/contracts/owner';
import type { UsageRound } from '@rawdesk/contracts/accounting';
import type { BudgetSnapshot, OccupancyStatus } from '@rawdesk/contracts/round';
import type { OrganizationRelation, PluginScanError, RoleSettings, ToolServer } from '@rawdesk/contracts/organization';
import type { Stage } from '@rawdesk/contracts/update';
import type { AssignmentView, RoleNotReadyReason } from '@rawdesk/contracts/work';
import type { AgentSeat, AgentSource, OrgChartRoleNode, PermissionMode, TemplateInfo, TemplateNodeKindInfo, TemplatePluginItem, TemplateRoleKindInfo, World } from './state.js';
import { latestItems, roundIndex, timelineBlocks } from './timeline.js';
import { harnesses } from './agents.js';
import { repeats, type Repeat } from './ops.js';
import { nodeOf } from './scope.js';
import { rolePlacements } from './placement.js';
import { isThinking, toolInput, workText } from './work-text.js';
import { dispatchedIn, dispatchDelivery, dispatchReceiptsIn, notReadyLabels, type DispatchReceipt } from './dispatch.js';
import { isGlobalSystemKind, isRoleSystemKind, isSystemKind, isSystemMessageOpen } from './system-item.js';

/*
 * 接口数据 → 页面要显示的样子。规则都在这一处（Spec §3“接口对照”和 §7 的决定）：
 *   - 状态点 6 种：等你 > 待核对 > 在干活 > 暂停 > 在等 > 空闲（同时成立时取前面的）；侧栏只标等你、在干活两种；
 *   - 轮和来信按时间线原位切段；
 *   - 一件事 = 工具调用 + 按 toolCallId 配对的结果；回复 = speech；
 *   - 批准类的卡以批准 / 驳回为主，Agent 给的选项是快捷回复，超过 4 个由界面折叠。
 */

// ---------- 状态点 ----------

/** 岗位此刻在干嘛（数据层的说法；界面各自画成状态点，基础版见 shared/ui 的 StatusDot，取值一一对应） */
export type AgentStatus = 'waiting' | 'attention' | 'running' | 'paused' | 'blocked' | 'idle';

/**
 * 岗位的状态只听引擎（老板 2026-12-07：“你把页面规则都撤掉，只接收引擎的”）：照 occupancy.status 里这一轮的状态（attempt.state）一对一翻译，
 * 没有在跑的轮次时看引擎的暂停标记。界面不再自己加规则——以前“名下有没处理的卡就算等你”“换人卡住就算待核对”都撤了，卡在“找老板的事”里看。
 * 引擎还没有状态推送，每 1.5 秒读一次（Chaunyzhang/rawdesk#15）。
 */
export function agentStatus(o: OccupancyStatus | undefined): AgentStatus {
  const state = o?.attempt?.state;
  if (state === 'waitingOwner') return 'waiting';
  if (state === 'needsReconciliation') return 'attention';
  if (state === 'starting' || state === 'inRound') return 'running';
  if (state === 'paused' || o?.paused) return 'paused';
  if (state === 'waitingCondition') return 'blocked';
  return 'idle';
}

// ---------- 节点类别名 ----------

/** 拿不到模板给的节点类别名时的占位通用词 */
export const DEFAULT_NODE_KIND_LABEL = '节点';

/** 层种类给人看的名字：优先用模板给的中文名，没有就用种类原名 */
export function nodeKindDisplayName(nk: TemplateNodeKindInfo): string {
  return nk.displayName?.trim() || nk.kind;
}

/**
 * 查某个组织当前可用的模板元数据：必须同时在 templates.list 里存在，且 templates.orgChart 未标记 templateInstalled: false。
 * 模板卸掉或拿不到时返回 undefined（不按种类加、退回通用操作）。
 */
export function orgTemplateOf(w: World, orgId: string, pluginId: string | undefined): TemplateInfo | undefined {
  if (!pluginId) return undefined;
  const chart = w.manage?.orgCharts.get(orgId);
  if (chart && !chart.templateInstalled) return undefined;
  return w.manage?.templates?.find((t) => t.id === pluginId);
}

/** 按模板的 nodeKinds.parents 过滤允许挂在 parentKind 下的层种类（组织下传 'org'，某层下传该层的 kind） */
export function allowedNodeKindsFor(template: TemplateInfo | undefined, parentKind: string | undefined): TemplateNodeKindInfo[] {
  if (!template || !parentKind) return [];
  return template.nodeKinds.filter((nk) => Array.isArray(nk.parents) && nk.parents.includes(parentKind));
}

/** 按模板的 roleKinds.placedIn 过滤允许放在 containerKind 里的岗位种类（组织下传 'org'，某层下传该层的 kind） */
export function allowedRoleKindsFor(template: TemplateInfo | undefined, containerKind: string | undefined): TemplateRoleKindInfo[] {
  if (!template || !containerKind || !Array.isArray(template.roleKinds)) return [];
  return template.roleKinds.filter((rk) => Array.isArray(rk.placedIn) && rk.placedIn.includes(containerKind));
}

/** 按 parentId 排成父子顺序并算深度（0 为直接挂在组织下的顶层；孤立或成环节点兜底排在末尾） */
export function orderNodesTree<T extends { id: string; parentId?: string }>(nodes: readonly T[]): (T & { depth: number })[] {
  const byId = new Set(nodes.map((n) => n.id));
  const children = new Map<string | undefined, T[]>();
  for (const n of nodes) {
    const parentKey = n.parentId && byId.has(n.parentId) ? n.parentId : undefined;
    const list = children.get(parentKey) ?? [];
    list.push(n);
    children.set(parentKey, list);
  }
  const out: (T & { depth: number })[] = [];
  const seen = new Set<string>();
  const walk = (parentKey: string | undefined, depth: number) => {
    for (const n of children.get(parentKey) ?? []) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      out.push({ ...n, depth });
      walk(n.id, depth + 1);
    }
  };
  walk(undefined, 0);
  for (const n of nodes) {
    if (!seen.has(n.id)) out.push({ ...n, depth: 0 });
  }
  return out;
}

/** 从已安装且可用的模板元数据查节点类别显示名；模板卸了或未声明时用占位通用词 */
export function kindLabelOf(w: World, pluginId: string | undefined, kind: string | undefined, orgId?: string): string {
  if (!pluginId || !kind) return DEFAULT_NODE_KIND_LABEL;
  const template = orgId ? orgTemplateOf(w, orgId, pluginId) : w.manage?.templates?.find((t) => t.id === pluginId);
  const displayName = template?.nodeKinds.find((nk) => nk.kind === kind)?.displayName?.trim();
  return displayName || DEFAULT_NODE_KIND_LABEL;
}

// ---------- 侧栏 ----------

export interface RoleView {
  id: string;
  name: string;
  status: AgentStatus;
  /** 岗位自己设的头像（data URL）；没设用 Agent 图标 */
  avatar?: string;
}

/** 岗位头像：有就带上，没有不写这一项 */
const avatarOf = (w: World, id: string): { avatar?: string } => {
  const avatar = w.avatars?.get(id);
  return avatar ? { avatar } : {};
};

/** 侧栏里的一个岗位 */
export interface RoleRow extends RoleView {
  /** 它派出的、没归档的临时 Worker 个数（侧栏不再用：Worker 在“临时 Worker”块里逐个列出） */
  workers: number;
  /** 在组里第几层：0 是组里没有上级的，下级每层 +1（架构页按层缩进；侧栏不缩进，老板 2026-12-06） */
  depth: number;
  /** 用的哪家 Agent（harness 原名）；没选 Agent 时没有，侧栏和组织图行首留空 */
  harness?: string;
  /** 派临时 Worker 时默认参照的岗位 ID（RoleSettings.defaultHelperRoleId） */
  defaultHelperRoleId?: string;
}

/** 侧栏只标这两种（老板 2026-12-04 定，Spec §7）；待核对、暂停、在等、空闲都不标 */
export type SidebarMark = 'waiting' | 'running';
const sidebarMarks: readonly SidebarMark[] = ['waiting', 'running'];

/** 侧栏里的一个临时 Worker（老板 2026-12-06：在“临时 Worker”块里逐个列出没归档的） */
export interface WorkerRow extends RoleView {
  /** 用的哪家 Agent：自己没设就跟派它的岗位；都没选 Agent 时没有 */
  harness?: string;
  /** 派它的岗位名 */
  parent: string;
  /** 顺着找到的正式岗位的默认帮手 ID（RoleSettings.defaultHelperRoleId） */
  defaultHelperRoleId?: string;
}

/** 组织下的一个活跃节点 */
export interface OrgNodeSummary {
  id: string;
  name: string | undefined;
  parentId?: string;
  depth: number;
  kind?: string;
  kindLabel: string;
  carriesBudget: boolean;
  carriesCredentials: boolean;
  allowedNodeKinds: TemplateNodeKindInfo[];
  allowedRoleKinds: TemplateRoleKindInfo[];
  roles: RoleRow[];
}

/** 一个组织（或未归属组织的独立节点）：首页上是一行，点进去是它的二级页 */
export interface OrgGroup {
  id: string;
  kind: 'org' | 'node';
  name: string | undefined;
  pluginId?: string;
  /** 组织所用模板当前已安装且可用（可在组织和层上按模板种类添加） */
  templateInstalled: boolean;
  /** 模板允许直接挂在组织下的层种类（parents 含 'org'） */
  allowedNodeKinds: TemplateNodeKindInfo[];
  /** 模板允许直接放在组织下的岗位种类（placedIn 含 'org'） */
  allowedRoleKinds: TemplateRoleKindInfo[];
  /** 模板已安装且声明了层级链接种类，允许编辑岗位上下级 */
  canEditSupervisor: boolean;
  /** 组织下的活跃节点（按 parentId 排成父子顺序） */
  nodes: OrgNodeSummary[];
  /** 属于本组织但不归属具体节点的岗位 */
  orgRoles: RoleRow[];
  /** 组织里的全部岗位 */
  roles: RoleRow[];
  /** 派它的岗位在这个组织里、没归档的临时 Worker，按派出先后（引擎列表的顺序） */
  workers: WorkerRow[];
  /** 首页组织行上的标记：组织里（含 Worker）最急的那种（等你 > 在干活）；都没有就是 undefined */
  mark?: SidebarMark;
  /** 当前对话的人在这个组织里（含 Worker）：首页上这一行算选中 */
  here: boolean;
  /** 主节点 ID（优先承载预算或凭据的第一个节点，否则第一个活跃节点） */
  primaryNodeId?: string;
}

export interface SidebarView {
  company: string | undefined;
  /** 要老板处理的总数（接口只给分页列表，没有总数：这里数的是已加载的那一页） */
  inbox: number;
  /** 侧栏在哪一层（老板 2026-12-06：首页 + 组织二级页）：undefined 是首页，否则是组织 id */
  level: string | undefined;
  /** 世界级岗位（例如 RAW，不属于任何组织） */
  top: RoleRow[];
  /** 世界级岗位派出的、没归档的临时 Worker，按派出先后 */
  workers: WorkerRow[];
  /** 世界里的活跃组织列表 */
  orgs: OrgGroup[];
  /** 当前已安装且可用的组织模板列表（templates.list） */
  templates: TemplateInfo[];
  templatesLoaded: boolean;
  templatesError?: string;
  /** 在组织二级页时，这个组织以外“等你”的岗位和 Worker 个数（返回钮上的角标）；首页是 0 */
  away: number;
  current: string;
  /** 侧栏收起了：只留左边一条细栏和展开按钮 */
  collapsed?: boolean;
  /** 主区开着哪个业务的业务页（Route.node，页面按路由填）：首页上这个业务那一行算选中 */
  node?: string;
}

/** 派临时 Worker 时的参照岗位候选：发起岗位在组织内时只列本组织正式岗位 + 世界直属岗位；世界直属岗位只列世界直属岗位 */
export function helperRoleCandidates(
  view: { top: readonly { id: string; name: string }[]; orgs: readonly { id: string; roles: readonly { id: string; name: string }[] }[] },
  orgId?: string,
): { id: string; name: string }[] {
  const org = orgId ? view.orgs.find((o) => o.id === orgId) : undefined;
  return [...(org?.roles ?? []), ...view.top].map((r) => ({ id: r.id, name: r.name }));
}

/**
 * 收件箱里给老板看的条目：只放 Agent 发的卡，排除组织变更与一切引擎系统消息（execution.*、runtime.*、budget.*）。
 * 老板 2026-12-06：“只有 Agent 发的卡片，那才是找老板的事。引擎自己发的消息分三类，都不进‘找老板的事’。”
 * “找老板的事”的件数和列表（待处理、已处理）、对话里的卡、通知都只从这里取；系统消息单独走 world.systemMessages（见 reminders / globalReminders）。
 */
export const inboxItems = (w: Pick<World, 'inbox'>) => w.inbox.items.filter((i) => !isSystemKind(i.kind));

/** 一个人归谁管：临时 Worker 顺着 worker.parent 往上找到派它的正式岗位（Worker 再派的也算），岗位就是自己 */
function ownerOf(w: Pick<World, 'workers'>, roleId: string): string {
  let id = roleId;
  for (let i = 0; i < 8; i++) {
    const parent = w.workers.workers.find((x) => x.worker.role.roleId === id)?.worker.initiatorRole.roleId;
    if (parent === undefined) return id;
    id = parent;
  }
  return id;
}

/**
 * 一个人在侧栏哪一层（老板 2026-12-06）：组织岗位是那个组织，临时 Worker 算派它的岗位所在组织，
 * 世界级（如 RAW）是 undefined，即首页。
 */
export function levelOf(w: Pick<World, 'organization' | 'workers'>, roleId: string): string | undefined {
  return rolePlacements(w.organization.worlds[0]).roleGroupOf.get(ownerOf(w, roleId));
}

/** 组织在已安装模板里声明的层级链接种类（来自 templates.orgChart）；模板未安装或未声明时为空 */
export function hierarchyKindsOf(w: World, orgId: string | undefined): readonly string[] {
  if (!orgId) return [];
  const chart = w.manage?.orgCharts.get(orgId);
  if (!chart?.templateInstalled) return [];
  return chart.hierarchyLinkKinds;
}

/**
 * 侧栏照组织画（Spec §7；老板 2026-12-06 改成首页 + 组织二级页，不缩进、不折叠）：
 *   - 首页：世界级岗位（RAW 等）→ 世界级岗位派出的临时 Worker → 每个组织一行；
 *   - 组织二级页：该组织的节点与岗位（按模板组织图树序排，无树时平铺）→ 该组织的临时 Worker。
 * 位置不随状态变、不按最近排；临时 Worker 归派它的岗位所在那一层。level 是路由里侧栏在哪一层，组织已不在（归档了）就回首页。
 */
export function sidebarView(w: World, level?: string): SidebarView {
  const worldSnap = w.organization.worlds[0];
  const objects = worldSnap?.structure?.objects ?? [];
  const activeOrgs = (worldSnap?.structure?.orgs ?? []).filter((o) => !o.archived);
  const activeNodes = objects.filter((o) => o.subject.kind === 'node' && !o.archived);
  const { roleObjById, roleGroupOf, roleNodeOf } = rolePlacements(worldSnap);
  const view = (id: string, name: string): RoleView => ({ id, name, status: agentStatus(w.occupancy.get(id)), ...avatarOf(w, id) });

  const dispatched = new Map<string, number>();
  for (const x of w.workers.workers) if (!x.worker.archived) dispatched.set(x.worker.initiatorRole.roleId, (dispatched.get(x.worker.initiatorRole.roleId) ?? 0) + 1);

  const roles = worldSnap?.roles ?? [];
  const defaultHelperOf = (id: string): string | undefined => roleObjById.get(ownerOf(w, id))?.settings?.defaultHelperRoleId;
  const row = (id: string, depth: number): RoleRow => {
    const harness = harnessName(w, id);
    const defaultHelperRoleId = defaultHelperOf(id);
    return {
      ...view(id, roles.find((r) => r.address.roleId === id)?.displayName ?? id),
      workers: dispatched.get(id) ?? 0,
      depth,
      ...(harness ? { harness } : {}),
      ...(defaultHelperRoleId ? { defaultHelperRoleId } : {}),
    };
  };

  /** 若模板给出了组织图树，按树序排；模板已卸或拿不到树时平铺 */
  const orderedForOrg = (orgId: string, ids: string[]): RoleRow[] => {
    const chart = w.manage?.orgCharts.get(orgId);
    if (chart?.templateInstalled && chart.trees.length > 0) {
      const inGroup = new Set(ids);
      const out: [string, number][] = [];
      const seen = new Set<string>();
      const walk = (n: OrgChartRoleNode, depth: number) => {
        if (inGroup.has(n.roleId) && !seen.has(n.roleId)) {
          seen.add(n.roleId);
          out.push([n.roleId, depth]);
        }
        for (const child of n.children) walk(child, depth + 1);
      };
      for (const root of chart.trees) walk(root, 0);
      for (const id of ids) if (!seen.has(id)) out.push([id, 0]);
      return out.map(([id, depth]) => row(id, depth));
    }
    return ids.map((id) => row(id, 0));
  };

  // 临时 Worker 在引擎的岗位表里也有一条（5815fe8 实测：RAW 派出的 Worker 在 roles 里）：只画在“临时 Worker”下，不再当正式岗位画一遍（老板 2026-12-08：“出现两个……选中也是同时选中两个”）
  const workerIds = new Set(w.workers.workers.map((x) => x.worker.role.roleId));
  const ids = [...roleGroupOf.keys()].filter((id) => !workerIds.has(id));
  // 临时 Worker 按派它的正式岗位分到世界级或某个组织；引擎没单独给 Worker 的状态时用列表里带的
  const workers = w.workers.workers
    .filter((x) => !x.worker.archived && roleGroupOf.has(ownerOf(w, x.worker.role.roleId)))
    .map((x) => {
      const id = x.worker.role.roleId;
      const harness = harnessName(w, id);
      const defaultHelperRoleId = defaultHelperOf(id);
      const item: WorkerRow = {
        id,
        name: x.displayName,
        status: agentStatus(w.occupancy.get(id) ?? x.occupancy),
        ...avatarOf(w, id),
        ...(harness ? { harness } : {}),
        ...(defaultHelperRoleId ? { defaultHelperRoleId } : {}),
        parent: roleName(w, x.worker.initiatorRole.roleId),
      };
      return { row: item, group: roleGroupOf.get(ownerOf(w, id)) };
    });

  const here = roleGroupOf.get(ownerOf(w, w.chat.roleId));
  const top = ids.filter((id) => roleGroupOf.get(id) === undefined).map((id) => row(id, 0));

  const orgGroups: OrgGroup[] = activeOrgs.map((o) => {
    const groupRoleIds = ids.filter((id) => roleGroupOf.get(id) === o.id);
    const allRows = orderedForOrg(o.id, groupRoleIds);
    const rowById = new Map(allRows.map((r) => [r.id, r]));
    const orgTemplate = orgTemplateOf(w, o.id, o.plugin?.id);
    const orderedRawNodes = orderNodesTree(
      activeNodes
        .filter((n) => n.orgId === o.id)
        .map((n) => ({
          id: n.subject.id,
          ...(n.parentId ? { parentId: n.parentId } : {}),
          obj: n,
        })),
    );
    const orgNodes: OrgNodeSummary[] = orderedRawNodes.map(({ obj: n, depth }) => ({
      id: n.subject.id,
      name: n.values.displayName,
      ...(n.parentId ? { parentId: n.parentId } : {}),
      depth,
      ...(n.kind ? { kind: n.kind } : {}),
      kindLabel: kindLabelOf(w, o.plugin?.id, n.kind, o.id),
      carriesBudget: n.carriesBudget === true,
      carriesCredentials: n.carriesCredentials === true,
      allowedNodeKinds: allowedNodeKindsFor(orgTemplate, n.kind),
      allowedRoleKinds: allowedRoleKindsFor(orgTemplate, n.kind),
      roles: allRows.filter((r) => roleNodeOf.get(r.id) === n.subject.id),
    }));
    const assignedNodeIds = new Set(orgNodes.map((n) => n.id));
    const orgRoles = groupRoleIds
      .filter((id) => {
        const nid = roleNodeOf.get(id);
        return !nid || !assignedNodeIds.has(nid);
      })
      .flatMap((id) => (rowById.has(id) ? [rowById.get(id)!] : []));
    const crew = workers.filter((x) => x.group === o.id).map((x) => x.row);
    const mark = sidebarMarks.find((m) => [...allRows, ...crew].some((x) => x.status === m));
    const primaryNodeId = orgNodes.find((n) => n.carriesBudget || n.carriesCredentials)?.id ?? orgNodes[0]?.id;
    return {
      id: o.id,
      kind: 'org',
      name: o.displayName,
      ...(o.plugin?.id ? { pluginId: o.plugin.id } : {}),
      templateInstalled: !!orgTemplate,
      allowedNodeKinds: allowedNodeKindsFor(orgTemplate, 'org'),
      allowedRoleKinds: allowedRoleKindsFor(orgTemplate, 'org'),
      canEditSupervisor: hierarchyKindsOf(w, o.id).length > 0,
      nodes: orgNodes,
      orgRoles,
      roles: allRows,
      workers: crew,
      ...(mark ? { mark } : {}),
      here: here === o.id,
      ...(primaryNodeId ? { primaryNodeId } : {}),
    };
  });

  // 未归属任何组织的独立活跃节点（无模板，一律平铺）
  const standaloneNodes: OrgGroup[] = activeNodes
    .filter((n) => !n.orgId)
    .map((n) => {
      const rows = ids.filter((id) => roleGroupOf.get(id) === n.subject.id).map((id) => row(id, 0));
      const crew = workers.filter((x) => x.group === n.subject.id).map((x) => x.row);
      const mark = sidebarMarks.find((m) => [...rows, ...crew].some((x) => x.status === m));
      return {
        id: n.subject.id,
        kind: 'node',
        name: n.values.displayName,
        templateInstalled: false,
        allowedNodeKinds: [],
        allowedRoleKinds: [],
        canEditSupervisor: false,
        nodes: [
          {
            id: n.subject.id,
            name: n.values.displayName,
            depth: 0,
            ...(n.kind ? { kind: n.kind } : {}),
            kindLabel: DEFAULT_NODE_KIND_LABEL,
            carriesBudget: n.carriesBudget === true,
            carriesCredentials: n.carriesCredentials === true,
            allowedNodeKinds: [],
            allowedRoleKinds: [],
            roles: rows,
          },
        ],
        orgRoles: [],
        roles: rows,
        workers: crew,
        ...(mark ? { mark } : {}),
        here: here === n.subject.id,
        primaryNodeId: n.subject.id,
      };
    });

  const orgs = [...orgGroups, ...standaloneNodes];
  const topWorkers = workers.filter((x) => x.group === undefined).map((x) => x.row);
  const at = orgs.some((g) => g.id === level)
    ? level
    : level
      ? orgs.find((g) => g.nodes.some((n) => n.id === level))?.id
      : undefined;
  const elsewhere = [...top, ...topWorkers, ...orgs.filter((g) => g.id !== at).flatMap((g) => [...g.roles, ...g.workers])];
  return {
    company: objects.find((o) => o.subject.kind === 'world')?.values.displayName,
    inbox: inboxItems(w).filter((i) => i.status === 'open').length,
    level: at,
    top,
    workers: topWorkers,
    orgs,
    templates: w.manage?.templates ?? [],
    templatesLoaded: w.manage?.templates !== undefined,
    ...(w.manage?.errors.templates ? { templatesError: w.manage.errors.templates } : {}),
    away: at === undefined ? 0 : elsewhere.filter((x) => x.status === 'waiting').length,
    current: w.chat.roleId,
  };
}

const roleName = (w: World, id: string) =>
  w.organization.worlds[0]?.roles.find((r) => r.address.roleId === id)?.displayName ??
  w.workers.workers.find((x) => x.worker.role.roleId === id)?.displayName ??
  id;

/** 岗位属于哪个组织（或独立节点）；世界级岗位没有 */
function businessName(w: World, id: string): string | undefined {
  const structure = w.organization.worlds[0]?.structure;
  const objects = structure?.objects ?? [];
  const orgs = structure?.orgs ?? [];
  const parent = w.workers.workers.find((x) => x.worker.role.roleId === id)?.worker.initiatorRole.roleId;
  const role = objects.find((o) => o.subject.kind === 'role' && o.subject.id === (parent ?? id));
  const orgId = role?.orgId;
  if (orgId) {
    const org = orgs.find((o) => o.id === orgId && !o.archived);
    if (org) return org.displayName || '未命名组织';
  }
  const nodeId = nodeOf(role?.values.executionScope);
  if (nodeId === undefined) return undefined;
  const node = objects.find((o) => o.subject.kind === 'node' && o.subject.id === nodeId);
  if (node?.orgId) {
    const org = orgs.find((o) => o.id === node.orgId && !o.archived);
    if (org) return org.displayName || '未命名组织';
  }
  return node?.values.displayName ?? `未命名${DEFAULT_NODE_KIND_LABEL}`;
}

/**
 * 岗位用的 Agent（agents.bindings）：哪家、哪个登录、模型、思考强度、权限模式；临时 Worker 自己没选就跟派它的岗位。
 * 还没选 Agent 的是 undefined
 */
export function agentOf(w: World, id: string): AgentSeat | undefined {
  const own = w.agents?.get(id) === 'missing' ? undefined : w.seats?.get(id);
  if (own?.driverId) return own;
  const parent = w.workers.workers.find((x) => x.worker.role.roleId === id)?.worker.initiatorRole.roleId;
  if (!parent || w.agents?.get(parent) === 'missing') return undefined;
  const inherited = w.seats?.get(parent);
  return inherited?.driverId ? inherited : undefined;
}

/** 岗位用的哪家 Agent（driverId）：侧栏、成员列表画这家的图标 */
function harnessName(w: World, id: string): string | undefined {
  return agentOf(w, id)?.driverId;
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
  /** 发卡岗位自己设的头像（data URL），有就不放 Agent 标志 */
  avatar?: string;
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
    deciding?: boolean;
    /** Agent 给的快捷回复，全部（界面只露前 4 个） */
    options: string[];
    /** 驳回时老板写的理由 */
    reason?: string;
    /** 批准后实际执行的结果 */
    result?: 'confirmed' | 'notApplied' | 'unknown';
  };
  /** 非批准的事：发件岗位给的选项（InboxItem.options），在卡上直接选 */
  options?: string[];
  /** 处理完的非批准的事：老板最后选的那项或写的回复（InboxItem.responses 最后一条）；岗位撤回的没有 */
  answer?: string;
  answeredByMail?: boolean;
  skippable?: boolean;
  outcome?: string;
  withdrawalReason?: string;
  /** 能不能直接回答：引擎自己发的通知（execution.*、runtime.*、budget.*）不能，只能去对话 */
  answerable?: boolean;
  /** 只能在卡上选、不能另写回复：Agent 问这一步能不能执行（execution.permissionPending） */
  choiceOnly?: boolean;
}

/**
 * Agent 在岗位选的权限模式下问老板能不能执行某一步（选了会问的模式才有）：卡上两项回答，送给引擎的是 allow / deny。
 * 卡上带 permissionRequest：哪一轮、哪次工具调用、工具名和完整入参
 */
export const permissionAsk = 'execution.permissionPending';
export const permissionAnswers = [
  { value: 'allow', label: '允许' },
  { value: 'deny', label: '拒绝' },
] as const;

/**
 * 卡上写成一句话加要执行的内容：命令给命令、读写文件给路径，别的给整理过的入参。
 * 一行写得下的命令、路径直接接在这句话里（“请求运行 `git push origin main`”），多行、太长的才另起代码块。
 * 工具名和入参取 permissionRequest；旧条目没有它时从正文（“工具名，换行，入参 JSON”）里读
 */
const inlineMax = 80;
function permissionReport(item: InboxItem): string {
  let tool = item.permissionRequest?.toolName ?? '';
  let input: Record<string, unknown> | undefined = item.permissionRequest?.input;
  let raw = '';
  if (!item.permissionRequest) {
    const [head = '', ...rest] = item.body.split('\n');
    tool = head;
    raw = rest.join('\n').trim();
    try {
      input = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    } catch {
      input = undefined;
    }
  }
  if (input && !Object.keys(input).length) input = undefined;
  const head = `请求执行 \`${tool || '工具'}\``;
  const command = typeof input?.['command'] === 'string' ? input['command'] : undefined;
  const path = [input?.['file_path'], input?.['path'], input?.['notebook_path']].find((v): v is string => typeof v === 'string');
  const shown = command ?? path ?? (input ? JSON.stringify(input, null, 2) : raw);
  if (!shown) return head;
  const oneLine = !shown.includes('\n') && !shown.includes('`') && shown.length <= inlineMax;
  if (oneLine && command) return `请求运行 \`${command}\``;
  if (oneLine && path) return `${head}：\`${path}\``;
  const fence = shown.includes('```') ? '````' : '```';
  return `${head}\n\n${fence}${command ? 'sh' : input && !path ? 'json' : ''}\n${shown}\n${fence}`;
}

/** 引擎自己发的系统消息种类（不进“找老板的事”，按 main owner.json SystemMessageKind 枚举，不含 execution.formPending） */
const notice = (kind: string) => isSystemKind(kind);

export function cardView(w: World, item: InboxItem, card?: ApprovalCard): CardView {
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
    ...avatarOf(w, item.sourceRole.roleId),
    kind: item.kind,
    ...(at ? { at: { ms: at, now: w.now } } : {}),
  };
  const last = item.responses?.findLast((r) => r.kind !== 'withdraw');
  const answer = item.status === 'resolved' ? (last?.option ?? last?.body) : undefined;
  if (item.kind === permissionAsk) {
    const chosen = permissionAnswers.find((a) => a.value === answer)?.label;
    return { ...base, report: permissionReport(item), options: permissionAnswers.map((a) => a.label), ...(chosen ? { answer: chosen } : {}), answerable: true, choiceOnly: true };
  }
  const state = item.questionState ?? item.resolution;
  const outcome = state === 'withdrawn' ? '已撤回' : state === 'skipped' ? '已跳过' : state === 'stopped' ? '未回答，对话已停止' : undefined;
  if (!card) return { ...base, ...(state === 'pending' && { skippable: true }), ...(outcome && { outcome }),
    ...(item.withdrawalReason && { withdrawalReason: item.withdrawalReason }), report: item.body, ...(item.options?.length ? { options: item.options } : {}), ...(answer ? { answer } : {}), answerable: !notice(item.kind) };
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
      ...(w.deciding?.has(item.itemId) && { deciding: true }),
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

const card = (w: World, i: InboxItem) => cardView(w, i, i.kind === 'approval' ? w.approvals.get(i.itemId) : undefined);

export function inboxView(w: World, limit = 20): InboxView {
  const items = inboxItems(w);
  const open = items.filter((i) => i.status === 'open');
  const closed = items.filter((i) => i.status !== 'open');
  return {
    pending: open.map((i) => card(w, i)),
    done: closed.length,
    resolved: closed.slice(-limit).reverse().map((i) => card(w, i)),
  };
}

// ---------- 对话 ----------

/**
 * 一件事的种类：决定图标，也决定一组事合起来怎么说（见 workSummary）。
 * 读文件（read）、写文件（write，整份写入）、改文件（file，改几处，或别家 Agent 报的改文件）分开（老板 2026-12-08：“现在不显示读写的这个东西”）
 */
export type WorkKind = 'command' | 'read' | 'write' | 'file' | 'search' | 'subagent' | 'task' | 'tool' | 'think' | 'send';

export interface WorkView {
  id: string;
  kind: WorkKind;
  text: string;
  /** 读、写、改的是哪个文件（完整路径，入参里有才有）：一组里同一个文件读两遍算一个 */
  path?: string;
  /** 结果报错了 */
  failed: boolean;
  /** 还没出结果时的最新进度（latestProgress） */
  progress?: string;
  /** 还没出结果：调用了、这一轮里还没有它的工具结果（轮开着时就是正在做；轮结束了还没有，就是没做完） */
  running?: true;
  /** 思考那一件（kind 'think'）：Agent 给看的思考内容，点开那一行看；没给就没有 */
  thought?: string;
  original?: string;
  askStatus?: string;
  /** 派单那一件：这单现在怎么样了（读到了或回执带了阻断原因才有） */
  dispatch?: { state: DispatchState; text: string; reasonCode?: RoleNotReadyReason; reason?: string; retryAtMs?: number };
  /** 派单那一件：接单的岗位（单子读到了且属于本世界未归档岗位才有），点一下打开它的对话 */
  roleId?: string;
  /** 交给子代理那一件：子代理的只读记录，点开看 */
  record?: SubagentRecord;
}

/**
 * 厂商自带子代理（Claude Code 的 Agent / Task、Antigravity 的 invoke_subagent 等）的只读记录（老板 2026-12-08：“它官方默认的子代理能不能像普通的 Agent 一样打开它的对话流”）：
 * 先是派它时交代的任务（派它那次调用入参里的 prompt），然后按先后是它做的事、说的话（activity.parentToolCallId 指向派它的调用，支持嵌套子代理）。
 * 子代理不是岗位，没法插话、叫停；要能插话就派 Worker（assignments_delegate）。
 */
export interface SubagentRecord {
  prompt?: string;
  steps: { id: string; kind: WorkKind | 'speech'; text: string; failed: boolean }[];
}

/**
 * 派出去的单子现在的样子（老板 2026-12-08：“你就先把这个界面做明白”）：
 * offered 待领取；waiting 接单的岗位未就绪（没连 Agent / 不可用 / 需重新登录 / 额度用完 / 限流）；claimed 进行中；
 * delivered 当前版本已交货，退回后等待新交付；withdrawn 已撤回
 */
export type DispatchState = 'offered' | 'waiting' | 'claimed' | 'delivered' | 'withdrawn';
const dispatchText: Record<DispatchState, string> = {
  offered: '待领取',
  waiting: '等待连接 Agent',
  claimed: '进行中',
  delivered: '已交货',
  withdrawn: '已撤回',
};

type Readiness = Pick<AssignmentView, 'reasonCode' | 'reason' | 'retryAtMs'>;

type DispatchWorld = Pick<World, 'agents'> & Partial<Pick<World, 'occupancy' | 'systemMessages' | 'now' | 'dispatchesWorked' | 'dispatchBaselines'>>;

function formatClock(retryAtMs: number, nowMs: number): string {
  const date = new Date(retryAtMs);
  const now = new Date(nowMs);
  const time = `${date.getHours()}点${String(date.getMinutes()).padStart(2, '0')}分`;
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return time;
  const day = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === now.getFullYear() ? `${day} ${time}` : `${date.getFullYear()}年${day} ${time}`;
}

function waitingStatus(code: RoleNotReadyReason, issue: Readiness | undefined, nowMs: number): NonNullable<WorkView['dispatch']> {
  const retry = issue?.retryAtMs;
  const timed = retry !== undefined && Number.isFinite(retry) && retry > nowMs;
  const recover = code === 'quotaExhausted' || code === 'rateLimited';
  const label = notReadyLabels[code];
  const when = timed ? formatClock(retry, nowMs) : undefined;
  const reason = when && !recover ? `${issue?.reason || label}（预计 ${when}重试）` : issue?.reason;
  return {
    state: 'waiting',
    text: when && recover ? `${label}（预计 ${when}恢复）` : label,
    reasonCode: code,
    ...(reason && { reason }),
    ...(timed && { retryAtMs: retry }),
  };
}

// 启动受阻时直接给出引擎的处理建议。限流和额度用本地日期，避免展示已经过期的预计时间。
function blockedText(status: NonNullable<WorkView['dispatch']>) {
  return status.reasonCode === 'quotaExhausted' || status.reasonCode === 'rateLimited' ? status.text : status.reason || status.text;
}

/** 操作组默认折叠，收件岗位和阻塞原因仍应直接可见。 */
export function blockedWork(work: readonly WorkView[]) {
  return work.flatMap(w => w.dispatch?.reasonCode ? [{ id: w.id, text: `${w.text} · ${blockedText(w.dispatch)}` }] : []);
}

function systemReminderState(messages: readonly SystemMessage[] | undefined, roleId: string, kind: SystemMessage['kind']): 'active' | 'cleared' | undefined {
  if (!messages) return undefined;
  const matching = messages.filter((m) => m.kind === kind && m.sourceRole?.roleId === roleId);
  if (matching.length === 0) return undefined;
  if (matching.some((m) => isSystemMessageOpen(m))) return 'active';
  return 'cleared';
}

export function dispatchStatus(
  w: DispatchWorld,
  a: AssignmentView | undefined,
  receipt?: DispatchReceipt,
): NonNullable<WorkView['dispatch']> | undefined {
  // 新的启动错误只在排队期间有效。读到当前单子后，即使没观察到中间那轮，也不再复用派单时的启动错误。
  const oldStartError = receipt?.reasonCode === 'workspaceUnavailable' || receipt?.reasonCode === 'startFailed';
  const rawCode = a?.reasonCode ?? (a && oldStartError ? undefined : receipt?.reasonCode);
  if (!a && !rawCode) return undefined;

  const status = a?.state?.status ?? (a?.claim ? 'claimed' : receipt?.claimed ? 'claimed' : 'offered');
  if (status === 'withdrawn') return { state: 'withdrawn', text: dispatchText.withdrawn };
  const delivery = a && dispatchDelivery(a);
  if (delivery === 'returned') return { state: 'waiting', text: '已退回，等待新交付' };
  if (a && delivery) {
    const version = a.deliveries.length > 1 ? ` · V${a.deliveries.length}` : '';
    return { state: 'delivered', text: (delivery === 'accepted' ? '已验收' : dispatchText.delivered) + version };
  }

  const assignmentId = a?.assignment.assignmentId ?? receipt?.assignmentId;
  const to = a?.state?.assignee?.roleId ?? a?.claim?.claimant.role.roleId ?? a?.assignment.offeredTo?.roleId ?? receipt?.worker?.roleId;
  const occ = to ? w.occupancy?.get(to) : undefined;
  const attempt = occ?.attempt;
  const attemptState = attempt?.state;
  const running = attemptState === 'starting' || attemptState === 'inRound';
  if (running) {
    const liveState: DispatchState = status === 'claimed' ? 'claimed' : 'offered';
    return { state: liveState, text: dispatchText[liveState] };
  }

  // assignments.read 返回的是这封信当前的排队原因，之前工作过也可能再次启动失败。
  if (a?.reasonCode) return waitingStatus(a.reasonCode, a, w.now ?? Date.now());

  // 实时状态始终优先检查（未连 Agent、Agent 不可用、活跃的登录/额度系统提醒）
  const agent = to ? w.agents?.get(to) : undefined;
  let blockedCode: RoleNotReadyReason | undefined;
  if (agent === 'missing') blockedCode = 'notConnected';
  else if (agent === 'unavailable' || agent === 'suspectedIdentityChange') blockedCode = 'agentUnavailable';

  if (!blockedCode && to && w.systemMessages) {
    if (systemReminderState(w.systemMessages, to, 'execution.accountMissing') === 'active') blockedCode = 'notConnected';
    else if (systemReminderState(w.systemMessages, to, 'execution.ACCOUNT_LOGIN_REQUIRED') === 'active') blockedCode = 'loginRequired';
    else if (systemReminderState(w.systemMessages, to, 'execution.ACCOUNT_QUOTA_EXHAUSTED') === 'active') blockedCode = 'quotaExhausted';
  }

  // 回执里的未就绪原因只在目标岗位从派单起还没开过工时才用；开过工以后（见到过运行、或出现新 attempt、或无基线时已有 attempt）一律以实时状态为准
  const baseline = assignmentId && w.dispatchBaselines?.has(assignmentId) ? w.dispatchBaselines.get(assignmentId) : undefined;
  const attemptId = attempt?.binding?.round?.attemptId;
  const hasWorked =
    !!(assignmentId && w.dispatchesWorked?.has(assignmentId)) ||
    (attempt !== undefined && (receipt?.created === true || baseline === undefined || (attemptId !== undefined && attemptId !== baseline)));

  if (!blockedCode && !hasWorked && rawCode) {
    const connectedNow = agent === 'explicit' || agent === 'legacy';
    const staleConnection = (rawCode === 'notConnected' || rawCode === 'agentUnavailable') && connectedNow;
    const staleLogin = rawCode === 'loginRequired' && !!to && systemReminderState(w.systemMessages, to, 'execution.ACCOUNT_LOGIN_REQUIRED') === 'cleared';
    const staleQuota = rawCode === 'quotaExhausted' && !!to && systemReminderState(w.systemMessages, to, 'execution.ACCOUNT_QUOTA_EXHAUSTED') === 'cleared';
    if (!staleConnection && !staleLogin && !staleQuota) blockedCode = rawCode;
  }

  if (blockedCode) return waitingStatus(blockedCode, !hasWorked && rawCode === blockedCode ? receipt : undefined, w.now ?? Date.now());

  const resolved: DispatchState = status === 'claimed' ? 'claimed' : 'offered';
  return { state: resolved, text: dispatchText[resolved] };
}

export function dispatchState(w: DispatchWorld, a: AssignmentView, receipt?: DispatchReceipt): DispatchState {
  return dispatchStatus(w, a, receipt)?.state ?? 'offered';
}

export interface AskView {
  id: string;
  text: string;
  /** 别的岗位传来的话：发话岗位的名字 */
  from?: string;
  /**
   * 画在哪边（老板 2026-12-06）：owner 是老板说的，右边气泡；agent 是别的岗位传来的话（Message.sender 是岗位），左边（Agent 那一侧）气泡，上面一行小字写 from。
   * 老板和其他发信人都标名
   */
  side: 'owner' | 'agent';
  /**
   * 话下面那行小字（老板 2026-12-06 定，用标准产品用语）：
   * sending 还在上传或发送，accepted 只表示引擎已受理，syncing 表示正在同步投递详情。
   * pending 忙碌时收到新来信，时间线已确认尚未接收，投递详情未返回。
   * queued 已入队，尚未决定插入本轮还是留待下一轮。
   * inject 进行中这一轮里后插的话还没插进去（待插入）；afterRound 岗位正忙着别的轮，这轮做完再看（排队中）；
   * unread 引擎说等它下次开工再给它（nextRound）、它现在又没在忙（未读）：多半是群里没 @ 它的话，按规矩不叫醒它（引擎 requestsWake），
   * 它下次因为别的事开工时一起读到（老板 2026-12-08：RAW 发的群公告下面写“排队中”，“明明都已经发过来了”）；
   * waitStart 还没进任何一轮、岗位没在忙（未开始）；unconfirmed 没确认送到（送达待核实）；failed 发送回执报错、引擎没收到（未发送，旁边“重试”）。
   * 已被读入轮次或交给模型的话不写。
   */
  delivery?: 'sending' | 'accepted' | 'syncing' | 'pending' | 'queued' | 'inject' | 'afterRound' | 'unread' | 'waitStart' | 'unconfirmed' | 'failed';
  /** 已入队但岗位未能启动。消息仍由引擎保留，不提供重发。 */
  blocked?: string;
  /** 发送失败原因（如插件约束拒绝时携带的插件提示） */
  failReason?: string;
  /** 这句话带的图片和文件：发出去的是引擎里的附件；刚发、还没进引擎数据的用托盘里的本地预览 */
  files?: AskFile[];
}

/** 气泡里的一个附件：picture 画成图（png、jpeg、gif、webp），其余画成文件卡片，点开用系统默认程序看 */
export interface AskFile {
  key: string;
  name: string;
  mediaType: string;
  byteLength?: number;
  picture: boolean;
  attachment?: MessageAttachment;
  local?: string;
}

const pictures = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const attachedFile = (a: MessageAttachment, i: number): AskFile =>
  ({ key: `${a.asset.version.digest}:${i}`, name: a.name, mediaType: a.mediaType, byteLength: a.byteLength, picture: pictures.has(a.mediaType), attachment: a });
const pendingFile = (f: PendingFile): AskFile =>
  ({ key: f.id, name: f.name, mediaType: f.mediaType, ...(f.byteLength !== undefined ? { byteLength: f.byteLength } : {}),
    picture: pictures.has(f.mediaType), ...(f.local ? { local: f.local } : {}) });

export const deliveries = { sending: '发送中', accepted: '已受理', syncing: '同步中', pending: '待接收', queued: '排队中', inject: '待插入', afterRound: '排队中 · 下一轮', unread: '未读', waitStart: '未开始', unconfirmed: '送达待核实', failed: '未发送' } as const;

/** 指到那行小字上时的说明（两个版本同一套）：“排队中”“未读”这两个最容易看不懂（老板 2026-12-08：“我不太理解是什么意思”） */
export const deliveryHint: Partial<Record<NonNullable<AskView['delivery']>, string>> = {
  sending: '正在发送消息，等待引擎回执',
  accepted: '引擎已受理，尚未确认岗位读取',
  syncing: '消息已收到，正在同步投递状态',
  pending: '消息已到达工作台，尚未确认岗位接收',
  queued: '消息已入队，岗位还没读到',
  afterRound: '这条消息将在下一轮处理',
  unread: '它还没读到：这句话不会叫醒它，下次开工时一起读到',
};

export interface ReplyView {
  id: string;
  text: string;
  draft?: true;
}

/**
 * 一段里按发生先后排的一块：连着做的几件事并成一组（work），说的一段话或一次传话自成一块（reply）。
 * 照 Claude 桌面端（老板 2026-12-08：“阶段性地显示上面两个命令，然后又干嘛，再回复一句，下面再几个命令”）：
 * 做两件事 → 说一句 → 再做几件事，不是所有事堆在最上面、话都在最后
 */
export type FlowPart = { kind: 'work'; work: WorkView[] } | { kind: 'reply'; reply: ReplyView };

/** 一轮里的一段：开头的话（开轮那批，或轮里后插的一句）→ 这段做的事和说的话，按发生先后排在 flow 里；work、reply 是这段合起来的 */
export interface RoundSegment {
  asks: AskView[];
  flow: FlowPart[];
  work: WorkView[];
  reply: ReplyView[];
}

/**
 * 这一轮改过的一个文件（老板 2026-12-08：“最后这个文件的变化不显示”）：写入、改动成功的才算（工具结果里记着文件，Codex 是改文件那条记录里记着），子代理改的也算。
 * 加减几行从工具结果里的改动算（Claude Code 的 structuredPatch；新建的整份都是加的）；这个文件有哪一次改动没给改动内容，就不写行数，免得少算
 */
export interface FileChangeView {
  /** 完整路径 */
  path: string;
  /** 文件名 */
  name: string;
  /** 这一轮里新建的 */
  created?: boolean;
  added?: number;
  removed?: number;
}

export interface RoundView {
  id: string;
  /** 同一轮可被其他事件切开，渲染键包含尝试号和块起点。 */
  key?: string;
  segments: RoundSegment[];
  asks: AskView[];
  work: WorkView[];
  /** 这一轮改过的文件，按第一次改的先后（见 FileChangeView）；轮结束后画在最后 */
  changes: FileChangeView[];
  live: boolean;
  startPhase?: 'queued' | 'starting';
  /** 这轮说的话：一条 speech（回复）一项，按发生先后 */
  reply: ReplyView[];
  /**
   * 模型正在说、还没说完的那一段（累计的 MD 原文）：接在 reply 后面显示；完整的 speech 一到它就没了、那段进 reply。
   * 草稿只预览，不进入正式发言列表。
   */
  draft?: string;
  cards: CardView[];
  /** 不是正常结束：中止了、要核对 */
  end?: 'terminated' | 'needsReconciliation';
  /** 厂商没给的字段数（展开工作现场时说明） */
  unavailable: number;
  /**
   * 模型在这一轮里动过手：说了话、调了工具、跑了命令、改了文件、出了思考记录……（message / intervention / interrupt / vendorEvent 之外的任何一条记录），或者正在说（有 draft）。
   * 没动过手时这轮里挂着的 queued / dispatching 都是开轮那批话，不写投递说明；各视图共用该判断（2026-12-06）。
   */
  acted: boolean;
}

/**
 * 引擎发的系统消息（system.messages：报错、提醒、通知）：不进“找老板的事”，也不做成决策卡（老板 2026-12-06）。
 * 属于某个岗位的 execution.* 在它的对话页顶上出横幅；runtime.*、budget.alert 及无 sourceRole 的系统消息在窗口右下角出卡。
 */
export interface ReminderView {
  id: string;
  kind: string;
  roleId?: string;
  /** 发提醒的岗位名：全局卡的标题前写“岗位名 · ”；世界级系统消息没有岗位 */
  role?: string;
  body: string;
  /**
   * 同一种提醒里分的情况，两套界面按它写标题。现在只有 execution.invalidReport 分：引擎一种管几件事，正文是固定的几句
   * （引擎 execution/dispatch.ts 的 markUnconfirmed）：unsent 没发出去、已放回队列；held 连续几次没发出去、引擎停了重试，等新来信；
   * format 交回的汇报格式不对；unconfirmed 结果没能记下、待核对
   */
  variant?: 'unsent' | 'held' | 'format' | 'unconfirmed';
  /** 引擎在一条提醒里记的连续次数（正文里的“连续第 N 次”“连续 N 次”）：并成一条时按它算“共 N 次” */
  repeats?: number;
  /** 本机“关上”记的是 条目 id + 更新时间：同一条更新了会再出来 */
  stamp: string;
}

export interface ChatView {
  /** 对话的是哪个岗位（切模型要用） */
  roleId?: string;
  /** 还没读过这个人的对话（见 ChatWorld.loading）：页面不画“空对话”，读回来时已有的话不当成刚发的 */
  loading?: boolean;
  error?: string;
  role: { name: string; status: AgentStatus };
  /** 这一轮正在跑（starting / inRound）：输入框是插话、发送键空着时是停止。和状态点分开算——等你的卡没处理时它也可能在干活 */
  busy: boolean;
  rounds: RoundView[];
  cursor?: string;
  paging?: boolean;
  paged?: boolean;
  /** 已发出、还没进任何一轮的话 */
  queued: AskView[];
  /** queued 里有开轮那批话：时间线已收录，岗位还没有开轮。页面在它们下面出“等待启动” */
  starting: boolean;
  /** 输入框里正在纠正的那件事 */
  correcting?: string;
  /** 这个岗位还开着的非批准类的事（要材料、问冲突……）：接在消息流最后，老板在这里回话就是处理它；系统提醒不算，见 reminders */
  asks: CardView[];
  /** 这个岗位还开着的系统提醒（execution.*）：对话页顶上的横幅 */
  reminders: ReminderView[];
  /** 下一轮用的 Agent 和模型（agents.bindings）；还没选 Agent 和临时 Worker 没有，输入框旁不显示（Spec §3 对话 · 切模型） */
  activeSeat?: boolean;
  model?: { harness: string; model: string; effort: string };
  /** 岗位选的那家 Agent 能选的权限模式和现在选的哪种（current 空 = 没选，Agent 照它原来的设置跑）；那家没报就没有 */
  permission?: { modes: PermissionMode[]; current: string; pendingLabel?: string };
  /** 就地连接 Agent 的进度（见 ChatWorld.connect）：pending = 正在连；done = 这个窗口里刚连上，引擎的“缺账号”提醒还开着也不算没连上 */
  connect?: 'pending' | 'done';
  /** 在卡上点了登录：pending = 等终端里登录完；done = 登录完了（重读本机 Agent） */
  login?: 'pending' | 'done';
  /** 重新扫描过几次本机 Agent（见 ChatWorld.scans） */
  scans?: number;
  /** 这个岗位选的 Agent 从哪来（World.agents）：missing = 还没选，unavailable = 选的那家这台机器上用不了；没读到和临时 Worker 没有 */
  agent?: AgentSource;
  bindingStatus?: 'loading' | 'failed';
}

/** 读文件、写文件、改文件的工具（Claude Code、Codex 自带的） */
const readTools = new Set(['Read', 'NotebookRead', 'read_file']);
const writeTools = new Set(['Write']);
const editTools = new Set(['Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch']);

const workKind = (i: RoundActivityItem): WorkKind => {
  if (isThinking(i)) return 'think';
  const tool = i.activity.toolName ?? '';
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
      if (readTools.has(tool)) return 'read';
      if (writeTools.has(tool)) return 'write';
      if (editTools.has(tool)) return 'file';
      return /grep|glob|search|find|^LS$/i.test(tool) ? 'search' : 'tool';
  }
};

/** 读、写、改的是哪个文件：入参里的路径（Claude Code 的 file_path / notebook_path），别家报的改文件记录里的第一个文件 */
function fileOf(i: RoundActivityItem): string | undefined {
  if (i.activity.kind === 'fileChange') return i.activity.files?.[0];
  try {
    const input = JSON.parse(i.body) as { file_path?: unknown; notebook_path?: unknown };
    const path = input.file_path ?? input.notebook_path;
    return typeof path === 'string' && path ? path : undefined;
  } catch {
    return undefined;
  }
}

/** 一组事合起来怎么说的那几种（都是动词开头，界面前面加“已”就是做完了）；send 是发消息给别的岗位，给把传话也算成一件事的界面用 */
const summaryWords: Record<WorkKind, (n: number) => string> = {
  read: (n) => `读取 ${n} 个文件`,
  write: (n) => `写入 ${n} 个文件`,
  file: (n) => `修改 ${n} 个文件`,
  command: (n) => `运行 ${n} 个命令`,
  search: (n) => `搜索 ${n} 次`,
  subagent: (n) => `派出 ${n} 个子代理`,
  task: (n) => `启动 ${n} 个后台任务`,
  tool: (n) => `调用 ${n} 次工具`,
  think: (n) => (n === 1 ? '思考' : `思考 ${n} 次`),
  send: (n) => `发出 ${n} 条消息`,
};

/** 正在做哪一种事时，三个点前面写什么（老板 2026-12-10：三个点那会儿要显示状态，比如思考、命令） */
const doingWords: Record<WorkKind, string> = {
  send: '正在发送消息',
  command: '正在运行命令',
  read: '正在读取文件',
  write: '正在写入文件',
  file: '正在修改文件',
  search: '正在搜索',
  subagent: '子代理在做事',
  task: '正在启动后台任务',
  tool: '正在调用工具',
  think: '思考中',
};

/** 还没开轮、正在为刚发的话开轮（ChatView.starting）时三个点前面写的字 */
export const startingStatus = '等待启动';

/**
 * 这一轮现在在干什么：三个点前面那几个字（老板 2026-12-10：“三个点加载时期没显示状态，比如思考，命令等”）。
 * 轮没开着、或模型正在说（有 draft，字一个个出来就是状态）时没有。
 * 在等老板批准一步操作（还没答的请求权限卡在 ChatView.asks 里，答完才挂到轮上）写“等你批准”；最近那件事还没出结果写它在做什么（“正在运行命令”……）；别的时候都是“思考中”。
 * 思考是想完才作为一件事（think）报上来的，想的过程中没有记录，所以“思考中”就是模型收下了、这会儿没在做别的事，分不出真在想还是在等它开口。
 */
export function roundStatus(round: RoundView, asks: readonly CardView[]): string | undefined {
  if (!round.live || round.draft !== undefined) return undefined;
  if (round.startPhase) return round.startPhase === 'queued' ? '等待启动资源' : '启动中';
  if (asks.some((c) => c.status === 'open' && c.kind === permissionAsk)) return '等你批准';
  const flow = round.segments.findLast((p) => p.flow.length > 0)?.flow;
  const tail = flow?.at(-1);
  const step = tail?.kind === 'work' ? tail.work.at(-1) : undefined;
  return step?.running ? doingWords[step.kind] : '思考中';
}

/**
 * 连着做的一组事合起来的一句（照 Claude 桌面端的“已运行 2 个命令”）：按种类数，种类按第一次出现的先后，用“、”连，比如“读取 2 个文件、运行 1 个命令”。
 * 读、写、改按文件数（同一个文件读两遍算一个，不知道是哪个文件的各算一个），别的按次数。不带“已”“正在”，界面自己加
 */
export function workSummary(work: readonly { kind: WorkKind; path?: string | undefined }[]): string {
  const seen = new Map<WorkKind, Set<string>>();
  work.forEach((w, k) => {
    const set = seen.get(w.kind) ?? new Set<string>();
    set.add(w.path && (w.kind === 'read' || w.kind === 'write' || w.kind === 'file') ? w.path : `#${k}`);
    seen.set(w.kind, set);
  });
  return [...seen].map(([kind, set]) => summaryWords[kind](set.size)).join('、');
}

/** 改动里加了几行、删了几行：Claude Code 写入、改文件的工具结果（新建的是整份内容，改的是 structuredPatch 的每一块）；认不出就是不知道 */
function linesOf(vendorResult: string | undefined): { created: boolean; added: number; removed: number } | undefined {
  if (!vendorResult) return undefined;
  try {
    const r = JSON.parse(vendorResult) as { type?: unknown; content?: unknown; structuredPatch?: unknown };
    if (r.type === 'create' && typeof r.content === 'string') {
      const lines = r.content.split('\n');
      return { created: true, added: lines.at(-1) === '' ? lines.length - 1 : lines.length, removed: 0 };
    }
    if (!Array.isArray(r.structuredPatch)) return undefined;
    let added = 0;
    let removed = 0;
    for (const hunk of r.structuredPatch as { lines?: unknown }[]) {
      if (!Array.isArray(hunk?.lines)) return undefined;
      for (const line of hunk.lines) {
        if (typeof line !== 'string') continue;
        if (line.startsWith('+')) added++;
        else if (line.startsWith('-')) removed++;
      }
    }
    return { created: false, added, removed };
  } catch {
    return undefined;
  }
}

/** 这一轮改过的文件（见 FileChangeView）：all 是这一轮的全部记录，子代理改的也算 */
function changesOf(all: RoundActivityView): FileChangeView[] {
  const out = new Map<string, FileChangeView & { unknown?: boolean }>();
  for (const i of all.items) {
    const kind = i.activity.kind;
    if ((kind !== 'toolResult' && kind !== 'fileChange') || i.activity.isError || !i.activity.files?.length) continue;
    // 工具结果算一次改动，带着行数；Codex 改文件的开始、做完各记一条，不带行数，同一个文件只记一次
    const lines = kind === 'toolResult' ? linesOf(i.activity.vendorResult) : undefined;
    for (const path of i.activity.files) {
      const had = out.get(path);
      if (had && kind === 'fileChange') continue;
      const one = had ?? { path, name: baseName(path) };
      if (!lines) one.unknown = true;
      else {
        if (!had && lines.created) one.created = true;
        one.added = (one.added ?? 0) + lines.added;
        one.removed = (one.removed ?? 0) + lines.removed;
      }
      out.set(path, one);
    }
  }
  return [...out.values()].map(({ unknown, added, removed, ...f }) => ({ ...f, ...(unknown ? {} : { added: added ?? 0, removed: removed ?? 0 }) }));
}

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

export function relayOf(i: RoundActivityItem): { messageId?: string; body: string; recipients: string[] } | undefined {
  if (i.activity.kind !== 'toolCall' || !/conversation[._]send$/.test(i.activity.toolName ?? '')) return undefined;
  const input = toolInput(i.body);
  const rawParams = input?.['params'] && typeof input['params'] === 'object' ? (input['params'] as Record<string, unknown>) : input;
  if (!rawParams || typeof rawParams['body'] !== 'string' || !Array.isArray(rawParams['recipients'])) return undefined;
  const recipients = rawParams['recipients'].map((r: unknown) => (r as { roleId?: unknown } | null)?.roleId).filter((id): id is string => typeof id === 'string');
  const toOwner = rawParams['recipients'].length === 0 && typeof rawParams['conversationId'] === 'string' && rawParams['conversationId'].startsWith('owner/');
  if (!recipients.length && !toOwner) return undefined;
  return { ...(typeof rawParams['messageId'] === 'string' ? { messageId: rawParams['messageId'] } : {}), body: rawParams['body'], recipients };
}

const isWork = (i: RoundActivityItem) => (['toolCall', 'command', 'fileChange', 'subagent', 'backgroundTask'].includes(i.activity.kind) || isThinking(i));

const parseJsonObject = (s: string | undefined): Record<string, unknown> | undefined => {
  if (!s) return undefined;
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

const nonEmptyStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** 各家驱动派子代理的工具（Claude Code 的 Agent / Task、Antigravity 的 invoke_subagent） */
const subagentTool = (i: RoundActivityItem) => /^(Agent|Task|invoke_subagent)$/.test(i.activity.toolName ?? '');

interface SubagentAnalysis {
  echo: (i: RoundActivityItem) => boolean;
  taskToCall: Map<string, string>;
  failedByCall: Set<string>;
}

/**
 * 整轮共享的子代理关联分析（跨 all.items 与 latestProgress）：
 * 1. 从显式调用（Agent / Task / invoke_subagent / 带 toolName 的 subagent）收集 calls；
 * 2. 从 activity.toolCallId/taskId、JSON 正文里的 tool_use_id/task_id/child.taskId、vendorResult 及 latestProgress 建立 taskId <-> toolCallId 映射；
 * 3. 运行中仅带 taskId 的过程事件（background_tasks_changed、driver.subagent 等在 toolResult / task_started 到达前），按 description 或出现顺序挂回尚未绑定的派出调用，避免运行中画出一排空“交给子代理”；
 * 4. Codex 无 toolName 的子代理（item/started + item/completed 共用同一 toolCallId）及独立 taskId 的多次过程事件合并为一条，失败状态同步到主项。
 */
export function analyzeSubagents(all: RoundActivityView): SubagentAnalysis {
  const calls = new Set<string>();
  const callOrder: string[] = [];
  const callIndex = new Map<string, number>();
  const callDesc = new Map<string, string>();

  for (let idx = 0; idx < all.items.length; idx++) {
    const i = all.items[idx]!;
    if (i.activity.kind !== 'toolResult' && i.activity.toolName && i.activity.toolCallId && (subagentTool(i) || i.activity.kind === 'subagent')) {
      const id = i.activity.toolCallId;
      if (!calls.has(id)) {
        calls.add(id);
        callOrder.push(id);
        callIndex.set(id, idx);
      }
      const input = toolInput(i.body);
      const desc = nonEmptyStr(input?.['description']) ?? nonEmptyStr(input?.['Role']) ?? nonEmptyStr(input?.['prompt']) ?? nonEmptyStr(input?.['Prompt']);
      if (desc && !callDesc.has(id)) callDesc.set(id, desc);
    }
  }

  // 普通工具结果可能有几 MB。没有子代理时无需为关联任务解析它们。
  if (!calls.size && !all.items.some(i => i.activity.kind === 'subagent' && !i.activity.toolName)) {
    return { echo: () => false, taskToCall: new Map(), failedByCall: new Set() };
  }
  const taskToCall = new Map<string, string>();
  const callToTasks = new Map<string, Set<string>>();
  const bind = (taskId: string, callId: string) => {
    if (!taskToCall.has(taskId)) taskToCall.set(taskId, callId);
    const set = callToTasks.get(callId) ?? new Set<string>();
    set.add(taskId);
    callToTasks.set(callId, set);
  };

  const extractIds = (item: RoundActivityItem) => {
    const bodyObj = parseJsonObject(item.body);
    const childObj = bodyObj && typeof bodyObj['child'] === 'object' && bodyObj['child'] && !Array.isArray(bodyObj['child'])
      ? (bodyObj['child'] as Record<string, unknown>)
      : undefined;
    const vendorObj = parseJsonObject(item.activity.vendorResult);
    const callId =
      item.activity.toolCallId ??
      nonEmptyStr(bodyObj?.['tool_use_id']) ??
      nonEmptyStr(bodyObj?.['toolCallId']) ??
      nonEmptyStr(childObj?.['toolCallId']) ??
      nonEmptyStr(vendorObj?.['tool_use_id']);
    const vendorTask =
      nonEmptyStr(vendorObj?.['backgroundTaskId']) ??
      (vendorObj?.['status'] === 'async_launched' || vendorObj?.['status'] === 'remote_launched' ? nonEmptyStr(vendorObj?.['agentId']) : undefined) ??
      nonEmptyStr(vendorObj?.['task_id']);
    const taskId =
      item.activity.taskId ??
      nonEmptyStr(bodyObj?.['task_id']) ??
      nonEmptyStr(bodyObj?.['taskId']) ??
      nonEmptyStr(childObj?.['taskId']) ??
      vendorTask;
    return { callId, taskId, bodyObj, childObj };
  };

  // 第 1 步：显式关联（同一条记录或进度同时给出 taskId 与已知 callId）
  for (const i of all.items) {
    const { callId, taskId } = extractIds(i);
    if (taskId && callId && calls.has(callId)) bind(taskId, callId);
  }
  for (const p of all.latestProgress ?? []) {
    const pObj = parseJsonObject(p.body);
    const callId = p.toolCallId ?? nonEmptyStr(pObj?.['tool_use_id']) ?? nonEmptyStr(pObj?.['toolCallId']);
    const taskId = p.taskId ?? nonEmptyStr(pObj?.['task_id']) ?? nonEmptyStr(pObj?.['taskId']);
    if (taskId && callId && calls.has(callId)) bind(taskId, callId);
  }

  // 第 2 步：运行中仅有 taskId、还没有 tool_use_id 的过程事件（background_tasks_changed / driver.subagent 等）
  // 仅当存在尚未绑定的显式子代理调用时才配对，避免把真正无关的独立 task 误吞
  const unboundCalls = callOrder.filter((id) => !callToTasks.has(id));
  if (unboundCalls.length > 0) {
    const seenTasks = new Map<string, { firstIdx: number; desc?: string }>();
    for (let idx = 0; idx < all.items.length; idx++) {
      const i = all.items[idx]!;
      if (i.activity.kind !== 'subagent' || i.activity.toolName) continue;
      const { taskId, bodyObj } = extractIds(i);
      if (!taskId || taskToCall.has(taskId)) continue;
      const desc = nonEmptyStr(bodyObj?.['description']);
      const prev = seenTasks.get(taskId);
      if (!prev) seenTasks.set(taskId, { firstIdx: idx, ...(desc ? { desc } : {}) });
      else if (!prev.desc && desc) prev.desc = desc;
    }
    const remainingCalls = new Set(unboundCalls);
    // 先按 description 精确配对
    for (const [taskId, info] of seenTasks) {
      if (!info.desc) continue;
      const match = [...remainingCalls].find((cid) => (callIndex.get(cid) ?? Infinity) < info.firstIdx && callDesc.get(cid) === info.desc);
      if (match) {
        bind(taskId, match);
        remainingCalls.delete(match);
      }
    }
    // 剩余未绑定任务按出现顺序配对给此前尚未绑定的调用
    for (const [taskId, info] of seenTasks) {
      if (taskToCall.has(taskId)) continue;
      const match = [...remainingCalls].find((cid) => (callIndex.get(cid) ?? Infinity) < info.firstIdx);
      if (match) {
        bind(taskId, match);
        remainingCalls.delete(match);
      }
    }
  }

  // 第 3 步：无 toolName 的同 toolCallId（Codex started/completed）及无 callId 的同 taskId 去重
  const firstNamelessByCall = new Map<string, string>();
  const firstNamelessByTask = new Map<string, string>();
  const failedByCall = new Set<string>();
  for (const i of all.items) {
    if (i.activity.kind !== 'subagent' || i.activity.toolName) continue;
    const { callId, taskId, bodyObj } = extractIds(i);
    if (callId && !calls.has(callId)) {
      if (!firstNamelessByCall.has(callId)) firstNamelessByCall.set(callId, i.sourceId);
      const status = nonEmptyStr(bodyObj?.['status']);
      if (status === 'failed' || status === 'declined' || i.activity.isError) failedByCall.add(callId);
    } else if (!callId && taskId && !taskToCall.has(taskId)) {
      if (!firstNamelessByTask.has(taskId)) firstNamelessByTask.set(taskId, i.sourceId);
    }
  }

  const echo = (i: RoundActivityItem): boolean => {
    if (i.activity.kind !== 'subagent' || i.activity.toolName) return false;
    const { callId, taskId } = extractIds(i);
    if (callId && calls.has(callId)) return true;
    if (taskId && taskToCall.has(taskId)) return true;
    if (callId && firstNamelessByCall.has(callId) && firstNamelessByCall.get(callId) !== i.sourceId) return true;
    if (!callId && taskId && firstNamelessByTask.has(taskId) && firstNamelessByTask.get(taskId) !== i.sourceId) return true;
    return false;
  };

  return { echo, taskToCall, failedByCall };
}

/** 把 latestProgress 的正文（可能是纯文本，也可能是 Claude Code task_progress / tool_progress JSON）提炼成简短可读文本 */
function formatProgress(body: string): string | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  const obj = parseJsonObject(trimmed);
  if (!obj) {
    const first = trimmed.split('\n').find((l) => l.trim())?.trim();
    return first || undefined;
  }
  const summary = nonEmptyStr(obj['summary']);
  if (summary) return summary;
  const description = nonEmptyStr(obj['description']);
  if (description) return description;
  const lastTool = nonEmptyStr(obj['last_tool_name']);
  if (lastTool) return `正在执行 ${lastTool}`;
  if (obj['type'] === 'tool_progress' && typeof obj['elapsed_time_seconds'] === 'number' && Number.isFinite(obj['elapsed_time_seconds'])) {
    const secs = Math.max(0, Math.round(obj['elapsed_time_seconds']));
    return `已运行 ${secs} 秒`;
  }
  return nonEmptyStr(obj['message']) ?? nonEmptyStr(obj['status']);
}

/** all 是这一轮的全部记录（含子代理的）：view 里去掉了子代理的话和事（见 own），子代理的只读记录从 all 里取 */
function workView(w: World, view: RoundActivityView, all = view, sub = analyzeSubagents(all)): WorkView[] {
  const results = new Map(all.items.filter((i) => i.activity.kind === 'toolResult' && i.activity.toolCallId).map((i) => [i.activity.toolCallId, i]));
  const progressByCall = new Map<string, { seq: number; text: string }>();
  const progressByTask = new Map<string, { seq: number; text: string }>();
  for (const p of view.latestProgress ?? []) {
    const text = formatProgress(p.body);
    if (!text) continue;
    const pObj = parseJsonObject(p.body);
    const taskId = p.taskId ?? nonEmptyStr(pObj?.['task_id']) ?? nonEmptyStr(pObj?.['taskId']);
    const directCall = p.toolCallId ?? nonEmptyStr(pObj?.['tool_use_id']) ?? nonEmptyStr(pObj?.['toolCallId']);
    const callId = directCall ?? (taskId ? sub.taskToCall.get(taskId) : undefined);
    if (callId) {
      const prev = progressByCall.get(callId);
      if (!prev || p.sourceSequence >= prev.seq) progressByCall.set(callId, { seq: p.sourceSequence, text });
    }
    if (taskId) {
      const prev = progressByTask.get(taskId);
      if (!prev || p.sourceSequence >= prev.seq) progressByTask.set(taskId, { seq: p.sourceSequence, text });
    }
  }
  const receipts = dispatchReceiptsIn(view);
  const nameOf = (id: string) => roleName(w, id);
  const children = new Map<string, RoundActivityItem[]>();
  for (const i of all.items) {
    const parent = i.activity.parentToolCallId;
    if (parent) children.set(parent, [...(children.get(parent) ?? []), i]);
  }
  const failedCall = (i: RoundActivityItem) =>
    !!(
      i.activity.isError ||
      (i.activity.toolCallId && (results.get(i.activity.toolCallId)?.activity.isError || sub.failedByCall.has(i.activity.toolCallId)))
    );
  const worldAddr = w.organization.worlds[0]?.world;
  const orgObjects = w.organization.worlds[0]?.structure?.objects ?? [];
  const isLocalActiveRole = (addr: { worldId: string; deviceId: string; instanceId: string; roleId: string } | undefined): string | undefined => {
    if (!addr) return undefined;
    if (worldAddr && (addr.worldId !== worldAddr.worldId || addr.deviceId !== worldAddr.deviceId || addr.instanceId !== worldAddr.instanceId)) return undefined;
    if (w.workers.workers.some((x) => x.worker.role.roleId === addr.roleId && x.worker.archived)) return undefined;
    if (orgObjects.some((o) => o.subject.kind === 'role' && o.subject.id === addr.roleId && o.archived)) return undefined;
    return addr.roleId;
  };
  return view.items.filter((i) => isWork(i) && !sub.echo(i)).map((i) => {
    const p =
      (i.activity.toolCallId ? progressByCall.get(i.activity.toolCallId)?.text : undefined) ??
      (i.activity.taskId ? progressByTask.get(i.activity.taskId)?.text : undefined);
    const receipt = receipts.get(i.sourceId);
    const id = receipt?.assignmentId;
    const a = id ? w.dispatches?.get(id) : undefined;
    const dispatch = dispatchStatus(w, a, receipt);
    const toAddr = a && !a.remoteOriginal ? (a.state?.assignee ?? a.claim?.claimant.role ?? a.assignment.offeredTo) : undefined;
    const to = isLocalActiveRole(toAddr);
    const targetRoleId = to ?? receipt?.worker?.roleId;
    const resolvedName = targetRoleId ? nameOf(targetRoleId) : undefined;
    const targetName = (resolvedName && resolvedName !== targetRoleId ? resolvedName : undefined) ?? receipt?.displayName;
    const kids = i.activity.toolCallId ? children.get(i.activity.toolCallId) : undefined;
    const kind = kids || subagentTool(i) ? 'subagent' : workKind(i);
    const path = kind === 'read' || kind === 'write' || kind === 'file' ? fileOf(i) : undefined;
    return {
      id: i.sourceId,
      kind,
      text: workText(i, nameOf, targetName),
      ...(path ? { path } : {}),
      failed: failedCall(i),
      ...(p ? { progress: p } : {}),
      ...(i.activity.toolCallId && !results.has(i.activity.toolCallId) ? { running: true as const } : {}),
      ...(kind === 'think' && i.body.trim() ? { thought: i.body.trim() } : {}),
      ...(dispatch ? { dispatch } : {}),
      ...(to ? { roleId: to } : {}),
      ...(kids ? { record: recordOf(i, kids, children, nameOf, failedCall, sub.echo) } : {}),
    };
  });
}

function recordOf(
  call: RoundActivityItem,
  kids: RoundActivityItem[],
  allChildren: Map<string, RoundActivityItem[]>,
  nameOf: (id: string) => string,
  failed: (i: RoundActivityItem) => boolean,
  echo: (i: RoundActivityItem) => boolean,
): SubagentRecord {
  const input = toolInput(call.body);
  const rawPrompt = nonEmptyStr(input?.['prompt']) ?? nonEmptyStr(input?.['Prompt']);
  const prompt = rawPrompt;
  const steps: SubagentRecord['steps'] = [];
  const visited = new Set<string>(call.activity.toolCallId ? [call.activity.toolCallId] : []);
  const collect = (list: RoundActivityItem[]) => {
    for (const i of list) {
      if (echo(i)) continue;
      if (i.activity.kind === 'speech') {
        if (i.body.trim()) steps.push({ id: i.sourceId, kind: 'speech', text: i.body.trim(), failed: false });
        continue;
      }
      const relay = relayOf(i);
      if (relay) {
        const who = relay.recipients.length ? relay.recipients.map(nameOf).join('、') : undefined;
        const body = relay.body.trim();
        steps.push({ id: i.sourceId, kind: 'tool', text: who ? `发消息给 ${who}${body ? `：${body}` : ''}` : `发消息${body ? `：${body}` : ''}`, failed: failed(i) });
        continue;
      }
      if (!isWork(i)) continue;
      steps.push({ id: i.sourceId, kind: subagentTool(i) ? 'subagent' : workKind(i), text: workText(i, nameOf), failed: failed(i) });
      const cid = i.activity.toolCallId;
      if (cid && !visited.has(cid)) {
        const nested = allChildren.get(cid);
        if (nested?.length) {
          visited.add(cid);
          collect(nested);
        }
      }
    }
  };
  collect(kids);
  return { ...(prompt ? { prompt } : {}), steps };
}

/** execution.invalidReport 是哪种情况：按引擎的那几句正文认（见 ReminderView.variant） */
const reportCase = (body: string): NonNullable<ReminderView['variant']> =>
  body.includes('已停止重试') ? 'held' : body.includes('没能发出去') ? 'unsent' : body.includes('格式不对') ? 'format' : 'unconfirmed';
const repeatsOf = (body: string) => Number(/连续(?:第)?\s*(\d+)\s*次/.exec(body)?.[1] ?? 0) || undefined;

/**
 * 没发出去的提醒引擎原地改（第几次、停没停重试），条目没有更新时间：本机“关上”的记号带上情况，
 * 从“已放回队列”变成“已停止重试”时再出来，只是次数加一不再出来
 */
function reportFields(m: { itemId: string; kind: string; body: string; updatedAtMs?: number | undefined; createdAtMs?: number | undefined }): Pick<ReminderView, 'variant' | 'repeats' | 'stamp'> {
  const stamp = `${m.itemId}@${m.updatedAtMs ?? m.createdAtMs ?? 0}`;
  if (m.kind !== 'execution.invalidReport') return { stamp };
  const variant = reportCase(m.body);
  const repeats = repeatsOf(m.body);
  return { variant, ...(repeats ? { repeats } : {}), stamp: `${stamp}:${variant}` };
}

const reminderFromSystem = (w: World, m: SystemMessage): ReminderView => ({
  id: m.itemId,
  kind: m.kind,
  ...(m.sourceRole ? { roleId: m.sourceRole.roleId, role: roleName(w, m.sourceRole.roleId) } : {}),
  body: m.body,
  ...reportFields(m),
});

const reminderFromInbox = (w: World, i: InboxItem): ReminderView => ({
  id: i.itemId,
  kind: i.kind,
  roleId: i.sourceRole.roleId,
  role: roleName(w, i.sourceRole.roleId),
  body: i.body,
  ...reportFields(i),
});

/** 全部未关闭的系统消息提醒（优先用 world.systemMessages；老快照未填 systemMessages 时兜底从 inbox.items 里提取系统类） */
function openSystemReminders(w: World): ReminderView[] {
  if (w.systemMessages !== undefined) {
    return w.systemMessages.filter(isSystemMessageOpen).map((m) => reminderFromSystem(w, m));
  }
  return w.inbox.items
    .filter((i) => i.status === 'open' && isSystemKind(i.kind) && i.kind !== 'organization.changed')
    .map((i) => reminderFromInbox(w, i));
}

/** 全局的系统提醒（runtime.failed、runtime.buildFailed、budget.alert 以及不绑具体岗位的系统消息）：窗口右下角的卡，哪一页都出 */
export function globalReminders(w: World): ReminderView[] {
  return openSystemReminders(w).filter((r) => isGlobalSystemKind(r.kind) || !r.roleId);
}

/**
 * 岗位自己的记录：去掉它派出去的子代理（Claude Code 的 Agent / Task）在里面说的话、做的事（activity.parentToolCallId 是派它的那次调用）。
 * 那是子代理交回给岗位的笔记，不是岗位说给老板的话；岗位派它那一下照常是一件做的事（“交给子代理”）。
 * 老板 2026-12-08：RAW 派了两个查代码的子代理，它们满是路径和行号的笔记（还有一句英文 “Now engine loading.”）出在了老板对话里，像 RAW 一连回了两段。
 * 子代理结果回来时岗位自己醒来写给老板的话，引擎现在没记下（Chaunyzhang/rawdesk#27）
 */
const own = (r: RoundActivityView): RoundActivityView => ({ ...r, items: r.items.filter((i) => !i.activity.parentToolCallId) });

const actions = { send: '发消息给', ask: '问', dispatch: '派单给', deliver: '交货给', rework: '退回返工给' };
const replies = { pending: '等回复', answered: '已回复', closed: '已关闭' };

export function chatView(w: World): ChatView {
  const c = w.chat;
  const { entries, position } = c.timeline;
  const index = roundIndex(entries);
  const items = latestItems(inboxItems(w), entries);
  const askIds = new Set(entries.flatMap(e => e.kind === 'card' ? [e.value.itemId] : []));
  const received = new Set(entries.flatMap(e => e.kind === 'message' ? [e.value.messageId] : []));
  const asks: CardView[] = [];
  const cards = new Map<string, CardView>();
  for (const i of items.values()) {
    if (i.sourceRole.roleId !== c.roleId || i.questionState === 'held' || notice(i.kind)) continue;
    const attempt = w.approvals.get(i.itemId)?.round ?? i.permissionRequest?.round ?? i.round;
    if (!askIds.has(i.itemId)) {
      if (i.status === 'resolved' && i.kind !== permissionAsk && (!attempt || !index.has(attempt.attemptId))) continue;
      // 收件箱可能先看到刚放出的提问。已加载的轮必须等到同一份时间线给出卡的位置。
      if (i.questionState && (c.loading || (attempt && index.has(attempt.attemptId)))) continue;
    }
    const card = cardView(w, i, w.approvals.get(i.itemId));
    const response = i.responses?.findLast(r => r.kind === 'answer' || r.kind === 'decision');
    if (response?.mail && received.has(response.mail.messageId)) card.answeredByMail = true;
    if (i.status === 'open' && i.kind !== 'approval') asks.push(card);
    else cards.set(i.itemId, card);
  }
  const work = new Map<string, Map<string, WorkView>>();
  const linked = new Map<string, WorkView>();
  const outgoing = new Set(entries.flatMap(e => e.kind === 'action' ? [e.value.messageId] : []));
  const dispatched = new Set(entries.flatMap(e => e.kind === 'action' && e.action === 'dispatch' ? [e.value.causeId] : []));
  for (const [attempt, all] of index) {
    const r = own(all);
    const steps = new Map(workView(w, r, all).map(s => [s.id, s]));
    const ids = dispatchedIn(r);
    // 一次外发也会留工具调用，只有明确的消息编号或派单回执才能把两者并成一行。
    for (const i of r.items) {
      const step = steps.get(i.sourceId);
      if (!step || step.failed || i.activity.kind !== 'toolCall') continue;
      const input = toolInput(i.body);
      const params = input?.['params'] as Record<string, unknown> | undefined;
      const messageId = params?.['messageId'] ?? input?.['messageId'];
      const assignment = ids.get(i.sourceId);
      if (typeof messageId === 'string' && outgoing.has(messageId)) {
        linked.set('mail:' + messageId, step);
      } else if (assignment && dispatched.has(assignment)) {
        linked.set('dispatch:' + assignment, step);
      } else continue;
      steps.delete(i.sourceId);
    }
    work.set(attempt, steps);
  }
  const current = w.occupancy.get(c.roleId)?.attempt;
  const attempt = current?.state;
  const wait = w.waitingLaunch;
  const busy = attempt === 'starting' || attempt === 'inRound';
  const status = agentStatus(w.occupancy.get(c.roleId));
  const source = w.agents?.get(c.roleId);
  const ready = status !== 'paused' && status !== 'blocked' && status !== 'attention' && source !== 'missing' && source !== 'unavailable' && !w.manage?.dispatch.get(c.roleId)?.paused;
  const { rounds, queued, messages } = timelineBlocks(c.timeline, index, {
    work, cards, changes: changesOf,
    ...(wait && current?.state === 'starting' && current.tree?.launchId === wait.launchId &&
      current.binding.round.attemptId === wait.attemptId && { waitingAttemptId: wait.attemptId }),
    fallbackAttempt(id) {
      const i = items.get(id)!;
      const ref = w.approvals.get(id)?.round ?? i.permissionRequest?.round ?? i.round ??
        (i.kind === permissionAsk ? [...index.values()].find(r => r.items.some(x => x.sourceId === i.sourceId))?.round : undefined);
      return ref?.attemptId;
    },
    action(entry) {
      const { action, value: m } = entry;
      const step = linked.get('mail:' + m.messageId) ?? (action === 'dispatch' && m.causeId ? linked.get('dispatch:' + m.causeId) : undefined);
      const to = m.recipients.map(r => roleName(w, r.roleId)).join('、') || (m.conversationId.startsWith('owner/') ? '老板' : '');
      const assignment = step?.dispatch ?? (action === 'dispatch' && m.causeId ? dispatchStatus(w, w.dispatches?.get(m.causeId)) : undefined);
      const dispatch = m.recipients.length === 1 && entry.reasonCode && assignment?.state !== 'withdrawn' && assignment?.state !== 'delivered'
        ? waitingStatus(entry.reasonCode, entry, w.now)
        : assignment;
      return { kind: 'send', id: m.messageId, failed: false, original: m.body,
        text: to ? actions[action] + ' ' + to : '发消息',
        ...(action === 'ask' && m.askStatus && { askStatus: replies[m.askStatus] }),
        ...(dispatch && { dispatch }), ...(step?.roleId && { roleId: step.roleId }) };
    },
    incoming(e) {
      const sender = e.kind === 'message' ? e.value.sender : e.value.author;
      const owner = sender.kind === 'owner';
      const from = owner ? '老板' : sender.kind === 'role' ? roleName(w, sender.subjectId) : '系统';
      const base = { text: e.value.body, from, side: owner ? 'owner' as const : 'agent' as const };
      if (e.kind === 'blindReply') return { ...base, id: 'blind:' + e.value.replyId };
      const m = e.value;
      const fallback = !e.deliveryState ? c.deliveryStates?.get(m.messageId) : undefined;
      const state = e.deliveryState ?? fallback?.state;
      const issue = fallback ?? e;
      let delivery: AskView['delivery'];
      if (!e.readRound && (e.status === 'pending' || e.status === 'received')) {
        if (state === 'needsReconciliation') delivery = 'unconfirmed';
        else if (state === undefined && (busy || !owner || e.status === 'received')) delivery = e.status === 'pending' ? 'pending' : 'syncing';
        else if (state === 'queued') delivery = 'queued';
        else if (state === 'nextRound') delivery = busy ? 'afterRound' : 'unread';
        else if (state === 'dispatching') delivery = busy ? 'inject' : 'syncing';
        else if (!busy && !ready) delivery = 'waitStart';
      }
      const blocked = delivery === 'queued' && issue.reasonCode && blockedText(waitingStatus(issue.reasonCode, issue, w.now));
      return { ...base, id: m.messageId, ...(delivery && { delivery }), ...(blocked && { blocked }),
        ...(m.attachments?.length && { files: m.attachments.map(attachedFile) }) };
    },
  });
  for (const p of c.sending ?? []) {
    if (messages.has('mail:' + p.messageId)) continue;
    queued.push({ id: p.messageId, text: p.text, side: 'owner', from: '老板',
      delivery: p.failed ? 'failed' : p.receipt ?? 'sending',
      ...(p.failReason && { failReason: p.failReason }),
      ...(p.files?.length && { files: p.files.map(pendingFile) }) });
  }
  const starting = !rounds.some(r => r.live) && (!busy || attempt === 'starting') && ready && queued.some(a => !a.delivery && a.side === 'owner');
  const reminders = openSystemReminders(w).filter(r => isRoleSystemKind(r.kind) && r.roleId === c.roleId);
  const isWorker = w.workers.workers.some(x => x.worker.role.roleId === c.roleId);
  const correcting = c.correcting ? [...index.values()].flatMap(r => r.items).find(i => i.sourceId === c.correcting)?.body : undefined;
  return {
    roleId: c.roleId,
    ...(position.nextCursor && { cursor: position.nextCursor }),
    ...(c.paged && { paged: true }),
    ...(c.paging && { paging: true }),
    ...(c.loading && { loading: true }),
    ...(c.error && { error: c.error }),
    role: { name: roleName(w, c.roleId), status },
    busy, rounds, queued, starting,
    ...(correcting ? { correcting } : {}),
    asks,
    reminders,
    ...(!isWorker && !w.seats && c.roleId ? { bindingStatus: w.bindingFailed ? 'failed' as const : 'loading' as const } : {}),
    ...((w.seats?.get(c.roleId)?.occupancyGeneration ?? 0) > 0 && { activeSeat: true }),
    ...modelOf(w, c.roleId),
    ...permissionOf(w, c.roleId),
    ...(c.connect ? { connect: c.connect } : {}),
    ...(c.login ? { login: c.login } : {}),
    ...(c.scans ? { scans: c.scans } : {}),
    ...(!isWorker && w.agents?.has(c.roleId) ? { agent: w.agents.get(c.roleId)! } : {}),
  };
}

/** 下一轮用的 Agent 和模型（agents.bindings）；岗位没选 Agent（取不到 driverId）和临时 Worker 不给，输入框旁不显示 */
function modelOf(w: World, roleId: string): { model: NonNullable<ChatView['model']> } | Record<string, never> {
  if (w.workers.workers.some((x) => x.worker.role.roleId === roleId)) return {};
  const object = w.organization.worlds[0]?.structure?.objects.find((o) => o.subject.kind === 'role' && o.subject.id === roleId);
  if (!object) return {};
  const used = agentOf(w, roleId);
  if (!used?.driverId) return {};
  return { model: { harness: used.driverId, model: used.model ?? '', effort: used.reasoningEffort ?? '' } };
}

/** 目录未到时仍显示绑定上的权限，等可选项到达再开放切换。 */
function permissionOf(w: World, roleId: string): { permission: NonNullable<ChatView['permission']> } | Record<string, never> {
  if (w.workers.workers.some((x) => x.worker.role.roleId === roleId)) return {};
  const seat = w.seats?.get(roleId);
  const modes = seat?.driverId ? w.permissionModes?.get(seat.driverId) : undefined;
  if (!seat?.driverId) return {};
  const current = seat.permissionMode ?? '';
  if (modes?.length) return { permission: { modes, current } };
  const pendingLabel = current ? boundMode(seat.driverId, { mode: current, asks: false }).name : '默认权限';
  return { permission: { modes: [], current, pendingLabel } };
}

// ---------- 停靠栏：派单与交货 ----------

export interface AssignmentDetailView {
  /** 这个岗位一单都没有（停靠栏照样能打开，写一行空态） */
  none?: boolean;
  assignmentId?: string;
  /** offered 还没人接 / claimed 有人接了 / withdrawn 撤回了（AssignmentState.status） */
  status?: 'offered' | 'claimed' | 'withdrawn';
  blocked?: string;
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
  const origin = w.chat.timeline.entries.find(e => (e.kind === 'message' || e.kind === 'action') && e.value.messageId === a.assignment.origin.messageId);
  const assignee = a.state?.assignee?.roleId ?? a.claim?.claimant.role.roleId;
  const status = a.state?.status ?? (a.claim ? 'claimed' : 'offered');
  const dispatch = dispatchStatus(w, a);
  return {
    assignmentId: a.assignment.assignmentId,
    status,
    ...(dispatch?.reasonCode && { blocked: blockedText(dispatch) }),
    claimant: status === 'withdrawn' || !assignee ? '' : roleName(w, assignee),
    targets: objectsOf(w)
      .filter((o) => o.subject.kind === 'role' && !o.archived && o.subject.id !== assignee && !w.workers.workers.some((x) => x.worker.role.roleId === o.subject.id))
      // 不同业务里有同名岗位（两个 Leader）：前面带业务名
      .map((o) => {
        const business = businessName(w, o.subject.id);
        const name = o.values.displayName ?? o.subject.id;
        return { id: o.subject.id, name: business ? `${business} · ${name}` : name };
      }),
    brief: origin && 'value' in origin ? origin.value.body : '',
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
    .filter((g) => nodeOf(g.grant) === businessId)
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

type Objects = NonNullable<NonNullable<World["organization"]["worlds"][0]>['structure']>['objects'];

const objectsOf = (w: World): Objects => w.organization.worlds[0]?.structure?.objects ?? [];

/** 按模板声明的层级链接种类筛选岗位 → 岗位边；未声明时不猜，返回空数组 */
export function hierarchyEdges(objects: Objects, orgId: string | undefined, linkKinds: readonly string[]): OrganizationRelation[] {
  if (!linkKinds.length) return [];
  const kinds = new Set(linkKinds);
  return objects
    .flatMap((o) => o.values.relations ?? [])
    .filter((e) => kinds.has(e.kind) && e.from.kind === 'role' && e.to.kind === 'role' && (!orgId || !e.orgId || e.orgId === orgId));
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
  /** 所属组织 ID */
  orgId?: string;
  /** 所属组织名 */
  orgName?: string;
  /** 所属节点名 */
  business?: string;
  /** 所属节点的类别名（由模板提供，拿不到时为“节点”） */
  nodeKindLabel?: string;
  objectVersion: number;
  settingsVersion: number;
  settings: RoleSettings;
  /** 现在的状态，一句话 */
  state: string;
  paused: boolean;
  wakes: { id: string; time: string; repeat: string; prompt: string; active: boolean }[];
  revisions: RevisionView[];
  /** 装在这个岗位上的技能（设置里的 SkillRef：包 ID + 版本） */
  skills: string[];
  /** 岗位自己设的头像（data URL）；没设用 Agent 图标 */
  avatar?: string;
  /** 这次登记过的账号（绑账号时选；接口查不到以前登记的，Chaunyzhang/rawdesk#7） */
  accounts: { accountRef: string; driverId: string }[];
  /** 岗位用的 Agent（agents.bindings）：哪家、哪个登录、模型、思考强度、权限模式；还没选的是 undefined */
  agent?: AgentSeat;
  /** 各家 Agent 能选的权限模式（agents.list），按 driverId；没报的那家不出“权限模式” */
  permissionModes: Record<string, PermissionMode[]>;
  /** 本机登记的文件夹：装技能、选默认目录时从这里挑 */
  folders: FolderView[];
  /** 上级岗位 ID；空 = 没有上级 */
  supervisor: string;
  /** 模板已安装且声明了层级链接种类时可编辑；模板已卸或不在模板组织内时只读 */
  supervisorEditable: boolean;
  /** 能当它上级的：同一组织的岗位和世界直属岗位，不含自己和自己的下级 */
  supervisors: { id: string; name: string }[];
  /** 岗位自己的默认目录（refKey）；空 = 没设，跟节点的首选目录 */
  defaultRoot: string;
  /** 实际干活的目录：岗位默认目录 > 节点首选目录 > 世界办公目录 */
  workdir?: string;
  /**
   * 岗位自己没设默认目录时，实际沿用的是哪一层的（老板 2026-12-06：下层没设的沿用上一层，界面写明从哪一层沿用来）：
   * 节点岗位沿用节点的默认目录（引擎里叫首选），节点没有、或世界直属的沿用世界的默认目录（办公目录）；哪层都没有是 undefined。
   * 自己设了以后改不回沿用：引擎不能清掉 defaultRoot（OrganizationChanges 只能给新值）
   */
  inherited?: { path: string; from: 'node' | 'company'; name: string; kindLabel?: string };
  /** 临时 Worker：不单独设置，设置沿用派它的正式岗位（Worker 再派的顺着往上找到正式岗位），点了去那个岗位的岗位设置 */
  parent?: { id: string; name: string };
  /** 组织结构位置与执行范围分别维护。 */
  placement?: string;
  handoff?: import('./summary-handoff.js').HandoffNotice;
  /** 执行范围的节点，空值表示世界范围。 */
  businessId: string;
  /** 世界范围和可承载执行范围的节点 */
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
  /**
   * 工具（MCP）：世界里登记的服务器，这个岗位勾了哪些（settings.mcpServers，下一轮生效）；undefined = 还没读到。
   * awaitingOwner：服务器带凭据、改过以后老板还没在公司设置里重新保存，勾了也不会给岗位
   */
  tools?: { name: string; summary: string; selected: boolean; awaitingOwner: boolean }[];
  /** 这一轮正在跑的子 Agent；id 空 = 引擎还没分编号，停不了 */
  subagents: { key: string; id?: string; label: string }[];
  /** 读不出来的区块，一句人话 */
  errors: { wakes?: string; revisions?: string; mcp?: string };
}

const states: Record<string, string> = {
  starting: '启动中',
  inRound: '运行中',
  waitingOwner: '待处理',
  waitingCondition: '等待中',
  idle: '空闲',
  released: '会话已释放',
  paused: '已暂停',
  terminated: '已中止',
  needsReconciliation: '待核对',
};

const fieldNames: Record<string, string> = {
  displayName: '名称',
  responsibility: '职责',
  relations: '链接',
  executionScope: '所属范围',
  permissionTags: '权限',
  roots: '工作目录',
  defaultRoot: '默认目录',
  office: '默认目录',
  settings: '设置',
  prompt: '提示词',
  soul: '个性',
  rules: '规则',
  defaultHelperRoleId: '默认帮手',
  terminal: '是否末端',
  configurations: '岗位配置',
  selectedConfiguration: '当前配置',
  skills: '技能',
};

/** 一条修改记录（岗位、业务、公司的“修改记录”共用） */
export interface RevisionView {
  version: number;
  who: string;
  fields: string;
  what: 'object' | 'settings';
}

/** revisions.list 读回来的修改记录，新的在前；key 是“kind:id”（role / node / company） */
const revisionsOf = (w: World, key: string): RevisionView[] =>
  [...(w.manage?.revisions.get(key) ?? [])]
    .sort((a, b) => b.version - a.version)
    .map((r) => ({
      version: r.version,
      who: r.author.kind === 'owner' ? '老板' : roleName(w, r.author.subjectId),
      fields: r.changedFields.map((f) => fieldNames[f.split('.').at(-1) ?? f] ?? f).join('、') || '—',
      what: r.changedFields.some((f) => f.startsWith('settings')) ? 'settings' : 'object',
    }));

const repeatText = (rule?: string) => (!rule ? '只一次' : repeats.find((r) => r.rule === rule)?.label ?? rule);

export function rolePanelView(w: World, roleId: string): RolePanelView {
  const structure = w.organization.worlds[0]?.structure;
  const objects = structure?.objects ?? [];
  const orgs = (structure?.orgs ?? []).filter((o) => !o.archived);
  const orgById = new Map(orgs.map((o) => [o.id, o]));
  const object = objects.find((o) => o.subject.kind === 'role' && o.subject.id === roleId);
  const worker = w.workers.workers.find((x) => x.worker.role.roleId === roleId);
  const occupancy = w.occupancy.get(roleId);
  const manage = w.manage;
  const dispatch = manage?.dispatch.get(roleId);
  const paused = dispatch?.paused ?? occupancy?.paused ?? false;
  const attempt = occupancy?.attempt?.state;
  const wake = manage?.wakes.get(roleId);
  const nodeId = nodeOf(object?.values.executionScope);
  const node = nodeId === undefined ? undefined : objects.find((o) => o.subject.kind === 'node' && o.subject.id === nodeId);
  const placements = rolePlacements(w.organization.worlds[0]);
  const structuralId = placements.roleNodeOf.get(roleId);
  const structural = structuralId ? objects.find(o => o.subject.kind === 'node' && o.subject.id === structuralId) : undefined;
  const orgId = object?.orgId ?? structural?.orgId;
  const orgRecord = orgId ? orgById.get(orgId) : undefined;
  const nodeKindLabel = node ? kindLabelOf(w, orgRecord?.plugin?.id, node.kind) : undefined;
  const business = nodeId === undefined ? undefined : node?.values.displayName ?? `未命名${nodeKindLabel ?? DEFAULT_NODE_KIND_LABEL}`;
  const kinds = hierarchyKindsOf(w, orgRecord?.id);
  const supervisorEditable = kinds.length > 0;
  const edges = hierarchyEdges(objects, orgRecord?.id, kinds);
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
  const supervisorId = edges.find((e) => e.to.id === roleId)?.from.id ?? '';
  const temporary = new Set(w.workers.workers.map((x) => x.worker.role.roleId));
  const own = object?.values.defaultRoot;
  const preferred = node?.values.roots?.preferredRoot;
  const company = objects.find((o) => o.subject.kind === 'world');
  const office = company?.values.office;
  const where = own ?? preferred ?? office;
  const inherited: RolePanelView['inherited'] = own
    ? undefined
    : preferred
      ? { path: pathOf(w, preferred), from: 'node', name: business ?? `未命名${nodeKindLabel ?? DEFAULT_NODE_KIND_LABEL}`, ...(nodeKindLabel ? { kindLabel: nodeKindLabel } : {}) }
      : office
        ? { path: pathOf(w, office), from: 'company', name: company?.values.displayName ?? '世界' }
        : undefined;
  const owner = worker ? ownerOf(w, roleId) : roleId;
  const scopeNodes = objects.filter(
    (o) =>
      o.subject.kind === 'node' &&
      !o.archived &&
      (o.subject.id === nodeId || o.carriesBudget === true || o.carriesCredentials === true) &&
      (!o.orgId || orgById.has(o.orgId)),
  );
  const placeLabel = (n: Objects[number]) => {
    const nOrg = n.orgId ? orgById.get(n.orgId) : undefined;
    const label = n.values.displayName ?? `未命名${kindLabelOf(w, nOrg?.plugin?.id, n.kind)}`;
    return nOrg?.displayName && nOrg.displayName !== label ? `${nOrg.displayName} · ${label}` : label;
  };
  return {
    roleId,
    name: roleName(w, roleId),
    ...avatarOf(w, roleId),
    ...(!object && !worker ? { missing: true } : {}),
    // 临时 Worker 也有自己的岗位对象，按 Worker 列表认
    worker: !!worker,
    responsibility: object?.values.responsibility ?? '',
    ...(orgRecord ? { orgId: orgRecord.id, orgName: orgRecord.displayName } : {}),
    ...(business ? { business } : {}),
    ...(nodeKindLabel ? { nodeKindLabel } : {}),
    objectVersion: object?.version ?? 0,
    settingsVersion: object?.settingsVersion ?? 0,
    settings: object?.settings ?? {},
    state: paused ? '已暂停' : attempt ? (states[attempt] ?? attempt) : '空闲',
    paused,
    wakes: (wake?.schedules ?? []).map((s) => ({
      id: s.rule.ruleId,
      time: s.rule.localTime.replace('T', ' ').slice(0, 16),
      repeat: repeatText(s.rule.recurrence),
      prompt: s.rule.prompt,
      active: s.active,
    })),
    revisions: revisionsOf(w, `role:${roleId}`),
    skills: (object?.settings?.skills ?? []).map((k) => `${k.packageId} · ${k.version}`),
    folders: foldersOf(w),
    supervisor: supervisorId,
    supervisorEditable,
    supervisors: objects
      .filter((o) => o.subject.kind === 'role' && !o.archived && !temporary.has(o.subject.id) && !below.has(o.subject.id))
      .filter((o) => {
        if (orgId) return !o.orgId || o.orgId === orgId;
        return nodeOf(o.values.executionScope) === undefined || nodeOf(o.values.executionScope) === nodeId;
      })
      .map((o) => ({ id: o.subject.id, name: o.values.displayName ?? o.subject.id })),
    defaultRoot: own ? refKey(own) : '',
    ...(where ? { workdir: pathOf(w, where) } : {}),
    ...(inherited ? { inherited } : {}),
    ...(owner !== roleId ? { parent: { id: owner, name: roleName(w, owner) } } : {}),
    accounts: (manage?.accounts ?? []).map((a) => ({ accountRef: a.accountRef, driverId: a.driverId })),
    ...(agentOf(w, roleId) ? { agent: agentOf(w, roleId)! } : {}),
    permissionModes: Object.fromEntries(w.permissionModes ?? []),
    placement: placements.invalid.has(roleId) ? '组织位置待核实'
      : structural ? placeLabel(structural) : orgRecord?.displayName ?? '世界直属',
    ...(w.handoffNotices?.get(roleId) && { handoff: w.handoffNotices.get(roleId)! }),
    businessId: nodeId ?? '',
    places: [{ id: '', name: '世界范围' }, ...scopeNodes.map((n) => ({ id: n.subject.id, name: placeLabel(n) }))],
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
    ...(manage?.mcp
      ? { tools: manage.mcp.map((e) => ({ name: e.server.name, summary: toolSummary(e.server), selected: (object?.settings?.mcpServers ?? []).includes(e.server.name), awaitingOwner: e.awaitingOwner })) }
      : {}),
    subagents: (manage?.live.get(roleId) ?? [])
      .filter((b) => b.kind === 'subagent')
      .map((b) => ({ key: b.subagentId ?? b.requestId, ...(b.subagentId ? { id: b.subagentId } : {}), label: b.subagentId ? b.subagentId.slice(0, 8) : '启动中' })),
    errors: {
      ...(manage?.errors.wakes ? { wakes: manage.errors.wakes } : {}),
      ...(manage?.errors.revisions ? { revisions: manage.errors.revisions } : {}),
      ...(manage?.errors.mcp ? { mcp: manage.errors.mcp } : {}),
    },
  };
}

/** MCP 服务器一行的副标题：本机命令写命令和参数，远程写网址 */
export function toolSummary(server: ToolServer): string {
  return server.transport === 'stdio' ? [server.command ?? '', ...(server.args ?? [])].join(' ').trim() : (server.url ?? '');
}

// ---------- 本机设置（“设置”窗口，⌘,；老板 2026-12-06 按主体分层：换一家公司还在的才放这里） ----------

export interface SettingsView {
  runtime?: { desktop?: string; instance?: string; build?: string; stage?: string; previous?: string };
  notifications?: { enabled: boolean; sound: boolean };
  /**
   * 通用 › Agent 干活时防止电脑休眠（power.status）；读不到时没有。supported = 这台电脑支持；
   * holding = 现在正因为有岗位在干活而不让睡；working = 在干活的岗位数
   */
  keepAwake?: { on: boolean; supported: boolean; holding: boolean; working: number };
  /** 通用 › 本机名称（devices.name）：fromSystem = 没改过，用的是电脑名 */
  deviceName?: { name: string; fromSystem: boolean };
  /** 文件访问：允许 RawDesk 访问的文件夹 */
  folders: FolderView[];
  /** Agent 登录 */
  accounts: { accountRef: string; driver: string; configRef: string; authMode: string }[];
  /** 额度用完自动换账号（默认关）；读不到时没有 */
  autoSwitch?: boolean;
  /** 存下来的 agy 账号（照 Orca：一台电脑一份 agy 登录，切换就是换这份登录）；current 是 agy 现在登着的那个 */
  agyAccounts?: { id: string; name: string; current: boolean }[];
  /** 模板插件列表（plugins.list 里 kind === 'template' 的项） */
  templates: TemplatePluginItem[];
  pluginsLoaded: boolean;
  pluginErrors: PluginScanError[];
  errors: Partial<Record<'runtime' | 'notifications' | 'plugins' | 'accounts' | 'power' | 'device', string>>;
}

/**
 * 更新进度（契约 update 的 Stage）的叫法：标准产品用语；平常状态（idle 没在更新、healthy 运行正常）是 null，不给 stage，页面不用再过滤（老板 2026-12-06 定）。
 * 契约里新加了这里没有的值时原样给出，页面上能看到、好补。
 */
const stages: Record<Stage, string | null> = {
  idle: null,
  building: '正在构建',
  staged: '已就绪',
  prepared: '已就绪',
  handedOff: '正在切换',
  selected: '正在切换',
  activated: '已启用',
  observing: '观察中',
  healthy: null,
  failed: '更新失败',
  rolledBack: '已回退',
};

/** 更新进度那行写什么；undefined = 不写 */
const stageText = (stage: string): string | undefined => (Object.hasOwn(stages, stage) ? (stages[stage as Stage] ?? undefined) : stage);

export function settingsView(w: World): SettingsView {
  const m = w.manage;
  const runtime = m?.runtime;
  const stage = runtime?.stage ? stageText(runtime.stage) : undefined;
  return {
    ...(runtime
      ? {
          runtime: {
            ...(runtime.instance && { instance: runtime.instance }),
            ...(runtime.desktop && { desktop: runtime.desktop.slice(0, 7) }),
            ...(runtime.build ? { build: runtime.build.slice(0, 7) } : {}),
            ...(stage ? { stage } : {}),
            ...(runtime.previous ? { previous: runtime.previous.slice(0, 7) } : {}),
          },
        }
      : {}),
    ...(m?.notifications ? { notifications: m.notifications.settings } : {}),
    ...(m?.power ? { keepAwake: { on: m.power.settings.keepAwake, supported: m.power.supported, holding: m.power.holding, working: m.power.roles.length } } : {}),
    ...(m?.deviceName ? { deviceName: { name: m.deviceName.name, fromSystem: m.deviceName.source === 'system' } } : {}),
    folders: foldersOf(w),
    accounts: (m?.accounts ?? []).map((a) => ({ accountRef: a.accountRef, driver: a.driverId, configRef: a.configRef, authMode: a.authMode === 'apiKey' ? 'API 密钥' : '订阅' })),
    ...(m?.accountSettings ? { autoSwitch: m.accountSettings.automaticAccountSwitching } : {}),
    agyAccounts: (m?.accountSettings?.accounts ?? []).filter((a) => a.driverId === 'agy').map((a, i) => ({ id: a.id, name: a.email ?? `账号 ${i + 1}`, current: a.current === true })),
    templates: (m?.plugins ?? []).filter((p) => p.kind === 'template'),
    pluginsLoaded: m?.plugins !== undefined,
    pluginErrors: m?.pluginErrors ?? [],
    errors: {
      ...(m?.errors.runtime ? { runtime: m.errors.runtime } : {}),
      ...(m?.errors.notifications ? { notifications: m.errors.notifications } : {}),
      ...(m?.errors.plugins ? { plugins: m.errors.plugins } : {}),
      ...(m?.errors.accounts ? { accounts: m.errors.accounts } : {}),
      ...(m?.errors.power ? { power: m.errors.power } : {}),
      ...(m?.errors.device ? { device: m.errors.device } : {}),
    },
  };
}

// ---------- 公司设置（老板 2026-12-06：这家公司自己的配置） ----------

/** 技能库里的一个包（一个确切版本）和用它的岗位 */
export interface SkillView {
  packageId: string;
  version: string;
  roles: { id: string; name: string }[];
}

export interface CompanySettingsView {
  /** 公司对象的 id（修改记录、恢复版本要） */
  id: string;
  name: string;
  /** 读不到公司对象 */
  missing?: boolean;
  /** 公司对象的版本（改名、改默认目录时带上） */
  version: number;
  /** 公司默认目录（引擎里叫办公目录，refKey）；空 = 没设 */
  office: string;
  /** 默认目录在这台电脑上的路径（不是本机登记的也能看到） */
  officePath?: string;
  folders: FolderView[];
  /** 用量：公司、业务、账号三种上限都在这里改（打开这一节时才读） */
  usage: UsageView;
  rules: RuleView[];
  rawRules: World['rules']['rules'];
  /**
   * 技能库：装了哪些技能、各被哪些岗位用。引擎没有列已装技能的查询（只有装、更新、导出），按各岗位设置里的 skills（包 ID + 版本）汇总；
   * 装了但没有岗位用的列不出来
   */
  skills: SkillView[];
  /** 工具（MCP）：世界里登记的服务器和勾了它的岗位；undefined = 还没读到 */
  tools?: ToolView[];
  /** 凭据：登记的凭据（只有名字，值在钥匙串里）；undefined = 还没读到 */
  credentials?: CredentialView[];
  revisions: RevisionView[];
  errors: { rules?: string; revisions?: string; mcp?: string; credentials?: string };
}

/** 公司设置 › 工具里的一个 MCP 服务器 */
export interface ToolView {
  name: string;
  /** 本机命令写命令和参数，远程写网址 */
  summary: string;
  server: ToolServer;
  /** 带凭据、改过以后还没重新保存：保存前不会给任何岗位 */
  awaitingOwner: boolean;
  /** 勾了它的岗位 */
  roles: { id: string; name: string }[];
}

/** 公司设置 › 凭据里的一个凭据 */
export interface CredentialView {
  name: string;
  /** 最后一次登记或换值的时间（毫秒） */
  updatedAtMs: number;
  /** 开着授权的业务、岗位数 */
  grants: number;
  /** 引用它的 MCP 服务器 */
  tools: string[];
}

export function companySettingsView(w: World): CompanySettingsView {
  const objects = objectsOf(w);
  const company = objects.find((o) => o.subject.kind === 'world');
  const office = company?.values.office;
  const skills = new Map<string, SkillView>();
  for (const o of objects) {
    if (o.subject.kind !== 'role' || o.archived) continue;
    for (const k of o.settings?.skills ?? []) {
      const key = `${k.packageId}@${k.version}`;
      const skill = skills.get(key) ?? { packageId: k.packageId, version: k.version, roles: [] };
      skill.roles.push({ id: o.subject.id, name: roleName(w, o.subject.id) });
      skills.set(key, skill);
    }
  }
  const m = w.manage;
  const id = company?.subject.id ?? '';
  return {
    id,
    name: company?.values.displayName ?? '',
    ...(company ? {} : { missing: true }),
    version: company?.version ?? 0,
    office: office ? refKey(office) : '',
    ...(office ? { officePath: pathOf(w, office) } : {}),
    folders: foldersOf(w),
    usage: usageView(w),
    rules: rulesView(w),
    rawRules: w.rules.rules,
    skills: [...skills.values()].sort((a, b) => a.packageId.localeCompare(b.packageId) || a.version.localeCompare(b.version)),
    ...(m?.mcp
      ? {
          tools: m.mcp.map((e) => ({
            name: e.server.name, summary: toolSummary(e.server), server: e.server, awaitingOwner: e.awaitingOwner,
            roles: objects.filter((o) => o.subject.kind === 'role' && !o.archived && (o.settings?.mcpServers ?? []).includes(e.server.name))
              .map((o) => ({ id: o.subject.id, name: roleName(w, o.subject.id) })),
          })),
        }
      : {}),
    ...(m?.credentials
      ? {
          credentials: m.credentials.map((c) => ({
            name: c.credentialRef, updatedAtMs: c.updatedAtMs, grants: c.grants.length,
            tools: (m.mcp ?? []).filter((e) => toolCredentials(e.server).includes(c.credentialRef)).map((e) => e.server.name),
          })),
        }
      : {}),
    revisions: revisionsOf(w, `company:${id}`),
    errors: {
      ...(m?.errors.rules ? { rules: m.errors.rules } : {}),
      ...(m?.errors.revisions ? { revisions: m.errors.revisions } : {}),
      ...(m?.errors.mcp ? { mcp: m.errors.mcp } : {}),
      ...(m?.errors.credentials ? { credentials: m.errors.credentials } : {}),
    },
  };
}

/** 一个 MCP 服务器的环境变量、请求头里用到的凭据名 */
export function toolCredentials(server: ToolServer): string[] {
  const items = server.transport === 'stdio' ? (server.env ?? []) : (server.headers ?? []);
  return items.flatMap((x) => (x.credentialRef ? [x.credentialRef] : []));
}

// ---------- 节点设置弹窗 ----------

/** 节点里的一个岗位 */
export interface MemberView extends RoleView {
  /** 用的哪家 Agent（harness 原名）；没选 Agent 时没有 */
  harness?: string;
  /** 负责人：组里没有上级（或上级不在这个范围里）的岗位 */
  leader: boolean;
  /** 上级岗位；没有是 undefined */
  supervisor?: { id: string; name: string };
}

/** 节点里的一个临时 Worker：设置沿用派它的岗位 */
export interface MemberWorkerView extends RoleView {
  /** 用的哪家 Agent：自己没设就跟派它的岗位；都没选 Agent 时没有 */
  harness?: string;
  /** 派它的岗位 */
  parent: { id: string; name: string };
}

export interface BusinessSettingsView {
  id: string;
  /** 节点名 */
  name: string;
  missing?: boolean;
  /** 节点类别（模板给的原始 kind） */
  kind?: string;
  /** 节点类别显示名（来自已装模板；模板已卸或未声明时为“节点”） */
  kindLabel: string;
  /** 该节点是否承载预算 */
  carriesBudget: boolean;
  /** 该节点是否承载凭据 */
  carriesCredentials: boolean;
  /** 所属组织 ID / 名称 */
  orgId?: string;
  orgName?: string;
  /** 节点对象的版本（改名、改工作目录时带上） */
  version: number;
  /** 世界名 */
  company: string;
  /** 成员：归属这个节点的岗位和派它们的岗位在这个节点里、没归档的临时 Worker */
  members: { roles: MemberView[]; workers: MemberWorkerView[] };
  /** 本节点的预算那一行（只显示，上限在世界设置 › 用量里改）；没读到是 undefined */
  budget?: MoneyLine;
  /** 节点的工作目录：可以几个，一个是首选（WorkspaceRoots） */
  roots: { key: string; path: string; preferred: boolean; ref: WorkspaceRef; kind: 'folder' | 'repository' }[];
  folders: FolderView[];
  grants: GrantView[];
  /** 节点规则（NodeSettings.rules）；没写是空 */
  rules: string;
  /** 节点设置的版本（改规则时带上） */
  settingsVersion: number;
  revisions: RevisionView[];
  errors: { grants?: string; budget?: string; revisions?: string };
}

/**
 * 业务页（Route.node，老板 2026-12-08）看的是哪个节点：侧栏进的是组织时取它的主节点（OrgGroup.primaryNodeId：承载预算或凭据的第一个，
 * 否则第一个），独立节点就是它自己
 */
export function pageNodeOf(w: World, id: string): string {
  return sidebarView(w, id).orgs.find((g) => g.id === id)?.primaryNodeId ?? id;
}

export function businessSettingsView(w: World, id: string): BusinessSettingsView {
  const structure = w.organization.worlds[0]?.structure;
  const objects = structure?.objects ?? [];
  const node = objects.find((o) => o.subject.kind === 'node' && o.subject.id === id);
  const orgRecord = node?.orgId ? (structure?.orgs ?? []).find((o) => o.id === node.orgId && !o.archived) : undefined;
  const kindLabel = kindLabelOf(w, orgRecord?.plugin?.id, node?.kind, orgRecord?.id);
  const roots = node?.values.roots;
  const preferred = roots?.preferredRoot && refKey(roots.preferredRoot);
  const sb = sidebarView(w, orgRecord?.id ?? id);
  const group = sb.orgs.find((g) => g.nodes.some((n) => n.id === id));
  const nodeSummary = group?.nodes.find((n) => n.id === id);
  const edges = hierarchyEdges(objects, orgRecord?.id, hierarchyKindsOf(w, orgRecord?.id));
  const boss = (roleId: string) => edges.find((e) => e.to.id === roleId)?.from.id;
  const nodeRoleRows = nodeSummary?.roles ?? [];
  const nodeRoleIds = new Set(nodeRoleRows.map((r) => r.id));
  const roles: MemberView[] = nodeRoleRows.map((r) => {
    const up = boss(r.id);
    return {
      id: r.id,
      name: r.name,
      status: r.status,
      ...(r.avatar ? { avatar: r.avatar } : {}),
      ...(r.harness ? { harness: r.harness } : {}),
      leader: r.depth === 0,
      ...(up ? { supervisor: { id: up, name: roleName(w, up) } } : {}),
    };
  });
  const workers: MemberWorkerView[] = (group?.workers ?? [])
    .filter((x) => {
      const owner = ownerOf(w, x.id);
      return nodeRoleIds.has(owner);
    })
    .map((x) => {
      const parent = w.workers.workers.find((y) => y.worker.role.roleId === x.id)?.worker.initiatorRole.roleId ?? '';
      return { id: x.id, name: x.name, status: x.status, ...(x.avatar ? { avatar: x.avatar } : {}), ...(x.harness ? { harness: x.harness } : {}), parent: { id: parent, name: roleName(w, parent) } };
    });
  const usage = usageView(w);
  const budget = usage.businesses.find((b) => b.id === id);
  const m = w.manage;
  return {
    id,
    name: node?.values.displayName ?? '',
    ...(node ? {} : { missing: true }),
    ...(node?.kind ? { kind: node.kind } : {}),
    kindLabel,
    carriesBudget: node?.carriesBudget === true,
    carriesCredentials: node?.carriesCredentials === true,
    ...(orgRecord ? { orgId: orgRecord.id, orgName: orgRecord.displayName } : {}),
    version: node?.version ?? 0,
    company: objects.find((o) => o.subject.kind === 'world')?.values.displayName ?? '',
    members: { roles, workers },
    ...(budget ? { budget } : {}),
    roots: (roots?.roots ?? []).filter((r) => r.workspace).map((r) => ({ key: refKey(r.workspace), path: pathOf(w, r.workspace), preferred: refKey(r.workspace) === preferred, ref: r.workspace, kind: r.kind })),
    folders: foldersOf(w),
    grants: grantsView(w, id),
    rules: node?.settings?.rules ?? '',
    settingsVersion: node?.settingsVersion ?? 0,
    revisions: revisionsOf(w, `node:${id}`),
    errors: {
      ...(m?.errors.grants ? { grants: m.errors.grants } : {}),
      ...(usage.error ? { budget: usage.error } : {}),
      ...(m?.errors.revisions ? { revisions: m.errors.revisions } : {}),
    },
  };
}

// ---------- 用量 ----------

export interface MoneyLine {
  /** 节点 ID 或账号引用；世界那一行是世界 ID */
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

type Balance = BudgetSnapshot['world'];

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

/** 业务（节点）的名字：组织和节点不同名时写“组织 · 节点” */
function nodeLabel(w: World, id: string): string {
  const structure = w.organization.worlds[0]?.structure;
  const node = structure?.objects.find((o) => o.subject.kind === 'node' && o.subject.id === id);
  const org = node?.orgId ? structure?.orgs?.find((o) => o.id === node.orgId && !o.archived) : undefined;
  const nodeName = node?.values.displayName;
  if (org?.displayName && nodeName && org.displayName !== nodeName) return `${org.displayName} · ${nodeName}`;
  return nodeName ?? org?.displayName ?? `未命名${kindLabelOf(w, org?.plugin?.id, node?.kind)}`;
}

export function usageView(w: World): UsageView {
  const m = w.manage;
  const name = (id: string) => nodeLabel(w, id);
  const company = m?.budget?.world;
  return {
    ...(company ? { company: line(company, '整个世界', 'company') } : {}),
    businesses: [...(m?.businessBudgets ?? new Map<string, BudgetSnapshot>()).entries()].flatMap(([id, s]) => (s.node ? [line(s.node, name(id), 'business')] : [])),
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
  /** 读不到的原因（还在读、读失败）：界面画骨架、数字写“—”，不写 0（不是没花，是读不到） */
  missing?: string;
}

/** 统计读多久：活动墙一年（52 周 × 7 天），上一段对比最多 60 天，都在里面 */
export const statsYearDays = 364;

const rangeDays: Record<Exclude<StatsRange, 'all'>, number> = { today: 1, '7d': 7, '30d': 30 };
const dayMs = 86_400_000;

/** 本机时区的那一天零点 */
function midnight(at: number, plusDays = 0): number {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + plusDays);
  return d.getTime();
}

const dayKeyOf = (at: number) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** 一轮的数：Token 按模型加起来（引擎已按结算口径对过账），钱只算美元 */
function roundFigures(round: UsageRound) {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheCreation = 0;
  let saved = 0;
  for (const m of round.models) {
    input += m.tokens.input ?? 0;
    output += m.tokens.output ?? 0;
    cacheRead += m.tokens.cacheRead ?? 0;
    cacheCreation += m.tokens.cacheCreation ?? 0;
    saved += m.cacheSaved ?? 0;
  }
  const usd = round.currency === 'USD';
  return {
    input,
    output,
    cacheRead,
    cache: cacheRead + cacheCreation,
    total: input + output + cacheRead + cacheCreation,
    cost: usd ? round.amount / 1e6 : 0,
    saved: usd ? saved / 1e6 : 0,
    workMs: round.endedAtMs !== undefined ? Math.max(0, round.endedAtMs - round.startedAtMs) : 0,
  };
}

const emptyDay = (day: string): StatsDay => ({ day, cacheTokens: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, workMs: 0, cost: 0 });

/** 缓存命中率：读缓存的 Token 占所有输入（含读写缓存）的多少 */
const hitRate = (input: number, cacheRead: number, cache: number) => (input + cache > 0 ? cacheRead / (input + cache) : null);

/**
 * 统计页要的数（Spec §3 统计）。引擎 budget.usageHistory 给每一轮的用量（Token 按模型、结算金额、开始结束时间、岗位、业务），
 * 这里按本机时区汇总成按天、星期 × 小时、业务 → 模型、厂商、岗位排行。读不到时带 missing，页面数字写“—”。
 */
export function statsView(w: World, range: StatsRange, now = Date.now()): StatsView {
  const m = w.manage;
  const usage = m?.usage;
  const today = midnight(now);
  const tomorrow = midnight(now, 1);
  const rounds = usage?.rounds ?? [];
  const first = rounds.reduce((a, r) => Math.min(a, r.startedAtMs), today);
  const from = range === 'all' ? midnight(first) : midnight(now, 1 - rangeDays[range]);
  const days = Math.max(1, Math.round((tomorrow - from) / dayMs));
  const inRange = rounds.filter((r) => r.startedAtMs >= from && r.startedAtMs < tomorrow);

  // 按天：统计范围、近一年活动墙、排行里的近 14 天都从这里取
  const byDay = new Map<string, StatsDay>();
  for (const r of rounds) {
    const f = roundFigures(r);
    const key = dayKeyOf(r.startedAtMs);
    const d = byDay.get(key) ?? emptyDay(key);
    d.cacheTokens += f.cache;
    d.inputTokens += f.input;
    d.outputTokens += f.output;
    d.totalTokens += f.total;
    d.workMs += f.workMs;
    d.cost += f.cost;
    byDay.set(key, d);
  }
  const series = (count: number, last = today) =>
    Array.from({ length: count }, (_, i) => {
      const key = dayKeyOf(midnight(last, i - (count - 1)));
      return byDay.get(key) ?? emptyDay(key);
    });

  const totals = { totalTokens: 0, cacheTokens: 0, inputTokens: 0, outputTokens: 0, sessions: 0, turns: inRange.length, workMs: 0, cost: 0, cacheShare: null as number | null, cacheSaved: 0 };
  let cacheRead = 0;
  const hourly = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  const flows = new Map<string, { source: string; model: string; tokens: number }>();
  const providers = new Map<string, number>();
  const roles = new Map<string, number>();
  for (const r of inRange) {
    const f = roundFigures(r);
    totals.totalTokens += f.total;
    totals.cacheTokens += f.cache;
    totals.inputTokens += f.input;
    totals.outputTokens += f.output;
    totals.workMs += f.workMs;
    totals.cost += f.cost;
    totals.cacheSaved += f.saved;
    cacheRead += f.cacheRead;
    const at = new Date(r.startedAtMs);
    const row = hourly[(at.getDay() + 6) % 7];
    if (row) row[at.getHours()] = (row[at.getHours()] ?? 0) + f.total;
    const source = r.scope === 'node' && r.scopeId ? nodeLabel(w, r.scopeId) : '世界级岗位';
    for (const x of r.models) {
      const tokens = (x.tokens.input ?? 0) + (x.tokens.output ?? 0) + (x.tokens.cacheRead ?? 0) + (x.tokens.cacheCreation ?? 0);
      const key = JSON.stringify([source, x.model]);
      const flow = flows.get(key) ?? { source, model: x.model, tokens: 0 };
      flow.tokens += tokens;
      flows.set(key, flow);
    }
    const vendor = r.vendor ? (harnesses.find((h) => h.value === r.vendor)?.label ?? r.vendor) : '未知';
    providers.set(vendor, (providers.get(vendor) ?? 0) + f.cost);
    roles.set(r.roleId, (roles.get(r.roleId) ?? 0) + f.total);
  }
  totals.sessions = roles.size;
  totals.cacheShare = hitRate(totals.inputTokens, cacheRead, totals.cacheTokens);

  // 岗位排行：近 14 天每天的 Token 画小走势
  const last14 = new Map<string, number[]>();
  const since14 = midnight(now, -13);
  for (const r of rounds) {
    if (r.startedAtMs < since14 || r.startedAtMs >= tomorrow || !roles.has(r.roleId)) continue;
    const line = last14.get(r.roleId) ?? Array.from({ length: 14 }, () => 0);
    const i = Math.round((midnight(r.startedAtMs) - since14) / dayMs);
    line[i] = (line[i] ?? 0) + roundFigures(r).total;
    last14.set(r.roleId, line);
  }
  const ranking = [...roles.entries()]
    .map(([id, tokens]) => ({
      name: w.organization.worlds[0]?.roles.some((x) => x.address.roleId === id) || w.workers.workers.some((x) => x.worker.role.roleId === id) ? roleName(w, id) : '已收回的临时 Worker',
      tokens,
      share: totals.totalTokens ? tokens / totals.totalTokens : 0,
      last14: last14.get(id) ?? Array.from({ length: 14 }, () => 0),
    }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8);

  // 上一段同样长的时间（“全部”没有）；“全部”以外读的是近一年，60 天以内都在
  let prev: StatsView['prev'] = null;
  if (range !== 'all') {
    const prevFrom = midnight(from, -days);
    const before = rounds.filter((r) => r.startedAtMs >= prevFrom && r.startedAtMs < from);
    const sum = { totalTokens: 0, cost: 0, workMs: 0, input: 0, cacheRead: 0, cache: 0 };
    for (const r of before) {
      const f = roundFigures(r);
      sum.totalTokens += f.total;
      sum.cost += f.cost;
      sum.workMs += f.workMs;
      sum.input += f.input;
      sum.cacheRead += f.cacheRead;
      sum.cache += f.cache;
    }
    prev = { totalTokens: sum.totalTokens, cost: sum.cost, workMs: sum.workMs, cacheShare: hitRate(sum.input, sum.cacheRead, sum.cache) };
  }

  const missing = m?.errors.usage ?? (usage ? undefined : '正在读取用量…');
  return {
    range,
    daily: series(days),
    activity: series(statsYearDays),
    flows: [...flows.values()].filter((f) => f.tokens > 0).sort((a, b) => b.tokens - a.tokens),
    byProvider: [...providers.entries()].map(([provider, cost]) => ({ provider, cost })).sort((a, b) => b.cost - a.cost),
    hourly,
    ranking,
    totals,
    prev,
    ...(missing ? { missing } : {}),
  };
}

// ---------- 组织图 ----------

/** 组织图上的一个岗位 */
export interface OrgRole extends RoleView {
  depth: number;
  harness?: string;
  /** 派临时 Worker 时默认参照的岗位 ID（RoleSettings.defaultHelperRoleId） */
  defaultHelperRoleId?: string;
}

/** 组织图树形节点（对应 templates.orgChart 的 trees） */
export interface OrgTreeRole extends OrgRole {
  nodeId?: string;
  nodeName?: string;
  nodeKindLabel?: string;
  children: OrgTreeRole[];
}

export interface OrgChartNodeItem {
  id: string;
  name: string | undefined;
  parentId?: string;
  depth: number;
  kind?: string;
  kindLabel: string;
  carriesBudget: boolean;
  carriesCredentials: boolean;
  allowedNodeKinds: TemplateNodeKindInfo[];
  allowedRoleKinds: TemplateRoleKindInfo[];
}

export interface OrgChartGroup {
  id: string;
  kind: 'org' | 'node';
  name: string | undefined;
  pluginId?: string;
  /** 模板在且给了树时为 tree；模板卸了或拿不到树时为 flat（平铺） */
  mode: 'tree' | 'flat';
  templateInstalled: boolean;
  allowedNodeKinds: TemplateNodeKindInfo[];
  allowedRoleKinds: TemplateRoleKindInfo[];
  canEditSupervisor: boolean;
  nodes: OrgChartNodeItem[];
  trees: OrgTreeRole[];
  flatRoles: OrgRole[];
  roles: OrgRole[];
}

export interface OrgView {
  company: string | undefined;
  /** 世界直属岗位（如 RAW） */
  top: OrgRole[];
  /** 每个组织的组织图（按 templates.orgChart 给的树画，模板卸了或无模板的独立节点一律平铺） */
  orgs: OrgChartGroup[];
  /** 临时 Worker：挂在派它的岗位下（图标跟它的上级） */
  workers: (OrgRole & { parent: string })[];
  /** 每个岗位下一轮用的模型（次要色小字；没配置的空） */
  models: Record<string, string>;
}

export function orgView(w: World): OrgView {
  const s = sidebarView(w);
  const objects = w.organization.worlds[0]?.structure?.objects ?? [];
  const roleObjById = new Map(objects.filter((o) => o.subject.kind === 'role').map((o) => [o.subject.id, o]));
  const roles = [...s.top, ...s.orgs.flatMap((g) => g.roles)];
  const roleById = new Map(roles.map((r) => [r.id, r]));
  const nameOf = (id: string) => roleById.get(id)?.name ?? id;
  const harnessOf = (id: string) => roleById.get(id)?.harness;
  const strip = ({ id, name, status, avatar, depth, harness, defaultHelperRoleId }: RoleRow): OrgRole => ({
    id,
    name,
    status,
    ...(avatar ? { avatar } : {}),
    depth,
    ...(harness ? { harness } : {}),
    ...(defaultHelperRoleId ? { defaultHelperRoleId } : {}),
  });

  const orgs: OrgChartGroup[] = s.orgs.map((g) => {
    const nodeMap = new Map(g.nodes.map((n) => [n.id, n]));
    if (g.kind === 'node') {
      const flatRoles = g.roles.map((r) => ({ ...strip(r), depth: 0 }));
      return {
        id: g.id,
        kind: 'node',
        name: g.name,
        mode: 'flat',
        templateInstalled: false,
        allowedNodeKinds: [],
        allowedRoleKinds: [],
        canEditSupervisor: false,
        nodes: g.nodes.map((n) => ({
          id: n.id,
          name: n.name,
          ...(n.parentId ? { parentId: n.parentId } : {}),
          depth: n.depth,
          ...(n.kind ? { kind: n.kind } : {}),
          kindLabel: n.kindLabel,
          carriesBudget: n.carriesBudget,
          carriesCredentials: n.carriesCredentials,
          allowedNodeKinds: [],
          allowedRoleKinds: [],
        })),
        trees: [],
        flatRoles,
        roles: flatRoles,
      };
    }

    const chart = w.manage?.orgCharts.get(g.id);
    const templateInstalled = g.templateInstalled;
    const nodes: OrgChartNodeItem[] = g.nodes.map((n) => ({
      id: n.id,
      name: n.name,
      ...(n.parentId ? { parentId: n.parentId } : {}),
      depth: n.depth,
      ...(n.kind ? { kind: n.kind } : {}),
      kindLabel: templateInstalled ? n.kindLabel : DEFAULT_NODE_KIND_LABEL,
      carriesBudget: n.carriesBudget,
      carriesCredentials: n.carriesCredentials,
      allowedNodeKinds: n.allowedNodeKinds,
      allowedRoleKinds: n.allowedRoleKinds,
    }));
    const stripped = g.roles.map(strip);
    const flatRoles = stripped.map((r) => ({ ...r, depth: 0 }));

    if (templateInstalled && chart && chart.trees.length > 0) {
      const groupRoleIds = new Set(g.roles.map((r) => r.id));
      const visited = new Set<string>();
      const mapTree = (n: OrgChartRoleNode, depth: number): OrgTreeRole | undefined => {
        if (n.archived || !groupRoleIds.has(n.roleId) || visited.has(n.roleId)) return undefined;
        visited.add(n.roleId);
        const r = roleById.get(n.roleId)!;
        const nid = n.nodeId ?? roleObjById.get(n.roleId)?.nodeId ?? nodeOf(n.executionScope);
        const nInfo = nid ? nodeMap.get(nid) : undefined;
        const children = n.children.map((c) => mapTree(c, depth + 1)).filter((c): c is OrgTreeRole => c !== undefined);
        return {
          ...strip(r),
          depth,
          ...(nid ? { nodeId: nid } : {}),
          ...(nInfo?.name ? { nodeName: nInfo.name } : {}),
          ...(nInfo ? { nodeKindLabel: nInfo.kindLabel } : {}),
          children,
        };
      };
      const trees = chart.trees.map((root) => mapTree(root, 0)).filter((t): t is OrgTreeRole => t !== undefined);
      for (const r of g.roles) {
        if (!visited.has(r.id)) trees.push({ ...strip(r), depth: 0, children: [] });
      }
      return {
        id: g.id,
        kind: 'org',
        name: g.name,
        ...(g.pluginId ? { pluginId: g.pluginId } : {}),
        mode: 'tree',
        templateInstalled,
        allowedNodeKinds: g.allowedNodeKinds,
        allowedRoleKinds: g.allowedRoleKinds,
        canEditSupervisor: g.canEditSupervisor,
        nodes,
        trees,
        flatRoles,
        roles: stripped,
      };
    }

    return {
      id: g.id,
      kind: 'org',
      name: g.name,
      ...(g.pluginId ? { pluginId: g.pluginId } : {}),
      mode: 'flat',
      templateInstalled,
      allowedNodeKinds: g.allowedNodeKinds,
      allowedRoleKinds: g.allowedRoleKinds,
      canEditSupervisor: g.canEditSupervisor,
      nodes,
      trees: [],
      flatRoles,
      roles: flatRoles,
    };
  });

  return {
    company: s.company,
    top: s.top.map(strip),
    orgs,
    workers: w.workers.workers
      .filter((x) => !x.worker.archived && roleById.has(ownerOf(w, x.worker.role.roleId)))
      .map((x) => {
        const harness = harnessName(w, x.worker.role.roleId) ?? harnessOf(x.worker.initiatorRole.roleId);
        const defaultHelperRoleId = roleById.get(ownerOf(w, x.worker.role.roleId))?.defaultHelperRoleId;
        return {
          id: x.worker.role.roleId,
          name: x.displayName,
          status: agentStatus(x.occupancy),
          ...avatarOf(w, x.worker.role.roleId),
          depth: 0,
          ...(harness ? { harness } : {}),
          ...(defaultHelperRoleId ? { defaultHelperRoleId } : {}),
          parent: nameOf(x.worker.initiatorRole.roleId),
        };
      }),
    models: Object.fromEntries(roles.map((r) => [r.id, modelOf(w, r.id).model?.model ?? ''])),
  };
}
