import { ChevronsUpDown } from 'lucide-react';
import { useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from './Icon.js';
import { Menu, anchorOf, type MenuAnchor } from './Menu.js';
import styles from './Select.module.css';

interface Props<V extends string> {
  label: string;
  value: V;
  /** hint：菜单里这一项右边的灰字（精确型号这类），按钮上不显示 */
  options: readonly { value: V; label: string; hint?: string }[];
  onChange?: (value: V) => void;
  disabled?: boolean;
  /** 现在的值不在选项里时按钮上写什么（三级色，比如“还没设”“跟业务的首选目录”）；它不进菜单，不当假选项 */
  placeholder?: string;
}

/**
 * 弹出按钮（老板 2026-12-06：“下拉选项全没做”）：平的胶囊，和输入框同一种底和细边，右边上下箭头；宽度按选中项的字、最窄 220。
 * 点开不用系统原生列表，用和右键菜单同一套的浮层菜单：和按钮一样宽、当前项打勾、↑↓ 走、回车选；Esc 只关菜单，底下的弹窗不关。
 * 按钮上 ↓ ↑ 回车 空格 都能打开。放在 FormRow 里时贴控件列的右边。单选的设置选了就生效，不配“保存”（老板 2026-12-06）。
 */
export function Select<V extends string>({ label, value, options, onChange, disabled, placeholder }: Props<V>) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<{ anchor: MenuAnchor; width: number }>();
  const picked = options.find((o) => o.value === value)?.label;
  const current = picked ?? placeholder ?? '';
  const show = () => {
    const el = button.current;
    if (el) setOpen({ anchor: anchorOf(el), width: el.offsetWidth });
  };
  const hide = () => {
    setOpen(undefined);
    button.current?.focus();
  };
  const keys = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      show();
    }
  };
  return (
    <>
      <button
        ref={button}
        type="button"
        className={styles['popup']}
        aria-label={`${label}：${current}`}
        aria-haspopup="menu"
        aria-expanded={open ? true : false}
        data-popup=""
        disabled={disabled}
        onClick={() => (open ? hide() : show())}
        onKeyDown={keys}
      >
        <span className={picked === undefined ? `${styles['value']} ${styles['placeholder']}` : styles['value']}>{current}</span>
        <span className={styles['arrow']}>
          <Icon icon={ChevronsUpDown} size="xs" />
        </span>
      </button>
      {open && (
        <Menu
          anchor={open.anchor}
          width={open.width}
          label={label}
          entries={options.map((o) => ({ label: o.label, checked: o.value === value, onSelect: () => onChange?.(o.value), ...(o.hint ? { hint: o.hint } : {}) }))}
          onClose={hide}
        />
      )}
    </>
  );
}
