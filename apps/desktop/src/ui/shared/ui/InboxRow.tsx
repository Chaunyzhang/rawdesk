import type { KeyboardEvent, ReactNode } from 'react';
import { Text } from './Text.js';
import corner from './corner.module.css';
import styles from './InboxRow.module.css';

interface Props {
  /** 行首：岗位头像（带事情种类角标） */
  leading: ReactNode;
  /** 第一行：这件事是什么 */
  title: string;
  /** 第二行：谁 + 找你做什么 */
  summary: string;
  /** 最右一列、和第二行齐：时间；没有就空着 */
  meta?: string | undefined;
  selected?: boolean;
  onClick?: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLButtonElement>) => void;
}

/**
 * 收件箱的一行，照抄 Linear 收件箱（老板 2026-12-04）：头像一列，两行字（标题 / 谁找你做什么），最右一列时间。
 * 底色只在悬停（浅底）和选中（选中底色）时有；没有线、没有行内按钮。
 */
export function InboxRow({ leading, title, summary, meta, selected, onClick, onKeyDown }: Props) {
  return (
    <button
      type="button"
      className={`${styles['row']} ${corner['continuous']}`}
      aria-pressed={selected}
      title={title}
      data-ui-item=""
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      <span className={styles['leading']}>{leading}</span>
      <span className={styles['title']}>
        <Text role="item" truncate>{title}</Text>
      </span>
      <span className={styles['summary']}>
        <Text role="secondary" tone="secondary" truncate>{summary}</Text>
      </span>
      {meta && (
        <span className={styles['meta']}>
          <Text role="caption" tone="tertiary" numeric>{meta}</Text>
        </span>
      )}
    </button>
  );
}
