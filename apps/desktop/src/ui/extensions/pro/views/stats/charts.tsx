/**
 * 统计页五张会动的图（照 UI 实验 stats/physics/charts.tsx 读懂后重写）：趋势条、缓存环、活动墙、一周节律、算力流向。
 * 都画在画布上，形状全挂在弹簧上（K 预设和实验同一组）：
 *   条：数据到了一根接一根从地面长起来；指针靠近那根变宽、两边让开；按下压扁，松手弹回，压力像水波传给两边。
 *   环：数值从 0 转到位、略过头；指针靠近被吸过去、变粗；按下缩，松手像拨了一下弦。
 *   块 / 点：指针像放大镜扫过；按下那块陷下去，松手一圈涟漪荡开。
 *   流带：有弹性的绳子；指针拉弯它，松手晃两下；按下像捏住水管，松手一股流量跑过去撞一下终点。
 * 颜色全从 Pro 主题读（深浅两套）；不做立体：没有高光、阴影、倾斜，只有大小、位置和明暗。
 */
import { memo, useMemo } from 'react';
import { K, sp, step, substeps, type Spring } from '../../core/spring.js';
import { reducedMotion } from '../../theme/motion.js';
import { cssVar } from '../../theme/tokens.js';
import { Stage, type Pt } from '../charts/stage.js';
import { hideTip, showTip, T } from '../charts/tip.js';
import { useStage } from '../charts/useStage.js';
import { compact, dayLabel, duration, heatLevels, usd, weekdays, weekly, type Day, type FlowModel } from './model.js';

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const font = (px: number, weight = 400) => `${weight} ${px}px ${cssVar('--p-font') || 'system-ui'}`;

/** 一帧读一次主题色（换主题时画布自己重画） */
function palette() {
  const v = (n: string) => cssVar(n);
  const v1 = v('--p-v1');
  const v2 = v('--p-v2');
  const v3 = v('--p-v3');
  const v4 = v('--p-v4');
  return { ink: v('--p-ink'), ink2: v('--p-ink-2'), ink3: v('--p-ink-3'), line: v('--p-line'), v1, v2, v3, v4, glint: v('--p-glint'), heat0: v('--p-heat0'), dot0: v('--p-heat-dot'), heat: [v('--p-heat0'), v4, v3, v2, v1] };
}
type Palette = ReturnType<typeof palette>;

/** Token 的三段：缓存 / 新输入 / 输出（颜色从深到浅叠上去） */
export const parts = [
  ['cacheTokens', '缓存', '--p-v3'],
  ['inputTokens', '新输入', '--p-v2'],
  ['outputTokens', '输出', '--p-v1'],
] as const;

/** 1、2、2.5、5 × 10ⁿ 里不小于 x 的那个 */
function niceStep(x: number): number {
  if (x <= 0) return 1;
  const e = 10 ** Math.floor(Math.log10(x));
  const f = x / e;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * e;
}

/* ================================================================== 趋势条 */

class TrendStage extends Stage {
  bars: Day[] = [];
  byWeek = false;
  /** 每根条 × 三段，单位 Token */
  v: Spring[][] = [];
  /** 指针吸引 0..1 */
  lift: Spring[] = [];
  /** 邻居让开（px） */
  push: Spring[] = [];
  /** 压扁：正 = 按扁，负 = 松手后拉长 */
  squash: Spring[] = [];
  /** 开始长之前还要等几秒 */
  wait: number[] = [];
  max = sp(1);
  ticks: number[] = [];
  focus = sp(0);
  hover = -1;
  held = -1;
  kicks: { i: number; at: number; v: number }[] = [];
  t = 0;
  x1 = 0;
  y0 = 8;
  y1 = 0;
  band = 0;
  bw = 0;
  stride = 1;

  set(bars: Day[], byWeek: boolean): void {
    const first = this.bars.length === 0;
    const same = bars.length === this.bars.length && byWeek === this.byWeek;
    this.bars = bars;
    this.byWeek = byWeek;
    const top = Math.max(1, ...bars.map((b) => b.totalTokens));
    const s = niceStep(top / 3);
    this.ticks = [0, s, 2 * s, 3 * s];
    this.max.to = 3 * s;
    if (first) this.max.snap(this.max.to);
    const reduced = reducedMotion();
    if (!same) {
      // 换了一组：从地面一根接一根长起来
      this.v = bars.map((b) => parts.map(([k]) => sp(0, b[k])));
      this.lift = bars.map(() => sp());
      this.push = bars.map(() => sp());
      this.squash = bars.map(() => sp());
      this.wait = bars.map((_, i) => (reduced ? 0 : i * Math.min(0.022, 0.6 / bars.length)));
      this.hover = -1;
      this.held = -1;
      this.kicks = [];
    } else {
      bars.forEach((b, i) => {
        parts.forEach(([k], j) => {
          const s = this.v[i]?.[j];
          if (s) s.to = b[k];
        });
        this.wait[i] = reduced ? 0 : i * 0.008;
      });
    }
    this.layout();
    this.wake();
  }

  layout(): void {
    const n = Math.max(1, this.bars.length);
    this.x1 = this.w - 46;
    this.y1 = this.h - 22;
    this.band = this.x1 / n;
    this.bw = Math.max(2, Math.min(12, this.band * 0.68));
    this.ctx.font = font(11);
    this.stride = Math.max(1, Math.ceil((this.ctx.measureText('11/30').width + 12) / this.band));
  }

