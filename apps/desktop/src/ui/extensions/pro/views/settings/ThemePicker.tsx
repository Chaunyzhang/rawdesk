import { motion } from 'motion/react';
import type { ThemeMode } from '../../../../shared/appearance/index.js';
import { snappy } from '../../ui/springs.js';
import styles from './ThemePicker.module.css';

/** 一张小预览：桌面底 + 一扇窗（左边一条侧栏、右边两行字） */
function Window() {
  return (
    <span className={styles['win']}>
      <i className={styles['side']} />
      <i className={styles['line']} />
      <i className={styles['line']} data-short />
    </span>
  );
}

/**
 * 外观 › 深浅：三张小窗口预览（跟随系统 / 浅色 / 深色），下面写名字，照 macOS 系统设置 › 外观。
 * 跟随系统那张左上浅、右下深；选中的那张外面一道主题色的环，环用弹簧从一张滑到另一张。
 */
export function ThemePicker({ value, options, onChange }: { value: ThemeMode; options: readonly { value: ThemeMode; label: string }[]; onChange: (v: ThemeMode) => void }) {
  return (
    <div role="radiogroup" aria-label="深浅" className={styles['group']}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} className={styles['option']} onClick={() => onChange(o.value)}>
          <span className={styles['frame']}>
            {o.value === value && <motion.i layoutId="theme-ring" className={styles['ring']} transition={snappy} />}
            <span className={styles['preview']} data-mode={o.value}>
            {o.value === 'system' ? (
              <>
                <span className={styles['half']} data-mode="light">
                  <Window />
                </span>
                <span className={styles['half']} data-mode="dark">
                  <Window />
                </span>
              </>
            ) : (
              <Window />
            )}
            </span>
          </span>
          <span className={styles['name']}>{o.label}</span>
        </button>
      ))}
    </div>
  );
}
