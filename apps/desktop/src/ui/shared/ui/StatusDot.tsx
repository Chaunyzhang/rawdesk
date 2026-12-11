import type { ReactNode } from 'react';
import styles from './StatusDot.module.css';

/** 6 种状态（Spec §7：由接口的运行状态归类，规则在 features/desk/view.ts） */
export type AgentStatus = 'waiting' | 'attention' | 'running' | 'paused' | 'blocked' | 'idle';

/** 6 种状态的叫法：只给读屏念。界面上谁的状态都不写字，只画图形（老板 2026-12-07：“谁的状态也不应该写汉字”） */
export const statusNames: Record<AgentStatus, string> = {
  waiting: '待处理',
  attention: '待核对',
  running: '运行中',
  paused: '已暂停',
  blocked: '等待中',
  idle: '空闲',
};

/** 每种状态一种图形，画在 16 × 16 的格子里；颜色由样式按状态给（currentColor），大小是 token `--dot` */
const shapes: Record<AgentStatus, ReactNode> = {
  // 在干活：一圈淡淡的轨道上一段亮弧，整个图形一直在转
  running: (
    <>
      <circle cx="8" cy="8" r="6" className={styles['track']} />
      <circle cx="8" cy="8" r="6" pathLength={100} strokeDasharray="28 72" className={styles['arc']} />
    </>
  ),
  // 等你：琥珀色的实心点，外面一圈在呼吸
  waiting: (
    <>
      <circle cx="8" cy="8" r="3.5" />
      <circle cx="8" cy="8" r="6.5" className={styles['halo']} />
    </>
  ),
  // 在等（等别的岗位交货、等条件满足）：淡一半的蓝点
  blocked: <circle cx="8" cy="8" r="3.5" />,
  // 待核对：红点里一个感叹号；感叹号镂空，深浅底上都清楚
  attention: <path fillRule="evenodd" d="M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1ZM7 3.8h2v5.6H7ZM8 10.5a1.2 1.2 0 1 0 0 2.4a1.2 1.2 0 1 0 0-2.4Z" />,
  // 暂停：两竖
  paused: (
    <>
      <rect x="3.5" y="3" width="3" height="10" rx="1" />
      <rect x="9.5" y="3" width="3" height="10" rx="1" />
    </>
  ),
  // 空闲：空心圈
  idle: <circle cx="8" cy="8" r="5" className={styles['ring']} />,
};

/**
 * 岗位状态的图形（老板 2026-12-07：“完全可以通过一个动画的形式去表现它”）：
 * 在干活 = 一圈光在转；等你 = 琥珀色的点外面一圈在呼吸；在等 = 淡一半的蓝点；待核对 = 红点里一个感叹号；暂停 = 两竖；空闲 = 空心圈。
 * 不配文字，状态名只放在读屏名里；label 换一句更具体的读屏说法（例如输入框工具行里的“有操作待核对”）。
 */
export function StatusDot({ status, label }: { status: AgentStatus; label?: string | undefined }) {
  return (
    <svg className={`${styles['mark']} ${styles[status]}`} viewBox="0 0 16 16" role="img" aria-label={label ?? statusNames[status]}>
      {shapes[status]}
    </svg>
  );
}
