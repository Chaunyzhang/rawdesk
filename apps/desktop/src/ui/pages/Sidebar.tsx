import { ChartColumn, ChevronLeft, ChevronRight, Globe, Inbox, Layers, Network, PanelLeftClose, Plus, Search, Settings, UserPlus } from 'lucide-react';
import { useState, type MouseEvent, type ReactNode } from 'react';
import { Material } from '../shared/material/index.js';
import {
  DEFAULT_NODE_KIND_LABEL,
  helperRoleCandidates,
  nodeKindDisplayName,
  useActions,
  type OrgGroup,
  type OrgNodeSummary,
  type RoleRow,
  type SidebarMark,
  type SidebarView,
  type WorkerRow,
} from '../features/desk/index.js';
import { useAgentIcons } from '../shared/api/index.js';
import { useRoleMenu } from './RoleMenu.js';
import { AddRoleDialog, CreateOrgDialog, useBusinessMenu, type MenuTarget, type OrgPick } from './BusinessMenu.js';
import { AgentLogo, anchorOf, Button, Count, Icon, IconButton, ListRow, Menu, Rule, SectionLabel, StatusDot, Surface, Tag, Text, type MenuAnchor } from '../shared/ui/index.js';
import styles from './Sidebar.module.css';

/** 侧栏右边一列只有两种图形标记、不写字（老板 2026-12-04 定）：等你、在干活；待核对、暂停、在等、空闲都不标，完整状态在对话页头 */
const marked = (status: string): status is SidebarMark => status === 'waiting' || status === 'running';

function Mark({ status }: { status: string }) {
  return marked(status) ? <StatusDot status={status} /> : null;
}

type Templates = { id: string; name: string }[];

function menuTargetOfOrg(group: OrgGroup): MenuTarget {
  const name = group.name ?? (group.kind === 'org' ? '未命名组织' : `未命名${DEFAULT_NODE_KIND_LABEL}`);
  const singleNode = group.kind === 'node' ? group.nodes[0] : group.nodes.length === 1 ? group.nodes[0] : undefined;
  return {
    id: group.id,
    kind: group.kind,
    name,
    ...(singleNode ? { settingsNodeId: singleNode.id, kindLabel: singleNode.kindLabel } : {}),
    ...(group.kind === 'org' ? { orgId: group.id, orgName: name } : {}),
    templateInstalled: group.templateInstalled,
    allowedNodeKinds: group.allowedNodeKinds,
    allowedRoleKinds: group.allowedRoleKinds,
  };
}

