/**
 * 架构图的数据和布局：把数据层的组织（公司直属岗位、各组织按上下级排的岗位、临时 Worker）换成画布上的节点、小组框和连线。
 * 只有数据和几何；物理在 sim.ts，画在 scene.ts。
 *
 *   老板（你）
 *      │
 *   公司直属岗位（CEO …）── 它们派的临时 Worker
 *      │
 *   ┌ 组织 A ┐ ┌ 组织 B ┐ …   每个组织一块玻璃框：框里按上下级一层一行，Worker 排在最后一行
 *
 * 节点 id 用数据层的岗位 id；老板是 'boss'，组织框是 `g:<组织 id>`。
 */
import type { AgentStatus, OrgView, SidebarView } from '../../../../features/desk/index.js';

export type Kind = 'boss' | 'role' | 'worker';
/** 连线：上下级（实线）/ 派出的临时 Worker（虚线） */
export type LinkKind = 'lead' | 'worker';

export interface GNode {
  id: string;
  name: string;
  kind: Kind;
  status: AgentStatus;
  /** 哪家 Agent（harness 原名）：卡片头像位画它的标志 */
  harness: string;
  /** 岗位自己设的头像（data URL）：有就画它，不画 Agent 标志 */
  avatar?: string;
  model: string;
  /** 所在组织框的下标；公司层是 -1 */
  group: number;
  /** 上级（连线的起点）；老板没有 */
  parent?: string;
  /** 派临时 Worker 时默认参照的岗位（RoleSettings.defaultHelperRoleId） */
  helper?: string;
}

export interface GGroup {
  id: string;
  /** 数据层的组织 id（框头菜单用） */
  orgId: string;
  name: string;
  people: string[];
}

export interface Graph {
  nodes: GNode[];
  groups: GGroup[];
  links: [string, string, LinkKind][];
}

export type Rect = { x: number; y: number; w: number; h: number };
export interface Layout {
  slots: Map<string, Rect>;
  frames: Rect[];
}

export const CARD = { w: 164, h: 36 };
const PAD = 22;
const HEAD = 48;
const GAP = 14;
const ROW = 30;
const COLS = 3;
const TIER = 64;
const FRAME_GAP = 40;
const WRAP = 1480;

/** 数据层两份视图合起来：侧栏给层级和 Agent，架构给模型和 Worker */
export function graphOf(view: OrgView, sidebar: SidebarView): Graph {
  const rows = new Map([...sidebar.top, ...sidebar.orgs.flatMap((g) => g.roles)].map((r) => [r.id, r]));
  const nodes: GNode[] = [{ id: 'boss', name: '老板（你）', kind: 'boss', status: 'idle', harness: '', model: '', group: -1 }];
  const links: [string, string, LinkKind][] = [];
  const role = (id: string, name: string, status: AgentStatus, group: number, parent: string | undefined, kind: Kind = 'role') => {
    const helper = rows.get(id)?.defaultHelperRoleId;
    const avatar = rows.get(id)?.avatar;
    nodes.push({ id, name, kind, status, harness: rows.get(id)?.harness ?? 'claude', ...(avatar ? { avatar } : {}), model: view.models[id] ?? '', group, ...(parent ? { parent } : {}), ...(helper ? { helper } : {}) });
    if (parent) links.push([parent, id, kind === 'worker' ? 'worker' : 'lead']);
  };
  for (const r of view.top) role(r.id, r.name, r.status, -1, 'boss');
  const head = view.top[0]?.id ?? 'boss';
  const groups: GGroup[] = view.orgs.map((b, gi) => {
    // 组里按上下级排：每个岗位的上级是它前面最近的、深一层少一的那个；组里没有上级的挂到 CEO
    const chain: string[] = [];
    for (const r of b.roles) {
      const depth = rows.get(r.id)?.depth ?? 0;
      chain.length = depth;
      role(r.id, r.name, r.status, gi, depth > 0 ? (chain[depth - 1] ?? head) : head);
      chain[depth] = r.id;
    }
    return { id: `g:${b.id}`, orgId: b.id, name: b.name ?? '未命名组织', people: b.roles.map((r) => r.id) };
  });
  // Worker 挂在派它的岗位下。数据层给的是上级的名字，几个组织都有 Leader、PM 会重名：
  // 同名的里面挑侧栏上还有 Worker 名额没分完的那个（侧栏每行带它派出的 Worker 数）
  const left = new Map(nodes.filter((n) => n.kind === 'role').map((n) => [n.id, rows.get(n.id)?.workers ?? 0]));
  for (const w of view.workers) {
    const named = nodes.filter((n) => n.kind === 'role' && n.name === w.parent);
    const parent = named.find((n) => (left.get(n.id) ?? 0) > 0) ?? named[0];
    if (parent) left.set(parent.id, (left.get(parent.id) ?? 0) - 1);
    const group = parent?.group ?? -1;
    role(w.id, w.name, w.status, group, parent?.id ?? head, 'worker');
    if (group >= 0) groups[group]?.people.push(w.id);
  }
  return { nodes, groups, links };
}

