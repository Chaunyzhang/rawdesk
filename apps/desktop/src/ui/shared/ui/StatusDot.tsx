import styles from './StatusDot.module.css';

/** 6 种状态（Spec §7：由接口的运行状态归类，规则在 features/desk/view.ts） */
export type AgentStatus = 'waiting' | 'attention' | 'running' | 'paused' | 'blocked' | 'idle';

/** 6 种状态的名字：状态点的读屏名、架构页页头的状态图例共用 */
export const statusNames: Record<AgentStatus, string> = {
  waiting: '等你',
  attention: '待核对',
  running: '在干活',
  paused: '暂停',
  blocked: '在等',
  idle: '空闲',
};

/**
 * Agent 状态点：在干活是稳定的蓝；在等（等别的岗位、等条件）是淡一半的蓝；等你是琥珀色、出现时慢慢呼吸 3 下后停住（全应用唯一会动的点）；
 * 待核对（某一步做没做成没有证据、换人卡住）是暗红；暂停是实心灰；空闲是空心圈。
 */
export function StatusDot({ status }: { status: AgentStatus }) {
  return <span className={`${styles['dot']} ${styles[status]}`} role="img" aria-label={statusNames[status]} />;
}