/** 一个岗位：行首是它用的那家 Agent 的图标，名字 + 右边的标记；不缩进（老板 2026-12-06）；悬停出“⋯”、右键出同一个菜单（Spec §3 侧栏 · 岗位菜单） */
function Role({ row, current, templates }: { row: RoleRow; current: string; templates: Templates }) {
  const act = useActions();
  const icons = useAgentIcons();
  const menu = useRoleMenu(
    { id: row.id, name: row.name, paused: row.status === 'paused', ...(row.defaultHelperRoleId ? { defaultHelperRoleId: row.defaultHelperRoleId } : {}) },
    templates,
  );
  return (
    <>
      <ListRow
        onClick={() => act?.open(row.id)}
        leading={row.harness || row.avatar ? <AgentLogo harness={row.harness ?? row.name} avatar={row.avatar} src={icons[row.harness as keyof typeof icons]} /> : <span aria-hidden="true" />}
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

/** 一个临时 Worker：点了进它的对话；悬停出“⋯”、右键出菜单（岗位菜单的 Worker 那几项，含“收回 Worker”；老板 2026-12-08：原来这一行没有菜单，干完活的收不掉） */
function Worker({ row, current }: { row: WorkerRow; current: string }) {
  const act = useActions();
  const icons = useAgentIcons();
  const menu = useRoleMenu({ id: row.id, name: row.name, paused: row.status === 'paused', worker: true }, []);
  return (
    <>
      <ListRow
        onClick={() => act?.open(row.id)}
        leading={row.harness || row.avatar ? <AgentLogo harness={row.harness ?? row.name} avatar={row.avatar} src={icons[row.harness as keyof typeof icons]} /> : <span aria-hidden="true" />}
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
  if (!rows.length) return null;
  return (
    <section className={styles['group']} aria-label="临时 Worker">
      <SectionLabel>临时 Worker</SectionLabel>
      {rows.map((row) => (
        <Worker key={row.id} row={row} current={current} />
      ))}
    </section>
  );
}

/**
 * 首页上的一个组织：一行，点了进它的二级页（老板 2026-12-06），主区同时开它的业务页（老板 2026-12-08，见 levels.ts 的 entering）。
 * 右边 ›，有标记时 › 左边出组织里（含 Worker）最急的那种；主区开着它的业务页、或当前对话的人在这个组织里时这一行算选中。
 * 右键出组织菜单（二级页顶上的“⋯”是同一份）。
 */
function OrgEntry({ group, chatting, org, node }: { group: OrgGroup; chatting: boolean; org: OrgPick; node: string | undefined }) {
  const act = useActions();
  const target = menuTargetOfOrg(group);
  const menu = useBusinessMenu(target, org);
  return (
    <>
      <ListRow
        onClick={() => act?.enter(group.id)}
        leading={<Icon icon={Layers} />}
        trailing={
          <span className={styles['end']}>
            {group.mark && <Mark status={group.mark} />}
            <Icon icon={ChevronRight} tone="secondary" />
          </span>
        }
        {...(node === group.id || (chatting && group.here) ? { selected: true } : {})}
        {...(act ? { onContextMenu: menu.context } : {})}
      >
        <Text truncate tone="primary">{target.name}</Text>
      </ListRow>
      {menu.layer}
    </>
  );
}

/** 组织二级页里的单个层分组：层名 + 类别标签 + “＋”“⋯”菜单，子层按深度缩进 */
function NodeSection({
  node,
  orgId,
  orgName,
  templateInstalled,
  org,
  current,
  templates,
}: {
  node: OrgNodeSummary;
  orgId: string;
  orgName: string;
  templateInstalled: boolean;
  org: OrgPick;
  current: string;
  templates: Templates;
}) {
  const act = useActions();
  const label = node.name ?? `未命名${node.kindLabel}`;
  const menu = useBusinessMenu(
    {
      id: node.id,
      kind: 'node',
      name: label,
      settingsNodeId: node.id,
      kindLabel: node.kindLabel,
      orgId,
      orgName,
      templateInstalled,
      allowedNodeKinds: node.allowedNodeKinds,
      allowedRoleKinds: node.allowedRoleKinds,
    },
    org,
  );
  const depthClass = node.depth > 0 ? styles[`nodeDepth${Math.min(node.depth, 3)}`] : undefined;
  return (
    <section
      className={depthClass ? `${styles['group']} ${depthClass}` : styles['group']}
      aria-label={label}
      data-node-id={node.id}
    >
      <SectionLabel
        {...(act
          ? {
              trailing: (
                <span className={styles['rowActions']}>
                  {menu.addButton}
                  {menu.button}
                </span>
              ),
              onContextMenu: menu.context,
            }
          : {})}
      >
        <span className={styles['nodeTitle']}>
          <span className={styles['nodeName']}>{label}</span>
          <Tag>{node.kindLabel}</Tag>
        </span>
      </SectionLabel>
      {node.roles.map((row) => (
        <Role key={row.id} row={row} current={current} templates={templates} />
      ))}
      {menu.layer}
    </section>
  );
}

/** 顶上一行的“＋”：新建组织… / 新建岗位…（不另加分组标题行：老板 2026-12-05 去掉了侧栏的分组名） */
function Adder({ org, defaultOrgId }: { org: SidebarView; defaultOrgId: string }) {
  const [at, setAt] = useState<MenuAnchor>();
  const [dialog, setDialog] = useState<'org' | 'role'>();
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
            { label: '新建组织…', icon: Plus, onSelect: () => setDialog('org') },
            { label: '新建岗位…', icon: UserPlus, onSelect: () => setDialog('role') },
          ]}
        />
      )}
      {dialog === 'org' && (
        <CreateOrgDialog templates={org.templates} loaded={org.templatesLoaded} error={org.templatesError} onClose={done} />
      )}
      {dialog === 'role' && <AddRoleDialog org={org} orgId={defaultOrgId} onClose={done} />}
    </>
  );
}

/** 首页品牌那一行：品牌名 + “＋”（新建组织… / 新建岗位…）+ 搜索钮（⌘K）；收起按钮在上面红绿灯那一行 */
function Brand({ org, defaultOrgId }: { org: SidebarView; defaultOrgId: string }) {
  const act = useActions();
  return (
    <div className={styles['brand']}>
      <Text role="brand" truncate>RawDesk</Text>
      <span className={styles['grow']} />
      {act && <Adder org={org} defaultOrgId={defaultOrgId} />}
      <IconButton icon={Search} label="搜索（⌘K）" variant="option" size="sm" onClick={() => act?.jump(true)} />
    </div>
  );
}