  override move(): void {
    const p = this.p;
    const n = this.bars.length;
    const i = p && n && p.x >= -4 && p.x <= this.x1 + 4 ? clamp(Math.floor(p.x / this.band), 0, n - 1) : -1;
    this.focus.to = i >= 0 ? 1 : 0;
    if (i === this.hover) return;
    this.hover = i;
    for (let j = 0; j < n; j++) {
      const d = j - i;
      const lift = this.lift[j];
      const push = this.push[j];
      if (lift) lift.to = i < 0 ? 0 : d === 0 ? 1 : Math.abs(d) <= 3 ? 0.5 * Math.exp(-(d * d) / 1.3) : 0;
      if (push) push.to = i < 0 || d === 0 || Math.abs(d) > 4 ? 0 : Math.sign(d) * 2.6 * Math.exp(-((Math.abs(d) - 1) ** 2) / 2);
    }
    const b = this.bars[i];
    if (!b) return hideTip(this);
    const when = this.byWeek && b.end ? `${dayLabel(b.day)} – ${dayLabel(b.end)}` : dayLabel(b.day);
    const html =
      T.head(`${when} · ${compact(b.totalTokens)}`) +
      [...parts]
        .reverse()
        .map(([k, label, color]) => T.row(label, compact(b[k]), cssVar(color)))
        .join('') +
      T.quiet(`工作 ${duration(b.workMs)} · 花费 ${usd(b.cost)}`);
    const top = this.y1 - (b.totalTokens / this.max.to) * (this.y1 - this.y0);
    showTip(this, html, this.screen(this.band * (i + 0.5), top));
  }

  override press(): void {
    if (this.hover < 0) return;
    this.held = this.hover;
    const s = this.squash[this.held];
    if (s) s.to = 1;
  }

  override release(): void {
    const i = this.held;
    if (i < 0) return;
    this.held = -1;
    const s = this.squash[i];
    if (s) s.to = 0;
    if (reducedMotion()) return;
    // 推力往两边传：越远越小、越晚
    for (let d = 1; d <= 6; d++) for (const j of [i - d, i + d]) if (j >= 0 && j < this.bars.length) this.kicks.push({ i: j, at: this.t + d * 0.045, v: 7 * Math.exp(-0.5 * d) });
  }

  update(dt: number): boolean {
    this.t += dt;
    if (this.kicks.length) {
      this.kicks = this.kicks.filter((k) => {
        if (k.at > this.t) return true;
        const s = this.squash[k.i];
        if (s) s.v += k.v;
        return false;
      });
    }
    const eps = this.max.to * 1e-4;
    const moving = substeps(dt, (h) => {
      let m = step(this.max, h, K.settle, eps);
      if (step(this.focus, h, K.touch)) m = true;
      for (let i = 0; i < this.bars.length; i++) {
        const lift = this.lift[i];
        const push = this.push[i];
        const sq = this.squash[i];
        if (lift && step(lift, h, K.touch)) m = true;
        if (push && step(push, h, K.touch, 0.01)) m = true;
        if (sq && step(sq, h, sq.to > 0 ? K.touch : K.jelly)) m = true;
        const wait = this.wait[i] ?? 0;
        if (wait > 0) {
          this.wait[i] = wait - h;
          m = true;
          continue;
        }
        for (const s of this.v[i] ?? []) if (step(s, h, K.settle, eps)) m = true;
      }
      return m;
    });
    return moving || this.kicks.length > 0;
  }

  paint(ctx: CanvasRenderingContext2D): void {
    const c = palette();
    const { x1, y0, y1, band, bw } = this;
    const H = y1 - y0;
    const max = Math.max(1, this.max.x);
    // 横线 + 右边的刻度（换刻度时跟着轴滑）
    ctx.font = font(11);
    ctx.fillStyle = c.ink3;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.strokeStyle = c.line;
    ctx.lineWidth = 1;
    for (const t of this.ticks) {
      const y = Math.round(y1 - (t / max) * H) + 0.5;
      if (y < y0 - 4) continue;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(x1, y);
      ctx.stroke();
      ctx.fillText(compact(t), this.w, y);
    }
    // 日期：第一个贴左边，其余在条下面
    ctx.textBaseline = 'top';
    this.bars.forEach((b, i) => {
      if (i % this.stride) return;
      ctx.textAlign = i === 0 ? 'left' : 'center';
      ctx.fillText(dayLabel(b.day), i === 0 ? 0 : band * (i + 0.5), y1 + 9);
    });
    const colors = [c.v3, c.v2, c.v1];
    const f = this.focus.x;
    for (let i = 0; i < this.bars.length; i++) {
      const L = this.lift[i]?.x ?? 0;
      const S = this.squash[i]?.x ?? 0;
      const width = Math.min(band - 1, bw * (1 + 0.32 * L) * (1 + 0.16 * S));
      const k = 1 - 0.09 * S;
      const cx = band * (i + 0.5) + (this.push[i]?.x ?? 0);
      const gap = 1 + 1.4 * L;
      ctx.globalAlpha = 1 - 0.42 * f * (1 - L);
      const hs = (this.v[i] ?? []).map((s) => Math.max(0, (s.x / max) * H * k));
      const topPart = hs.reduce((a, hh, j) => (hh > 0.4 ? j : a), -1);
      let y = y1;
      hs.forEach((hh, j) => {
        if (hh <= 0.4) return;
        const isTop = j === topPart;
        const drawH = Math.max(0.6, hh - (isTop ? 0 : gap));
        const r = isTop ? Math.min(3, width / 2, drawH) : 0;
        ctx.fillStyle = colors[j] ?? c.v2;
        ctx.beginPath();
        ctx.roundRect(cx - width / 2, y - hh, width, drawH, [r, r, 0, 0]);
        ctx.fill();
        y -= hh;
      });
    }
    ctx.globalAlpha = 1;
  }
}

