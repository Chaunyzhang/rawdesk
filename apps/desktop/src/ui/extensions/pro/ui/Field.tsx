import { useState, type ReactNode } from 'react';
import styles from './Field.module.css';

/**
 * 一项表单，照 Agent 产品的设置行：名字在左（提示写在名字下面一行小字），控件靠最右；错误写在控件下面。
 * 控件列固定宽度、靠右，几行的输入框左右边都对齐；下拉按自己的宽度贴右边。
 * stacked（或里面是多行文本框）时名字在上一行、控件占满整宽。
 * group：控件是按钮、分段选择这类（不是输入框）时用。外面不能是 <label>——按钮也算可标注的控件，整行字会变成按钮的名字、点名字会按下它；改成一组（role=group，读屏念名字）。
 */
export function Field({ label, hint, error, stacked, group, children }: { label: string; hint?: string | undefined; error?: string | undefined; stacked?: boolean; group?: boolean; children: ReactNode }) {
  const Box = group ? 'div' : 'label';
  return (
    <Box className={styles['field']} data-stacked={stacked || undefined} {...(group ? { role: 'group', 'aria-label': label } : {})}>
      <span className={styles['text']}>
        <span className={styles['label']}>{label}</span>
        {hint && !error && <span className={styles['hint']}>{hint}</span>}
      </span>
      <span className={styles['control']}>
        {children}
        {error && <span className={styles['error']}>{error}</span>}
      </span>
    </Box>
  );
}

/** 点提交才检查：缺什么就地标出来，不把按钮变灰 */
export function useCheck() {
  const [tried, setTried] = useState(false);
  return {
    show: (problem: string | undefined) => (tried ? problem : undefined),
    submit: (problems: (string | undefined)[], go: () => void) => {
      setTried(true);
      if (problems.every((p) => !p)) {
        go();
        setTried(false);
      }
    },
  };
}
