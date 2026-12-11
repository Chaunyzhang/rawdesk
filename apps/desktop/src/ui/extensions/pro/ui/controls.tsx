import { motion } from 'motion/react';
import { useCallback, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ChangeEvent, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { ChevronsUpDown, type LucideIcon } from 'lucide-react';
import { snappy } from './springs.js';
import { Menu, type Anchor, type MenuEntry } from './Menu.js';
import styles from './control.module.css';

const cx = (...c: (string | false | undefined)[]) => c.filter(Boolean).join(' ');

type Size = 's' | 'm' | 'l';
type Variant = 'ghost' | 'soft' | 'primary' | 'danger';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  /** 占满一行、文字靠左（一列选项） */
  block?: boolean;
  /** 选中态（实底） */
  on?: boolean;
}

export function Button({ variant = 'ghost', size = 's', block, on, className, type = 'button', ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(styles['button'], size !== 's' && styles[size], variant !== 'ghost' && styles[variant], block && styles['block'], on && styles['on'], className)}
      {...rest}
    />
  );
}

export interface IconButtonProps extends Omit<ButtonProps, 'children' | 'block'> {
  icon: LucideIcon;
  /** 读屏和悬停提示都用它 */
  label: string;
  round?: boolean;
}

export function IconButton({ icon: I, label, round, size = 's', className, ...rest }: IconButtonProps) {
  return (
    <Button aria-label={label} title={label} size={size} className={cx(styles['icon'], round && styles['round'], className)} {...rest}>
      <I size={size === 'l' ? 17 : 16} strokeWidth={1.75} aria-hidden />
    </Button>
  );
}

/** 分段控件：选中块是一片浮起的底，用弹簧滑到被选的那一段 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  pills,
  fill,
}: {
  value: T;
  options: readonly (readonly [T, ReactNode])[];
  onChange: (v: T) => void;
  label: string;
  /** 药丸：没有灰轨道（找老板的事、统计的时间范围；和 CSS 版的 Pills 同位置） */
  pills?: boolean;
  /** 铺满一行、每格等宽：表单里上下几行的分段对齐同一左右边（“未连接”卡） */
  fill?: boolean;
}) {
  const id = useId();
  return (
    <div role="radiogroup" aria-label={label} className={styles['segmented']} data-pills={pills || undefined} data-fill={fill || undefined}>
      {options.map(([v, text]) => (
        <button key={v} type="button" role="radio" aria-checked={v === value} className={styles['segment']} onClick={() => onChange(v)}>
          {v === value && <motion.i layoutId={`seg-${id}`} className={styles['thumb']} transition={snappy} />}
          <span>{text}</span>
        </button>
      ))}
    </div>
  );
}

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={styles['switch']} onClick={() => onChange(!checked)}>
      <motion.i className={styles['knob']} animate={{ x: checked ? 14 : 0 }} transition={snappy} initial={false} />
    </button>
  );
}

export function TextInput({ leading, invalid, className, ...rest }: InputHTMLAttributes<HTMLInputElement> & { leading?: ReactNode; invalid?: boolean }) {
  return (
    <label className={cx(styles['field'], className)} data-invalid={invalid || undefined}>
      {leading}
      <input className={styles['input']} aria-invalid={invalid || undefined} {...rest} />
    </label>
  );
}

export function TextArea({ invalid, className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }) {
  return (
    <label className={cx(styles['field'], className)} data-invalid={invalid || undefined}>
      <textarea className={styles['textarea']} aria-invalid={invalid || undefined} {...rest} />
    </label>
  );
}

/**
 * 下拉选择：一颗平的胶囊按钮（灰底、右边上下箭头，宽度跟着内容、至少 220），点开是 Pro 自己画的浮层菜单
 * （和右键菜单同一套：浮起的面板、当前那项打勾、↑↓ 走、回车选、Esc 关），不用系统原生的下拉列表。
 * 用法和原生 select 一样：children 放 option，onChange 里读 e.target.value。选项从藏着的原生 select 里读，
 * 所以 option 怎么拼（数组、片段、小组件）都行。
 * iconOf：每项前面的小图（按钮上显示选中那项的），比如 Agent 的 App 图标；detailOf：每项的详细信息，菜单里鼠标停在那一项上时在旁边浮出来（比如模型的精确型号、能选的思考强度）。
 */
export function Select({
  children,
  className,
  value,
  onChange,
  disabled,
  iconOf,
  detailOf,
  'aria-label': label,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement> & { iconOf?: (value: string) => ReactNode; detailOf?: (value: string) => ReactNode }) {
  const native = useRef<HTMLSelectElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [shown, setShown] = useState('');
  const [menu, setMenu] = useState<{ anchor: Anchor; entries: MenuEntry[] }>();
  useLayoutEffect(() => {
    const text = native.current?.selectedOptions[0]?.text ?? '';
    setShown((prev) => (prev === text ? prev : text));
  }, [value, children]);
  const pick = (v: string) => {
    const el = native.current;
    if (!el || !onChange) return;
    el.value = v;
    onChange({ target: el, currentTarget: el } as unknown as ChangeEvent<HTMLSelectElement>);
  };
  const open = () => {
    const el = native.current;
    const b = button.current;
    if (!el || !b || disabled) return;
    const r = b.getBoundingClientRect();
    const up = r.bottom > innerHeight * 0.62;
    const entries: MenuEntry[] = [...el.options]
      .filter((o) => !o.disabled)
      .map((o) => {
        const icon = iconOf?.(o.value);
        const detail = detailOf?.(o.value);
        return { label: o.text, checked: o.value === el.value, onSelect: () => pick(o.value), ...(icon ? { icon } : {}), ...(detail ? { detail } : {}) };
      });
    setMenu({ anchor: { x: r.left, y: up ? r.top - 6 : r.bottom + 6, up, w: r.width, owner: b }, entries });
  };
  const close = useCallback(() => {
    setMenu(undefined);
    button.current?.focus();
  }, []);
  return (
    <>
      <button
        ref={button}
        type="button"
        className={cx(styles['popup'], className)}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        aria-label={label}
        onClick={() => (menu ? close() : open())}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          e.preventDefault();
          open();
        }}
      >
        {iconOf && <span className={styles['lead']}>{iconOf(String(value ?? ''))}</span>}
        <span className={styles['shown']}>{shown}</span>
        <ChevronsUpDown size={14} strokeWidth={2} aria-hidden className={styles['chevron']} />
      </button>
      <select ref={native} hidden tabIndex={-1} aria-hidden value={value} onChange={onChange} disabled={disabled} {...rest}>
        {children}
      </select>
      <Menu entries={menu?.entries ?? []} anchor={menu?.anchor} onClose={close} label={label ?? '选择'} />
    </>
  );
}
