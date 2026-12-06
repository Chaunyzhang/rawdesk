import type { LucideIcon } from 'lucide-react';
import styles from './Icon.module.css';

/** 图标只用 lucide 一个家族，一种线宽、两档尺寸（VIS-5；另有 xs 只给头像角标）。纯装饰，名字由所在控件的 aria-label 给。 */
export function Icon({ icon: Glyph, size = 'sm', tone }: { icon: LucideIcon; size?: 'xs' | 'sm' | 'md'; tone?: 'secondary' | 'warning' | 'danger' }) {
  return <Glyph className={[styles['icon'], styles[size], tone && styles[tone]].filter(Boolean).join(' ')} aria-hidden="true" focusable="false" />;
}
