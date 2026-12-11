/**
 * 架构图的物理（照 UI 实验 arch/OrgView.ts 重写，参数相同）。React 只出卡片里的字；位置、大小、透明度每帧直接写 DOM。
 *
 * 一切挂在弹簧上（core/spring.ts 的 K）：
 * - 第一次打开：所有人从 CEO 那里飞到自己的座位；组织变了（新岗位、新业务、派了 Worker），动到的卡一张接一张飞过去。
 * - 抓起一张卡：跟着指针走，连线像绳子被拖着晃；松手弹回座位，地面泛起一圈涟漪。
 * - 抓起一个业务框的标题：整组跟着走，成员带一点惯性跟上；放下就留在那里。
 * - 按住左键拖空地平移（松手有惯性滑行）；滚轮 / 触控板缩放到指针处。
 * - 心跳：全图一个节拍（BEAT），每一拍所有连线同时发光、同时到达（同出同停）。
 *   真有事的线满亮：派活中（下级在干活）光从上级流向下级；在等你（下级有事找老板）光往上流。其余的线只淡淡一下。
 *   光一进卡片，卡片从入口那侧被照亮，再慢慢暗下去；外轮廓被光推出去一点再弹回。
 * - 状态变了是一件事：那张卡弹一下，光在下一拍沿它那条线走过。
 * 画面全部由 scene.ts 用 WebGL 画；减少动态时没有心跳、没有光，循环停掉。
 */
import { K, sp, step, substeps, type Spring } from '../../core/spring.js';
import { start, stop, Order, type Tick } from '../../core/loop.js';
import { reducedMotion } from '../../theme/motion.js';
import { layout, type Graph, type Layout, type LinkKind, type Rect } from './graph.js';
import { approach, DIVE } from '../../shell/dive.js';

export interface N {
  id: string;
  el: HTMLElement | null;
  x: Spring;
  y: Spring;
  w: Spring;
  h: Spring;
  s: Spring;
  o: Spring;
  /** 退后一步（别的东西被悬停 / 选中时）：1 = 退到后面 */
  d: Spring;
  wait: number;
  drag: boolean;
  /** 光：glow 被到达的脉冲抬高再衰减，lit 平滑地跟着它 */
  lit: number;
  glow: number;
  /** 上一道强光从卡片哪里进来（占卡片的比例 0..1） */
  lx: number;
  ly: number;
  /** 光落下时卡片外轮廓被推出去的那一圈（世界 px） */
  sw: Spring;
  last: { t: string; w: number; h: number; o: number };
}
export interface L {
  a: string;
  b: string;
  key: string;
  kind: LinkKind;
  mx: Spring;
  my: Spring;
  glow: number;
}
/** 一道脉冲：k = 亮度（1 = 真有事）；hit = 已经到了卡片 */
export interface P {
  l: L;
  rev: boolean;
  t0: number;
  dur: number;
  to: string;
  k: number;
  real: boolean;
  hit: boolean;
}
export interface Curve {
  p0: { x: number; y: number; nx: number; ny: number };
  p3: { x: number; y: number; nx: number; ny: number };
  c1: { x: number; y: number };
  c2: { x: number; y: number };
  o: number;
  d: number;
}

/* 心跳 */
export const BEAT = 3.2;
export const TRAVEL = 1.6;
export const TAIL = 0.32;
export const WAKE_TAU = 0.7;
const WAKE = 2.2;
/** 头部经过线上 s（0..1）的时刻：head() 的反函数 */
export const passedAt = (p: P, s: number): number => {
  const x = Math.min(1, Math.max(0, s / (1 + TAIL)));
  return p.t0 + p.dur * (0.5 - Math.sin(Math.asin(1 - 2 * x) / 3));
};
/** 头部在线上的位置（0..1+TAIL）：从接口缓缓出来，滑过去，落下时减速 */
export const head = (p: P, t: number): number => {
  const u = Math.min(1, Math.max(0, (t - p.t0) / p.dur));
  return u * u * (3 - 2 * u) * (1 + TAIL);
};
/** 脉冲出接口的程度（0..1）：光是渐亮出来的，不会一下冒出来 */
export const emerge = (p: P, t: number): number => {
  const u = Math.min(1, Math.max(0, (t - p.t0) / (p.dur * 0.35)));
  return u * u * (3 - 2 * u);
};

const SWELL = { stiffness: 140, damping: 11 };
const SWELL_KICK = 62;
const ROPE = { stiffness: 260, damping: 9 };
const GLIDE = 5.5;
const AFTER = 0.7;
const LIT_DECAY = 1.0;
const LIT_FOLLOW = 0.14;
const Z_MIN = 0.25;

/** 滚轮一下缩放多少倍（架构和星球同一个手感）：触控板捏合带 ctrlKey、一次的量小，滚轮一格 deltaY 约 100 */
export function wheelZoom(e: WheelEvent): number {
  return Math.exp(-e.deltaY * (e.ctrlKey ? 0.003 : 0.0006));
}
const Z_MAX = 2;
/** 潜进一张卡推到底时放大几倍（见 dive()） */
const DIVE_FAR = 5;

