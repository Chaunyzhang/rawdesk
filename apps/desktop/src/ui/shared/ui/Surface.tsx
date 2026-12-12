import type { ElementType, ReactNode } from 'react';
import corner from './corner.module.css';
import styles from './Surface.module.css';

export type SurfaceVariant = 'canvas' | 'panel' | 'recessed' | 'input' | 'overlay' | 'glass' | 'pane' | 'scrim' | 'bubble' | 'relay' | 'sunken' | 'rows' | 'stripe' | 'outline' | 'none';

interface Props {
  variant?: SurfaceVariant;
  /** 渲染成哪个元素：section、aside、main、nav…… */
  as?: ElementType;
  /** 固定外框名：数据多少都不变的区块标上，结构测试比对它（LAY-2） */
  frame?: string | undefined;
  /** 有容量上限的槽位：里面的条目标 data-ui-item，结构测试检查不被截断（LAY-1） */
  slot?: boolean;
  /** 一边一道细线（只配 canvas / sunken / none 这些没有投影的变体）：对话页展开的停靠栏左边（老板 2026-12-04） */
  edge?: 'left' | undefined;
  /** 这块是模态弹窗的外框：给它的名字，读屏认作弹窗（role="dialog"、aria-modal），底下的内容不可操作 */
  dialog?: string | undefined;
  /** 窗口顶上那一条里的区块：按住空白处可以拖动窗口（base.css 的 [data-drag]），里面的控件照常点 */
  drag?: boolean;
  /** 只放布局用的 class（页面层的 CSS Module） */
  className?: string | undefined;
  children?: ReactNode;
}

/** 区块载体：底布 / 面板 / 凹槽 / 输入框 / 浮层 / 玻璃 / 遮罩 / 气泡 / 下沉 / 卡片。边界方式见 Spec §4（色阶分层）。 */
export function Surface({ variant = 'panel', as: Tag = 'div', frame, slot, edge, dialog, drag, className, children }: Props) {
  return (
    <Tag
      className={[styles['surface'], styles[variant], edge && styles[`edge-${edge}`], corner['continuous'], className].filter(Boolean).join(' ')}
      data-ui-frame={frame}
      data-ui-slot={slot ? '' : undefined}
      data-drag={drag ? '' : undefined}
      {...(dialog ? { role: 'dialog', 'aria-modal': true, 'aria-label': dialog } : {})}
    >
      {children}
    </Tag>
  );
}
