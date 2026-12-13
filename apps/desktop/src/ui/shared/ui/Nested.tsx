import type { ReactNode } from 'react';
import styles from './Nested.module.css';

/** 挂在上一行下面的一段（子代理的只读记录、展开的思考）：左边一道细线往里缩一格，竖着排，说的话用次要字 */
export function Nested({ children }: { children: ReactNode }) {
  return <div className={styles['nested']}>{children}</div>;
}

/** Nested 里一段照正文排的话（次要字号、次要色） */
export function NestedSpeech({ children }: { children: ReactNode }) {
  return <div className={styles['speech']}>{children}</div>;
}
