import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { notify, onNotifyClick } from '../shared/api/index.js';
import { Avatar, Button, IconButton, InboxRow, Surface } from '../shared/ui/index.js';
import { useActions, type CardView } from '../features/desk/index.js';
import { askOf, kindIcon, subjectOf } from './DecisionCard.js';
import styles from './Notifier.module.css';

/** 通知卡停多久自己收起（鼠标停在上面时不收） */
const shownMs = 8000;
/** 最多叠几张；再多最下面一行“还有 N 件” */
const stackMax = 3;
/** 设置里“发一条试试”带的 tag：点了它不打开哪一件 */
const testTag = 'rawdesk-test';

/** 这个窗口什么时候开的：之前就有的事不算新来的 */
const openedAt = Date.now();

/** 一张通知卡：和收件箱同一种行（种类角标头像、标题、谁找你做什么）+ 关闭；到时间自己收起，停住时不收 */
function Popup({ card, paused, onOpen, onClose }: { card: CardView; paused: boolean; onOpen: () => void; onClose: () => void }) {
  // 引擎每 1.5 秒读一遍会重画，关上的函数每次都是新的；计时只跟着停住 / 放开重来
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
    <Surface variant="overlay" className={styles['card']}>
      <InboxRow leading={<Avatar harness={card.harness} photo={card.avatar} badge={kindIcon(card.kind)} />} title={subjectOf(card)} summary={askOf(card)} onClick={onOpen} />
      <span className={styles['close']}>
        <IconButton icon={X} label="关闭" size="sm" variant="option" onClick={onClose} />
      </span>
    </Surface>
  );
}

/**
 * 通知（Spec §3 通知卡；老板 2026-12-06：开了通知就在电脑上弹，没这个权限就在页面角上弹）。
 * “提醒我”开着时，这个窗口开着以后新来的待处理事先弹系统通知；系统没让弹、不支持，就在窗口右上角（页头下面）叠一张通知卡。
 * 点系统通知或通知卡都进找老板的事、打开那一件。每件事只提醒一次。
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

  // 已经处理掉的事不再挂着
  const live = popups.map((id) => cards.find((c) => c.id === id)).filter((c): c is CardView => !!c);
  if (!live.length) return null;
  const shown = live.slice(-stackMax);
  const more = live.length - shown.length;
  const close = (id: string) => setPopups((now) => now.filter((x) => x !== id));
  return (
    <div className={styles['stack']} role="region" aria-label="通知" aria-live="polite" onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}>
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
        <Surface variant="overlay" className={styles['more']}>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setPopups([]);
              act?.go('inbox');
            }}
          >
            还有 {more} 件
          </Button>
        </Surface>
      )}
    </div>
  );
}
