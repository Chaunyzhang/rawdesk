import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Globe, ChartColumn, Inbox, Layers, Network, Search, Settings, UserRound, type LucideIcon } from 'lucide-react';
import { useActions, type InboxView, type SidebarView } from '../../../../features/desk/index.js';
import { proRoot } from '../../theme/tokens.js';
import { Row } from '../../ui/parts.js';
import { fade, sheet } from '../../ui/springs.js';
import { askOf, subjectOf } from '../cards/kinds.js';
import { settingsGroups } from '../settings/SettingsDialog.js';
import { companySections } from '../settings/CompanySettingsDialog.js';
import styles from './QuickJump.module.css';

interface Hit {
  key: string;
  group: string;
  icon: LucideIcon;
  label: string;
  note?: string;
  go: () => void;
}

/**
 * 搜索 / 快速跳转：侧栏顶上的搜索钮或 ⌘K 打开（和 CSS 版同一份结果、同一个位置：横向居中、离顶 112、宽 560，结果变多时上沿不动）。
 * 分组：页面、岗位（灰字写在哪个业务）、业务（进业务）、找老板的事（每一件）、设置的各分区。↑↓ 选（选中块用弹簧滑），回车去，Esc 或点外面关上。
 */
export function QuickJump({ open, sidebar, inbox }: { open: boolean; sidebar: SidebarView; inbox: InboxView }) {
  return createPortal(<AnimatePresence>{open && <Panel key="jump" sidebar={sidebar} inbox={inbox} />}</AnimatePresence>, proRoot());
}

function Panel({ sidebar, inbox }: { sidebar: SidebarView; inbox: InboxView }) {
  const act = useActions();
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const close = () => act?.jump(false);
  const then = (f: () => void) => () => {
    close();
    f();
  };
  const all: Hit[] = [
    { key: 'page:inbox', group: '页面', icon: Inbox, label: '找老板的事', go: then(() => act?.go('inbox')) },
    { key: 'page:org', group: '页面', icon: Network, label: '架构', go: then(() => act?.go('org')) },
    { key: 'page:stats', group: '页面', icon: ChartColumn, label: '统计', go: then(() => act?.go('stats')) },
    ...[...sidebar.top.map((r) => ({ r, b: undefined as string | undefined })), ...sidebar.orgs.flatMap((g) => g.roles.map((r) => ({ r, b: g.name ?? '未命名组织' })))].map(({ r, b }) => ({
      key: `role:${r.id}`,
      group: '岗位',
      icon: UserRound,
      label: r.name,
      note: b ?? '世界直属',
      go: then(() => act?.open(r.id)),
    })),
    ...sidebar.orgs.map((g) => ({ key: `org:${g.id}`, group: '组织', icon: Layers, label: g.name ?? '未命名组织', go: then(() => act?.enter(g.id)) })),
    ...inbox.pending.map((c) => ({ key: `item:${c.id}`, group: '找老板的事', icon: Inbox, label: subjectOf(c), note: askOf(c), go: then(() => act?.openItem(c.id)) })),
    ...companySections.map((s) => ({ key: `company:${s.key}`, group: '设置', icon: Globe, label: s.label, note: '世界设置', go: then(() => act?.company(s.key)) })),
    ...settingsGroups.flatMap((g) => g.sections.map((s) => ({ key: `settings:${s.key}`, group: '设置', icon: Settings, label: s.label, note: '设置', go: then(() => act?.settings(s.key)) }))),
  ];
  const q = query.trim().toLowerCase();
  const hits = q ? all.filter((h) => `${h.label} ${h.note ?? ''} ${h.group}`.toLowerCase().includes(q)) : all;
  const current = Math.min(at, Math.max(hits.length - 1, 0));
  useEffect(() => {
    list.current?.querySelector('[data-hit-current]')?.scrollIntoView({ block: 'nearest' });
  }, [current, q]);
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (hits.length) setAt((current + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      hits[current]?.go();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };
  const groups = [...new Set(hits.map((h) => h.group))];
  return (
    <motion.div className={styles['scrim']} initial={{ opacity: 0 }} animate={{ opacity: 1, transition: fade }} exit={{ opacity: 0, transition: fade }} onClick={close}>
      <motion.div
        role="dialog"
        aria-modal="true"
        aria-label="搜索"
        className={styles['panel']}
        initial={{ opacity: 0, scale: 0.97, y: -6 }}
        animate={{ opacity: 1, scale: 1, y: 0, transition: sheet }}
        exit={{ opacity: 0, scale: 0.98, transition: fade }}
        onClick={(e) => e.stopPropagation()}
      >
        <label className={styles['search']}>
          <Search size={18} strokeWidth={1.9} aria-hidden />
          <input
            aria-label="搜索岗位、组织、找老板的事、设置"
            placeholder="搜索岗位、组织、找老板的事、设置"
            value={query}
            autoFocus
            onChange={(e) => {
              setQuery(e.target.value);
              setAt(0);
            }}
            onKeyDown={keys}
          />
        </label>
        <div className={styles['list']} ref={list}>
          {hits.length === 0 && <p className={styles['none']}>未找到“{query.trim()}”</p>}
          {groups.map((g) => (
            <section key={g} className={styles['group']} aria-label={g}>
              <h3>{g}</h3>
              {hits.map((h, i) => {
                if (h.group !== g) return null;
                const I = h.icon;
                return (
                  <div key={h.key} {...(i === current ? { 'data-hit-current': '' } : {})} onMouseMove={() => i !== current && setAt(i)}>
                    <Row group="jump" current={i === current} aria-current={undefined} lead={<I size={16} strokeWidth={1.75} />} meta={h.note && <span className={styles['note']}>{h.note}</span>} onClick={h.go}>
                      {h.label}
                    </Row>
                  </div>
                );
              })}
            </section>
          ))}
        </div>
      </motion.div>
    </motion.div>
  );
}