/** 一块业务框里的座位：一层一行，一行最多三张 */
function frameOf(g: Graph, gi: number): { w: number; h: number; seats: [string, number, number][] } {
  const people = g.groups[gi]?.people ?? [];
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const depth = (id: string): number => {
    let d = 0;
    for (let p = byId.get(id)?.parent; p && byId.get(p)?.group === gi; p = byId.get(p)?.parent) d++;
    return d;
  };
  // 一层一行；临时 Worker 排在它上级的下一层（同层岗位的后面），连线短、不穿过别的卡
  const levels: string[][] = [];
  for (const id of people) if (byId.get(id)?.kind !== 'worker') (levels[depth(id)] ??= []).push(id);
  for (const id of people) if (byId.get(id)?.kind === 'worker') (levels[depth(id)] ??= []).push(id);
  const lines: string[][] = [];
  for (const level of levels.filter(Boolean)) for (let i = 0; i < level.length; i += COLS) lines.push(level.slice(i, i + COLS));
  const cols = Math.max(1, ...lines.map((l) => l.length));
  const inner = cols * CARD.w + (cols - 1) * GAP;
  const w = Math.max(232, inner + PAD * 2);
  const seats: [string, number, number][] = [];
  lines.forEach((line, r) => {
    const span = line.length * CARD.w + (line.length - 1) * GAP;
    line.forEach((id, i) => seats.push([id, (w - span) / 2 + i * (CARD.w + GAP), HEAD + r * (CARD.h + ROW)]));
  });
  const h = HEAD + Math.max(1, lines.length) * (CARD.h + ROW) - ROW + PAD;
  return { w, h, seats };
}

/** 整张图的位置（世界坐标，老板在 x = 0 的正上方）；prev 是上一次的框位置，结构没变时框不动 */
export function layout(g: Graph): Layout {
  const slots = new Map<string, Rect>();
  const card = (id: string, x: number, y: number) => slots.set(id, { x, y, w: CARD.w, h: CARD.h });
  card('boss', -CARD.w / 2, 0);
  // 公司层：直属岗位一行，它们派的 Worker 接在同一行右边
  const tier = g.nodes.filter((n) => n.group === -1 && n.kind !== 'boss');
  const span = tier.length * CARD.w + Math.max(0, tier.length - 1) * GAP * 2;
  tier.forEach((n, i) => card(n.id, -span / 2 + i * (CARD.w + GAP * 2), CARD.h + TIER));
  // 业务框：排成几行，每行居中
  const boxes = g.groups.map((_, gi) => frameOf(g, gi));
  const frames: Rect[] = [];
  let y = (tier.length ? (CARD.h + TIER) * 2 : CARD.h + TIER) + 12;
  for (let i = 0; i < boxes.length; ) {
    let width = 0;
    let j = i;
    while (j < boxes.length && (j === i || width + FRAME_GAP + (boxes[j]?.w ?? 0) <= WRAP)) width += (j > i ? FRAME_GAP : 0) + (boxes[j++]?.w ?? 0);
    let x = -width / 2;
    let tall = 0;
    for (let k = i; k < j; k++) {
      const b = boxes[k];
      if (!b) continue;
      frames[k] = { x, y, w: b.w, h: b.h };
      for (const [id, sx, sy] of b.seats) card(id, x + sx, y + sy);
      x += b.w + FRAME_GAP;
      tall = Math.max(tall, b.h);
    }
    y += tall + FRAME_GAP;
    i = j;
  }
  return { slots, frames };
}
