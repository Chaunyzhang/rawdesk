import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Icon } from './Icon.js';
import styles from './EmptyState.module.css';

/** 空态（LAY-5）：图标 + 一句标准文案 + 至多一个动作。四类空态的文案在第 5 批定。 */
export function EmptyState({ icon, title, action }: { icon: LucideIcon; title: string; action?: ReactNode }) {
  return (
    <div className={styles['empty']}>
      <span className={styles['icon']}>
        <Icon icon={icon} size="md" />
      </span>
      <p className={styles['title']}>{title}</p>
      {action}
    </div>
  );
}
