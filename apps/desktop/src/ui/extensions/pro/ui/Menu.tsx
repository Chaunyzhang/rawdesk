import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';
import { proRoot } from '../theme/tokens.js';
import { sheet, fade } from './springs.js';
import styles from './overlay.module.css';

/**
 * icon：标签前的小图（Agent 的 App 图标这类，16 见方）；hint：右边灰字（快捷键这类短的）。
 * detail：这一项的详细信息，菜单里不写，鼠标停在这一项上（或 ↑↓ 走到它）时在菜单旁边浮出来（老板 2026-12-08：“不要加灰字改成悬浮显示详细信息”）。
 * slot：菜单里放一个控件（思考强度滑钮这类），不是菜单项：在它上面拖、点不关菜单，↑↓ 照样在菜单项之间走，← → 交给控件
 */
export type MenuEntry = { heading: string } | 'gap' | { slot: ReactNode } | { label: string; checked?: boolean; danger?: boolean; hint?: string; icon?: ReactNode; detail?: ReactNode; onSelect: () => void };

export interface Anchor {
  x: number;
  y: number;
  /** 往上弹（锚点在窗口下半部分时） */
  up?: boolean;
  /** 菜单至少这么宽（下拉选择：和按钮一样宽） */
  w?: number;
  /** 打开它的那颗按钮：在按钮上按下不算“点外面”，开关交给按钮自己（否则这里先关、按钮再读到“没开着”又打开一次） */
  owner?: Element;
}

/** 从一个元素量出菜单的锚点：贴着它的下沿（或上沿）左对齐；这个元素就是开关它的按钮 */
export function anchorOf(el: Element, up = false): Anchor {
  const r = el.getBoundingClientRect();
  return up ? { x: r.left, y: r.top - 6, up, owner: el } : { x: r.left, y: r.bottom + 6, owner: el };
}

/**
 * 弹出菜单：一块浮起的面板（弹层投影），从锚点处带一点缩放弹出来。点外面、Esc 关；↑↓ 走、回车选。
 * 渲染到 Pro 根上（不出 Pro 的变量作用域）。
 */
