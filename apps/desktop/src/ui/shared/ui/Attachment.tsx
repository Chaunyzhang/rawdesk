import { FileText, X } from 'lucide-react';
import { IconButton } from './Button.js';
import { Icon } from './Icon.js';
import { Text } from './Text.js';
import corner from './corner.module.css';
import styles from './Attachment.module.css';

/**
 * 对话里话带的一个附件。有图（src）就画成图，按原比例缩小（最宽 320、最高 240）；
 * 没有图就是图标 + 名字 + 大小的小卡。能打开时可点（用系统默认程序打开一份只读副本）。
 */
export function Attachment({ name, size, src, onOpen }: { name: string; size?: string | undefined; src?: string | undefined; onOpen?: (() => void) | undefined }) {
  return (
    <button type="button" className={`${styles[src ? 'picture' : 'file']} ${corner['continuous']}`} title={name} disabled={!onOpen} onClick={onOpen}>
      {src ? (
        <img src={src} alt={name} />
      ) : (
        <>
          <Icon icon={FileText} size="md" tone="secondary" />
          <span className={styles['text']}>
            <Text role="secondary" truncate>{name}</Text>
            {size && <Text role="caption" tone="tertiary">{size}</Text>}
          </span>
        </>
      )}
    </button>
  );
}

/** 输入框里等着发的一个文件：图是 56 方的缩略图，别的是图标 + 名字；指上去（或键盘移进来）右上角出“拿掉” */
export function PendingAttachment({ name, src, onRemove }: { name: string; src?: string | undefined; onRemove: () => void }) {
  return (
    <span className={`${styles['pending']} ${corner['continuous']}`} title={name}>
      {src ? (
        <img src={src} alt={name} />
      ) : (
        <span className={styles['pendingFile']}>
          <Icon icon={FileText} size="sm" tone="secondary" />
          <Text role="caption" truncate>{name}</Text>
        </span>
      )}
      <span className={styles['remove']}>
        <IconButton icon={X} label={`拿掉 ${name}`} variant="secondary" size="sm" round onClick={onRemove} />
      </span>
    </span>
  );
}
