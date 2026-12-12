/**
 * 统计页的数据形状和换算（照 UI 实验 stats/rawdesk/data.ts 的形状重写）：按天的 Token 和花费、近一年活动、业务 → 模型的流量、
 * 按厂商的花费、星期 × 小时的工作量、岗位排行。形状由数据层（features/desk 的 statsView）给，这里只做换算。
 */

import { statsRanges, type StatsDay, type StatsRange, type StatsView } from '../../../../features/desk/index.js';

export type { StatsView };
export type Range = StatsRange;
export const ranges: readonly (readonly [Range, string])[] = statsRanges.map((r) => [r.value, r.label] as const);
export const rangeWord: Record<Range, string> = { today: '今天', '7d': '近 7 天', '30d': '近 30 天', all: '全部时间' };
export const prevWord: Record<Range, string> = { today: '较昨天', '7d': '较前 7 天', '30d': '较前 30 天', all: '' };

/** 一天（或按周合并后的一段，end 是最后一天） */
export type Day = StatsDay & { end?: string };
export type Flow = StatsView['flows'][number];
export type RankRow = StatsView['ranking'][number];
export type Totals = StatsView['totals'];

/** 按天的列表是空的（读不到）时补一串零，图照常画出骨架（活动墙的格子、趋势的刻度） */
export function withSkeleton(view: StatsView, now = Date.now()): StatsView {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const days = (n: number): Day[] =>
    Array.from({ length: n }, (_, i) => {
      const d = new Date(today);
      d.setDate(today.getDate() - (n - 1 - i));
      return { day: dayKey(d), cacheTokens: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, workMs: 0, cost: 0 };
    });
  const n = view.range === 'today' ? 1 : view.range === '7d' ? 7 : 30;
  return { ...view, daily: view.daily.length ? view.daily : days(n), activity: view.activity.length ? view.activity : days(364) };
}

/* ---------- 写数字 ---------- */

const compactFmt = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumSignificantDigits: 3 });
export const compact = (v: number) => compactFmt.format(v);
export const pct = (v: number) => `${Math.round(v * 100)}%`;
export const usd = (v: number) => `$${v.toFixed(2)}`;
export function duration(ms: number): string {
  const m = Math.round(ms / 60000);
  // 有活但不满半分钟：写“不到 1 分钟”，不写 0（0 是没干活）
  if (m === 0 && ms > 0) return '不到 1 分钟';
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  return h < 100 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`;
}
export const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export function dayLabel(key: string): string {
  const [, m, d] = key.split('-');
  return `${Number(m)}/${Number(d)}`;
}
export const weekdays = ['一', '二', '三', '四', '五', '六', '日'] as const;

/** 连续活跃天数（到今天；今天还没动就到昨天）、最长连续、有活动的天数、峰值那天 */
export function streaks(days: readonly Day[]) {
  let i = days.length - 1;
  if ((days[i]?.totalTokens ?? 0) <= 0) i--;
  let current = 0;
  while (i >= 0 && (days[i]?.totalTokens ?? 0) > 0) {
    current++;
    i--;
  }
  let longest = 0;
  let run = 0;
  for (const d of days) {
    run = d.totalTokens > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  const peak = days.reduce<Day | undefined>((p, d) => (!p || d.totalTokens > p.totalTokens ? d : p), undefined);
  return { current, longest, peak, active: days.filter((d) => d.totalTokens > 0).length };
}

/** 长的时间段按 7 天合并（读起来更清楚） */
export function weekly(days: readonly Day[]): Day[] {
  const out: Day[] = [];
  for (let i = 0; i < days.length; i += 7) {
    const c = days.slice(i, i + 7);
    const sum = (k: 'cacheTokens' | 'inputTokens' | 'outputTokens' | 'totalTokens' | 'workMs' | 'cost') => c.reduce((a, d) => a + d[k], 0);
    const first = c[0];
    const last = c.at(-1);
    if (!first || !last) continue;
    out.push({ day: first.day, end: last.day, cacheTokens: sum('cacheTokens'), inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), totalTokens: sum('totalTokens'), workMs: sum('workMs'), cost: sum('cost') });
  }
  return out;
}

/** 热度分五档：0 = 没有；其余按非零值的四分位 */
export function heatLevels(values: readonly number[]): (v: number) => number {
  const nz = values.filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p: number) => nz[Math.floor((nz.length - 1) * p)] ?? 0;
  const cuts = [q(0.25), q(0.5), q(0.75)] as const;
  return (v) => (v <= 0 ? 0 : v <= cuts[0] ? 1 : v <= cuts[1] ? 2 : v <= cuts[2] ? 3 : 4);
}

/** 算力流向：两边各留最大的 6 个，其余并成“其他” */
export interface FlowModel {
  sources: [string, number][];
  models: [string, number][];
  links: { source: string; target: string; value: number }[];
  total: number;
}

const FOLD = 6;
function fold(m: Map<string, number>, other: string) {
  const sorted = [...m.entries()].sort((a, b) => b[1] - a[1]);
  if (sorted.length <= FOLD + 1) return { list: sorted, keep: new Set(sorted.map((s) => s[0])) };
  const rest = sorted.slice(FOLD).reduce((s, [, v]) => s + v, 0);
  return { list: [...sorted.slice(0, FOLD), [other, rest] as [string, number]], keep: new Set(sorted.slice(0, FOLD).map((s) => s[0])) };
}

export function flowModel(flows: readonly Flow[]): FlowModel {
  const src = new Map<string, number>();
  const mod = new Map<string, number>();
  for (const f of flows) {
    src.set(f.source, (src.get(f.source) ?? 0) + f.tokens);
    mod.set(f.model, (mod.get(f.model) ?? 0) + f.tokens);
  }
  const S = fold(src, '其他业务');
  const M = fold(mod, '其他模型');
  const agg = new Map<string, number>();
  for (const f of flows) {
    const k = `${S.keep.has(f.source) ? f.source : '其他业务'}\u0000${M.keep.has(f.model) ? f.model : '其他模型'}`;
    agg.set(k, (agg.get(k) ?? 0) + f.tokens);
  }
  return {
    sources: S.list,
    models: M.list,
    links: [...agg.entries()].map(([k, value]) => {
      const [source = '', target = ''] = k.split('\u0000');
      return { source, target, value };
    }),
    total: S.list.reduce((s, [, v]) => s + v, 0),
  };
}