type Grab = { kind: 'pan' | 'node' | 'group'; id: string; x0: number; y0: number; wx: number; wy: number; dragging: boolean; lx: number; ly: number; lt: number; vx: number; vy: number; ox: number; oy: number };

export class OrgSim {
  nodes = new Map<string, N>();
  lines: L[] = [];
  pulses: P[] = [];
  lay: Layout | null = null;
  graph: Graph = { nodes: [], groups: [], links: [] };
  /** 业务框被拖开的偏移（按框 id） */
  off = new Map<string, { x: number; y: number }>();
  cam = { x: sp(), y: sp(), z: sp(1) };
  glide = { vx: 0, vy: 0 };
  stage: HTMLElement | null = null;
  world: HTMLElement | null = null;
  frames: HTMLElement | null = null;
  pointer: { x: number; y: number } | null = null;
  ripples: { x: number; y: number; t: number; k: number }[] = [];
  beatAt = -99;
  hover: string | null = null;
  sel: string | null = null;
  moved = false;
  /** 侧栏占掉的左边（CSS px）：适应画布时让开 */
  inset = 0;
  /** 页头占掉的上边（CSS px）：画布铺满整页、页头浮在上面，适应画布时让开 */
  insetTop = 0;
  onSelect: (id: string | null) => void = () => {};
  onOpen: (id: string) => void = () => {};
  onRender: (() => void) | null = null;
  /** 缩到底以后还往外缩：页面卷回星球（老板 2026-12-07：缩放嵌进点阵和星球的过渡） */
  private onOut: (() => void) | null = null;
  /** 页面接上“缩到底卷回星球”；返回解绑 */
  bindOut(fn: () => void): () => void {
    this.onOut = fn;
    return () => {
      if (this.onOut === fn) this.onOut = null;
    };
  }
  /** 上次适应画布时的缩放：往外缩到它的六成就到底 */
  private fitZ = 1;
  private outBy = 0;
  private quietUntil = 0;
  t = 0;
  dragged: string | null = null;
  private zTop: string | null = null;
  private statuses = new Map<string, string>();
  private queue = new Map<string, boolean>();
  private nextBeat = 0.6;
  private refs = new Map<string, (el: HTMLElement | null) => void>();
  private undo: (() => void)[] = [];
  private running = false;

  /* ---------------------------------------------------------------- 节点 */

  private node(id: string): N {
    let n = this.nodes.get(id);
    if (!n) {
      n = { id, el: null, x: sp(), y: sp(), w: sp(), h: sp(), s: sp(1), o: sp(), d: sp(), wait: 0, drag: false, lit: 0, glow: 0, lx: 0.5, ly: 0.5, sw: sp(), last: { t: '', w: -1, h: -1, o: -1 } };
      this.nodes.set(id, n);
    }
    return n;
  }

  /** 每个节点一个稳定的 ref 回调 */
  ref(id: string): (el: HTMLElement | null) => void {
    let f = this.refs.get(id);
    if (!f) {
      f = (el) => {
        const n = this.node(id);
        n.el = el;
        n.last = { t: '', w: -1, h: -1, o: -1 };
        if (el) this.write(n);
      };
      this.refs.set(id, f);
    }
    return f;
  }

  /** 节点在哪个业务框（框自己也算）；公司层是 undefined */
  groupOf(id: string): string | undefined {
    if (id.startsWith('g:')) return id;
    const gi = this.graph.nodes.find((n) => n.id === id)?.group ?? -1;
    return gi >= 0 ? this.graph.groups[gi]?.id : undefined;
  }

  /** 心跳从哪里出发：CEO（没有就是老板） */
  heart(): string {
    return this.graph.nodes.find((n) => n.kind === 'role' && n.group === -1)?.id ?? 'boss';
  }

  /* ---------------------------------------------------------------- 布局 */

  /** 数据变了：换新图。结构变了重新排；只是状态变了，卡片弹一下、光在下一拍走过 */
  setGraph(g: Graph): void {
    const shape = (x: Graph) => JSON.stringify([x.nodes.map((n) => [n.id, n.group, n.parent]), x.groups.map((y) => y.id)]);
    const changed = shape(g) !== shape(this.graph);
    this.graph = g;
    for (const n of g.nodes) {
      const was = this.statuses.get(n.id);
      this.statuses.set(n.id, n.status);
      if (was === undefined || was === n.status) continue;
      const node = this.nodes.get(n.id);
      if (node && !reducedMotion()) node.s.v += n.status === 'waiting' || n.status === 'attention' ? 1.4 : 0.8;
      if (n.parent && (n.status === 'running' || n.status === 'waiting')) this.message(n.status === 'running' ? n.parent : n.id, n.status === 'running' ? n.id : n.parent);
    }
    if (changed && this.stage) this.relayout();
    else this.wake();
  }

