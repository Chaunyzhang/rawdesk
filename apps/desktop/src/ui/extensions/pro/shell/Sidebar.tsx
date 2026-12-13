import { AnimatePresence, motion } from 'motion/react';
import { useRef, useState, type ReactNode } from 'react';
import { Bot, Globe, ChartColumn, ChevronLeft, ChevronRight, Ellipsis, Inbox, Layers, Network, PanelLeftClose, Plus, Search, Settings } from 'lucide-react';
import { DEFAULT_NODE_KIND_LABEL, useActions, type AgentStatus, type OrgGroup, type RoleRow, type SidebarView, type WorkerRow } from '../../../features/desk/index.js';
import { useAppearance } from '../../../shared/appearance/index.js';
import { useAgentIcons } from '../../../shared/api/index.js';
import { IconButton } from '../ui/controls.js';
import { AddOrgAsk, AddRoleAsk, menuTargetOf, useBusinessMenu } from './BusinessMenu.js';
import { anchorOf, Menu, type Anchor } from '../ui/Menu.js';
import { useRoleMenu } from './RoleMenu.js';
import { Count, Heading, Row, StatusMark } from '../ui/parts.js';
import { sheet } from '../ui/springs.js';
import { CoreMark } from '../views/org/CoreMark.js';
import { coreRole } from '../views/org/globe.js';
import { statusLabel } from '../views/org/status.js';
import { useSidebarGlass } from './SidebarGlass.js';
import styles from './Sidebar.module.css';


const pages = [
  { key: 'inbox', icon: Inbox, label: '找老板的事' },
  { key: 'org', icon: Network, label: '架构' },
  { key: 'stats', icon: ChartColumn, label: '统计' },
] as const;

type Pick = { id: string; name: string }[];

/** 侧栏右边只有两种标记、不写字：等你（琥珀色，外圈呼吸）、在干活（一圈光在转）；其余状态在对话里 */
function Mark({ status }: { status: AgentStatus | undefined }) {
  if (status === 'waiting' || status === 'running') return <StatusMark status={status} label={statusLabel[status]} />;
  return null;
}

/** 行首图标：这家 Agent 的标志（公司级岗位也一样，和基础版一致）；还没选 Agent 的是通用的机器人图标 */
function Lead({ harness, avatar }: { harness: string | undefined; avatar?: string | undefined }) {
  const icons = useAgentIcons();
  const src = avatar ?? (harness ? icons[harness as keyof typeof icons] : undefined);
  return src ? <img className={styles['logo']} src={src} alt="" /> : <Bot size={16} strokeWidth={1.75} />;
}

/** 一个岗位：不缩进；悬停露出“⋯”、右键出同一个岗位菜单（和架构页卡片同一份） */
function Role({ row, current, templates }: { row: RoleRow; current: string; templates: Pick }) {
  const act = useActions();
  const menu = useRoleMenu({ id: row.id, name: row.name, paused: row.status === 'paused', defaultHelperRoleId: row.defaultHelperRoleId }, templates);
  return (
    <>
      <Row
        group="sidebar"
        current={row.id === current}
        onClick={() => act?.open(row.id)}
        lead={<Lead harness={row.harness} avatar={row.avatar} />}
        meta={<Mark status={row.status} />}
        title={row.name}
        action={<IconButton icon={Ellipsis} label={`${row.name}的菜单`} aria-haspopup="menu" aria-expanded={menu.active} onClick={menu.open} />}
        active={menu.active}
        onContextMenu={menu.context}
      >
        {row.name}
      </Row>
      {menu.layer}
    </>
  );
}

/**
 * R.A.W（住在星球正中的那个岗位）的入口在侧栏顶上、品牌行下面（老板 2026-12-07：“这个内核能不能做成入口，在左边栏也有这么个内核给 raw 用”
 * “我想让他是一个在顶部的动态核心作为入口”“居中的圆框类似头像，名字放下面。动态”）：
 * 居中一个圆框，像头像，里面是一颗一直在转的内核（星球正中那颗的缩小版，WebGL 画）；名字在圆框下面。
 * 状态不写字（老板 2026-12-07：“这个 row 的状态完全就可以不写汉字”“通过一个动画的形式去表现它”），全看内核怎么动、什么颜色（见 CoreMark）。
 * 点了进他的对话，选中时圆框深一档；“⋯”（指到时在右上角）和右键菜单和别的岗位一样。
 */
