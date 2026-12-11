import type { Transition } from 'motion/react';

/**
 * Pro 的几种运动手感（motion 的弹簧）。和 core/spring.ts 的物理弹簧同一种语言：有质量、会冲过头一点、停得干净。
 * 界面里所有位移、缩放都从这里取，不各写各的。
 */

/** 小东西：选中块、开关的钮、计数换数 */
export const snappy: Transition = { type: 'spring', stiffness: 520, damping: 38, mass: 0.7 };

/** 面板和弹层：进来略带惯性，不弹跳 */
export const sheet: Transition = { type: 'spring', stiffness: 380, damping: 36, mass: 0.9 };

/** 整页切换、大块内容：慢一点、稳 */
export const settle: Transition = { type: 'spring', stiffness: 220, damping: 30, mass: 1 };

/**
 * 发出去的气泡（照 iMessage 发送）：从输入框那边吹出来，往上落到位，形状先变一下再定住。
 * 高先鼓起来、宽慢半拍追上，两个都冲过头一点再回弹，看着像吹出来的泡泡；落稳了右下角才收尖，成气泡的样子。
 */
export const blow = {
  rise: { type: 'spring', stiffness: 320, damping: 26, mass: 1 },
  tall: { type: 'spring', stiffness: 460, damping: 15, mass: 0.8 },
  wide: { type: 'spring', stiffness: 260, damping: 13, mass: 0.8, delay: 0.04 },
  tail: { type: 'spring', stiffness: 380, damping: 30, mass: 1, delay: 0.2 },
} satisfies Record<string, Transition>;

/** 只改透明度时用：不用弹簧 */
export const fade: Transition = { duration: 0.16, ease: [0.2, 0.8, 0.2, 1] };

/** 统计图 DOM 那一半（比例条、排行条）用的弹簧：和画布上的物理弹簧同一组参数（core/spring.ts 的 K） */
export const phys = {
  settle: { type: 'spring', stiffness: 150, damping: 17, mass: 1 },
  touch: { type: 'spring', stiffness: 520, damping: 36, mass: 1 },
  cell: { type: 'spring', stiffness: 420, damping: 20, mass: 1 },
} satisfies Record<string, Transition>;
