import { reducedMotion } from '../theme/motion.js';

/** 视口 CSS 坐标里的一块 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 底下那张“壁纸”：不用颜色，用光。一张近乎无色的灰纸，上面两团很大的亮光（像从窗户斜进来的光）、两团暗影（光照不到的角），
 * 只有明暗没有色相（老板 2026-12-06：背景加颜色太土、蓝紫太 AI）；纸面的细颗粒另由 shell/Ambient 叠一层静态的。
 * 每团沿自己的慢椭圆轨道飘（周期 26–41 秒，互不同步，看不出循环），半径也跟着轻轻呼吸，看着像光在纸上慢慢挪。
 * 颜色全从主题变量读（--p-amb-*）；系统开了“减弱动态效果”时不飘。
 */
const blobs = [
  // 亮光：右上一大团、中间偏左一小团
  { v: '--p-amb-1', x: 0.72, y: 0.04, r: 0.62, ax: 0.12, ay: 0.08, px: 31, py: 37, ph: 0 },
  { v: '--p-amb-3', x: 0.32, y: 0.46, r: 0.42, ax: 0.16, ay: 0.12, px: 26, py: 34, ph: 3.1 },
  // 暗影：左下、右下
  { v: '--p-amb-2', x: 0.06, y: 1.02, r: 0.6, ax: 0.1, ay: 0.06, px: 41, py: 29, ph: 1.7 },
  { v: '--p-amb-4', x: 0.98, y: 0.9, r: 0.44, ax: 0.08, ay: 0.08, px: 36, py: 27, ph: 4.4 },
] as const;

/** 壁纸一秒画几次：飘得很慢（每秒挪几个像素，又是糊得很开的柔光），8 次看着已经是连续的；每画一次都要整窗合成一遍，所以越少越好 */
export const AMBIENT_FPS = 8;

const still = reducedMotion;

let cache: { at: number; read: (name: string) => string } | undefined;
/** 主题变量每秒最多读一次（每帧都 getComputedStyle 太贵）；主题一变由画布主动清掉 */
function vars(now: number) {
  if (!cache || now - cache.at > 1000) {
    const css = getComputedStyle(document.querySelector('[data-pro]') ?? document.documentElement);
    const seen = new Map<string, string>();
    cache = {
      at: now,
      read: (name) => {
        const hit = seen.get(name);
        if (hit !== undefined) return hit;
        const value = css.getPropertyValue(name).trim();
        seen.set(name, value);
        return value;
      },
    };
  }
  return cache.read;
}

export function forgetAmbientColors() {
  cache = undefined;
}

/** 按视口 CSS 坐标画；只画 clip 那一块。now 是毫秒（和 requestAnimationFrame 的时间同一个基准） */
export function paintAmbient(ctx: CanvasRenderingContext2D, clip: Rect, now: number) {
  const read = vars(now);
  const w = innerWidth;
  const h = innerHeight;
  const span = Math.max(w, h);
  const t = still() ? 0 : now / 1000;
  ctx.save();
  ctx.beginPath();
  ctx.rect(clip.x, clip.y, clip.w, clip.h);
  ctx.clip();
  ctx.fillStyle = read('--p-amb-base');
  ctx.fillRect(clip.x, clip.y, clip.w, clip.h);
  for (const b of blobs) {
    const x = (b.x + b.ax * Math.sin((t / b.px) * Math.PI * 2 + b.ph)) * w;
    const y = (b.y + b.ay * Math.cos((t / b.py) * Math.PI * 2 + b.ph * 0.7)) * h;
    const r = b.r * span * (1 + 0.08 * Math.sin((t / (b.px + b.py)) * Math.PI * 2 + b.ph));
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    // 同一个 token 按比例变淡：和透明色混（alpha 乘 k，颜色不变），不拆数字再拼颜色
    const color = read(b.v);
    const at = (k: number) => `color-mix(in srgb, ${color} ${k * 100}%, transparent)`;
    // 同一个明暗往外淡到 0
    g.addColorStop(0, at(1));
    g.addColorStop(0.5, at(0.4));
    g.addColorStop(1, at(0));
    ctx.fillStyle = g;
    ctx.fillRect(clip.x, clip.y, clip.w, clip.h);
  }
  ctx.restore();
}

/** 系统没开“减弱动态效果”时壁纸才飘 */
export const ambientMoves = () => !still();
