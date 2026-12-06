import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Icon } from './Icon.js';
import corner from './corner.module.css';
import styles from './Tag.module.css';

/**
 * 短标记：不可逆、已批准这类状态词。不可点。
 * size md：设置行里的小标签（业务工作目录的“首选”），高 22、输入框底（tone field），和行里 28 高的按钮放在一起不显得小（和 Pro 对齐，2026-12-06）。
 */
export function Tag({ tone = 'neutral', size = 'sm', icon, children }: { tone?: 'neutral' | 'field' | 'warning' | 'danger'; size?: 'sm' | 'md'; icon?: LucideIcon; children: ReactNode }) {
  return (
    <span className={`${styles['tag']} ${styles[tone]} ${size === 'md' ? styles['md'] : ''} ${corner['pill']}`}>
      {icon && <Icon icon={icon} />}
      {children}
    </span>
  );
}
