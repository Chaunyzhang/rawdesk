/**
 * 浮层面板下面是什么（材质槽要取样它，见 Material.tsx）。画布读不到网页内容，所以铺到面板底下的页面（架构图那种）
 * 自己注册一个画家，把面板底下那一条按视口 CSS 坐标重画一遍；没注册时就是一片底布色。
 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Painter {
  /** 按视口 CSS 坐标画；clip 是真正会被取样的那块 */
  paint: (ctx: CanvasRenderingContext2D, clip: Rect, now: number) => void;
  /** 每帧都在变（会动的图）；否则只在 invalidate() 时重画 */
  animating: boolean;
}

const flat: Painter = {
  animating: false,
  paint(ctx, c) {
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--color-bg-canvas').trim();
    ctx.fillRect(c.x, c.y, c.w, c.h);
  },
};

let current = flat;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((f) => f());

export const backdrop = {
  get: (): Painter => current,
  /** 注册画家，返回注销函数 */
  set(p: Painter): () => void {
    current = p;
    notify();
    return () => {
      if (current !== p) return;
      current = flat;
      notify();
    };
  },
  /** 不动的画家内容变了 */
  invalidate: notify,
  subscribe(f: () => void): () => void {
    listeners.add(f);
    return () => listeners.delete(f);
  },
};
