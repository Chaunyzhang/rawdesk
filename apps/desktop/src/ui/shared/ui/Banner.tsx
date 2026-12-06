import { X, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { IconButton } from './Button.js';
import { Icon } from './Icon.js';
import styles from './Banner.module.css';

/**
 * 横幅：一条系统提醒（老板 2026-12-06：“它就是一个提醒，那你做一个横幅卡片就好了”；“要想这个东西需要什么，而不是有什么能加上去”）。
 * 一行：种类图标（警示色）、粗体标题（现在是什么状态）、灰一档的后果，有能做的一步才给按钮，最右“关上提醒”。role=status，读屏会念出来。
 * card：窗口右下角的卡（全局提醒）：同样的东西，标题和后果上下两行，带浮层投影。
 */
export function Banner({ icon, title, detail, action, onClose, card }: { icon: LucideIcon; title: string; detail?: string | undefined; action?: ReactNode; onClose: () => void; card?: boolean }) {
  return (
    <div role="status" className={card ? `${styles['banner']} ${styles['card']}` : styles['banner']}>
      <span className={styles['mark']}>
        <Icon icon={icon} tone="warning" />
      </span>
      <span className={styles['text']}>
        <span className={styles['title']}>{title}</span>
        {detail && <span className={styles['detail']}>{detail}</span>}
      </span>
      {action}
      <IconButton icon={X} label="关上提醒" size="sm" onClick={onClose} />
    </div>
  );
}
