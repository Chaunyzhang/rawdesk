import styles from './Placeholder.module.css';

type Shape = 'line' | 'title' | 'control' | 'dot' | 'avatar' | 'bar' | 'block' | 'pill' | 'circle';

interface Props {
  shape?: Shape;
  /** 宽度：按真实内容的字数给（1 字 ≈ 1em），超过容器时收在 100% */
  chars?: number;
  /** block 的高度：几行正文高 */
  lines?: number;
  /** 撑满所在格子 */
  fill?: boolean;
  /** 条目标记：所在槽位检查它不被截断 */
  item?: boolean;
}

/** 灰盒占位块：第 2 批用它表示“这里放什么、多大”，第 3 批换成真实部件。 */
export function Placeholder({ shape = 'line', chars, lines, fill, item }: Props) {
  const style = {
    ...(chars !== undefined && !fill ? { width: `${chars}em` } : {}),
    ...(lines !== undefined ? { height: `calc(var(--layout-line) * ${lines})` } : {}),
  };
  return (
    <span
      className={[styles['ph'], styles[shape], fill ? styles['fill'] : ''].filter(Boolean).join(' ')}
      style={style}
      data-ui-item={item ? '' : undefined}
      aria-hidden="true"
    />
  );
}

/** 一段文字：按字数折成几行灰条，最后一行短一些。perLine = 这个槽位一行放几个字。 */
export function TextBlock({ chars, perLine, item }: { chars: number; perLine: number; item?: boolean }) {
  const lines = Math.max(1, Math.ceil(chars / perLine));
  const last = chars - (lines - 1) * perLine;
  return (
    <span
      className={styles['text']}
      style={{ width: `${Math.min(chars, perLine)}em` }}
      data-ui-item={item ? '' : undefined}
      aria-hidden="true"
    >
      {Array.from({ length: lines }, (_, i) => (
        <Placeholder key={i} chars={i === lines - 1 ? last : perLine} />
      ))}
    </span>
  );
}
