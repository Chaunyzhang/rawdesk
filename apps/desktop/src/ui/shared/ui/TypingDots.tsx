import styles from './TypingDots.module.css';

/**
 * 三个依次起伏的点：模型收下了这轮的话、还没出声也没动手。只有动画、不写字（老板 2026-12-07：“换成纯动画”，和 Pro 同一做法），
 * “思考中”只给读屏念（role=status + aria-label）。
 * 一行，行高 24、宽随内容：三个 5px 的点，点间 4，在行里上下居中。
 * 点 1.2 秒一圈，每个错开 0.15 秒，最高处上移 3px、不透明度 0.35→1；少动效时点不动、不透明度 0.6。纯 CSS 动画，不用计时器。
 */
export function TypingDots({ label = '思考中' }: { label?: string }) {
  return (
    <span role="status" aria-label={label} className={styles['typing']}>
      <span className={styles['dot']} />
      <span className={styles['dot']} />
      <span className={styles['dot']} />
    </span>
  );
}
