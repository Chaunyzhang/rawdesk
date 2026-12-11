import type { ReactNode } from 'react';
import { Text } from './Text.js';
import styles from './FormRow.module.css';

interface Props {
  label: string;
  /** 名字下面一行小字（老板 2026-12-06：提示写在名字下面） */
  hint?: ReactNode;
  /** 名字在上、控件占满整宽：多行文本框、窄栏里用 */
  stacked?: boolean;
  /** 这一栏缺什么（点过提交才给，见 useSubmit）：控件下面警示色一行，框变警示色 */
  error?: string | undefined;
  children: ReactNode;
}

/**
 * 表单一行，和设置行一个排法（老板 2026-12-06：“按钮和选项居然贴着标题走，不放在最右边”）：
 * 左边名字（14 号主文字色），提示在名字下面一行小字；右边控件列 360 宽、贴最右，窄的地方跟着缩。
 * 输入框占满这一列（几行的输入框左右边对齐）；弹出按钮、分段这些按自身宽度的贴这一列的右边。stacked 时名字在上、控件占满整宽。
 */
export function FormRow({ label, hint, stacked, error, children }: Props) {
  return (
    <div className={stacked ? `${styles['row']} ${styles['stacked']}` : styles['row']} {...(error ? { 'data-invalid': '' } : {})}>
      <span className={styles['label']}>
        <span className={styles['name']}>
          <Text tone="primary">{label}</Text>
        </span>
        {hint && <Text role="caption" tone="tertiary">{hint}</Text>}
      </span>
      <div className={styles['control']}>
        {children}
        {error && (
          <span role="alert" className={styles['note']}>
            <Text role="caption" tone="danger">{error}</Text>
          </span>
        )}
      </div>
    </div>
  );
}
