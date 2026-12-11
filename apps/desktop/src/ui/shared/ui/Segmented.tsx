import styles from './Segmented.module.css';

interface Props<V extends string> {
  /** 2–4 个选项（LAY-7） */
  options: readonly { value: V; label: string }[];
  value: V;
  onChange?: (value: V) => void;
  label: string;
}

/** 分段切换：同一组视图之间切换。胶囊轨道，选中 = 轨道里一片平的白片，几何不变（真半圆两头，不套超椭圆）。 */
export function Segmented<V extends string>({ options, value, onChange, label }: Props<V>) {
  return (
    <div role="radiogroup" aria-label={label} className={styles['group']}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          className={styles['option']}
          onClick={() => onChange?.(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
