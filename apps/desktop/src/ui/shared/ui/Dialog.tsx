import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './Button.js';
import { useEscape } from './escape.js';
import corner from './corner.module.css';
import styles from './Dialog.module.css';

/**
 * 小弹窗：菜单里要填一两项的事（派临时 Worker、新岗位、新建组织）。窗口中央，遮罩压暗；
 * 标题一行 + 内容 + 右下“取消”“确定”；Esc、点外面关上（Esc 只关它自己，底下的设置弹窗不跟着关），回车等于确定。
 * “确定”一直能点（IX-7）：缺项由调用方用 useSubmit 查，onConfirm 返回 false 时弹窗留着、缺项标在栏下；否则做完自己关上。
 * confirm 传 null 时不画主确认按钮（用于仅有说明或自有入口按钮的弹窗）。
 */
export function Dialog({
  title,
  children,
  confirm = '确定',
  cancel,
  onConfirm,
  onClose,
}: {
  title: string;
  children: ReactNode;
  confirm?: string | null;
  cancel?: string;
  onConfirm?: () => boolean | void;
  onClose: () => void;
}) {
  const box = useRef<HTMLFormElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEscape(() => close.current());
  useEffect(() => {
    box.current?.querySelector<HTMLElement>('input, select, textarea')?.focus();
  }, []);
  const cancelLabel = cancel ?? (confirm === null ? '关闭' : '取消');
  return createPortal(
    <div className={styles['scrim']} onPointerDown={(e) => e.target === e.currentTarget && close.current()}>
      <form
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`${styles['dialog']} ${corner['continuous']}`}
        onSubmit={(e) => {
          e.preventDefault();
          if (confirm === null) return;
          if (onConfirm?.() !== false) onClose();
        }}
      >
        <h2 className={styles['title']}>{title}</h2>
        <div className={styles['body']}>{children}</div>
        <div className={styles['actions']}>
          <Button size="sm" onClick={onClose}>
            {cancelLabel}
          </Button>
          {confirm !== null && (
            <Button size="sm" variant="primary" type="submit">
              {confirm}
            </Button>
          )}
        </div>
      </form>
    </div>,
    document.body,
  );
}