/** 每天一根（超过一个月按周合并），三段叠起来 */
export const TrendBars = memo(function TrendBars({ daily, className }: { daily: Day[]; className?: string | undefined }) {
  const byWeek = daily.length > 31;
  const bars = useMemo(() => (byWeek ? weekly(daily) : daily).slice(-52), [daily, byWeek]);
  const host = useStage((el) => new TrendStage(el), (s) => s.set(bars, byWeek), [bars, byWeek]);
  return <div ref={host} className={className} role="img" aria-label={`${byWeek ? '每周' : '每日'} Token 趋势`} />;
});

/* ================================================================== 缓存环 */

class RingStage extends Stage {
  share: number | null = null;
  val = sp();
  hov = sp();
  squash = sp();
  ox = sp();
  oy = sp();
  cx = 0;
  cy = 0;
  R = 0;
  thick = 8;
  S = 0;
  inside = false;

  set(share: number | null): void {
    this.share = share;
    this.val.to = clamp(share ?? 0, 0, 1);
    this.wake();
  }
  layout(): void {
    this.S = Math.min(this.w, this.h);
    this.cx = this.w / 2;
    this.cy = this.h / 2;
    this.thick = Math.max(7, Math.round(this.S / 13));
    this.R = (this.S / 2) * 0.9 - this.thick / 2;
  }
  override move(): void {
    const p = this.p;
    this.inside = !!p && Math.hypot(p.x - this.cx, p.y - this.cy) <= this.R + this.thick * 1.4;
    this.hov.to = this.inside ? 1 : 0;
    // 环朝指针歪一点，像被拉过去
    this.ox.to = this.inside && p ? clamp((p.x - this.cx) * 0.06, -3, 3) : 0;
    this.oy.to = this.inside && p ? clamp((p.y - this.cy) * 0.06, -3, 3) : 0;
  }
  override press(): void {
    if (this.inside) this.squash.to = 1;
  }
  override release(): void {
    if (!this.squash.to) return;
    this.squash.to = 0;
    // 拨了一下：弧转过头再回来
    if (!reducedMotion() && this.share) this.val.v += 1.1;
  }
  update(dt: number): boolean {
    return substeps(dt, (h) => {
      let m = step(this.val, h, K.settle, 1e-4);
      if (step(this.hov, h, K.touch)) m = true;
      if (step(this.ox, h, K.touch, 0.01)) m = true;
      if (step(this.oy, h, K.touch, 0.01)) m = true;
      if (step(this.squash, h, this.squash.to > 0 ? K.touch : K.jelly)) m = true;
      return m;
    });
  }
  paint(ctx: CanvasRenderingContext2D): void {
    const c = palette();
    const s = 1 - 0.06 * this.squash.x;
    const R = this.R;
    ctx.save();
    ctx.translate(this.cx + this.ox.x, this.cy + this.oy.x);
    ctx.scale(s, s);
    ctx.lineWidth = this.thick * (1 + 0.28 * this.hov.x);
    ctx.strokeStyle = c.heat0;
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, Math.PI * 2);
    ctx.stroke();
    const a = clamp(this.val.x, 0, 1);
    if (this.share && a > 0.002) {
      const g = ctx.createLinearGradient(-R, -R, R, R);
      g.addColorStop(0, c.v1);
      g.addColorStop(1, c.v3);
      ctx.strokeStyle = g;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(0, 0, R, -Math.PI / 2, -Math.PI / 2 + a * Math.PI * 2);
      ctx.stroke();
    }
    // 数字跟着弧数上去，但不显示过冲的那一截
    ctx.fillStyle = c.ink;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = font(Math.max(15, Math.round(this.S / 4.6)), 600);
    ctx.fillText(this.share === null ? '—' : `${Math.round(Math.min(this.val.x, this.val.to) * 100)}%`, 0, 1);
    ctx.restore();
  }
}

export const CacheRing = memo(function CacheRing({ share, className }: { share: number | null; className?: string | undefined }) {
  const host = useStage((el) => new RingStage(el), (s) => s.set(share), [share]);
  return <div ref={host} className={className} role="img" aria-label={share === null ? '缓存命中：暂无数据' : `缓存命中 ${Math.round(share * 100)}%`} />;
});

/* ================================================================== 一片格子：活动墙（方块）、一周节律（圆点） */

interface Cell {
  x: number;
  y: number;
  /** 热度档 0..4；-1 = 峰值那天 */
  level: number;
  /** 指针放大 / 按下陷进去 */
  s: Spring;
  /** 出场时从 0 长到 1（节律图是按热度的大小） */
  z: Spring;
  wait: number;
}

abstract class Field extends Stage {
  cells: Cell[] = [];
  hover = -1;
  held = -1;
  t = 0;
  pitch = 10;
  ripples: { x: number; y: number; t0: number; r: number }[] = [];
  /** 指针下那格放大多少、附近的放大多少 */
  hot = 0.42;
  lens = 0.26;

  abstract hit(p: Pt): number;
  abstract tipFor(i: number): string;
  abstract drawCell(ctx: CanvasRenderingContext2D, c: Cell, scale: number, pal: Palette): void;
  abstract drawLabels(ctx: CanvasRenderingContext2D, pal: Palette): void;