  relayout(): void {
    const g = this.graph;
    const first = !this.lay;
    const L = layout(g);
    this.lay = L;
    const live = new Set([...g.nodes.map((n) => n.id), ...g.groups.map((x) => x.id)]);
    for (const id of [...this.nodes.keys()]) if (!live.has(id)) this.nodes.delete(id);
    for (const id of [...this.off.keys()]) if (!live.has(id)) this.off.delete(id);
    const origin = L.slots.get(this.heart()) ?? L.slots.get('boss');
    const ox = origin ? origin.x + origin.w / 2 : 0;
    const oy = origin ? origin.y + origin.h / 2 : 0;
    const calm = reducedMotion();
    let k = 0;
    const place = (id: string, r: Rect, delay: number) => {
      const n = this.node(id);
      const fresh = n.o.to === 0 && n.o.x === 0;
      if (!first && !fresh && !calm && Math.hypot(n.x.to - r.x, n.y.to - r.y) + Math.abs(n.w.to - r.w) > 2) n.wait = Math.max(n.wait, k * 0.022);
      n.x.to = r.x;
      n.y.to = r.y;
      n.w.to = r.w;
      n.h.to = r.h;
      n.o.to = 1;
      if ((first || fresh) && !calm) {
        // 大家从 CEO 那里飞出去；业务框和后来新加的卡原地浮现
        const fly = first && !id.startsWith('g:');
        n.x.x = fly ? ox - r.w / 2 : r.x;
        n.y.x = fly ? oy - r.h / 2 : r.y;
        n.w.x = r.w;
        n.h.x = r.h;
        n.wait = delay;
      } else if (first || fresh) {
        n.x.snap(r.x);
        n.y.snap(r.y);
        n.w.snap(r.w);
        n.h.snap(r.h);
        n.o.snap(1);
      }
      k++;
    };
    g.groups.forEach((x, gi) => {
      const f = L.frames[gi];
      if (f) place(x.id, this.shifted(x.id, f), 0.04 * gi);
    });
    g.nodes.forEach((n) => {
      const s = L.slots.get(n.id);
      if (s) place(n.id, this.shifted(this.groupOf(n.id), s), n.id === this.heart() ? 0 : 0.12 + 0.05 * Math.max(0, n.group) + 0.012 * k);
    });
    if (first && !calm) {
      const boss = this.nodes.get('boss');
      if (boss) boss.wait = 0.05;
    }
    const old = new Map(this.lines.map((l) => [l.key, l]));
    this.lines = g.links.map(([a, b, kind]) => {
      const key = `${a}>${b}`;
      const l = old.get(key) ?? { a, b, key, kind, mx: sp(), my: sp(), glow: -9 };
      l.kind = kind;
      return l;
    });
    this.refocus();
    if (!this.moved) this.fit(first);
    this.wake();
  }

  private shifted(group: string | undefined, r: Rect): Rect {
    const d = group ? this.off.get(group) : undefined;
    return d ? { ...r, x: r.x + d.x, y: r.y + d.y } : r;
  }

  private target(id: string): Rect | undefined {
    if (!this.lay) return undefined;
    const gi = this.graph.groups.findIndex((x) => x.id === id);
    const r = gi >= 0 ? this.lay.frames[gi] : this.lay.slots.get(id);
    return r && this.shifted(this.groupOf(id), r);
  }

  /** 从星球点一块组织进来时镜头对准的那块（业务框 id；null 是公司直属那几张卡）；没有就装下整张架构。点“适应画布”、拖了镜头就不再管它 */
  private aim: { group: string | null } | null = null;

  /** 要装进画面的外框：给了 aim 只算那一块，不给是整张架构；什么都没有返回 null */
  private bounds(aim: { group: string | null } | null = null): Rect | null {
    if (!this.lay) return null;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    const add = (r: Rect) => {
      x0 = Math.min(x0, r.x);
      y0 = Math.min(y0, r.y);
      x1 = Math.max(x1, r.x + r.w);
      y1 = Math.max(y1, r.y + r.h);
    };
    this.graph.groups.forEach((x, gi) => {
      const f = this.lay?.frames[gi];
      if (f && (!aim || aim.group === x.id)) add(this.shifted(x.id, f));
    });
    if (!aim || aim.group === null) {
      for (const n of this.graph.nodes) {
        const s = n.group === -1 ? this.lay.slots.get(n.id) : undefined;
        if (s) add(s);
      }
    }
    return Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  }

  /** 适应画布：装下整张架构（或 aim 那一块），摆在让开侧栏和页头之后那块地方的正中；给了 at（视口坐标）就把它的中心摆到 at */
  fit(snap = false, at?: { x: number; y: number }): void {
    if (!this.stage || !this.lay) return;
    const W = this.stage.clientWidth;
    const H = this.stage.clientHeight;
    if (!W || !H) return;
    const all = this.bounds();
    if (!all) return;
    // 对准的那块没了（业务删了、还没有岗位）：装下整张
    const box = (this.aim && this.bounds(this.aim)) || all;
    const pad = 40;
    const inset = this.inset + pad;
    const top = this.insetTop + pad;
    const aw = W - inset - pad;
    const ah = H - top - pad;
    const zOf = (b: Rect) => Math.min(1.05, Math.max(Z_MIN, Math.min(aw / b.w, ah / b.h)));
    const z = zOf(box);
    const r = at && this.stage.getBoundingClientRect();
    const ax = r ? at.x - r.left : inset + aw / 2;
    const ay = r ? at.y - r.top : top + ah / 2;
    const cx = ax - (box.x + box.w / 2) * z;
    const cy = ay - (box.y + box.h / 2) * z;
    // 缩到底卷回星球的那一档按整张架构算
    this.fitZ = zOf(all);
    this.cam.x.to = cx;
    this.cam.y.to = cy;
    this.cam.z.to = z;
    if (snap) {
      this.cam.x.snap(cx);
      this.cam.y.snap(cy);
      this.cam.z.snap(z);
    }
    this.wake();
  }

