import { StatusDot, statusNames, type AgentStatus } from './StatusDot.js';
import styles from './StatusLegend.module.css';

/** 图例的顺序：先干活的，再要老板管的，最后停着的 */
const order: readonly AgentStatus[] = ['running', 'blocked', 'waiting', 'attention', 'paused', 'idle'];

/**
 * 状态图例（架构页页头右边，老板 2026-12-06 经 Pro 会话转来）：一排“● 名字 数量”，说明画布上的状态点各是什么、各有几个。
 * 不是按钮、点不了；数量为 0 的不出，全是 0 时整个不出。圆点和侧栏同一种，名字 12 号三级色，数字主文字色、中等字重、等宽。
 */
export function StatusLegend({ counts }: { counts: Partial<Record<AgentStatus, number>> }) {
  const shown = order.filter((s) => (counts[s] ?? 0) > 0);
  if (!shown.length) return null;
  return (
    <ul className={styles['legend']} aria-label="岗位状态">
      {shown.map((s) => (
        <li key={s} className={styles['item']}>
          <span className={styles['mark']} aria-hidden="true">
            <StatusDot status={s} />
          </span>
          <span className={styles['name']}>
            {statusNames[s]} <span className={styles['count']}>{counts[s]}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
