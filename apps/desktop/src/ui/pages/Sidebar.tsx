import { ChartColumn, Inbox, Network, PanelLeftClose, Plus, Search, Settings, UserPlus, UserRound } from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { Material } from '../shared/material/index.js';
import { useActions, type BusinessGroup, type RoleRow, type SidebarMark, type SidebarView } from '../features/desk/index.js';
import { useAgentIcons } from '../shared/api/index.js';
import { useRoleMenu } from './RoleMenu.js';
import { AddBusinessDialog, AddRoleDialog, useBusinessMenu, type OrgPick } from './BusinessMenu.js';
import { AgentLogo, anchorOf, Count, Icon, IconButton, ListRow, Menu, Rule, SectionLabel, StatusDot, Surface, Text, type MenuAnchor } from '../shared/ui/index.js';
import styles from './Sidebar.module.css';

/** 侧栏右边一列只有两种图形标记、不写字（老板 2026-12-04 定）：等你、在干活；待核对、暂停、在等、空闲都不标，完整状态在对话页头 */
const marked = (status: string): status is SidebarMark => status === 'waiting' || status === 'running';

function Mark({ status }: { status: string }) {
  return marked(status) ? <StatusDot status={status} /> : null;
}

/** 一个岗位：行首是它用的那家 Agent 的图标（CEO 在入口里用人形图标），按上下级一层缩进一格；名字（派了 Worker 时后面写个数）+ 右边的标记；悬停出“⋯”、右键出同一个菜单（Spec §3 侧栏 · 岗位菜单） */
function Role({ row, current, leading, templates }: { row: RoleRow; current: string; leading?: boolean; templates: { id: string; name: string }[] }) {
  const act = useActions();
  const icons = useAgentIcons();
  const menu = useRoleMenu({ id: row.id, name: row.name, paused: row.status === 'paused' }, templates);
  return (
    <div className={styles[`depth${Math.min(row.depth, 3)}`]}>
    <ListRow
      onClick={() => act?.open(row.id)}
      leading={leading ? <Icon icon={UserRound} /> : <AgentLogo harness={row.harness} src={icons[row.harness as keyof typeof icons]} />}
      trailing={<Mark status={row.status} />}
      {...(row.id === current ? { selected: true } : {})}
      {...(act ? { action: menu.button, active: menu.active, onContextMenu: menu.context } : {})}
    >
      <span className={styles['name']}>
        <Text truncate tone="primary">{row.name}</Text>
        {row.workers > 0 && (
          <Text role="caption" tone="tertiary" numeric>
            · {row.workers} 个 Worker
          </Text>
        )}
      </span>
    </ListRow>
    {menu.layer}
    </div>
  );
}

/**
 * 一个业务：业务名当灰色小字组名（后面小箭头，点了收起，收起后右边给组里最急的标记），下面是组里的岗位，黑字、不缩进（照 Claude 桌面端侧栏的项目组）。
 * 组名悬停出“⋯”、右键出业务菜单，和架构页业务卡头同一份（Spec §3 侧栏 · 业务菜单）。
 */
function Business({ group, current, templates, org }: { group: BusinessGroup; current: string; templates: { id: string; name: string }[]; org: OrgPick }) {
  const act = useActions();
  const [open, setOpen] = useState(true);
  const name = group.name ?? '未命名业务';
  const menu = useBusinessMenu({ id: group.id, name }, org);
  return (
    <section className={styles['business']} aria-label={name}>
      <SectionLabel
        expanded={open}
        onToggle={() => setOpen(!open)}
        trailing={!open && group.mark && <Mark status={group.mark} />}
        {...(act ? { action: menu.button, active: menu.active, onContextMenu: menu.context } : {})}
      >
        {name}
      </SectionLabel>
      {menu.layer}
      {open &&
        group.roles.map((row) => (
          <Role key={row.id} row={row} current={current} templates={templates} />
        ))}
    </section>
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
            { label: '新业务…', icon: Plus, onSelect: () => setDialog('business') },
            { label: '新岗位…', icon: UserPlus, onSelect: () => setDialog('role') },
          ]}
        />
      )}
      {dialog === 'business' && <AddBusinessDialog onClose={done} />}
      {dialog === 'role' && <AddRoleDialog org={org} onClose={done} />}
    </>
  );
}

const pages = [
  { key: 'inbox', icon: Inbox, label: '找老板的事' },
  { key: 'org', icon: Network, label: '架构' },
  { key: 'stats', icon: ChartColumn, label: '统计' },
] as const;

/**
 * 侧栏（浮在页面上），照 Claude 桌面端侧栏（Spec 审美取舍 2026-12-05）：
 * 品牌名 + “＋”（新业务… / 新岗位…）+ 搜索钮（⌘K）+ 收起按钮 → 入口（CEO / 找老板的事 / 架构 / 统计，图标 + 名字，CEO 和架构同级）→ 业务（可滚，每个业务名是一行灰色小字组名）→ 设置。
 * 组织照接口里的组织画（Spec §7）：公司级岗位并进入口，业务一个一组，组内按上下级排。
 * 等老板的事只在“找老板的事”上标件数；岗位上只标等你、在干活两种点。
 */
export function Sidebar({ shape, current }: { shape: SidebarView; current: string }) {
  const act = useActions();
  const at = current === 'chat' ? shape.current : '';
  const templates = [...shape.top, ...shape.businesses.flatMap((b) => b.roles)].map((r) => ({ id: r.id, name: r.name }));
  return (
    <Surface as="aside" variant="glass" className={styles['sidebar']} frame="sidebar">
      <Material name="sidebar" />
      <div className={styles['brand']}>
        <Text role="brand" truncate>RawDesk</Text>
        <span className={styles['grow']} />
        {act && <Adder org={shape} />}
        <IconButton icon={Search} label="搜索（⌘K）" variant="option" size="sm" onClick={() => act?.jump(true)} />
        <IconButton icon={PanelLeftClose} label="收起侧栏" variant="option" size="sm" onClick={() => act?.sidebar(false)} />
      </div>
      <nav className={styles['nav']} aria-label="系统">
        {shape.top.map((row) => (
          <Role key={row.id} row={row} current={at} leading templates={templates} />
        ))}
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
      <div className={styles['org']} aria-label="业务">
        {shape.businesses.map((b) => (
          <Business key={b.id} group={b} current={at} templates={templates} org={shape} />
        ))}
      </div>
      <Surface as="footer" variant="none" className={styles['foot']}>
        <Rule />
        <ListRow leading={<Icon icon={Settings} />} onClick={() => act?.settings('company')}>
          <Text tone="primary">设置</Text>
        </ListRow>
      </Surface>
    </Surface>
  );
}
