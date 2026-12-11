import styles from './TypingDots.module.css';

/**
 * 模型这会儿在干什么：前面几个字（“思考中”“正在运行命令”……，数据层 roundStatus 给），后面三个依次起伏的点。
 * 老板 2026-12-10：“三个点加载时期没显示状态，比如思考，命令等”。
 * 一行，行高 24、宽随内容：字是次要字号、三级字色；字和点隔 8，三个 5px 的点，点间 4，在行里上下居中。
 * 点 1.2 秒一圈，每个错开 0.15 秒，最高处上移 3px、不透明度 0.35→1；少动效时点不动、不透明度 0.6。纯 CSS 动画，不用计时器。
 * 整行是 role=status，字变了读屏会念。
 */
export function TypingDots({ text }: { text: string }) {
  return (
    <span role="status" className={styles['typing']}>
      <span className={styles['text']}>{text}</span>
      <span className={styles['dots']} aria-hidden="true">
        <span className={styles['dot']} />
        <span className={styles['dot']} />
        <span className={styles['dot']} />
      </span>
    </span>
  );
}
