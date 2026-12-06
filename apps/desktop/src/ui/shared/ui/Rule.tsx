import styles from './Rule.module.css';

/**
 * 一道很淡的横线，两头缩进、不贯穿。全站不画分隔线，只有老板点名的地方用它（侧栏“设置”上面，2026-12-04）。
 */
export function Rule() {
  return <hr className={styles['rule']} />;
}
