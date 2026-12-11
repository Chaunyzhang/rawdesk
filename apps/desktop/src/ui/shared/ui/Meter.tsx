import styles from './Meter.module.css';

/** 用量条：凹槽底，填充按比例；到八成换警示色，用超了换危险色 */
export function Meter({ value, max, label }: { value: number; max: number; label: string }) {
  const ratio = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  const tone = max > 0 && value >= max ? 'over' : ratio >= 0.8 ? 'near' : 'ok';
  return (
    <span role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} className={styles['track']}>
      <span className={`${styles['fill']} ${styles[tone]}`} style={{ inlineSize: `${ratio * 100}%` }} />
    </span>
  );
}
