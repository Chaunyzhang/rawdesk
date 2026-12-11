import styles from './Switch.module.css';

/** 开关：一项设置的开 / 关，立即生效（照 UI 实验设置页）。名字由 label 给读屏，旁边的文字是给眼睛看的。 */
export function Switch({ checked, label, onChange }: { checked: boolean; label: string; onChange?: (next: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={styles['switch']}
      onClick={() => onChange?.(!checked)}
    >
      <span className={styles['thumb']} />
    </button>
  );
}
