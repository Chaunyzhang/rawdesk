import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Bot, Ellipsis, MessageSquare, Settings2, UserRound, X } from 'lucide-react';
import { harnessName, useActions, type AgentStatus, type OrgView, type SidebarView } from '../../../../features/desk/index.js';
import { useAgentIcons } from '../../../../shared/api/index.js';
import { Shell } from '../../shell/Shell.js';
import { useRoleMenu } from '../../shell/RoleMenu.js';
import { menuTargetOf, useBusinessMenu, type OrgPick } from '../../shell/BusinessMenu.js';
import { dive, type DivePoint } from '../../shell/dive.js';
import { Button, IconButton, Segmented } from '../../ui/controls.js';
import { Planet, type Entry } from './Planet.js';
import { proRoot } from '../../theme/tokens.js';
import { StatusMark } from '../../ui/parts.js';
import { graphOf, type GNode, type Graph } from './graph.js';
import { OrgScene } from './scene.js';
import { OrgSim } from './sim.js';
import { statusLabel } from './status.js';
import styles from './Org.module.css';

const label = statusLabel;
const legend: AgentStatus[] = ['running', 'blocked', 'waiting', 'attention', 'paused', 'idle'];

function Face({ node, size = 16 }: { node: GNode; size?: number }) {
  const icons = useAgentIcons();
  if (node.kind === 'boss') return <UserRound size={size - 1} strokeWidth={1.8} />;
  const src = icons[node.harness as keyof typeof icons];
  return src ? <img className={styles['logo']} src={src} alt="" width={size} height={size} /> : <Bot size={size - 1} strokeWidth={1.8} />;
}

/** 卡片上的字：头像位 · 名字 · 状态图形的位置（图形由 WebGL 画）。右键出岗位菜单 */
const Card = memo(function Card({ node, reg, templates }: { node: GNode; reg: (el: HTMLElement | null) => void; templates: { id: string; name: string }[] }) {
  const menu = useRoleMenu({ id: node.id, name: node.name, paused: node.status === 'paused', ...(node.kind === 'worker' ? { worker: true } : {}), defaultHelperRoleId: node.helper }, templates);
  // 悬停提示不写状态（状态看卡片右端的图形）；读屏念上
  const tip = node.kind === 'boss' ? '你' : node.model;
  const said = node.kind === 'boss' ? '你' : [label[node.status], node.model].filter(Boolean).join('，');
  return (
    <div
      ref={reg}
      data-id={node.id}
      data-kind={node.kind}
      data-status={node.status}
      className={styles['card']}
      title={tip ? `${node.name} · ${tip}` : node.name}
      aria-label={`${node.name}，${said}`}
      onContextMenu={node.kind === 'boss' ? undefined : menu.context}
    >
      <span className={styles['face']}>
        <Face node={node} />
      </span>
      <span className={styles['name']}>{node.name}</span>
      {node.kind !== 'boss' && <span className={styles['status']} aria-hidden />}
      {node.kind !== 'boss' && menu.layer}
    </div>
  );
});

/** 组织框标题行：名字 · 人数 · 在干活的（转圈的图形 + 个数，不写字）；指针进到这个组织时露出“⋯”，右键框头出同一个组织菜单（和侧栏组织行同一份） */
function FrameHead({ id, group, name, people, running, org }: { id: string; group: OrgView['orgs'][number]; name: string; people: number; running: number; org: OrgPick }) {
  const menu = useBusinessMenu(menuTargetOf(group), org);
  return (
    <div className={styles['frameHead']} data-group={id} data-active={menu.active || undefined} onContextMenu={menu.context}>
      <h2>{name}</h2>
      <span className={styles['frameAside']}>
        {people} 个岗位
        {running > 0 && (
          <span className={styles['tally']} role="img" aria-label={`${running} 个${label.running}`}>
            <StatusMark status="running" />
            {running}
          </span>
        )}
      </span>
      <span className={styles['frameCtl']}>
        <IconButton icon={Ellipsis} label={`${name}的菜单`} onClick={menu.open} />
      </span>
      {menu.layer}
    </div>
  );
}

/**
 * 画布 = 一张 WebGL 场景（scene.ts）+ 上面两层透明的 DOM（业务框的标题、卡片上的字）。
 * 位置 / 大小 / 透明度由 sim.ts 每帧直接写，React 只在数据变了时重渲染字。
 */
