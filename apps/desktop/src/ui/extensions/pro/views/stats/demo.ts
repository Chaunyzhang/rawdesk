/**
 * 模拟引擎（浏览器预览）用的统计数：拿模拟公司自己的业务、岗位和模型名，按固定种子生成，同一个时间范围每次一样。
 * 真引擎不用它：汇总接口没接上前，真引擎下统计页是零数据的样子。接口有了以后这份由数据层（features/desk）的模拟引擎给，这里删掉。
 */
import { dayKey, type Day, type Flow, type Range, type StatsView } from './model.js';

/** 每百万 Token 的美元价（缓存读 / 新输入 / 输出），只用来估模拟花费 */
const PRICE = { cache: 0.3, input: 3, output: 15 };

function rng(seed: number) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function day(date: Date, total: number): Day {
  const cacheTokens = Math.round(total * 0.63);
  const outputTokens = Math.round(total * 0.11);
  const inputTokens = total - cacheTokens - outputTokens;
  const cost = (cacheTokens * PRICE.cache + inputTokens * PRICE.input + outputTokens * PRICE.output) / 1e6;
  return { day: dayKey(date), cacheTokens, inputTokens, outputTokens, totalTokens: total, workMs: total * 1.6, cost };
}

/** 一年：工作日多、周末少，慢慢长起来，早期有些空着的日子；今天只过了一半 */
function year(now: number): Day[] {
  const r = rng(7);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const out: Day[] = [];
  for (let i = 363; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    const wd = d.getDay();
    const growth = 0.25 + 0.75 * (1 - i / 364);
    const idle = r() < (i > 200 ? 0.28 : i > 30 ? 0.1 : 0.03) || (wd === 0 && r() < 0.5);
    let total = idle ? 0 : Math.round((wd === 0 || wd === 6 ? 0.45 : 1) * growth * (6e6 + r() * 9e6) * (r() < 0.04 ? 2.4 : 1));
    if (i === 0) total = Math.round(total * 0.55);
    out.push(day(d, total));
  }
  return out;
}

export interface DemoNames {
  businesses: string[];
  roles: { name: string }[];
  /** [模型, 厂商] */
  models: [string, string][];
}

export function demoStats(range: Range, names: DemoNames, now = Date.now()): StatsView {
  const activity = year(now);
  const r = rng(range.length * 131 + 3);
  const n = range === 'today' ? 1 : range === '7d' ? 7 : range === '30d' ? 30 : activity.length;
  const daily = activity.slice(-n);
  const sum = (f: (d: Day) => number) => daily.reduce((s, d) => s + f(d), 0);
  const totalTokens = sum((d) => d.totalTokens);
  const cacheTokens = sum((d) => d.cacheTokens);
  const cost = sum((d) => d.cost);

  const sources = ['世界直属', ...names.businesses];
  const weights = [0.42, 0.21, 0.19, 0.1, 0.08];
  const models = names.models.slice(0, 5);
  const srcW = sources.map((_, i) => 0.62 ** i * (0.8 + r() * 0.4));
  const srcSum = srcW.reduce((a, b) => a + b, 0) || 1;
  const flows: Flow[] = [];
  sources.forEach((source, i) =>
    models.forEach(([model], j) => {
      const tokens = Math.round(totalTokens * ((srcW[i] ?? 0) / srcSum) * (weights[j] ?? 0.05) * (0.5 + r()));
      if (tokens > 0) flows.push({ source, model, tokens });
    }),
  );

  const byVendor = new Map<string, number>();
  for (const f of flows) {
    const vendor = models.find(([m]) => m === f.model)?.[1] ?? '其他';
    byVendor.set(vendor, (byVendor.get(vendor) ?? 0) + f.tokens * (vendor === 'Claude Code' ? 1.2 : 0.8));
  }
  const vendorSum = [...byVendor.values()].reduce((a, b) => a + b, 0) || 1;
  const byProvider = [...byVendor.entries()].map(([provider, v]) => ({ provider, cost: (cost * v) / vendorSum })).sort((a, b) => b.cost - a.cost);

  // 星期 × 小时：上午、下午两个高峰，深夜一点；周末少
  const weekday = (new Date(now).getDay() + 6) % 7;
  const hourly = Array.from({ length: 7 }, (_, wd) =>
    Array.from({ length: 24 }, (_, h) => {
      if (range === 'today' && wd !== weekday) return 0;
      const work = Math.exp(-((h - 11) ** 2) / 6) + 0.9 * Math.exp(-((h - 16) ** 2) / 8) + 0.35 * Math.exp(-((h - 23) ** 2) / 3);
      return Math.max(0, Math.round((totalTokens / 160) * work * (wd >= 5 ? 0.35 : 1) * (0.6 + r() * 0.8)));
    }),
  );

  const rw = names.roles.map((_, i) => 0.7 ** i * (0.7 + r() * 0.6));
  const rwSum = rw.reduce((a, b) => a + b, 0) || 1;
  const last14 = activity.slice(-14);
  const ranking = names.roles
    .map((role, i) => {
      const share = (rw[i] ?? 0) / rwSum;
      return { name: role.name, tokens: Math.round(totalTokens * share), share, last14: last14.map((d) => d.totalTokens * share * (0.5 + r())) };
    })
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8);

  const before = n < activity.length ? activity.slice(-2 * n, -n) : [];
  const bsum = (f: (d: Day) => number) => before.reduce((s, d) => s + f(d), 0);
  const sessions = Math.round(totalTokens / 180_000);
  return {
    range,
    daily,
    activity,
    flows,
    byProvider,
    hourly,
    ranking,
    prev: before.length
      ? { totalTokens: bsum((d) => d.totalTokens), cost: bsum((d) => d.cost), workMs: bsum((d) => d.workMs), cacheShare: bsum((d) => d.totalTokens) ? bsum((d) => d.cacheTokens) / bsum((d) => d.totalTokens) : null }
      : null,
    totals: {
      totalTokens,
      cacheTokens,
      inputTokens: sum((d) => d.inputTokens),
      outputTokens: sum((d) => d.outputTokens),
      sessions,
      turns: sessions * 14,
      workMs: sum((d) => d.workMs),
      cost,
      cacheShare: totalTokens ? cacheTokens / totalTokens : null,
      cacheSaved: (cacheTokens * (PRICE.input - PRICE.cache)) / 1e6,
    },
  };
}
