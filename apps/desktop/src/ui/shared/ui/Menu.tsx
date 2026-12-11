import { Check, type LucideIcon } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useEscape } from './escape.js';
import { Icon } from './Icon.js';
import corner from './corner.module.css';
import styles from './Menu.module.css';

export interface MenuItem {
  label: string;
  icon?: LucideIcon;
  /** 当前选中的那一项打勾（切模型） */
  checked?: boolean;
  /** 危险的事（归档）：警示色 */
  danger?: boolean;
  /** 右边的灰字（精确型号这类） */
  hint?: string;
  /** 名字下面一行小字说明，太长折行（权限模式这类要解释的；参考 Claude 输入框的模式菜单） */
  description?: string;
  disabled?: boolean;
  onSelect: () => void;
}

/** 一项、一道留白（分组），或一行小节名 */
export type MenuEntry = MenuItem | 'gap' | { heading: string };

/**
 * 菜单从哪儿弹：按钮的位置（贴着按钮下沿），或右键时鼠标的位置。
 * owner：开关它的那颗按钮。在按钮上按下不算“点外面”，开关交给按钮（否则这里先关、按钮再读到“没开着”又打开一次）
 */
export type MenuAnchor = { x: number; y: number; owner?: Element };

/** 从一个元素算弹出位置：贴它下沿左对齐；up 时贴上沿往上弹（输入框里的按钮）。这个元素就是开关它的按钮 */
export const anchorOf = (el: Element, up = false): MenuAnchor & { up?: boolean } => {
  const r = el.getBoundingClientRect();
  return up ? { x: r.left, y: r.top, up, owner: el } : { x: r.left, y: r.bottom, owner: el };
};

/**
 * 弹出菜单：浮在一切之上（弹层底色、浮起落影、控件圆角），一项一行，当前的打勾，危险的警示色。
 * Esc（只关菜单，底下的弹窗不跟着关）、点外面、选了一项都会关；放不下时往回收，不出窗口。参考 ChatGPT 侧栏“⋯”、Claude 输入框的模型菜单。
 * 弹出按钮（Select）的选项也用它：和按钮一样宽、当前项打勾、↑↓ 走、回车选。
 */
export function Menu({
  anchor,
  entries,
  label,
  width,
  onClose,
}: {
  anchor: MenuAnchor & { up?: boolean };
  entries: MenuEntry[];
  label: string;
  /** 和弹出它的按钮一样宽（弹出按钮的选项菜单）；不给就按内容、最窄 --layout-menu */
  width?: number;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState({ left: anchor.x, top: anchor.y, ready: false });
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  // Esc 只关菜单，底下的弹窗不跟着关（菜单总是最后打开的那层）
  useEscape(() => close.current());
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const gap = 4;
    const left = Math.max(gap, Math.min(anchor.x, innerWidth - w - gap));
    const below = anchor.up ? anchor.y - h - gap : anchor.y + gap;
    const top = Math.max(gap, Math.min(below, innerHeight - h - gap));
    setAt({ left, top, ready: true });
  }, [anchor.x, anchor.y, anchor.up]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (e.target instanceof Node && (box.current?.contains(e.target) || anchor.owner?.contains(e.target))) return;
      close.current();
    };
    addEventListener('pointerdown', down, true);
    addEventListener('resize', close.current);
    return () => {
      removeEventListener('pointerdown', down, true);
      removeEventListener('resize', close.current);
    };
  }, [anchor.owner]);
  // 量好位置、显示出来以后再给焦点（隐藏着的时候 focus 会落空）：有打勾的那一项时先落在它上面（弹出按钮的当前项、切模型），否则第一项
  useEffect(() => {
    if (!at.ready) return;
    (box.current?.querySelector<HTMLButtonElement>('button[aria-checked="true"]:not(:disabled)') ?? box.current?.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus();
  }, [at.ready]);
  /** 上下键在项之间走 */
  const walk = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...(box.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };
  /** 行首图标一列：菜单里有一项带图标才留（切模型这种全是字的菜单不留空位，字和小节名同一条左边线） */
  const iconColumn = entries.some((e) => typeof e === 'object' && 'label' in e && e.icon);
  /** 行尾打勾一列：有可勾的项就每行都留（没勾的行空着），右边的灰字和勾上下对齐 */
  const checkColumn = entries.some((e) => typeof e === 'object' && 'label' in e && e.checked !== undefined);
  return createPortal(
    <div
      ref={box}
      role="menu"
      aria-label={label}
      className={`${styles['menu']} ${corner['continuous']}`}
      style={{ left: at.left, top: at.top, visibility: at.ready ? 'visible' : 'hidden', ...(width ? { width, maxWidth: 'none' } : {}) }}
      onKeyDown={walk}
      onContextMenu={(e) => e.preventDefault()}
    >
      {entries.map((entry, i) =>
        entry === 'gap' ? (
          <span key={i} className={styles['gap']} />
        ) : 'heading' in entry ? (
          <span key={i} className={styles['heading']}>
            {entry.heading}
          </span>
        ) : (
          <button
            key={i}
            type="button"
            role={entry.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={entry.checked}
            disabled={entry.disabled}
            className={`${styles['item']} ${entry.danger ? styles['danger'] : ''} ${entry.description ? styles['tall'] : ''} ${corner['continuous']}`}
            onClick={() => {
              close.current();
              entry.onSelect();
            }}
          >
            {iconColumn && <span className={styles['icon']}>{entry.icon && <Icon icon={entry.icon} />}</span>}
            {entry.description ? (
              <span className={styles['text']}>
                <span className={styles['label']}>{entry.label}</span>
                <span className={styles['description']}>{entry.description}</span>
              </span>
            ) : (
              <span className={styles['label']}>{entry.label}</span>
            )}
            {entry.hint && <span className={styles['hint']}>{entry.hint}</span>}
            {checkColumn ? <span className={styles['check']}>{entry.checked && <Icon icon={Check} />}</span> : entry.checked && <Icon icon={Check} />}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}
