import { motion, useSpring, useTransform } from 'motion/react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { SidebarView } from '../../../../features/desk/index.js';
import { Shell } from '../../shell/Shell.js';
import { Segmented } from '../../ui/controls.js';
import { phys, sheet } from '../../ui/springs.js';
import { ActivityWall, CacheRing, FlowChart, HourlyDots, parts, TrendBars } from './charts.js';
import { compact, duration, flowModel, pct, prevWord, rangeWord, ranges, streaks, usd, weekly, withSkeleton, type Day, type Range, type StatsView } from './model.js';
import styles from './Stats.module.css';

/** 和上一段比：一枚灰色小胶囊，不用红绿（数字本身才是新闻） */
function Delta({ now, before, title }: { now: number; before: number | null | undefined; title?: string }) {
  if (!before) return null;
  const d = (now - before) / before;
  if (!Number.isFinite(d)) return null;
  return (
    <span className={styles['delta']} title={title}>
      {d >= 0 ? '↑' : '↓'} {Math.abs(Math.round(d * 100))}%
    </span>
  );
}

/** 大数字：数据变了沿弹簧滚过去（K.settle 同一组参数） */
function Num({ value, format, unit }: { value: number | undefined; format: (v: number) => string; unit?: string }) {
  const v = useSpring(value ?? 0, { stiffness: 150, damping: 17 });
  useEffect(() => v.set(value ?? 0), [v, value]);
  const text = useTransform(v, (x) => format(x));
  return (
    <span className={styles['num']}>
      <motion.span className={styles['value']}>{value === undefined ? '—' : text}</motion.span>
      {unit && <small>{unit}</small>}
    </span>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className={styles['legend']}>
      <i style={{ background: `var(${color})` }} />
      {label}
    </span>
  );
}

type Size = 's' | 'm' | 'l' | 'w' | 'xl';

/** 一张卡（小组件的五种形态：小 1×1 · 中 2×1 · 大 2×2 · 宽 4×1 · 特大 4×2），按顺序错开浮上来 */
function Widget({ size, title, aside, i, children }: { size: Size; title: string; aside?: ReactNode; i: number; children: ReactNode }) {
  return (
    <motion.section className={styles['widget']} data-size={size} aria-label={title} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0, transition: { ...sheet, delay: 0.04 * i } }}>
      <header className={styles['head']}>
        <h2>{title}</h2>
        {aside && <span className={styles['aside']}>{aside}</span>}
      </header>
      <div className={styles['body']}>{children}</div>
    </motion.section>
  );
}

/* ---------------- 用量（大） ---------------- */
function Usage({ data }: { data: StatsView }) {
  const { totals, prev, range } = data;
  return (
    <Widget size="l" i={0} title="用量" aside={parts.map(([k, label, color]) => <Legend key={k} color={color} label={label} />)}>
      <div className={styles['hero']}>
        <Num value={data.missing ? undefined : totals.totalTokens} format={compact} />
        <Delta now={totals.totalTokens} before={prev?.totalTokens} title={prevWord[range]} />
      </div>
      <div className={styles['cap']}>
        {data.missing ? `Token · ${rangeWord[range]}` : `Token · ${rangeWord[range]} · ${totals.sessions.toLocaleString()} 个会话 · ${totals.turns.toLocaleString()} 轮`}
      </div>
      <TrendBars daily={data.daily} className={styles['trend']} />
    </Widget>
  );
}

/* ---------------- 估算花费（小） ---------------- */
const shareInk = ['--p-v1', '--p-v3', '--p-ink-3'];

/** 比例条：每段挂在弹簧上；指针放到一段（或它那行图例）上，它鼓起来、从别的段那里抢一点宽度 */
function ShareBar({ rows }: { rows: { name: string; share: number; color: string }[] }) {
  const [hot, setHot] = useState(-1);
  return (
    <>
      <span className={styles['share']} onPointerLeave={() => setHot(-1)}>
        {rows.map((r, i) => (
          <motion.i
            key={r.name}
            style={{ background: `var(${r.color})`, originX: 0 }}
            onPointerEnter={() => setHot(i)}
            initial={{ flexGrow: 0 }}
            animate={{ flexGrow: r.share * (hot === i ? 1.4 : 1), scaleY: hot === i ? 1.7 : 1, opacity: hot < 0 || hot === i ? 1 : 0.55 }}
            whileTap={{ scaleY: 1.15 }}
            transition={{ flexGrow: phys.settle, scaleY: phys.cell, opacity: phys.touch }}
          />
        ))}
      </span>
      <div className={styles['list']} onPointerLeave={() => setHot(-1)}>
        {rows.map((r, i) => (
          <div key={r.name} data-on={hot === i || undefined} onPointerEnter={() => setHot(i)}>
            <Legend color={r.color} label={r.name} />
            <span>{pct(r.share)}</span>
          </div>
        ))}
        {!rows.length && <span className={styles['quiet']}>暂无数据</span>}
      </div>
    </>
  );
}

