import type { ReactNode } from 'react';
import { UserRound } from 'lucide-react';
import { useAgentIcons } from '../shared/api/index.js';
import {
  AgentLogo,
  Icon,
  ListRow,
  Placeholder,
  SectionLabel,
  StatusDot,
  StatusLegend,
  Surface,
  Tag,
  Text,
  Tree,
  TreeItem,
  type AgentStatus,
} from '../shared/ui/index.js';
import { useRoleMenu } from './RoleMenu.js';
import { useBusinessMenu, type MenuTarget } from './BusinessMenu.js';
import {
  DEFAULT_NODE_KIND_LABEL,
  useActions,
  type OrgChartGroup,
  type OrgRole,
  type OrgShape,
  type OrgTreeRole,
  type OrgView,
  type SidebarView,
} from '../features/desk/index.js';
import { Shell } from './Shell.js';
import styles from './OrgPage.module.css';

function Node({ chars, state }: { chars: number; state?: boolean }) {
  return (
    <Surface variant="panel" className={styles['node']}>
      <Placeholder shape="dot" />
      <Placeholder chars={chars} />
      {state && <Placeholder shape="dot" />}
    </Surface>
  );
}

type RoleTemplates = { id: string; name: string }[];

/** 组织图上的一个岗位：Agent 图标 + 名字 + 小字模型 + 状态点；悬停出“⋯”、右键出同一个菜单，点了进它的对话 */
function RoleLine({ role, view, templates, note, worker }: { role: OrgRole; view: OrgView; templates: RoleTemplates; note?: string; worker?: boolean }) {
  const act = useActions();
  const icons = useAgentIcons();
  const menu = useRoleMenu(
    {
      id: role.id,
      name: role.name,
      paused: role.status === 'paused',
      ...(worker ? { worker } : {}),
      ...(role.defaultHelperRoleId ? { defaultHelperRoleId: role.defaultHelperRoleId } : {}),
    },
    templates,
  );
  const sub = [note, view.models[role.id]].filter(Boolean).join(' · ');
  return (
    <div className={styles[`depth${Math.min(role.depth, 3)}`]}>
      <ListRow
        onClick={() => act?.open(role.id)}
        leading={role.harness ? <AgentLogo harness={role.harness} src={icons[role.harness as keyof typeof icons]} /> : <span aria-hidden="true" />}
        trailing={<StatusDot status={role.status} />}
        {...(act ? { action: menu.button, active: menu.active, onContextMenu: menu.context } : {})}
      >
        <span className={styles['name']}>
          <Text tone="primary" truncate>{role.name}</Text>
          {sub && <Text role="caption" tone="tertiary" truncate>{sub}</Text>}
        </span>
      </ListRow>
      {menu.layer}
    </div>
  );
}

/** 一张卡：组名小字 + 内容 */
function Card({ head, layout, orgId, children }: { head?: ReactNode; layout?: 'tree' | 'flat'; orgId?: string; children: ReactNode }) {
  return (
    <Surface variant="panel" className={styles['card']}>
      {layout || orgId ? (
        <div className={styles['cardBody']} {...(layout ? { 'data-org-layout': layout } : {})} {...(orgId ? { 'data-org-id': orgId } : {})}>
          {head}
          {children}
        </div>
      ) : (
        <>
          {head}
          {children}
        </>
      )}
    </Surface>
  );
}

function menuTargetOfChartOrg(group: OrgChartGroup): MenuTarget {
  const name = group.name ?? (group.kind === 'org' ? '未命名组织' : `未命名${DEFAULT_NODE_KIND_LABEL}`);
  const primary = group.nodes.find((n) => n.carriesBudget || n.carriesCredentials) ?? group.nodes[0];
  return {
    id: group.id,
    kind: group.kind,
    name,
    ...(primary ? { nodeId: primary.id, kindLabel: primary.kindLabel } : {}),
    ...(group.kind === 'org' ? { orgId: group.id } : {}),
  };
}

/** 组织那张卡的组名：组织名小字 + “⋯”（和侧栏组织菜单同一份），右键卡头出同一个菜单 */
function OrgHead({ group, view }: { group: OrgChartGroup; view: OrgView }) {
  const act = useActions();
  const target = menuTargetOfChartOrg(group);
  const menu = useBusinessMenu(target, view);
  return (
    <>
      <SectionLabel {...(act ? { trailing: menu.button, onContextMenu: menu.context } : {})}>{target.name}</SectionLabel>
      {menu.layer}
    </>
  );
}

/** 组织下的节点列表：显示模板给的节点类别名（模板已卸时为“节点”）；节点名和组织名相同时只显示类别标签，避免重复 */
function OrgNodes({ group }: { group: OrgChartGroup }) {
  const act = useActions();
  if (!group.nodes.length) return null;
  return (
    <div className={styles['nodes']}>
      {group.nodes.map((n) => {
        const sameName = !!n.name && n.name === group.name;
        return (
          <ListRow
            key={n.id}
            onClick={() => act?.business({ id: n.id, section: 'basics' })}
            {...(sameName ? {} : { trailing: <Tag>{n.kindLabel}</Tag> })}
          >
            {sameName ? (
              <Tag>{n.kindLabel}</Tag>
            ) : (
              <Text role="secondary" tone="secondary" truncate>
                {n.name ?? `未命名${n.kindLabel}`}
              </Text>
            )}
          </ListRow>
        );
      })}
    </div>
  );
}

