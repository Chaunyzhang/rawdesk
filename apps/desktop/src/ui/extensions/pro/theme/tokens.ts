/** 效果要的数值全部从 Pro 的 CSS 变量读（theme/theme.css，挂在 [data-pro] 根上），换主题后重读；代码里不写死颜色。 */
export type Rgba = readonly [number, number, number, number];

let probe: CanvasRenderingContext2D | null | undefined;

/** 任意 CSS 颜色 → 0–1 的 RGBA（借 2D 画布把颜色规范化成 #rrggbb 或 rgba()） */
export function rgba(css: string): Rgba {
  probe ??= document.createElement('canvas').getContext('2d');
  if (!probe) return [0, 0, 0, 0];
  probe.fillStyle = 'transparent'; // 先清空：变量缺失时得到全透明，而不是上一次的颜色
  probe.fillStyle = css.trim();
  const v = String(probe.fillStyle);
  if (v.startsWith('#')) {
    const n = parseInt(v.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
  }
  const [r = 0, g = 0, b = 0, a = 1] = (v.match(/[\d.]+/g) ?? []).map(Number);
  return [r / 255, g / 255, b / 255, a];
}

/** Pro 的根：变量只挂在它上面（切回 CSS 版后它不在，变量也不在） */
export const proRoot = (): Element => document.querySelector('[data-pro]') ?? document.documentElement;

/**
 * 读过的变量记下来：每读一次都要 getComputedStyle，统计页一帧要读二十来个颜色和字体，切到统计页那一下光这里就约 20ms（量过）。
 * Pro 的变量只随 <html> 上的外观属性（主题、强调色、字号）和 Pro 根本身变，记的时候连这几样一起记，有一样不同就全部重读
 */
const memo = new Map<string, string>();
let memoKey = '';
let memoRoot: Element | null = null;
export const cssVar = (name: string): string => {
  const root = proRoot();
  const h = document.documentElement;
  const key = `${h.getAttribute('data-theme')}|${h.getAttribute('data-accent')}|${h.getAttribute('data-text')}|${h.className}`;
  if (key !== memoKey || root !== memoRoot) {
    memo.clear();
    memoKey = key;
    memoRoot = root;
  }
  let v = memo.get(name);
  if (v === undefined) {
    v = getComputedStyle(root).getPropertyValue(name).trim();
    memo.set(name, v);
  }
  return v;
};
export const color = (name: string): Rgba => rgba(cssVar(name));
export const px = (name: string): number => parseFloat(cssVar(name)) || 0;
export const num = (name: string, fallback: number): number => {
  const v = parseFloat(cssVar(name));
  return Number.isFinite(v) ? v : fallback;
};