function Cost({ data }: { data: StatsView }) {
  const { totals, prev, byProvider } = data;
  const total = byProvider.reduce((s, p) => s + p.cost, 0);
  const top = byProvider.slice(0, 2).map((p) => ({ name: p.provider, cost: p.cost }));
  const rest = byProvider.slice(2).reduce((s, p) => s + p.cost, 0);
  const rows = total ? [...top, ...(byProvider.length > 2 ? [{ name: '其他', cost: rest }] : [])].map((r, i) => ({ name: r.name, share: r.cost / total, color: shareInk[i] ?? '--p-ink-3' })) : [];
  return (
    <Widget size="s" i={1} title="估算花费" aside={<Delta now={totals.cost} before={prev?.cost} title={prevWord[data.range]} />}>
      <Num value={data.missing ? undefined : totals.cost} format={usd} />
      <ShareBar rows={rows} />
    </Widget>
  );
}

/* ---------------- 缓存命中率（小） ---------------- */
function Cache({ data }: { data: StatsView }) {
  const { totals } = data;
  return (
    <Widget size="s" i={2} title="缓存命中率">
      <div className={styles['cache']}>
        <CacheRing share={totals.cacheShare} className={styles['ring']} />
        <div className={styles['kv']}>
          <div>
            <span>估算节省</span>
            <b>{totals.totalTokens ? usd(totals.cacheSaved) : '—'}</b>
          </div>
          <div>
            <span>缓存 Token</span>
            <b>{totals.totalTokens ? compact(totals.cacheTokens) : '—'}</b>
          </div>
        </div>
      </div>
    </Widget>
  );
}

/* ---------------- 工作时长（中） ---------------- */

/** 小折线：只有一条线，没有坐标 */
function Sparkline({ series }: { series: readonly number[] }) {
  const peak = Math.max(0, ...series);
  if (series.length < 2 || peak === 0) return null;
  const line = series.map((v, i) => `${i ? 'L' : 'M'}${((100 * i) / (series.length - 1)).toFixed(2)} ${(22 - (20 * v) / peak).toFixed(2)}`).join('');
  return (
    <svg className={styles['spark']} viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden>
      <motion.path d={line} fill="none" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ ...phys.settle, delay: 0.1 }} />
    </svg>
  );
}

function Work({ data }: { data: StatsView }) {
  const { totals, prev, daily, hourly } = data;
  const worked = daily.filter((d) => d.workMs > 0);
  const series = (f: (d: Day) => number) => (daily.length > 1 ? (daily.length > 60 ? weekly(daily) : daily).map(f) : []);
  return (
    <Widget size="m" i={3} title="工作时长" aside={`${rangeWord[data.range]} · 本机时区`}>
      <div className={styles['split']}>
        <div className={styles['col']}>
          <Num value={data.missing ? undefined : totals.workMs} format={duration} />
          <div className={styles['cap']}>
            {worked.length ? `日均 ${duration(totals.workMs / worked.length)}` : '暂无数据'}
            <Delta now={totals.workMs} before={prev?.workMs} title={prevWord[data.range]} />
          </div>
          <div className={styles['sparkBox']}>
            <Sparkline series={series((d) => d.workMs)} />
          </div>
        </div>
        <HourlyDots matrix={hourly} className={styles['fill']} />
      </div>
    </Widget>
  );
}

