import { reducedMotion } from '../theme/motion.js';

/** 弹簧：质量 1，半隐式欧拉，每帧一步；离目标足够近就停稳。 */
export class Spring {
  x: number;
  v = 0;
  to: number;

  constructor(
    x: number,
    readonly stiffness: number,
    readonly damping: number,
  ) {
    this.x = x;
    this.to = x;
  }

  get settled(): boolean {
    return this.v === 0 && this.x === this.to;
  }

  snap(x: number): void {
    this.x = this.to = x;
    this.v = 0;
  }

  step(dt: number): number {
    if (this.settled) return this.x;
    this.v += (-this.stiffness * (this.x - this.to) - this.damping * this.v) * dt;
    this.x += this.v * dt;
    if (Math.abs(this.x - this.to) < 5e-4 && Math.abs(this.v) < 5e-3) this.snap(this.to);
    return this.x;
  }
}

/*
 * 按预设推进的弹簧（架构图、用量图）：同一颗 Spring，不用它自己的 stiffness / damping，而是每步传一组预设，
 * 每帧切成 ≤ 1/240 s 的子步，被打断时保留速度。减少动态时直接落到目标。参数和 UI 实验 shell/spring.ts 的 K 相同。
 */

export interface Preset {
  stiffness: number;
  damping: number;
}

/** 质量 1；ζ = damping / (2·√stiffness) */
export const K = {
  /** 数据到了：ζ≈.69，一次轻微的过冲 */
  settle: { stiffness: 150, damping: 17 },
  /** 跟手：快，几乎不过冲（ζ≈.79） */
  touch: { stiffness: 520, damping: 36 },
  /** 按下后松手：看得见的一下晃（ζ≈.29） */
  jelly: { stiffness: 360, damping: 11 },
  /** 小块：活泼但短（ζ≈.49） */
  cell: { stiffness: 420, damping: 20 },
  /** 吸附到位：快，不过冲（ζ≈1，分档滑钮的滑块） */
  snap: { stiffness: 700, damping: 53 },
} satisfies Record<string, Preset>;

/** 一颗只按预设推进的弹簧：在 x，往 to 去 */
export const sp = (x = 0, to = x): Spring => {
  const s = new Spring(x, 0, 0);
  s.to = to;
  return s;
};

/** 用预设推进 h 秒；还在动返回 true。eps 用弹簧自己的单位 */
export function step(s: Spring, h: number, p: Preset, eps = 1e-3): boolean {
  if (reducedMotion()) {
    s.x = s.to;
    s.v = 0;
    return false;
  }
  s.v += (p.stiffness * (s.to - s.x) - p.damping * s.v) * h;
  s.x += s.v * h;
  if (Math.abs(s.v) < eps * 8 && Math.abs(s.to - s.x) < eps) {
    s.x = s.to;
    s.v = 0;
    return false;
  }
  return true;
}

/** 把一帧切成 ≤ 1/240 s 的子步 */
export function substeps(dt: number, f: (h: number) => boolean): boolean {
  const n = Math.max(1, Math.ceil(dt * 240));
  const h = dt / n;
  let moving = false;
  for (let i = 0; i < n; i++) moving = f(h);
  return moving;
}