/**
 * 组织二级页顶上一行（老板 2026-12-06）：左“返回”（回首页，只换侧栏；角标是这个组织以外等你的岗位和 Worker 个数，0 不显示）、
 * 中间组织名、右“＋”“⋯”（组织添加菜单与组织菜单，和首页组织行右键共用）。
 */
function Back({
  name,
  away,
  addButton,
  menuButton,
  onContextMenu,
}: {
  name: string;
  away: number;
  addButton: ReturnType<typeof useBusinessMenu>['addButton'];
  menuButton: ReturnType<typeof useBusinessMenu>['button'];
  onContextMenu: ReturnType<typeof useBusinessMenu>['context'];
}) {
  const act = useActions();
  return (
    <div className={styles['head']} {...(act ? { onContextMenu } : {})}>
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
      <span className={styles['finish']}>
        {act && (
          <span className={styles['rowActions']}>
            {addButton}
            {menuButton}
          </span>
        )}
      </span>
    </div>
  );
}

/** 组织二级页的完整侧栏体：顶栏（返回 / 组织名 / ＋ ⋯）+ 层与岗位（空组织给加第一层入口）+ 临时 Worker */
function OrgInside({
  group,
  away,
  shape,
  current,
  templates,
  nav,
}: {
  group: OrgGroup;
  away: number;
  shape: SidebarView;
  current: string;
  templates: Templates;
  nav: ReactNode;
}) {
  const target = menuTargetOfOrg(group);
  const menu = useBusinessMenu(target, shape);
  const isOrg = group.kind === 'org';
  const hasNoLayers = isOrg && group.nodes.length === 0;
  const isCompletelyEmpty = hasNoLayers && group.orgRoles.length === 0 && group.workers.length === 0;
  const firstLayerButton =
    group.templateInstalled && group.allowedNodeKinds.length > 0 ? (
      <Button
        size="sm"
        icon={Plus}
        onClick={() =>
          group.allowedNodeKinds.length === 1
            ? menu.openAddNode(group.allowedNodeKinds[0]!.kind)
            : menu.openAddNode()
        }
      >
        {group.allowedNodeKinds.length === 1
          ? `新建${nodeKindDisplayName(group.allowedNodeKinds[0]!)}…`
          : '新建层…'}
      </Button>
    ) : null;
  const orgRoleButton =
    (group.templateInstalled && group.allowedRoleKinds.length > 0) || !group.templateInstalled ? (
      <Button
        size="sm"
        {...(firstLayerButton ? { variant: 'ghost' as const } : {})}
        icon={UserPlus}
        onClick={menu.openAddRole}
      >
        新建岗位…
      </Button>
    ) : null;

  return (
    <>
      <Back
        name={target.name}
        away={away}
        addButton={menu.addButton}
        menuButton={menu.button}
        onContextMenu={menu.context}
      />
      {nav}
      <div className={styles['org']} aria-label={target.name}>
        {!isOrg ? (
          <section className={styles['group']} aria-label="岗位">
            {group.roles.map((row) => (
              <Role key={row.id} row={row} current={current} templates={templates} />
            ))}
          </section>
        ) : isCompletelyEmpty ? (
          <div className={styles['emptyOrg']} data-empty-org-layers="">
            <Text role="caption" tone="tertiary">
              {firstLayerButton ? '暂无层' : '暂无岗位'}
            </Text>
            {firstLayerButton}
            {orgRoleButton}
          </div>
        ) : (
          <>
            {hasNoLayers && firstLayerButton && (
              <div className={styles['firstLayer']} data-empty-org-layers="">
                {firstLayerButton}
              </div>
            )}
            {group.orgRoles.length > 0 && (
              <section className={styles['group']} aria-label="岗位">
                {group.orgRoles.map((row) => (
                  <Role key={row.id} row={row} current={current} templates={templates} />
                ))}
              </section>
            )}
            {group.nodes.map((node) => (
              <NodeSection
                key={node.id}
                node={node}
                orgId={group.id}
                orgName={target.name}
                templateInstalled={group.templateInstalled}
                org={shape}
                current={current}
                templates={templates}
              />
            ))}
          </>
        )}
        <Workers rows={group.workers} current={current} />
      </div>
      {menu.layer}
    </>
  );
}

