import { BriefcaseBusiness, ChartColumn, Inbox, Network, Search, Settings, UserRound, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon, Input, ListRow, SectionLabel, Surface, Text } from '../shared/ui/index.js';
import { useActions, type InboxView, type SidebarView } from '../features/desk/index.js';
import { askOf, subjectOf } from './DecisionCard.js';
import { settingsSections } from './SettingsDialog.js';
import { companySections } from './CompanySettingsDialog.js';
import styles from './QuickJump.module.css';

interface Hit {
  key: string;
  group: string;
  icon: LucideIcon;
  label: string;
  /** 名字后面的灰字：岗位在哪个业务、那件事是谁找的 */
  note?: string;
  go: () => void;
}

/**
 * 搜索 / 快速跳转（Spec §3 侧栏 · 搜索）：侧栏顶上的搜索钮或 ⌘K 打开。顶上一个输入框，下面按类分组的结果：
 * 页面、岗位、业务（进它的侧栏二级页）、找老板的事（每一件）、设置（本机）和公司设置的各分区。↑↓ 选，回车去，Esc 或点外面关上。只用数据层现有的 view。
 */
export function QuickJump({ sidebar, inbox }: { sidebar: SidebarView; inbox: InboxView }) {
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
    ...[...sidebar.top.map((r) => ({ r, b: undefined as string | undefined })), ...sidebar.businesses.flatMap((b) => b.roles.map((r) => ({ r, b: b.name ?? '未命名业务' })))].map(({ r, b }) => ({
      key: `role:${r.id}`,
      group: '岗位',
      icon: UserRound,
      label: r.name,
      ...(b ? { note: b } : { note: '世界直属' }),
      go: then(() => act?.open(r.id)),
    })),
    // 业务：进它的侧栏二级页（Pro 2026-12-06 定：搜索是找地方的，业务设置从业务的“⋯”进）
    ...sidebar.businesses.map((b) => ({ key: `business:${b.id}`, group: '业务', icon: BriefcaseBusiness, label: b.name ?? '未命名业务', go: then(() => act?.enter(b.id)) })),
    ...inbox.pending.map((c) => ({ key: `item:${c.id}`, group: '找老板的事', icon: Inbox, label: subjectOf(c), note: askOf(c), go: then(() => act?.openItem(c.id)) })),
    // 设置按主体分层（老板 2026-12-06）：本机的写“设置”，公司的写“公司设置”；业务、岗位的设置从它们的“⋯”进
    ...companySections.map((s) => ({ key: `company:${s.key}`, group: '设置', icon: Settings, label: s.label, note: '世界设置', go: then(() => act?.company(s.key)) })),
    ...settingsSections.map((s) => ({ key: `settings:${s.key}`, group: '设置', icon: Settings, label: s.label, note: '设置', go: then(() => act?.settings(s.key)) })),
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
    <Surface variant="scrim" className={styles['scrim']}>
      <div className={styles['backdrop']} onClick={close} />
      <Surface variant="overlay" className={styles['panel']} frame="jump" dialog="搜索">
        <div className={styles['search']}>
          <Icon icon={Search} />
          <span className={styles['field']}>
            <Input
              label="搜索岗位、业务、找老板的事、设置"
              placeholder="搜索岗位、业务、找老板的事、设置"
              value={query}
              autoFocus
              onChange={(e) => {
                setQuery(e.target.value);
                setAt(0);
              }}
              onKeyDown={keys}
            />
          </span>
        </div>
        <div className={styles['list']} ref={list}>
          {hits.length === 0 && (
            <div className={styles['none']}>
              <Text role="secondary" tone="tertiary">未找到“{query.trim()}”</Text>
            </div>
          )}
          {groups.map((g) => (
            <section key={g} className={styles['group']} aria-label={g}>
              <SectionLabel>{g}</SectionLabel>
              {hits.map((h, i) =>
                h.group === g ? (
                  <div key={h.key} {...(i === current ? { 'data-hit-current': '' } : {})} onMouseMove={() => i !== current && setAt(i)}>
                    <ListRow leading={<Icon icon={h.icon} />} selected={i === current} onClick={h.go} trailing={h.note && <Text role="caption" tone="tertiary" truncate>{h.note}</Text>}>
                      <Text tone="primary" truncate>{h.label}</Text>
                    </ListRow>
                  </div>
                ) : null,
              )}
            </section>
          ))}
        </div>
      </Surface>
    </Surface>
  );
}
