import type { ButtonHTMLAttributes, ReactNode } from 'react';
import styles from './RowButton.module.css';

interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'style'> {
  children: ReactNode;
}

/**
 * 能点的整行（派单打开接单岗位的对话、子代理展开记录）：平时和别的行一样，悬停有底（IX-5）。
 * 悬停的底往两边各多出一格，字和图标跟别的行对齐。行内排版（间距、高度）由页面的 className 给。
 * 展开类的行带 aria-expanded，里面的 RowChevron 跟着转。
 */
export function RowButton({ children, className, type = 'button', ...rest }: Props) {
  return (
    <button type={type} className={[styles['row'], className].filter(Boolean).join(' ')} {...rest}>
      {children}
    </button>
  );
}

/** 展开箭头：放在 RowButton 里，展开时转 90 度 */
export function RowChevron({ children }: { children: ReactNode }) {
  return <span className={styles['chev']}>{children}</span>;
}
