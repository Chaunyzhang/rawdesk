import type { ReactNode } from 'react';
import { Bot, BriefcaseBusiness, Clock, FolderOpen, PackageCheck, Puzzle, type LucideIcon } from 'lucide-react';
import { Button, Icon, ListRow, Rule, StatusDot, Text, type AgentStatus } from '../shared/ui/index.js';
import { useActions, type AssignmentDetailView, type RolePanelView, effortName, findModel, harnessName, type RoleSection } from '../features/desk/index.js';
import { useAgentModels } from '../shared/api/index.js';
import styles from './RolePanel.module.css';

/** 一段：小节名 + 一列行（照 Claude 桌面端右边那一栏的“环境”“更改”） */
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles['group']} aria-label={title}>
      <div className={styles['title']}>
        <Text role="secondary" tone="secondary">{title}</Text>
      </div>
      {children}
    </section>
  );
}

/** 一行只读的“图标 + 值”（行首也可以换成别的图形，例如状态图形）；给了 onClick 就能点（去岗位设置对应分区、去派单与交货） */
function Row({ icon, lead, children, quiet, onClick }: { icon?: LucideIcon; lead?: ReactNode; children: string; quiet?: boolean; onClick?: (() => void) | undefined }) {
  return (
    <ListRow leading={lead ?? (icon && <Icon icon={icon} />)} {...(onClick ? { onClick } : {})}>
      <Text truncate tone={quiet ? 'tertiary' : 'primary'}>{children}</Text>
    </ListRow>
  );
}

/** 一段长文字在行里只露开头一句 */
const firstLine = (text: string) => text.split('\n').find((l) => l.trim())?.trim() ?? '';

/**
 * 停靠栏 · 岗位概况（Spec §3）：边聊边瞟一眼的信息，不放要配置的设置（老板 2026-12-05）。
 * 照 Claude 桌面端窗口右边那一栏：没有标题行（开关靠细栏图标），只读的“图标 + 值”行，小节名 + 淡横线分段；行点了开岗位设置弹窗对应分区。
 * status 和侧栏、架构页同一个（ChatView 的 role.status），“现在”一组的第一行用它的图形打头。
 */
export function RolePanel({ view, status, task }: { view: RolePanelView; status: AgentStatus; task?: AssignmentDetailView | undefined }) {
  const act = useActions();
  // 临时 Worker 的设置只有定时
  const edit = (section: RoleSection) => (view.worker && section !== 'wakes' ? undefined : () => act?.roleSettings(section));
  // 存的是精确型号：写 Agent 的叫法（Opus 5.5），问不到模型表时照存的写
  const chosen = view.settings.configurations?.find((c) => c.name === view.settings.selectedConfiguration) ?? view.settings.configurations?.[0];
  const named = findModel(useAgentModels(chosen?.harness), chosen?.model);
  if (view.missing) {
    return (
      <div className={styles['panel']}>
        <Text tone="secondary">无法读取岗位</Text>
      </div>
    );
  }

  const configs = view.settings.configurations ?? [];
  const agent = configs.find((c) => c.name === view.settings.selectedConfiguration) ?? configs[0];
  const engine = agent
    ? [harnessName(agent.harness), named?.name ?? (agent.model || 'Agent 默认模型'), ...(agent.reasoningEffort ? [`思考${effortName(agent.reasoningEffort)}`] : [])].join(' · ')
    : '未设置';
  const brief = task && !task.none ? firstLine(task.brief) : '';
  const delivered = task && !task.none ? task.deliveries.length : 0;

  return (
    <div className={styles['panel']}>
      <Group title="现在">
        {/* 状态不写字（老板 2026-12-07）：状态图形放在当前任务那一行的开头，名字只给读屏 */}
        <Row lead={<StatusDot status={status} />} quiet={!brief} onClick={brief ? () => act?.dock('assignment') : undefined}>
          {brief || '暂无任务'}
        </Row>
        {delivered > 0 && <Row icon={PackageCheck} onClick={() => act?.dock('assignment')}>{`交货 ${delivered} 次`}</Row>}
        {/* 这一轮正在跑的子 Agent：能单个停下；还没分到编号的停不了（Spec §3 停靠栏 · 概况 · 子 Agent） */}
        {view.subagents.map((x) => (
          <ListRow
            key={x.key}
            leading={<Icon icon={Bot} />}
            {...(x.id && act ? { trailing: <Button size="sm" variant="ghost" onClick={() => x.id && act.engine({ kind: 'role.stopSubagent', roleId: view.roleId, subagentId: x.id })}>停止</Button> } : {})}
          >
            <span className={styles['sub']}>
              <Text truncate tone="primary">子 Agent</Text>
              <Text role="caption" tone="tertiary" truncate>{x.label}</Text>
            </span>
          </ListRow>
        ))}
      </Group>

      {!view.worker && (
        <>
          <Rule />
          <Group title="工作目录">
            <Row icon={Bot} quiet={!agent} onClick={edit('agent')}>{engine}</Row>
            <Row icon={FolderOpen} quiet={!view.workdir} onClick={edit('folders')}>{view.workdir ?? '未设置'}</Row>
            {view.business && (
              <Row icon={BriefcaseBusiness} onClick={act && view.businessId ? () => act.business({ id: view.businessId, section: 'basics' }) : undefined}>
                {view.business}
              </Row>
            )}
          </Group>
        </>
      )}

      <Rule />
      <Group title="定时">
        {view.errors.wakes && <Row icon={Clock} quiet>{view.errors.wakes}</Row>}
        {!view.errors.wakes && view.wakes.length === 0 && (
          <Row icon={Clock} quiet onClick={edit('wakes')}>暂无定时</Row>
        )}
        {view.wakes.map((x) => (
          <Row key={x.id} icon={Clock} quiet={!x.active} onClick={edit('wakes')}>{`${x.time} ${x.repeat} ${x.prompt}`}</Row>
        ))}
      </Group>

      {!view.worker && (
        <>
          <Rule />
          <Group title="技能">
            {view.skills.length === 0 && (
              <Row icon={Puzzle} quiet onClick={edit('skills')}>暂无技能</Row>
            )}
            {view.skills.map((k) => (
              <Row key={k} icon={Puzzle} onClick={edit('skills')}>{k}</Row>
            ))}
          </Group>
        </>
      )}
    </div>
  );
}
