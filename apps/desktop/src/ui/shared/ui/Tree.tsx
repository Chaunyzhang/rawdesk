import { Children, type ReactNode } from 'react';
import styles from './Tree.module.css';

/**
 * 组织树：上下级之间画 1px 连线（参考 Microsoft 365 组织结构图）。
 * 父节点正下方一根竖线落到一条横线上，横线再分出竖线落到每个子节点；只有一个子节点时就是一根竖线。
 * 连线只在这里画，页面只摆节点（COMP-2）。
 */
export function Tree({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ul className={styles['tree']} aria-label={label}>
      {children}
    </ul>
  );
}

/** 树上的一个节点：node 是它自己，children 是它的下级（各自也是 TreeItem） */
export function TreeItem({ node, children }: { node: ReactNode; children?: ReactNode }) {
  const kids = Children.toArray(children);
  return (
    <li className={styles['item']}>
      {node}
      {kids.length > 0 && <ul className={styles['children']}>{kids}</ul>}
    </li>
  );
}
