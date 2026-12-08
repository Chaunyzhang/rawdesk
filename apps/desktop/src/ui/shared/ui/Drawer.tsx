import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { IconButton } from './Button.js';
import { useEscape } from './escape.js';
import corner from './corner.module.css';
import styles from './Drawer.module.css';

interface Props {
  /** 给读屏的名字 */
  label: string;
  /** 顶上一行左边：说明这里放的是什么 */
  head?: ReactNode;
  /** 顶上一行右边、关闭按钮前面：这件东西的入口（图标按钮） */
  actions?: ReactNode;
  onClose: () => void;
  /** 结构测试用的固定外框名 */
  frame?: string;
  children: ReactNode;
}

/**
 * 抽屉：从窗口右边滑出、浮在页面上，不镶在页面里；和侧栏一个样子、左右对称，贴窗口右边、四周留 8px、同一种磨砂玻璃（老板 2026-12-04）。
 * Esc、右上角关闭、点抽屉以外的地方都会关；点在打了 data-drawer-keep 的地方不关（例如列表行：点别的行是换内容）。
 */
export function Drawer({ label, head, actions, onClose, frame, children }: Props) {
  const box = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEscape(() => close.current());
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target || box.current?.contains(target) || target.closest('[data-drawer-keep]')) return;
      close.current();
    };
    addEventListener('pointerdown', down);
    return () => removeEventListener('pointerdown', down);
  }, []);
  return (
    <aside ref={box} className={`${styles['drawer']} ${corner['continuous']}`} role="dialog" aria-label={label} data-ui-frame={frame}>
      <div className={styles['head']}>
        <span className={styles['title']}>{head}</span>
        <span className={styles['actions']}>
          {actions && <span className={styles['links']}>{actions}</span>}
          <IconButton icon={X} label="关闭" size="sm" onClick={onClose} />
        </span>
      </div>
      <div className={styles['body']}>{children}</div>
    </aside>
  );
}