  /** 页面传进来的回调：点了谁、双击了谁 */
  bind(onSelect: (id: string | null) => void, onOpen: (id: string) => void): void {
    this.onSelect = onSelect;
    this.onOpen = onOpen;
  }

  /** 侧栏收起 / 展开：适应画布时让开的宽度变了（top 是页头的高） */
  setInset(inset: number, top = this.insetTop): void {
    if (this.inset === inset && this.insetTop === top) return;
    this.inset = inset;
    this.insetTop = top;
    if (!this.moved) this.fit();
  }

  /** 选中谁（页面的状态）：它和它连着的留着，别的退后 */
  select(id: string | null): void {
    this.sel = id;
    this.refocus();
  }

  /** 潜进一张卡：哪张、推进了几秒、卡中心起初在哪 / 要挪到哪（舞台坐标）、开始时的镜头 */
  private diving: { id: string; t: number; px: number; py: number; cx: number; cy: number; x0: number; y0: number; z0: number } | null = null;

  /**
   * 潜进一张卡（双击、详情里的“打开对话”，见 shell/dive.ts）：别的很快淡掉；镜头先转过去把这张卡摆到画面正中，一边往里推，越推越大，
   * 卡上的字在半路淡掉；页面同时换到它的对话，对话从画面正中（卡要去的地方）长出来。
   * 返回那一点在视口里的位置；减少动态时不推，返回 null
   */
  dive(id: string): { x: number; y: number } | null {
    const n = this.nodes.get(id);
    if (!n || !this.stage || reducedMotion()) return null;
    const z0 = this.cam.z.x;
    const px = this.cam.x.x + (n.x.x + n.w.x / 2) * z0;
    const py = this.cam.y.x + (n.y.x + n.h.x / 2) * z0;
    this.glide.vx = this.glide.vy = 0;
    const W = this.stage.clientWidth;
    const H = this.stage.clientHeight;
    const cx = this.inset + (W - this.inset) / 2;
    const cy = this.insetTop + (H - this.insetTop) * 0.45;
    this.diving = { id, t: 0, px, py, cx, cy, x0: this.cam.x.x, y0: this.cam.y.x, z0 };
    this.hover = null;
    this.sel = id;
    this.refocus();
    // 别的卡、业务框、连线很快淡掉，只剩这一张迎面过来（页面已经在换了，不用再还原）
    for (const m of this.nodes.values()) if (m.id !== id) m.o.to = 0;
    const r = this.stage.getBoundingClientRect();
    return { x: r.left + cx, y: r.top + cy };
  }

  /** 页头的“适应画布” */
  refit(): void {
    this.moved = false;
    this.aim = null;
    this.fit();
  }

  /**
   * 从星球点一块组织进来（老板 2026-12-08：点哪转到哪，边转边放大，放到对应的位置）：镜头对准那个业务框（group 是框的 id；null 是公司直属那几张卡），
   * 放大到它在画面里装得下，它的中心摆到 at（视口坐标）——星球球心此刻在的地方：那块大陆转到正面摊平，正好落在这里，淡掉以后就是这个框。
   * 之后侧栏收起、右边详情滑出来，还是对准它
   */
  focus(group: string | null, at: { x: number; y: number }): void {
    this.moved = false;
    this.aim = { group };
    this.fit(false, at);
  }

  /* ---------------------------------------------------------------- 帧循环 */

  /** 星球视图盖在上面时睡着：不跑帧（星球和架构同在一页，架构一直挂着，镜头位置给星球摊平时对齐底板的点用） */
  private asleep = false;
  sleep(on: boolean): void {
    if (this.asleep === on) return;
    this.asleep = on;
    if (on) return;
    // 刚从星球摊平进来：滚轮 / 触控板的惯性还在往里滚，别让它接着平移、缩放架构
    this.quietUntil = performance.now() + 450;
    // 睡着时镜头的目标可能变了（换了数据、侧栏收起）：醒来直接到位，星球摊平时就是按目标对齐的
    for (const c of [this.cam.x, this.cam.y, this.cam.z]) c.snap(c.to);
    this.wake();
  }

  private tick: Tick = (dt) => {
    if (this.asleep) return (this.running = false);
    const moving = this.update(dt);
    this.render();
    if (!moving) this.running = false;
    return moving;
  };

