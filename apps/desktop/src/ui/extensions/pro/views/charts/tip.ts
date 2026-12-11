import { tip, tipHtml, type Pt } from './stage.js';
import styles from './Tip.module.css';

/** 提示框的几种行，带好样式类名 */
export const T = {
  head: (s: string) => tipHtml.head(styles['head'] ?? '', s),
  row: (label: string, value: string, color?: string) => tipHtml.row(styles['row'] ?? '', label, value, color),
  quiet: (s: string) => tipHtml.quiet(styles['quiet'] ?? '', s),
};

/** 在 anchor（视口坐标）上方显示提示框 */
export const showTip = (owner: unknown, html: string, anchor: Pt) => tip.show(owner, html, anchor, styles['tip'] ?? '');
export const hideTip = (owner: unknown) => tip.hide(owner);