function OrgCanvas({ sim, graph, org, sel, onSelect, onOpen, inset, top, templates }: { sim: OrgSim; graph: Graph; org: OrgView; sel: string | null; onSelect: (id: string | null) => void; onOpen: (id: string) => void; inset: number; top: number; templates: { id: string; name: string }[] }) {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [world, setWorld] = useState<HTMLDivElement | null>(null);
  const [frames, setFrames] = useState<HTMLDivElement | null>(null);
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  useEffect(() => sim.bind(onSelect, onOpen), [sim, onSelect, onOpen]);
  useEffect(() => sim.setGraph(graph), [sim, graph]);
  useEffect(() => sim.setInset(inset, top), [sim, inset, top]);
  useEffect(() => {
    if (!stage || !world || !frames) return;
    sim.mount(stage, world, frames);
    return () => sim.unmount();
  }, [sim, stage, world, frames]);
  useEffect(() => {
    if (!stage || !canvas) return;
    const scene = new OrgScene(sim, canvas, stage);
    return () => scene.destroy();
  }, [sim, stage, canvas]);
  useEffect(() => sim.select(sel), [sim, sel]);
  const status = new Map(graph.nodes.map((n) => [n.id, n.status]));
  return (
    <div ref={setStage} className={styles['stage']} data-ui-frame="org-canvas">
      <canvas ref={setCanvas} className={styles['scene']} aria-hidden />
      <div ref={setFrames} className={styles['world']}>
        {graph.groups.map((g) => {
          const group = org.orgs.find((o) => o.id === g.orgId);
          return (
            <div key={g.id} ref={sim.ref(g.id)} data-frame={g.id} className={styles['frame']} data-sel={sel === g.id || undefined}>
              {group && <FrameHead id={g.id} group={group} name={g.name} people={g.people.length} running={g.people.filter((p) => status.get(p) === 'running').length} org={org} />}
            </div>
          );
        })}
      </div>
      <div ref={setWorld} className={styles['world']}>
        {graph.nodes.map((n) => (
          <Card key={n.id} node={n} reg={sim.ref(n.id)} templates={templates} />
        ))}
      </div>
    </div>
  );
}

