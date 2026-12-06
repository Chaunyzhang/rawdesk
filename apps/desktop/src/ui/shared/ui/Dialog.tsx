import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './Button.js';
import { useEscape } from './escape.js';
import corner from './corner.module.css';
import styles from './Dialog.module.css';

/**
 * 小弹窗：菜单里要填一两项的事（派临时 Worker、新岗位、新业务）。窗口中央，遮罩压暗；
 * 标题一行 + 内容 + 右下“取消”“确定”；Esc、点外面关上（Esc 只关它自己，底下的设置弹窗不跟着关），回车等于确定。
 * “确定”一直能点（IX-7）：缺项由调用方用 useSubmit 查，onConfirm 返回 false 时弹窗留着、缺项标在栏下；否则做完自己关上。
 */
export function Dialog({ title, children, confirm = '确定', onConfirm, onClose }: { title: string; children: ReactNode; confirm?: string; onConfirm: () => boolean | void; onClose: () => void }) {
  const box = useRef<HTMLFormElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEscape(() => close.current());
  useEffect(() => {
    box.current?.querySelector<HTMLElement>('input, select, textarea')?.focus();
  }, []);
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
          if (onConfirm() !== false) onClose();
        }}
      >
        <h2 className={styles['title']}>{title}</h2>
        <div className={styles['body']}>{children}</div>
        <div className={styles['actions']}>
          <Button size="sm" onClick={onClose}>
            取消
          </Button>
          <Button size="sm" variant="primary" type="submit">
            {confirm}
          </Button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