  wake(): void {
    if (!this.stage || this.asleep) return;
    this.running = true;
    start(this.tick, Order.physics);
  }

  get awake(): boolean {
    return this.running;
  }

  update(dt: number): boolean {
    this.t += dt;
    const g = this.glide;
    if (g.vx || g.vy) {
      this.cam.x.x += g.vx * dt;
      this.cam.y.x += g.vy * dt;
      this.cam.x.to = this.cam.x.x;
      this.cam.y.to = this.cam.y.x;
      const k = Math.exp(-GLIDE * dt);
      g.vx *= k;
      g.vy *= k;
      if (Math.hypot(g.vx, g.vy) < 8) g.vx = g.vy = 0;
    }
    const dv = this.diving;
    if (dv) {
      dv.t += dt;
      const x = dv.t / DIVE;
      const s = approach(x, DIVE_FAR);
      // 卡中心在屏幕上从原处挪到正中（前一半就挪到），同时放大 s 倍：镜头 = 卡此刻该在的位置 − 卡在世界里的位置 × 缩放
      const q = Math.min(1, x / 0.5);
      const k = q * q * (3 - 2 * q);
      this.cam.z.snap(dv.z0 * s);
      this.cam.x.snap(dv.px + (dv.cx - dv.px) * k - (dv.px - dv.x0) * s);
      this.cam.y.snap(dv.py + (dv.cy - dv.py) * k - (dv.py - dv.y0) * s);
    }
    const calm = reducedMotion();
    const moving = substeps(dt, (h) => {
      let m = false;
      if (step(this.cam.x, h, K.touch, 0.05)) m = true;
      if (step(this.cam.y, h, K.touch, 0.05)) m = true;
      if (step(this.cam.z, h, K.touch, 1e-4)) m = true;
      for (const n of this.nodes.values()) {
        if (n.wait > 0) {
          n.wait -= h;
          m = true;
          continue;
        }
        const P = n.drag ? K.touch : K.settle;
        if (step(n.x, h, P, 0.05)) m = true;
        if (step(n.y, h, P, 0.05)) m = true;
        if (step(n.w, h, K.settle, 0.05)) m = true;
        if (step(n.h, h, K.settle, 0.05)) m = true;
        if (step(n.s, h, n.s.to < 1 ? K.touch : K.jelly, 1e-3)) m = true;
        if (step(n.o, h, K.touch, 1e-3)) m = true;
        if (step(n.d, h, K.touch, 1e-3)) m = true;
        if (step(n.sw, h, SWELL, 0.01)) m = true;
      }
      // 绳子：线的中段跟不上两端，晃一下再回来
      if (!calm)
        for (const l of this.lines) {
          const A = this.nodes.get(l.a);
          const B = this.nodes.get(l.b);
          if (!A || !B) continue;
          l.mx.v -= ((A.x.v + B.x.v) / 2) * h * 7;
          l.my.v -= ((A.y.v + B.y.v) / 2) * h * 7;
          if (step(l.mx, h, ROPE, 0.05)) m = true;
          if (step(l.my, h, ROPE, 0.05)) m = true;
        }
      return m;
    });
    const beating = !calm;
    if (!beating) {
      this.pulses.length = 0;
      this.ripples.length = 0;
      for (const n of this.nodes.values()) n.glow = n.lit = 0;
      for (const l of this.lines) l.glow = -9;
    }
    if (beating && this.t >= this.nextBeat) {
      this.beat();
      this.nextBeat = this.t + BEAT;
    }
    this.pulses = this.pulses.filter((p) => {
      if (!p.hit && head(p, this.t) >= 1) {
        p.hit = true;
        if (p.real) p.l.glow = this.t;
        const n = this.nodes.get(p.to);
        const q = this.curve(p.l);
        if (n && q) {
          const e = p.rev ? q.p0 : q.p3;
          if (p.k >= n.glow * 0.6) {
            n.lx = (e.x - n.x.x) / Math.max(1, n.w.x);
            n.ly = (e.y - n.y.x) / Math.max(1, n.h.x);
          }
          n.glow = Math.min(1, n.glow + p.k);
          n.sw.v += SWELL_KICK * Math.pow(p.k, 0.9);
        }
      }
      return this.t < p.t0 + p.dur + WAKE;
    });
    let lit = false;
    const kd = Math.exp(-dt / LIT_DECAY);
    const kf = 1 - Math.exp(-dt / LIT_FOLLOW);
    for (const n of this.nodes.values()) {
      if (n.glow < 1e-3 && n.lit < 1e-3) {
        n.glow = n.lit = 0;
        continue;
      }
      n.lit += (n.glow - n.lit) * kf;
      n.glow *= kd;
      lit = true;
    }
    const glowing = this.lines.some((l) => this.t - l.glow < AFTER);
    this.ripples = this.ripples.filter((r) => this.t - r.t < 3);
    return beating || lit || this.ripples.length > 0 || moving || glowing || this.pulses.length > 0 || !!(g.vx || g.vy) || !!dv;
  }

