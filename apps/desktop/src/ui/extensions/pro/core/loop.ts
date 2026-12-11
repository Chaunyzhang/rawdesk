/**
 * 全应用唯一的帧循环：只在有东西要动时跑，全部停稳就停，静止时零开销（LIGHT 规则 4：没有事件就没有运动）。
 * 每帧按顺序执行：先物理，再绘制。
 */

/** 返回 true 表示下一帧还要再来 */
export type Tick = (dt: number, now: number) => boolean;

export const Order = { physics: 0, draw: 1 } as const;

const ticks = new Map<Tick, number>();
let ordered: Tick[] = [];
let stale = false;
let frame = 0;
let last = 0;

function loop(now: number) {
  const dt = Math.min(1 / 30, Math.max(0, (now - last) / 1000));
  last = now;
  if (stale) {
    ordered = [...ticks.keys()].sort((a, b) => (ticks.get(a) ?? 0) - (ticks.get(b) ?? 0));
    stale = false;
  }
  for (const t of ordered) if (ticks.has(t) && !t(dt, now)) stop(t);
  frame = ticks.size ? requestAnimationFrame(loop) : 0;
}

export function start(t: Tick, order: number = Order.physics): void {
  if (!ticks.has(t)) {
    ticks.set(t, order);
    stale = true;
  }
  if (!frame) {
    last = performance.now();
    frame = requestAnimationFrame(loop);
  }
}

export function stop(t: Tick): void {
  if (ticks.delete(t)) stale = true;
}
