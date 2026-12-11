import { ChevronDown } from 'lucide-react';
import type { MouseEvent, ReactNode } from 'react';
import { Icon } from './Icon.js';
import styles from './SectionLabel.module.css';

interface Props {
  children: ReactNode;
  trailing?: ReactNode;
  /** 给了 onToggle 就是能收起的组名：名字后面一个小箭头，点整行收起 / 展开（侧栏的业务组，照 Claude 桌面端的项目组名） */
  expanded?: boolean;
  onToggle?: () => void;
  /** 悬停（或菜单开着）时盖在行尾的一个按钮，例如组的“⋯”；平时显示 trailing（和 ListRow 的 action 同一列、同一种露法） */
  action?: ReactNode;
  /** 菜单开着：行尾按钮一直露着 */
  active?: boolean;
  /** 右键：和行尾按钮出同一个菜单 */
  onContextMenu?: (e: MouseEvent) => void;
}

/** 分组小标题：侧栏的业务组名、设置里的分组、架构页卡头。 */
export function SectionLabel({ children, trailing, expanded = true, onToggle, action, active, onContextMenu }: Props) {
  const end = action ? <span className={styles['trailing']}>{trailing}</span> : trailing;
  const label = onToggle ? (
    <button type="button" className={`${styles['label']} ${styles['toggle']}`} aria-expanded={expanded} onClick={onToggle} onContextMenu={onContextMenu}>
      <span className={styles['head']}>
        <span className={styles['text']}>{children}</span>
        <span className={expanded ? styles['chevron'] : `${styles['chevron']} ${styles['closed']}`}>
          <Icon icon={ChevronDown} size="xs" />
        </span>
      </span>
      {end}
    </button>
  ) : (
    <div className={styles['label']} onContextMenu={onContextMenu}>
      <span className={styles['text']}>{children}</span>
      {end}
    </div>
  );
  if (!action) return label;
  return (
    <div className={styles['wrap']} data-active={active ? '' : undefined}>
      {label}
      <span className={styles['action']}>{action}</span>
    </div>
  );
}
