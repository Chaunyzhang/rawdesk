import type { MouseEvent, ReactNode } from 'react';
import corner from './corner.module.css';
import styles from './ListRow.module.css';

interface Props {
  /** 行首：状态点、图标 */
  leading?: ReactNode;
  children: ReactNode;
  /** 行尾：计数、标记 */
  trailing?: ReactNode;
  /** 选中：软底（Manifest selection_grammar 的 soft-fill） */
  selected?: boolean;
  /** 当前页（导航行） */
  current?: boolean;
  onClick?: () => void;
  /** 结构测试用：这一行是有容量槽位里的条目 */
  item?: boolean;
  /** 可收起的组头：当前是否展开（aria-expanded） */
  expanded?: boolean;
  /** 悬停（或菜单开着）时盖在行尾的一个按钮，例如“⋯”（参考 ChatGPT 侧栏的对话行）；平时显示 trailing */
  action?: ReactNode;
  /** 行尾按钮一直露着：菜单开着时；或者这个按钮本来就要一直在（侧栏业务二级页里业务行上的“返回”） */
  active?: boolean;
  /** 右键：和 action 出同一个菜单 */
  onContextMenu?: (e: MouseEvent) => void;
}

/** 列表行：整行可点（IX-5 可点的看得出能点：悬停有底，选中有软底）。侧栏、设置分区、停靠栏列表共用。 */
export function ListRow({ leading, children, trailing, selected, current, onClick, item, expanded, action, active, onContextMenu }: Props) {
  const row = (
    <button
      type="button"
      className={`${styles['row']} ${corner['continuous']}`}
      aria-current={current ? 'page' : undefined}
      aria-pressed={selected}
      aria-expanded={expanded}
      data-ui-item={item ? '' : undefined}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      {leading && <span className={styles['leading']}>{leading}</span>}
      <span className={styles['main']}>{children}</span>
      {action ? <span className={styles['trailing']}>{trailing}</span> : trailing}
    </button>
  );
  if (!action) return row;
  return (
    <div className={styles['wrap']} data-active={active ? '' : undefined}>
      {row}
      <span className={styles['action']}>{action}</span>
    </div>
  );
}
