import { motion } from 'motion/react';
import type { CSSProperties } from 'react';
import { snappy } from './springs.js';
import styles from './swatches.module.css';

/**
 * 色块单选（设置 › 外观 › 主题色）：一排圆色块，直径 20、间距 8（和 CSS 版同样大小、同一个位置）。
 * 色块是平涂的圆（只有一圈很淡的内描边）；选中的那一圈环用弹簧从一个滑到另一个。
 */
export function Swatches<V extends string>({ options, value, onChange, label }: { options: readonly { value: V; label: string; color: string }[]; value: V; onChange: (value: V) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className={styles['group']}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          aria-label={o.label}
          title={o.label}
          className={styles['swatch']}
          style={{ '--p-swatch': o.color } as CSSProperties}
          onClick={() => onChange(o.value)}
        >
          {o.value === value && <motion.i layoutId={`swatch-${label}`} className={styles['ring']} transition={snappy} />}
        </button>
      ))}
    </div>
  );
}
