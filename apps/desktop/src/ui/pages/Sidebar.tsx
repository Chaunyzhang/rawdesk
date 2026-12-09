import { BriefcaseBusiness, Globe, ChartColumn, ChevronLeft, ChevronRight, Inbox, Network, PanelLeftClose, Plus, Search, Settings, UserPlus } from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { Material } from '../shared/material/index.js';
import { useActions, type BusinessGroup, type RoleRow, type SidebarMark, type SidebarView, type WorkerRow } from '../features/desk/index.js';
import { useAgentIcons } from '../shared/api/index.js';
import { useRoleMenu } from './RoleMenu.js';
import { AddBusinessDialog, AddRoleDialog, useBusinessMenu, type OrgPick } from './BusinessMenu.js';
import { AgentLogo, anchorOf, Button, Count, Icon, IconButton, ListRow, Menu, Rule, SectionLabel, StatusDot, Surface, Text, type MenuAnchor } from '../shared/ui/index.js';
import styles from './Sidebar.module.css';

/** 侧栏右边一列只有两种图形标记、不写字（老板 2026-12-04 定）：等你、在干活；待核对、暂停、在等、空闲都不标，完整状态在对话页头 */
const marked = (status: string): status is SidebarMark => status === 'waiting' || status === 'running';

function Mark({ status }: { status: string }) {
  return marked(status) ? <StatusDot status={status} /> : null;
}

type Templates = { id: string; name: string }[];

/** 一个岗位：行首是它用的那家 Agent 的图标，名字 + 右边的标记；不缩进（老板 2026-12-06）；悬停出“⋯”、右键出同一个菜单（Spec §3 侧栏 · 岗位菜单） */
function Role({ row, current, templates }: { row: RoleRow; current: string; templates: Templates }) {
  const act = useActions();
  const icons = useAgentIcons();
  const menu = useRoleMenu({ id: row.id, name: row.name, paused: row.status === 'paused' }, templates);
  return (
    <>
      <ListRow
        onClick={() => act?.open(row.id)}
        leading={row.harness ? <AgentLogo harness={row.harness} src={icons[row.harness as keyof typeof icons]} /> : <span aria-hidden="true" />}
        trailing={<Mark status={row.status} />}
        {...(row.id === current ? { selected: true } : {})}
        {...(act ? { action: menu.button, active: menu.active, onContextMenu: menu.context } : {})}
      >
        <Text truncate tone="primary">{row.name}</Text>
      </ListRow>
      {menu.layer}
    </>
  );
}

/** “临时 Worker”块（老板 2026-12-06）：这一层里没归档的临时 Worker，按派出先后；点了进它的对话。没有就不显示 */
function Workers({ rows, current }: { rows: WorkerRow[]; current: string }) {
  const act = useActions();
  const icons = useAgentIcons();
  if (!rows.length) return null;
  return (
    <section className={styles['group']} aria-label="临时 Worker">
      <SectionLabel>临时 Worker</SectionLabel>
      {rows.map((row) => (
        <ListRow
          key={row.id}
          onClick={() => act?.open(row.id)}
          leading={row.harness ? <AgentLogo harness={row.harness} src={icons[row.harness as keyof typeof icons]} /> : <span aria-hidden="true" />}
          trailing={<Mark status={row.status} />}
          {...(row.id === current ? { selected: true } : {})}
        >
          <Text truncate tone="primary">{row.name}</Text>
        </ListRow>
      ))}
    </section>
  );
}

/**
 * 首页上的一个业务：一行，点了进它的二级页（老板 2026-12-06）。右边 ›，有标记时 › 左边出业务里（含 Worker）最急的那种；
 * 当前对话的人在这个业务里时这一行算选中。右键出业务菜单（二级页顶上的“⋯”是同一份）。
 */