/** 右边停靠栏：选中的岗位是谁、在干什么，打开对话（从图上这张卡潜进去）/ 岗位设置 / 菜单 */
function RoleDetail({ node, graph, templates, onClose, onChat }: { node: GNode; graph: Graph; templates: { id: string; name: string }[]; onClose: () => void; onChat: () => void }) {
  const act = useActions();
  const menu = useRoleMenu({ id: node.id, name: node.name, paused: node.status === 'paused', ...(node.kind === 'worker' ? { worker: true } : {}), defaultHelperRoleId: node.helper }, templates);
  const parent = graph.nodes.find((n) => n.id === node.parent);
  const where = node.group >= 0 ? graph.groups[node.group]?.name : '世界直属';
  const lines: [string, string | undefined][] = [
    ['所属', where],
    ['上级', parent?.kind === 'boss' ? '你' : parent?.name],
    ['Agent', harnessName(node.harness)],
    ['模型', node.model || undefined],
  ];
  return (
    <div className={styles['detail']}>
      <header className={styles['detailHead']}>
        <span className={styles['detailFace']}>
          <Face node={node} size={20} />
        </span>
        <div className={styles['detailTitle']}>
          <h2>{node.name}</h2>
          <span>
            <StatusMark status={node.status} label={label[node.status]} />
            {node.kind === 'worker' && '临时 Worker'}
          </span>
        </div>
        <IconButton icon={X} label="关闭详情" onClick={onClose} />
      </header>
      <dl className={styles['facts']}>
        {lines
          .filter(([, v]) => v)
          .map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
      </dl>
      <div className={styles['detailActions']}>
        <Button variant="primary" size="m" onClick={onChat}>
          <MessageSquare size={15} strokeWidth={1.8} />
          打开对话
        </Button>
        <Button
          variant="soft"
          size="m"
          onClick={() => {
            act?.open(node.id);
            act?.roleSettings(node.kind === 'worker' ? 'wakes' : 'basics');
          }}
        >
          <Settings2 size={15} strokeWidth={1.8} />
          岗位设置
        </Button>
        <IconButton icon={Ellipsis} label={`${node.name}的菜单`} size="m" onClick={menu.open} />
      </div>
      {menu.layer}
    </div>
  );
}

/** 侧栏让开的宽度（和外壳的 --p-inset 一样算：侧栏宽 + 两道边距；收起时 56）、页头高，读 Pro 的变量 */
const px = (name: string) => Number.parseFloat(getComputedStyle(proRoot()).getPropertyValue(name)) || 0;
const insetOf = (folded: boolean) => (folded ? 56 : px('--p-sb-width') + px('--p-sb-gap') * 2);
const headOf = () => px('--p-head');

/**
 * 架构：公司的活地图（照 UI 实验的架构图）。画布铺满整页，侧栏和页头浮在它上面，透过侧栏也看得见它。新业务、新岗位在侧栏的 ＋ 里，页头只放状态图例。
 * 老板 → 公司直属岗位 → 各业务一块玻璃框（按上下级排）→ 临时 Worker。连线上一拍一拍走着光：派活中往下，在等你往上。
 * 点一张卡选中它（右边出详情），双击潜进它的对话，右键出岗位菜单；拖卡、拖业务框，按住左键拖空地平移，滚轮缩放；缩到底再往外缩回到星球。
 */
export function OrgPage({ sidebar, view }: { sidebar: SidebarView; view: OrgView }) {
  const [sel, setSel] = useState<string | null>(null);
  const [mode, setMode] = useState<'planet' | 'org'>('planet');
  const [sim] = useState(() => new OrgSim());
  // 星球摊平了没有：摊平了才淡掉星球这一层、叫醒架构
  const [flat, setFlat] = useState(false);
  const cover = mode === 'planet' || !flat;
  const inset = insetOf(!!sidebar.collapsed);
  // 点大陆进来要选中的负责人：摊平以后再选（右边详情和镜头这时才动）
  const pending = useRef<string | null>(null);
  useEffect(() => sim.sleep(cover), [sim, cover]);
  useEffect(() => sim.bindOut(() => setMode('planet')), [sim]);
  const onFlat = useCallback((done: boolean) => {
    setFlat(done);
    if (done && pending.current) setSel(pending.current);
    pending.current = null;
  }, []);
  // 从星球进架构：架构先适应画布（上次可能缩到底才出来），星球按适应后的镜头摊平
  const toOrg = useCallback(() => {
    sim.refit();
    setMode('org');
  }, [sim]);
  const grid = useCallback(() => ({ x: sim.cam.x.to, y: sim.cam.y.to, z: sim.cam.z.to }), [sim]);
  // 点球心的内核（CEO）进他的对话；双击架构图上的卡、详情里的“打开对话”进那个岗位的对话。都是潜进去：镜头往那一点推，对话从那一点长出来（见 shell/dive.ts）
  const act = useActions();
  const openRole = useCallback(
    (id: string, at: DivePoint | null) => {
      if (at) dive.into(id, at);
      act?.open(id);
    },
    [act],
  );
  const openCard = useCallback((id: string) => openRole(id, sim.dive(id)), [openRole, sim]);
  // 从星球点进来：点中一块组织，镜头对准它的框（中心摆在球心那里，大陆摊平正好落上去），选中点中的那个岗位、没点中就选负责人；
  // 点在空处、滚轮放大到底，装下整张架构
  const enter = useCallback(
    (to: Entry | null) => {
      const land = to?.land;
      pending.current = to?.role ?? (land ? (view.orgs.find((g) => g.id === land)?.roles[0]?.id ?? null) : null);
      setSel(null);
      if (to && land !== undefined) {
        sim.focus(land === null ? null : `g:${land}`, to.at);
        setMode('org');
      } else toOrg();
    },
    [view.orgs, sim, toOrg],
  );
  const graph = graphOf(view, sidebar);
  // 派临时 Worker 时可参照的岗位：世界直属 + 各组织的岗位
  const templates = [...view.top, ...view.orgs.flatMap((g) => g.roles)].map((r) => ({ id: r.id, name: r.name }));
  const [stable, setStable] = useState(graph);
  // 数据层每次给新对象：内容真变了才换图（不然每次渲染都重设一遍）
  if (JSON.stringify(stable) !== JSON.stringify(graph)) setStable(graph);
  const people = stable.nodes.filter((n) => n.kind !== 'boss');
  const counts = new Map<AgentStatus, number>();
  for (const n of people) counts.set(n.status, (counts.get(n.status) ?? 0) + 1);
  const picked = stable.nodes.find((n) => n.id === sel && n.kind !== 'boss');
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('[role="dialog"],[role="menu"]') && setSel(null);
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);
  return (
    <Shell
      sidebar={sidebar}
      page="org"
      title="架构"
      dock={!cover && picked && <RoleDetail key={picked.id} node={picked} graph={stable} templates={templates} onClose={() => setSel(null)} onChat={() => openCard(picked.id)} />}
      actions={
        <>
          <Segmented pills label="视图" value={mode} options={[['planet', '星球'], ['org', '架构']]} onChange={(m) => (m === 'org' ? toOrg() : setMode(m))} />
          <div className={styles['legend']} aria-label="岗位状态">
            {legend
              .filter((s) => counts.get(s))
              .map((s) => (
                <span key={s} role="img" aria-label={`${label[s]} ${counts.get(s)}`}>
                  <StatusMark status={s} />
                  <b>{counts.get(s)}</b>
                </span>
              ))}
          </div>
        </>
      }
    >
      {/* 画布铺满整页（老板 2026-12-06：架构是全页面的）：从侧栏底下、页头底下铺过去，侧栏和页头浮在上面；适应画布时让开它们 */}
      {/* 星球和架构是同一张点阵的 3D 和平铺（老板 2026-12-06）：架构一直挂在底下；星球盖在上面，切到架构时摊平成底板的点，再淡掉露出架构 */}
      <div className={styles['board']}>
        <div className={styles['layer']} aria-hidden={cover || undefined} inert={cover || undefined}>
          <OrgCanvas sim={sim} graph={stable} org={view} sel={sel} onSelect={setSel} onOpen={openCard} inset={inset} top={headOf()} templates={templates} />
        </div>
        <div className={styles['planetLayer']} data-off={!cover || undefined}>
          <Planet view={view} flat={mode === 'org'} grid={grid} inset={inset} top={headOf()} onEnter={enter} onOpen={openRole} onFlat={onFlat} />
        </div>
      </div>
    </Shell>
  );
}