const pages = [
  { key: 'inbox', icon: Inbox, label: '找老板的事' },
  { key: 'org', icon: Network, label: '架构' },
  { key: 'stats', icon: ChartColumn, label: '统计' },
] as const;

/**
 * 侧栏（浮在页面上）：首页 + 组织二级页（老板 2026-12-06），不按树缩进、不折叠，位置不随状态变、不按最近排。
 *   - 首页：品牌行 → 入口（找老板的事 / 架构 / 统计）→ 世界级岗位（不加组标题）→“临时 Worker”块 → 每个组织一行（›）→ 设置；
 *     一个组织都没有时，侧栏组织区正中放「新建组织…」入口（不占对话区正中「未连接 Agent」卡的位置）。
 *   - 组织二级页：返回 / 组织名 / ⋯ 一行 → 同样的入口（找老板的事不能藏）→ 组织的节点与岗位 →“临时 Worker”块 → 设置。
 * 打开一个人时侧栏跟到他所在那一层（数据层 levels.ts）。等老板的事只在“找老板的事”上标件数；岗位上只标等你、在干活两种点。
 */
export function Sidebar({ shape, current }: { shape: SidebarView; current: string }) {
  const act = useActions();
  const [creatingOrg, setCreatingOrg] = useState(false);
  const at = current === 'chat' ? shape.current : '';
  const inside = shape.orgs.find((o) => o.id === shape.level);
  const topTemplates = helperRoleCandidates(shape);
  const insideTemplates = helperRoleCandidates(shape, inside?.id);
  const defaultOrgId = inside?.id ?? shape.orgs.find((o) => o.here)?.id ?? '';
  const nav = (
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
  );
  return (
    <Surface as="aside" variant="pane" className={styles['sidebar']} frame="sidebar">
      <Material name="sidebar" />
      {/* 窗口顶上那一条（老板 2026-12-11 照 Codex）：左边让开红绿灯，紧挨着放收起按钮；空白处拖动窗口 */}
      <div className={styles['lights']} data-drag="">
        <IconButton icon={PanelLeftClose} label="收起侧栏" variant="option" size="sm" onClick={() => act?.sidebar(false)} />
      </div>
      {inside ? (
        <OrgInside key={inside.id} group={inside} away={shape.away} shape={shape} current={at} templates={insideTemplates} nav={nav} />
      ) : (
        <>
          <Brand org={shape} defaultOrgId={defaultOrgId} />
          {nav}
          <div className={styles['org']} aria-label="世界">
            {shape.top.length > 0 && (
              <section className={styles['group']} aria-label="世界级岗位">
                {shape.top.map((row) => (
                  <Role key={row.id} row={row} current={at} templates={topTemplates} />
                ))}
              </section>
            )}
            <Workers rows={shape.workers} current={at} />
            {shape.orgs.length > 0 ? (
              <section className={styles['group']} aria-label="组织">
                {shape.orgs.map((o) => (
                  <OrgEntry key={o.id} group={o} chatting={current === 'chat'} org={shape} node={shape.node} />
                ))}
              </section>
            ) : (
              <div className={styles['emptyOrg']} data-empty-org="">
                <Button size="sm" icon={Plus} onClick={() => setCreatingOrg(true)}>
                  新建组织…
                </Button>
              </div>
            )}
          </div>
        </>
      )}
      <Surface as="footer" variant="none" className={styles['foot']}>
        <Rule />
        {/* 设置按主体分层（老板 2026-12-06）：世界设置是这个世界的配置，设置是本机的（⌘,）；节点、岗位的设置从它们的“⋯”进 */}
        <nav className={styles['nav']} aria-label="设置">
          <ListRow leading={<Icon icon={Globe} />} onClick={() => act?.company('basics')}>
            <Text tone="primary">世界设置</Text>
          </ListRow>
          <ListRow leading={<Icon icon={Settings} />} onClick={() => act?.settings('appearance')}>
            <Text tone="primary">设置</Text>
          </ListRow>
        </nav>
      </Surface>
      {creatingOrg && (
        <CreateOrgDialog
          templates={shape.templates}
          loaded={shape.templatesLoaded}
          error={shape.templatesError}
          onClose={() => setCreatingOrg(false)}
        />
      )}
    </Surface>
  );
}
