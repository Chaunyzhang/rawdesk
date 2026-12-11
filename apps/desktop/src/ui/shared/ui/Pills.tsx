import corner from './corner.module.css';
import styles from './Pills.module.css';

interface Props<V extends string> {
  /** 2–4 个选项（LAY-7）；count 是浅灰的数字，0 或不给就不写 */
  options: readonly { value: V; label: string; count?: number }[];
  value: V;
  onChange?: (value: V) => void;
  label: string;
}

/** 药丸切换：列表栏顶上切换看哪一类（照抄 Linear 收件箱的 Priority / Other）。选中垫选中底色，没选中的不垫、悬停垫浅底。 */
export function Pills<V extends string>({ options, value, onChange, label }: Props<V>) {
  return (
    <div role="radiogroup" aria-label={label} className={styles['group']}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          className={`${styles['pill']} ${corner['continuous']}`}
          onClick={() => onChange?.(option.value)}
        >
          {option.label}
          {option.count ? <span className={styles['count']}>{option.count}</span> : null}
        </button>
      ))}
    </div>
  );
}
