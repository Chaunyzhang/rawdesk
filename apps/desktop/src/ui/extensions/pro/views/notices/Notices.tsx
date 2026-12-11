import { AnimatePresence, motion } from 'motion/react';
import { X } from 'lucide-react';
import { closeReminder, useActions, useOpenReminders, type OpenReminder, type ReminderView } from '../../../../features/desk/index.js';
import { Button, IconButton } from '../../ui/controls.js';
import { fade, sheet } from '../../ui/springs.js';
import { kindOf } from '../cards/kinds.js';
import { detailOf, noticeOf } from './model.js';
import styles from './Notices.module.css';

/** 一条提醒：种类图标、标题（状态）、后果；有能做的一步才给按钮；右边“关上” */
function Notice({ card, who }: { card: OpenReminder; who?: string | undefined }) {
  const act = useActions();
  const n = noticeOf(card);
  const detail = detailOf(card, n.detail);
  const Icon = kindOf(card.kind).icon;
  return (
    <motion.div
      layout="position"
      role="status"
      className={styles['notice']}
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0, transition: sheet }}
      exit={{ opacity: 0, y: -4, transition: fade }}
    >
      <Icon className={styles['icon']} size={16} strokeWidth={1.75} aria-hidden />
      <span className={styles['text']}>
        <span className={styles['title']}>{who ? `${who} · ${n.title}` : n.title}</span>
        {detail && <span className={styles['detail']}>{detail}</span>}
      </span>
      {n.fix && (
        <Button
          onClick={() => {
            if (who !== undefined && card.roleId) act?.open(card.roleId);
            act?.roleSettings(n.fix!.section);
          }}
        >
          {n.fix.label}
        </Button>
      )}
      <IconButton icon={X} label="关闭提醒" onClick={() => closeReminder(card.stamps)} />
    </motion.div>
  );
}

/** 岗位对话页顶上的横幅：这个岗位自己的系统提醒（execution.*，数据层 chatView.reminders） */
export function NoticeBanner({ reminders }: { reminders: readonly ReminderView[] }) {
  const shown = useOpenReminders(reminders);
  return (
    <div className={styles['banner']}>
      <AnimatePresence initial={false}>
        {shown.map((c) => (
          <Notice key={c.id} card={c} />
        ))}
      </AnimatePresence>
    </div>
  );
}

/** 全局的系统提醒（runtime.*，数据层 globalReminders）：窗口右下角叠卡，不自己消失，看到了自己关 */
export function GlobalNotices({ reminders, chat }: { reminders: readonly ReminderView[]; chat: boolean }) {
  const shown = useOpenReminders(reminders);
  return (
    <div className={styles['corner']} data-chat={chat || undefined}>
      <AnimatePresence initial={false}>
        {shown.map((c) => (
          <Notice key={c.id} card={c} who={c.role} />
        ))}
      </AnimatePresence>
    </div>
  );
}
