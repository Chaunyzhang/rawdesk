import type { ElementType, ReactNode } from 'react';
import styles from './Text.module.css';

export type TextRole = 'caption' | 'secondary' | 'body' | 'item' | 'reading' | 'heading' | 'title' | 'page' | 'group' | 'figure' | 'brand';
export type TextTone = 'primary' | 'secondary' | 'tertiary' | 'disabled' | 'accent' | 'success' | 'warning' | 'danger';

interface Props {
  /** 字号角色：每个角色固定字号 + 行高 + 字重（VIS-4） */
  role?: TextRole;
  tone?: TextTone;
  as?: ElementType;
  /** 一行放不下时截断 */
  truncate?: boolean;
  /** 数字等宽（金额、计数、时间） */
  numeric?: boolean;
  children: ReactNode;
}

/** 所有文字都经它：页面层不写字号、颜色。 */
export function Text({ role = 'body', tone = 'primary', as: Tag = 'span', truncate, numeric, children }: Props) {
  const names = [styles['text'], styles[role], styles[`tone-${tone}`], truncate && styles['truncate'], numeric && styles['numeric']];
  return <Tag className={names.filter(Boolean).join(' ')}>{children}</Tag>;
}
