import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Bot, Inbox, X } from 'lucide-react';
import { useActions, type CardView, type InboxTab, type InboxView, type SidebarView } from '../../../../features/desk/index.js';
import { useAgentIcons } from '../../../../shared/api/index.js';
import { Shell } from '../../shell/Shell.js';
import { Button, IconButton, Segmented } from '../../ui/controls.js';
import { Count } from '../../ui/parts.js';
import { fade, sheet, snappy } from '../../ui/springs.js';
import { CardLinks, DecisionCard } from '../cards/DecisionCard.js';
import { askOf, kindOf, subjectOf, timeOf } from '../cards/kinds.js';
import styles from './Inbox.module.css';

/** 一次挂多少件；后面的点“还有 N 件”再读 */
const window_ = 20;

/** 头像：发卡岗位那家 Agent 的标志，右下角压一个事情种类的小角标 */
export function Avatar({ card }: { card: CardView }) {
  const icons = useAgentIcons();
  const src = card.avatar ?? (card.harness ? icons[card.harness as keyof typeof icons] : undefined);
  const K = kindOf(card.kind).icon;
  return (
    <span className={styles['avatar']}>
      {src ? <img src={src} alt="" /> : <Bot size={16} strokeWidth={1.75} />}
      <span className={styles['badge']} data-kind={card.kind === 'approval' ? 'approval' : undefined}>
        <K size={10} strokeWidth={2.2} />
      </span>
    </span>
  );
}

/**
 * 找老板的事：左边一列挑（顶上分段切待处理 / 已处理，一件一行：头像压种类角标、这件事是什么、谁找你做什么、多久前），
 * 点一行，从窗口右边滑出一张纸看和回答：那件的完整决策卡（和对话里同一张）。处理掉一件，它从待处理里消失，纸上换成同一行补上来的那件。
 * 位置和 CSS 版一致：列表靠左、最宽 760，分段在列表顶上；纸贴窗口右边、四周留 8、宽 480，盖在列表上，不挤列表。
 * 待处理、已处理的数是已加载那一页里数的（接口分页、不给总数）。
 */
export function InboxPage({ sidebar, inbox, tab = 'pending', open }: { sidebar: SidebarView; inbox: InboxView; tab?: InboxTab; open?: string }) {
  const act = useActions();
  const [limit, setLimit] = useState(window_);
  // 点通知进来的：一打开就选中那一件
  const [picked, setPicked] = useState<{ tab: InboxTab; id: string; index: number } | undefined>(open ? { tab: 'pending', id: open, index: 0 } : undefined);
  const rows = useRef<HTMLDivElement>(null);
  const list = tab === 'pending' ? inbox.pending : inbox.resolved;
  const shown = list.slice(0, limit);
  const later = list.length - shown.length;
  const mine = picked?.tab === tab ? picked : undefined;
  const found = mine ? shown.findIndex((c) => c.id === mine.id) : -1;
  const index = !mine ? -1 : found >= 0 ? found : Math.min(mine.index, shown.length - 1);
  const current = index >= 0 ? shown[index] : undefined;
  const pick = (i: number) => {
    const card = shown[i];
    if (card) setPicked({ tab, id: card.id, index: i });
  };
  const step = (e: KeyboardEvent<HTMLButtonElement>) => {
    const buttons = [...(rows.current?.querySelectorAll<HTMLButtonElement>('[data-row]') ?? [])];
    const from = buttons.indexOf(e.currentTarget);
    const next = e.key === 'ArrowDown' ? from + 1 : e.key === 'ArrowUp' ? from - 1 : -1;
    if (next < 0 || next >= shown.length) return;
    e.preventDefault();
    pick(next);
    buttons[next]?.focus();
  };
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && !document.querySelector('[role="dialog"],[role="menu"]') && setPicked(undefined);
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);
  return (
    <Shell
      sidebar={sidebar}
      page="inbox"
      title="找老板的事"
    >
      <div className={styles['page']} data-ui-frame="inbox">
        <div className={styles['scroll']}>
          <div className={styles['list']}>
            <div className={styles['tabs']}>
              <Segmented
                pills
                label="筛选"
                value={tab}
                onChange={(v) => act?.inboxTab(v)}
                options={[
                  ['pending', <>待处理<span className={styles['n']}>{inbox.pending.length}</span></>],
                  ['done', <>已处理<span className={styles['n']}>{inbox.resolved.length}</span></>],
                ]}
              />
            </div>
            <div className={styles['rows']} ref={rows}>
            {shown.length === 0 && (
              <motion.div className={styles['clear']} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0, transition: sheet }}>
                <span className={styles['clearIcon']}>
                  <Inbox size={22} strokeWidth={1.5} />
                </span>
                <p>{tab === 'pending' ? '暂无待处理' : '暂无已处理'}</p>
              </motion.div>
            )}
            <AnimatePresence initial={false}>
              {shown.map((card, i) => (
                <motion.button
                  layout="position"
                  key={card.id}
                  type="button"
                  data-row=""
                  className={styles['row']}
                  aria-current={i === index ? 'true' : undefined}
                  onClick={() => pick(i)}
                  onKeyDown={step}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0, transition: snappy }}
                  exit={{ opacity: 0, x: 24, transition: fade }}
                >
                  {i === index && <motion.i layoutId="inbox-sel" className={styles['sel']} transition={snappy} />}
                  <Avatar card={card} />
                  <span className={styles['subject']}>
                    {card.kind === 'approval' && card.status === 'open' && <i className={styles['attn']} aria-label="待批准" />}
                    {subjectOf(card)}
                  </span>
                  <span className={styles['ask']}>{askOf(card)}</span>
                  <span className={styles['time']}>{timeOf(card)}</span>
                </motion.button>
              ))}
            </AnimatePresence>
            {later > 0 && (
              <div className={styles['more']}>
                <Button onClick={() => setLimit(limit + window_)}>
                  另有 <Count n={later} /> 项
                </Button>
              </div>
            )}
            </div>
          </div>
        </div>
        <AnimatePresence>
          {current && (
            <motion.aside
              key="sheet"
              className={styles['sheet']}
              aria-label="详情"
              initial={{ x: 40, opacity: 0 }}
              animate={{ x: 0, opacity: 1, transition: sheet }}
              exit={{ x: 40, opacity: 0, transition: fade }}
            >
              <header className={styles['sheetHead']}>
                <Avatar card={current} />
                <span className={styles['who']}>{current.business ? `${current.business} · ${current.from}` : current.from}</span>
                <span className={styles['links']}>
                  <CardLinks card={current} />
                </span>
                <IconButton icon={X} label="关闭" onClick={() => setPicked(undefined)} />
              </header>
              <AnimatePresence mode="wait" initial={false}>
                <motion.div key={current.id} className={styles['sheetBody']} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0, transition: sheet }} exit={{ opacity: 0, transition: fade }}>
                  <DecisionCard card={current} detail />
                </motion.div>
              </AnimatePresence>
            </motion.aside>
          )}
        </AnimatePresence>
      </div>
    </Shell>
  );
}