/** 递归渲染 templates.orgChart 返回的岗位层级树 */
function RoleTree({ node, view, templates }: { node: OrgTreeRole; view: OrgView; templates: RoleTemplates }) {
  const flatRole: OrgRole = {
    id: node.id,
    name: node.name,
    status: node.status,
    depth: 0,
    ...(node.harness ? { harness: node.harness } : {}),
    ...(node.defaultHelperRoleId ? { defaultHelperRoleId: node.defaultHelperRoleId } : {}),
  };
  return (
    <TreeItem
      node={
        <Card>
          <RoleLine role={flatRole} view={view} templates={templates} />
        </Card>
      }
    >
      {node.children.map((child) => (
        <RoleTree key={child.id} node={child} view={view} templates={templates} />
      ))}
    </TreeItem>
  );
}

/**
 * 组织图：按 templates.orgChart 给的树画，节点类别名用模板给的名字；
 * 模板卸了（拿不到树）或不属于组织的独立节点就平铺，节点类别名用占位通用词（节点）。
 */
function Chart({ view }: { view: OrgView }) {
  const topTemplates: RoleTemplates = view.top.map((r) => ({ id: r.id, name: r.name }));
  const orgItems = view.orgs.map((g) => {
    const orgTemplates: RoleTemplates = [...g.roles, ...view.top].map((r) => ({ id: r.id, name: r.name }));
    if (g.mode === 'tree') {
      return (
        <TreeItem
          key={g.id}
          node={
            <Card head={<OrgHead group={g} view={view} />} layout="tree" orgId={g.id}>
              <OrgNodes group={g} />
              {g.trees.length === 0 && (
                <span className={styles['empty']}>
                  <Text role="secondary" tone="tertiary">暂无岗位</Text>
                </span>
              )}
            </Card>
          }
        >
          {g.trees.map((root) => (
            <RoleTree key={root.id} node={root} view={view} templates={orgTemplates} />
          ))}
        </TreeItem>
      );
    }
    return (
      <TreeItem
        key={g.id}
        node={
          <Card head={<OrgHead group={g} view={view} />} layout="flat" orgId={g.id}>
            {g.kind === 'org' && !g.templateInstalled && (
              <div className={styles['meta']}>
                <Tag>模板未安装 · 平铺</Tag>
              </div>
            )}
            <OrgNodes group={g} />
            {g.flatRoles.length ? (
              g.flatRoles.map((r) => <RoleLine key={r.id} role={r} view={view} templates={orgTemplates} />)
            ) : (
              <span className={styles['empty']}>
                <Text role="secondary" tone="tertiary">暂无岗位</Text>
              </span>
            )}
          </Card>
        }
      />
    );
  });

  return (
    <div className={styles['chart']} data-ui-frame="org-chart">
      <Tree label="组织">
        <TreeItem
          node={
            <Surface variant="panel" className={styles['rootCard']}>
              <span className={styles['root']}>
                <Icon icon={UserRound} />
                <Text tone="primary">老板（你）</Text>
              </span>
            </Surface>
          }
        >
          {view.top.length ? (
            <TreeItem
              node={
                <Card head={<SectionLabel>世界直属</SectionLabel>}>
                  {view.top.map((r) => (
                    <RoleLine key={r.id} role={r} view={view} templates={topTemplates} />
                  ))}
                </Card>
              }
            >
              {orgItems}
            </TreeItem>
          ) : (
            orgItems
          )}
        </TreeItem>
      </Tree>
      {view.workers.length > 0 && (
        <Card head={<SectionLabel>临时 Worker</SectionLabel>}>
          {view.workers.map((r) => (
            <RoleLine key={r.id} role={r} view={view} templates={topTemplates} note={`${r.parent}派的`} worker />
          ))}
        </Card>
      )}
    </div>
  );
}

/** 画布上每种状态几个：世界直属、各组织、临时 Worker 都算（页头的状态图例） */
function countsOf(view: OrgView): Partial<Record<AgentStatus, number>> {
  const counts: Partial<Record<AgentStatus, number>> = {};
  for (const r of [...view.top, ...view.orgs.flatMap((o) => o.roles), ...view.workers]) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return counts;
}

/**
 * 架构：谁在、谁和谁有关系、谁正在跑（LAY-8：互相有关系 → 节点 + 连线）。
 * 主角 = 铺满整个窗口的画布，侧栏和页头浮在上面（老板 2026-12-06：“架构是全页面的，上面那几个按钮根本就不用在这加”）：
 * 页头只留标题和右边的状态图例（说明，不是按钮），新建组织、新建岗位在侧栏顶上的“＋”里。老板 → 世界直属 → 各组织 → 临时 Worker；组织形状不固定，布局由模板与数据决定。
 */
export function OrgPage({ sidebar, org, view, modal }: { sidebar: SidebarView; org: OrgShape; view?: OrgView; modal?: ReactNode }) {
  if (view) return <Shell sidebar={sidebar} current="org" {...(modal ? { modal } : {})} title={<Text role="heading">架构</Text>} actions={<StatusLegend counts={countsOf(view)} />} canvas={<Chart view={view} />} />;
  return (
    <Shell
      sidebar={sidebar}
      current="org"
      {...(modal ? { modal } : {})}
      title={<Placeholder shape="title" chars={2} />}
      canvas={
        <div className={styles['chart']}>
          <div className={styles['tier']}>
            <Node chars={2} />
          </div>
          <div className={styles['tier']}>
            <Node chars={3} state />
          </div>
          <div className={styles['groups']}>
            {org.groups.map((group, i) => (
              <div key={i} className={styles['group']}>
                <Node chars={5} state />
                {Array.from({ length: group.members }, (_, j) => (
                  <Node key={j} chars={3 + (j % 3)} state />
                ))}
              </div>
            ))}
          </div>
          {org.workers > 0 && (
            <div className={styles['workers']}>
              {Array.from({ length: org.workers }, (_, i) => (
                <Node key={i} chars={4 + (i % 5)} state />
              ))}
            </div>
          )}
        </div>
      }
    />
  );
}