  /**
   * 一拍：每条看得见的线同时发光、同时落地。真有事的线满亮（派活中往下、在等你往上），其余半亮。
   * 状态变化排进来的那条线这一拍也是满亮。
   */
  private beat(): void {
    this.beatAt = this.t;
    const status = new Map(this.graph.nodes.map((n) => [n.id, n.status]));
    for (const l of this.lines) {
      const q = this.curve(l);
      if (!q || q.o < 0.5) continue;
      const s = status.get(l.b);
      const queued = this.queue.get(l.key);
      const rev = queued ?? s === 'waiting';
      const real = queued !== undefined || s === 'running' || s === 'waiting';
      this.pulses.push({ l, rev, t0: this.t, dur: TRAVEL, to: rev ? l.a : l.b, k: real ? 1 : 0.5, real, hit: false });
    }
    this.queue.clear();
  }

  /** 一件事搭下一拍走 */
  message(from: string, to: string): void {
    if (reducedMotion()) return;
    const l = this.lines.find((x) => (x.a === from && x.b === to) || (x.a === to && x.b === from));
    if (l) this.queue.set(l.key, l.a !== from);
  }

  private write(n: N): void {
    const el = n.el;
    if (!el) return;
    const t = `translate3d(${n.x.x.toFixed(2)}px, ${n.y.x.toFixed(2)}px, 0) scale(${n.s.x.toFixed(4)})`;
    if (t !== n.last.t) {
      el.style.transform = t;
      n.last.t = t;
    }
    const w = Math.round(n.w.x * 10) / 10;
    const h = Math.round(n.h.x * 10) / 10;
    if (w !== n.last.w) {
      el.style.width = `${w}px`;
      n.last.w = w;
    }
    if (h !== n.last.h) {
      el.style.height = `${h}px`;
      n.last.h = h;
    }
    const o = n.wait > 0 && this.lay ? 0 : Math.max(0, Math.min(1, n.o.x)) * (1 - (n.id.startsWith('g:') ? 0.45 : 0.62) * n.d.x) * this.melt(n.id, 0.3);
    if (Math.abs(o - n.last.o) > 0.004) {
      el.style.opacity = o.toFixed(3);
      el.style.visibility = o < 0.01 ? 'hidden' : '';
      n.last.o = o;
    }
  }

  render(): void {
    if (!this.world) return;
    this.onRender?.();
    if (this.dragged !== this.zTop) {
      const was = this.zTop && this.nodes.get(this.zTop)?.el;
      if (was) was.style.zIndex = '';
      const now = this.dragged && this.nodes.get(this.dragged)?.el;
      if (now) now.style.zIndex = '5';
      this.zTop = this.dragged;
    }
    const tf = `translate3d(${this.cam.x.x.toFixed(2)}px, ${this.cam.y.x.toFixed(2)}px, 0) scale(${this.cam.z.x.toFixed(4)})`;
    this.world.style.transform = tf;
    if (this.frames) this.frames.style.transform = tf;
    for (const n of this.nodes.values()) this.write(n);
  }

  /* ---------------------------------------------------------------- 连线 */

  /** 潜进这张卡时它在半路化掉：从推进到 from 起淡，再过三成淡完（字先走，scene 画的卡底晚一点，对话长出来时卡已经没了） */
  private melt(id: string, from: number): number {
    const dv = this.diving;
    return dv?.id === id ? 1 - Math.max(0, Math.min(1, (dv.t / DIVE - from) / 0.3)) : 1;
  }

  /** 节点（或业务框）现在在世界坐标里的位置和大小 */
  rect(id: string) {
    const n = this.nodes.get(id);
    if (!n) return null;
    return { x: n.x.x, y: n.y.x, w: n.w.x, h: n.h.x, o: n.wait > 0 ? 0 : n.o.x * this.melt(id, 0.4), d: n.d.x };
  }

  /** 两个框之间的线：从相对的两边出入，三次贝塞尔加上绳子的偏移 */
  curve(l: L): Curve | null {
    const A = this.rect(l.a);
    const B = this.rect(l.b);
    if (!A || !B) return null;
    const ac = { x: A.x + A.w / 2, y: A.y + A.h / 2 };
    const bc = { x: B.x + B.w / 2, y: B.y + B.h / 2 };
    const dx = bc.x - ac.x;
    const dy = bc.y - ac.y;
    const side = (R: typeof A, c: { x: number; y: number }, ux: number, uy: number) => {
      const horiz = Math.abs(ux) / (A.w / 2 + B.w / 2) > Math.abs(uy) / (A.h / 2 + B.h / 2);
      return horiz ? { x: c.x + (Math.sign(ux) * R.w) / 2, y: c.y, nx: Math.sign(ux), ny: 0 } : { x: c.x, y: c.y + (Math.sign(uy) * R.h) / 2, nx: 0, ny: Math.sign(uy) };
    };
    const p0 = side(A, ac, dx, dy);
    const p3 = side(B, bc, -dx, -dy);
    const k = Math.max(24, Math.hypot(p3.x - p0.x, p3.y - p0.y) * 0.42);
    return {
      p0,
      p3,
      o: Math.min(A.o, B.o),
      d: Math.max(A.d, B.d),
      c1: { x: p0.x + p0.nx * k + l.mx.x, y: p0.y + p0.ny * k + l.my.x },
      c2: { x: p3.x + p3.nx * k + l.mx.x, y: p3.y + p3.ny * k + l.my.x },
    };
  }