export function Menu({ entries, anchor, onClose, label }: { entries: MenuEntry[]; anchor: Anchor | undefined; onClose: () => void; label: string }) {
  const panel = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | undefined>();
  // 详细信息：鼠标停在哪一项（或 ↑↓ 走到哪一项）是 hot；第一次停 300ms 才浮出来（tipOn），出来以后换一项立刻跟着换，鼠标离开菜单就收
  const tip = useRef<HTMLDivElement>(null);
  const tipId = useId();
  // 两样都记着是哪一次打开的（anchor），关了再开就不算数，不用另外清
  const [hotAt, setHotAt] = useState<{ at: Anchor; i: number }>();
  const [tipAt, setTipAt] = useState<Anchor>();
  const [tipPos, setTipPos] = useState<{ left: number; top: number }>();
  const wait = useRef<number>(undefined);
  const hot = anchor && hotAt?.at === anchor ? hotAt.i : undefined;
  const tipOn = !!anchor && tipAt === anchor;
  const enter = (i: number) => {
    if (!anchor) return;
    setHotAt({ at: anchor, i });
    if (tipOn) return;
    clearTimeout(wait.current);
    wait.current = window.setTimeout(() => setTipAt(anchor), 300);
  };
  const leave = () => {
    clearTimeout(wait.current);
    setHotAt(undefined);
    setTipAt(undefined);
  };
  // 键盘 ↑↓ 走到一项也算停在上面（下面听键盘的那个 effect 只在打开时挂一次，经这里拿最新的 enter）
  const enterRef = useRef(enter);
  useLayoutEffect(() => {
    enterRef.current = enter;
  });
  useEffect(() => () => clearTimeout(wait.current), []);
  const hotEntry = hot === undefined ? undefined : entries[hot];
  const detail = tipOn && hotEntry && typeof hotEntry === 'object' && 'label' in hotEntry ? hotEntry.detail : undefined;
  // 详细信息贴着菜单右边（离 6），上沿和那一项对齐；右边放不下就放左边
  useLayoutEffect(() => {
    if (detail === undefined || !panel.current || !tip.current) return;
    const item = panel.current.querySelector(`[data-i="${hot}"]`);
    if (!item) return;
    const m = panel.current.getBoundingClientRect();
    const r = item.getBoundingClientRect();
    const t = tip.current.getBoundingClientRect();
    const left = m.right + 6 + t.width <= innerWidth - 8 ? m.right + 6 : Math.max(8, m.left - 6 - t.width);
    const top = Math.max(8, Math.min(r.top - 3, innerHeight - t.height - 8));
    setTipPos((p) => (p && p.left === left && p.top === top ? p : { left, top }));
  }, [detail, hot]);
  useLayoutEffect(() => {
    if (!anchor || !panel.current) return setPos(undefined);
    const r = panel.current.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchor.x, innerWidth - r.width - 8));
    const top = anchor.up ? Math.max(8, anchor.y - r.height) : Math.min(anchor.y, innerHeight - r.height - 8);
    setPos({ left, top });
  }, [anchor]);
  // 量好位置、看得见了再把焦点放进去（藏着的时候 focus 不生效）：有打勾的落在打勾那项上
  useEffect(() => {
    if (!pos) return;
    const list = [...(panel.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"],[role="menuitemradio"]') ?? [])];
    (list.find((i) => i.getAttribute('aria-checked') === 'true') ?? list[0])?.focus();
  }, [pos]);
  useEffect(() => {
    if (!anchor) return;
    const items = () => [...(panel.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"],[role="menuitemradio"]') ?? [])];
    const key = (e: KeyboardEvent) => {
      // Esc 只关菜单，不连着把底下的弹窗也关了（捕获阶段先拦下）
      if (e.key === 'Escape') {
        e.stopPropagation();
        return onClose();
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      // ↑↓ 归菜单：也不再往下传给菜单里的控件（滑钮自己也认 ↑↓）
      e.preventDefault();
      e.stopPropagation();
      const list = items();
      const i = list.indexOf(document.activeElement as HTMLButtonElement);
      const next = list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length];
      next?.focus();
      if (next?.dataset['i']) enterRef.current(Number(next.dataset['i']));
    };
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !anchor.owner?.contains(t)) onClose();
    };
    addEventListener('keydown', key, true);
    addEventListener('pointerdown', down, true);
    return () => {
      removeEventListener('keydown', key, true);
      removeEventListener('pointerdown', down, true);
    };
  }, [anchor, onClose]);
  return createPortal(
    <>
      <AnimatePresence>
        {anchor && (
          <motion.div
            ref={panel}
            role="menu"
            aria-label={label}
            onPointerLeave={leave}
            className={styles['menu']}
            style={{ ...(pos ?? { left: anchor.x, top: anchor.y, visibility: 'hidden' }), minWidth: anchor.w }}
            initial={{ opacity: 0, scale: 0.97, y: anchor.up ? 4 : -4 }}
            animate={{ opacity: 1, scale: 1, y: 0, transition: sheet }}
            exit={{ opacity: 0, scale: 0.98, transition: fade }}
            data-up={anchor.up || undefined}
          >
            {entries.map((e, i) =>
              e === 'gap' ? (
                <i key={i} className={styles['gap']} />
              ) : 'heading' in e ? (
                <div key={i} className={styles['heading']}>
                  {e.heading}
                </div>
              ) : 'slot' in e ? (
                <div key={i} className={styles['slot']}>
                  {e.slot}
                </div>
              ) : (
                <button
                  key={i}
                  type="button"
                  role={e.checked === undefined ? 'menuitem' : 'menuitemradio'}
                  aria-checked={e.checked}
                  className={styles['item']}
                  data-danger={e.danger || undefined}
                  data-i={i}
                  aria-describedby={detail !== undefined && hot === i ? tipId : undefined}
                  onPointerEnter={() => enter(i)}
                  onClick={() => {
                    e.onSelect();
                    onClose();
                  }}
                >
                  <span className={styles['check']}>{e.checked && <Check size={14} strokeWidth={2} />}</span>
                  {e.icon && <span className={styles['icon']}>{e.icon}</span>}
                  <span className={styles['label']}>{e.label}</span>
                  {e.hint && <span className={styles['hint']}>{e.hint}</span>}
                </button>
              ),
            )}
          </motion.div>
        )}
      </AnimatePresence>
      {anchor && detail !== undefined && (
        <motion.div
          ref={tip}
          id={tipId}
          role="tooltip"
          className={styles['detail']}
          style={tipPos ?? { left: 0, top: 0, visibility: 'hidden' }}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1, transition: fade }}
        >
          {detail}
        </motion.div>
      )}
    </>,
    proRoot(),
  );
}

/** 开着的弹窗，后开的在最上面：Esc 只关最上面那一层（确认框叠在设置上时，按一下只关确认框） */
const openDialogs: symbol[] = [];

/** 弹窗：盖住整个窗口的一层暗幕 + 中间一块浮起的面板，弹簧缩放进来。Esc、点暗幕关 */
export function Dialog({ open, onClose, label, children, small }: { open: boolean; onClose: () => void; label: string; children: ReactNode; small?: boolean }) {
  const close = useRef(onClose);
  useLayoutEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    if (!open) return;
    const id = Symbol();
    openDialogs.push(id);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && openDialogs.at(-1) === id && close.current();
    addEventListener('keydown', key);
    return () => {
      removeEventListener('keydown', key);
      openDialogs.splice(openDialogs.indexOf(id), 1);
    };
  }, [open]);
  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div key="scrim" className={styles['scrim']} initial={{ opacity: 0 }} animate={{ opacity: 1, transition: fade }} exit={{ opacity: 0, transition: fade }} onClick={onClose}>
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={label}
            className={styles['dialog']}
            data-small={small || undefined}
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0, transition: sheet }}
            exit={{ opacity: 0, scale: 0.98, y: 4, transition: fade }}
            onClick={(e) => e.stopPropagation()}
          >
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    proRoot(),
  );
}
