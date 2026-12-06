import { Text } from './Text.js';
import styles from './ThemeTiles.module.css';

export type TileLook = 'light' | 'dark' | 'split';

interface Props<V extends string> {
  /** look：这张小窗画成浅色、深色，还是斜着一半一半（跟随系统） */
  options: readonly { value: V; label: string; look: TileLook }[];
  value: V;
  onChange?: (value: V) => void;
  label: string;
}

/** 小窗里的一扇窗：底、侧栏、两行字、一小条主题色 */
function Window({ look, lower }: { look: 'light' | 'dark'; lower?: boolean }) {
  return (
    <span className={lower ? `${styles['window']} ${styles['lower']}` : styles['window']} data-look={look}>
      <span className={styles['side']} />
      <span className={styles['line']} />
      <span className={`${styles['line']} ${styles['short']}`} />
      <span className={styles['accent']} />
    </span>
  );
}

/**
 * 深浅单选：一排 64×42 的小窗预览，名字在下（照 macOS 外观设置，2026-12-06）。
 * 跟随系统那张斜着分开：左上浅、右下深；选中的外面隔 2px 一道 2px 主题色的环。
 */
export function ThemeTiles<V extends string>({ options, value, onChange, label }: Props<V>) {
  return (
    <div role="radiogroup" aria-label={label} className={styles['group']}>
      {options.map((option) => {
        const checked = option.value === value;
        return (
          <button key={option.value} type="button" role="radio" aria-checked={checked} className={styles['option']} onClick={() => onChange?.(option.value)}>
            <span className={styles['tile']} aria-hidden="true">
              {option.look === 'dark' ? <Window look="dark" /> : <Window look="light" />}
              {option.look === 'split' && <Window look="dark" lower />}
            </span>
            <Text role="caption" tone={checked ? 'primary' : 'secondary'}>{option.label}</Text>
          </button>
        );
      })}
    </div>
  );
}