function Raw({ row, current, templates }: { row: RoleRow; current: boolean; templates: Pick }) {
  const act = useActions();
  const menu = useRoleMenu({ id: row.id, name: row.name, paused: row.status === 'paused', defaultHelperRoleId: row.defaultHelperRoleId }, templates);
  const [hot, setHot] = useState(false);
  return (
    <div className={styles['raw']} data-active={menu.active || undefined}>
      <button
        type="button"
        className={styles['rawButton']}
        aria-current={current ? 'page' : undefined}
        title={row.name}
        aria-label={`${row.name}，${statusLabel[row.status]}`}
        onClick={() => act?.open(row.id)}
        onPointerEnter={() => setHot(true)}
        onPointerLeave={() => setHot(false)}
        onContextMenu={menu.context}
      >
        <span className={styles['rawFrame']} data-status={row.status}>
          <CoreMark status={row.status} hot={hot || menu.active} current={current} live className={styles['core']} />
        </span>
        <b className={styles['rawName']}>{row.name}</b>
      </button>
      <span className={styles['rawAction']}>
        <IconButton icon={Ellipsis} label={`${row.name}的菜单`} aria-haspopup="menu" aria-expanded={menu.active} onClick={menu.open} />
      </span>
      {menu.layer}
    </div>
  );
}

/**
 * 一个临时 Worker：点了进它的对话；悬停露出“⋯”、右键出菜单（和岗位同一份，Worker 那几项：设置、暂停、重置会话、收回）。
 * 干完活的 Worker 老板自己收回（老板 2026-12-08：“临时 Worker 没有删除或归档”——原来这一行没有菜单，收不掉）
 */
function Worker({ row, current, templates }: { row: WorkerRow; current: string; templates: Pick }) {
  const act = useActions();
  const menu = useRoleMenu({ id: row.id, name: row.name, paused: row.status === 'paused', worker: true, defaultHelperRoleId: row.defaultHelperRoleId }, templates);
  return (
    <>
      <Row
        group="sidebar"
        current={row.id === current}
        onClick={() => act?.open(row.id)}
        lead={<Lead harness={row.harness} avatar={row.avatar} />}
        meta={<Mark status={row.status} />}
        title={`${row.name} · ${row.parent}派出`}
        className={styles['worker']}
        action={<IconButton icon={Ellipsis} label={`${row.name}的菜单`} aria-haspopup="menu" aria-expanded={menu.active} onClick={menu.open} />}
        active={menu.active}
        onContextMenu={menu.context}
      >
        {row.name}
      </Row>
      {menu.layer}
    </>
  );
}

/** “临时 Worker”一块：没有就不画 */
function Workers({ rows, current, templates }: { rows: readonly WorkerRow[]; current: string; templates: Pick }) {
  if (!rows.length) return null;
  return (
    <section className={styles['block']} aria-label="临时 Worker">
      <Heading>临时 Worker</Heading>
      {rows.map((w) => (
        <Worker key={w.id} row={w} current={current} templates={templates} />
      ))}
    </section>
  );
}

/**
 * 一个组织（或没归组织的独立节点）的那一行。首页上：右边是组里最急的标记 + ›，点了进它的二级页、主区开它的业务页；右键出组织菜单（悬停不出“⋯”，免得盖住 ›）。
 * 进了组织，这一行顶到组织区最上面、入口正下方，下面展开这个组织里的人（老板 2026-12-08，见 Org）；
 * 这时名字加粗，右边的 › 换成一直露着的 ‹ 返回（带这个组织以外待处理的个数），点这一行本身回到它的业务页。
 * 选中：主区开着它的业务页；首页上正和它里面的人对话时也算
 */
function OrgEntry({ group, org, chat, node, inside }: { group: OrgGroup; org: SidebarView; chat: boolean; node: string | undefined; inside: boolean }) {
  const act = useActions();
  const target = menuTargetOf(group);
  const menu = useBusinessMenu(target, org);
  return (
    <>
      <Row
        group="sidebar"
        current={node === group.id || (!inside && chat && group.here)}
        onClick={() => act?.enter(group.id)}
        lead={<Layers size={16} strokeWidth={1.75} />}
        meta={
          inside ? undefined : (
            <span className={styles['enter']}>
              <Mark status={group.mark} />
              <ChevronRight size={14} strokeWidth={2} aria-hidden />
            </span>
          )
        }
        title={target.name}
        className={inside ? styles['open'] : undefined}
        action={
          inside ? (
            <button type="button" className={styles['back']} aria-label="返回首页" title="返回" onClick={() => act?.enter(undefined)}>
              <ChevronLeft size={16} strokeWidth={2} aria-hidden />
              {org.away > 0 && <Count n={org.away} strong />}
            </button>
          ) : undefined
        }
        pin={inside}
        onContextMenu={menu.context}
      >
        {target.name}
      </Row>
      {menu.layer}
    </>
  );
}

/**
 * 组织里的人按什么分段（侧栏画的和 sidebarOrder 用同一份）：不归具体节点的岗位一段（不加标题）；
 * 有几个节点的组织，每个节点一段、段头是节点名；只有一个节点（或独立节点）的不分段
 */
