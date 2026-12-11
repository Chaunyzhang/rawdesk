import { CircleAlert, CircleCheck } from 'lucide-react';
import { Icon } from './Icon.js';
import { Text } from './Text.js';
import styles from './Toast.module.css';

/** 提示条：窗口底部居中浮起一句话（成功勾 / 失败叹号）；何时消失由调用方管 */
export function Toast({ tone, text }: { tone: 'ok' | 'error'; text: string }) {
  return (
    <div className={styles['toast']} role={tone === 'error' ? 'alert' : 'status'} data-tone={tone}>
      <span className={styles['icon']}>
        <Icon icon={tone === 'error' ? CircleAlert : CircleCheck} />
      </span>
      <Text tone="primary">{text}</Text>
    </div>
  );
}
