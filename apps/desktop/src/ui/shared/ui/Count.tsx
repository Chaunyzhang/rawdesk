import styles from './Count.module.css';

/** 计数：超过 99 显示 99+。attention = 有事在等老板。 */
export function Count({ value, attention }: { value: number; attention?: boolean }) {
  return (
    <span className={[styles['count'], attention && styles['attention']].filter(Boolean).join(' ')}>
      {value > 99 ? '99+' : value}
    </span>
  );
}
