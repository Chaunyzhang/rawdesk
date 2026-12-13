import type { ReactNode } from 'react';
import { Bot, BriefcaseBusiness, Clock, FolderOpen, GitPullRequest, PackageCheck, Puzzle, X, type LucideIcon } from 'lucide-react';
import { useAgentModels } from '../../../../shared/api/index.js';
import { effortName, findModel, harnessName, useActions, type AgentStatus, type AssignmentDetailView, type RolePanelView, type RoleSection } from '../../../../features/desk/index.js';
import { Button, IconButton } from '../../ui/controls.js';
import { useAssignmentMenu } from './AssignmentMenu.js';
import { Heading, Row, StatusMark } from '../../ui/parts.js';
import { statusLabel } from '../org/status.js';
import styles from './Chat.module.css';

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles['group']} aria-label={title}>
      <Heading>{title}</Heading>
      {children}
    </section>
  );
}

function Line({ icon: I, lead, children, quiet, onClick }: { icon?: LucideIcon; lead?: ReactNode; children: string; quiet?: boolean; onClick?: (() => void) | undefined }) {
  return (
    <Row lead={lead ?? (I && <I size={15} strokeWidth={1.75} />)} onClick={onClick} disabled={!onClick} className={quiet ? styles['quiet'] : styles['static']} title={children}>
      {children}
    </Row>
  );
}

const firstLine = (text: string) => text.split('\n').find((l) => l.trim())?.trim() ?? '';

/**
 * 停靠栏 · 岗位概况：边聊边瞟一眼的信息（只读），行点了开岗位设置对应分区。
 * 和 CSS 版同一个结构：没有标题行（开关靠右边细栏的图标），小节名 + 一列“图标 + 值”的行，段与段之间同样的距离。
 */
export function RolePanel({ view, status, task }: { view: RolePanelView; status: AgentStatus; task?: AssignmentDetailView | undefined }) {
  const act = useActions();
  const edit = (section: RoleSection) => (view.worker && section !== 'wakes' ? undefined : () => act?.roleSettings(section));
  const agent = view.agent;
  // 存的是精确型号：写 Agent 的叫法（Opus 5.5），问不到模型表时照存的写
  const model = findModel(useAgentModels(agent?.driverId), agent?.model);
  if (view.missing) return <div className={styles['panel']}>无法读取岗位</div>;
  const engine = agent?.driverId
    ? [harnessName(agent.driverId), model?.name ?? (agent.model || 'Agent 默认模型'), ...(agent.reasoningEffort ? [`思考${effortName(agent.reasoningEffort)}`] : [])].join(' · ')
    : '未连接';
  const brief = task && !task.none ? firstLine(task.brief) : '';
  const delivered = task && !task.none ? task.deliveries.length : 0;
  return (
    <div className={styles['panel']}>
      <Group title="当前">
        {/* 状态不写字（老板 2026-12-07：“谁的状态也不应该写汉字”）：手上这件事前面那个图形就是他现在的状态 */}
        <Line lead={<StatusMark status={status} label={statusLabel[status]} size={12} />} quiet={!brief} onClick={brief ? () => act?.dock('assignment') : undefined}>
          {brief || '暂无任务'}
        </Line>
        {delivered > 0 && (
          <Line icon={PackageCheck} onClick={() => act?.dock('assignment')}>
            {`已交付 ${delivered} 次`}
          </Line>
        )}
        {/* 这一轮正在跑的子 Agent：能单个停下；还没分到编号的停不了 */}
        {view.subagents.map((x) => (
          <div key={x.key} className={styles['subagent']}>
            <Bot size={15} strokeWidth={1.75} />
            <span className={styles['subName']}>子 Agent</span>
            <span className={styles['subLabel']}>{x.label}</span>
            {x.id && act && <Button onClick={() => x.id && act.engine({ kind: 'role.stopSubagent', roleId: view.roleId, subagentId: x.id })}>停止</Button>}
          </div>
        ))}
      </Group>
      {!view.worker && (
        <Group title="工作目录">
          <Line icon={Bot} quiet={!agent?.driverId} onClick={edit('agent')}>
            {engine}
          </Line>
          <Line icon={FolderOpen} quiet={!view.workdir} onClick={edit('folders')}>
            {view.workdir ?? '未设置'}
          </Line>
          {view.business && (
            <Line icon={BriefcaseBusiness} onClick={act && view.businessId ? () => act.business({ id: view.businessId, section: 'basics' }) : undefined}>
              {view.business}
            </Line>
          )}
        </Group>
      )}
      <Group title="定时">
        {view.errors.wakes && (
          <Line icon={Clock} quiet>
            {view.errors.wakes}
          </Line>
        )}
        {!view.errors.wakes && view.wakes.length === 0 && (
          <Line icon={Clock} quiet onClick={edit('wakes')}>
            暂无定时
          </Line>
        )}
        {view.wakes.map((x) => (
          <Line key={x.id} icon={Clock} quiet={!x.active} onClick={edit('wakes')}>
            {`${x.time} ${x.repeat} ${x.prompt}`}
          </Line>
        ))}
      </Group>
      {!view.worker && (
        <Group title="技能">
          {view.skills.length === 0 && (
            <Line icon={Puzzle} quiet onClick={edit('skills')}>
              暂无技能
            </Line>
          )}
          {view.skills.map((k) => (
            <Line key={k} icon={Puzzle} onClick={edit('skills')}>
              {k}
            </Line>
          ))}
        </Group>
      )}
    </div>
  );
}

/** 停靠栏 · 任务：谁接的 → 派了什么 → 交了几次货（和 CSS 版同一个结构：28 高的标题行带“⋯”和关上，下面一段一段往下排） */
export function AssignmentPanel({ detail }: { detail: AssignmentDetailView }) {
  const act = useActions();
  const menu = useAssignmentMenu(detail);
  return (
    <div className={styles['detail']}>
      <div className={styles['detailHead']}>
        <span className={styles['panelTitle']}>{detail.none || detail.status === 'withdrawn' ? '任务' : detail.claimant || '待认领'}</span>
        {menu.button}
        <IconButton icon={X} label="关闭" onClick={() => act?.dock(false)} />
      </div>
      {menu.layer}
      {detail.status === 'withdrawn' && <span className={styles['caption']}>已撤回</span>}
      {detail.blocked && <span className={styles['blocked']}>{detail.blocked}</span>}
      <p className={styles['brief']}>{detail.none ? '暂无任务' : detail.brief}</p>
      {!detail.none && <span className={styles['caption']}>{`已交付 ${detail.deliveries.length} 次`}</span>}
      {!detail.none && (
        <div>
          {detail.deliveries.map((d) => (
            <Row
              key={d.id}
              lead={d.pullRequest !== undefined ? <GitPullRequest size={15} strokeWidth={1.75} /> : <PackageCheck size={15} strokeWidth={1.75} />}
              meta={d.pullRequest !== undefined ? `#${d.pullRequest}` : d.commit}
              className={styles['static']}
              disabled
            >
              {d.text}
            </Row>
          ))}
        </div>
      )}
    </div>
  );
}
