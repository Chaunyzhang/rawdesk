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
  Text,
  Tree,
  TreeItem,
  type AgentStatus,
} from '../shared/ui/index.js';
import { useRoleMenu } from './RoleMenu.js';
import { useBusinessMenu } from './BusinessMenu.js';
import { useActions, type OrgRole, type OrgShape, type OrgView, type SidebarView } from '../features/desk/index.js';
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

/** 架构页上的一个岗位：和侧栏同一种行（Agent 图标 + 名字 + 小字模型 + 状态点），按上下级缩进；悬停出“⋯”、右键出同一个菜单，点了进它的对话 */
function RoleLine({ role, view, note, worker }: { role: OrgRole; view: OrgView; note?: string; worker?: boolean }) {
  const act = useActions();
  const icons = useAgentIcons();
  const menu = useRoleMenu({ id: role.id, name: role.name, paused: role.status === 'paused', ...(worker ? { worker } : {}) }, view.templates);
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

/** 一张卡：组名小字（业务的组名右边“⋯”是业务菜单）+ 岗位行 */
function Card({ head, children }: { head: ReactNode; children: ReactNode }) {
  return (
    <Surface variant="panel" className={styles['card']}>
      {head}
      {children}
    </Surface>
  );
}

/** 业务那张卡的组名：业务名小字 + “⋯”（业务菜单，和侧栏业务组头同一份），右键卡头出同一个菜单 */
function BusinessHead({ id, name, view }: { id: string; name: string; view: OrgView }) {
  const act = useActions();
  const menu = useBusinessMenu({ id, name }, view);
  return (
    <>
      <SectionLabel {...(act ? { trailing: menu.button, onContextMenu: menu.context } : {})}>{name}</SectionLabel>
      {menu.layer}
    </>
  );
}

/**
 * 真数据的架构：只用来看（参考 Microsoft 365 组织结构图：上下级之间连线，点人进它的对话）。
 * 老板 → 公司直属一张卡 → 每个业务一张卡（组名 + 岗位按上下级缩进），临时 Worker 单独一张卡在树下面。
 */
function Chart({ view }: { view: OrgView }) {
  const businesses = view.businesses.map((b) => (
    <TreeItem
      key={b.id}
      node={
        <Card head={<BusinessHead id={b.id} name={b.name ?? '未命名业务'} view={view} />}>
          {b.roles.length ? b.roles.map((r) => <RoleLine key={r.id} role={r} view={view} />) : <span className={styles['empty']}><Text role="secondary" tone="tertiary">暂无岗位</Text></span>}
        </Card>
      }
    />
  ));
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
                    <RoleLine key={r.id} role={r} view={view} />
                  ))}
                </Card>
              }
            >
              {businesses}
            </TreeItem>
          ) : (
            businesses
          )}
        </TreeItem>
      </Tree>
      {view.workers.length > 0 && (
        <Card head={<SectionLabel>临时 Worker</SectionLabel>}>
          {view.workers.map((r) => (
            <RoleLine key={r.id} role={r} view={view} note={`${r.parent}派的`} worker />
          ))}
          </Card>
        )}
    </div>
  );
}

/** 画布上每种状态几个：公司直属、各业务、临时 Worker 都算（页头的状态图例） */
function countsOf(view: OrgView): Partial<Record<AgentStatus, number>> {
  const counts: Partial<Record<AgentStatus, number>> = {};
  for (const r of [...view.top, ...view.businesses.flatMap((b) => b.roles), ...view.workers]) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return counts;
}

/**
 * 架构：公司里谁在、谁和谁有关系、谁正在跑（LAY-8：互相有关系 → 节点 + 连线）。
 * 主角 = 铺满整个窗口的画布，侧栏和页头浮在上面（老板 2026-12-06：“架构是全页面的，上面那几个按钮根本就不用在这加”）：
 * 页头只留标题和右边的状态图例（说明，不是按钮），新业务、新岗位在侧栏顶上的“＋”里。老板 → CEO → 各组（组长 + 组员）→ 临时 Worker；组织形状不固定，布局由数据决定。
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
