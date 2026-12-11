import { AnimatePresence, motion } from 'motion/react';
import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { notify, onNotifyClick } from '../../../../shared/api/index.js';
import { useActions, type CardView } from '../../../../features/desk/index.js';
import { Button, IconButton } from '../../ui/controls.js';
import { fade, sheet } from '../../ui/springs.js';
import { askOf, subjectOf } from '../cards/kinds.js';
import { Avatar } from './InboxPage.js';
import inbox from './Inbox.module.css';
import styles from './Notifier.module.css';

/** 通知卡停多久自己收起（鼠标停在上面时不收） */
const shownMs = 8000;
/** 最多叠几张；再多最下面一行“还有 N 件” */
const stackMax = 3;
/** 设置里“发一条试试”带的 tag：点了它不打开哪一件 */
const testTag = 'rawdesk-test';
/** 这个窗口什么时候开的：之前就有的事不算新来的 */
const openedAt = Date.now();

/** 一张通知卡：和找老板的事同一种行（头像压种类角标、这件事是什么、谁找你做什么）+ 关上；到时间自己收起，停住时不收 */
function Popup({ card, paused, onOpen, onClose }: { card: CardView; paused: boolean; onOpen: () => void; onClose: () => void }) {
  const done = useRef(onClose);
  useEffect(() => {
    done.current = onClose;
  });
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(() => done.current(), shownMs);
    return () => clearTimeout(timer);
  }, [paused]);
  return (
    <motion.div
      layout="position"
      className={styles['card']}
      initial={{ opacity: 0, x: 24 }}
      animate={{ opacity: 1, x: 0, transition: sheet }}
      exit={{ opacity: 0, x: 24, transition: fade }}
    >
      <button type="button" className={inbox['row']} onClick={onOpen}>
        <Avatar card={card} />
        <span className={inbox['subject']}>{subjectOf(card)}</span>
        <span className={inbox['ask']}>{askOf(card)}</span>
      </button>
      <IconButton icon={X} label="关闭" onClick={onClose} />
    </motion.div>
  );
}

/**
 * 通知（和 CSS 版同一套规则、同一个位置）：“提醒我”开着时，这个窗口开着以后新来的待处理事先弹系统通知；
 * 系统没让弹、不支持，就在窗口右上角（页头下面、让开右边细栏）叠一张通知卡。点系统通知或通知卡都进找老板的事、打开那一件。每件事只提醒一次。
 */
export function Notifier({ cards, enabled, sound }: { cards: readonly CardView[]; enabled: boolean; sound: boolean }) {
  const act = useActions();
  const seen = useRef(new Set<string>());
  const [popups, setPopups] = useState<string[]>([]);
  const [paused, setPaused] = useState(false);

  useEffect(() => onNotifyClick((tag) => tag !== testTag && act?.openItem(tag)), [act]);

  useEffect(() => {
    const fresh = cards.filter((c) => !seen.current.has(c.id) && (c.at?.ms ?? 0) >= openedAt);
    for (const c of cards) seen.current.add(c.id);
    if (!enabled) return;
    for (const c of fresh) {
      void notify({ tag: c.id, title: subjectOf(c), body: askOf(c), sound }).then((result) => {
        if (result !== 'shown') setPopups((now) => [...now.filter((id) => id !== c.id), c.id]);
      });
    }
  }, [cards, enabled, sound]);

  const live = popups.map((id) => cards.find((c) => c.id === id)).filter((c): c is CardView => !!c);
  const shown = live.slice(-stackMax);
  const more = live.length - shown.length;
  const close = (id: string) => setPopups((now) => now.filter((x) => x !== id));
  return (
    <div className={styles['stack']} role="region" aria-label="通知" aria-live="polite" onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}>
      <AnimatePresence initial={false}>
        {[...shown].reverse().map((card) => (
          <Popup
            key={card.id}
            card={card}
            paused={paused}
            onOpen={() => {
              close(card.id);
              act?.openItem(card.id);
            }}
            onClose={() => close(card.id)}
          />
        ))}
        {more > 0 && (
          <motion.div key="more" layout="position" className={styles['more']} initial={{ opacity: 0 }} animate={{ opacity: 1, transition: fade }} exit={{ opacity: 0, transition: fade }}>
            <Button
              onClick={() => {
                setPopups([]);
                act?.go('inbox');
              }}
            >
              另有 {more} 项
            </Button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