function sectionsOf(group: OrgGroup): { id: string; title?: string; roles: readonly RoleRow[] }[] {
  if (group.kind === 'node' || group.nodes.length <= 1) return [{ id: group.id, roles: group.roles }];
  return [
    { id: group.id, roles: group.orgRoles },
    ...group.nodes.map((n) => ({ id: n.id, title: n.name ?? `未命名${n.kindLabel || DEFAULT_NODE_KIND_LABEL}`, roles: n.roles })),
  ].filter((x) => x.roles.length > 0);
}

/** 组织里的人：岗位（按节点分段，负责人在前，不缩进）和这个组织的临时 Worker */
function Members({ group, current, templates }: { group: OrgGroup; current: string; templates: Pick }) {
  return (
    <>
      {sectionsOf(group).map((sec) => (
        <section key={sec.id} className={styles['block']} aria-label={sec.title ?? '岗位'}>
          {sec.title && <Heading>{sec.title}</Heading>}
          {sec.roles.map((row) => (
            <Role key={row.id} row={row} current={current} templates={templates} />
          ))}
        </section>
      ))}
      <Workers rows={group.workers} current={current} templates={templates} />
    </>
  );
}

/** 组织区里能收起、展开的一段：高度和下面的空一起变，下面的行跟着平滑地挪；减少动效时只淡入淡出 */
function Fold({ space, children }: { space: number; children: ReactNode }) {
  const { reduced } = useAppearance();
  const shut = reduced ? { opacity: 0, marginBottom: space } : { opacity: 0, height: 0, marginBottom: 0 };
  return (
    <motion.div className={styles['fold']} initial={shut} animate={{ opacity: 1, height: 'auto', marginBottom: space }} exit={shut} transition={sheet}>
      {children}
    </motion.div>
  );
}

/**
 * 组织区两层（老板 2026-12-06、12-08）。首页：世界直属的岗位（R.A.W 在入口里，这里不再列）→ 世界直属的临时 Worker → 组织（一个一行）。
 * 点一个组织，进它的二级页：这个组织行顶到最上面（入口正下方），下面展开它的岗位和临时 Worker；世界直属的人和别的组织都收起来，不留在二级页里
 * （老板 2026-12-08：“点进去它处于最上面……然后在下面再展开业务相关的这些 Agent，要不然……业务上面的其他业务或者 Agent 会被保留在这个二级页面里头，这个不对”）。
 * 动起来是一列：上面的收起、组织行顺着往上滑、下面的展开；返回时反过来
 */
