import type { ReactNode } from 'react';
import { Surface } from './Surface.js';
import styles from './Field.module.css';

/** 输入框外壳：凹槽底，里面放 TextArea 和工具行；聚焦时整个外壳亮一圈，不另画第二层框（LAY-2）。 */
export function Field({ children, frame }: { children: ReactNode; frame?: string }) {
  return (
    <Surface variant="input" className={styles['field']} frame={frame}>
      {children}
    </Surface>
  );
}
