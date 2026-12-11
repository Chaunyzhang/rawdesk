import { AnimatePresence, motion } from 'motion/react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import type { AgentStatus } from '../../../features/desk/index.js';
import { fade, sheet, snappy } from './springs.js';
import styles from './parts.module.css';

/** 干活那一圈：尾巴淡、头亮，三段接起来顺时针转（照架构图卡片上那一圈的明暗） */
const comet = (
  <g className={styles['spin']}>
    <circle r=".74" pathLength={100} className={styles['arc']} />
    <circle r=".74" pathLength={100} className={styles['arc']} strokeDasharray="14 86" opacity={0.35} />
    <circle r=".74" pathLength={100} className={styles['arc']} strokeDasharray="12 88" strokeDashoffset={-14} opacity={0.65} />
    <circle r=".74" pathLength={100} className={styles['arc']} strokeDasharray="12 88" strokeDashoffset={-26} />
  </g>
);

const markShape: Record<AgentStatus, ReactNode> = {
  running: comet,
  waiting: (
    <>
      <circle r=".46" />
      <circle r=".72" className={styles['halo']} />
    </>
  ),
  blocked: <circle r=".46" />,
  attention: <path fillRule="evenodd" d="M0-.8A.8.8 0 1 1 0 .8A.8.8 0 1 1 0-.8ZM-.09-.38H.09V.14H-.09ZM0 .28A.1.1 0 1 1 0 .48A.1.1 0 1 1 0 .28Z" />,
  paused: (
    <>
      <rect x="-.37" y="-.5" width=".22" height="1" rx=".05" />
      <rect x=".15" y="-.5" width=".22" height="1" rx=".05" />
    </>
  ),
  idle: <circle r=".56" className={styles['ring']} />,
};

/**
 * 岗位状态的图形（老板 2026-12-07：“谁的状态也不应该写汉字”“完全可以通过一个动画的形式去表现它”）。
 * 和架构图卡片右端那个图形同一套（views/org/scene.ts 的 ICON_FS）：干活 = 一圈光在转、等你 = 琥珀色的点外面一圈在呼吸、
 * 在等 = 淡一半的蓝点、待核对 = 红点里一个感叹号、暂停 = 两竖、空闲 = 空心圈。不写字，label 只给读屏。
 */
export function StatusMark({ status, label, size = 10 }: { status: AgentStatus; label?: string | undefined; size?: number }) {
  return (
    <svg
      className={styles['mark']}
      data-status={status}
      width={size}
      height={size}
      viewBox="-1 -1 2 2"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {markShape[status]}
    </svg>
  );
}

export function Count({ n, strong }: { n: number; strong?: boolean }) {
  return (
    <span className={styles['count']} data-strong={strong || undefined}>
      {n}
    </span>
  );
}

export function Tag({ children, tone }: { children: ReactNode; tone?: 'attn' | 'err' | 'work' | 'ok' }) {
  return (
    <span className={styles['tag']} data-tone={tone}>
      {children}
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className={styles['kbd']}>{children}</kbd>;
}

export function Heading({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className={styles['heading']}>
      <span>{children}</span>
      {aside}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className={styles['empty']}>{children}</div>;
}

/**
 * 一行：图标列 + 名字 + 右边一点信息。current 时垫一片实底；同一组里的行传同一个 group，
 * 选中块就在组内用弹簧滑过去（motion 的 layoutId），不是闪一下换位置。
 */
export function Row({
  lead,
  children,
  meta,
  current,
  group,
  className,
  action,
  active,
  pin,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { lead?: ReactNode; meta?: ReactNode; current?: boolean; group?: string; action?: ReactNode; active?: boolean; pin?: boolean }) {
  const row = (
    <button type="button" className={[styles['row'], className].filter(Boolean).join(' ')} aria-current={current ? 'page' : undefined} {...rest}>
      {current && (group ? <motion.i layoutId={`row-${group}`} className={styles['sel']} transition={snappy} /> : <i className={styles['sel']} />)}
      {lead !== undefined && <span className={styles['lead']}>{lead}</span>}
      <span className={styles['label']}>{children}</span>
      {meta !== undefined && <span className={styles['meta']}>{meta}</span>}
    </button>
  );
  if (action === undefined) return row;
  // 行上的“⋯”：悬停（或菜单开着）时露出来，盖在右边的标记上；按钮不能套按钮，所以放在行旁边、叠上去。
  // pin：一直露着（业务二级页里业务行上的“‹ 返回”），行里的字给它让出位置
  return (
    <div className={styles['rowWrap']} data-active={active || undefined} data-pin={pin || undefined}>
      {row}
      <span className={styles['rowAction']}>{action}</span>
    </div>
  );
}

/** 提示条：从底下浮上来，几秒后自己走（何时消失由数据层的 notice 决定） */
export function Toast({ text, tone = 'info' }: { text: string | undefined; tone?: 'info' | 'error' }) {
  return (
    <AnimatePresence>
      {text && (
        <motion.div
          key={text}
          role="status"
          className={styles['toast']}
          data-tone={tone}
          initial={{ opacity: 0, y: 12, x: '-50%', scale: 0.98 }}
          animate={{ opacity: 1, y: 0, x: '-50%', scale: 1, transition: sheet }}
          exit={{ opacity: 0, y: 6, x: '-50%', transition: fade }}
        >
          {tone === 'error' && <i className={styles['dot']} />}
          {text}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