function Business({ group, chatting, org }: { group: BusinessGroup; chatting: boolean; org: OrgPick }) {
  const act = useActions();
  const name = group.name ?? '未命名业务';
  const menu = useBusinessMenu({ id: group.id, name }, org);
  return (
    <>
      <ListRow
        onClick={() => act?.enter(group.id)}
        leading={<Icon icon={BriefcaseBusiness} />}
        trailing={
          <span className={styles['end']}>
            {group.mark && <Mark status={group.mark} />}
            <Icon icon={ChevronRight} tone="secondary" />
          </span>
        }
        {...(chatting && group.here ? { selected: true } : {})}
        {...(act ? { onContextMenu: menu.context } : {})}
      >
        <Text truncate tone="primary">{name}</Text>
      </ListRow>
      {menu.layer}
    </>
  );
}

/** 顶上一行的“＋”：新业务… / 新岗位…，开架构页同样的两个小弹窗（不另加“业务”标题行：老板 2026-12-05 去掉了侧栏的分组名） */
function Adder({ org }: { org: OrgPick }) {
  const [at, setAt] = useState<MenuAnchor>();
  const [dialog, setDialog] = useState<'business' | 'role'>();
  const done = () => setDialog(undefined);
  return (
    <>
      <IconButton
        icon={Plus}
        label="新建"
        variant="option"
        size="sm"
        aria-haspopup="menu"
        aria-expanded={!!at}
        onClick={(e: MouseEvent<HTMLElement>) => setAt(at ? undefined : anchorOf(e.currentTarget))}
      />
      {at && (
        <Menu
          label="新建"
          anchor={at}
          onClose={() => setAt(undefined)}
          entries={[
            { label: '新建业务…', icon: Plus, onSelect: () => setDialog('business') },
            { label: '新建岗位…', icon: UserPlus, onSelect: () => setDialog('role') },
          ]}
        />
      )}
      {dialog === 'business' && <AddBusinessDialog onClose={done} />}
      {dialog === 'role' && <AddRoleDialog org={org} onClose={done} />}
    </>
  );
}

/** 首页顶上一行：品牌名 + “＋”（新业务… / 新岗位…）+ 搜索钮（⌘K）+ 收起按钮 */
function Brand({ org }: { org: OrgPick }) {
  const act = useActions();
  return (
    <div className={styles['brand']}>
      <Text role="brand" truncate>RawDesk</Text>
      <span className={styles['grow']} />
      {act && <Adder org={org} />}
      <IconButton icon={Search} label="搜索（⌘K）" variant="option" size="sm" onClick={() => act?.jump(true)} />
      <IconButton icon={PanelLeftClose} label="收起侧栏" variant="option" size="sm" onClick={() => act?.sidebar(false)} />
    </div>
  );
}

/**
 * 业务二级页顶上一行（老板 2026-12-06）：左“返回”（回首页，只换侧栏；角标是这个业务以外等你的岗位和 Worker 个数，0 不显示）、
 * 中间业务名、右“⋯”（业务菜单，和首页业务行右键同一份）
 */
function Back({ group, away, org }: { group: BusinessGroup; away: number; org: OrgPick }) {
  const act = useActions();
  const name = group.name ?? '未命名业务';
  const menu = useBusinessMenu({ id: group.id, name }, org);
  return (
    <div className={styles['head']} {...(act ? { onContextMenu: menu.context } : {})}>
      <span className={styles['start']}>
        {away > 0 ? (
          <Button variant="option" size="sm" icon={ChevronLeft} aria-label="返回" title="返回" onClick={() => act?.enter(undefined)}>
            <Count value={away} attention />
          </Button>
        ) : (
          <IconButton icon={ChevronLeft} label="返回" variant="option" size="sm" onClick={() => act?.enter(undefined)} />
        )}
      </span>
      <Text role="item" truncate>{name}</Text>
      <span className={styles['finish']}>{act && menu.button}</span>
      {menu.layer}
    </div>
  );
}

