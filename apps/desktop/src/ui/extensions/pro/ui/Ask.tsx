import type { ReactNode } from 'react';
import { Button } from './controls.js';
import { Dialog } from './Menu.js';
import styles from './overlay.module.css';

/** 问一句 / 填两三项的小弹窗：标题、内容、取消和确认。确认后由调用方决定关不关（缺项时不关） */
export function Ask({
  open,
  title,
  confirm,
  danger,
  onClose,
  onConfirm,
  children,
}: {
  open: boolean;
  title: string;
  confirm: string;
  danger?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onClose={onClose} label={title} small>
      <form
        className={styles['ask']}
        onSubmit={(e) => {
          e.preventDefault();
          onConfirm();
        }}
      >
        <h2 className={styles['askTitle']}>{title}</h2>
        <div className={styles['askBody']}>{children}</div>
        <div className={styles['askActions']}>
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" variant={danger ? 'danger' : 'primary'}>
            {confirm}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
