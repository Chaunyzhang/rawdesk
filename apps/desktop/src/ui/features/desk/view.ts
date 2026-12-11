import type { ApprovalCard, ApprovalState } from '@rawdesk/contracts/approval';
import type { FactPosition, Message, MessageAttachment, WorkspaceRef } from '@rawdesk/contracts/base';
import type { PendingFile } from '../../shared/api/index.js';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import type { InboxItem, SystemMessage } from '@rawdesk/contracts/owner';
import type { BudgetSnapshot, OccupancyStatus } from '@rawdesk/contracts/round';
import type { OrganizationRelation, PluginScanError, RoleSettings } from '@rawdesk/contracts/organization';
import type { Stage } from '@rawdesk/contracts/update';
import type { AssignmentView } from '@rawdesk/contracts/work';
import type { AgentSeat, AgentSource, ChatWorld, OrgChartRoleNode, PermissionMode, TemplateInfo, TemplateNodeKindInfo, TemplatePluginItem, TemplateRoleKindInfo, World } from './fixtures.js';
import { repeats, type Repeat } from './ops.js';
import { nodeOf } from './scope.js';
import { isThinking, toolInput, workText } from './work-text.js';
import { dispatchReceiptsIn, type DispatchReceipt, type RoleNotReadyReason } from './dispatch.js';
import { isGlobalSystemKind, isRoleSystemKind, isSystemKind, isSystemMessageOpen } from './system-item.js';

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
}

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
 * 世界级（如 RAW，和组织已归档的）是 undefined，即首页。
 */
export function levelOf(w: Pick<World, 'organization' | 'workers'>, roleId: string): string | undefined {
  const structure = w.organization.worlds[0]?.structure;
  const objects = structure?.objects ?? [];
  const activeOrgIds = new Set((structure?.orgs ?? []).filter((o) => !o.archived).map((o) => o.id));
  const owner = ownerOf(w, roleId);
  const roleObj = objects.find((o) => o.subject.kind === 'role' && o.subject.id === owner);
  if (roleObj?.orgId && activeOrgIds.has(roleObj.orgId)) return roleObj.orgId;
  const placedNodeId = roleObj?.nodeId ?? nodeOf(roleObj?.values.executionScope);
  if (placedNodeId) {
    const nodeObj = objects.find((o) => o.subject.kind === 'node' && o.subject.id === placedNodeId && !o.archived);
    if (nodeObj?.orgId && activeOrgIds.has(nodeObj.orgId)) return nodeObj.orgId;
    if (nodeObj && !nodeObj.orgId) return nodeObj.subject.id;
  }
  return undefined;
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
  const activeOrgIds = new Set(activeOrgs.map((o) => o.id));
  const activeNodes = objects.filter((o) => o.subject.kind === 'node' && !o.archived);
  const nodeById = new Map(activeNodes.map((n) => [n.subject.id, n]));
  const roleObjById = new Map(objects.filter((o) => o.subject.kind === 'role').map((o) => [o.subject.id, o]));
  const view = (id: string, name: string): RoleView => ({ id, name, status: agentStatus(w.occupancy.get(id)) });

  const roleNodeOf = new Map<string, string | undefined>();
  const roleGroupOf = new Map<string, string | undefined>();
  for (const o of roleObjById.values()) {
    const explicitNode = o.nodeId ? nodeById.get(o.nodeId) : undefined;
    const scopeNodeId = nodeOf(o.values.executionScope);
    const scopeNode = scopeNodeId ? nodeById.get(scopeNodeId) : undefined;
    const placedNode = explicitNode ?? scopeNode;
    roleNodeOf.set(o.subject.id, placedNode?.subject.id);
    if (o.orgId && activeOrgIds.has(o.orgId)) {
      roleGroupOf.set(o.subject.id, o.orgId);
    } else if (placedNode?.orgId && activeOrgIds.has(placedNode.orgId)) {
      roleGroupOf.set(o.subject.id, placedNode.orgId);
    } else if (placedNode && !placedNode.orgId) {
      roleGroupOf.set(o.subject.id, placedNode.subject.id);
    } else {
      roleGroupOf.set(o.subject.id, undefined);
    }
  }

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
  const ids = roles.map((r) => r.address.roleId).filter((id) => !workerIds.has(id));
  // 临时 Worker 按派它的正式岗位分到世界级或某个组织；引擎没单独给 Worker 的状态时用列表里带的
  const workers = w.workers.workers
    .filter((x) => !x.worker.archived)
    .map((x) => {
      const id = x.worker.role.roleId;
      const harness = harnessName(w, id);
      const defaultHelperRoleId = defaultHelperOf(id);
      const item: WorkerRow = {
        id,
        name: x.displayName,
        status: agentStatus(w.occupancy.get(id) ?? x.occupancy),
        ...(harness ? { harness } : {}),
        ...(defaultHelperRoleId ? { defaultHelperRoleId } : {}),
        parent: roleName(w, x.worker.initiatorRole.roleId),
      };
      return { row: item, group: roleGroupOf.get(ownerOf(w, id)) };
    });

  const here = levelOf(w, w.chat.roleId);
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
  /** 处理完的非批准的事：老板最后选的那项或写的回复（InboxItem.responses 最后一条）；岗位撤回的没有 */
  answer?: string;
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
    kind: item.kind,
    ...(at ? { at: { ms: at, now: w.now } } : {}),
  };
  const last = item.responses?.findLast((r) => r.kind !== 'withdraw');
  const answer = item.status === 'resolved' ? (last?.option ?? last?.body) : undefined;
  if (item.kind === permissionAsk) {
    const chosen = permissionAnswers.find((a) => a.value === answer)?.label;
    return { ...base, report: permissionReport(item), options: permissionAnswers.map((a) => a.label), ...(chosen ? { answer: chosen } : {}), answerable: true, choiceOnly: true };
  }
  if (!card) return { ...base, report: item.body, ...(item.options?.length ? { options: item.options } : {}), ...(answer ? { answer } : {}), answerable: !notice(item.kind) };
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
export type WorkKind = 'command' | 'read' | 'write' | 'file' | 'search' | 'subagent' | 'task' | 'tool' | 'think';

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
 * delivered 交过货（退回返工引擎不记状态，退回后也还是已交货）；withdrawn 已撤回
 */
export type DispatchState = 'offered' | 'waiting' | 'claimed' | 'delivered' | 'withdrawn';
const dispatchText: Record<DispatchState, string> = {
  offered: '待领取',
  waiting: '等待连接 Agent',
  claimed: '进行中',
  delivered: '已交货',
  withdrawn: '已撤回',
};

