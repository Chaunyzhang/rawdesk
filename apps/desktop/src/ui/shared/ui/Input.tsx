import type { InputHTMLAttributes } from 'react';
import styles from './Input.module.css';

interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'style' | 'size'> {
  label: string;
}

/** 单行输入：凹槽底、控件圆角、控件高；给 list 就带常用值提示（原生 datalist） */
export function Input({ label, type = 'text', ...rest }: Props) {
  return <input aria-label={label} type={type} className={styles['input']} {...rest} />;
}