/* ---------------- 活动（宽） ---------------- */
function Activity({ data }: { data: StatsView }) {
  const s = useMemo(() => streaks(data.activity), [data.activity]);
  return (
    <Widget size="w" i={4} title="活动" aside="近一年">
      <div className={styles['split']}>
        <div className={styles['col']} data-wide="">
          <Num value={data.missing ? undefined : s.current} format={(v) => String(Math.round(v))} unit="天连续" />
          <div className={styles['kv']} data-row="">
            <div>
              <span>最长连续</span>
              <b>{s.longest} 天</b>
            </div>
            <div>
              <span>活跃</span>
              <b>{s.active} 天</b>
            </div>
            <div>
              <span>峰值单日</span>
              <b>{s.peak?.totalTokens ? compact(s.peak.totalTokens) : '—'}</b>
            </div>
          </div>
        </div>
        <div className={styles['wallBox']}>
          <ActivityWall days={data.activity} peak={s.peak?.day ?? ''} className={styles['wall']} />
          <span className={styles['ramp']} aria-label="颜色：Token 从少到多">
            少
            {['--p-heat0', '--p-v4', '--p-v3', '--p-v2', '--p-v1'].map((c) => (
              <i key={c} style={{ background: `var(${c})` }} />
            ))}
            多
          </span>
        </div>
      </div>
    </Widget>
  );
}

/* ---------------- 算力流向（特大） ---------------- */
const rankBar = { rest: { scaleY: 1, scaleX: 1 }, hot: { scaleY: 2, scaleX: 1 }, press: { scaleY: 1.3, scaleX: 0.985 } };

function Flow({ data }: { data: StatsView }) {
  const model = useMemo(() => flowModel(data.flows), [data.flows]);
  const top = data.ranking[0]?.tokens || 1;
  return (
    <Widget size="xl" i={5} title="算力流向" aside={model.total ? `业务 → 模型 · ${compact(model.total)}` : '暂无数据'}>
      <div className={styles['split']} data-flow="">
        {model.total ? <FlowChart model={model} className={styles['fill']} /> : <p className={styles['none']}>{data.missing ? '无法读取' : '暂无数据'}</p>}
        <div className={styles['rank']}>
          <div className={styles['sub']}>岗位排行</div>
          {data.ranking.length ? (
            <ol>
              {data.ranking.map((r, i) => (
                // 悬停：条沿弹簧变粗；按下压扁，松手晃回来
                <motion.li key={r.name} initial="rest" animate="rest" whileHover="hot" whileTap="press">
                  <span className={styles['rankName']}>{r.name}</span>
                  <span className={styles['rankNum']}>{compact(r.tokens)}</span>
                  <motion.span className={styles['rankBar']} variants={rankBar} transition={phys.cell}>
                    <motion.i initial={{ width: 0 }} animate={{ width: `${(100 * r.tokens) / top}%` }} transition={{ ...phys.settle, delay: i * 0.04 }} />
                  </motion.span>
                </motion.li>
              ))}
            </ol>
          ) : (
            <p className={styles['quiet']}>暂无数据</p>
          )}
        </div>
      </div>
    </Widget>
  );
}

/**
 * 统计（照 UI 实验的统计页）：像一个 app 的小组件，卡不多，每张是合并过的，形态各不相同。只读，不放任何设置（钱的上限在 设置 › 公司 › 用量）。
 *   ┌ 用量（大）：总 Token + 涨跌 + 趋势条 ┬ 估算花费（小）┬ 缓存命中率（小）┐
 *   │                                    ├ 工作时长（中）：时长 + 一周节律 ──┤
 *   ├ 活动（宽）：连续活跃 + 近一年活动墙 ────────────────────────────────┤
 *   └ 算力流向（特大）：业务 → 模型 + 岗位排行 ─────────────────────────────┘
 * 每个条、环、块、带子都挂在弹簧上；数字等宽、涨跌是灰色小胶囊。区域窄于 880px 退成两列。
 * 数据跟着引擎走，不用手动刷新。读不到（引擎还没有汇总读取）时画骨架、数字写“—”，页头写原因。
 */
export function StatsPage({ sidebar, view, range, onRange, demo = false }: { sidebar: SidebarView; view: StatsView; range: Range; onRange: (r: Range) => void; demo?: boolean }) {
  const data = useMemo(() => withSkeleton(view), [view]);
  return (
    <Shell sidebar={sidebar} page="stats" title="统计" actions={<Segmented pills label="时间范围" value={range} options={ranges} onChange={onRange} />}>
      <div className={styles['scroll']} data-ui-frame="stats">
        {view.missing && <p className={styles['note']}>{view.missing}</p>}
        {demo && <p className={styles['note']}>示例数据</p>}
        <div className={styles['grid']}>
          <Usage data={data} />
          <Cost data={data} />
          <Cache data={data} />
          <Work data={data} />
          <Activity data={data} />
          <Flow data={data} />
        </div>
      </div>
    </Shell>
  );
}
