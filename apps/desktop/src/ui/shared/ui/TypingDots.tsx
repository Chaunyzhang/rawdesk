import { Text } from './Text.js';
import styles from './TypingDots.module.css';

/**
 * “思考中”加三个依次起伏的点：模型收下了这轮的话、还没出声也没动手（老板 2026-12-06：“三个点前面要加文字，比如说思考中”）。
 * 一行，行高 24、宽随内容：三级色 13 号字，后面隔 6 是三个 4px 的点（点间 3、整组下移 3，落在字的下半截像省略号）。
 * 点 1.2 秒一圈，每个错开 0.15 秒，最高处上移 3px、不透明度 0.35→1；少动效时点不动、不透明度 0.6。
 * 读屏直接念屏上的字（role=status，点 aria-hidden）。纯 CSS 动画，不用计时器。
 */
export function TypingDots({ label = '思考中' }: { label?: string }) {
  return (
    <span role="status" className={styles['typing']}>
      <Text role="secondary" tone="tertiary">{label}</Text>
      <span className={styles['dots']} aria-hidden="true">
        <span className={styles['dot']} />
        <span className={styles['dot']} />
        <span className={styles['dot']} />
      </span>
    </span>
  );
}
