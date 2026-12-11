/**
 * 开场动画和星球页之间的交接（老板 2026-12-07：“进入 raw 页要有同样的质感来承接”“以 raw 核心为锚点，不能让他硬切，可以移动”）。
 * 开场放着的时候星球页先藏着不画；开场散开时交接：球壳炸开从身边掠过，R.A.W 的内核留着，从开场的位置平滑挪到星球页上的位置；
 * 星球页的球壳从正前方远处迎上来，正好包住这个内核落定。两张画布在交接那一刻画的是同一个内核（同一个位置、大小、转角），看不出切换。
 */

/** 视口坐标（CSS px）里的一颗星球：球心和半径 */
export interface Seat {
  x: number;
  y: number;
  r: number;
}

type State = { kind: 'idle' } | { kind: 'expect' } | { kind: 'go'; dur: number };

let state: State = { kind: 'idle' };
/** 最近一次交接：什么时候开始的（performance.now）、内核从哪来、开场那时的动画时钟 */
let last: { at: number; from: Seat; t0: number } | null = null;
let seatOf: (() => Seat | null) | null = null;
const listeners = new Set<() => void>();

export type Cue = { kind: 'hold' } | { kind: 'start'; dur: number } | { kind: 'none' };

/** 交接时内核从开场的位置挪到星球页的位置用多久（秒） */
export const MOVE = 1.2;

const smooth = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * x * (x * (6 * x - 15) + 10));

export const arrival = {
  /** 开场动画要放了：星球页先别出来 */
  expect(): void {
    state = { kind: 'expect' };
  },
  /** 开场开始散开：内核从 from 出发，星球页接住，dur 秒迎上来落定；t0 是开场此刻的动画时钟（内核的转角跟着它，两边对得上） */
  go(dur: number, from: Seat, t0: number): boolean {
    if (state.kind !== 'expect') return false;
    state = { kind: 'go', dur };
    last = { at: performance.now(), from, t0 };
    listeners.forEach((f) => f());
    return true;
  },
  /** 开场没交接就走了（出错、没有公司）：不让星球页一直藏着 */
  release(): void {
    if (state.kind === 'expect') state = { kind: 'idle' };
    listeners.forEach((f) => f());
  },
  /** 星球页问现在该怎样：藏着等 / 开始接场 / 照常。接场只给一次 */
  take(): Cue {
    if (state.kind === 'expect') return { kind: 'hold' };
    if (state.kind !== 'go') return { kind: 'none' };
    const { dur } = state;
    state = { kind: 'idle' };
    return arrival.since() < dur ? { kind: 'start', dur } : { kind: 'none' };
  },
  /** 交接开始了几秒（两边用同一个钟）；没交接过是 -1 */
  since(): number {
    return last ? (performance.now() - last.at) / 1000 : -1;
  },
  /** 交接时两边共用的动画时钟：内核的自转、陀螺环、呼吸都按它，交接那一刻两张画布一模一样 */
  clock(): number {
    return last ? last.t0 + arrival.since() : 0;
  },
  /** 星球页登记自己的星球在哪（视口坐标）：开场开始时就按它定大小，散开时内核往这里挪 */
  seat(fn: () => Seat | null): () => void {
    seatOf = fn;
    return () => {
      if (seatOf === fn) seatOf = null;
    };
  },
  where(): Seat | null {
    return seatOf?.() ?? null;
  },
  /** 交接开始后此刻内核在哪：从开场的位置平滑挪到 to（星球页的位置） */
  core(to: Seat): Seat {
    if (!last) return to;
    const { from } = last;
    const k = smooth(arrival.since() / MOVE);
    return { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, r: from.r + (to.r - from.r) * k };
  },
  subscribe(f: () => void): () => void {
    listeners.add(f);
    return () => listeners.delete(f);
  },
};