type AssignmentViewWithReason = AssignmentView & {
  reasonCode?: RoleNotReadyReason;
  reason?: string;
  retryAtMs?: number;
};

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

function notReadyLabel(code: RoleNotReadyReason, retryAtMs: number | undefined, nowMs: number): string {
  const hasTime = retryAtMs !== undefined && Number.isFinite(retryAtMs) && retryAtMs > nowMs;
  switch (code) {
    case 'notConnected':
      return '等待连接 Agent';
    case 'agentUnavailable':
      return 'Agent 不可用';
    case 'loginRequired':
      return '需重新登录';
    case 'quotaExhausted':
      return hasTime ? `额度已用完（预计 ${formatClock(retryAtMs, nowMs)}恢复）` : '额度已用完';
    case 'rateLimited':
      return hasTime ? `限流中（预计 ${formatClock(retryAtMs, nowMs)}恢复）` : '限流中';
  }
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
  const view = a as AssignmentViewWithReason | undefined;
  const rawCode = view?.reasonCode ?? receipt?.reasonCode;
  const rawReason = view?.reason ?? receipt?.reason;
  const rawRetryAtMs = view?.retryAtMs ?? receipt?.retryAtMs;
  if (!a && !rawCode) return undefined;

  const status = a?.state?.status ?? (a?.claim ? 'claimed' : receipt?.claimed ? 'claimed' : 'offered');
  if (status === 'withdrawn') return { state: 'withdrawn', text: dispatchText.withdrawn };
  if ((a?.deliveries.length ?? 0) > 0) return { state: 'delivered', text: dispatchText.delivered };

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

  if (blockedCode) {
    const nowMs = w.now ?? Date.now();
    const retryAtMs =
      !hasWorked &&
      (blockedCode === 'quotaExhausted' || blockedCode === 'rateLimited') &&
      rawRetryAtMs !== undefined &&
      Number.isFinite(rawRetryAtMs) &&
      rawRetryAtMs > nowMs
        ? rawRetryAtMs
        : undefined;
    const reason = !hasWorked && rawCode === blockedCode ? rawReason : undefined;
    return {
      state: 'waiting',
      text: notReadyLabel(blockedCode, retryAtMs, nowMs),
      reasonCode: blockedCode,
      ...(reason ? { reason } : {}),
      ...(retryAtMs !== undefined ? { retryAtMs } : {}),
    };
  }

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
   * 有 from 的一律是 agent
   */
  side: 'owner' | 'agent';
  /**
   * 话下面那行小字（老板 2026-12-06 定，用标准产品用语）：
   * inject 进行中这一轮里后插的话还没插进去（待插入）；afterRound 岗位正忙着别的轮，这轮做完再看（排队中）；
   * unread 引擎说等它下次开工再给它（nextRound）、它现在又没在忙（未读）：多半是群里没 @ 它的话，按规矩不叫醒它（引擎 requestsWake），
   * 它下次因为别的事开工时一起读到（老板 2026-12-08：RAW 发的群公告下面写“排队中”，“明明都已经发过来了”）；
   * waitStart 还没进任何一轮、岗位没在忙（未开始）；unconfirmed 没确认送到（未确认送达）；failed 发送回执报错、引擎没收到（未发送，旁边“重试”）。
   * 开轮那句话、已经送到的、刚发出去还在等回执的都不写。
   */
  delivery?: 'inject' | 'afterRound' | 'unread' | 'waitStart' | 'unconfirmed' | 'failed';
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

/** 指到那行小字上时的说明（两个版本同一套）：“排队中”“未读”这两个最容易看不懂（老板 2026-12-08：“我不太理解是什么意思”） */
export const deliveryHint: Partial<Record<NonNullable<AskView['delivery']>, string>> = {
  afterRound: '它正忙着上一轮，做完就会读到',
  unread: '它还没读到：这句话不会叫醒它，下次开工时一起读到',
};

/**
 * 这一轮说的一段（老板 2026-12-06：传话和回复分开）：
 *   - 回复：一条 speech，给老板看的正文，不画气泡；
 *   - 传话：岗位调发消息工具（conversation.send，toolCall）发给别的岗位的话，不算“做了 N 件事”，按它在轮里的位置画成左边气泡，上面小字“发给 X”。
 * 被别的岗位叫醒的那轮，引擎会把回复自动发回给叫醒它的岗位（Chaunyzhang/rawdesk#18，引擎的问题）：界面不迁就，照样当回复画。
 */
export interface ReplyView {
  /** 这条记录的 sourceId */
  id: string;
  /** 回复是一段 MD 原文；传话是发出去的正文（工具入参 params.body） */
  text: string;
  /** 传话发给哪个岗位（名字，几个用“、”连）；没有就是回复 */
  to?: string;
  /** 传话没发出去：发消息工具的结果报错 */
  delivery?: 'failed';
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
  /**
   * 这一轮按时间排好的几段（2026-12-06 实测：插话被收进轮里时气泡从底部飞到轮的最上面，跳了约 430px）：
   * 开轮那批话在第一段；轮里后插的话落在它送进这一轮的那一刻（轮里最早那条 intervention 记录的提交序号，和话、记录是同一个世界库的提交序号），从它起另起一段；
   * 还在等着插进去（待插入）时排在这一轮最后，就是“现在”，送进去时后面没有新记录就不挪。最后一段可能只有等着插进去的话：正在说的那段（draft）画在它们前面。
   * 页面照这个顺序画；asks / work / reply 是整轮合起来的。
   */
  segments: RoundSegment[];
  asks: AskView[];
  work: WorkView[];
  /** 这一轮改过的文件，按第一次改的先后（见 FileChangeView）；轮结束后画在最后 */
  changes: FileChangeView[];
  live: boolean;
  /** 这轮说的话：一条 speech（回复）或一次发消息工具调用（传话）一项，按发生先后 */
  reply: ReplyView[];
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
  /** 下一轮用的 Agent 和模型（agents.bindings）；还没选 Agent 和临时 Worker 没有，输入框旁不显示（Spec §3 对话 · 切模型） */
  model?: { harness: string; model: string; effort: string };
  /** 岗位选的那家 Agent 能选的权限模式和现在选的哪种（current 空 = 没选，Agent 照它原来的设置跑）；那家没报就没有 */
  permission?: { modes: PermissionMode[]; current: string };
  /** 就地连接 Agent 的进度（见 ChatWorld.connect）：pending = 正在连；done = 这个窗口里刚连上，引擎的“缺账号”提醒还开着也不算没连上 */
  connect?: 'pending' | 'done';
  /** 在卡上点了登录：pending = 等终端里登录完；done = 登录完了（重读本机 Agent） */
  login?: 'pending' | 'done';
  /** 重新扫描过几次本机 Agent（见 ChatWorld.scans） */
  scans?: number;
  /** 这个岗位选的 Agent 从哪来（World.agents）：missing = 还没选，unavailable = 选的那家这台机器上用不了；没读到和临时 Worker 没有 */
  agent?: AgentSource;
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
const summaryWords: Record<WorkKind | 'send', (n: number) => string> = {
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
export const startingStatus = '思考中';

/**
 * 这一轮现在在干什么：三个点前面那几个字（老板 2026-12-10：“三个点加载时期没显示状态，比如思考，命令等”）。
 * 轮没开着、或模型正在说（有 draft，字一个个出来就是状态）时没有。
 * 在等老板批准一步操作（还没答的请求权限卡在 ChatView.asks 里，答完才挂到轮上）写“等你批准”；最近那件事还没出结果写它在做什么（“正在运行命令”……）；别的时候都是“思考中”。
 * 思考是想完才作为一件事（think）报上来的，想的过程中没有记录，所以“思考中”就是模型收下了、这会儿没在做别的事，分不出真在想还是在等它开口。
 */
export function roundStatus(round: RoundView, asks: readonly CardView[]): string | undefined {
  if (!round.live || round.draft !== undefined) return undefined;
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
export function workSummary(work: readonly { kind: WorkKind | 'send'; path?: string | undefined }[]): string {
  const seen = new Map<WorkKind | 'send', Set<string>>();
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

const INF_POS: FactPosition = { commitSequence: Infinity, ordinal: 0 };

function comparePos(a: FactPosition, b: FactPosition): number {
  if (a.commitSequence === b.commitSequence) return a.ordinal - b.ordinal;
  return a.commitSequence < b.commitSequence ? -1 : 1;
}

/** 轮里“送进这一轮”的那条记录（引擎的 conversations.roundDelivery，kind 是 intervention）正文里带着送进来的那句话的 messageId 与状态 */
function deliveredInfo(body: string): { messageId: string; state?: string } | undefined {
  try {
    const parsed = JSON.parse(body) as { messageId?: unknown; state?: unknown };
    if (typeof parsed.messageId !== 'string') return undefined;
    return typeof parsed.state === 'string' ? { messageId: parsed.messageId, state: parsed.state } : { messageId: parsed.messageId };
  } catch {
    return undefined;
  }
}

function interventionRank(state: string | undefined): number {
  if (state === 'consumed') return 3;
  if (state === 'vendorAccepted') return 2;
  return 1;
}

/**
 * 把一轮分段：每句话找到它在这一轮里的位置，每遇到一条要显示的记录（做的事、说的话），先把排在它前面的话放下来——前面这段已经有做的事或说的话，就从这些话起另起一段。
 * 话的位置：发出时这一轮还没有要显示的记录的（开轮那批）按发出的那一刻（createdPosition / commitSequence），排在最前，不管送进去的记录记在哪；
 * 其余按送进这一轮的那一刻：同一句话有好几条 intervention 记录（真引擎一般是 vendorAccepted、consumed 两条）时取最早的那条——
 * Agent 那边收下就算送进去，模型对它的反应都在这之后；consumed 可能等模型第一次动手才记（Chaunyzhang/rawdesk#12），取它会把模型的反应排到气泡上面。
 * 还在等着插进去的（待插入）排在最后，也就是“现在”。
 * 说的话（回复、传话）见 repliesOf。不知道位置的话排到最后。
 */
function segmentsOf(
  w: World,
  view: RoundActivityView,
  asks: AskView[],
  sentAt: (a: AskView) => FactPosition,
  said: Map<string, ReplyView>,
  all = view,
  precomputedWork?: WorkView[],
  itemPos: (i: RoundActivityItem) => FactPosition = (i) => ({ commitSequence: i.commitSequence, ordinal: 0 }),
): RoundSegment[] {
  const work = new Map((precomputedWork ?? workView(w, view, all)).map((x) => [x.id, x]));
  const delivered = new Map<string, FactPosition>();
  for (const i of view.items) {
    const info = i.activity.kind === 'intervention' ? deliveredInfo(i.body) : undefined;
    if (info) {
      const p = itemPos(i);
      const prev = delivered.get(info.messageId);
      if (!prev || comparePos(p, prev) < 0) delivered.set(info.messageId, p);
    }
  }
  const firstItem = view.items.find((i) => work.has(i.sourceId) || said.has(i.sourceId));
  const first = firstItem ? itemPos(firstItem) : INF_POS;
  const at = (a: AskView): FactPosition => {
    const sent = sentAt(a);
    if (comparePos(sent, first) < 0) return sent;
    return delivered.get(a.id) ?? (a.delivery === 'inject' ? INF_POS : sent);
  };
  const queue = [...asks].sort((a, b) => comparePos(at(a), at(b)));
  const segments: RoundSegment[] = [];
  let current: RoundSegment = { asks: [], flow: [], work: [], reply: [] };
  // before 不给就是轮末：剩下的话全放下来（排在最后的是 INF_POS，比较不出“之前”）
  const land = (before?: FactPosition) => {
    const come: AskView[] = [];
    while (queue[0] && (before === undefined || comparePos(at(queue[0]), before) < 0)) come.push(...queue.splice(0, 1));
    if (!come.length) return;
    if (current.work.length || current.reply.length) {
      segments.push(current);
      current = { asks: come, flow: [], work: [], reply: [] };
    } else current.asks.push(...come);
  };
  for (const i of view.items) {
    const w = work.get(i.sourceId);
    const reply = said.get(i.sourceId);
    if (!w && !reply) continue;
    land(itemPos(i));
    const tail = current.flow.at(-1);
    if (w) {
      current.work.push(w);
      // 连着做的事并进同一组；中间说过话就另起一组
      if (tail?.kind === 'work') tail.work.push(w);
      else current.flow.push({ kind: 'work', work: [w] });
    } else if (reply) {
      current.reply.push(reply);
      current.flow.push({ kind: 'reply', reply });
    }
  }
  land();
  segments.push(current);
  return segments;
}

/**
 * 发消息工具（conversation.send）的那次调用：各家驱动给的工具名不一样（Claude Code 是 mcp__rawdesk__conversation_send），按结尾认；
 * toolCall 的正文是入参 JSON（{ target, params: { messageId, conversationId, body, recipients } }）。发给岗位、认得出正文的才算传话；
 * 收件人是空的、发进自己和老板的对话（owner/…）的，是用工具说给老板的话（2026-12-08 实测 RAW 会这么回老板），recipients 为空。认不出照普通的一件事画
 */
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

/** 字两两一组（去掉空白和标点）数重合的比例，0 到 1 */
function overlap(a: string, b: string): number {
  const grams = (s: string) => {
    const t = s.replace(/[\s\p{P}]/gu, '');
    const m = new Map<string, number>();
    for (let k = 0; k < t.length - 1; k++) m.set(t.slice(k, k + 2), (m.get(t.slice(k, k + 2)) ?? 0) + 1);
    return m;
  };
  const x = grams(a);
  const y = grams(b);
  let shared = 0;
  for (const [g, n] of x) shared += Math.min(n, y.get(g) ?? 0);
  const total = [...x.values(), ...y.values()].reduce((sum, n) => sum + n, 0);
  return total ? (2 * shared) / total : 0;
}

/**
 * 同一番话又说了一遍：一字不差，或换了几个词（老板 2026-12-08：RAW 先用发消息工具回了老板，轮末又把差不多的话说一遍，界面上出了两段）。
 * 只比挨着的两段，中间做过事的不算。“已经回复老板了”这种和前面不像的照常显示。根子在引擎（Chaunyzhang/rawdesk#26），改好后这段兜底可以删
 */
const retold = (said: string, before: string) => said === before || overlap(said, before) >= 0.6;

/**
 * 一轮里说的话，按记录先后（见 ReplyView）：speech 是回复，同一句话连着记两条（模型输出的那一块 + 发进对话的回复，sourceId 一个是 action、一个是 reply）只留一条；
 * 发消息工具调用是传话，同一次调用（toolCallId，没有就 messageId）只留一条，结果报错的标“未发送”；发进老板对话的（收件人空）是回复，不写“发给”。
 * 岗位自己发出去的消息引擎也记一条 speech（sourceId 就是 messageId；Chaunyzhang/rawdesk#18），那是传话本身，不再当回复画一遍：
 * sourceId 是本轮某次传话的 messageId 的跳过；兜底，sourceId 不是驱动的数组形式、正文又和本轮某次传话一字不差的也跳过。
 * 给老板的话紧接着又说一遍（见 retold）只留先说的那段；中间做过事就不比了。
 * 引擎把岗位发给别的岗位的信也记成 speech（speechSource 是 message，带 messageId、收件人）：派单、交货这些命令顺带发的，那条命令本身画成一件事，信不当回复
 */
function repliesOf(w: World, view: RoundActivityView, subEcho: (i: RoundActivityItem) => boolean = () => false): Map<string, ReplyView> {
  const failed = new Set(view.items.filter((i) => i.activity.kind === 'toolResult' && i.activity.isError).map((i) => i.activity.toolCallId));
  const relays = view.items.flatMap((i) => relayOf(i) ?? []);
  const relayIds = new Set(relays.flatMap((r) => r.messageId ?? []));
  const relayBodies = new Set(relays.map((r) => r.body));
  const echo = (i: RoundActivityItem) =>
    relayIds.has(i.sourceId) || (i.messageId !== undefined && relayIds.has(i.messageId)) || (!i.sourceId.startsWith('[') && relayBodies.has(i.body));
  // 岗位发给别的岗位的信（派单、交货这些命令顺带发的，speechSource 是 message、带收件人）：那一下已经是一件做的事（“派单给 X”），不是说给老板的话（老板 2026-12-08：派给 Leader 的“【老板交办】…”出在了老板的对话里）
  const letter = (i: RoundActivityItem) => i.activity.speechSource === 'message' && (i.recipients?.length ?? 0) > 0;
  const out = new Map<string, ReplyView>();
  const sent = new Set<string>();
  // 上一段说给老板的话；做了实际的事就清掉（子代理过程回声不算做过事，不能打断重复回复去重）
  let last: string | undefined;
  for (const i of view.items) {
    if (subEcho(i)) continue;
    if (isWork(i)) {
      last = undefined;
      continue;
    }
    if (i.activity.kind === 'speech') {
      if (!i.body || echo(i) || letter(i) || (last !== undefined && retold(i.body, last))) continue;
      last = i.body;
      out.set(i.sourceId, { id: i.sourceId, text: i.body });
      continue;
    }
    const relay = relayOf(i);
    const key = i.activity.toolCallId ?? relay?.messageId ?? i.sourceId;
    if (!relay || sent.has(key)) continue;
    sent.add(key);
    const toOwner = relay.recipients.length === 0;
    if (toOwner && last !== undefined && retold(relay.body, last)) continue;
    if (toOwner) last = relay.body;
    out.set(i.sourceId, {
      id: i.sourceId,
      text: relay.body,
      ...(toOwner ? {} : { to: relay.recipients.map((id) => roleName(w, id)).join('、') }),
      ...(i.activity.toolCallId && failed.has(i.activity.toolCallId) ? { delivery: 'failed' as const } : {}),
    });
  }
  return out;
}

/** 找老板的那次调用（inbox.ask、inbox.requestMaterial）问的是哪件事：入参 params.itemId（兼容 Claude / Codex / Antigravity 工具名与包装） */
function asksOwner(i: RoundActivityItem): string | undefined {
  if (i.activity.kind !== 'toolCall' || !/^(?:(?:mcp__)?rawdesk(?:__|:))?inbox[._](ask|request_material|requestMaterial)$/.test(i.activity.toolName ?? '')) return undefined;
  const input = toolInput(i.body);
  const params = input?.['params'] && typeof input['params'] === 'object' ? (input['params'] as Record<string, unknown>) : input;
  const id = params?.['itemId'];
  return typeof id === 'string' && id ? id : undefined;
}

/** 做的事：工具调用、命令、改文件、子代理、后台任务；传话（发消息工具）不算，见 repliesOf */
const isWork = (i: RoundActivityItem) => (['toolCall', 'command', 'fileChange', 'subagent', 'backgroundTask'].includes(i.activity.kind) || isThinking(i)) && !relayOf(i);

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

/** 这几种记录不算模型动手：发进来的话、插话、打断、厂商的事件 */
const quiet = new Set(['message', 'intervention', 'interrupt', 'vendorEvent']);
const actedIn = (r: RoundActivityView): boolean => r.items.some((i) => !quiet.has(i.activity.kind));

/**
 * 岗位自己的记录：去掉它派出去的子代理（Claude Code 的 Agent / Task）在里面说的话、做的事（activity.parentToolCallId 是派它的那次调用）。
 * 那是子代理交回给岗位的笔记，不是岗位说给老板的话；岗位派它那一下照常是一件做的事（“交给子代理”）。
 * 老板 2026-12-08：RAW 派了两个查代码的子代理，它们满是路径和行号的笔记（还有一句英文 “Now engine loading.”）出在了老板对话里，像 RAW 一连回了两段。
 * 子代理结果回来时岗位自己醒来写给老板的话，引擎现在没记下（Chaunyzhang/rawdesk#27）
 */
const own = (r: RoundActivityView): RoundActivityView => ({ ...r, items: r.items.filter((i) => !i.activity.parentToolCallId) });

export function chatView(w: World): ChatView {
  const c = w.chat;
  const msgPositions = { ...c.elsewhere?.messagePositions, ...c.conversation.messagePositions };
  const replyPositions = c.conversation.replyPositions ?? {};
  const messagePos = (m: Message): FactPosition => msgPositions[m.messageId] ?? { commitSequence: m.commitSequence, ordinal: 0 };
  const replyPos = (sourceId: string, commitSequence: number): FactPosition => replyPositions[sourceId] ?? { commitSequence, ordinal: 0 };
  const itemPos = (i: RoundActivityItem): FactPosition => replyPositions[i.sourceId] ?? { commitSequence: i.commitSequence, ordinal: 0 };

  // 合并 conversation.readRounds 与 conversation.read 的 roundReply：
  // 已在 rounds 里的按 sourceId 补齐缺失回复；不在 rounds 里的按引擎位置合成为只读轮次，保证岗位回复一条不丢
  const baseRounds: RoundActivityView[] = [...c.rounds.rounds];
  const byAttempt = new Map<string, number>();
  const byRoundId = new Map<string, number>();
  baseRounds.forEach((r, idx) => {
    byAttempt.set(r.round.attemptId, idx);
    byRoundId.set(r.round.roundId, idx);
  });
  const replyItemFrom = (rr: NonNullable<ChatWorld['conversation']['roundReplies']>[number]): RoundActivityItem => ({
    round: rr.round,
    holder: { deviceId: rr.round.role.deviceId, instanceId: rr.round.role.instanceId },
    sourceId: rr.sourceId,
    recordId: rr.sourceId,
    conversationId: rr.conversationId,
    commitSequence: rr.commitSequence,
    activity: { kind: 'speech', speechSource: 'reply' },
    body: rr.body,
  });
  const synthByKey = new Map<string, { view: RoundActivityView; firstPos: FactPosition }>();
  for (const rr of c.conversation.roundReplies ?? []) {
    const existingIdx = byAttempt.get(rr.round.attemptId) ?? byRoundId.get(rr.round.roundId);
    if (existingIdx !== undefined) {
      const existing = baseRounds[existingIdx]!;
      if (!existing.items.some((i) => i.sourceId === rr.sourceId)) {
        const nextItems = [...existing.items, replyItemFrom(rr)].sort((a, b) => comparePos(itemPos(a), itemPos(b)));
        baseRounds[existingIdx] = { ...existing, items: nextItems };
      }
      continue;
    }
    const key = rr.round.attemptId || rr.round.roundId;
    const rrItem = replyItemFrom(rr);
    const pos = replyPos(rr.sourceId, rr.commitSequence);
    const prev = synthByKey.get(key);
    if (prev) {
      if (!prev.view.items.some((i) => i.sourceId === rr.sourceId)) {
        prev.view.items = [...prev.view.items, rrItem].sort((a, b) => comparePos(itemPos(a), itemPos(b)));
      }
      if (comparePos(pos, prev.firstPos) < 0) prev.firstPos = pos;
    } else {
      synthByKey.set(key, {
        view: { round: rr.round, state: 'released', items: [rrItem], unavailable: [] },
        firstPos: pos,
      });
    }
  }
  const roundFirstPos = (r: RoundActivityView): FactPosition => {
    let min: FactPosition | undefined;
    for (const i of r.items) {
      const p = itemPos(i);
      if (!min || comparePos(p, min) < 0) min = p;
    }
    return min ?? INF_POS;
  };
  const allRounds: RoundActivityView[] = [...baseRounds];
  const synthesized = [...synthByKey.values()].sort((a, b) => comparePos(a.firstPos, b.firstPos));
  for (const s of synthesized) {
    const at = allRounds.findIndex((r) => comparePos(s.firstPos, roundFirstPos(r)) < 0);
    if (at < 0) allRounds.push(s.view);
    else allRounds.splice(at, 0, s.view);
  }
  const roundIdSet = new Set(allRounds.map((r) => r.round.roundId));

  // 老板和它的那条对话，加上别的对话里发给它的话（ChatWorld.elsewhere）；投递按消息先后排，挂到轮上、排队的顺序都按发出的先后
  const byId = new Map([...c.conversation.messages, ...(c.elsewhere?.messages ?? [])].map((m) => [m.messageId, m]));
  const deliveryPos = (d: ChatWorld['deliveries']['messages'][number]): FactPosition => {
    const m = byId.get(d.message.messageId);
    return m ? messagePos(m) : INF_POS;
  };
  const delivered = c.elsewhere?.deliveries.length ? [...c.deliveries.messages, ...c.elsewhere.deliveries].sort((a, b) => comparePos(deliveryPos(a), deliveryPos(b))) : c.deliveries.messages;
  // 别的岗位传来的话（sender 是岗位）画在左边、上面写发话岗位；其余是老板说的，画在右边
  const ask = (m: Message, delivery?: AskView['delivery']): AskView => ({
    id: m.messageId,
    text: m.body,
    ...(m.sender.kind === 'role' ? { from: roleName(w, m.sender.subjectId), side: 'agent' as const } : { side: 'owner' as const }),
    ...(delivery ? { delivery } : {}),
    ...(m.attachments?.length ? { files: m.attachments.map(attachedFile) } : {}),
  });
  const asksByRound = new Map<string, AskView[]>();
  const queued: AskView[] = [];
  let starting = false;
  const attempt = w.occupancy.get(c.roleId)?.attempt?.state ?? '';
  const busy = attempt === 'starting' || attempt === 'inRound';
  // 岗位能自己开工：连着 Agent、没暂停、没卡住。这时没进轮的话就是马上要开的那一轮的，不写“未开始”
  const status = agentStatus(w.occupancy.get(c.roleId));
  const source = w.agents?.get(c.roleId);
  const ready = status !== 'paused' && status !== 'blocked' && status !== 'attention' && source !== 'missing' && source !== 'unavailable' && !w.manage?.dispatch.get(c.roleId)?.paused;
  // 模型动过手的轮（说了话或做了事）：开轮那批话要等模型第一次出声或动手才记 consumed，之前一直是 queued，那时轮里写着“思考中”，不写状态；
  // 动过手以后还挂着 queued / dispatching 的，就是这轮里后插、下一步前才插进去的话
  const drafts = c.drafts ?? {};
  const acted = new Set(allRounds.filter((r) => actedIn(r) || drafts[r.round.roundId] !== undefined).map((r) => r.round.roundId));
  // 开轮那批话在模型动手前常常还没挂到轮上（delivery.round 是空的，2026-12-06 真窗口实录约 3 秒）：
  // 最后一轮正在跑、还没有挂上任何话、模型也没动手时，没进轮又挂着的话就是开这一轮的那批，放进这一轮、不写状态。
  // 边界：定时唤醒或上级派活开的轮，模型动手前老板插的一句也会被当成开轮的，直到模型动手（根治靠 Chaunyzhang/rawdesk#12）
  const last = allRounds.at(-1);
  const opening =
    last && (last.state === 'starting' || last.state === 'inRound') && !acted.has(last.round.roundId) && !delivered.some((d) => d.round?.roundId === last.round.roundId && d.state !== 'nextRound')
      ? last.round.roundId
      : undefined;
  const into = (roundId: string, a: AskView) => asksByRound.set(roundId, [...(asksByRound.get(roundId) ?? []), a]);
  // 正在跑、模型已经动过手的最后一轮：岗位在忙时发的话就是插话（引擎在下一步之前把它收进这一轮，见 conversations 域 takeInterventionMail），
  // 还没挂上轮时也先放进这一轮、按发出那一刻排（RoundView.segments），写“待插入”；收进去以后位置不变（2026-12-06：之前从底部飞到轮顶，跳约 430px）
  const inject = last && (last.state === 'starting' || last.state === 'inRound') && acted.has(last.round.roundId) && busy ? last.round.roundId : undefined;
  const shown = new Set<string>();
  const orphanConsumed: Message[] = [];
  for (const d of delivered) {
    const m = byId.get(d.message.messageId);
    if (!m) continue;
    shown.add(m.messageId);
    const pending = d.state === 'queued' || d.state === 'dispatching';
    if (d.round && d.state !== 'nextRound') {
      if (roundIdSet.has(d.round.roundId)) {
        into(d.round.roundId, ask(m, d.state === 'needsReconciliation' ? 'unconfirmed' : pending && acted.has(d.round.roundId) ? 'inject' : undefined));
      } else if (d.state === 'consumed') {
        orphanConsumed.push(m);
      } else {
        queued.push(ask(m, d.state === 'needsReconciliation' ? 'unconfirmed' : undefined));
        if (d.state !== 'needsReconciliation') starting = true;
      }
    } else if (pending && opening) {
      into(opening, ask(m));
    } else if (pending && inject) {
      into(inject, ask(m, 'inject'));
    } else if (pending && (attempt === 'starting' || (!busy && ready && d.state !== 'nextRound'))) {
      // 正在为这批话开轮、轮还没出来：算开轮那批，不写状态，下面出三个点。
      // 引擎刚收下、读到的状态还是空闲（还没开始为它开轮）也算：不然三个点先没、等开轮了又出来（老板 2026-12-08：“那3个加载点会消失一下，然后又出来”）
      queued.push(ask(m));
      starting = true;
    } else {
      // “排队中”只在它真的正忙着别的轮时写（老板 2026-12-06）；等下次开工、它又没在忙的是“未读”
      const note = d.state === 'needsReconciliation' ? 'unconfirmed' : (d.state === 'nextRound' || pending) && busy ? 'afterRound' : d.state === 'nextRound' ? 'unread' : pending ? 'waitStart' : undefined;
      queued.push(ask(m, note));
    }
  }
  // 引擎处理完的信（mailState: processed、deliveries: []）不再出现在 deliveryStatus.messages 里：
  // 优先按轮次里的 intervention 证据挂回对应轮次，否则按引擎给的 createdPosition 排进对应轮次或轮次之后，一条不丢
  const roundByIntervention = new Map<string, { roundId: string; rank: number; roundIdx: number }>();
  allRounds.forEach((r, roundIdx) => {
    for (const i of r.items) {
      if (i.activity.kind !== 'intervention') continue;
      const info = deliveredInfo(i.body);
      if (!info) continue;
      const rank = interventionRank(info.state);
      const prev = roundByIntervention.get(info.messageId);
      if (!prev || rank > prev.rank || (rank === prev.rank && roundIdx > prev.roundIdx)) {
        roundByIntervention.set(info.messageId, { roundId: r.round.roundId, rank, roundIdx });
      }
    }
  });
  const roundEndPos = (r: RoundActivityView): FactPosition | undefined => {
    if (r.state === 'starting' || r.state === 'inRound') return INF_POS;
    let max: FactPosition | undefined;
    for (const i of r.items) {
      const p = itemPos(i);
      if (!max || comparePos(p, max) > 0) max = p;
    }
    return max;
  };
  const roundEnds = allRounds.map((r) => roundEndPos(r));
  const processedIds = new Set([
    ...(c.conversation.processed ?? []),
    ...c.deliveries.processed.map((d) => d.messageId),
    ...(c.elsewhere?.processed ?? []),
  ]);
  const pendingConvReceiptIds = new Set(
    c.conversation.deliveries
      .filter((d) => d.recipient.roleId === c.roleId && d.status !== 'consumed')
      .map((d) => d.messageId),
  );
  const sendingIds = new Set((c.sending ?? []).map((p) => p.messageId));
  const isIncoming = (m: Message): boolean => {
    if (m.sender.kind === 'owner') return true;
    if (m.sender.kind === 'role' && m.sender.subjectId !== c.roleId) {
      return m.recipients.some((r) => r.roleId === c.roleId);
    }
    return false;
  };
  const unshown: Message[] = [...orphanConsumed];
  const seenUnshown = new Set(orphanConsumed.map((m) => m.messageId));
  for (const m of [...c.conversation.messages, ...(c.elsewhere?.messages ?? [])]) {
    if (shown.has(m.messageId) || seenUnshown.has(m.messageId) || !isIncoming(m)) continue;
    seenUnshown.add(m.messageId);
    unshown.push(m);
  }
  unshown.sort((a, b) => comparePos(messagePos(a), messagePos(b)));
  const trailingProcessed: AskView[] = [];
  for (const m of unshown) {
    shown.add(m.messageId);
    const isInFlight = !processedIds.has(m.messageId) && (pendingConvReceiptIds.has(m.messageId) || sendingIds.has(m.messageId));
    if (isInFlight) {
      if (opening) {
        into(opening, ask(m));
      } else if (inject) {
        into(inject, ask(m, 'inject'));
      } else if (attempt === 'starting' || (!busy && ready)) {
        queued.push(ask(m));
        starting = true;
      } else {
        queued.push(ask(m, busy ? 'afterRound' : 'waitStart'));
      }
      continue;
    }
    const matched = roundByIntervention.get(m.messageId);
    if (matched) {
      into(matched.roundId, ask(m));
      continue;
    }
    const pos = messagePos(m);
    // 按引擎 createdPosition 挂进第一个结束位置不早于它的轮次；
    // 若这封信早于 readRounds 读回的最早一轮（readRounds 只取最近 20 轮）且没有更早的 roundReply，
    // 会挂进最早那一轮的开头，展示顺序仍严格排在最前，不受影响
    const targetIdx = roundEnds.findIndex((end) => end !== undefined && comparePos(pos, end) <= 0);
    if (targetIdx >= 0) {
      into(allRounds[targetIdx]!.round.roundId, ask(m));
    } else {
      trailingProcessed.push(ask(m));
    }
  }
  // 先显示、后确认：刚发出去、引擎数据里还没出来的话排在最后（id 就是 messageId，进了引擎数据气泡不重挂），不写状态；
  // 岗位空闲时它就是开下一轮的那句，“思考中”同时出来。回执报错的写“未发送”
  const waiting = (c.sending ?? []).filter((p) => !shown.has(p.messageId));
  for (const p of waiting) {
    const a: AskView = {
      id: p.messageId,
      text: p.text,
      side: 'owner',
      ...(p.failed ? { delivery: 'failed' as const } : {}),
      ...(p.failReason ? { failReason: p.failReason } : {}),
      ...(p.files?.length ? { files: p.files.map(pendingFile) } : {}),
    };
    // 岗位正跑着一轮时先显示的话也放进这一轮（模型还没动手就算开轮那批、不写；动过手就是插话、写“待插入”），引擎数据出来后位置不变
    if (p.failed) queued.push(a);
    else if (opening) into(opening, a);
    else if (inject) into(inject, { ...a, delivery: 'inject' });
    else queued.push(a);
  }
  if (!busy && !opening && waiting.some((p) => !p.failed)) starting = true;
  const cardsByRound = new Map<string, CardView[]>();
  const items = inboxItems(w);
  // 岗位找老板（inbox.ask / inbox.requestMaterial）是在哪一轮问的：调用的入参里带着这件事的 itemId
  const askedIn = new Map(allRounds.flatMap((r) => r.items.flatMap((i) => (asksOwner(i) ? [[asksOwner(i)!, r.round.roundId] as const] : []))));
  for (const i of items) {
    if (i.sourceRole.roleId !== c.roleId) continue;
    const card = i.kind === 'approval' ? w.approvals.get(i.itemId) : undefined;
    // 批准类按卡上记的轮；别的事处理完了（老板答了、岗位撤了）留在问它的那一轮里，不然一答就整张不见、只剩老板那句回答（老板 2026-12-08：“卡没有了”）。
    // 还没处理的照旧接在消息流最后（asks）
    // 请求权限卡带着它问的是哪一轮（permissionRequest.round）；没带的旧条目按那次工具调用所在的轮放（卡的 sourceId 就是那次调用的记录）
    const askedRound =
      i.permissionRequest?.round.roundId ??
      (i.kind === permissionAsk ? allRounds.find((r) => r.items.some((x) => x.sourceId === i.sourceId))?.round.roundId : undefined) ??
      askedIn.get(i.itemId);
    const roundId = card?.round?.roundId ?? (i.status === 'resolved' && i.kind !== 'approval' && !notice(i.kind) ? askedRound : undefined);
    if (!roundId) continue;
    cardsByRound.set(roundId, [...(cardsByRound.get(roundId) ?? []), cardView(w, i, card)]);
  }
  const mine = items.filter((i) => i.status === 'open' && i.sourceRole.roleId === c.roleId);
  const asks = mine.filter((i) => i.kind !== 'approval' && !notice(i.kind)).map((i) => cardView(w, i));
  const reminders = openSystemReminders(w).filter((r) => isRoleSystemKind(r.kind) && r.roleId === c.roleId);
  const isWorker = w.workers.workers.some((x) => x.worker.role.roleId === c.roleId);
  const correcting = c.correcting ? allRounds.flatMap((r) => r.items).find((i) => i.sourceId === c.correcting)?.body : undefined;
  const roundViews: RoundView[] = allRounds.map((all) => {
    const r = own(all);
    const sub = analyzeSubagents(all);
    const said = repliesOf(w, r, sub.echo);
    const work = workView(w, r, all, sub);
    // 正在说的这段和刚说给老板的那段是同一番话（见 retold）：不再出一段；没说完的按那段同样长的开头比。那段之后做过实际的事就不比（子代理过程回声不算做过事）
    const latest = r.items.findLast((i) => said.has(i.sourceId) || (isWork(i) && !sub.echo(i)));
    const shownReply = latest && said.get(latest.sourceId);
    const before = shownReply && !shownReply.to ? shownReply.text : undefined;
    const draft = drafts[r.round.roundId];
    const retelling = draft !== undefined && before !== undefined && (before.startsWith(draft) || retold(draft, before.slice(0, draft.length)));
    return {
      id: r.round.roundId,
      segments: segmentsOf(
        w,
        r,
        asksByRound.get(r.round.roundId) ?? [],
        (a) => {
          const m = byId.get(a.id);
          return m ? messagePos(m) : INF_POS;
        },
        said,
        all,
        work,
        itemPos,
      ),
      asks: asksByRound.get(r.round.roundId) ?? [],
      work,
      changes: changesOf(all),
      live: r.state === 'starting' || r.state === 'inRound',
      reply: [...said.values()],
      ...(draft !== undefined && !retelling ? { draft } : {}),
      cards: cardsByRound.get(r.round.roundId) ?? [],
      ...(r.state === 'terminated' || r.state === 'needsReconciliation' ? { end: r.state } : {}),
      unavailable: r.unavailable.length,
      acted: acted.has(r.round.roundId),
    };
  })
    // 什么都没留下的轮不画（老板 2026-12-09：“上头那么多，下头还有一截”）：Antigravity 的 Worker 一启动就崩，开了 11 轮都是空的，
    // 每轮一块零高的区块加一道间距，唯一那句话被顶到半中间。没在跑、没有话、没做事、没说话、没有卡、没改文件、也不是中止或待核对的，就是空轮
    .filter((r) => r.live || r.asks.length > 0 || r.work.length > 0 || r.reply.length > 0 || r.draft !== undefined || r.cards.length > 0 || r.changes.length > 0 || r.end !== undefined);
  if (trailingProcessed.length > 0) {
    roundViews.push({
      id: `messages:${trailingProcessed[0]!.id}`,
      segments: [{ asks: trailingProcessed, flow: [], work: [], reply: [] }],
      asks: trailingProcessed,
      work: [],
      changes: [],
      live: false,
      reply: [],
      cards: [],
      unavailable: 0,
      acted: false,
    });
  }
  return {
    roleId: c.roleId,
    ...(c.loading ? { loading: true } : {}),
    role: { name: roleName(w, c.roleId), status: agentStatus(w.occupancy.get(c.roleId)) },
    busy,
    rounds: roundViews,
    queued,
    starting,
    ...(correcting ? { correcting } : {}),
    asks,
    reminders,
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

/** 岗位选的那家 Agent 能选的权限模式和现在选的哪种；那家没报（或还没选 Agent）就没有，界面不出。临时 Worker 不显示 */
function permissionOf(w: World, roleId: string): { permission: NonNullable<ChatView['permission']> } | Record<string, never> {
  if (w.workers.workers.some((x) => x.worker.role.roleId === roleId)) return {};
  const seat = w.seats?.get(roleId);
  const modes = seat?.driverId ? w.permissionModes?.get(seat.driverId) : undefined;
  return seat && modes?.length ? { permission: { modes, current: seat.permissionMode ?? '' } } : {};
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
  /** 放在哪个节点；空 = 世界直属 */
  businessId: string;
  /** 能放在哪：世界直属（id 空）+ 可承载范围的节点 */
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
  const orgId = object?.orgId ?? node?.orgId;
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
    businessId: nodeId ?? '',
    places: [{ id: '', name: '世界直属' }, ...scopeNodes.map((n) => ({ id: n.subject.id, name: placeLabel(n) }))],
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

// ---------- 本机设置（“设置”窗口，⌘,；老板 2026-12-06 按主体分层：换一家公司还在的才放这里） ----------

export interface SettingsView {
  runtime?: { build?: string; stage?: string; previous?: string };
  notifications?: { enabled: boolean; sound: boolean };
  /** 文件访问：允许 RawDesk 访问的文件夹 */
  folders: FolderView[];
  /** Agent 登录 */
  accounts: { accountRef: string; driver: string; configRef: string; authMode: string }[];
  /** 模板插件列表（plugins.list 里 kind === 'template' 的项） */
  templates: TemplatePluginItem[];
  pluginsLoaded: boolean;
  pluginErrors: PluginScanError[];
  errors: Partial<Record<'runtime' | 'notifications' | 'plugins', string>>;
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
            ...(runtime.build ? { build: runtime.build.slice(0, 7) } : {}),
            ...(stage ? { stage } : {}),
            ...(runtime.previous ? { previous: runtime.previous.slice(0, 7) } : {}),
          },
        }
      : {}),
    ...(m?.notifications ? { notifications: m.notifications.settings } : {}),
    folders: foldersOf(w),
    accounts: (m?.accounts ?? []).map((a) => ({ accountRef: a.accountRef, driver: a.driverId, configRef: a.configRef, authMode: a.authMode === 'apiKey' ? 'API 密钥' : '订阅' })),
    templates: (m?.plugins ?? []).filter((p) => p.kind === 'template'),
    pluginsLoaded: m?.plugins !== undefined,
    pluginErrors: m?.pluginErrors ?? [],
    errors: {
      ...(m?.errors.runtime ? { runtime: m.errors.runtime } : {}),
      ...(m?.errors.notifications ? { notifications: m.errors.notifications } : {}),
      ...(m?.errors.plugins ? { plugins: m.errors.plugins } : {}),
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
  revisions: RevisionView[];
  errors: { rules?: string; revisions?: string };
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
    revisions: revisionsOf(w, `company:${id}`),
    errors: {
      ...(m?.errors.rules ? { rules: m.errors.rules } : {}),
      ...(m?.errors.revisions ? { revisions: m.errors.revisions } : {}),
    },
  };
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
      return { id: x.id, name: x.name, status: x.status, ...(x.harness ? { harness: x.harness } : {}), parent: { id: parent, name: roleName(w, parent) } };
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

export function usageView(w: World): UsageView {
  const m = w.manage;
  const structure = w.organization.worlds[0]?.structure;
  const objects = structure?.objects ?? [];
  const orgs = structure?.orgs ?? [];
  const name = (id: string) => {
    const node = objects.find((o) => o.subject.kind === 'node' && o.subject.id === id);
    const org = node?.orgId ? orgs.find((o) => o.id === node.orgId && !o.archived) : undefined;
    const nodeName = node?.values.displayName;
    if (org?.displayName && nodeName && org.displayName !== nodeName) return `${org.displayName} · ${nodeName}`;
    return nodeName ?? org?.displayName ?? `未命名${kindLabelOf(w, org?.plugin?.id, node?.kind)}`;
  };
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
    missing: '暂无数据',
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
  const strip = ({ id, name, status, depth, harness, defaultHelperRoleId }: RoleRow): OrgRole => ({
    id,
    name,
    status,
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
      .filter((x) => !x.worker.archived)
      .map((x) => {
        const harness = harnessName(w, x.worker.role.roleId) ?? harnessOf(x.worker.initiatorRole.roleId);
        const defaultHelperRoleId = roleById.get(ownerOf(w, x.worker.role.roleId))?.defaultHelperRoleId;
        return {
          id: x.worker.role.roleId,
          name: x.displayName,
          status: agentStatus(x.occupancy),
          depth: 0,
          ...(harness ? { harness } : {}),
          ...(defaultHelperRoleId ? { defaultHelperRoleId } : {}),
          parent: nameOf(x.worker.initiatorRole.roleId),
        };
      }),
    models: Object.fromEntries(roles.map((r) => [r.id, modelOf(w, r.id).model?.model ?? ''])),
  };
}