  hotSet(): Set<string> | null {
    const id = this.hover ?? this.sel;
    return id ? new Set(this.lines.filter((l) => l.a === id || l.b === id).map((l) => l.key)) : null;
  }

  /** 悬停 / 选中：它、和它连着的、它所在的业务框留着；别的退后一步 */
  refocus(): void {
    const id = this.hover ?? this.sel;
    let keep: Set<string> | null = null;
    if (id) {
      keep = new Set([id]);
      for (const l of this.lines) {
        if (l.a === id) keep.add(l.b);
        if (l.b === id) keep.add(l.a);
      }
      for (const k of [...keep]) {
        const g = this.groupOf(k);
        if (g) keep.add(g);
      }
      const group = this.graph.groups.find((x) => x.id === id);
      if (group) for (const p of group.people) keep.add(p);
    }
    for (const n of this.nodes.values()) n.d.to = keep && !keep.has(n.id) ? 1 : 0;
    // 指针所在的业务框（框本身或它的任一张卡）露出标题行的控件
    const hg = this.hover ? this.groupOf(this.hover) : undefined;
    for (const x of this.graph.groups) this.nodes.get(x.id)?.el?.toggleAttribute('data-hot', x.id === hg);
    this.wake();
  }

  /* ---------------------------------------------------------------- 指针 */

