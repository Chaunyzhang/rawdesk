import type { CSSProperties } from 'react';
import styles from './Swatches.module.css';

interface Props<V extends string> {
  /** color 是 CSS 颜色，用 token 变量（比如 var(--color-swatch-purple)） */
  options: readonly { value: V; label: string; color: string }[];
  value: V;
  onChange?: (value: V) => void;
  label: string;
}

/** 色块单选：一排圆色块（照 macOS 外观设置的强调色），选中的外面一道环；每个色块带颜色名（读屏和悬停提示）。 */
export function Swatches<V extends string>({ options, value, onChange, label }: Props<V>) {
  return (
    <div role="radiogroup" aria-label={label} className={styles['group']}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          aria-label={option.label}
          title={option.label}
          className={styles['swatch']}
          style={{ '--swatch-color': option.color } as CSSProperties}
          onClick={() => onChange?.(option.value)}
        />
      ))}
    </div>
  );
}
