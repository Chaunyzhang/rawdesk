/**
 * 连续圆角的距离场，和 CSS 同一条曲线：圆角 token 已经乘过 1.55，CSS 再用 corner-shape: squircle（超椭圆 n = 4）。
 * 浏览器不支持 corner-shape 时 CSS 退回普通圆角，着色器跟着用 n = 2，玻璃的边和 DOM 轮廓始终对齐。
 */
export const cornerExponent = (): number => (CSS.supports('corner-shape', 'squircle') ? 4 : 2);

/** 某个元素实际用的那条曲线：corner-shape 是 superellipse(k) 时 n = 2^k（squircle 读出来是 superellipse(2)），round 或不支持时 n = 2 */
export const cornerExponentOf = (el: Element): number => {
  const shape = getComputedStyle(el).getPropertyValue('corner-shape').trim();
  const k = /^superellipse\(([\d.]+)\)$/.exec(shape)?.[1];
  if (k) return 2 ** Number(k);
  return shape === 'squircle' ? 4 : 2;
};

/** sdBox(p, 半宽高, 圆角, 指数)：< 0 在里面，单位 CSS px */
export const cornerGlsl = `
float sdBox(vec2 p, vec2 b, float r, float n) {
  float rr = min(r, min(b.x, b.y));
  vec2 q = abs(p) - b + rr;
  vec2 m = max(q, 0.0);
  float l = pow(pow(m.x, n) + pow(m.y, n), 1.0 / n);
  return l + min(max(q.x, q.y), 0.0) - rr;
}`;
