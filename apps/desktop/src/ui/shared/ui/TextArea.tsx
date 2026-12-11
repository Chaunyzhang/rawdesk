import type { TextareaHTMLAttributes } from 'react';
import styles from './TextArea.module.css';

interface Props extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'className' | 'style'> {
  label: string;
  /** 自己带框（和单行输入框同边线、同内边距、同字号），放进表单里用；不带时放进输入框外壳 Field 里用 */
  framed?: boolean;
}

/** 多行输入：没有自己的外框，放进凹槽容器（输入框外壳）里用。随内容长高在第 4 批做。 */
export function TextArea({ label, rows = 1, framed, ...rest }: Props) {
  return <textarea aria-label={label} rows={rows} className={framed ? `${styles['input']} ${styles['framed']}` : styles['input']} {...rest} />;
}