  mount(stage: HTMLElement, world: HTMLElement, frames: HTMLElement): void {
    this.stage = stage;
    this.world = world;
    this.frames = frames;
    const ro = new ResizeObserver(() => {
      if (!this.moved) this.fit(!this.t);
      this.render();
    });
    ro.observe(stage);
    this.undo.push(() => ro.disconnect());

    let grab: Grab | null = null;
    // 最近一次按下时按在哪张卡上：按下时整个舞台抓住了指针，双击事件的目标是舞台，不是卡
    let pressed: string | null = null;
    const toWorld = (cx: number, cy: number) => {
      const r = stage.getBoundingClientRect();
      const z = this.cam.z.x;
      return { x: (cx - r.left - this.cam.x.x) / z, y: (cy - r.top - this.cam.y.x) / z };
    };
    const base = (e: PointerEvent, kind: Grab['kind'], id: string, wx: number, wy: number, ox = 0, oy = 0): Grab => ({ kind, id, x0: e.clientX, y0: e.clientY, wx, wy, dragging: false, lx: e.clientX, ly: e.clientY, lt: e.timeStamp, vx: 0, vy: 0, ox, oy });

    const down = (e: PointerEvent) => {
      if (e.button !== 0 || this.diving) return;
      const t = e.target as HTMLElement;
      if (t.closest('button, input, a, [role="menu"]')) return;
      const card = t.closest<HTMLElement>('[data-id]');
      const headEl = t.closest<HTMLElement>('[data-group]');
      const w = toWorld(e.clientX, e.clientY);
      pressed = card?.dataset['id'] ?? null;
      if (card?.dataset['id']) {
        const n = this.node(card.dataset['id']);
        n.s.to = 0.965;
        grab = base(e, 'node', n.id, w.x - n.x.x, w.y - n.y.x);
      } else if (headEl?.dataset['group']) {
        const id = headEl.dataset['group'];
        const d = this.off.get(id) ?? { x: 0, y: 0 };
        grab = base(e, 'group', id, w.x, w.y, d.x, d.y);
      } else {
        this.glide.vx = this.glide.vy = 0;
        if (!reducedMotion()) this.ripples.push({ x: w.x, y: w.y, t: this.t, k: 1 });
        grab = base(e, 'pan', '', this.cam.x.x, this.cam.y.x);
      }
      stage.setPointerCapture(e.pointerId);
      this.wake();
    };
    const move = (e: PointerEvent) => {
      if (this.diving) return;
      this.pointer = toWorld(e.clientX, e.clientY);
      if (!grab) {
        const id = (e.target as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset['id'] ?? (e.target as HTMLElement).closest<HTMLElement>('[data-frame]')?.dataset['frame'] ?? null;
        if (id !== this.hover) {
          this.hover = id;
          this.refocus();
        }
        if (!reducedMotion()) this.wake();
        return;
      }
      const dt = Math.max(1, e.timeStamp - grab.lt);
      grab.vx = grab.vx * 0.6 + ((e.clientX - grab.lx) / dt) * 1000 * 0.4;
      grab.vy = grab.vy * 0.6 + ((e.clientY - grab.ly) / dt) * 1000 * 0.4;
      grab.lx = e.clientX;
      grab.ly = e.clientY;
      grab.lt = e.timeStamp;
      if (!grab.dragging && Math.hypot(e.clientX - grab.x0, e.clientY - grab.y0) < 4) return;
      grab.dragging = true;
      stage.dataset['dragging'] = '';
      if (grab.kind === 'pan') {
        this.moved = true;
        this.cam.x.snap(grab.wx + (e.clientX - grab.x0));
        this.cam.y.snap(grab.wy + (e.clientY - grab.y0));
      } else if (grab.kind === 'node') {
        const n = this.node(grab.id);
        const w = toWorld(e.clientX, e.clientY);
        n.drag = true;
        this.dragged = n.id;
        n.x.to = w.x - grab.wx;
        n.y.to = w.y - grab.wy;
      } else {
        const w = toWorld(e.clientX, e.clientY);
        this.off.set(grab.id, { x: grab.ox + w.x - grab.wx, y: grab.oy + w.y - grab.wy });
        this.nodes.get(grab.id)?.el?.setAttribute('data-moving', '');
        this.retargetGroup(grab.id);
      }
      this.wake();
    };
    const up = (e: PointerEvent) => {
      const g = grab;
      grab = null;
      delete stage.dataset['dragging'];
      if (!g) return;
      if (g.kind === 'group') this.nodes.get(g.id)?.el?.removeAttribute('data-moving');
      if (g.kind === 'node') {
        const n = this.node(g.id);
        n.s.to = 1;
        if (n.drag) {
          n.drag = false;
          if (!reducedMotion()) this.ripples.push({ x: n.x.x + n.w.x / 2, y: n.y.x + n.h.x / 2, t: this.t, k: 0.7 });
          const t = this.target(n.id);
          if (t) {
            n.x.to = t.x;
            n.y.to = t.y;
          }
        }
        setTimeout(() => {
          if (this.dragged === n.id && !n.drag) {
            this.dragged = null;
            this.wake();
          }
        }, 500);
      }
      if (!g.dragging) this.onSelect(g.kind === 'pan' ? null : g.id);
      else if (g.kind === 'pan' && e.timeStamp - g.lt < 80 && !reducedMotion()) {
        this.glide.vx = g.vx;
        this.glide.vy = g.vy;
      }
      this.wake();
    };
    const dbl = () => {
      const id = pressed;
      if (id && id !== 'boss' && !this.diving) this.onOpen(id);
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      if (this.diving) return;
      if (performance.now() < this.quietUntil) {
        this.quietUntil = performance.now() + 120;
        return;
      }
      this.moved = true;
      this.glide.vx = this.glide.vy = 0;
      // 滚轮就是缩放（老板 2026-12-07）；平移是按住左键拖空地
      {
        const r = stage.getBoundingClientRect();
        const px = e.clientX - r.left;
        const py = e.clientY - r.top;
        const z0 = this.cam.z.to;
        const raw = z0 * wheelZoom(e);
        // 有星球可回时：缩到底（适应画布的六成）再往外缩一段，就卷回星球
        const low = this.onOut ? Math.max(Z_MIN, Math.min(1, this.fitZ) * 0.6) : Z_MIN;
        if (this.onOut && raw < low) {
          this.outBy += Math.log(Math.max(z0, low) / raw);
          if (this.outBy > 0.3) {
            this.outBy = 0;
            this.onOut();
            return;
          }
        } else this.outBy = 0;
        const z1 = Math.min(Z_MAX, Math.max(low, raw));
        this.cam.x.to = px - (px - this.cam.x.to) * (z1 / z0);
        this.cam.y.to = py - (py - this.cam.y.to) * (z1 / z0);
        this.cam.z.to = z1;
      }
      this.wake();
    };
    const leave = () => {
      this.pointer = null;
      if (this.hover) {
        this.hover = null;
        this.refocus();
      }
    };
    stage.addEventListener('pointerdown', down);
    stage.addEventListener('pointermove', move);
    stage.addEventListener('pointerup', up);
    stage.addEventListener('pointercancel', up);
    stage.addEventListener('pointerleave', leave);
    stage.addEventListener('dblclick', dbl);
    stage.addEventListener('wheel', wheel, { passive: false });
    this.undo.push(() => {
      stage.removeEventListener('pointerdown', down);
      stage.removeEventListener('pointermove', move);
      stage.removeEventListener('pointerup', up);
      stage.removeEventListener('pointercancel', up);
      stage.removeEventListener('pointerleave', leave);
      stage.removeEventListener('dblclick', dbl);
      stage.removeEventListener('wheel', wheel);
    });
    this.relayout();
  }

  unmount(): void {
    this.undo.forEach((f) => f());
    this.undo = [];
    stop(this.tick);
    this.running = false;
    this.stage = this.world = this.frames = null;
  }

  /** 业务框被拖走：框和成员追到新位置（成员晚一点点，像有质量） */
  private retargetGroup(id: string): void {
    const group = this.graph.groups.find((x) => x.id === id);
    if (!group) return;
    [id, ...group.people].forEach((m, k) => {
      const n = this.nodes.get(m);
      const t = this.target(m);
      if (!n || !t) return;
      n.x.to = t.x;
      n.y.to = t.y;
      if (m !== id) n.wait = Math.max(n.wait, Math.min(0.08, k * 0.006));
    });
  }
}
