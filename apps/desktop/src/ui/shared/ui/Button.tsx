import type { ButtonHTMLAttributes, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Icon } from './Icon.js';
import corner from './corner.module.css';
import styles from './control.module.css';

/** option：一列选项里的一行，平时透明、字是主色，悬停垫浅底（配 block 用）；floating：浮在内容上的胶囊（对话里的“回到最新”） */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'option' | 'floating';
/** xs：一行小字高的文字按钮，只给卡底的展开 / 收起 */
export type ControlSize = 'xs' | 'sm' | 'md' | 'lg';

interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style'> {
  variant?: ButtonVariant;
  size?: ControlSize;
  /** 文字前的图标 */
  icon?: LucideIcon;
  /** 占满一行、文字左对齐、超长截断：一列字数不一样的选项用，左右两条边都齐 */
  block?: boolean;
  children: ReactNode;
}

/** 按钮：文字写真实后果（IX-3）。主按钮同一视口只给最重要的一处（VIS-3）。 */
export function Button({ variant = 'secondary', size = 'md', icon, block, children, type = 'button', ...rest }: Props) {
  return (
    <button
      type={type}
      className={[styles['shell'], styles[variant], styles[size], block && styles['block'], corner['continuous']].filter(Boolean).join(' ')}
      {...rest}
    >
      {icon && <Icon icon={icon} />}
      {block ? <span className={styles['label']}>{children}</span> : children}
    </button>
  );
}

interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style' | 'children'> {
  icon: LucideIcon;
  /** 读屏和悬停提示用的名字（必填：只有图标的按钮靠它说明后果） */
  label: string;
  /** option：透明底、实黑色图标（侧栏收起 / 展开） */
  variant?: Exclude<ButtonVariant, 'danger'>;
  size?: ControlSize;
  /** 圆形：只给最重要的那一个动作（发送） */
  round?: boolean;
}

/** 只有图标的按钮：方形，和同排控件同高。 */
export function IconButton({ icon, label, variant = 'ghost', size = 'md', round, type = 'button', ...rest }: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={[styles['shell'], styles['square'], styles[variant], styles[size], round ? styles['round'] : corner['continuous']].join(' ')}
      {...rest}
    >
      <Icon icon={icon} size={size === 'lg' ? 'md' : 'sm'} />
    </button>
  );
}