function Org({ shape, current, templates, chat }: { shape: SidebarView; current: string; templates: Pick; chat: boolean }) {
  const raw = coreRole(shape.top);
  const top = shape.top.filter((r) => r !== raw);
  const level = shape.orgs.find((g) => g.id === shape.level);
  return (
    <div className={styles['page']} role="group" aria-label={level ? menuTargetOf(level).name : '世界'}>
      <AnimatePresence initial={false}>
        {!level && top.length > 0 && (
          <Fold key="top" space={12}>
            <section className={styles['block']} aria-label="岗位">
              {top.map((row) => (
                <Role key={row.id} row={row} current={current} templates={templates} />
              ))}
            </section>
          </Fold>
        )}
        {!level && shape.workers.length > 0 && (
          <Fold key="workers" space={12}>
            <Workers rows={shape.workers} current={current} templates={templates} />
          </Fold>
        )}
        {shape.orgs.map(
          (g) =>
            (!level || g === level) && (
              <Fold key={g.id} space={g === level ? 4 : 0}>
                <OrgEntry group={g} org={shape} chat={chat} node={shape.node} inside={g === level} />
              </Fold>
            ),
        )}
        {level && (
          <Fold key={`in-${level.id}`} space={0}>
            <div className={styles['inside']}>
              <Members group={level} current={current} templates={templates} />
            </div>
          </Fold>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * 侧栏从上到下排着哪些页（换页时新的一页从哪边进来按它定，老板 2026-12-08：往下切从下面上来、往上切从上面下来，见 root/ProApp.tsx 的 turnMotion）。
 * 一行一项，和上面画的顺序一样：R.A.W → 入口 → 组织区（首页：直属岗位 → 直属 Worker → 组织；组织里：组织行 → 它的岗位 → 它的 Worker）。
 * 一项里是落在这一行上的页：首页上组织收着，它里面的人的对话也算在组织那一行
 */
export function sidebarOrder(shape: SidebarView): string[][] {
  const raw = coreRole(shape.top);
  const level = shape.orgs.find((g) => g.id === shape.level);
  const chat = (r: { id: string }) => `chat:${r.id}`;
  const head = [...(raw ? [[chat(raw)]] : []), ...pages.map((p) => [p.key])];
  if (level) return [...head, [`business:${level.id}`], ...sectionsOf(level).flatMap((sec) => sec.roles.map((r) => [chat(r)])), ...level.workers.map((w) => [chat(w)])];
  return [
    ...head,
    ...shape.top.filter((r) => r !== raw).map((r) => [chat(r)]),
    ...shape.workers.map((w) => [chat(w)]),
    ...shape.orgs.map((g) => [`business:${g.id}`, ...g.roles.map(chat), ...g.workers.map(chat)]),
  ];
}

/** 侧栏顶上的“＋”：新建组织… / 新建岗位…（和 CSS 版同一个位置、同一组动作）；在组织里按模板加层、加岗位走组织的菜单 */
function Adder({ org }: { org: SidebarView }) {
  const [at, setAt] = useState<Anchor>();
  const [dialog, setDialog] = useState<'org' | 'role'>();
  return (
    <>
      <IconButton icon={Plus} label="新建" aria-haspopup="menu" aria-expanded={!!at} onClick={(e) => setAt(at ? undefined : anchorOf(e.currentTarget))} />
      <Menu
        label="新建"
        anchor={at}
        onClose={() => setAt(undefined)}
        entries={[
          { label: '新建组织…', onSelect: () => setDialog('org') },
          { label: '新建岗位…', onSelect: () => setDialog('role') },
        ]}
      />
      <AddOrgAsk open={dialog === 'org'} templates={org.templates} loaded={org.templatesLoaded} error={org.templatesError} onClose={() => setDialog(undefined)} />
      <AddRoleAsk open={dialog === 'role'} org={org} {...(org.level ? { orgId: org.level } : {})} onClose={() => setDialog(undefined)} />
    </>
  );
}

/**
 * 浮在页面上的玻璃侧栏：品牌 → R.A.W（居中的圆框，里面是动态的内核）→ 入口（找老板的事 / 架构 / 统计）→ 组织 → 设置。
 * 组织区两层（老板 2026-12-06、12-08）：首页列世界直属的岗位、临时 Worker 和各个组织；点组织，这个组织行顶到入口正下方，下面展开它的岗位和临时 Worker，别的都收起（见 Org）。
 * 和 CSS 版显示同样的信息（同一个 sidebarView），长相是 Pro 自己的。
 */
export function Sidebar({ shape, page }: { shape: SidebarView; page: string }) {
  const act = useActions();
  const at = page === 'chat' ? shape.current : '';
  const templates = [...shape.top, ...shape.orgs.flatMap((g) => g.roles)].map((r) => ({ id: r.id, name: r.name }));
  const raw = coreRole(shape.top);
  const panel = useRef<HTMLElement>(null);
  const glass = useSidebarGlass(panel);
  return (
    <aside ref={panel} className={styles['panel']} style={glass.style} aria-label="侧栏">
      {glass.filter}
      {/* 红绿灯那一行（老板 2026-12-11：没有单独的系统标题栏）：灯嵌在玻璃左上角，收起按钮紧挨在右边；空白处拖动窗口 */}
      <div className={styles['lights']} data-drag="">
        <IconButton icon={PanelLeftClose} label="收起侧栏" onClick={() => act?.sidebar(false)} />
      </div>
      <div className={styles['head']}>
        <span className={styles['brand']}>RawDesk</span>
        <span className={styles['tools']}>
          <Adder org={shape} />
          <IconButton icon={Search} label="搜索（⌘K）" onClick={() => act?.jump(true)} />
        </span>
      </div>
      {raw && <Raw row={raw} current={!!at && raw.id === at} templates={templates} />}
      <nav className={styles['nav']} aria-label="入口">
        {pages.map(({ key, icon: I, label }) => (
          <Row
            key={key}
            group="sidebar"
            current={page === key}
            onClick={() => act?.go(key)}
            lead={<I size={16} strokeWidth={1.75} />}
            meta={key === 'inbox' && shape.inbox > 0 ? <Count n={shape.inbox} strong /> : undefined}
          >
            {label}
          </Row>
        ))}
      </nav>
      <div className={styles['org']}>
        <Org shape={shape} current={at} templates={templates} chat={page === 'chat'} />
      </div>
      <div className={styles['foot']}>
        {/* 两层设置分开（老板 2026-12-06）：世界是主体，有自己的设置；“设置”只管 RawDesk 本机（⌘,） */}
        <Row lead={<Globe size={16} strokeWidth={1.75} />} onClick={() => act?.company('basics')}>
          世界设置
        </Row>
        <Row lead={<Settings size={16} strokeWidth={1.75} />} onClick={() => act?.settings('appearance')}>
          设置
        </Row>
      </div>
    </aside>
  );
}