  override move(): void {
    const p = this.p;
    const i = p ? this.hit(p) : -1;
    const sig2 = 2 * (1.15 * this.pitch) ** 2;
    this.cells.forEach((c, j) => {
      if (j === this.held) return;
      c.s.to = !p ? 1 : j === i ? 1 + this.hot : 1 + this.lens * Math.exp(-((c.x - p.x) ** 2 + (c.y - p.y) ** 2) / sig2);
    });
    if (i === this.hover) return;
    this.hover = i;
    const c = this.cells[i];
    if (!c) return hideTip(this);
    showTip(this, this.tipFor(i), this.screen(c.x, c.y - this.pitch * 0.6));
  }
  override press(): void {
    const c = this.cells[this.hover];
    if (!c) return;
    this.held = this.hover;
    c.s.to = 0.72;
  }
  override release(): void {
    const c = this.cells[this.held];
    const i = this.held;
    this.held = -1;
    if (!c) return;
    c.s.to = this.hover === i ? 1 + this.hot : 1;
    if (reducedMotion()) return;
    c.s.v += 9;
    this.ripples.push({ x: c.x, y: c.y, t0: this.t, r: 0 });
  }
  update(dt: number): boolean {
    this.t += dt;
    // 涟漪：一圈往外走，经过的格子先陷一下再弹过头
    if (this.ripples.length) {
      const speed = this.pitch * 26;
      const reach = this.pitch * 9;
      for (const rp of this.ripples) {
        const r0 = rp.r;
        const r1 = (this.t - rp.t0) * speed;
        rp.r = r1;
        for (const c of this.cells) {
          const d = Math.hypot(c.x - rp.x, c.y - rp.y);
          if (d > r0 && d <= r1 && d > 0.5) c.s.v -= 7 * Math.exp(-d / reach);
        }
      }
      const far = Math.hypot(this.w, this.h);
      this.ripples = this.ripples.filter((rp) => rp.r < far);
    }
    const moving = substeps(dt, (h) => {
      let m = false;
      for (const c of this.cells) {
        if (step(c.s, h, K.cell)) m = true;
        if (c.wait > 0) {
          c.wait -= h;
          m = true;
          continue;
        }
        if (step(c.z, h, K.settle)) m = true;
      }
      return m;
    });
    return moving || this.ripples.length > 0;
  }
  paint(ctx: CanvasRenderingContext2D): void {
    const pal = palette();
    this.drawLabels(ctx, pal);
    this.cells.forEach((c, i) => i !== this.hover && this.drawCell(ctx, c, c.s.x * c.z.x, pal));
    // 指针下那格最后画，压在邻居上面
    const top = this.cells[this.hover];
    if (top) this.drawCell(ctx, top, top.s.x * top.z.x, pal);
  }
}

/* ---------- 活动墙：近一年，一周一列 ---------- */

class WallStage extends Field {
  days: Day[] = [];
  pos: [number, number][] = [];
  weeks = 53;
  months: string[] = [];
  grid = new Map<number, number>();
  top = 18;

  set(days: Day[], peak: string): void {
    const fresh = days.length !== this.days.length;
    this.days = days;
    const level = heatLevels(days.map((d) => d.totalTokens));
    const first = days[0] ? new Date(`${days[0].day}T00:00:00`) : new Date();
    const pad = (first.getDay() + 6) % 7;
    this.weeks = Math.ceil((days.length + pad) / 7);
    this.months = Array<string>(this.weeks).fill('');
    this.grid.clear();
    let last = -1;
    this.pos = days.map((d, i) => {
      const k = i + pad;
      const w = Math.floor(k / 7);
      const wd = k % 7;
      const m = Number(d.day.slice(5, 7));
      if ((wd === 0 || i === 0) && m !== last) {
        if (w < this.weeks - 2) this.months[w] = `${m}月`;
        last = m;
      }
      this.grid.set(w * 7 + wd, i);
      return [w, wd];
    });
    const levels = days.map((d) => (d.totalTokens > 0 && d.day === peak ? -1 : level(d.totalTokens)));
    const reduced = reducedMotion();
    if (fresh) {
      // 斜着一波一波填满
      this.cells = days.map((_, i) => {
        const [w, wd] = this.pos[i] ?? [0, 0];
        return { x: 0, y: 0, level: levels[i] ?? 0, s: sp(1), z: sp(0, 1), wait: reduced ? 0 : w * 0.009 + wd * 0.02 };
      });
    } else this.cells.forEach((c, i) => (c.level = levels[i] ?? 0));
    this.layout();
    this.wake();
  }
  layout(): void {
    this.pitch = Math.max(4, Math.min(this.w / this.weeks, (this.h - this.top) / 7));
    this.cells.forEach((c, i) => {
      const [w, wd] = this.pos[i] ?? [0, 0];
      c.x = this.pitch * (w + 0.5);
      c.y = this.top + this.pitch * (wd + 0.5);
    });
  }
  hit(p: Pt): number {
    const w = Math.floor(p.x / this.pitch);
    const wd = Math.floor((p.y - this.top) / this.pitch);
    if (w < 0 || wd < 0 || wd > 6 || w >= this.weeks) return -1;
    return this.grid.get(w * 7 + wd) ?? -1;
  }
  tipFor(i: number): string {
    const d = this.days[i];
    if (!d) return '';
    return T.head(dayLabel(d.day)) + T.quiet(d.totalTokens ? `${compact(d.totalTokens)} Token · ${duration(d.workMs)}` : '无活动');
  }
  drawLabels(ctx: CanvasRenderingContext2D, pal: Palette): void {
    ctx.font = font(11);
    ctx.fillStyle = pal.ink3;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    this.months.forEach((m, w) => m && ctx.fillText(m, this.pitch * w, 12));
  }
  drawCell(ctx: CanvasRenderingContext2D, c: Cell, scale: number, pal: Palette): void {
    const size = Math.max(0, (this.pitch - 2.5) * scale);
    if (size < 0.5) return;
    ctx.fillStyle = c.level < 0 ? pal.glint : (pal.heat[c.level] ?? pal.heat0);
    ctx.beginPath();
    ctx.roundRect(c.x - size / 2, c.y - size / 2, size, size, Math.min(3, size / 3));
    ctx.fill();
  }
}