const pages = [
  { key: 'inbox', icon: Inbox, label: '找老板的事' },
  { key: 'org', icon: Network, label: '架构' },
  { key: 'stats', icon: ChartColumn, label: '统计' },
] as const;

/**
 * 侧栏（浮在页面上）：首页 + 业务二级页（老板 2026-12-06），不按树缩进、不折叠，位置不随状态变、不按最近排。
 *   - 首页：品牌行 → 入口（找老板的事 / 架构 / 统计）→ 公司级岗位（不加组标题）→“临时 Worker”块 → 一个业务一行（›）→ 设置；
 *   - 业务二级页：返回 / 业务名 / ⋯ 一行 → 同样的入口（找老板的事不能藏）→ 业务里的岗位（负责人在前，按上下级排）→“临时 Worker”块 → 设置。
 * 打开一个人时侧栏跟到他所在那一层（数据层 levels.ts）。等老板的事只在“找老板的事”上标件数；岗位上只标等你、在干活两种点。
 * 以后插件预设在业务下面加子节点时，二级页最后列子节点（同样带 ›、能再进一层）；现在引擎只有业务一种节点，先不做。
 */
export function Sidebar({ shape, current }: { shape: SidebarView; current: string }) {
  const act = useActions();
  const at = current === 'chat' ? shape.current : '';
  const templates = [...shape.top, ...shape.businesses.flatMap((b) => b.roles)].map((r) => ({ id: r.id, name: r.name }));
  const inside = shape.businesses.find((b) => b.id === shape.level);
  return (
    <Surface as="aside" variant="glass" className={styles['sidebar']} frame="sidebar">
      <Material name="sidebar" />
      {inside ? <Back key={inside.id} group={inside} away={shape.away} org={shape} /> : <Brand org={shape} />}
      <nav className={styles['nav']} aria-label="系统">
        {pages.map((page) => (
          <ListRow
            key={page.key}
            leading={<Icon icon={page.icon} />}
            trailing={page.key === 'inbox' && shape.inbox > 0 && <Count value={shape.inbox} attention />}
            current={current === page.key}
            onClick={() => act?.go(page.key)}
          >
            <Text tone="primary">{page.label}</Text>
          </ListRow>
        ))}
      </nav>
      {inside ? (
        <div className={styles['org']} aria-label={inside.name ?? '未命名业务'}>
          <section className={styles['group']} aria-label="岗位">
            {inside.roles.map((row) => (
              <Role key={row.id} row={row} current={at} templates={templates} />
            ))}
          </section>
          <Workers rows={inside.workers} current={at} />
        </div>
      ) : (
        <div className={styles['org']} aria-label="世界">
          {shape.top.length > 0 && (
            <section className={styles['group']} aria-label="世界级岗位">
              {shape.top.map((row) => (
                <Role key={row.id} row={row} current={at} templates={templates} />
              ))}
            </section>
          )}
          <Workers rows={shape.workers} current={at} />
          {shape.businesses.length > 0 && (
            <section className={styles['group']} aria-label="业务">
              {shape.businesses.map((b) => (
                <Business key={b.id} group={b} chatting={current === 'chat'} org={shape} />
              ))}
            </section>
          )}
        </div>
      )}
      <Surface as="footer" variant="none" className={styles['foot']}>
        <Rule />
        {/* 设置按主体分层（老板 2026-12-06）：世界设置是这个世界的配置，设置是本机的（⌘,）；业务、岗位的设置从它们的“⋯”进 */}
        <nav className={styles['nav']} aria-label="设置">
          <ListRow leading={<Icon icon={Globe} />} onClick={() => act?.company('basics')}>
            <Text tone="primary">世界设置</Text>
          </ListRow>
          <ListRow leading={<Icon icon={Settings} />} onClick={() => act?.settings('appearance')}>
            <Text tone="primary">设置</Text>
          </ListRow>
        </nav>
      </Surface>
    </Surface>
  );
}
