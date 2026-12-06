import type { ReactNode } from 'react';
import { Pills, Placeholder, Surface, Text } from '../shared/ui/index.js';
import { statsRanges, useActions, type SidebarView, type StatsRange, type StatsView } from '../features/desk/index.js';
import { Shell } from './Shell.js';
import styles from './StatsPage.module.css';

const rangeWords: Record<StatsRange, string> = { today: '今天', '7d': '近 7 天', '30d': '近 30 天', all: '全部时间' };

/** 1234567 → “1.2M” */
const compact = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : `${Math.round(n)}`);
const usd = (n: number) => `$${n.toFixed(2)}`;
const duration = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  return minutes >= 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分` : `${minutes} 分`;
};

type Size = 's' | 'm' | 'l' | 'w' | 'xl';

/** 一张小组件：标题行 + 内容；尺寸 小 1×1、中 2×1、大 2×2、宽 4×1、特大 4×2 */
function Widget({ size, title, aside, frame, children }: { size: Size; title: string; aside?: ReactNode; frame: string; children: ReactNode }) {
  return (
    <Surface as="section" variant="panel" className={`${styles['widget']} ${styles[size]}`} frame={frame}>
      <div className={styles['widgetHead']}>
        <Text role="item">{title}</Text>
        <span className={styles['grow']} />
        {aside && <Text role="caption" tone="tertiary">{aside}</Text>}
      </div>
      <div className={styles['widgetBody']}>{children}</div>
    </Surface>
  );
}

/** 两列的键值：左边名字，右边数 */
function Pairs({ rows }: { rows: [string, string][] }) {
  return (
    <div className={styles['pairs']}>
      {rows.map(([k, v]) => (
        <div key={k} className={styles['pair']}>
          <Text role="secondary" tone="secondary">{k}</Text>
          <Text role="secondary" numeric>{v}</Text>
        </div>
      ))}
    </div>
  );
}

/** 点阵骨架：活动墙 52 周 × 7 天、节律 7 天 × 24 小时，一格一个灰点 */
function Dots({ columns, rows, className }: { columns: number; rows: number; className: string }) {
  return (
    <div className={className} aria-hidden="true">
      {Array.from({ length: columns * rows }, (_, i) => (
        <Placeholder key={i} shape="dot" />
      ))}
    </div>
  );
}

/**
 * 统计（Spec §3 统计 · 小组件网格）：花了多少 Token、钱和时间，花在哪个业务、哪个模型、哪个岗位。只读，不放任何设置（上限在设置 › 公司 › 用量）。
 * 照本项目 UI 实验的统计页：四列网格、行高 176、间距 16；页头右边选时间范围。
 * 引擎还没有按时间汇总的读取：数字写“—”，趋势、点阵、流向、排行画灰色骨架，不写 0（不是没花，是读不到）。
 */
export function StatsPage({ sidebar, stats, modal }: { sidebar: SidebarView; stats: StatsView; modal?: ReactNode }) {
  const act = useActions();
  const t = stats.totals;
  const none = stats.missing !== undefined;
  const show = (text: string) => (none ? '—' : text);
  const range = rangeWords[stats.range];
  return (
    <Shell
      sidebar={sidebar}
      current="stats"
      {...(modal ? { modal } : {})}
      title={<Text role="heading">统计</Text>}
      actions={<Pills label="时间范围" options={statsRanges} value={stats.range} onChange={(r) => act?.statsRange(r)} />}
    >
      <div className={styles['scroll']}>
        {stats.missing && <Text role="caption" tone="tertiary">{stats.missing}</Text>}
        <div className={styles['grid']}>
          <Widget size="l" title="用量" frame="stats-usage">
            <Text role="figure" numeric>{show(compact(t.totalTokens))}</Text>
            <Text role="caption" tone="tertiary">
              Token · {range}
              {!none && ` · ${t.sessions} 个会话 · ${t.turns} 轮`}
            </Text>
            <div className={styles['fill']}>
              <Placeholder shape="block" fill />
            </div>
          </Widget>
          <Widget size="s" title="估算花费" frame="stats-cost">
            <Text role="figure" numeric>{show(usd(t.cost))}</Text>
            <Placeholder shape="bar" />
            <Placeholder chars={6} />
            <Placeholder chars={5} />
          </Widget>
          <Widget size="s" title="缓存命中率" frame="stats-cache">
            <div className={styles['row']}>
              <Placeholder shape="circle" chars={5} />
              <Pairs
                rows={[
                  ['估算节省', show(usd(t.cacheSaved))],
                  ['缓存 Token', show(compact(t.cacheTokens))],
                ]}
              />
            </div>
          </Widget>
          <Widget size="m" title="工作时长" aside={`${range} · 本机时区`} frame="stats-work">
            <div className={styles['row']}>
              <div className={styles['column']}>
                <Text role="figure" numeric>{show(duration(t.workMs))}</Text>
                <Text role="caption" tone="tertiary">日均 —</Text>
                <Placeholder chars={8} />
              </div>
              <Dots columns={24} rows={7} className={styles['hourly'] ?? ''} />
            </div>
          </Widget>
          <Widget size="w" title="活动" aside="近一年" frame="stats-activity">
            <div className={styles['row']}>
              <div className={styles['column']}>
                <Text role="figure" numeric>—</Text>
                <Pairs
                  rows={[
                    ['最长连续', '—'],
                    ['有活动', '—'],
                    ['峰值单日', '—'],
                  ]}
                />
              </div>
              <Dots columns={52} rows={7} className={styles['wall'] ?? ''} />
            </div>
          </Widget>
          <Widget size="xl" title="算力流向" aside="业务 → 模型" frame="stats-flow">
            <div className={styles['row']}>
              <div className={styles['flow']} aria-hidden="true">
                {[3, 4].map((count, side) => (
                  <div key={side} className={styles['nodes']}>
                    {Array.from({ length: count }, (_, i) => (
                      <div key={i} className={styles['node']}>
                        <Placeholder shape="block" fill />
                      </div>
                    ))}
                  </div>
                ))}
              </div>
              <div className={styles['ranking']}>
                <Text role="secondary" tone="secondary">岗位排行</Text>
                {Array.from({ length: 6 }, (_, i) => (
                  <div key={i} className={styles['rank']} aria-hidden="true">
                    <div className={styles['row']}>
                      <Placeholder chars={4 + (i % 3)} />
                      <span className={styles['grow']} />
                      <Placeholder chars={3} />
                    </div>
                    <Placeholder shape="bar" />
                  </div>
                ))}
              </div>
            </div>
          </Widget>
        </div>
      </div>
    </Shell>
  );
}
