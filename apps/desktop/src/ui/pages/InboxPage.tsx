import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Inbox } from 'lucide-react';
import { Avatar, Button, Drawer, EmptyState, InboxRow, Pills, Text } from '../shared/ui/index.js';
import { useActions, type InboxView, type SidebarView } from '../features/desk/index.js';
import { askOf, CardLinks, DecisionCard, kindIcon, subjectOf, timeOf } from './DecisionCard.js';
import { Shell } from './Shell.js';
import styles from './InboxPage.module.css';

/** 一次挂多少件；后面的点“还有 N 件”再读 */
export const cardWindow = 20;

type Tab = 'pending' | 'done';

/**
 * 找老板的事：列表照抄 Linear 收件箱（老板 2026-12-04：“我们完全抄那个参考的样子”）。
 * 列表只负责挑：顶上药丸切待处理 / 已处理，一件一行（头像压种类角标、标题、谁找你做什么、最右时间）；
 * 点一行从窗口右边滑出抽屉看和回答：那件的完整决策卡（和聊天里是同一张）。抽屉不镶在页面里（老板 2026-12-04）。
 * 没点之前没有选中（点通知进来的除外，直接打开那一件）；在抽屉里处理掉一件后它从待处理里消失，抽屉换成原来位置上的下一件。
 * 待处理、已处理的数是已加载那一页里数出来的：接口分页、不给总数（Spec §3 接口缺）。
 */
export function InboxPage({ sidebar, inbox, tab = 'pending', open, modal }: { sidebar: SidebarView; inbox: InboxView; tab?: Tab; open?: string; modal?: ReactNode }) {
  const act = useActions();
  const [limit, setLimit] = useState(cardWindow);
  /** 选中的是哪件、当时在第几行：那件处理掉不见了，就选同一行上补上来的那件 */
  // 点通知进来的：一打开就选中那一件
  const [picked, setPicked] = useState<{ tab: Tab; id: string; index: number } | undefined>(open ? { tab: 'pending', id: open, index: 0 } : undefined);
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
  /** 上下键换选中，焦点跟着走 */
  const step = (e: KeyboardEvent<HTMLButtonElement>) => {
    const from = index >= 0 ? index : shown.findIndex((_, i) => rows.current?.querySelectorAll('button')[i] === e.currentTarget);
    const next = e.key === 'ArrowDown' ? from + 1 : e.key === 'ArrowUp' ? from - 1 : -1;
    if (next < 0 || next >= shown.length) return;
    e.preventDefault();
    pick(next);
    rows.current?.querySelectorAll('button')[next]?.focus();
  };
  return (
    <Shell sidebar={sidebar} current="inbox" {...(modal ? { modal } : {})} title={<Text role="heading">找老板的事</Text>}>
      <div className={styles['scroll']} data-ui-frame="inbox">
        <div className={styles['list']}>
          <div className={styles['tabs']}>
            <Pills
              label="筛选"
              value={tab}
              onChange={(v) => act?.inboxTab(v)}
              options={[
                { value: 'pending', label: '待处理', count: inbox.pending.length },
                { value: 'done', label: '已处理', count: inbox.resolved.length },
              ]}
            />
          </div>
          {/* 点列表行是换抽屉里的内容，不算点外面 */}
          <div className={styles['rows']} ref={rows} data-ui-slot="" data-drawer-keep="">
            {shown.length === 0 && (
              <div className={styles['clear']}>
                <EmptyState icon={Inbox} title={tab === 'pending' ? '暂无待处理' : '暂无已处理'} />
              </div>
            )}
            {shown.map((card, i) => (
              <InboxRow
                key={card.id}
                leading={<Avatar harness={card.harness} photo={card.avatar} badge={kindIcon(card.kind)} />}
                title={subjectOf(card)}
                summary={askOf(card)}
                meta={timeOf(card)}
                selected={i === index}
                onClick={() => pick(i)}
                onKeyDown={step}
              />
            ))}
            {later > 0 && (
              <div className={styles['more']}>
                <Button variant="ghost" size="sm" onClick={() => setLimit(limit + cardWindow)}>
                  还有 {later} 件
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>
      {current && (
        <Drawer
          label="详情"
          frame="inbox-drawer"
          head={
            <span className={styles['who']}>
              <Avatar harness={current.harness} photo={current.avatar} />
              <Text tone="secondary" truncate>{current.business ? `${current.business} · ${current.from}` : current.from}</Text>
            </span>
          }
          actions={<CardLinks card={current} go />}
          onClose={() => setPicked(undefined)}
        >
          <DecisionCard key={current.id} card={current} detail />
        </Drawer>
      )}
    </Shell>
  );
}