export const ActivityWall = memo(function ActivityWall({ days, peak, className }: { days: Day[]; peak: string; className?: string | undefined }) {
  const host = useStage((el) => new WallStage(el), (s) => s.set(days, peak), [days, peak]);
  return <div ref={host} className={className} role="img" aria-label="近一年活动墙" />;
});

/* ---------- 一周节律：星期 × 24 小时，越忙点越大 ---------- */

/** 点的大小跟着热度长：不看颜色也读得出哪几个钟点最忙 */
const DOT = [3.5, 4.5, 6, 7.5, 9.5].map((v) => v / 9.5);

class HourlyStage extends Field {
  matrix: number[][] = [];
  left = 20;
  bottom = 18;
  topPad = 6;
  px = 10;
  py = 10;

  set(matrix: number[][]): void {
    const fresh = this.cells.length === 0;
    this.matrix = matrix;
    const flat = matrix.flat();
    const level = heatLevels(flat);
    if (fresh) this.cells = flat.map(() => ({ x: 0, y: 0, level: 0, s: sp(1), z: sp(0), wait: 0 }));
    const reduced = reducedMotion();
    this.cells.forEach((c, i) => {
      c.level = level(flat[i] ?? 0);
      c.z.to = DOT[c.level] ?? 0;
      // 从零点扫到二十四点
      c.wait = reduced ? 0 : (i % 24) * 0.012 + (fresh ? Math.floor(i / 24) * 0.015 : 0);
    });
    this.layout();
    this.wake();
  }
  layout(): void {
    this.px = (this.w - this.left - 4) / 24;
    this.py = (this.h - this.topPad - this.bottom) / 7;
    this.pitch = Math.min(this.px, this.py);
    this.cells.forEach((c, i) => {
      c.x = this.left + this.px * ((i % 24) + 0.5);
      c.y = this.topPad + this.py * (Math.floor(i / 24) + 0.5);
    });
  }
  hit(p: Pt): number {
    const h = Math.floor((p.x - this.left) / this.px);
    const wd = Math.floor((p.y - this.topPad) / this.py);
    return h < 0 || h > 23 || wd < 0 || wd > 6 ? -1 : wd * 24 + h;
  }
  tipFor(i: number): string {
    const wd = Math.floor(i / 24);
    const h = i % 24;
    const v = this.matrix[wd]?.[h] ?? 0;
    return T.head(`周${weekdays[wd] ?? ''} ${h}:00–${h + 1}:00`) + T.quiet(v ? `${compact(v)} Token` : '无活动');
  }
  drawLabels(ctx: CanvasRenderingContext2D, pal: Palette): void {
    ctx.font = font(11);
    ctx.fillStyle = pal.ink3;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const every = this.py < 13 ? 2 : 1;
    weekdays.forEach((d, wd) => wd % every === 0 && ctx.fillText(d, 0, this.topPad + this.py * (wd + 0.5)));
    ctx.font = font(10);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let h = 0; h < 24; h += 6) ctx.fillText(String(h), this.left + this.px * (h + 0.5), this.h - this.bottom + 6);
  }
  drawCell(ctx: CanvasRenderingContext2D, c: Cell, scale: number, pal: Palette): void {
    const r = this.pitch * 0.35 * scale;
    if (r < 0.3) return;
    ctx.fillStyle = c.level === 0 ? pal.dot0 : (pal.heat[c.level] ?? pal.v2);
    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

export const HourlyDots = memo(function HourlyDots({ matrix, className }: { matrix: number[][]; className?: string | undefined }) {
  const host = useStage((el) => new HourlyStage(el), (s) => s.set(matrix), [matrix]);
  return <div ref={host} className={className} role="img" aria-label="一周 × 24 小时的工作量" />;
});

/* ================================================================== 算力流向：业务 → 模型 */

interface FNode {
  name: string;
  side: 0 | 1;
  idx: number;
  /** 在不在（消失时缩到 0 再删） */
  pres: Spring;
  hl: Spring;
  squash: Spring;
  value: number;
  total: number;
  y0: number;
  y1: number;
}
interface FLink {
  key: string;
  s: FNode;
  t: FNode;
  v: Spring;
  hl: Spring;
  bend: Spring;
  squash: Spring;
  /** 从左往右“倒”过去 0..1 */
  reveal: Spring;
  wait: number;
  /** 每帧算：两端带子的上沿、粗细 */
  sy: number;
  ty: number;
  th: number;
}
type Hover = { kind: 'node'; n: FNode } | { kind: 'link'; l: FLink } | null;

const PULSE = 0.75;
const pctOf = (v: number, total: number) => (total ? `${Math.round((1000 * v) / total) / 10}%` : '—');

class FlowStage extends Stage {
  nodes = new Map<string, FNode>();
  links = new Map<string, FLink>();
  total = 0;
  focus = sp(0);
  hov: Hover = null;
  held: Hover = null;
  pulses: { l: FLink; t0: number; back: boolean; hit: boolean }[] = [];
  t = 0;
  first = true;
  xl = 0;
  xr = 0;
  nw = 4;
  gap = 8;
  k = 0;

  set(model: FlowModel): void {
    const seen = new Set<string>();
    const node = (name: string, side: 0 | 1, idx: number, value: number): FNode => {
      const id = `${side}:${name}`;
      seen.add(id);
      let n = this.nodes.get(id);
      if (!n) {
        n = { name, side, idx, pres: sp(this.first ? 1 : 0, 1), hl: sp(), squash: sp(), value, total: 0, y0: 0, y1: 0 };
        this.nodes.set(id, n);
      }
      n.idx = idx;
      n.value = value;
      n.pres.to = 1;
      return n;
    };
    model.sources.forEach(([name, v], i) => node(name, 0, i, v));
    model.models.forEach(([name, v], i) => node(name, 1, i, v));
    for (const [id, n] of this.nodes) {
      if (seen.has(id)) continue;
      n.pres.to = 0;
      n.idx += 100;
    }
    const live = new Set<string>();
    const order = new Map(model.sources.map(([n], i) => [n, i]));
    const reduced = reducedMotion();
    for (const lk of model.links) {
      const key = `${lk.source}\u0000${lk.target}`;
      const s = this.nodes.get(`0:${lk.source}`);
      const t = this.nodes.get(`1:${lk.target}`);
      if (!s || !t) continue;
      live.add(key);
      let l = this.links.get(key);
      if (!l) {
        l = {
          key,
          s,
          t,
          v: sp(this.first ? lk.value : 0, lk.value),
          hl: sp(),
          bend: sp(),
          squash: sp(),
          reveal: sp(this.first ? 0 : 1, 1),
          wait: this.first && !reduced ? (order.get(lk.source) ?? 0) * 0.07 : 0,
          sy: 0,
          ty: 0,
          th: 0,
        };
        this.links.set(key, l);
      }
      l.v.to = lk.value;
    }
    for (const [key, l] of this.links) if (!live.has(key)) l.v.to = 0;
    this.total = model.total;
    this.first = false;
    this.hov = null;
    this.held = null;
    hideTip(this);
    this.layout();
    this.wake();
  }

  layout(): void {
    const ctx = this.ctx;
    let lw = 0;
    let rw = 0;
    for (const n of this.nodes.values()) {
      ctx.font = font(12);
      if (n.side === 0) lw = Math.max(lw, ctx.measureText(n.name).width);
      else {
        const a = ctx.measureText(`${n.name}  `).width;
        ctx.font = font(11);
        rw = Math.max(rw, a + ctx.measureText(compact(n.value)).width);
      }
    }
    this.nw = this.h > 300 ? 4 : 3;
    this.xl = Math.ceil(lw) + 10;
    this.xr = this.w - Math.ceil(rw) - 10 - this.nw;
    this.gap = Math.max(7, Math.round(this.h / 22));
  }

  /** 按现在（弹簧中）的流量算节点位置和带子两端 */
  private place(): void {
    const cols: [FNode[], FNode[]] = [[], []];
    for (const n of this.nodes.values()) {
      n.total = 0;
      cols[n.side].push(n);
    }
    for (const l of this.links.values()) {
      const v = Math.max(0, l.v.x);
      l.s.total += v;
      l.t.total += v;
    }
    for (const c of cols) c.sort((a, b) => a.idx - b.idx);
    const H = this.h - 8;
    const sum = (c: FNode[]) => c.reduce((s, n) => s + n.total, 0);
    const gaps = (c: FNode[]) => Math.max(0, c.reduce((s, n) => s + n.pres.x, 0) - 1) * this.gap;
    const k = Math.min(...cols.map((c) => (sum(c) > 0 ? (H - gaps(c)) / sum(c) : Infinity)));
    this.k = Number.isFinite(k) ? k : 0;
    for (const c of cols) {
      let y = 4 + (H - (sum(c) * this.k + gaps(c))) / 2;
      for (const n of c) {
        n.y0 = y;
        n.y1 = y + n.total * this.k;
        y = n.y1 + this.gap * Math.min(1, n.pres.x);
      }
    }
    // 带子在节点里按另一头的顺序叠，两端不交叉
    const out = new Map<FNode, FLink[]>();
    const inn = new Map<FNode, FLink[]>();
    for (const l of this.links.values()) {
      l.th = Math.max(0, l.v.x) * this.k;
      out.set(l.s, [...(out.get(l.s) ?? []), l]);
      inn.set(l.t, [...(inn.get(l.t) ?? []), l]);
    }
    for (const [n, ls] of out) {
      let y = n.y0;
      for (const l of ls.sort((a, b) => a.t.idx - b.t.idx)) {
        l.sy = y;
        y += l.th;
      }
    }
    for (const [n, ls] of inn) {
      let y = n.y0;
      for (const l of ls.sort((a, b) => a.s.idx - b.s.idx)) {
        l.ty = y;
        y += l.th;
      }
    }
  }

  private squeeze(l: FLink): number {
    return clamp(l.squash.x, -0.6, 1);
  }

  /** 带子在 x 处的中线（含拉弯）；不在带子的横向范围里返回 null */
  private centre(l: FLink, x: number): { y: number; half: number; t: number } | null {
    const x0 = this.xl + this.nw;
    const d = this.xr - x0;
    if (x < x0 || x > this.xr || d <= 0) return null;
    // x(t) = x0 + d·(1.5·t·(1−t) + t³) 单调，二分
    let a = 0;
    let b = 1;
    for (let i = 0; i < 14; i++) {
      const m = (a + b) / 2;
      if (x0 + d * (1.5 * m * (1 - m) + m * m * m) < x) a = m;
      else b = m;
    }
    const t = (a + b) / 2;
    const ys = l.sy + l.th / 2;
    const yt = l.ty + l.th / 2;
    return { y: ys + (yt - ys) * (3 * t * t - 2 * t * t * t) + 4 * t * (1 - t) * l.bend.x, half: (l.th * (1 - 0.4 * this.squeeze(l))) / 2, t };
  }

  private hitTest(p: Pt): Hover {
    for (const n of this.nodes.values()) {
      if (n.pres.to === 0) continue;
      const inCol = n.side === 0 ? p.x <= this.xl + this.nw + 6 : p.x >= this.xr - 6;
      if (inCol && p.y >= n.y0 - 4 && p.y <= n.y1 + 4) return { kind: 'node', n };
    }
    // 先看正亮着的那条（画在最上面），再从上往下
    const cur = this.hov?.kind === 'link' ? this.hov.l : null;
    const ls = [...this.links.values()].filter((l) => l.v.to > 0);
    if (cur) ls.unshift(cur);
    for (const l of ls) {
      const c = this.centre(l, p.x);
      if (c && Math.abs(p.y - c.y) <= Math.max(3, c.half + 1.5)) return { kind: 'link', l };
    }
    return null;
  }

  override move(): void {
    const p = this.p;
    const h = p ? this.hitTest(p) : null;
    const same = h?.kind === 'node' ? this.hov?.kind === 'node' && this.hov.n === h.n : false;
    this.hov = h;
    this.focus.to = h ? 1 : 0;
    for (const n of this.nodes.values()) n.hl.to = 0;
    for (const l of this.links.values()) {
      const on = h?.kind === 'link' ? l === h.l : h?.kind === 'node' ? l.s === h.n || l.t === h.n : false;
      l.hl.to = on ? 1 : 0;
      if (on) {
        const other = (n: FNode) => (h?.kind === 'node' && h.n !== n ? 0.6 : 1);
        l.s.hl.to = Math.max(l.s.hl.to, other(l.s));
        l.t.hl.to = Math.max(l.t.hl.to, other(l.t));
      }
      // 指针下的带子被拉过去，像一根绳子
      if (h?.kind === 'link' && l === h.l && p) {
        const c = this.centre(l, p.x);
        l.bend.to = c ? clamp((p.y - (c.y - 4 * c.t * (1 - c.t) * l.bend.x)) * 0.5, -14, 14) : 0;
      } else l.bend.to = 0;
    }
    if (!h) return hideTip(this);
    if (h.kind === 'node') {
      h.n.hl.to = 1;
      if (!same) showTip(this, T.head(h.n.name) + T.quiet(`${compact(h.n.value)} Token · ${pctOf(h.n.value, this.total)}`), this.screen(h.n.side ? this.xr + this.nw / 2 : this.xl + this.nw / 2, h.n.y0));
    } else if (p) {
      const c = this.centre(h.l, p.x);
      showTip(this, T.head(`${h.l.s.name} → ${h.l.t.name}`) + T.quiet(`${compact(h.l.v.to)} Token · ${pctOf(h.l.v.to, this.total)}`), this.screen(p.x, (c?.y ?? p.y) - (c?.half ?? 0)));
    }
  }

  override press(): void {
    this.held = this.hov;
    if (this.held?.kind === 'node') this.held.n.squash.to = 1;
    if (this.held?.kind === 'link') this.held.l.squash.to = 1;
  }

  override release(): void {
    const h = this.held;
    this.held = null;
    if (!h) return;
    const fire = (l: FLink, back: boolean) => !reducedMotion() && l.v.to > 0 && this.pulses.push({ l, t0: this.t, back, hit: false });
    if (h.kind === 'node') {
      h.n.squash.to = 0;
      for (const l of this.links.values()) {
        if (l.s === h.n) fire(l, false);
        else if (l.t === h.n) fire(l, true);
      }
    } else {
      h.l.squash.to = 0;
      fire(h.l, false);
    }
  }

  update(dt: number): boolean {
    this.t += dt;
    // 流量跑到另一头，撞一下那个节点
    for (const pu of this.pulses) {
      if (pu.hit || this.t - pu.t0 < PULSE) continue;
      pu.hit = true;
      (pu.back ? pu.l.s : pu.l.t).squash.v += 7;
    }
    this.pulses = this.pulses.filter((pu) => this.t - pu.t0 < PULSE + 0.35);
    const eps = Math.max(1, this.total) * 1e-5;
    const moving = substeps(dt, (h) => {
      let m = step(this.focus, h, K.touch);
      for (const n of this.nodes.values()) {
        if (step(n.pres, h, K.settle)) m = true;
        if (step(n.hl, h, K.touch)) m = true;
        if (step(n.squash, h, n.squash.to > 0 ? K.touch : K.jelly)) m = true;
      }
      for (const l of this.links.values()) {
        if (step(l.v, h, K.settle, eps)) m = true;
        if (step(l.hl, h, K.touch)) m = true;
        if (step(l.bend, h, l.bend.to === 0 ? K.jelly : K.touch, 0.02)) m = true;
        if (step(l.squash, h, l.squash.to > 0 ? K.touch : K.jelly)) m = true;
        if (l.wait > 0) {
          l.wait -= h;
          m = true;
          continue;
        }
        if (step(l.reveal, h, K.settle)) m = true;
      }
      return m;
    });
    // 完全走掉的删掉
    for (const [key, l] of this.links) if (l.v.to === 0 && l.v.x <= eps) this.links.delete(key);
    for (const [id, n] of this.nodes) if (n.pres.to === 0 && n.pres.x <= 1e-3 && ![...this.links.values()].some((l) => l.s === n || l.t === n)) this.nodes.delete(id);
    return moving || this.pulses.length > 0;
  }

  private band(ctx: CanvasRenderingContext2D, l: FLink): void {
    const x0 = this.xl + this.nw;
    const x1 = this.xr;
    const xm = (x0 + x1) / 2;
    const th = l.th * (1 - 0.4 * this.squeeze(l));
    const inset = (l.th - th) / 2;
    const b = (4 / 3) * l.bend.x;
    const a0 = l.sy + inset;
    const a1 = l.ty + inset;
    ctx.beginPath();
    ctx.moveTo(x0, a0);
    ctx.bezierCurveTo(xm, a0 + b, xm, a1 + b, x1, a1);
    ctx.lineTo(x1, a1 + th);
    ctx.bezierCurveTo(xm, a1 + th + b, xm, a0 + th + b, x0, a0 + th);
    ctx.closePath();
  }

  paint(ctx: CanvasRenderingContext2D): void {
    const c = palette();
    this.place();
    const x0 = this.xl + this.nw;
    const x1 = this.xr;
    const f = this.focus.x;
    // 亮的画在最上面
    for (const l of [...this.links.values()].sort((a, b) => a.hl.x - b.hl.x)) {
      const r = clamp(l.reveal.x, 0, 1);
      if (l.th < 0.2 || r <= 0) continue;
      ctx.save();
      if (r < 1) {
        ctx.beginPath();
        ctx.rect(0, 0, x0 + (x1 - x0) * r, this.h);
        ctx.clip();
      }
      const g = ctx.createLinearGradient(x0, 0, x1, 0);
      g.addColorStop(0, c.v2);
      g.addColorStop(1, c.v1);
      ctx.fillStyle = g;
      ctx.globalAlpha = clamp(0.32 + 0.4 * l.hl.x - 0.26 * f * (1 - l.hl.x), 0.04, 1);
      this.band(ctx, l);
      ctx.fill();
      ctx.restore();
    }
    // 流量：一小段亮光在带子里走，边走边淡
    for (const pu of this.pulses) {
      const q = (this.t - pu.t0) / PULSE;
      const x = x0 + (x1 - x0) * (pu.back ? 1 - q : q);
      const half = 90;
      const fade = clamp(1 - Math.max(0, q - 0.75) / 0.45, 0, 1);
      ctx.save();
      this.band(ctx, pu.l);
      ctx.clip();
      const g = ctx.createLinearGradient(x - half, 0, x + half, 0);
      g.addColorStop(0, 'transparent');
      g.addColorStop(0.5, c.glint);
      g.addColorStop(1, 'transparent');
      ctx.globalAlpha = 0.55 * fade;
      ctx.fillStyle = g;
      ctx.fillRect(x - half, 0, half * 2, this.h);
      ctx.restore();
    }
    // 节点和名字
    for (const n of this.nodes.values()) {
      const hgt = n.y1 - n.y0;
      if (hgt < 0.3 && n.pres.x < 0.05) continue;
      const S = clamp(n.squash.x, -0.6, 1);
      const w = this.nw * (1 + 0.6 * n.hl.x + 0.9 * S);
      const hh = hgt * (1 - 0.1 * S);
      const cy = (n.y0 + n.y1) / 2;
      // 往远离带子的那边长
      const x = n.side === 0 ? this.xl + this.nw - w : this.xr;
      ctx.globalAlpha = Math.min(1, n.pres.x) * (1 - 0.6 * f * (1 - n.hl.x));
      ctx.fillStyle = n.side === 0 ? c.v2 : c.v1;
      ctx.beginPath();
      ctx.roundRect(x, cy - hh / 2, w, Math.max(0.5, hh), 1.5);
      ctx.fill();
      ctx.globalAlpha = Math.min(1, n.pres.x) * (1 - 0.55 * f * (1 - n.hl.x));
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.font = font(12);
      ctx.fillStyle = n.hl.x > 0.5 ? c.ink : c.ink2;
      if (n.side === 0) ctx.fillText(n.name, 0, cy);
      else {
        const tx = this.xr + this.nw + 8;
        ctx.fillText(n.name, tx, cy);
        const nameW = ctx.measureText(`${n.name}  `).width;
        ctx.font = font(11);
        ctx.fillStyle = c.ink3;
        ctx.fillText(compact(n.value), tx + nameW, cy);
      }
    }
    ctx.globalAlpha = 1;
  }
}

export const FlowChart = memo(function FlowChart({ model, className }: { model: FlowModel; className?: string | undefined }) {
  const host = useStage((el) => new FlowStage(el), (s) => s.set(model), [model]);
  return <div ref={host} className={className} role="img" aria-label="算力流向：业务 → 模型" />;
});
